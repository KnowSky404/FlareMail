import { createHash } from 'node:crypto';
import { applyWorkspaceMailboxMutation } from './mailbox';
import { lookupRestore, requireRestoreSchema, restore, restoreDetail, restoreList, target } from './trash-restore';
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
  db.query(`INSERT INTO workspace_attachments (id, user_id, message_id, filename, r2_key, relation_type) VALUES ('11111111-1111-4111-8111-111111111111', 'owner-1', 'sent-1', 'a.txt', '${attachmentKey}', 'message')`).run();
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

const deleted = '2026-08-19T10:00:00.001Z';
const op = (offset = 0) => Math.floor(Date.now() / 1000) + offset + '.' + crypto.randomUUID();
const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));

async function typedFixture() {
  const { db, DB, bucket } = fixture();
  const store = DB as unknown as D1Database;
  db.exec(`
    INSERT INTO workspace_schema_metadata VALUES('flaremail',46,'now');
    INSERT INTO workspace_owner VALUES(1,'owner-1');
    INSERT INTO workspace_users(id,name,role) VALUES('owner-1','Owner','Owner');
    INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('session-1','owner-1','private','2099-01-01');
    INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
      VALUES('domain','owner-1','example.test','zone','worker');
    INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,send_enabled,receive_enabled,routing_state)
      VALUES('addr','owner-1','domain','owner@example.test','owner',1,1,'active');
    UPDATE workspace_messages SET sender_address_id='addr', deleted_at='${deleted}', is_starred=1,
      is_read=1, archived_at='2026-08-17', labels_json='["keep"]' WHERE id='sent-1';
    UPDATE workspace_drafts SET sender_address_id='addr', from_email='owner@example.test',
      bcc_json='opaque-bcc', deleted_at='${deleted}';
    UPDATE email_messages SET mail_address_id='addr', mail_domain_id='domain', recipient_status='managed';
    INSERT INTO workspace_email_states(id,user_id,email_message_id,deleted_at)
      VALUES('state','owner-1','in-1','${deleted}');
  `);
  await requireRestoreSchema(store);
  const list = (query = 'limit=40') => restoreList(store, session, new URLSearchParams(query));
  const { items } = await list();
  expect(items).toHaveLength(3);
  const input = (item: typeof items[number], operationId = op()) => bytes({ ownerUserId: session.userId, operationId, revision: item.revision });
  const execute = (item: typeof items[number], operationId = op()) => restore(store, session, item, input(item, operationId));
  return { db, DB, bucket, store, items, list, input, execute, env: { DB, BUCKET: bucket } as never };
}

describe('typed Trash restore v1', () => {
  test('pins confirmation to type, session, archive and identity, preserving content and delivery', async () => {
    const { db, store, items, execute } = await typedFixture();
    expect(JSON.stringify(items)).not.toMatch(/opaque-bcc|private|snapshot|r2_key|provider|body_object/iu);
    for (const item of items) {
      expect((await restoreDetail(store, session, item, item.revision)).item).toEqual(item);
      expect(await execute(item)).toMatchObject({ outcome: 'committed', id: item.id, entityKind: item.entityKind, folder: item.folder });
    }
    expect(db.query("SELECT deleted_at,archived_at,is_read,is_starred,labels_json,body FROM workspace_messages WHERE id='sent-1'").get())
      .toEqual({ deleted_at: null, archived_at: '2026-08-17', is_read: 1, is_starred: 1, labels_json: '["keep"]', body: 'Body' });
    expect(db.query('SELECT deleted_at,bcc_json,attachment_revision FROM workspace_drafts').get())
      .toEqual({ deleted_at: null, bcc_json: 'opaque-bcc', attachment_revision: 1 });
    expect(db.query('SELECT status FROM workspace_outbound_statuses').get()).toEqual({ status: 'sent' });
    expect(db.query('SELECT r2_key FROM mail_body_objects').get()).toEqual({ r2_key: bodyKey });
    expect(db.query('SELECT r2_key FROM workspace_attachments').get()).toEqual({ r2_key: attachmentKey });
    expect(db.query('SELECT * FROM workspace_r2_cleanup_queue').get()).toBeNull();
  });

  test('distinguishes three equal IDs and deletion times, refuses ambiguous legacy commands and scopes inbound cleanup', async () => {
    const { db, env, list, execute } = await typedFixture();
    db.exec(`DELETE FROM workspace_drafts;
      INSERT INTO workspace_drafts(id,user_id,from_email,sender_address_id,deleted_at)
        VALUES('sent-1','owner-1','owner@example.test','addr','${deleted}');
      DELETE FROM email_messages;
      INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",raw_key,mail_address_id,mail_domain_id,recipient_status)
        VALUES('sent-1','owner-1','a@example.test','owner@example.test','now','synthetic','addr','domain','managed');
      UPDATE workspace_email_states SET email_message_id='sent-1';
    `);
    const a = await list('limit=1');
    const b = await list('limit=1&cursor=' + a.nextCursor);
    const c = await list('limit=1&cursor=' + b.nextCursor);
    expect([a,b,c].map(p => p.items[0].entityKind)).toEqual(['message','draft','inbound']);
    expect(c.nextCursor).toBeNull();
    await expect(permanentlyDeleteWorkspaceTrash(env, session, 'sent-1')).rejects.toMatchObject({ status: 409 });
    await expect(execute({ ...a.items[0], entityKind: 'draft' })).rejects.toMatchObject({ status: 409 });
    await execute(b.items[0]);
    await permanentlyDeleteWorkspaceTrash(env, session, 'email:sent-1');
    expect(db.query('SELECT deleted_at FROM workspace_drafts').get()).toEqual({ deleted_at: null });
    expect(db.query('SELECT r2_key FROM workspace_attachments').get()).toEqual({ r2_key: attachmentKey });
    expect(db.query('SELECT r2_key FROM mail_body_objects').get()).toEqual({ r2_key: bodyKey });
    expect(db.query('SELECT status FROM workspace_outbound_statuses').get()).toEqual({ status: 'sent' });
    await execute(a.items[0]);
  });

  test('rejects malformed scope, wrong owner, missing version, duplicate key, expired operation and unconfirmed lookup', async () => {
    const { store, items: [item], input, execute } = await typedFixture();
    for (const q of ['id=email:x&entityKind=draft','id=email:email:x&entityKind=inbound','id=x&entityKind=inbound','id=x&entityKind=workspace','id=x&id=y']) {
      expect(() => target(new URLSearchParams('folder=trash&' + q))).toThrow();
    }
    await expect(restore(store, { ...session, userId: 'foreign' }, item, input(item))).rejects.toMatchObject({ status: 400 });
    await expect(restore(store, session, item, bytes({ operationId: op() }))).rejects.toMatchObject({ status: 400 });
    await expect(restore(store, session, item, new TextEncoder().encode('{"revision":"bad",' + new TextDecoder().decode(input(item)).slice(1)))).rejects.toMatchObject({ status: 400 });
    await expect(execute(item, op(-86401))).rejects.toMatchObject({ status: 410 });
    await expect(lookupRestore(store, session, item, op(), 'a'.repeat(64))).rejects.toMatchObject({ status: 404 });
  });

  for (const [kind, change] of [
    ['inbound', "UPDATE workspace_email_states SET quarantined_at='now'"],
    ['inbound', "UPDATE email_messages SET recipient_status='unregistered'"],
    ['inbound', "UPDATE email_messages SET owner_user_id='foreign'"],
    ['inbound', "UPDATE email_messages SET \"to\"='OWNER@example.test'"],
    ['inbound', "UPDATE email_messages SET mail_domain_id='other'"],
    ['inbound', "UPDATE mail_addresses SET receive_enabled=0"],
    ['inbound', "UPDATE workspace_sessions SET revoked_at='now'"],
    ['message', "UPDATE workspace_messages SET archived_at=NULL"],
    ['message', "UPDATE workspace_messages SET body_object_id='other'"],
    ['message', "UPDATE workspace_outbound_statuses SET status='failed'"],
    ['message', "UPDATE mail_addresses SET display_name='renamed'"],
    ['draft', "UPDATE mail_domains SET enabled=0"],
    ['draft', "UPDATE mail_addresses SET send_enabled=0"],
    ['draft', "UPDATE workspace_drafts SET attachment_revision=1"],
    ['draft', "UPDATE workspace_owner SET user_id='foreign'"]
  ]) test('rechecks at commit: ' + change, async () => {
    const { db, DB, store, items, execute } = await typedFixture();
    const item = items.find(i => i.entityKind === kind)!;
    DB.beforeBatch = async () => { db.exec(change); };
    await expect(execute(item)).rejects.toMatchObject({ status: 409 });
    expect(db.query('SELECT * FROM workspace_trash_restore_operations').get()).toBeNull();
    await expect(restoreDetail(store, session, item, item.revision)).rejects.toMatchObject({ status: 409 });
  });

  test('one winner, lookup after lost acknowledgement, no repeated effect on a new same-clock deletion', async () => {
    const { db, DB, store, items, execute, list } = await typedFixture();
    const item = items.find(i => i.entityKind === 'message')!;
    const operation = op();
    DB.beforeBatch = async () => { await execute(item, operation); };
    const receipt = await execute(item, operation);
    const digest = createHash('sha256').update(JSON.stringify(['trash-restore-v1',operation,'owner-1','message',item.id,item.revision])).digest('hex');
    expect(await lookupRestore(store, session, item, operation, digest)).toEqual(receipt);
    await expect(lookupRestore(store, session, item, operation, 'b'.repeat(64))).rejects.toMatchObject({ status: 409 });
    db.exec(`UPDATE workspace_messages SET deleted_at='${deleted}' WHERE id='sent-1'`);
    expect(await execute(item, operation)).toEqual(receipt);
    await expect(execute(item)).rejects.toMatchObject({ status: 409 });
    const fresh = (await list()).items.find(i => i.entityKind === 'message')!;
    expect(fresh.revision).not.toBe(item.revision);
    await expect(execute(fresh, operation)).rejects.toMatchObject({ status: 409 });
    expect(db.query('SELECT count(*) AS n FROM workspace_trash_restore_operations').get()).toEqual({ n: 1 });
    DB.beforeBatch = async () => { await execute(fresh); };
    await expect(execute(fresh)).rejects.toMatchObject({ status: 409 });
  });

  test('rollback on ignored receipt insert and read-only recovery after unavailable confirmation', async () => {
    const { db, DB, store, items: [item], execute } = await typedFixture();
    db.exec('CREATE TRIGGER ignore_receipt BEFORE INSERT ON workspace_trash_restore_operations BEGIN SELECT raise(IGNORE); END;');
    await expect(execute(item)).rejects.toMatchObject({ status: 409 });
    db.exec('DROP TRIGGER ignore_receipt');
    const operation = op();
    const batch = DB.batch.bind(DB);
    DB.batch = async statements => {
      await batch(statements);
      db.exec("UPDATE workspace_sessions SET revoked_at='now'");
      throw new Error('lost response');
    };
    await expect(execute(item, operation)).rejects.toMatchObject({ code: 'TRASH_RESTORE_UNKNOWN', retryable: false });
    db.exec('UPDATE workspace_sessions SET revoked_at=NULL');
    const digest = createHash('sha256').update(JSON.stringify(['trash-restore-v1',operation,'owner-1',item.entityKind,item.id,item.revision])).digest('hex');
    expect(await lookupRestore(store, session, item, operation, digest)).toMatchObject({ outcome: 'committed' });
  });

  for (const [kind, table] of [['draft','workspace_drafts'],['message','workspace_messages'],['inbound','workspace_email_states']]) {
    test('legacy purge cannot retire restored ' + kind + ' even after same-ms re-delete', async () => {
      const { db, DB, env, items, execute, bucket } = await typedFixture();
      const item = items.find(i => i.entityKind === kind)!;
      bucket.objects.add(attachmentKey);
      DB.beforeBatch = async () => {
        await execute(item);
        db.exec(`UPDATE ${table} SET deleted_at='${deleted}' WHERE user_id='owner-1'`);
      };
      await expect(permanentlyDeleteWorkspaceTrash(env, session, item.id)).rejects.toMatchObject({ status: 409 });
      expect(db.query(`SELECT deleted_at FROM ${table} WHERE user_id='owner-1'`).get()).toEqual({ deleted_at: deleted });
      expect(db.query('SELECT * FROM workspace_r2_cleanup_queue').get()).toBeNull();
      expect(db.query('SELECT r2_key FROM workspace_attachments').get()).toEqual({ r2_key: attachmentKey });
      expect(bucket.objects.has(attachmentKey)).toBeTrue();
    });
  }
});

test('Web bulk Trash cannot re-delete a restored selection after thread resolution', async () => {
  const { db, list, execute, env } = await typedFixture();
  db.exec(`UPDATE workspace_messages SET deleted_at=NULL, archived_at=NULL, folder='inbox',
    direction='inbound', recipient_address_id='addr', to_email='owner@example.test';
    UPDATE workspace_email_states SET deleted_at=NULL`);
  const messageIds = ['sent-1','email:in-1'];
  await expect(applyWorkspaceMailboxMutation(env, session,
    { action: 'trash', messageIds, scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' } },
    { beforeWrite: async () => {
      for (const id of messageIds) await moveWorkspaceMessageToTrash(env, session, id);
      for (const item of (await list()).items) if (messageIds.includes(item.id)) await execute(item);
    } })).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  expect((await list()).items.map(i => i.entityKind)).toEqual(['draft']);
});

test('purge quarantines a shared key referenced by another type and owner', async () => {
  const { db, bucket, env } = await typedFixture();
  bucket.objects.add(attachmentKey);
  db.exec(`INSERT INTO workspace_attachments(id,user_id,message_id,r2_key,filename)
    VALUES('alias','other','in-1','${attachmentKey}','alias')`);
  expect(await permanentlyDeleteWorkspaceTrash(env, session, 'sent-1')).toMatchObject({ cleanupPending: true });
  expect(bucket.objects.has(attachmentKey)).toBeTrue();
  expect(db.query('SELECT status FROM workspace_r2_cleanup_queue WHERE r2_key=?').get(attachmentKey)).toEqual({ status: 'manual_review' });
});

test('single Web soft delete cannot reuse an active generation across a strict restore', async () => {
  const { db, DB, list, execute, env } = await typedFixture();
  for (const id of ['sent-1','email:in-1','draft-1']) {
    const selected = (await list()).items.find(i => i.id === id)!;
    await execute(selected);
    const earlier = DB.prepare.bind(DB);
    let waiting = true;
    DB.prepare = sql => {
      const stmt = earlier(sql);
      if (waiting && /INSERT INTO workspace_email_states|UPDATE workspace_(drafts|messages) SET deleted_at = \?/u.test(sql)) {
        waiting = false;
        const run = stmt.run.bind(stmt);
        stmt.run = async () => {
          await moveWorkspaceMessageToTrash(env, session, id);
          await execute((await list()).items.find(i => i.id === id)!);
          return run();
        };
      }
      return stmt;
    };
    await expect(moveWorkspaceMessageToTrash(env, session, id)).rejects.toMatchObject({ status: 409 });
    DB.prepare = earlier;
    expect((await list()).items.some(i => i.id === id)).toBeFalse();
  }
  expect(db.query('SELECT count(*) AS n FROM workspace_trash_restore_operations').get()).toEqual({ n: 6 });
});

test('receipt budget refuses overflow, prunes expired entries, and rejects a missing generation trigger', async () => {
  const { db, store, items: [item], execute } = await typedFixture();
  db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<1024)
    INSERT INTO workspace_trash_restore_operations(operation_id,owner_user_id,entity_kind,entity_id,request_sha256,folder,restored_at,expires_at)
    SELECT printf('%047d',n),'owner-1','draft','d',printf('%064d',n),'drafts','now',4102444800 FROM ids`);
  await expect(execute(item)).rejects.toMatchObject({ status: 409 });
  db.exec('UPDATE workspace_trash_restore_operations SET expires_at=0 WHERE sequence<=32');
  await execute(item);
  expect(db.query('SELECT count(*) AS n FROM workspace_trash_restore_operations').get()).toEqual({ n: 1009 });
  db.exec('DROP TRIGGER workspace_drafts_trash_update');
  await expect(requireRestoreSchema(store)).rejects.toMatchObject({ status: 503 });
});

test('a purge that commits first cannot be reversed or produce a restore receipt', async () => {
  const { db, DB, env, items, execute } = await typedFixture();
  const item = items.find(i => i.entityKind === 'message')!;
  DB.beforeBatch = async () => { await permanentlyDeleteWorkspaceTrash(env, session, item.id); };
  await expect(execute(item)).rejects.toMatchObject({ status: 409 });
  expect(db.query('SELECT id FROM workspace_messages WHERE id=?').get(item.id)).toBeNull();
  expect(db.query('SELECT * FROM workspace_trash_restore_operations').get()).toBeNull();
});
