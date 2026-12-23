// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from 'node:crypto';
import type { Readable } from 'node:stream';

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Clock } from '../../common/clock';
import { APP_CONFIG, type AppConfig } from '../../common/config';
import { timingSafeEqualStr } from '../../common/crypto';
import { AppError } from '../../common/errors';
import { AUDIT_LOG, type AuditWriter } from '../../common/ports/audit';
import { FILE_STORAGE, type FileStorage } from '../../common/storage';
import { isUuid, type WorkspaceId } from '../../db/ids';

export const CONTACT_EXPORT_SCHEMA_VERSION = '1.0' as const;
export const CONTACT_EXPORT_INLINE_MAX_BYTES = 512 * 1024;
export const CONTACT_EXPORT_INLINE_TOTAL_MAX_BYTES = 5 * 1024 * 1024;
export const CONTACT_EXPORT_DOWNLOAD_TTL_SECONDS = 15 * 60;

export const EXCLUDED_EXPORT_RECORD_TYPES = [
  'generation_traces',
  'tool_invocations',
  'integration_events',
  'webhook_deliveries',
  'workspace_secrets',
  'provider_credentials',
  'visitor_ip_hash',
] as const;

interface ContactRow {
  id: string;
  workspace_id: string;
  external_id: string | null;
  name: string | null;
  email: string | null;
  attributes: Record<string, unknown> | null;
  identity_verified_at: Date | string | null;
  identity_verification_method: 'host_assertion' | 'email_otp' | null;
  identity_verified_email: string | null;
  identity_assertion_expires_at: Date | string | null;
  first_seen_at: Date | string;
  last_seen_at: Date | string;
}

interface ConversationRow {
  id: string;
  bot_id: string;
  channel: string;
  status: string;
  priority: string;
  handoff_reason: string | null;
  handoff_requested_at: Date | string | null;
  assigned_user_id: string | null;
  tags: string[];
  csat_score: number | null;
  csat_comment: string | null;
  csat_at: Date | string | null;
  metadata: Record<string, unknown>;
  last_message_at: Date | string;
  closed_at: Date | string | null;
  created_at: Date | string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: string;
  author_user_id: string | null;
  content: string;
  citations: unknown;
  status: string;
  feedback: number | null;
  feedback_at: Date | string | null;
  created_at: Date | string;
}

interface InternalNoteRow {
  id: string;
  conversation_id: string;
  author_user_id: string | null;
  body: string | null;
  version: number;
  deleted_at: Date | string | null;
  deleted_by_user_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface AttachmentRow {
  id: string;
  conversation_id: string;
  file_id: string;
  uploader_type: 'visitor' | 'agent';
  sensitive_consent: boolean;
  expires_at: Date | string;
  created_at: Date | string;
  storage_key: string;
  filename: string;
  mime_type: string;
  size_bytes: string;
  sha256: string;
}

export interface ExportedAttachmentEntry {
  id: string;
  conversationId: string;
  fileId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  uploaderType: 'visitor' | 'agent';
  sensitiveConsent: boolean;
  createdAt: string;
  expiresAt: string;
  status: 'included' | 'too_large' | 'missing';
  contentBase64: string | null;
  downloadPath: string | null;
  downloadExpiresAt: string | null;
}

export interface ContactDataExportArchive {
  schemaVersion: typeof CONTACT_EXPORT_SCHEMA_VERSION;
  exportedAt: string;
  workspaceId: string;
  excludedRecordTypes: readonly string[];
  contact: {
    id: string;
    externalId: string | null;
    name: string | null;
    email: string | null;
    attributes: Record<string, unknown>;
    identityVerifiedAt: string | null;
    identityVerificationMethod: 'host_assertion' | 'email_otp' | null;
    identityVerifiedEmail: string | null;
    identityAssertionExpiresAt: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
  };
  conversations: {
    id: string;
    botId: string;
    channel: string;
    status: string;
    priority: string;
    handoffReason: string | null;
    handoffRequestedAt: string | null;
    assignedUserId: string | null;
    tags: string[];
    csatScore: number | null;
    csatComment: string | null;
    csatAt: string | null;
    metadata: Record<string, unknown>;
    lastMessageAt: string;
    closedAt: string | null;
    createdAt: string;
    messages: {
      id: string;
      role: string;
      authorUserId: string | null;
      content: string;
      citations: unknown;
      status: string;
      feedback: number | null;
      feedbackAt: string | null;
      createdAt: string;
    }[];
    internalNotes: {
      id: string;
      authorUserId: string | null;
      body: string | null;
      version: number;
      deletedAt: string | null;
      deletedByUserId: string | null;
      createdAt: string;
      updatedAt: string;
    }[];
  }[];
  attachments: ExportedAttachmentEntry[];
}

export interface ExportedAttachmentDownload {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  stream: Readable;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

/** Workspace-scoped contact data export with an attachment manifest and expiring file access. */
@Injectable()
export class ContactDataExportService {
  constructor(
    private readonly ds: DataSource,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
    @Inject(AUDIT_LOG) private readonly audit: AuditWriter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly clock: Clock,
  ) {}

  async exportContact(
    workspaceId: WorkspaceId,
    actorUserId: string,
    contactId: string,
  ): Promise<ContactDataExportArchive> {
    if (!isUuid(contactId)) throw new AppError('not_found');

    const contactRows = await this.ds.query<ContactRow[]>(
      `SELECT id, workspace_id, external_id, name, email, attributes,
              identity_verified_at, identity_verification_method,
              identity_verified_email, identity_assertion_expires_at,
              first_seen_at, last_seen_at
         FROM contacts
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, contactId],
    );
    const contact = contactRows[0];
    if (contact === undefined) throw new AppError('not_found');

    const conversations = await this.ds.query<ConversationRow[]>(
      `SELECT id, bot_id, channel, status, priority, handoff_reason, handoff_requested_at,
              assigned_user_id, tags, csat_score, csat_comment, csat_at, metadata,
              last_message_at, closed_at, created_at
         FROM conversations
        WHERE workspace_id = $1 AND contact_id = $2
        ORDER BY created_at ASC, id ASC`,
      [workspaceId, contactId],
    );
    const conversationIds = conversations.map(({ id }) => id);

    const messages =
      conversationIds.length === 0
        ? []
        : await this.ds.query<MessageRow[]>(
            `SELECT id, conversation_id, role, author_user_id, content, citations,
                    status, feedback, feedback_at, created_at
               FROM messages
              WHERE workspace_id = $1 AND conversation_id = ANY($2::uuid[])
              ORDER BY created_at ASC, id ASC`,
            [workspaceId, conversationIds],
          );

    const notes =
      conversationIds.length === 0
        ? []
        : await this.ds.query<InternalNoteRow[]>(
            `SELECT id, conversation_id, author_user_id, body, version,
                    deleted_at, deleted_by_user_id, created_at, updated_at
               FROM conversation_internal_notes
              WHERE workspace_id = $1 AND conversation_id = ANY($2::uuid[])
              ORDER BY created_at ASC, id ASC`,
            [workspaceId, conversationIds],
          );

    const attachmentRows = await this.ds.query<AttachmentRow[]>(
      `SELECT cu.id, cu.conversation_id, cu.file_id, cu.uploader_type,
              cu.sensitive_consent, cu.expires_at, cu.created_at,
              f.storage_key, f.filename, f.mime_type, f.size_bytes, f.sha256
         FROM customer_uploads cu
         JOIN files f ON f.id = cu.file_id AND f.workspace_id = cu.workspace_id
        WHERE cu.workspace_id = $1 AND cu.contact_id = $2
        ORDER BY cu.created_at ASC, cu.id ASC`,
      [workspaceId, contactId],
    );

    const now = this.clock.now();
    const expiresMs = now.getTime() + CONTACT_EXPORT_DOWNLOAD_TTL_SECONDS * 1000;
    const expiresIso = new Date(expiresMs).toISOString();

    let inlineTotalBytes = 0;
    const attachments: ExportedAttachmentEntry[] = [];
    for (const row of attachmentRows) {
      const sizeBytes = Number(row.size_bytes);
      const exists = await this.storage.exists(row.storage_key);
      if (!exists) {
        attachments.push(this.toAttachmentEntry(row, sizeBytes, 'missing', null, null, null));
        continue;
      }

      const downloadPath = this.buildDownloadPath(
        workspaceId,
        contactId,
        row.id,
        actorUserId,
        expiresMs,
      );

      if (
        sizeBytes > CONTACT_EXPORT_INLINE_MAX_BYTES ||
        inlineTotalBytes + sizeBytes > CONTACT_EXPORT_INLINE_TOTAL_MAX_BYTES
      ) {
        attachments.push(
          this.toAttachmentEntry(row, sizeBytes, 'too_large', null, downloadPath, expiresIso),
        );
        continue;
      }

      try {
        const stream = await this.storage.get(row.storage_key);
        const bytes = await readStream(stream);
        inlineTotalBytes += bytes.length;
        attachments.push(
          this.toAttachmentEntry(
            row,
            sizeBytes,
            'included',
            bytes.toString('base64'),
            downloadPath,
            expiresIso,
          ),
        );
      } catch {
        attachments.push(this.toAttachmentEntry(row, sizeBytes, 'missing', null, null, null));
      }
    }

    const messagesByConversation = new Map<string, MessageRow[]>();
    for (const msg of messages) {
      const list = messagesByConversation.get(msg.conversation_id) ?? [];
      list.push(msg);
      messagesByConversation.set(msg.conversation_id, list);
    }

    const notesByConversation = new Map<string, InternalNoteRow[]>();
    for (const note of notes) {
      const list = notesByConversation.get(note.conversation_id) ?? [];
      list.push(note);
      notesByConversation.set(note.conversation_id, list);
    }

    await this.audit.record({
      workspaceId,
      actorUserId,
      action: 'contact.data_exported',
      targetType: 'contact',
      targetId: contactId,
      metadata: {
        conversations: conversations.length,
        messages: messages.length,
        internalNotes: notes.length,
        attachments: attachments.length,
      },
    });

    return {
      schemaVersion: CONTACT_EXPORT_SCHEMA_VERSION,
      exportedAt: now.toISOString(),
      workspaceId,
      excludedRecordTypes: EXCLUDED_EXPORT_RECORD_TYPES,
      contact: {
        id: contact.id,
        externalId: contact.external_id,
        name: contact.name,
        email: contact.email,
        attributes: contact.attributes ?? {},
        identityVerifiedAt: isoOrNull(contact.identity_verified_at),
        identityVerificationMethod: contact.identity_verification_method,
        identityVerifiedEmail: contact.identity_verified_email,
        identityAssertionExpiresAt: isoOrNull(contact.identity_assertion_expires_at),
        firstSeenAt: iso(contact.first_seen_at),
        lastSeenAt: iso(contact.last_seen_at),
      },
      conversations: conversations.map((conv) => ({
        id: conv.id,
        botId: conv.bot_id,
        channel: conv.channel,
        status: conv.status,
        priority: conv.priority,
        handoffReason: conv.handoff_reason,
        handoffRequestedAt: isoOrNull(conv.handoff_requested_at),
        assignedUserId: conv.assigned_user_id,
        tags: conv.tags,
        csatScore: conv.csat_score,
        csatComment: conv.csat_comment,
        csatAt: isoOrNull(conv.csat_at),
        metadata: conv.metadata,
        lastMessageAt: iso(conv.last_message_at),
        closedAt: isoOrNull(conv.closed_at),
        createdAt: iso(conv.created_at),
        messages: (messagesByConversation.get(conv.id) ?? []).map((msg) => ({
          id: msg.id,
          role: msg.role,
          authorUserId: msg.author_user_id,
          content: msg.content,
          citations: msg.citations,
          status: msg.status,
          feedback: msg.feedback,
          feedbackAt: isoOrNull(msg.feedback_at),
          createdAt: iso(msg.created_at),
        })),
        internalNotes: (notesByConversation.get(conv.id) ?? []).map((note) => ({
          id: note.id,
          authorUserId: note.author_user_id,
          body: note.body,
          version: note.version,
          deletedAt: isoOrNull(note.deleted_at),
          deletedByUserId: note.deleted_by_user_id,
          createdAt: iso(note.created_at),
          updatedAt: iso(note.updated_at),
        })),
      })),
      attachments,
    };
  }

  async downloadAttachment(
    workspaceId: WorkspaceId,
    actorUserId: string,
    contactId: string,
    uploadId: string,
    expiresParam: string | undefined,
    sigParam: string | undefined,
  ): Promise<ExportedAttachmentDownload> {
    if (!isUuid(contactId) || !isUuid(uploadId)) throw new AppError('not_found');
    if (expiresParam === undefined || sigParam === undefined || sigParam === '') {
      throw new AppError('forbidden', { message: 'Missing export download signature.' });
    }
    const expiresMs = Number(expiresParam);
    if (!Number.isSafeInteger(expiresMs) || expiresMs <= this.clock.now().getTime()) {
      throw new AppError('forbidden', { message: 'Export download link has expired.' });
    }
    if (!this.verifySignature(workspaceId, contactId, uploadId, actorUserId, expiresMs, sigParam)) {
      throw new AppError('forbidden', { message: 'Invalid export download signature.' });
    }

    const rows = await this.ds.query<AttachmentRow[]>(
      `SELECT cu.id, cu.conversation_id, cu.file_id, cu.uploader_type,
              cu.sensitive_consent, cu.expires_at, cu.created_at,
              f.storage_key, f.filename, f.mime_type, f.size_bytes, f.sha256
         FROM customer_uploads cu
         JOIN files f ON f.id = cu.file_id AND f.workspace_id = cu.workspace_id
        WHERE cu.workspace_id = $1 AND cu.contact_id = $2 AND cu.id = $3`,
      [workspaceId, contactId, uploadId],
    );
    const row = rows[0];
    if (row === undefined) throw new AppError('not_found');

    if (!(await this.storage.exists(row.storage_key))) {
      throw new AppError('not_found');
    }
    const stream = await this.storage.get(row.storage_key);
    return {
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      stream,
    };
  }

  private toAttachmentEntry(
    row: AttachmentRow,
    sizeBytes: number,
    status: ExportedAttachmentEntry['status'],
    contentBase64: string | null,
    downloadPath: string | null,
    downloadExpiresAt: string | null,
  ): ExportedAttachmentEntry {
    return {
      id: row.id,
      conversationId: row.conversation_id,
      fileId: row.file_id,
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes,
      sha256: row.sha256,
      uploaderType: row.uploader_type,
      sensitiveConsent: row.sensitive_consent,
      createdAt: iso(row.created_at),
      expiresAt: iso(row.expires_at),
      status,
      contentBase64,
      downloadPath,
      downloadExpiresAt,
    };
  }

  private buildDownloadPath(
    workspaceId: WorkspaceId,
    contactId: string,
    uploadId: string,
    actorUserId: string,
    expiresMs: number,
  ): string {
    const sig = this.sign(
      this.signingKey(),
      workspaceId,
      contactId,
      uploadId,
      actorUserId,
      expiresMs,
    );
    return `/api/v1/workspaces/${workspaceId}/contacts/${contactId}/export/attachments/${uploadId}?expires=${String(expiresMs)}&sig=${sig}`;
  }

  private signingKey(): Buffer {
    const key = this.config.auth.secrets[0];
    if (key === undefined) {
      throw new Error('AUTH_SECRET is required to sign export download links');
    }
    return key;
  }

  private sign(
    key: Buffer,
    workspaceId: WorkspaceId,
    contactId: string,
    uploadId: string,
    actorUserId: string,
    expiresMs: number,
  ): string {
    return createHmac('sha256', key)
      .update(
        `contact-export:${workspaceId}:${contactId}:${uploadId}:${actorUserId}:${String(expiresMs)}`,
      )
      .digest('hex');
  }

  private verifySignature(
    workspaceId: WorkspaceId,
    contactId: string,
    uploadId: string,
    actorUserId: string,
    expiresMs: number,
    suppliedSig: string,
  ): boolean {
    return this.config.auth.secrets.some((key) =>
      timingSafeEqualStr(
        this.sign(key, workspaceId, contactId, uploadId, actorUserId, expiresMs),
        suppliedSig,
      ),
    );
  }
}
