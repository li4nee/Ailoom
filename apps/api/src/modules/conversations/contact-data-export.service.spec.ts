// SPDX-License-Identifier: AGPL-3.0-only
import type { Readable } from 'node:stream';

import type { DataSource } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';

import { FixedClock } from '../../common/clock';
import type { AppConfig } from '../../common/config';
import type { AuditWriter } from '../../common/ports/audit';
import { MemoryStorage } from '../../common/storage';
import { asWorkspaceId } from '../../db/ids';
import {
  CONTACT_EXPORT_DOWNLOAD_TTL_SECONDS,
  CONTACT_EXPORT_INLINE_MAX_BYTES,
  CONTACT_EXPORT_SCHEMA_VERSION,
  ContactDataExportService,
} from './contact-data-export.service';

const WS_ID = asWorkspaceId('01950000-0000-7000-8000-000000000001');
const OTHER_WS_ID = asWorkspaceId('01950000-0000-7000-8000-000000000099');
const CONTACT_ID = '01950000-0000-7000-8000-000000000002';
const CONV_ID = '01950000-0000-7000-8000-000000000003';
const UPLOAD_SMALL_ID = '01950000-0000-7000-8000-000000000004';
const UPLOAD_LARGE_ID = '01950000-0000-7000-8000-000000000005';
const UPLOAD_MISSING_ID = '01950000-0000-7000-8000-000000000006';
const ACTOR_ID = '01950000-0000-7000-8000-000000000007';

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function makeConfig(): AppConfig {
  return {
    auth: { secrets: [Buffer.from('0123456789abcdef0123456789abcdef')] },
  } as unknown as AppConfig;
}

describe('ContactDataExportService', () => {
  it('exports contact profile, conversations, messages, notes, attachment manifest, and audits without content', async () => {
    const storage = new MemoryStorage();
    const smallKey = `${WS_ID}/small-file`;
    const largeKey = `${WS_ID}/large-file`;
    const missingKey = `${WS_ID}/missing-file`;
    await storage.put(smallKey, Buffer.from('hello world'));
    await storage.put(largeKey, Buffer.alloc(CONTACT_EXPORT_INLINE_MAX_BYTES + 1, 0x41));

    let currentTime = new Date('2026-12-01T12:00:00.000Z');
    const now = currentTime;
    const clock = { now: () => currentTime };
    const auditRecord = vi.fn<AuditWriter['record']>(() => Promise.resolve());

    const query = vi.fn((sql: string, params?: unknown[]) => {
      if (sql.includes('FROM contacts')) {
        return Promise.resolve([
          {
            id: CONTACT_ID,
            workspace_id: WS_ID,
            external_id: 'ext-1',
            name: 'Ada Lovelace',
            email: 'ada@example.com',
            attributes: { plan: 'pro' },
            identity_verified_at: now,
            identity_verification_method: 'host_assertion',
            identity_verified_email: 'ada@example.com',
            identity_assertion_expires_at: null,
            first_seen_at: now,
            last_seen_at: now,
          },
        ]);
      }
      if (sql.includes('FROM conversations')) {
        return Promise.resolve([
          {
            id: CONV_ID,
            bot_id: '01950000-0000-7000-8000-000000000010',
            channel: 'web',
            status: 'closed',
            priority: 'normal',
            handoff_reason: null,
            handoff_requested_at: null,
            assigned_user_id: null,
            tags: ['billing'],
            csat_score: 5,
            csat_comment: 'Great!',
            csat_at: now,
            metadata: { locale: 'en' },
            last_message_at: now,
            closed_at: now,
            created_at: now,
          },
        ]);
      }
      if (sql.includes('FROM messages')) {
        return Promise.resolve([
          {
            id: '01950000-0000-7000-8000-000000000020',
            conversation_id: CONV_ID,
            role: 'visitor',
            author_user_id: null,
            content: 'Need invoice copy',
            citations: null,
            status: 'complete',
            feedback: null,
            feedback_at: null,
            created_at: now,
          },
        ]);
      }
      if (sql.includes('FROM conversation_internal_notes')) {
        return Promise.resolve([
          {
            id: '01950000-0000-7000-8000-000000000030',
            conversation_id: CONV_ID,
            author_user_id: ACTOR_ID,
            body: 'Internal follow-up note',
            version: 1,
            deleted_at: null,
            deleted_by_user_id: null,
            created_at: now,
            updated_at: now,
          },
        ]);
      }
      if (sql.includes('FROM customer_uploads')) {
        const allUploads = [
          {
            id: UPLOAD_SMALL_ID,
            conversation_id: CONV_ID,
            file_id: '01950000-0000-7000-8000-000000000040',
            uploader_type: 'visitor',
            sensitive_consent: true,
            expires_at: now,
            created_at: now,
            storage_key: smallKey,
            filename: 'receipt.txt',
            mime_type: 'text/plain',
            size_bytes: '11',
            sha256: 'abc',
          },
          {
            id: UPLOAD_LARGE_ID,
            conversation_id: CONV_ID,
            file_id: '01950000-0000-7000-8000-000000000041',
            uploader_type: 'agent',
            sensitive_consent: false,
            expires_at: now,
            created_at: now,
            storage_key: largeKey,
            filename: 'large.bin',
            mime_type: 'application/octet-stream',
            size_bytes: String(CONTACT_EXPORT_INLINE_MAX_BYTES + 1),
            sha256: 'def',
          },
          {
            id: UPLOAD_MISSING_ID,
            conversation_id: CONV_ID,
            file_id: '01950000-0000-7000-8000-000000000042',
            uploader_type: 'visitor',
            sensitive_consent: true,
            expires_at: now,
            created_at: now,
            storage_key: missingKey,
            filename: 'gone.pdf',
            mime_type: 'application/pdf',
            size_bytes: '100',
            sha256: 'ghi',
          },
        ];
        if (sql.includes('AND cu.id = $3')) {
          return Promise.resolve(allUploads.filter((u) => u.id === params?.[2]));
        }
        return Promise.resolve(allUploads);
      }
      return Promise.resolve([]);
    });

    const service = new ContactDataExportService(
      { query } as unknown as DataSource,
      storage,
      { record: auditRecord },
      makeConfig(),
      clock,
    );

    const archive = await service.exportContact(WS_ID, ACTOR_ID, CONTACT_ID);

    expect(archive.schemaVersion).toBe(CONTACT_EXPORT_SCHEMA_VERSION);
    expect(archive.workspaceId).toBe(WS_ID);
    expect(archive.contact.email).toBe('ada@example.com');
    expect(archive.conversations).toHaveLength(1);
    expect(archive.conversations[0]?.messages).toHaveLength(1);
    expect(archive.conversations[0]?.internalNotes).toHaveLength(1);
    expect(archive.attachments).toHaveLength(3);

    const small = archive.attachments[0];
    expect(small?.status).toBe('included');
    expect(small?.contentBase64).toBe(Buffer.from('hello world').toString('base64'));
    expect(small?.downloadPath).toContain(
      `/contacts/${CONTACT_ID}/export/attachments/${UPLOAD_SMALL_ID}`,
    );

    const large = archive.attachments[1];
    expect(large?.status).toBe('too_large');
    expect(large?.contentBase64).toBeNull();
    expect(large?.downloadPath).toContain(
      `/contacts/${CONTACT_ID}/export/attachments/${UPLOAD_LARGE_ID}`,
    );

    const missing = archive.attachments[2];
    expect(missing?.status).toBe('missing');
    expect(missing?.contentBase64).toBeNull();
    expect(missing?.downloadPath).toBeNull();

    // Audit entry records counts only — no email, message content, or filenames.
    expect(auditRecord).toHaveBeenCalledWith({
      workspaceId: WS_ID,
      actorUserId: ACTOR_ID,
      action: 'contact.data_exported',
      targetType: 'contact',
      targetId: CONTACT_ID,
      metadata: {
        conversations: 1,
        messages: 1,
        internalNotes: 1,
        attachments: 3,
      },
    });
    const auditSerialized = JSON.stringify(auditRecord.mock.calls);
    expect(auditSerialized).not.toContain('ada@example.com');
    expect(auditSerialized).not.toContain('receipt.txt');
    expect(auditSerialized).not.toContain('Need invoice copy');

    // Expiring download works before expiry, fails after expiry or with tampered signature/actor/workspace.
    const url = new URL(`https://example.test${large?.downloadPath ?? ''}`);
    const expires = url.searchParams.get('expires') ?? undefined;
    const sig = url.searchParams.get('sig') ?? undefined;

    const downloaded = await service.downloadAttachment(
      WS_ID,
      ACTOR_ID,
      CONTACT_ID,
      UPLOAD_LARGE_ID,
      expires,
      sig,
    );
    expect(downloaded.filename).toBe('large.bin');
    expect((await readAll(downloaded.stream)).length).toBe(CONTACT_EXPORT_INLINE_MAX_BYTES + 1);

    await expect(
      service.downloadAttachment(OTHER_WS_ID, ACTOR_ID, CONTACT_ID, UPLOAD_LARGE_ID, expires, sig),
    ).rejects.toMatchObject({ code: 'forbidden' });

    await expect(
      service.downloadAttachment(WS_ID, ACTOR_ID, CONTACT_ID, UPLOAD_LARGE_ID, expires, 'bad-sig'),
    ).rejects.toMatchObject({ code: 'forbidden' });

    currentTime = new Date(
      currentTime.getTime() + (CONTACT_EXPORT_DOWNLOAD_TTL_SECONDS + 1) * 1000,
    );
    await expect(
      service.downloadAttachment(WS_ID, ACTOR_ID, CONTACT_ID, UPLOAD_LARGE_ID, expires, sig),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('throws not_found for an invalid UUID or missing contact', async () => {
    const query = vi.fn(() => Promise.resolve([]));
    const service = new ContactDataExportService(
      { query } as unknown as DataSource,
      new MemoryStorage(),
      { record: vi.fn(() => Promise.resolve()) },
      makeConfig(),
      new FixedClock(new Date('2026-12-01T12:00:00.000Z')),
    );

    await expect(service.exportContact(WS_ID, ACTOR_ID, 'not-a-uuid')).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(service.exportContact(WS_ID, ACTOR_ID, CONTACT_ID)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
