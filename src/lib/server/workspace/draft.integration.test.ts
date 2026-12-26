import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { DraftBodyReloadRequiredError, DraftConflictError, DraftNotFoundError, saveWorkspaceDraft } from './draft';
import type { WorkspaceContext } from './shared';

class Statement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly db: Database, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.db.query(this.sql).get(...this.values) as T | null) ?? null; }
  async all<T>() { return { success: true, results: this.db.query(this.sql).all(...this.values) as T[] }; }
  async run() { const results = this.db.query(this.sql).all(...this.values); return { success: true, results, meta: { changes: Number((this.db.query('SELECT changes() AS changes').get() as { changes: number }).changes) } }; }
}

class D1 {
  constructor(readonly database: Database) {}
  prepare(sql: string) { return new Statement(this.database, sql) as unknown as D1PreparedStatement; }
  beforeBatch?: () => void;
  afterCommit?: () => void;
  async batch(statements: D1PreparedStatement[]) {
    this.beforeBatch?.();
    this.database.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec('COMMIT');
      this.afterCommit?.();
      return results;
    } catch (error) {
      if (this.database.inTransaction) this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

class Bucket {
  readonly objects = new Set<string>();
  readonly values = new Map<string, Uint8Array>();
  async put(key: string, value?: Uint8Array) { this.objects.add(key); if (value) this.values.set(key, new Uint8Array(value)); }
  async get(key: string) {
    const bytes = this.values.get(key);
    if (!bytes) return null;
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer } as unknown as R2Object;
  }
  async delete(key: string) { this.objects.delete(key); }
}

const fixture = () => {
  const database = new Database(':memory:');
  database.exec(readFileSync(new URL('../../../../schema.sql', import.meta.url), 'utf8'));
  database.query(`INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone, forwarding_enabled, signature, incoming_sequence)
    VALUES ('user-1', 'owner@example.test', 'Owner', 'Owner', 'owner@example.test', '', '', 'UTC', 0, '', 0)`).run();
  const DB = new D1(database);
  const session: WorkspaceContext = { id: 'session-1', userId: 'user-1', profile: {
    name: 'Owner', role: 'Owner', email: 'owner@example.test', company: '', location: '', timezone: 'UTC', forwardingEnabled: false, signature: ''
  }, incomingSequence: 0, createdAt: '', updatedAt: '', storage: 'd1' };
  const bucket = new Bucket();
  return { database, DB, bucket, env: { DB, BUCKET: bucket } as never, session };
};

const input = (extra: Record<string, unknown> = {}) => ({ toEmail: 'alice@example.net', cc: '', subject: 'Subject', body: 'Body', ...extra });

describe('draft optimistic concurrency', () => {
  test('returns current attachment presence after a draft save', async () => {
    const { env, session, database } = fixture();
    const created = await saveWorkspaceDraft(env, session, input());
    expect(created.message.hasAttachments).toBe(false);
    database.query(`INSERT INTO workspace_attachments
      (id, user_id, message_id, filename, content_type, size, r2_key, relation_type)
      VALUES ('draft-file', 'user-1', ?, 'draft.txt', 'text/plain', 4, 'draft/file', 'draft')`)
      .run(created.message.id);
    const updated = await saveWorkspaceDraft(env, session, input({ draftId: created.message.id, expectedUpdatedAt: created.message.sentAt }));
    expect(updated.message.hasAttachments).toBe(true);
    database.query("DELETE FROM workspace_attachments WHERE id = 'draft-file'").run();
    const removed = await saveWorkspaceDraft(env, session, input({ draftId: created.message.id, expectedUpdatedAt: updated.message.sentAt }));
    expect(removed.message.hasAttachments).toBe(false);
  });

  test('persists a server-owned sender snapshot and ignores an untrusted Reply-To header', async () => {
    const { env, session, database } = fixture();
    database.query(`INSERT INTO mail_domains (id, owner_user_id, domain_name, cloudflare_zone_id, worker_name)
      VALUES ('domain-1', 'user-1', 'example.test', 'zone-1', 'flaremail')`).run();
    database.query(`INSERT INTO mail_addresses (
        id, owner_user_id, domain_id, email, local_part, display_name, signature, lifecycle_status
      ) VALUES ('address-1', 'user-1', 'domain-1', 'mail@example.test', 'mail', 'Mail team', '-- Mail team', 'active')`).run();

    const draft = await saveWorkspaceDraft(env, session, input({
      senderAddressId: 'address-1',
      replyTo: ['attacker@outside.test']
    }));
    expect(draft.message).toMatchObject({
      senderAddressId: 'address-1', fromName: 'Mail team', fromEmail: 'mail@example.test', replyToAddresses: []
    });
    expect(database.query(`SELECT sender_address_id, from_name, from_email, reply_to_json FROM workspace_drafts WHERE id = ?`)
      .get(draft.message.id)).toEqual({
      sender_address_id: 'address-1', from_name: 'Mail team', from_email: 'mail@example.test', reply_to_json: '[]'
    });

    await expect(saveWorkspaceDraft(env, session, input({ senderAddressId: 'address-from-another-owner' })))
      .rejects.toMatchObject({ code: 'DRAFT_SENDER_NOT_AVAILABLE' });
  });

  test('separates create, versioned update, conflict, overwrite and save-as-copy', async () => {
    const { DB, env, session, database } = fixture();
    const created = await saveWorkspaceDraft(env, session, input());
    const current = created.message;
    const updated = await saveWorkspaceDraft(env, session, input({ draftId: current.id, expectedUpdatedAt: current.sentAt, body: 'Server version' }));
    const consecutive = await saveWorkspaceDraft(env, session, input({ draftId: current.id, expectedUpdatedAt: updated.message.sentAt, body: 'Consecutive version' }));
    expect(consecutive.message.sentAt > updated.message.sentAt).toBe(true);
    expect(consecutive.message.body).toBe('Consecutive version');
    await expect(saveWorkspaceDraft(env, session, input({ draftId: current.id, expectedUpdatedAt: '2000-01-01T00:00:00.000Z', body: 'Stale local version' })))
      .rejects.toBeInstanceOf(DraftConflictError);
    const overwritten = await saveWorkspaceDraft(env, session, input({ draftId: current.id, expectedUpdatedAt: consecutive.message.sentAt, body: 'Explicit overwrite', overwrite: true }));
    expect(overwritten.message.body).toBe('Explicit overwrite');
    const copy = await saveWorkspaceDraft(env, session, input({ draftId: current.id, saveAsCopy: true, body: 'Copy' }));
    expect(copy.message.id).not.toBe(current.id);
    expect((database.query('SELECT body FROM workspace_drafts WHERE id = ?').get(current.id) as { body: string }).body).toBe('Explicit overwrite');
    database.query('DELETE FROM workspace_drafts WHERE id = ?').run(consecutive.message.id);
    await expect(saveWorkspaceDraft(env, session, input({ draftId: consecutive.message.id, expectedUpdatedAt: consecutive.message.sentAt })))
      .rejects.toBeInstanceOf(DraftNotFoundError);
    void DB;
  });

  test('does not mutate body metadata or R2 on a large draft CAS conflict', async () => {
    const { DB, env, session, database, bucket } = fixture();
    const large = '正文😀'.repeat(90_000);
    const created = await saveWorkspaceDraft(env, session, input({ body: large }));
    const before = database.query('SELECT body_object_id FROM workspace_drafts WHERE id = ?').get(created.message.id) as { body_object_id: string | null };
    expect(before.body_object_id).toBeString();
    expect(bucket.objects.size).toBe(1);
    const objectCount = Number((database.query('SELECT COUNT(*) AS count FROM mail_body_objects').get() as { count: number }).count);
    await expect(saveWorkspaceDraft(env, session, input({ draftId: created.message.id, expectedUpdatedAt: '2000-01-01T00:00:00.000Z', bodyRevision: created.bodyRevision, body: `${large}changed` })))
      .rejects.toBeInstanceOf(DraftConflictError);
    expect(Number((database.query('SELECT COUNT(*) AS count FROM mail_body_objects').get() as { count: number }).count)).toBe(objectCount);
    expect(database.query('SELECT state FROM mail_body_objects').get()).toEqual({ state: 'active' });
    expect(bucket.objects.size).toBe(1);
    void DB;
  });

  test('preserves a canonical pointer for an unchanged legacy projection and rejects projection edits', async () => {
    const { DB, env, session, database, bucket } = fixture();
    const large = 'tail-safe😀'.repeat(40_000);
    const created = await saveWorkspaceDraft(env, session, input({ body: large }));
    const row = database.query('SELECT body, body_object_id, updated_at FROM workspace_drafts WHERE id = ?').get(created.message.id) as {
      body: string; body_object_id: string; updated_at: string;
    };
    const metadataOnly = await saveWorkspaceDraft(env, session, input({
      draftId: created.message.id,
      expectedUpdatedAt: row.updated_at,
      subject: 'Metadata changed',
      body: row.body
    }));
    expect(metadataOnly.bodyRevision).toBe(row.body_object_id);
    expect(bucket.objects.size).toBe(1);
    expect((database.query('SELECT body_object_id FROM workspace_drafts WHERE id = ?').get(created.message.id) as { body_object_id: string }).body_object_id)
      .toBe(row.body_object_id);
    await expect(saveWorkspaceDraft(env, session, input({
      draftId: created.message.id,
      expectedUpdatedAt: metadataOnly.message.sentAt,
      body: `${row.body}unsafe edit`
    }))).rejects.toBeInstanceOf(DraftBodyReloadRequiredError);
    void DB;
  });

  test('round-trips a small sanitized HTML draft through canonical storage', async () => {
    const { env, session, database } = fixture();
    const created = await saveWorkspaceDraft(env, session, input({ body: '', html: '<p>Hello</p><script>alert(1)</script>' }));
    expect(created.html).toBe('<p>Hello</p>');
    expect(created.message.body).toBe('Hello');
    expect(created.bodyRevision).toBeString();
    expect((database.query('SELECT body_object_id FROM workspace_drafts WHERE id = ?').get(created.message.id) as { body_object_id: string | null }).body_object_id)
      .toBe(created.bodyRevision);

    const updated = await saveWorkspaceDraft(env, session, input({
      draftId: created.message.id,
      expectedUpdatedAt: created.message.sentAt,
      bodyRevision: created.bodyRevision,
      body: 'Hello',
      html: '<p>Hello <strong>again</strong></p>'
    }));
    expect(updated.html).toBe('<p>Hello <strong>again</strong></p>');
  });
});

describe('active draft version contract', () => {
  for (const [label, sql, code] of [
    ['attachment change', 'UPDATE workspace_drafts SET attachment_revision = 1', 'DRAFT_CONFLICT'],
    ['timestamp change', "UPDATE workspace_drafts SET updated_at = '2099-01-01T00:00:00.000Z'", 'DRAFT_CONFLICT'],
    ['pointer change', 'UPDATE workspace_drafts SET body_object_id = NULL', 'DRAFT_CONFLICT'],
    ['metadata replacement', "UPDATE mail_body_objects SET r2_key = 'other'", 'DRAFT_CONFLICT'],
    ['trash', "UPDATE workspace_drafts SET deleted_at = '2099-01-01T00:00:00.000Z'", 'DRAFT_NOT_FOUND'],
    ['delete', 'DELETE FROM workspace_drafts', 'DRAFT_NOT_FOUND']
  ] as const) {
    test(`rolls back the entire staged update after concurrent ${label}`, async () => {
      const { DB, database, bucket, env, session } = fixture();
      const { receipt } = await saveWorkspaceDraft(env, session, input({ html: '<p>Original</p>' }));
      DB.beforeBatch = () => database.exec(sql);
      await expect(saveWorkspaceDraft(env, session, input({
        draftId: receipt.id, expectedUpdatedAt: receipt.updatedAt, bodyRevision: receipt.bodyRevision,
        attachmentRevision: 0, overwrite: true, subject: 'attempt', html: '<p>Edit</p>'
      }))).rejects.toMatchObject({ code });
      expect(database.query("SELECT id FROM workspace_drafts WHERE subject = 'attempt'").get()).toBeNull();
      expect(database.query('SELECT id, state FROM mail_body_objects').all()).toEqual([{ id: receipt.bodyRevision, state: 'active' }]);
      expect(bucket.objects.size).toBe(1);
    });
  }

  test('rejects foreign, stale, missing and malformed observations even with legacy overwrite', async () => {
    const { session, env, database } = fixture();
    const { receipt } = await saveWorkspaceDraft(env, session, input());
    const version = { draftId: receipt.id, expectedUpdatedAt: receipt.updatedAt, bodyRevision: null, attachmentRevision: 0 };
    await expect(saveWorkspaceDraft(env, { ...session, userId: 'foreign' }, input(version), true))
      .rejects.toMatchObject({ code: 'DRAFT_NOT_FOUND' });
    for (const extra of [{ draftId: '' }, { overwrite: 'true' }, { expectedUpdatedAt: [] }, { attachmentRevision: -1 }, { ownerUserId: 'other' }]) {
      await expect(saveWorkspaceDraft(env, session, input({ ...version, ...extra }))).rejects.toMatchObject({ code: 'DRAFT_VERSION_INVALID' });
    }
    for (const extra of [{ expectedUpdatedAt: undefined }, { bodyRevision: 'old' }, { attachmentRevision: 1 }]) {
      await expect(saveWorkspaceDraft(env, session, input({ ...version, overwrite: true, ...extra })))
        .rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
    }
    database.exec('UPDATE workspace_drafts SET attachment_revision = 1');
    await expect(saveWorkspaceDraft(env, session, input({ ...version, attachmentRevision: undefined })))
      .rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
  });

  test('does not adopt newer server versions when forming a committed receipt', async () => {
    const { DB, database, env, session } = fixture();
    DB.afterCommit = () => database.exec("UPDATE workspace_drafts SET updated_at = '2099-01-01T00:00:00.000Z', attachment_revision = 9");
    const saved = await saveWorkspaceDraft(env, session, input());
    expect(saved.receipt).toMatchObject({ updatedAt: saved.message.sentAt, attachmentRevision: 0, bodyRevision: null });
    expect(saved.receipt.updatedAt).not.toContain('2099');
  });

  test('lost commit acknowledgement preserves the active R2 bytes and refuses replay', async () => {
    const { DB, database, env, bucket, session } = fixture();
    const { receipt } = await saveWorkspaceDraft(env, session, input({ html: '<p>Original</p>' }));
    const update = input({ draftId: receipt.id, expectedUpdatedAt: receipt.updatedAt, bodyRevision: receipt.bodyRevision,
      attachmentRevision: 0, html: '<p>Committed</p>' });
    DB.afterCommit = () => { throw new Error('lost acknowledgement'); };
    await expect(saveWorkspaceDraft(env, session, update, true)).rejects.toMatchObject({
      code: 'DRAFT_SAVE_UNKNOWN', retryable: false, details: { draftId: receipt.id }
    });
    const row = database.query(`SELECT r2_key FROM mail_body_objects b JOIN workspace_drafts d ON d.body_object_id = b.id
      WHERE b.state = 'active' AND d.id = ?`).get(receipt.id) as { r2_key: string };
    expect(bucket.objects.has(row.r2_key)).toBe(true);
    expect(database.query("SELECT state FROM mail_body_objects WHERE id = ?").get(receipt.bodyRevision)).toEqual({ state: 'delete_pending' });
    await expect(saveWorkspaceDraft(env, session, update, true)).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
  });
});
