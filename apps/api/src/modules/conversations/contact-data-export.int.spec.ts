// SPDX-License-Identifier: AGPL-3.0-only
import type { DataSource } from 'typeorm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getTestDataSource, resetDatabase } from '../../../test/helpers/db';
import { createUser, createWorkspace } from '../../../test/helpers/factories';
import { FixedClock } from '../../common/clock';
import type { AppConfig } from '../../common/config';
import type { AuditWriter } from '../../common/ports/audit';
import { MemoryStorage } from '../../common/storage';
import { asWorkspaceId } from '../../db/ids';
import {
  CONTACT_EXPORT_INLINE_MAX_BYTES,
  ContactDataExportService,
} from './contact-data-export.service';

let ds: DataSource;
let storage: MemoryStorage;
let audit: AuditWriter;
let auditRecord: ReturnType<typeof vi.fn<AuditWriter['record']>>;
let exporter: ContactDataExportService;

beforeAll(async () => {
  ds = await getTestDataSource();
});

beforeEach(async () => {
  await resetDatabase(ds);
  storage = new MemoryStorage();
  auditRecord = vi.fn(() => Promise.resolve());
  audit = { record: auditRecord };
  exporter = new ContactDataExportService(
    ds,
    storage,
    audit,
    {
      auth: { secrets: [Buffer.from('0123456789abcdef0123456789abcdef')] },
    } as unknown as AppConfig,
    new FixedClock(new Date('2026-12-01T12:00:00.000Z')),
  );
});

async function one(sql: string, params: unknown[]): Promise<string> {
  const rows = await ds.query<{ id: string }[]>(`${sql} RETURNING id`, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no row from ${sql}`);
  return id;
}

describe('contact data export (integration)', () => {
  it('isolates exported records to one contact and workspace without leaking secrets', async () => {
    const { user } = await createUser({ ds }, { email: 'owner@example.com' });
    const wsA = await createWorkspace({ ds }, user, 'Workspace A');
    const wsB = await createWorkspace({ ds }, user, 'Workspace B');

    const secretCiphertext = 'ENCRYPTED_PROVIDER_SECRET_SHOULD_NEVER_EXPORT';
    const credA = await one(
      `INSERT INTO provider_credentials (workspace_id, provider, label, encrypted_secret)
       VALUES ($1, 'mock', 'Secret cred', $2)`,
      [wsA.id, Buffer.from(secretCiphertext)],
    );
    const botA = await one(
      `INSERT INTO bots (workspace_id, name, public_key, chat_credential_id, chat_model,
                         embedding_credential_id, embedding_model, embedding_dim)
       VALUES ($1, 'Bot A', 'pk_export_a', $2, 'mock:model', $2, 'local:test', 384)`,
      [wsA.id, credA],
    );

    const target = await one(
      `INSERT INTO contacts (workspace_id, email, name, external_id, attributes)
       VALUES ($1, 'target@example.com', 'Target Visitor', 'ext-target', '{"tier":"vip"}'::jsonb)`,
      [wsA.id],
    );
    const otherContact = await one(
      `INSERT INTO contacts (workspace_id, email, name)
       VALUES ($1, 'other@example.com', 'Other Visitor')`,
      [wsA.id],
    );

    const targetConv = await one(
      `INSERT INTO conversations (workspace_id, bot_id, contact_id, visitor_ip_hash)
       VALUES ($1, $2, $3, 'hashed-ip-secret')`,
      [wsA.id, botA, target],
    );
    const otherConv = await one(
      `INSERT INTO conversations (workspace_id, bot_id, contact_id)
       VALUES ($1, $2, $3)`,
      [wsA.id, botA, otherContact],
    );

    await ds.query(
      `INSERT INTO messages (workspace_id, conversation_id, role, content)
       VALUES ($1, $2, 'visitor', 'Target message content')`,
      [wsA.id, targetConv],
    );
    await ds.query(
      `INSERT INTO messages (workspace_id, conversation_id, role, content)
       VALUES ($1, $2, 'visitor', 'Other contact secret message')`,
      [wsA.id, otherConv],
    );
    await ds.query(
      `INSERT INTO conversation_internal_notes (workspace_id, conversation_id, author_user_id, body)
       VALUES ($1, $2, $3, 'Staff note for target')`,
      [wsA.id, targetConv, user.id],
    );

    const smallKey = `${wsA.id}/export-small`;
    const largeKey = `${wsA.id}/export-large`;
    const missingKey = `${wsA.id}/export-missing`;
    await storage.put(smallKey, Buffer.from('small-attachment'));
    await storage.put(largeKey, Buffer.alloc(CONTACT_EXPORT_INLINE_MAX_BYTES + 10, 0x42));

    const smallFile = await one(
      `INSERT INTO files (workspace_id, storage_key, filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 'small.txt', 'text/plain', 16, 'sha-small')`,
      [wsA.id, smallKey],
    );
    const largeFile = await one(
      `INSERT INTO files (workspace_id, storage_key, filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 'large.bin', 'application/octet-stream', $3, 'sha-large')`,
      [wsA.id, largeKey, CONTACT_EXPORT_INLINE_MAX_BYTES + 10],
    );
    const missingFile = await one(
      `INSERT INTO files (workspace_id, storage_key, filename, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 'missing.txt', 'text/plain', 42, 'sha-missing')`,
      [wsA.id, missingKey],
    );

    for (const [fileId] of [[smallFile], [largeFile], [missingFile]]) {
      await ds.query(
        `INSERT INTO customer_uploads (workspace_id, bot_id, contact_id, conversation_id, file_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '30 days')`,
        [wsA.id, botA, target, targetConv, fileId],
      );
    }

    // Cross-workspace isolation: wsB cannot export wsA's contact.
    await expect(
      exporter.exportContact(asWorkspaceId(wsB.id), user.id, target),
    ).rejects.toMatchObject({ code: 'not_found' });

    const archive = await exporter.exportContact(asWorkspaceId(wsA.id), user.id, target);
    const json = JSON.stringify(archive);

    expect(archive.contact.id).toBe(target);
    expect(archive.contact.attributes).toEqual({ tier: 'vip' });
    expect(archive.conversations).toHaveLength(1);
    expect(archive.conversations[0]?.messages.map((m) => m.content)).toEqual([
      'Target message content',
    ]);
    expect(archive.conversations[0]?.internalNotes.map((n) => n.body)).toEqual([
      'Staff note for target',
    ]);
    expect(archive.attachments.map((a) => a.status)).toEqual(['included', 'too_large', 'missing']);

    // Never leaks other contacts, secrets, or visitor IP hashes.
    expect(json).not.toContain('Other contact secret message');
    expect(json).not.toContain('other@example.com');
    expect(json).not.toContain(secretCiphertext);
    expect(json).not.toContain('hashed-ip-secret');
  });
});
