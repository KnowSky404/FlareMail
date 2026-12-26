import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { emptyWorkspaceTrash, listWorkspaceTrash, moveWorkspaceMessageToTrash, permanentlyDeleteWorkspaceTrash, restoreWorkspaceTrash } from './trash';
import type { WorkspaceContext } from './shared';
import { mutateTelegramMail, readTelegramMail } from '../telegram/mail-actions';

class Statement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly db: Database, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.db.query(this.sql).get(...this.values) as T | null) ?? null; }
  async all<T>() { return { results: this.db.query(this.sql).all(...this.values) as T[] }; }
  async run() { const result = this.db.query(this.sql).run(...this.values); return { meta: { changes: Number(result.changes) } }; }
}
class D1 {
  beforeBatch?: () => Promise<void>;
  constructor(readonly db: Database) {}
  prepare(sql: string) { return new Statement(this.db, sql) as unknown as D1PreparedStatement; }
  async batch(statements: D1PreparedStatement[]) {
    const beforeBatch = this.beforeBatch;
    this.beforeBatch = undefined;
    await beforeBatch?.();
    this.db.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await (statement as unknown as Statement).run());
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
class Bucket {
  readonly objects = new Set<string>();
  failDelete = false;
  async delete(key: string) {
    if (this.failDelete) throw new Error('delete unavailable');
    this.objects.delete(key);
  }
}

const databases: Database[] = [];
const session: WorkspaceContext = {
  id: 'session-1', userId: 'owner-1', storage: 'd1', incomingSequence: 0, createdAt: '', updatedAt: '',
  profile: { name: 'Owner', role: 'Owner', email: 'owner@example.test', company: '', location: '', timezone: 'UTC', forwardingEnabled: false, signature: '' }
};
const attachmentKey = 'outbound/v1/2026-08-19/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.bin';
const bodyKey = `body/v1/workspace_message/sent-1/33333333-3333-4333-8333-333333333333-${'a'.repeat(64)}.json`;

function fixture() {
  const db = new Database(':memory:');
  databases.push(db);
  db.exec(readFileSync(resolve(import.meta.dir, '../../../../schema.sql'), 'utf8'));
  db.query(`INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at) VALUES ('sent-1', 'owner-1', 'sent', 'Owner', 'owner@example.test', 'Bob', 'bob@example.test', 'Subject', 'Preview', 'Body', '2026-08-19T00:00:00Z')`).run();
  db.query(`INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at) VALUES ('other-1', 'other', 'sent', 'Other', 'other@example.test', 'Bob', 'bob@example.test', 'Other', 'Preview', 'Body', '2026-08-19T00:00:00Z')`).run();
  db.query(`INSERT INTO workspace_drafts (id, user_id, to_email, subject, body, updated_at) VALUES ('draft-1', 'owner-1', 'bob@example.test', 'Draft', 'Body', '2026-08-19T00:00:00Z')`).run();
  db.query(`INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key, text_body, direction) VALUES ('in-1', 'owner-1', 'bob@example.test', 'owner@example.test', 'Inbound', '2026-08-19T00:00:00Z', 'Snippet', 'inbound/2026-08-19/in-1/message.eml', 'Body', 'inbound')`).run();
  db.query(`INSERT INTO workspace_attachments (id, user_id, message_id, filename, r2_key) VALUES ('11111111-1111-4111-8111-111111111111', 'owner-1', 'sent-1', 'a.txt', '${attachmentKey}')`).run();
  db.query(`INSERT INTO workspace_outbound_statuses (message_id, user_id, status) VALUES ('sent-1', 'owner-1', 'sent')`).run();
  db.query(`INSERT INTO mail_body_objects (id, owner_user_id, entity_type, entity_id, r2_key, size_bytes, sha256, created_at, updated_at) VALUES ('33333333-3333-4333-8333-333333333333', 'owner-1', 'workspace_message', 'sent-1', '${bodyKey}', 1, 'hash', '2026-08-19T00:00:00Z', '2026-08-19T00:00:00Z')`).run();
  return { db, DB: new D1(db), bucket: new Bucket() };
}

afterEach(() => { while (databases.length) databases.pop()?.close(); });

describe('workspace trash', () => {
  test('an explicitly trashed quarantined message leaves quarantine and can be restored normally', async () => {
    const { db, DB, bucket } = fixture();
    const env = { DB, BUCKET: bucket } as never;
    db.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at)
      VALUES ('quarantine', 'owner-1', 'in-1', '2026-11-01T00:00:00.000Z')`).run();
    await moveWorkspaceMessageToTrash(env, session, 'email:in-1');
    expect(db.query("SELECT quarantined_at FROM workspace_email_states WHERE id = 'quarantine'").get()).toEqual({ quarantined_at: null });
    expect((await listWorkspaceTrash(env, session)).items.map((item) => item.id)).toContain('email:in-1');
    await restoreWorkspaceTrash(env, session, 'email:in-1');
    expect(db.query("SELECT deleted_at, quarantined_at FROM workspace_email_states WHERE id = 'quarantine'").get())
      .toEqual({ deleted_at: null, quarantined_at: null });
  });

  test('moves workspace, draft and inbound rows without exposing them in the mailbox', async () => {
    const { db, DB, bucket } = fixture();
    const env = { DB, BUCKET: bucket } as never;
    await moveWorkspaceMessageToTrash(env, session, 'sent-1');
    await moveWorkspaceMessageToTrash(env, session, 'draft-1');
    await moveWorkspaceMessageToTrash(env, session, 'email:in-1');
    expect(db.query(`SELECT deleted_at FROM workspace_messages WHERE id = 'sent-1'`).get()).not.toEqual({ deleted_at: null });
    expect((await listWorkspaceTrash(env, session)).items.map((item) => item.id).sort()).toEqual(['draft-1', 'email:in-1', 'sent-1']);
    expect((await restoreWorkspaceTrash(env, session, 'email:in-1'))?.restoredId).toBe('email:in-1');
    expect((await restoreWorkspaceTrash(env, session, 'email:in-1'))?.idempotent).toBe(true);
    expect((await moveWorkspaceMessageToTrash(env, session, 'sent-1'))?.idempotent).toBe(true);
  });

  test('prevents cross-owner mutation and permanently cleans D1 and R2 resources idempotently', async () => {
    const { db, DB, bucket } = fixture();
    bucket.objects.add('inbound/in-1/message.eml'); bucket.objects.add(attachmentKey); bucket.objects.add(bodyKey);
    const env = { DB, BUCKET: bucket } as never;
    expect(await moveWorkspaceMessageToTrash(env, session, 'other-1')).toBeNull();
    await moveWorkspaceMessageToTrash(env, session, 'sent-1');
    expect((await permanentlyDeleteWorkspaceTrash(env, session, 'sent-1')).idempotent).toBe(false);
    expect((await permanentlyDeleteWorkspaceTrash(env, session, 'sent-1')).idempotent).toBe(true);
    expect(db.query(`SELECT COUNT(*) AS count FROM workspace_attachments WHERE message_id = 'sent-1'`).get()).toEqual({ count: 0 });
    expect(db.query(`SELECT COUNT(*) AS count FROM mail_body_objects WHERE entity_id = 'sent-1'`).get()).toEqual({ count: 0 });
    expect(db.query(`SELECT COUNT(*) AS count FROM workspace_outbound_statuses WHERE message_id = 'sent-1'`).get()).toEqual({ count: 0 });
    expect(bucket.objects.size).toBe(1);
  });

  test('empty trash is bounded and reports deleted count', async () => {
    const { DB, bucket } = fixture();
    const env = { DB, BUCKET: bucket } as never;
    await moveWorkspaceMessageToTrash(env, session, 'sent-1');
    await moveWorkspaceMessageToTrash(env, session, 'draft-1');
    const result = await emptyWorkspaceTrash(env, session);
    expect(result.deleted).toBe(2);
    expect(result.metrics.trashCount).toBe(0);
  });

  test('persists and retries R2 cleanup after the owned D1 deletion commits', async () => {
    const { db, DB, bucket } = fixture();
    bucket.objects.add(attachmentKey);
    bucket.objects.add(bodyKey);
    bucket.failDelete = true;
    const env = { DB, BUCKET: bucket } as never;
    await moveWorkspaceMessageToTrash(env, session, 'sent-1');
    const result = await permanentlyDeleteWorkspaceTrash(env, session, 'sent-1');
    expect(result).toMatchObject({ deletedId: 'sent-1', idempotent: false, cleanupPending: true });
    expect(db.query(`SELECT id FROM workspace_messages WHERE id = 'sent-1'`).get()).toBeNull();
    expect(db.query(`SELECT id FROM workspace_attachments WHERE message_id = 'sent-1'`).get()).toBeNull();
    expect(bucket.objects.has(attachmentKey)).toBe(true);
    expect(db.query(`SELECT COUNT(*) AS count FROM workspace_r2_cleanup_queue WHERE entity_id = 'sent-1'`).get())
      .toEqual({ count: 2 });

    bucket.failDelete = false;
    db.query(`UPDATE workspace_r2_cleanup_queue SET next_attempt_at = '1970-01-01T00:00:00.000Z' WHERE entity_id = 'sent-1'`).run();
    expect(await permanentlyDeleteWorkspaceTrash(env, session, 'sent-1')).toMatchObject({
      deletedId: 'sent-1', idempotent: true
    });
    expect(bucket.objects.has(attachmentKey)).toBe(false);
    expect(db.query(`SELECT COUNT(*) AS count FROM workspace_r2_cleanup_queue WHERE entity_id = 'sent-1' AND status = 'completed'`).get())
      .toEqual({ count: 2 });
  });

  test('an inbound purge preserves restored mail and all D1 and R2 resources if Telegram restores before commit', async () => {
    const { db, DB, bucket } = fixture();
    const env = { DB, BUCKET: bucket } as never;
    const rawKey = 'inbound/2026-08-19/in-1/message.eml';
    const attachmentId = '11111111-1111-4111-8111-111111111112';
    const inboundAttachmentKey = `inbound/2026-08-19/in-1/attachments/${attachmentId}/a.txt`;
    const bodyId = '33333333-3333-4333-8333-333333333334';
    const inboundBodyKey = `body/v1/email_message/in-1/${bodyId}-${'b'.repeat(64)}.json`;
    [rawKey, inboundAttachmentKey, inboundBodyKey].forEach((key) => bucket.objects.add(key));
    db.query(`INSERT INTO workspace_attachments (id, user_id, message_id, filename, r2_key)
      VALUES (?, 'owner-1', 'in-1', 'a.txt', ?)`).run(attachmentId, inboundAttachmentKey);
    db.query(`INSERT INTO mail_body_objects (id, owner_user_id, entity_type, entity_id, r2_key, size_bytes, sha256, created_at, updated_at)
      VALUES (?, 'owner-1', 'email_message', 'in-1', ?, 1, 'hash', '2026-08-19T00:00:00Z', '2026-08-19T00:00:00Z')`).run(bodyId, inboundBodyKey);
    const id = 'email:in-1';
    await moveWorkspaceMessageToTrash(env, session, id);
    const trashed = await readTelegramMail(env, session, id);
    if (!trashed?.trashed) throw new Error('Expected a trashed inbound record');
    DB.beforeBatch = async () => {
      await mutateTelegramMail(env, session, id, { kind: 'restore', deletedAt: trashed.deletedAt }, undefined, trashed.version);
    };

    await expect(permanentlyDeleteWorkspaceTrash(env, session, id)).rejects
      .toMatchObject({ status: 409, code: 'TRASH_ITEM_NOT_TRASHED' });
    expect(await readTelegramMail(env, session, id)).toMatchObject({ trashed: false });
    expect(db.query("SELECT id FROM workspace_attachments WHERE message_id = 'in-1'").get()).toEqual({ id: attachmentId });
    expect(db.query("SELECT id FROM mail_body_objects WHERE entity_id = 'in-1'").get()).toEqual({ id: bodyId });
    expect(db.query("SELECT id FROM workspace_r2_cleanup_queue WHERE entity_id = 'in-1'").get()).toBeNull();
    expect(bucket.objects).toEqual(new Set([rawKey, inboundAttachmentKey, inboundBodyKey]));
  });

  test('permanently deletes inbound raw objects through the canonical queue scope', async () => {
    const { db, DB, bucket } = fixture();
    const rawKey = 'inbound/2026-08-19/in-1/message.eml';
    bucket.objects.add(rawKey);
    const env = { DB, BUCKET: bucket } as never;
    await moveWorkspaceMessageToTrash(env, session, 'email:in-1');
    expect((await permanentlyDeleteWorkspaceTrash(env, session, 'email:in-1')).idempotent).toBe(false);
    expect(bucket.objects.has(rawKey)).toBe(false);
    expect(db.query(`SELECT entity_id, source_id, status, object_kind FROM workspace_r2_cleanup_queue WHERE r2_key = ?`).get(rawKey))
      .toEqual({ entity_id: 'in-1', source_id: 'in-1', status: 'completed', object_kind: 'raw' });
  });
});

test('draft trash and restore advance both versions even ahead of the server clock', async () => {
  const { db, DB, bucket } = fixture();
  const env = { DB, BUCKET: bucket } as never;
  db.exec("UPDATE workspace_drafts SET updated_at = '2099-12-31T23:59:59.999Z' WHERE id = 'draft-1'");
  await moveWorkspaceMessageToTrash(env, session, 'draft-1');
  await restoreWorkspaceTrash(env, session, 'draft-1');
  expect(db.query("SELECT updated_at, deleted_at, attachment_revision FROM workspace_drafts WHERE id = 'draft-1'").get())
    .toEqual({ updated_at: '2100-01-01T00:00:00.001Z', deleted_at: null, attachment_revision: 2 });
});
