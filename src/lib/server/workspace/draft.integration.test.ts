import { confirmSend, preflightSend, lookupSend, sendDigest } from './confirmed-send';
import { confirmStagedRealSend,preflightStagedRealSend,lookupStagedRealSend,takeStagedRealHandoff,dispatchStagedRealSend } from './real-send';
import { hasStagedRealSendStorage } from '$lib/server/db/real-send';
import { getWorkspaceCapabilities } from '$lib/server/db/capabilities';
import { assertPersistedDeliveryRetryable } from './delivery';
import { serializeResendRequest,type OutboundMailInput } from '$lib/server/outbound/gateway';
import { prepareConfirmedResend,type PreparedConfirmedResend } from '$lib/server/outbound/confirmed-resend';
import { retryWorkspaceMessageDelivery, sendWorkspaceMessage } from './outbound';
import { FakeOutboundGateway, OutboundGatewayError } from '$lib/server/outbound/gateway';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { uploadDraftAttachment, updateDraftAttachmentName, draftAttachmentSnapshot,attachmentKey } from './attachment';
import { changeFile, fileFrame, lookupFile } from './draft-files';
import { selectFailedFileRecovery,abandonFailedFile } from './failed-draft-file-recovery';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { candidateDigest } from './draft-candidate';
import { prepareBodyObject } from '$lib/server/body';
import { createDraft, createFromSource, listCreateSenders, lookupCreation } from './draft-create';
import { classifyDraftLineage,lookupDraftCreationLineage } from './draft-lineage';
import { POST as lineageRoute } from '../../../routes/api/workspace/composition/v2/draft-lineage/+server';
import { GET as durableLineageRoute } from '../../../routes/api/workspace/composition/v2/create/operation/+server';
import { selectComposition, previewComposition, patchComposition, lookupComposition, replyAvailability,loadComposition } from './composition';
import { POST as replyAvailabilityRoute } from '../../../routes/api/workspace/composition/v1/reply/availability/+server';
import { POST as selectionRoute } from '../../../routes/api/workspace/composition/v1/selection/+server';
import { POST as previewRoute } from '../../../routes/api/workspace/composition/v1/preview/+server';
import { POST as sourceCreateRoute } from '../../../routes/api/workspace/composition/v1/create/from-source/+server';
import { GET as receiptRoute } from '../../../routes/api/workspace/composition/v1/create/+server';
import { hashSessionToken } from '$lib/server/auth/token';
import { parseInboundMime } from '$lib/server/inbound/parser';
import { appendReplyAuthority,rawReplyAuthority,storedReplyAuthority,inboundAddressLabel,proveReplyAuthority } from '$lib/server/inbound/reply-authority';
import { createHash } from 'node:crypto';
import { readDraftText, patchDraftText, lookupDraftText, requireTextSchema } from './draft-text';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { DraftBodyReloadRequiredError, DraftConflictError, DraftNotFoundError, saveWorkspaceDraft } from './draft';
import type { WorkspaceContext } from './shared';

class Statement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly db: Database, private readonly sql: string,private readonly count?: (n:number)=>void) {}
  bind(...values: unknown[]) { this.count?.(values.length);this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.db.query(this.sql).get(...this.values) as T | null) ?? null; }
  async all<T>() { return { success: true, results: this.db.query(this.sql).all(...this.values) as T[] }; }
  async run() { return this.runSync(); }
  runSync() { const results = this.db.query(this.sql).all(...this.values); return { success: true, results, meta: { changes: Number((this.db.query('SELECT changes() AS changes').get() as { changes: number }).changes) } }; }
}

class D1 {
  constructor(readonly database: Database) {}
  // Enable D1's documented per-statement binding limit in staged fixtures.
  enforceD1Bindings=false;
  bindings:Array<{sql:string;count:number}>=[];
  prepare(sql: string) {
    const record={sql,count:0};
    if(this.enforceD1Bindings)this.bindings.push(record);
    return new Statement(this.database,sql,n=>{
      record.count=n;
      if(this.enforceD1Bindings&&n>100)throw Error('D1 per-statement bound parameter limit exceeded: '+n);
    }) as unknown as D1PreparedStatement;
  }
  beforeBatch?: () => void;
  afterCommit?: () => void;
  async batch(statements: D1PreparedStatement[]) {
    this.beforeBatch?.();
    this.database.exec('BEGIN');
    try {
      const results = [];
      // D1 serializes each batch. Do not yield midway through a single SQLite transaction.
      for (const statement of statements) results.push((statement as unknown as Statement).runSync());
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
  async put(key: string, value?: Uint8Array) { this.objects.add(key); if (value) this.values.set(key, new Uint8Array(value)); return { size: value?.byteLength,version: key }; }
  async head(key: string) {
    const value = this.values.get(key);
    return value ? { key,version: key,size: value.byteLength } : null;
  }
  async get(key: string) {
    const bytes = this.values.get(key);
    if (!bytes) return null;
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer } as unknown as R2Object;
  }
  async delete(key: string) { this.objects.delete(key); }
}

const realMigration=readFileSync(new URL('../../../../migrations/0053_real_send_intents.sql',import.meta.url),'utf8');
const deliveryMigration=readFileSync(new URL('../../../../migrations/0054_real_send_delivery_evidence.sql',import.meta.url),'utf8');
const deliveryTail=deliveryMigration.slice(deliveryMigration.indexOf('CREATE TABLE workspace_real_send_delivery_evidence'));
const depthMigration=readFileSync(new URL('../../../../migrations/0055_real_delivery_expression_depth.sql',import.meta.url),'utf8');
const depthTail=depthMigration.slice(depthMigration.indexOf('DROP TRIGGER real_delivery_evidence_insert;'));
const lineageMigration=readFileSync(new URL('../../../../migrations/0056_draft_lineage.sql',import.meta.url),'utf8');
const lineageTail=lineageMigration.slice(lineageMigration.indexOf('DROP TRIGGER real_delivery_evidence_insert_v55;'));
const fixture = () => {
  const database = new Database(':memory:');
  // Existing historical/fake fixtures intentionally start at 52; realSetup
  // applies the exact formal 0053 migration. Do not fabricate older markers
  // atop an already migrated ledger with active guards.
  const schema56=readFileSync(new URL('../../../../schema.sql', import.meta.url), 'utf8');
  if(!schema56.endsWith(lineageTail))throw Error('snapshot must end with 0056 lineage');
  const currentSnapshot=schema56.slice(0,-lineageTail.length);
  if(!currentSnapshot.endsWith(depthTail))throw Error('snapshot must end with 0055 depth correction');
  const snapshot=currentSnapshot.slice(0,-depthTail.length);
  if(!snapshot.endsWith(deliveryTail))throw Error('snapshot must end with 0054 evidence');
  const latest=snapshot.slice(0,-deliveryTail.length);
  const snapshotTail=realMigration.slice(realMigration.indexOf('CREATE TABLE workspace_real_send_intents'));
  if(!latest.endsWith(snapshotTail))throw Error('snapshot must end with 0053 tables/triggers');
  database.exec(latest.slice(0,-snapshotTail.length));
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

describe('narrow draft text operations', () => {
  const bytes = (edit: object) => new TextEncoder().encode(JSON.stringify(edit));
  const digest = (edit: object) => createHash('sha256').update(bytes(edit)).digest('hex');
  const operation = (offset = 0) => Math.floor(Date.now() / 1000) + offset + '.' + crypto.randomUUID();
  const large = '测试🙂'.repeat(30000);

  async function setup() {
    const f = fixture();
    f.database.exec(`
      INSERT INTO workspace_schema_metadata VALUES ('flaremail',45,'now');
      INSERT INTO workspace_owner VALUES (1,'user-1');
      INSERT INTO mail_domains (id, owner_user_id, domain_name, cloudflare_zone_id, worker_name)
        VALUES ('dom','user-1','example.test','zone','worker');
      INSERT INTO mail_addresses (id,owner_user_id,domain_id,email,local_part,display_name)
        VALUES ('addr','user-1','dom','mail@example.test','mail','Original');
      INSERT INTO workspace_drafts (id,user_id,subject,body,sender_address_id,from_name,from_email,to_json,
        cc_json,bcc_json,reply_to_json,thread_key,idempotency_key,message_id,in_reply_to,"references",is_starred,attachment_revision)
      VALUES ('id','user-1','before','text','addr','Original','mail@example.test',
        '[ {"name":"To","email":"to@example.test"} ]','[  ]','[unparseable private','["hidden"]','thread','never-rebuild',
        'message','parent','ref',1,3);
      INSERT INTO workspace_attachments (id,user_id,message_id,relation_type,filename,r2_key)
        VALUES ('att','user-1','id','draft','a','draft/fixture');
    `);
    const read = () => readDraftText(f.env, 'user-1', 'id');
    const patch = (edit: object) => patchDraftText(f.env, 'user-1', 'id', bytes(edit));
    const prepare = async () => {
      const { editRevision, receipt } = await read();
      return { operationId: operation(), ownerUserId: receipt.ownerUserId, expectedUpdatedAt: receipt.updatedAt,
        editRevision, bodyRevision: receipt.bodyRevision, attachmentRevision: receipt.attachmentRevision,
        subject: 'after', body: ' changed\n' };
    };
    const lookup = <T extends { operationId: string }>(edit: T, owner = 'user-1', id = 'id') =>
      lookupDraftText(f.DB as unknown as D1Database, owner, id, edit.operationId, digest(edit));
    return { ...f, read, patch, lookup, prepare, edit: await prepare() };
  }

  test('preserves every other stored column and attachment, even with malformed Bcc', async () => {
    const { database, patch, read, edit, lookup } = await setup();
    const draft = () => database.query('SELECT * FROM workspace_drafts').get() as Record<string, unknown>;
    const files = () => database.query('SELECT * FROM workspace_attachments').all();
    const before = draft(), attachments = files();
    expect(JSON.stringify(await read())).not.toContain('private');
    const saved = await patch(edit);
    expect(draft()).toEqual({ ...before, subject: edit.subject, body: edit.body, updated_at: saved.updatedAt });
    expect(files()).toEqual(attachments);
    expect(saved.updatedAt).not.toEqual(before.updated_at);
    expect(await lookup(edit)).toEqual(saved);
    expect(JSON.stringify(saved)).not.toContain('private');
    expect((await read()).body).toBe(edit.body);
  });

  test('one durable effect for identical races, rejects conflicting keys and stale versions', async () => {
    const { patch, edit, lookup, database, prepare } = await setup();
    const [a,b] = await Promise.all([patch(edit),patch(edit)]);
    expect(a).toEqual(b);
    await expect(patch({ ...edit, body: 'other' })).rejects.toMatchObject({ status: 409 });
    await expect(patch({ ...edit, operationId: operation() })).rejects.toMatchObject({ status: 409 });
    await expect(lookup({ ...edit, body: 'other' })).rejects.toMatchObject({ status: 409 });
    await expect(lookup(edit,'user-2')).rejects.toMatchObject({ status: 404 });
    await expect(lookup(edit,'user-1','wrong')).rejects.toMatchObject({ status: 404 });
    const next = await prepare();
    const attempts = await Promise.allSettled(['one','two'].map(body => patch({ ...next, operationId: operation(), body })));
    expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(await lookup(edit)).toEqual(a);
    expect(await patch(edit)).toEqual(a);
    expect(database.query('SELECT * FROM workspace_draft_text_operations').all()).toHaveLength(2);
  });

  test.each([
    "UPDATE mail_addresses SET display_name='renamed'",
    "UPDATE mail_addresses SET email='MAIL@example.test'",
    "UPDATE mail_domains SET owner_user_id='other'",
    "UPDATE mail_domains SET enabled=0",
    "UPDATE mail_addresses SET lifecycle_status='deleted'",
    "UPDATE workspace_owner SET user_id='other'",
    "UPDATE workspace_drafts SET from_name='other'",
    "UPDATE workspace_drafts SET user_id='other'",
    "UPDATE workspace_drafts SET attachment_revision=4",
    "UPDATE workspace_drafts SET updated_at='later'",
    "UPDATE workspace_drafts SET deleted_at='now'",
    "UPDATE workspace_drafts SET body_object_id='changed'",
    "UPDATE workspace_drafts SET body='concurrent'",
    "DELETE FROM workspace_drafts",
    "CREATE TRIGGER no_op BEFORE UPDATE ON workspace_drafts BEGIN SELECT RAISE(IGNORE); END",
    "CREATE TRIGGER no_receipt BEFORE INSERT ON workspace_draft_text_operations BEGIN SELECT RAISE(IGNORE); END"
  ])('rolls back when the final SQL observes %s', async sql => {
    const { patch, DB, database, edit } = await setup();
    DB.beforeBatch = () => database.exec(sql);
    await expect(patch(edit)).rejects.toMatchObject({ code: 'DRAFT_TEXT_CONFLICT' });
    expect(database.query("SELECT id FROM workspace_drafts WHERE subject='after'").get()).toBeNull();
    expect(database.query('SELECT * FROM workspace_draft_text_operations').all()).toHaveLength(0);
  });

  test('rejects no-op, wrong owner, stale, unsupported, expired or over-scoped input', async () => {
    const { database, patch, edit, lookup, DB } = await setup();
    for (const change of [{ overwrite: false }, { senderAddressId: 'a' }, { bcc: [] }, { html: '' },
      { ownerUserId: 'other' }, { operationId: 'invalid' }, { operationId: operation(120) },
      { subject: 'inject\n' }, { bodyRevision: undefined }, { body: '\uD800' }, { attachmentRevision: -1 }]) {
      await expect(patch({ ...edit, ...change })).rejects.toMatchObject({ status: 400 });
    }
    const duplicate = new TextEncoder().encode('{"subject":"extra",' + JSON.stringify(edit).slice(1));
    await expect(patchDraftText({ DB } as never, 'user-1', 'id', duplicate)).rejects.toMatchObject({ status: 400 });
    await expect(patch({ ...edit, subject: 'before', body: 'text' })).rejects.toMatchObject({ code: 'DRAFT_TEXT_UNCHANGED' });
    for (const change of [{ attachmentRevision: 0 }, { bodyRevision: 'other' }, { editRevision: '0'.repeat(64) }]) {
      await expect(patch({ ...edit, ...change })).rejects.toMatchObject({ status: 409 });
    }
    await expect(patch({ ...edit, operationId: operation(-86401) })).rejects.toMatchObject({ status: 410 });
    await expect(lookup(edit)).rejects.toMatchObject({ code: 'DRAFT_OPERATION_UNCONFIRMED' });
    database.exec('UPDATE workspace_schema_metadata SET schema_version=44');
    await expect(requireTextSchema(DB as unknown as D1Database)).rejects.toMatchObject({ status: 503 });
  });

  test('keeps a committed R2 object through lost acknowledgement, then replaces only its own pointer', async () => {
    const { patch, DB, database, edit, lookup, read, prepare, bucket } = await setup();
    const big = { ...edit, body: large };
    DB.afterCommit = () => { throw new Error('ack lost'); };
    await expect(patch(big)).rejects.toMatchObject({ code: 'DRAFT_OPERATION_UNKNOWN', retryable: false });
    DB.afterCommit = undefined;
    const proof = await lookup(big);
    expect(proof.bodyRevision).toBeTruthy();
    expect(await patch(big)).toEqual(proof);
    expect((await read()).body).toBe(large);
    expect(bucket.objects.size).toBe(1);
    const renamed = await patch({ ...await prepare(), subject: 'rename', body: large });
    expect(renamed.bodyRevision).toEqual(proof.bodyRevision);
    const small = await patch(await prepare());
    expect(small.bodyRevision).toBeNull();
    expect(database.query('SELECT state FROM mail_body_objects').all()).toEqual([{ state: 'delete_pending' }]);
  });

  test('stale R2 writer cannot promote its bytes or retire the original', async () => {
    const { patch, DB, database, edit, prepare, lookup, read } = await setup();
    const original = await patch({ ...edit, body: large });
    const next = { ...await prepare(), body: large + 'other' };
    DB.beforeBatch = () => database.exec("UPDATE mail_body_objects SET updated_at='changed' WHERE state='active'");
    await expect(patch(next)).rejects.toMatchObject({ status: 409 });
    await expect(lookup(next)).rejects.toMatchObject({ status: 404 });
    expect((await read()).receipt.bodyRevision).toBe(original.bodyRevision);
    expect(database.query("SELECT state FROM mail_body_objects ORDER BY state").all())
      .toEqual([{ state: 'active' }, { state: 'delete_pending' }]);
  });

  test('a duplicate delayed in R2 GET reconciles after another request commits', async () => {
    const { bucket, edit, patch, prepare, lookup } = await setup();
    await patch({ ...edit, body: large });
    const next = { ...await prepare(), body: 'inline' };
    const original = bucket.get.bind(bucket);
    let winner: Awaited<ReturnType<typeof patch>> | undefined;
    bucket.get = async key => {
      bucket.get = original;
      winner = await patch(next);
      return original(key);
    };
    expect(await patch(next)).toEqual(winner!);
    expect(await lookup(next)).toEqual(winner!);
  });

  test('reconciles a zero-row reservation after a concurrent winner, with no second upload', async () => {
    const { DB, bucket, patch, edit } = await setup();
    const next = { ...edit, body: large };
    const original = DB.prepare.bind(DB);
    let winner: Awaited<ReturnType<typeof patch>> | undefined;
    DB.prepare = sql => {
      const statement = original(sql);
      if (sql.includes('INSERT INTO mail_body_objects')) {
        DB.prepare = original;
        const reserve = statement.run.bind(statement);
        statement.run = async () => {
          winner = await patch(next);
          return reserve();
        };
      }
      return statement;
    };
    expect(await patch(next)).toEqual(winner!);
    expect(bucket.objects.size).toBe(1);
  });

  test('rejects different bytes, draft or owner under a committed key before staging', async () => {
    const { database, env, patch, edit, bucket } = await setup();
    await patch(edit);
    await expect(patchDraftText(env, 'user-1','id',new TextEncoder().encode(JSON.stringify(edit) + ' ')))
      .rejects.toMatchObject({ status: 409 });
    database.exec("INSERT INTO workspace_drafts(id,user_id) VALUES('other','user-1')");
    for (const owner of ['user-1','user-2']) {
      database.query('UPDATE workspace_owner SET user_id=?').run(owner);
      database.query("UPDATE workspace_drafts SET user_id=? WHERE id='other'").run(owner);
      const other = await readDraftText(env,owner,'other');
      await expect(patchDraftText(env, owner, 'other', bytes({ ...edit, ownerUserId: owner, body: large,
        expectedUpdatedAt: other.receipt.updatedAt, editRevision: other.editRevision,
        attachmentRevision: 0 }))).rejects.toMatchObject({ status: 409 });
    }
    expect(bucket.objects.size).toBe(0);
  });

  test('blocks uploads at capacity and prunes only expired receipts on successful writes', async () => {
    const { database, patch, edit, bucket } = await setup();
    database.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1024)
      INSERT INTO workspace_draft_text_operations SELECT printf('%047d',i),'user-1','id',
      printf('%064d',i),'now',NULL,0,4102444800 FROM n`);
    await expect(patch({ ...edit, body: large })).rejects.toMatchObject({ status: 409 });
    expect(bucket.objects.size).toBe(0);
    database.exec('UPDATE workspace_draft_text_operations SET expires_at=1');
    await patch(edit);
    expect(database.query('SELECT count(*) AS n FROM workspace_draft_text_operations').get()).toEqual({ n: 1009 });
  });

  test('never adopts rich, foreign, mismatched or quarantined inbound bodies as drafts', async () => {
    const { database, patch, edit, read } = await setup();
    await patch({ ...edit, body: large });
    for (const change of ["html_bytes=1", "owner_user_id='other'", "entity_type='email_message'", "state='delete_pending'"]) {
      database.exec('SAVEPOINT test; UPDATE mail_body_objects SET ' + change);
      await expect(read()).rejects.toMatchObject({ status: 404 });
      database.exec('ROLLBACK TO test; RELEASE test');
    }
    database.exec(`DELETE FROM workspace_drafts;
      INSERT INTO email_messages(id, owner_user_id, "from", "to", "timestamp", raw_key)
      VALUES('id','user-1','a@example.test','b@example.test','now','inbound/key');
      INSERT INTO workspace_email_states(id,user_id,email_message_id,quarantined_at)
      VALUES('s','user-1','id','now')`);
    await expect(read()).rejects.toMatchObject({ status: 404 });
    await expect(patch(edit)).rejects.toMatchObject({ status: 404 });
  });

  test('ambiguous transport before the final batch yields no proof and never retries', async () => {
    const { DB, database, patch, edit, lookup, bucket } = await setup();
    let calls = 0;
    DB.beforeBatch = () => { calls++; throw new Error('network unavailable'); };
    const big = { ...edit, body: large };
    await expect(patch(big)).rejects.toMatchObject({ code: 'DRAFT_OPERATION_UNKNOWN', retryable: false });
    expect(calls).toBe(1);
    await expect(lookup(big)).rejects.toMatchObject({ status: 404 });
    expect(bucket.objects.size).toBe(1);
    expect(database.query('SELECT state,entity_type FROM mail_body_objects WHERE delete_after IS NOT NULL').get())
          .toEqual({ state: 'delete_pending',entity_type: 'draft' });
    expect(database.query('SELECT subject FROM workspace_drafts').get()).toEqual({ subject: 'before' });
  });

  test('a delayed final batch can still commit after unknown without any automatic replay or key deletion', async () => {
    const { DB, patch, edit, lookup, read, bucket } = await setup();
    const big = { ...edit, body: large };
    const run = DB.batch.bind(DB);
    let delayed: D1PreparedStatement[] = [];
    DB.batch = async statements => { delayed = statements; throw new Error('lost transport'); };
    await expect(patch(big)).rejects.toMatchObject({ code: 'DRAFT_OPERATION_UNKNOWN' });
    await expect(lookup(big)).rejects.toMatchObject({ status: 404 });
    expect((await read()).body).toBe('text');
    await run(delayed);
    expect((await lookup(big)).outcome).toBe('committed');
    expect((await read()).body).toBe(large);
    expect(bucket.objects.size).toBe(1);
  });
});

describe('draft composition v1', () => {
  const a = { id: 'session-1',userId: 'user-1',tokenHash: 'synthetic' };
  const target = { entityKind: 'draft',id: 'same',folder: 'drafts',addressId: 'ada',domainId: 'zone' } as const;
  const realTarget = {...target,id:'a1234567-1234-4aab-8abc-123456789abc'} as const;
  const inbound = { ...target,entityKind: 'inbound',id: 'email:same',folder: 'inbox' } as const;
  const sent = { ...target,entityKind: 'message',folder: 'sent' } as const;
  const addr = (email: string,name = '') => ({ name,email });
  const bytes = (input: unknown) => new TextEncoder().encode(typeof input === 'string' ? input : JSON.stringify(input));
  const op = (offset = 0) => Math.floor(Date.now()/1000)+offset+'.'+crypto.randomUUID();
  const large = '正文🙂'.repeat(30000);
  function setup(draftTarget:CollectionTarget=target) {
    const { env,DB,database,bucket,session } = fixture();
    database.exec(`INSERT INTO workspace_owner VALUES(1,'user-1');
      INSERT INTO workspace_schema_metadata VALUES('flaremail',48,'now');
      INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('session-1','user-1','synthetic','2999-01-01T00:00:00Z');
      INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES('zone','user-1','example.test','zone','worker');
      INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,receive_enabled,send_enabled,routing_state)
        VALUES('ada','user-1','zone','ada@example.test','ada','Ada',1,1,'active'),
        ('team','user-1','zone','team@example.test','team','Team',1,1,'active'),
        ('old','user-1','zone','old@example.test','old','Old',0,0,'deleted');
      INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_name,from_email,to_email,to_json,cc,cc_json,bcc_json,
        reply_to_json,subject,body,in_reply_to,"references",thread_key,idempotency_key,is_starred)
        VALUES('${draftTarget.id}','user-1','ada','Ada','ada@example.test','friend@example.test',
        '[ {"name":"Friend", "email":"friend@example.test"} ]','copy@example.test','[]',
        '[{"name":"Secret","email":"hidden@example.test"}]','[{"name":"Team","email":"team@example.test"}]',
        'Draft','Original','legacy-parent','legacy-ref','thread','key',1);
      INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",subject,text_body,raw_key,mail_address_id,
        mail_domain_id,recipient_status,dedupe_key,idempotency_key,message_id,"references",to_json,cc_json,reply_to_json)
        VALUES('same','user-1','External <from@example.test>','ada@example.test','2026-08-10T00:00:00Z','In','Visible','secret',
        'ada','zone','managed','synthetic','synthetic','<parent@example.test>','<root@example.test>',
        '[{"name":"","email":"old@example.test"},{"name":"To","email":"TO@example.test"},{"name":"","email":"team@example.test"}]',
        '[{"name":"","email":"to@example.test"},{"name":"","email":"owner@example.test"},{"name":"","email":"copy@example.test"}]',
        '[{"name":"Reply","email":"reply@example.test"}]');
      UPDATE email_messages SET headers_json='[{"name":"from","value":"from@example.test"},{"name":"reply-to","value":"reply@example.test"}]';
      INSERT INTO workspace_messages(id,user_id,folder,from_name,from_email,to_name,to_email,subject,preview,body,sent_at,
        labels_json,is_read,is_starred,sender_address_id,bcc_json,reply_to_json,cc_json)
        VALUES('same','user-1','sent','Ada','ada@example.test','Reader','reader@example.test','Out','','Sent text',
        '2026-08-10T00:00:00Z','[]',1,0,'ada','[{"name":"","email":"hidden@example.test"}]',
        '[{"name":"","email":"reply@example.test"}]','[{"name":"","email":"extra@example.test"}]')`);
    const sourceHeaders=[{name:'from',value:'from@example.test'},{name:'reply-to',value:'reply@example.test'}];
    const proof=rawReplyAuthority(new TextEncoder().encode([
      'From: External <from@example.test>','Reply-To: Reply <reply@example.test>',
      'Message-ID: <parent@example.test>','References: <root@example.test>','','Visible'
    ].join('\r\n')).buffer);
    const authority=storedReplyAuthority(proof,{name:'External',address:'from@example.test'},[addr('reply@example.test','Reply')],
      {parent:'<parent@example.test>',inReplyTo:null,references:'<root@example.test>'});
    if (!authority) throw new Error('missing synthetic source authority');
    database.query('UPDATE email_messages SET headers_json=?').run(appendReplyAuthority(sourceHeaders,authority));
    const select = (t: CollectionTarget = draftTarget) => selectComposition(env,a,bytes({ ownerUserId: a.userId,target: t }));
    const editor = async () => {
      const result = await select();
      if (!('updatedAt' in result)) throw new Error('expected editor');
      return result;
    };
    const command = async (patch: object) => {
      const current = await editor();
      return { target:draftTarget,ownerUserId: a.userId,revision: current.revision,operationId: op(),expectedUpdatedAt: current.updatedAt,
        bodyRevision: current.bodyRevision,attachmentRevision: current.attachmentRevision,
        attachmentIds: current.attachments.map(f => f.id),patch };
    };
    const post = (input: unknown) => patchComposition(env,a,bytes(input));
    const preview = async (source: CollectionTarget = inbound,mode = 'replyAll',revision?: string,attachments: unknown[] = []) =>
      previewComposition(env,a,bytes({ target: source,ownerUserId: a.userId,revision: revision ?? (await select(source)).revision,
        mode,includeText: true,attachments }));
    const row = () => database.query('SELECT * FROM workspace_drafts').get() as Record<string,unknown>;
    const receipts = () => database.query('SELECT count(*) AS n FROM workspace_composition_operations').get();
    const lookup = (request: Awaited<ReturnType<typeof command>>) => lookupComposition(DB as unknown as D1Database,a,
      new URLSearchParams({entityKind:'draft',folder:'drafts',id:draftTarget.id}),new Headers({
        'x-composition-operation-id': request.operationId,
        'x-composition-request-sha256': createHash('sha256').update(bytes(request)).digest('hex') }));
    return { database,DB,bucket,env,session,select,editor,command,post,preview,row,receipts,lookup };
  }

  test('edits explicit fields without reserializing opaque fields or exposing hidden addresses', async () => {
    const { database,post,command,row,editor } = setup();
    database.exec("UPDATE workspace_drafts SET bcc_json='[legacy-invalid',reply_to_json='opaque'");
    const before = row();
    const draft = await editor();
    expect(draft).toMatchObject({ hasBcc: true,replyTo: null,to: [addr('friend@example.test','Friend')] });
    expect(JSON.stringify(draft)).not.toMatch(/legacy-invalid|opaque|synthetic|token_hash|thread_key/);
    const result = await post(await command({ subject: '新主题' }));
    expect(row()).toEqual({ ...before,updated_at: result.updatedAt,subject: '新主题' });
    await expect(post(await command({ to: [] }))).rejects.toMatchObject({ status: 409 });
    await post(await command({ senderAddressId: 'team',replyToAddressId: 'ada',body: '',to: [addr('ok@example.test','OK')],
      cc: [],bcc: [addr('new-hidden@example.test')] }));
    expect(row()).toMatchObject({ from_name: 'Team',from_email: 'team@example.test',sender_address_id: 'team',body: '',
      reply_to_json: '[{"name":"Ada","email":"ada@example.test"}]',to_email: 'ok@example.test',cc: '',cc_json: '[]',
      bcc_json: '[{"name":"","email":"new-hidden@example.test"}]',idempotency_key: 'key',thread_key: 'thread',is_starred: 1 });
  });

  test('rejects malformed and overlapping recipients, untrusted sender choices, hidden replacements and duplicate JSON', async () => {
    const { post,command,receipts } = setup();
    const request = await command({ subject: 'New' });
    for (const patch of [{ to: [addr('bad')] },{ to: [addr('test@example.test','a\nb')] },{ cc: 'cc@example.test' },
      { bcc: [addr('FRIEND@example.test')] },{ cc: [addr('copy@example.test'),addr('COPY@example.test')] },
      { bcc: Array.from({ length: 49 },(_,i) => addr('bcc'+i+'@example.test')) },
      { senderAddressId: 'old' },{ replyToAddressId: 'outside' },{ from: 'other' },{ html: '<b>x</b>' },
      { subject: 'a\r\nb' },{ body: 'x'.repeat(1048577) },{ body: '\ud800' }]) {
      await expect(post({ ...request,patch })).rejects.toMatchObject({ status: 400 });
    }
    const serialized = JSON.stringify({ ...request,patch: { to: [addr('x@example.test')] } });
    await expect(post(serialized.replace('"name":','"na\\u006de":"x","name":'))).rejects.toMatchObject({ status: 400 });
    await expect(post({ ...request,patch: { subject: 'Draft' } })).rejects.toMatchObject({ status: 409 });
    expect(receipts()).toEqual({ n: 0 });
  });

  test('pins Owner, session, exact type, sender, domain, deletion and same-time edits inside the transaction', async () => {
    for (const sql of ["UPDATE workspace_owner SET user_id='other'","UPDATE workspace_sessions SET token_hash='swapped'",
      "UPDATE mail_domains SET enabled=0","UPDATE mail_addresses SET send_enabled=0 WHERE id='ada'",
      "UPDATE mail_addresses SET display_name='Changed' WHERE id='team'","UPDATE workspace_drafts SET deleted_at='now'",
      "UPDATE workspace_drafts SET user_id='other'", "UPDATE workspace_drafts SET bcc_json='changed'",
      "UPDATE workspace_drafts SET is_starred=0; UPDATE workspace_drafts SET is_starred=1",
      "INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key,relation_type) VALUES('id','user-1','same','x','key','draft'); DELETE FROM workspace_attachments"]) {
      const { post,command,DB,database,receipts,row } = setup();
      const request = await command({ subject: 'new' });
      DB.beforeBatch = () => database.exec(sql);
      await expect(post(request)).rejects.toMatchObject({ status: 409 });
      expect(receipts()).toEqual({ n: 0 });
      expect(row().subject).toBe('Draft');
    }
  });

  test('preserves exact Web and typed edit concurrency and returns one digest-bound receipt after a lost reply', async () => {
    const { post,command,DB,receipts,lookup,env,session,row } = setup();
    const request = await command({ subject: 'first' });
    await expect(lookup(request)).rejects.toMatchObject({ status: 404 });
    const stale = await command({ subject: 'later' });
    DB.afterCommit = () => { throw new Error('lost acknowledgement'); };
    const [one,two] = await Promise.all([post(request),post(request)]);
    expect(one).toEqual(two);
    expect(await lookup(request)).toEqual(one);
    expect(receipts()).toEqual({ n: 1 });
    await expect(post({ ...request,patch: { subject: 'second' } })).rejects.toMatchObject({ status: 409 });
    await expect(post(stale)).rejects.toMatchObject({ status: 409 });
    await expect(post({ ...stale,operationId: op(-86401) })).rejects.toMatchObject({ status: 410 });
    await expect(saveWorkspaceDraft(env,session,input({ draftId: 'same',expectedUpdatedAt: request.expectedUpdatedAt })))
      .rejects.toBeInstanceOf(DraftConflictError);
    expect(row().subject).toBe('first');
  });

  test('uses only stored visible roles for local replies and forwards, with no sender switch or state changes', async () => {
    const { preview,database,receipts } = setup();
    const changes = () => database.query('SELECT total_changes() AS n').get();
    const before = changes();
    const reply = await preview();
    expect(reply.draft).toMatchObject({ from: { addressId: 'ada' },to: [addr('reply@example.test','Reply')],
      cc: [addr('to@example.test','To'),addr('copy@example.test')],subject: 'Re: In',body: '\n\n> Visible',
      inReplyTo: '<parent@example.test>',references: '<root@example.test> <parent@example.test>' });
    const original = await preview(sent);
    expect(original.draft).toMatchObject({ to: [addr('reader@example.test')],cc: [addr('extra@example.test')] });
    const forward = await preview(inbound,'forward');
    expect(forward.draft).toMatchObject({ to: [],cc: [],attachments: [],inReplyTo: null,references: null });
    expect(forward.draft.body).not.toContain('@');
    // Match the forbidden JSON member rather than random hexadecimal revision substrings.
    expect(JSON.stringify([reply,original,forward])).not.toMatch(/hidden|"bcc"\s*:|secret|old@example|synthetic/i);
    expect(changes()).toEqual(before);
    expect(receipts()).toEqual({ n: 0 });
    database.exec(`UPDATE email_messages SET reply_to_json='[]',headers_json='[{"name":"from","value":"from@example.test"}]'`);
    expect((await preview()).draft.to).toEqual([addr('from@example.test','External')]);
    database.exec(`UPDATE email_messages SET reply_to_json='[{"name":"","email":"team@example.test"}]'`);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    database.exec("UPDATE email_messages SET reply_to_json='[bad'");
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  });

  test('rejects visible From gaps, lossy raw Cc and self plus aliases without hiding distinct external plus mail', async () => {
    const { database,preview } = setup();
    database.exec(`UPDATE email_messages SET reply_to_json='[]',headers_json='[]'`);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    database.exec(`UPDATE email_messages SET headers_json='[{"name":"from","value":"from@example.test"}]',
      cc_json='[]',cc='unexpected@example.test, unverified <actual@example.test>'`);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
    database.exec(`UPDATE email_messages SET cc='',cc_json='[{"name":"","email":"team+x@example.test"},
      {"name":"","email":"old+tag@example.test"},{"name":"","email":"owner+x@example.test"},
      {"name":"","email":"to+plus@example.test"}]'`);
    expect((await preview()).draft.cc.map(r => r.email)).toEqual(['to@example.test','to+plus@example.test']);
    database.exec(`UPDATE email_messages SET reply_to_json='[{"name":"","email":"team+tag@example.test"}]',
      headers_json='[{"name":"reply-to","value":"team+tag@example.test"}]'`);
    await expect(preview()).rejects.toMatchObject({ status: 409 });
  });

  test('rejects edits that make a draft unreadable and preserves server-only Reply-To across legacy autosave', async () => {
    const { post,command,row,env,session,database,editor,receipts } = setup();
    const saved = await post(await command({ replyToAddressId: 'ada' }));
    const reply = row().reply_to_json;
    await saveWorkspaceDraft(env,session,input({ draftId: 'same',expectedUpdatedAt: saved.updatedAt,replyTo: ['forged@example.test'] }));
    expect(row().reply_to_json).toBe(reply);
    database.query('UPDATE workspace_drafts SET reply_to_json=?').run('x'.repeat(16100));
    const before = row();
    await expect(post(await command({ cc: [addr('updated@example.test','Y'.repeat(180))] }))).rejects.toMatchObject({ status: 409 });
    expect(row()).toEqual(before);
    expect(receipts()).toEqual({ n: 1 });
    expect((await editor()).replyTo).toBeNull();
  });

  test('verifies staged canonical bytes, rechecks before activation and retires only the winning old object', async () => {
    const { post,command,editor,row,database,bucket,DB,lookup } = setup();
    const first = await command({ body: large });
    const saved = await post(first);
    expect(saved.bodyRevision).toBeTruthy();
    expect((await editor()).body).toBe(large);
    const previous = row();
    const next = await command({ body: large+'!' });
    DB.beforeBatch = () => database.exec("UPDATE workspace_drafts SET is_starred=0");
    await expect(post(next)).rejects.toMatchObject({ status: 409 });
    DB.beforeBatch = undefined;
    expect(row().body_object_id).toBe(previous.body_object_id);
    expect(database.query('SELECT state FROM mail_body_objects ORDER BY rowid').all()).toEqual([{ state: 'active' },{ state: 'delete_pending' }]);
    expect(bucket.objects.size).toBe(2);
    await post(await command({ body: 'small' }));
    expect(row().body_object_id).toBeNull();
    expect(database.query("SELECT count(*) AS n FROM mail_body_objects WHERE state='active'").get()).toEqual({ n: 0 });
    expect(await lookup(first)).toEqual(saved);
  });

  test('never activates a corrupt upload, rotated staged object or historic HTML projection', async () => {
    for (const mode of ['corrupt','rotated','html']) {
      const { post,command,bucket,editor,receipts,env,session } = setup();
      if (mode === 'html') {
        await saveWorkspaceDraft(env,session,input({ draftId: 'same',expectedUpdatedAt: (await editor()).updatedAt,html: '<p>Rich</p>' }));
        await expect(editor()).rejects.toMatchObject({ status: 409 });
      } else {
        const put = bucket.put.bind(bucket);
        bucket.put = async (key,value) => {
          const object = await put(key,value);
          if (mode === 'corrupt') bucket.values.get(key)![0] ^= 1;
          return mode === 'rotated' ? { ...object,version: 'replaced' } : object;
        };
        await expect(post(await command({ body: large }))).rejects.toMatchObject({ status: 409 });
        expect((await editor()).body).toBe('Original');
      }
      expect(receipts()).toEqual({ n: 0 });
    }
  });

  test('never replays on an ambiguous batch without a matching receipt', async () => {
    const { DB,command,post,lookup,receipts } = setup();
    const request = await command({ body: large });
    let attempts = 0;
    DB.batch = async () => { attempts++; throw new Error('connection closed'); };
    await expect(post(request)).rejects.toMatchObject({ status: 503 });
    await expect(lookup(request)).rejects.toMatchObject({ status: 404 });
    expect(attempts).toBe(1);
    expect(receipts()).toEqual({ n: 0 });
  });

  test('fails closed on stale, foreign, unmapped or quarantined sources and unselected attachments', async () => {
    for (const sql of ["UPDATE email_messages SET owner_user_id='other'","UPDATE email_messages SET mail_address_id=NULL",
      "UPDATE email_messages SET reply_to_json='[]'","UPDATE mail_addresses SET receive_enabled=0 WHERE id='ada'",
      "UPDATE mail_addresses SET email='replaced@example.test' WHERE id='old'",
      "INSERT INTO workspace_email_states(user_id,email_message_id,quarantined_at) VALUES('user-1','same','now')",
      "INSERT INTO workspace_email_states(user_id,email_message_id,deleted_at) VALUES('user-1','same','now')"]) {
      const { select,preview,database } = setup();
      const { revision } = await select(inbound);
      database.exec(sql);
      await expect(preview(inbound,'replyAll',revision)).rejects.toMatchObject({ status: 409 });
    }
    const { preview,select,post,command } = setup();
    await expect(preview(inbound,'forward',undefined,[{ id: 'x',sha256: '0'.repeat(64),exportRevision: 'x',inboxRevision: null }]))
      .rejects.toMatchObject({ status: 409 });
    await expect(select({ ...sent,id: 'email:same' })).rejects.toMatchObject({ status: 400 });
    await expect(post({ ...await command({ subject: 'no' }),target: sent })).rejects.toMatchObject({ status: 400 });
  });

  async function creation() {
    const state = setup();
    const { database,env,DB } = state;
    database.exec('UPDATE workspace_schema_metadata SET schema_version=49');
    const db = DB as unknown as D1Database;
    const { senders } = await listCreateSenders(db,a);
    expect(senders.map(s => s.addressId)).toEqual(['ada','team']);
    const request = { ownerUserId: a.userId,operationId: op(),from: senders[0],to: [],cc: [],bcc: [],subject: '',body: '' };
    const create = (changes: object = {}) => createDraft(env,a,bytes({ ...request,...changes }));
    const lookupCreate = (data: object = request,user = a) => lookupCreation(db,user,new Headers({
      'x-composition-operation-id': request.operationId,
      'x-composition-request-sha256': createHash('sha256').update(bytes(data)).digest('hex') }));
    const counts = () => database.query(`SELECT (SELECT count(*) FROM workspace_drafts WHERE id!='same') AS drafts,
      (SELECT count(*) FROM workspace_draft_create_operations) AS receipts`).get();
    return { ...state,create,request,lookupCreate,counts };
  }

  test('creates one empty draft under contention and reconciles by raw bytes after edit and removal', async () => {
    const { database,create,lookupCreate,request,counts,select,session,env } = await creation();
    await expect(lookupCreate()).rejects.toMatchObject({ status: 404 });
    const [one,two] = await Promise.all([create(),create()]);
    expect(one).toEqual(two);
    expect(counts()).toEqual({ drafts: 1,receipts: 1 });
    expect(one).toMatchObject({ action: 'create',outcome: 'committed',bodyRevision: null,attachmentRevision: 0 });
    expect(await select({ ...target,id: one.id })).toMatchObject({ subject: '',body: '',to: [],cc: [],hasBcc: false });
    await expect(create({ body: ' ' })).rejects.toMatchObject({ status: 409 });
    await expect(lookupCreate({ ...request,subject: 'different' })).rejects.toMatchObject({ status: 409 });
    await expect(lookupCreate(request,{ ...a,userId: 'foreign' })).rejects.toMatchObject({ status: 404 });
    await expect(createDraft(env,a,bytes(' '+JSON.stringify(request)))).rejects.toMatchObject({ status: 409 });
    await saveWorkspaceDraft(env,session,input({ draftId: one.id,expectedUpdatedAt: one.updatedAt }));
    database.query('DELETE FROM workspace_drafts WHERE id=?').run(one.id);
    expect(await lookupCreate()).toEqual(one);
    expect(await create()).toEqual(one);
    expect(counts()).toEqual({ drafts: 0,receipts: 1 });
  });

  test('stores exact whitespace and Unicode without distributing Bcc or exposing raw mail in receipts or search', async () => {
    const { create,select,lookupCreate,request,database,receipts } = await creation();
    const data = { ...request,to: [addr('to@example.test','读者')],cc: [addr('c@example.test')],
      bcc: [addr('blind@example.test')],subject: ' 未命名草稿 🙂 ',body: ' \r\n é\t 中文 \n' };
    const receipt = await create(data);
    const selected = await select({ ...target,id: receipt.id });
    expect(selected).toMatchObject({ subject: data.subject,body: data.body,to: data.to,cc: data.cc,hasBcc: true });
    expect(JSON.stringify([selected,receipt])).not.toContain('blind@');
    expect(JSON.stringify(receipt)).not.toMatch(/example|"bcc"|subject|body_object|r2_key|snapshot/u);
    expect(await lookupCreate(data)).toEqual(receipt);
    expect(database.query('SELECT bcc_json FROM workspace_drafts WHERE id=?').get(receipt.id))
      .toEqual({ bcc_json: JSON.stringify(data.bcc) });
    expect(JSON.stringify(database.query('SELECT * FROM workspace_search_documents WHERE entity_id=?').get(receipt.id)))
      .not.toContain('blind@');
    expect(receipts()).toEqual({ n: 0 });
  });

  test('rejects unsupported inputs, duplicate keys, bad addresses, overflows, wrong identity and expired operation', async () => {
    const { env,create,request,counts } = await creation();
    for (const input of [{ ownerUserId: 'foreign' },{ send: true },{ html: '' },{ attachmentIds: [] },{ target },
      { subject: 'x\r' },{ subject: '字'.repeat(333) },{ body: 'x\0' },{ body: 'x'.repeat(1048577) },
      { to: [addr('bad')] },{ bcc: null },{ to: [addr('a@example.test')],bcc: [addr('A@example.test')] },
      { operationId: op(1000) },{ cc: Array.from({ length: 51 },(_,i) => addr(i+'@example.test')) },
      { to: Array.from({ length: 25 },(_,i) => addr(i+'@example.test','字'.repeat(80))) }]) {
      await expect(create(input)).rejects.toMatchObject({ status: 400 });
    }
    await expect(createDraft(env,a,bytes(JSON.stringify(request).replace('"name":','"na\\u006de":"X","name":'))))
      .rejects.toMatchObject({ status: 400 });
    for (const key of ['name','email','addressId','domainId','revision']) {
      await expect(create({ from: { ...request.from,[key]: key==='email' ? 'x@example.test' : 'f'.repeat(64) } }))
        .rejects.toMatchObject({ status: 409 });
    }
    await expect(create({ operationId: op(-86401) })).rejects.toMatchObject({ status: 410 });
    expect(counts()).toEqual({ drafts: 0,receipts: 0 });
  });

  test('rechecks Owner, sender, session, domain and selected version in the final statement', async () => {
    for (const sql of ["UPDATE mail_addresses SET display_name='Other'","UPDATE mail_addresses SET send_enabled=0",
      "UPDATE mail_addresses SET owner_user_id='foreign'","UPDATE mail_domains SET enabled=0",
      "UPDATE mail_domains SET updated_at='later'","UPDATE workspace_sessions SET revoked_at='now'",
      'DELETE FROM workspace_owner','UPDATE workspace_schema_metadata SET schema_version=48']) {
      const { DB,database,create,counts } = await creation();
      DB.beforeBatch = () => database.exec(sql);
      await expect(create()).rejects.toMatchObject({ status: 409 });
      expect(counts()).toEqual({ drafts: 0,receipts: 0 });
    }
  });

  test('reserves distinct canonical objects and activates only the winner for concurrent large creates', async () => {
    const { create,select,database,counts } = await creation();
    const body = 'x'.repeat(1024*1024);
    const [one,two] = await Promise.all([create({ body }),create({ body })]);
    expect(one).toEqual(two);
    expect(counts()).toEqual({ drafts: 1,receipts: 1 });
    expect(await select({ ...target,id: one.id })).toMatchObject({ body });
    expect(database.query("SELECT id FROM mail_body_objects WHERE state='active'").all()).toEqual([{ id: one.bodyRevision }]);
    expect(database.query("SELECT * FROM mail_body_objects WHERE state='delete_pending' AND delete_after IS NULL").all()).toEqual([]);
  });

  test('rolls back draft, search and activation on receipt failure, retains pending objects on storage errors', async () => {
    for (const stage of ['put','verify','head','activation','receipt']) {
      const { bucket,database,create,counts,DB } = await creation();
      if (stage==='put') bucket.put = async () => { throw new Error('offline'); };
      if (stage==='verify') bucket.get = async () => null;
      if (stage==='head') bucket.head = async () => null;
      if (stage==='activation') DB.beforeBatch = () => database.exec("UPDATE mail_body_objects SET sha256='bad'");
      if (stage==='receipt') database.exec(`CREATE TRIGGER fault BEFORE INSERT ON workspace_draft_create_operations
        BEGIN SELECT RAISE(ABORT,'synthetic'); END`);
      await expect(create({ body: large })).rejects.toThrow();
      expect(counts()).toEqual({ drafts: 0,receipts: 0 });
      expect(database.query('SELECT state FROM mail_body_objects').all()).toEqual([{ state: 'delete_pending' }]);
      expect(database.query("SELECT * FROM workspace_search_documents WHERE entity_kind='draft' AND entity_id!='same'").all()).toEqual([]);
    }
  });

  test('returns unknown on lost ack with unavailable proof and later confirms without repeating a write', async () => {
    const { create,DB,request,lookupCreate,counts } = await creation();
    const prepare = DB.prepare.bind(DB);
    let commits = 0;
    DB.afterCommit = () => {
      commits++;
      DB.prepare = () => { throw new Error('offline'); };
      throw new Error('lost');
    };
    await expect(create({ body: large })).rejects.toMatchObject({ status: 503 });
    DB.prepare = prepare;
    expect(await lookupCreate({ ...request,body: large })).toMatchObject({ outcome: 'committed' });
    expect(commits).toBe(1);
    expect(counts()).toEqual({ drafts: 1,receipts: 1 });
  });

  test('a racing different payload cannot claim a winning ID, nor can an earlier PATCH receipt', async () => {
    const { request,create,lookupCreate,post,command,counts,database } = await creation();
    const patch = { ...await command({ subject: 'Edited' }),operationId: request.operationId };
    await post(patch);
    await expect(lookupCreate(patch)).rejects.toMatchObject({ status: 404 });
    const results = await Promise.allSettled([create({ subject: 'A' }),create({ subject: 'B' })]);
    expect(results.filter(r => r.status==='fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status==='rejected')).toMatchObject({ reason: { status: 409 } });
    const subject = results[0].status==='fulfilled' ? 'A' : 'B';
    const winner = await lookupCreate({ ...request,subject });
    expect(database.query('SELECT subject FROM workspace_drafts WHERE id=?').get(winner.id)).toEqual({ subject });
    expect(counts()).toEqual({ drafts: 1,receipts: 1 });
  });

  test('caps live receipts, prunes only 16 and rejects missing generation or search side effects', async () => {
    const { database,create,counts } = await creation();
    database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024)
      INSERT INTO workspace_draft_create_operations
      SELECT printf('%047d',i),'user-1',printf('d%d',i),printf('%064d',i),'now',NULL,4102444800 FROM n`);
    await expect(create()).rejects.toMatchObject({ status: 409 });
    expect(counts()).toEqual({ drafts: 0,receipts: 1024 });
    database.exec('UPDATE workspace_draft_create_operations SET expires_at=1');
    await create();
    expect(counts()).toEqual({ drafts: 1,receipts: 1009 });
    for (const trigger of ['composition_draft_insert','workspace_drafts_search_ai']) {
      const state = await creation();
      state.database.exec('DROP TRIGGER '+trigger);
      await expect(state.create()).rejects.toMatchObject({ status: 409 });
      expect(state.counts()).toEqual({ drafts: 0,receipts: 0 });
    }
  });

  test('frames UTF-8 bytes including slash, combining mark, emoji and CRLF for native confirmation', () => {
    expect(candidateDigest({ ownerUserId: 'u',target: { entityKind: 'inbound',id: 'email:m',folder: 'inbox',
      addressId: 'a',domainId: 'd' },revision: '0'.repeat(64),mode: 'replyAll',includeText: true },{
      from: { addressId: 'a',domainId: 'd',name: '阿/达',email: 'a@example.test',canSend: true,canReceive: true },
      to: [addr('t@example.test','🙂')],cc: [],subject: 'Re: e\u0301',body: '\n\n> A/B\r\n> 中文',
      inReplyTo: null,references: null
    })).toBe('81b83151e2f536d2e6487560b2f9ea101a89527fdf36902444a84ee55ad95433');
  });

  async function reviewed(source: CollectionTarget = inbound,mode: 'reply'|'replyAll'|'forward' = 'replyAll',includeText = true,
    configure?: (state: Awaited<ReturnType<typeof creation>>) => Promise<void>) {
    const state = await creation();
    await configure?.(state);
    const { revision } = await state.select(source);
    const params = { ownerUserId: a.userId,target: source,revision,mode,includeText,attachments: [] };
    const { draft } = await previewComposition(state.env,a,bytes(params));
    const command = { ...params,operationId: state.request.operationId,candidateDigest: candidateDigest(params,draft) };
    const save = (changes: object = {}) => createFromSource(state.env,a,bytes({ ...command,...changes }));
    const saved = () => state.database.query("SELECT * FROM workspace_drafts WHERE id<>'same'").get();
    return { ...state,draft,command,save,saved };
  }

  function upgradeLineage(state:Awaited<ReturnType<typeof creation>>) {
    state.database.exec('UPDATE workspace_schema_metadata SET schema_version=52');
    state.database.exec(realMigration);state.database.exec(deliveryMigration);state.database.exec(depthMigration);state.database.exec(lineageMigration);
    state.DB.enforceD1Bindings=true;
  }
  const digestOf=(value:unknown)=>createHash('sha256').update(bytes(value)).digest('hex');
  function originalHeaders(operationId:string,input:unknown){return new Headers({'x-composition-operation-id':operationId,'x-composition-request-sha256':digestOf(input)});}
  async function classify(state:Pick<ReturnType<typeof setup>,'env'|'select'>,id:string){
    const t={...target,id},selected=await state.select(t);
    return classifyDraftLineage(state.env,a,bytes({ownerUserId:a.userId,target:t,revision:selected.revision}));
  }

  test('schema56 typed manual creation appends durable origin atomically, old rows unknown, later typed edits keep origin',async()=>{
    const state=await creation();upgradeLineage(state);
    const {database,request,create,env,session,select}=state;
    expect((await classify(state,'same')).kind).toBe('unknown');
    const command={...request,to:[addr('reader@example.test')],bcc:[addr('hidden@example.test')],subject:'Private subject',body:'Private body'};
    const made=await create(command);expect(made).toMatchObject({action:'create',outcome:'committed'});
    const row=database.query('SELECT * FROM workspace_draft_lineage').get();
    expect(row).toMatchObject({draft_id:made.id,owner_user_id:a.userId,operation_id:request.operationId,request_sha256:digestOf(command),
      kind:'manual',source_target_sha256:null,source_revision_sha256:null,candidate_sha256:null});
    expect(JSON.stringify(row)).not.toContain('Private');expect(JSON.stringify(row)).not.toContain('hidden@example.test');
    expect((await classify(state,made.id)).kind).toBe('manual');
    const t={...target,id:made.id},ed=await select(t);if(!('updatedAt' in ed))throw Error('draft selection expected');
    await patchComposition(env,a,bytes({ownerUserId:a.userId,target:t,revision:ed.revision,operationId:op(),expectedUpdatedAt:ed.updatedAt,
      bodyRevision:ed.bodyRevision,attachmentRevision:ed.attachmentRevision,attachmentIds:ed.attachments.map(f=>f.id),
      patch:{subject:'Updated',body:'Updated body',to:[addr('changed@example.test')],cc:[],bcc:[addr('another-hidden@example.test')]}}));
    expect(database.query('SELECT * FROM workspace_draft_lineage').get()).toEqual(row);
    expect((await classify(state,made.id)).kind).toBe('manual');
    const db=state.DB as unknown as D1Database,headers=originalHeaders(request.operationId,command);
    const durable=await lookupDraftCreationLineage(db,a,headers);
    expect(durable).toEqual({version:1,action:'draft-lineage-create',outcome:'committed',ownerUserId:a.userId,id:made.id,
      operationId:request.operationId,requestSha256:digestOf(command),kind:'manual',draftAvailability:'active'});
    await expect(lookupDraftCreationLineage(db,{...a,userId:'foreign'},headers)).rejects.toMatchObject({status:404});
    await expect(lookupDraftCreationLineage(db,a,originalHeaders(request.operationId,{...command,body:'tampered'}))).rejects.toMatchObject({status:409});
    database.exec('PRAGMA recursive_triggers=OFF');
    const key='flaremail:draft:'+made.id;
    expect(()=>database.query("INSERT OR REPLACE INTO workspace_drafts(id,user_id,idempotency_key) VALUES('replacement',?,?)").run(a.userId,key)).toThrow('draft lineage consumed identity');
    expect(()=>database.query("UPDATE OR REPLACE workspace_drafts SET idempotency_key=? WHERE id='same'").run(key)).toThrow('draft lineage identity immutable');
    expect(database.query('SELECT id FROM workspace_drafts WHERE id=?').get(made.id)).toEqual({id:made.id});
    expect(database.query("SELECT idempotency_key FROM workspace_drafts WHERE id='same'").get()).toEqual({idempotency_key:'key'});
    database.query('UPDATE workspace_drafts SET deleted_at=? WHERE id=?').run(new Date().toISOString(),made.id);
    expect((await lookupDraftCreationLineage(db,a,headers)).draftAvailability).toBe('not-active');
    database.query('UPDATE workspace_drafts SET deleted_at=NULL WHERE id=?').run(made.id);
    expect((await lookupDraftCreationLineage(db,a,headers)).draftAvailability).toBe('active');
    database.query('DELETE FROM workspace_draft_create_operations WHERE operation_id=?').run(request.operationId);
    await expect(create(command)).rejects.toMatchObject({status:409});
    expect(state.counts()).toEqual({drafts:1,receipts:0});
    database.query('DELETE FROM workspace_drafts WHERE id=?').run(made.id);
    expect((await lookupDraftCreationLineage(db,a,headers)).draftAvailability).toBe('not-active');
    expect(()=>database.query('INSERT INTO workspace_drafts(id,user_id) VALUES(?,?)').run(made.id,a.userId)).toThrow();
    expect(()=>database.query("INSERT OR REPLACE INTO workspace_drafts(id,user_id,idempotency_key) VALUES('replacement',?,?)").run(a.userId,key)).toThrow();
    expect(()=>database.query("UPDATE OR REPLACE workspace_drafts SET idempotency_key=? WHERE id='same'").run(key)).toThrow();

    expect(()=>database.query("UPDATE workspace_drafts SET id=? WHERE id='same'").run(made.id)).toThrow();
    database.exec('PRAGMA recursive_triggers=OFF');
    expect(()=>database.exec('INSERT OR REPLACE INTO workspace_draft_lineage SELECT * FROM workspace_draft_lineage')).toThrow();
    expect(()=>database.exec("UPDATE workspace_draft_lineage SET kind='forward'")).toThrow();
    expect(()=>database.exec('DELETE FROM workspace_draft_lineage')).toThrow();
    expect(database.query('SELECT * FROM workspace_draft_lineage').get()).toEqual(row);
    expect(Math.max(...state.DB.bindings.map(b=>b.count))).toBeLessThanOrEqual(100);
    // Old legacy new-create remains explicitly unknown (same idempotency key
    // format is not provenance); no automatic classification/backfill.
    const legacy=await saveWorkspaceDraft(env,session,input({senderAddressId:'ada'}));
    expect((await classify(state,legacy.message.id)).kind).toBe('unknown');
  });

  test('verified Reply with and without Message-ID, Reply All and Forward retain origin and three hashes after reopen',async()=>{
    for(const kind of ['reply','replyAll','forward'] as const)for(const noParent of kind==='reply'?[false,true]:[false]){
      const state=await reviewed(kind==='forward'?sent:inbound,kind,true,async s=>{
        upgradeLineage(s);
        if(noParent){
          const raw=bytes('From: External <from@example.test>\r\nReply-To: Reply <reply@example.test>\r\n\r\nVisible');
          const authority=storedReplyAuthority(rawReplyAuthority(raw.buffer as ArrayBuffer),{name:'External',address:'from@example.test'},
            [addr('reply@example.test','Reply')],{parent:null,inReplyTo:null,references:null});
          expect(authority).not.toBeNull();
          s.database.query('UPDATE email_messages SET message_id=NULL,"references"=NULL,in_reply_to=NULL,headers_json=?').run(appendReplyAuthority([{name:'from',value:'from@example.test'},{name:'reply-to',value:'reply@example.test'}],authority));
        }
      });
      const made=await state.save();expect(made.outcome).toBe('committed');
      const proof=state.database.query('SELECT * FROM workspace_draft_lineage').get();
      expect(proof).toMatchObject({kind,source_revision_sha256:state.command.revision,candidate_sha256:state.command.candidateDigest,
        source_target_sha256:digestOf(['flaremail-draft-lineage-source-v1',a.userId,state.command.target.entityKind,state.command.target.id,state.command.target.folder,state.command.target.addressId,state.command.target.domainId])});
      expect(JSON.stringify(proof)).not.toContain('reply@example.test');expect(JSON.stringify(proof)).not.toContain('email:same');
      expect((await classify(state,made.id)).kind).toBe(kind);
      const header=()=>state.database.query('SELECT message_id,in_reply_to,"references",thread_key FROM workspace_drafts WHERE id=?').get(made.id);
      const original=header();
      if(noParent||kind==='forward')expect(original).toEqual({message_id:null,in_reply_to:null,references:null,thread_key:null});
      // The ordinary legacy editor may update the text/recipients without
      // supplied RFC pins; those pins remain server-owned exactly.
      const view=await state.select({...target,id:made.id});if(!('updatedAt' in view))throw Error('draft selection expected');
      await saveWorkspaceDraft(state.env,state.session,input({draftId:made.id,expectedUpdatedAt:view.updatedAt,bodyRevision:view.bodyRevision,
        attachmentRevision:view.attachmentRevision,subject:'Legitimate edit',body:'Updated text'}));
      expect(header()).toEqual(original);expect(state.database.query('SELECT * FROM workspace_draft_lineage').get()).toEqual(proof);
      expect((await classify(state,made.id)).kind).toBe(kind);
      const changed=await state.select({...target,id:made.id});if(!('updatedAt' in changed))throw Error('draft selection expected');
      await expect(saveWorkspaceDraft(state.env,state.session,input({draftId:made.id,expectedUpdatedAt:changed.updatedAt,
        bodyRevision:changed.bodyRevision,attachmentRevision:changed.attachmentRevision,inReplyTo:'<forged@example.test>'}))).rejects.toMatchObject({status:409,code:'DRAFT_LINEAGE_CONFLICT'});
      expect(()=>state.database.query('UPDATE workspace_drafts SET in_reply_to=? WHERE id=?').run('<forged@example.test>',made.id)).toThrow();
      expect(()=>state.database.query('UPDATE workspace_drafts SET user_id=? WHERE id=?').run('foreign',made.id)).toThrow();
      expect(header()).toEqual(original);
      expect(Math.max(...state.DB.bindings.map(b=>b.count))).toBeLessThanOrEqual(100);
    }
  });

  test('unknown typed create ACK requires exact durable recovery after original receipt pruning, never another creation',async()=>{
    const state=await creation();upgradeLineage(state);const {DB,request,create,database}=state;
    const prepare=DB.prepare.bind(DB);
    DB.afterCommit=()=>{DB.prepare=()=>{throw Error('lost local ACK');};throw Error('lost response');};
    await expect(create()).rejects.toMatchObject({status:503});DB.prepare=prepare;DB.afterCommit=undefined;
    const first=database.query('SELECT draft_id AS id FROM workspace_draft_lineage').get() as {id:string};
    database.query('DELETE FROM workspace_draft_create_operations WHERE operation_id=?').run(request.operationId);
    const recovered=await lookupDraftCreationLineage(DB as unknown as D1Database,a,originalHeaders(request.operationId,request));
    expect(recovered).toMatchObject({id:first.id,kind:'manual',draftAvailability:'active'});
    await expect(create()).rejects.toMatchObject({status:409});expect(state.counts()).toEqual({drafts:1,receipts:0});
    expect(()=>database.query('INSERT INTO workspace_draft_create_operations VALUES(?,?,?,?,?,?,?)').run(request.operationId,a.userId,first.id,digestOf(request),'now',null,1)).toThrow();
  });

  test('schema56 transition or missing lineage guard cannot silently create unknown typed draft; old create preserves old data',async()=>{
    const older=await creation();older.DB.beforeBatch=()=>{older.DB.beforeBatch=undefined;upgradeLineage(older);};
    await expect(older.create()).rejects.toMatchObject({status:409});expect(older.counts()).toEqual({drafts:0,receipts:0});
    expect(older.database.query('SELECT count(*) n FROM workspace_draft_lineage').get()).toEqual({n:0});
    for(const change of ["DROP TRIGGER draft_lineage_delete","UPDATE workspace_schema_metadata SET schema_version=55"]){
      const state=await creation();upgradeLineage(state);state.DB.beforeBatch=()=>{state.DB.beforeBatch=undefined;state.database.exec(change);};
      await expect(state.create()).rejects.toMatchObject({status:409});expect(state.counts()).toEqual({drafts:0,receipts:0});
    }
    const old=await creation(),receipt=await old.create();upgradeLineage(old);
    expect(await old.lookupCreate()).toEqual(receipt);expect((await classify(old,receipt.id)).kind).toBe('unknown');
    expect(old.database.query('SELECT count(*) n FROM workspace_draft_lineage').get()).toEqual({n:0});
  });

  test('actual exported classifier and durable lookup require current typed owner, exact shape and request digest',async()=>{
    const state=await creation();upgradeLineage(state);const made=await state.create();
    const token='synthetic-lineage-route-token',db=state.database;db.query("UPDATE workspace_sessions SET token_hash=? WHERE id='session-1'").run(await hashSessionToken(token));
    const routeActor={...a,tokenHash:await hashSessionToken(token)};
    const t={...target,id:made.id},selection=await selectComposition(state.env,routeActor,bytes({ownerUserId:a.userId,target:t}));
    const event=(path:string,body:unknown,headers:Record<string,string>={},auth=true)=>{
      const url=new URL('https://mail.example.test/api/workspace/composition/v2/'+path);
      return {url,request:new Request(url,{method:body===null?'GET':'POST',headers:{'content-type':'application/json',...headers},body:body===null?undefined:JSON.stringify(body)}),
        platform:{env:state.env},locals:auth?{workspaceSession:state.session,workspaceSessionToken:token}:{}} as never;
    };
    const command={ownerUserId:a.userId,target:t,revision:selection.revision};
    const c=await lineageRoute(event('draft-lineage',command));expect(c.status).toBe(200);
    expect((await c.json() as {data:unknown}).data).toEqual({version:1,action:'draft-lineage',ownerUserId:a.userId,target:t,revision:selection.revision,kind:'manual'});
    expect((await lineageRoute(event('draft-lineage',{...command,kind:'forward'}))).status).toBe(400);
    expect((await lineageRoute(event('draft-lineage',{...command,revision:'0'.repeat(64)}))).status).toBe(409);
    expect((await lineageRoute(event('draft-lineage',command,{},false))).status).toBe(401);
    const headers=Object.fromEntries(originalHeaders(state.request.operationId,state.request));
    const lookup=await durableLineageRoute(event('create/operation',null,headers));expect(lookup.status).toBe(200);
    expect((await lookup.json() as {data:unknown}).data).toEqual({version:1,action:'draft-lineage-create',outcome:'committed',ownerUserId:a.userId,
      id:made.id,operationId:state.request.operationId,requestSha256:digestOf(state.request),kind:'manual',draftAvailability:'active'});
    expect((await durableLineageRoute(event('create/operation?bad=1',null,headers))).status).toBe(400);
    expect((await durableLineageRoute(event('create/operation',null,{...headers,'x-composition-request-sha256':'0'.repeat(64)}))).status).toBe(409);
    expect((await durableLineageRoute(event('create/operation',null,headers,false))).status).toBe(401);
    const before=db.query('SELECT total_changes() n').get();
    await durableLineageRoute(event('create/operation',null,headers));await lineageRoute(event('draft-lineage',command));
    expect(db.query('SELECT total_changes() n').get()).toEqual(before);
    db.exec("UPDATE workspace_sessions SET revoked_at='2026-12-29T00:00:00Z'");
    expect((await durableLineageRoute(event('create/operation',null,headers))).status).toBe(404);
    expect((await lineageRoute(event('draft-lineage',command))).status).toBe(409);
  });

  test('single Reply has an independent literal-mode UTF-8 digest golden vector', () => {
    expect(candidateDigest({ ownerUserId:'u',target:{ entityKind:'inbound',id:'email:m',folder:'inbox',
      addressId:'a',domainId:'d' },revision:'0'.repeat(64),mode:'reply',includeText:true },{
      from:{ addressId:'a',domainId:'d',name:'阿/达',email:'a@example.test',canSend:true,canReceive:true },
      to:[addr('t@example.test','🙂')],cc:[],subject:'Re: e\u0301',body:'\n\n> A/B\r\n> 中文',
      inReplyTo:null,references:null
    })).toBe('80240150208c89b3e7b26868cbedee7409c99c54fb3adbe00495a13bdac72f95');
  });

  test('historical single Reply has separate 26-frame digest domain and independently computed UTF-8 vector', () => {
    expect(candidateDigest({ ownerUserId:'u',target:{ entityKind:'inbound',id:'email:m',folder:'inbox',
      addressId:'a',domainId:'d' },revision:'0'.repeat(64),mode:'reply',includeText:true,historicalProof:'ab'.repeat(32) },{
      from:{ addressId:'a',domainId:'d',name:'阿/达',email:'a@example.test',canSend:true,canReceive:true },
      to:[addr('t@example.test','🙂')],cc:[],subject:'Re: e\u0301',body:'\n\n> A/B\r\n> 中文',
      inReplyTo:null,references:null
    })).toBe('e2e6b2aeba0f39743492639d4d3a0b95659e54df44b049a8001c622fcbe47268');
  });

  test.each([49,53,54,55,56])('exercises selection, availability, preview, confirmation and receipt through real handlers on schema %i', async (schema) => {
    const state = await creation(), { database,env,session,counts } = state;
    if(schema>=53){database.exec('UPDATE workspace_schema_metadata SET schema_version=52');database.exec(realMigration);if(schema>=54)database.exec(deliveryMigration);if(schema>=55)database.exec(depthMigration);if(schema===56)database.exec(lineageMigration);}
    const token = 'synthetic-route-token';
    database.query("UPDATE workspace_sessions SET token_hash=? WHERE id='session-1'").run(await hashSessionToken(token));
    const event = (path: string,body: unknown,headers: Record<string,string> = {},auth = true) => {
      const url = new URL('https://mail.example.test/api/workspace/composition/v1/'+path);
      return { url,request: new Request(url,{ method: body===null?'GET':'POST',headers: {
        'content-type':'application/json',...headers }, body: body===null?undefined:JSON.stringify(body) }),
        params:{},platform:{ env },locals:auth?{ workspaceSession:session,workspaceSessionToken:token }:{} } as never;
    };
    const selected = { ownerUserId:a.userId,target:inbound };
    const selection = await selectionRoute(event('selection',selected));
    expect(selection.status).toBe(200);
    const { revision } = (await selection.json() as { data: { revision: string } }).data;
    const availability = await replyAvailabilityRoute(event('reply/availability',{ ...selected,revision }));
    expect(availability.status).toBe(200);
    const base = { ...selected,revision,mode:'reply' as const,includeText:true,attachments:[] };
    const preview = await previewRoute(event('preview',base));
    expect(preview.status).toBe(200);
    const { draft } = (await preview.json() as { data: { draft: Awaited<ReturnType<typeof previewComposition>>['draft'] } }).data;
    expect(draft.to).toEqual([addr('reply@example.test','Reply')]);
    expect(draft.cc).toEqual([]);
    expect(counts()).toEqual({ drafts:0,receipts:0 });
    const command = { ...base,operationId:op(),candidateDigest:candidateDigest(base,draft) };
    const headers = { 'x-composition-operation-id':command.operationId,
      'x-composition-request-sha256':createHash('sha256').update(bytes(command)).digest('hex') };
    expect((await receiptRoute(event('create',null,headers))).status).toBe(404);
    expect((await sourceCreateRoute(event('create/from-source',command,{},false))).status).toBe(401);
    const saved = await sourceCreateRoute(event('create/from-source',command));
    expect(saved.status).toBe(200);
    const receipt = (await saved.json() as { data: { operation: unknown } }).data.operation;
    expect(counts()).toEqual({ drafts:1,receipts:1 });
    const lookup = await receiptRoute(event('create',null,headers));
    expect(lookup.status).toBe(200);
    expect((await lookup.json() as { data: { operation: unknown } }).data.operation).toEqual(receipt);
    expect((await receiptRoute(event('create',null,{ ...headers,'x-composition-request-sha256':'a'.repeat(64) }))).status).toBe(409);
    expect(database.query("SELECT count(*) n FROM workspace_messages WHERE folder='sent'").get()).toEqual({ n:1 });
    expect(database.query('SELECT count(*) n FROM workspace_email_states').get()).toEqual({ n:0 });
  });

  test('advertises single Reply only through the new authenticated exact availability route, without reads or writes outside selection', async () => {
    const state = await creation();
    const { database,env,bucket,session } = state;
    const token = 'synthetic-session-token';
    const hash = await hashSessionToken(token);
    database.query("UPDATE workspace_sessions SET token_hash=? WHERE id='session-1'").run(hash);
    const actor = { ...a,tokenHash: hash };
    const { revision } = await selectComposition(env,actor,bytes({ ownerUserId: a.userId,target: inbound }));
    const input = { ownerUserId: a.userId,target: inbound,revision };
    const event = (body: unknown, options: { auth?: boolean; query?: string; headers?: Record<string,string> } = {}) => {
      const url = new URL('https://mail.example.test/api/workspace/composition/v1/reply/availability'+(options.query ?? ''));
      return { url,request: new Request(url,{ method: 'POST',headers: { 'content-type': 'application/json',...options.headers },
        body: typeof body === 'string' ? body : JSON.stringify(body) }),params: {},platform: { env },
        locals: options.auth===false ? {} : { workspaceSession: session,workspaceSessionToken: token } } as never;
    };
    const changes = () => database.query('SELECT total_changes() n').get();
    const before = changes();
    bucket.get = async () => { throw new Error('availability must not load object bytes'); };
    bucket.head = async () => { throw new Error('availability must not fetch file metadata'); };
    const response = await replyAvailabilityRoute(event(input));
    expect(response.status).toBe(200);
    expect((await response.json() as { data: unknown }).data).toEqual({ version: 1,...input,mode: 'reply',available: true });
    expect((await replyAvailabilityRoute(event(input,{ auth: false }))).status).toBe(401);
    for (const invalid of [ { ...input,ownerUserId: 'foreign' },{ ...input,target: sent },{ ...input,target },
      { ...input,revision: 'x' },{ ...input,mode: 'reply' },JSON.stringify(input).replace('"revision":','"revision":null,"revision":') ]) {
      expect((await replyAvailabilityRoute(event(invalid))).status).toBe(400);
    }
    expect((await replyAvailabilityRoute(event(input,{ query: '?x=1' }))).status).toBe(400);
    expect((await replyAvailabilityRoute(event(input,{ headers: { 'x-composition-operation-id': 'x' } }))).status).toBe(400);
    for (const change of [{ revision: '0'.repeat(64) },{ target: { ...inbound,addressId: 'team' } }]) {
      expect((await replyAvailabilityRoute(event({ ...input,...change }))).status).toBe(409);
    }
    expect(changes()).toEqual(before);
    for (const schema of [43,48]) {
      database.query('UPDATE workspace_schema_metadata SET schema_version=?').run(schema);
      expect((await replyAvailabilityRoute(event(input))).status).toBe(503);
    }
    for (const schema of [49,50,51,52]) {
      database.query('UPDATE workspace_schema_metadata SET schema_version=?').run(schema);
      const { revision: current } = await selectComposition(env,actor,bytes({ ownerUserId: a.userId,target: inbound }));
      expect((await replyAvailabilityRoute(event({ ...input,revision: current }))).status).toBe(200);
    }
    expect(state.counts()).toEqual({ drafts: 0,receipts: 0 });
    expect(database.query('SELECT count(*) n FROM workspace_email_states').get()).toEqual({ n: 0 });
  });

  async function replaceReplySource(database: Database,headers: string[]) {
    const raw=new TextEncoder().encode([...headers,'Message-ID: <parent@example.test>',
      'References: <root@example.test>','','Visible'].join('\r\n')).buffer;
    const parsed=await parseInboundMime(raw);
    const addresses=parsed.replyTo.map(r=>addr(r.address.toLowerCase(),r.name));
    const authority=storedReplyAuthority(proveReplyAuthority(raw,parsed),parsed.from,addresses,
      {parent:parsed.messageId,inReplyTo:parsed.inReplyTo,references:parsed.references});
    if (!authority) throw new Error('fixture authority was not proven');
    database.query('UPDATE email_messages SET "from"=?,headers_json=?,reply_to_json=?').run(
      inboundAddressLabel(parsed.from,''),appendReplyAuthority(parsed.headers,authority),JSON.stringify(addresses));
  }

  test('single Reply derives exactly one authoritative To, never copies original To, Cc or Bcc, and never sends', async () => {
    for (const includeText of [false,true]) {
      const state = await reviewed(inbound,'reply',includeText);
      const { save,saved,database,draft,command,lookupCreate,counts } = state;
      const before = database.query('SELECT * FROM email_messages').get();
      expect(draft).toMatchObject({ from: { addressId: 'ada',domainId: 'zone' },
        to: [addr('reply@example.test','Reply')],cc: [],attachments: [],subject: 'Re: In',
        body: includeText ? '\n\n> Visible' : '',inReplyTo: '<parent@example.test>',
        references: '<root@example.test> <parent@example.test>' });
      expect(counts()).toEqual({ drafts: 0,receipts: 0 });
      const [one,two] = await Promise.all([save(),save()]);
      expect(one).toEqual(two);
      expect(await lookupCreate(command)).toEqual(one);
      expect(saved()).toMatchObject({ to_json: JSON.stringify([addr('reply@example.test','Reply')]),cc_json: '[]',
        bcc_json: '[]',reply_to_json: '[]',message_id: null,subject: 'Re: In',body: draft.body,
        in_reply_to: draft.inReplyTo,references: draft.references,attachment_revision: 0 });
      expect(database.query('SELECT * FROM email_messages').get()).toEqual(before);
      expect(database.query('SELECT count(*) n FROM workspace_email_states').get()).toEqual({ n: 0 });
      expect(database.query('SELECT count(*) n FROM workspace_attachments').get()).toEqual({ n: 0 });
      expect(database.query("SELECT count(*) n FROM workspace_messages WHERE folder='sent'").get()).toEqual({ n: 1 });
      expect(counts()).toEqual({ drafts: 1,receipts: 1 });
      await expect(save({ mode: 'replyAll' })).rejects.toMatchObject({ status: 409 });
      await expect(save({ includeText: !includeText })).rejects.toMatchObject({ status: 409 });
      database.exec('DELETE FROM email_messages');
      expect(await lookupCreate(command)).toEqual(one);
    }
    const noReplyTo = await reviewed(inbound,'reply',false,async ({ database }) => {
      await replaceReplySource(database,['From: External <From@EXAMPLE.test>']);
    });
    expect(noReplyTo.draft.to).toEqual([addr('from@example.test','External')]);
    const quotedName = await reviewed(inbound,'reply',false,async ({ database }) => {
      await replaceReplySource(database,['From: "Family, First" <FROM@example.test>']);
    });
    expect(quotedName.draft.to).toEqual([addr('from@example.test','Family, First')]);
  });

  test('single Reply availability and preview both reject malformed, ambiguous, missing or mismatched authority without fallback', async () => {
    const from = { name: 'from',value:'from@example.test' };
    const r = (value: unknown) => ({ name: 'reply-to',value });
    const cases: Array<[unknown,string]> = [
      [[], '[]'],
      [[r('reply@example.test')],JSON.stringify([addr('reply@example.test')])],
      [[from,from], '[]'], [[{ ...from,value:'other@example.test' }], '[]'],
      [[from,r('')], '[]'], [[from,r('bad')], '[]'],
      [[from,r('reply@example.test')], '[]'],
      [[from], JSON.stringify([addr('reply@example.test')])],
      [[from,r('reply@example.test'),r('reply@example.test')],JSON.stringify([addr('reply@example.test')])],
      [[from,r('reply@example.test,second@example.test')],JSON.stringify([addr('reply@example.test'),addr('second@example.test')])],
      [[from,r('reply@example.test,')],JSON.stringify([addr('reply@example.test')])],
      [[from,r('Fake"Name <reply@example.test>')],JSON.stringify([addr('reply@example.test')])],
      [[from,r('reply@example.test')],JSON.stringify([addr('other@example.test')])],
      [[from,r('reply@example.test')],'[broken'],
      [[from,r(['reply@example.test'])],JSON.stringify([addr('reply@example.test')])]
    ];
    for (const email of ['ADA@example.test','team+tag@EXAMPLE.test','old+tag@example.test','owner+tag@example.test']) {
      cases.push([[from,r(email)],JSON.stringify([addr(email)])]);
    }
    for (const [headers,reply] of cases) {
      const state = await creation();
      state.database.query('UPDATE email_messages SET headers_json=?,reply_to_json=?').run(JSON.stringify(headers),reply);
      const { revision } = await state.select(inbound);
      const input = { ownerUserId: a.userId,target: inbound,revision };
      await expect(replyAvailability(state.env,a,bytes(input))).rejects.toMatchObject({ status: 409 });
      await expect(state.preview(inbound,'reply',revision)).rejects.toMatchObject({ status: 409 });
      expect(state.counts()).toEqual({ drafts: 0,receipts: 0 });
    }
    const state = await creation();
    state.database.exec("UPDATE mail_domains SET unknown_recipient_policy='collect',catch_all_target='this_worker'");
    const { revision } = await state.select(inbound);
    await expect(state.preview(inbound,'reply',revision)).rejects.toMatchObject({ status: 409 });
  });

  test('single Reply requires a current unarchived typed Inbox source and complete thread before all phases', async () => {
    for (const change of [
      "INSERT INTO workspace_email_states(user_id,email_message_id,archived_at) VALUES('user-1','same','now')",
      'UPDATE email_messages SET "references"=\'invalid <ok@example.test>\'',
      "UPDATE email_messages SET message_id=NULL",
      "UPDATE email_messages SET in_reply_to='<a@example.test> b@example.test'"
    ]) {
      const state = await creation();
      state.database.exec(change);
      const { revision } = await state.select(inbound);
      const base = { ownerUserId: a.userId,target: inbound,revision };
      await expect(replyAvailability(state.env,a,bytes(base))).rejects.toMatchObject({ status: 409 });
      await expect(state.preview(inbound,'reply',revision)).rejects.toMatchObject({ status: 409 });
      expect(state.counts()).toEqual({ drafts: 0,receipts: 0 });
    }
    const state = await creation();
    const { revision } = await state.select(inbound);
    for (const [source,files] of [[sent,[]],[target,[]],[inbound,[{ id:'x' }]]] as const) {
      await expect(state.preview(source,'reply',revision,[...files])).rejects.toMatchObject({ status: 400 });
    }
    state.database.exec('UPDATE workspace_schema_metadata SET schema_version=48');
    await expect(state.preview(inbound,'reply',revision)).rejects.toMatchObject({ status: 503 });
    expect(state.counts()).toEqual({ drafts: 0,receipts: 0 });
  });

  test('single Reply rechecks the observed source and schema, and keeps an unknown create outcome recoverable by the original receipt only', async () => {
    for (const change of ["UPDATE email_messages SET headers_json='[]'","UPDATE workspace_schema_metadata SET schema_version=48"]) {
      const state = await creation();
      const { revision } = await state.select(inbound);
      const prepare = state.DB.prepare.bind(state.DB);
      let projections = 0;
      state.DB.prepare = sql => {
        if (sql.includes('AS evidence') && ++projections===2) state.database.exec(change);
        return prepare(sql);
      };
      await expect(replyAvailability(state.env,a,bytes({ ownerUserId:a.userId,target:inbound,revision })))
        .rejects.toMatchObject({ status:change.includes('schema_version') ? 503 : 409 });
      expect(state.counts()).toEqual({ drafts:0,receipts:0 });
    }
    const state = await reviewed(inbound,'reply',true);
    const { DB,database,save,command,lookupCreate,counts } = state;
    const prepare = DB.prepare.bind(DB);
    DB.afterCommit = () => {
      DB.prepare = () => { throw new Error('lost acknowledgement'); };
      throw new Error('lost response');
    };
    await expect(save()).rejects.toMatchObject({ status:503 });
    DB.prepare = prepare;
    database.exec('DELETE FROM email_messages');
    expect(await lookupCreate(command)).toMatchObject({ action:'create',outcome:'committed' });
    expect(counts()).toEqual({ drafts:1,receipts:1 });
    const other = await creation();
    const { revision } = await other.select(inbound);
    await expect(replyAvailability(other.env,{ ...a,userId:'other' },bytes({
      ownerUserId:'other',target:inbound,revision }))).rejects.toMatchObject({ status:409 });
    await expect(replyAvailability(other.env,a,bytes('\uFEFF'+JSON.stringify({ ownerUserId:a.userId,target:inbound,revision }))))
      .rejects.toMatchObject({ status:400 });
    await expect(previewComposition(other.env,a,bytes('\uFEFF'+JSON.stringify({ ownerUserId:a.userId,target:inbound,revision,
      mode:'reply',includeText:false,attachments:[] })))).rejects.toMatchObject({ status:400 });
  });

  test('legacy or structurally inconsistent stored Reply proof fails closed without changing Reply All, and CAS binds proof', async () => {
    const state=await creation();
    const original=state.database.query('SELECT headers_json FROM email_messages').get() as {headers_json:string};
    const all=JSON.parse(original.headers_json) as Array<Record<string,unknown>>;
    const marker=all.find(h=>h.kind==='flaremail-reply-authority-v1')!;
    const technical=all.filter(h=>h.kind!=='flaremail-reply-authority-v1');
    const mutations:unknown[]=[
      technical, [...technical,marker,marker],
      [...technical,{...marker,sender:{ name:'Fake',address:'other@example.test' }}],
      [...technical,{...marker,replyTo:{ name:'Reply',email:'other@example.test' }}],
      [...technical,{...marker,thread:{ parent:'<other@example.test>',inReplyTo:null,references:null }}],
      [...technical,{...marker,extra:true}],
      [...technical,{...marker,kind:'unknown'}],
      [...technical,{...marker,sender:{name:'x'.repeat(5000),address:'from@example.test'}}],
      { proof:marker }
    ];
    for (const content of mutations) {
      state.database.query('UPDATE email_messages SET headers_json=?').run(JSON.stringify(content));
      const {revision}=await state.select(inbound);
      await expect(replyAvailability(state.env,a,bytes({ownerUserId:a.userId,target:inbound,revision}))).rejects.toMatchObject({status:409});
      await expect(state.preview(inbound,'reply',revision)).rejects.toMatchObject({status:409});
    }
    state.database.query('UPDATE email_messages SET headers_json=?').run(JSON.stringify(technical));
    const legacy=await loadComposition(state.env,a,inbound);
    const originalRevision=createHash('sha256').update(JSON.stringify([
      (Object.keys(legacy.row) as Array<keyof typeof legacy.row>).filter(k=>k!=='replyAuthority').sort().map(k=>legacy.row[k]),
      legacy.observed
    ])).digest('hex');
    expect(legacy.revision).toBe(originalRevision);
    expect((await state.preview(inbound,'replyAll',legacy.revision)).draft.cc).toHaveLength(2);
    state.database.query('UPDATE email_messages SET headers_json=?').run(original.headers_json);
    const restored=await state.select(inbound);
    expect(restored.revision).not.toBe(legacy.revision);
    await expect(replyAvailability(state.env,a,bytes({ownerUserId:a.userId,target:inbound,revision:legacy.revision})))
      .rejects.toMatchObject({status:409});
    expect(await replyAvailability(state.env,a,bytes({ownerUserId:a.userId,target:inbound,revision:restored.revision})))
      .toMatchObject({available:true});
    const race=await reviewed(inbound,'reply',false);
    race.DB.beforeBatch=()=>race.database.query('UPDATE email_messages SET headers_json=?').run(JSON.stringify(technical));
    await expect(race.save()).rejects.toMatchObject({status:409});
    expect(race.counts()).toEqual({drafts:0,receipts:0});
  });

  test('single Reply cannot be forged with legacy mode, copied recipients, stale source or same-time insert race', async () => {
    const state = await reviewed(inbound,'reply',false);
    const { save,counts,command,database } = state;
    for (const change of [{ target:sent },{ attachments:[{ id:'x' }] },{ cc:[addr('copy@example.test')] },
      { to:[addr('wrong@example.test')] },{ bcc:[addr('hidden@example.test')] }]) {
      await expect(save(change)).rejects.toMatchObject({ status:400 });
    }
    await expect(save({ mode:'replyAll' })).rejects.toMatchObject({ status:409 });
    await expect(save({ candidateDigest: 'f'.repeat(64) })).rejects.toMatchObject({ status:409 });
    await expect(save({ ownerUserId:'other' })).rejects.toMatchObject({ status:400 });
    expect(counts()).toEqual({ drafts:0,receipts:0 });
    database.exec("UPDATE email_messages SET subject='Changed'");
    await expect(save()).rejects.toMatchObject({ status:409 });
    expect(counts()).toEqual({ drafts:0,receipts:0 });
    for (const sql of [
      "UPDATE email_messages SET headers_json='[]'",
      "UPDATE mail_addresses SET email='reply@example.test',local_part='reply' WHERE id='old'",
      "UPDATE workspace_sessions SET revoked_at='now'",
      "INSERT INTO workspace_email_states(user_id,email_message_id,archived_at) VALUES('user-1','same','now')"
    ]) {
      const race = await reviewed(inbound,'reply',true);
      race.DB.beforeBatch = () => race.database.exec(sql);
      await expect(race.save()).rejects.toMatchObject({ status:409 });
      expect(race.counts()).toEqual({ drafts:0,receipts:0 });
    }
    expect(command.mode).toBe('reply');
  });

  test('commits only a confirmed reply once, preserving participants and thread but no envelope or Bcc', async () => {
    const { save,saved,lookupCreate,command,create,database,counts } = await reviewed();
    const original = () => database.query('SELECT * FROM email_messages').get();
    const before = original();
    const [one,two] = await Promise.all([save(),save()]);
    expect(one).toEqual(two);
    expect(one).toEqual(await lookupCreate(command));
    expect(counts()).toEqual({ drafts: 1,receipts: 1 });
    expect(saved()).toMatchObject({ subject: 'Re: In',body: '\n\n> Visible',sender_address_id: 'ada',from_email: 'ada@example.test',
      to_json: JSON.stringify([addr('reply@example.test','Reply')]),bcc_json: '[]',message_id: null,
      cc_json: JSON.stringify([addr('to@example.test','To'),addr('copy@example.test')]),reply_to_json: '[]',
      in_reply_to: '<parent@example.test>',references: '<root@example.test> <parent@example.test>',
      thread_key: '<root@example.test> <parent@example.test>',idempotency_key: 'flaremail:draft:'+one.id });
    expect(original()).toEqual(before);
    expect(database.query('SELECT count(*) n FROM workspace_email_states').get()).toEqual({ n: 0 });
    expect(JSON.stringify(one)).not.toMatch(/example|Visible|parent|candidateDigest|snapshot|email:same/u);
    await expect(create()).rejects.toMatchObject({ status: 409 });
    await expect(save({ includeText: false })).rejects.toMatchObject({ status: 409 });
    database.exec('DELETE FROM email_messages');
    expect(await save()).toEqual(one);
    expect(await lookupCreate(command)).toEqual(one);
  });

  test('forwards only confirmed text with no recipients, thread or files, and supports unquoted Sent replies', async () => {
    const forward = await reviewed(inbound,'forward');
    await forward.save();
    expect(forward.saved()).toMatchObject({ subject: 'Fwd: In',body: forward.draft.body,to_email: '',to_json: '[]',
      cc: '',cc_json: '[]',bcc_json: '[]',in_reply_to: null,references: null,thread_key: null,attachment_revision: 0 });
    expect(forward.database.query('SELECT count(*) n FROM workspace_attachments').get()).toEqual({ n: 0 });
    const reply = await reviewed(sent,'replyAll',false);
    await reply.save();
    expect(reply.saved()).toMatchObject({ body: '',to_email: 'reader@example.test',bcc_json: '[]' });
    expect(JSON.stringify(reply.saved())).not.toContain('hidden@example');
  });

  test('requires the exact approved source, mode, identity and zero selected attachments', async () => {
    const { save,counts,command,env,create } = await reviewed(inbound,'forward');
    for (const invalid of [{ includeText: false },{ attachments: undefined },{ attachments: [{ id: 'selected' }] },
      { subject: 'edited' },{ bcc: [] },{ to: [] },{ html: '' },{ send: true },{ ownerUserId: 'foreign' },
      { target },{ candidateDigest: undefined },{ source: 'same' }]) {
      await expect(save(invalid)).rejects.toMatchObject({ status: 400 });
    }
    for (const changed of [{ target: sent },{ target: { ...inbound,addressId: 'team' } },{ mode: 'replyAll' },
      { revision: 'a'.repeat(64) },{ candidateDigest: '0'.repeat(64) }]) {
      await expect(save(changed)).rejects.toMatchObject({ status: 409 });
    }
    await expect(createFromSource(env,{ ...a,tokenHash: 'other' },bytes(command))).rejects.toMatchObject({ status: 409 });
    await expect(save({ operationId: op(-86401) })).rejects.toMatchObject({ status: 410 });
    expect(counts()).toEqual({ drafts: 0,receipts: 0 });
    await create();
    await expect(save()).rejects.toMatchObject({ status: 409 });
  });

  test('guards same-time candidate dependencies inside the insert, independent of selection clocks', async () => {
    for (const sql of [
      "UPDATE email_messages SET text_body='replaced'","UPDATE email_messages SET subject='new'",
      "UPDATE email_messages SET headers_json='[]'","UPDATE email_messages SET reply_to_json='[]'",
      "UPDATE email_messages SET to_json='[]'","UPDATE email_messages SET cc_json='[]'",
      "UPDATE email_messages SET message_id='<other@example.test>'","UPDATE email_messages SET in_reply_to='other@example.test'",
      'UPDATE email_messages SET "references"=NULL',"UPDATE email_messages SET owner_user_id='other'",
      "UPDATE mail_domains SET unknown_recipient_policy='collect',catch_all_target='this_worker'",
      "UPDATE mail_addresses SET email='to@example.test',local_part='to' WHERE id='old'",
      "UPDATE mail_addresses SET display_name='Other' WHERE id='ada'","UPDATE mail_domains SET enabled=0",
      "UPDATE workspace_users SET login_email='to@example.test'","UPDATE workspace_sessions SET revoked_at='now'",
      ...['archived_at','deleted_at','quarantined_at'].map(k =>
        "INSERT INTO workspace_email_states(user_id,email_message_id,"+k+") VALUES('user-1','same','now')")
    ]) {
      const { DB,database,save,counts } = await reviewed();
      DB.beforeBatch = () => database.exec(sql);
      await expect(save()).rejects.toMatchObject({ status: 409 });
      expect(counts()).toEqual({ drafts: 0,receipts: 0 });
    }
  });

  test('rejects already archived sources, partial thread chains and quotes over the stored body limit', async () => {
    for (const sql of [
      "INSERT INTO workspace_email_states(user_id,email_message_id,archived_at) VALUES('user-1','same','now')",
      'UPDATE email_messages SET "references"=\'invalid <ok@example.test>\'',
      'UPDATE email_messages SET message_id=NULL'
    ]) {
      const { save } = await reviewed(inbound,'replyAll',true,async ({ database }) => { database.exec(sql); });
      await expect(save()).rejects.toMatchObject({ status: 409 });
    }
    const { save } = await reviewed(sent,'forward',true,async ({ database }) => {
      database.query('UPDATE workspace_messages SET body=?').run('s'.repeat(1024*1024));
    });
    await expect(save()).rejects.toMatchObject({ status: 409 });
  });

  test('rejects mixed or non-ASCII reply chains before staging even when preview normalizes them', async () => {
    const bare = 'B@example.test', bracketed = '<a@example.test>';
    for (const field of ['"references"','in_reply_to','message_id']) {
      const chains = ['<K@example.test>'];
      if (field!=='message_id') chains.unshift(bracketed+' '+bare,bare+' '+bracketed);
      for (const value of chains) {
        const { save,database,counts,bucket,draft } = await reviewed(inbound,'replyAll',true,async state => {
          state.database.query('UPDATE email_messages SET '+field+'=?,text_body=?').run(value,'\n'.repeat(100000));
        });
        expect(draft.body.length).toBeGreaterThan(256*1024);
        if (value.includes(bare)) expect(draft.references).not.toContain('b@example.test');
        await expect(save()).rejects.toMatchObject({ status: 409 });
        expect(counts()).toEqual({ drafts: 0,receipts: 0 });
        expect(database.query('SELECT count(*) n FROM mail_body_objects').get()).toEqual({ n: 0 });
        expect(bucket.objects.size).toBe(0);
      }
    }
  });

  test('retains ordered canonical IDs for all-bare and all-bracketed reply chains', async () => {
    for (const brackets of [false,true]) {
      const chain = (...names: string[]) => names.map(name => brackets ? '<'+name+'@example.test>' : name+'@example.test').join(' ');
      const { save,saved,draft } = await reviewed(inbound,'replyAll',true,async state => {
        state.database.query('UPDATE email_messages SET "references"=?,in_reply_to=?,message_id=?')
          .run(chain('A','b','a'),chain('B','C'),chain('Parent'));
      });
      const references = '<a@example.test> <b@example.test> <c@example.test> <parent@example.test>';
      expect(draft.references).toBe(references);
      await save();
      expect(saved()).toMatchObject({ references,thread_key: references,in_reply_to: '<parent@example.test>' });
    }
  });

  async function storedCandidate() {
    const object = await prepareBodyObject('email_message','same',large,'');
    if (!object) throw new Error('expected split body');
    const state = await reviewed(inbound,'forward',true,async ({ database,bucket }) => {
      await bucket.put(object.key,object.bytes);
      database.query(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,
        sha256,text_bytes,created_at,updated_at) VALUES(?,'user-1','email_message','same',?,?,?,?,'now','now')`)
        .run(object.id,object.key,object.sizeBytes,object.sha256,object.textBytes);
      database.query("UPDATE email_messages SET body_object_id=? WHERE id='same'").run(object.id);
    });
    return { ...state,object };
  }

  test('checks source canonical bytes and version through staging and rolls back late source changes', async () => {
    for (const step of ['read','rotation','pointer','sender','receipt']) {
      const { object,bucket,database,DB,save,counts } = await storedCandidate();
      if (step==='read') bucket.values.set(object.key,new Uint8Array(object.sizeBytes));
      if (step==='rotation') {
        const head = bucket.head.bind(bucket);
        bucket.head = async key => {
          const info = await head(key);
          return key===object.key && bucket.values.size>1 && info ? { ...info,version: 'rotated' } : info;
        };
      }
      if (step==='pointer') DB.beforeBatch = () => database.exec("UPDATE email_messages SET body_object_id=NULL");
      if (step==='sender') DB.beforeBatch = () => database.exec("UPDATE mail_addresses SET send_enabled=0");
      if (step==='receipt') database.exec(`CREATE TRIGGER fail_candidate BEFORE INSERT ON workspace_draft_create_operations
        BEGIN SELECT RAISE(ABORT,'synthetic'); END`);
      await expect(save()).rejects.toThrow();
      expect(counts()).toEqual({ drafts: 0,receipts: 0 });
      expect(database.query("SELECT state FROM mail_body_objects WHERE entity_type='draft'").all())
        .toEqual(step==='read' ? [] : [{ state: 'delete_pending' }]);
    }
  });

  test('reconciles a lost candidate response by lookup only after source removal and verifies stored body', async () => {
    const { DB,database,command,lookupCreate,save,select,draft,counts } = await storedCandidate();
    const prepare = DB.prepare.bind(DB);
    DB.afterCommit = () => {
      DB.prepare = () => { throw new Error('no confirmation'); };
      throw new Error('lost');
    };
    await expect(save()).rejects.toMatchObject({ status: 503 });
    DB.prepare = prepare;
    database.exec('DELETE FROM email_messages');
    const receipt = await lookupCreate(command);
    expect(receipt.bodyRevision).toBeTruthy();
    expect(await select({ ...target,id: receipt.id })).toMatchObject({ body: draft.body,hasBcc: false });
    expect(counts()).toEqual({ drafts: 1,receipts: 1 });
  });

  const binary = new Uint8Array([0,255,3,128]);
  const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const addFile = (data = binary) => ({ action: 'add',filename: '测试🙂.bin',contentType: 'application/octet-stream',
    size: data.length,sha256: hash(data) });
  function frame(input: unknown,data: Uint8Array = binary) {
    const meta = bytes(input);
    const value = new Uint8Array(4+meta.length+data.length);
    new DataView(value.buffer).setUint32(0,meta.length);
    value.set(meta,4);
    value.set(data,4+meta.length);
    return value;
  }
  function fileSetup(draftTarget:CollectionTarget=target) {
    const state = setup(draftTarget);
    const { database,DB,bucket,env,editor } = state;
    database.exec('UPDATE workspace_schema_metadata SET schema_version=50');
    const faults = { stage: '',puts: 0,gets: 0,deletes: 0 };
    const metadata = new Map<string,R2PutOptions>();
    function object(key: string) {
      const data = bucket.values.get(key)!;
      const options = metadata.get(key)!;
      return { key,size: data.length,version: key,checksums: { sha256: Buffer.from(hash(data),'hex') },
        customMetadata: options.customMetadata,httpMetadata: options.httpMetadata };
    }
    Object.assign(bucket,{
      async put(key: string,value: Uint8Array,options: R2PutOptions) {
        faults.puts++;
        expect(options.onlyIf).toEqual({ etagDoesNotMatch: '*' });
        expect(options.sha256).toBe(hash(value));
        expect(bucket.values.has(key)).toBe(false);
        if (faults.stage==='put') throw new Error('unavailable');
        bucket.values.set(key,value.slice());
        metadata.set(key,options);
        return object(key);
      },
      async head(key: string) {
        if (!bucket.values.has(key)) return null;
        if (faults.stage==='metadata') return { ...object(key),customMetadata: { lifecycle: 'sent' } };
        return { ...object(key),version: faults.stage==='version' ? 'swapped' : key };
      },
      async get(key: string) {
        faults.gets++;
        if (faults.stage==='read') return null;
        let value = bucket.values.get(key)!.slice();
        if (faults.stage==='digest') value[0]^=1;
        if (faults.stage==='short') value=value.slice(1);
        if (faults.stage==='long') value=new Uint8Array(value.length+1);
        return { ...object(key),body: new Response(value).body,arrayBuffer: async () => value.buffer };
      },
      async delete() { faults.deletes++; }
    });
    const command = async (change: object = addFile()) => {
      const { revision,updatedAt,bodyRevision,attachmentRevision,attachments } = await editor();
      return { ownerUserId: a.userId,target:draftTarget,revision,operationId: op(),expectedUpdatedAt: updatedAt,bodyRevision,
        attachmentRevision,attachments,change };
    };
    const submit = (input: object,data: Uint8Array = binary) => changeFile(env,a,frame(input,data));
    const lookup = (input: Awaited<ReturnType<typeof command>>,data: Uint8Array = binary,id = draftTarget.id) =>
      lookupFile(DB as unknown as D1Database,a,new URLSearchParams({ id,entityKind: 'draft',folder: 'drafts' }),
        new Headers({ 'x-composition-operation-id': input.operationId,'x-composition-request-sha256': hash(frame(input,data)) }));
    const counts = () => database.query(`SELECT
      (SELECT count(*) FROM workspace_attachments WHERE state='ready') AS ready,
      (SELECT count(*) FROM workspace_attachments WHERE state='delete_pending' AND delete_after IS NOT NULL) AS pending,
      (SELECT count(*) FROM workspace_draft_file_operations WHERE updated_at IS NOT NULL) AS committed`).get();
    return { ...state,faults,command,submit,lookup,counts };
  }

  async function failedRecoverySetup(schema:53|54|55|56=56,withReady=true){
    const draftTarget=target,f=fileSetup(draftTarget),{database,DB,bucket,env}=f;
    const ready=withReady?await f.submit(await f.command()):null;
    database.exec('UPDATE workspace_schema_metadata SET schema_version=52');database.exec(realMigration);
    if(schema>=54)database.exec(deliveryMigration);if(schema>=55)database.exec(depthMigration);if(schema>=56)database.exec(lineageMigration);
    DB.enforceD1Bindings=true;
    const seed=(name='failed.txt',state='failed',attachmentId=crypto.randomUUID(),key=attachmentKey(attachmentId),user=a.userId)=>{
      const now=new Date().toISOString(),retiring=new Date(Date.now()+3600000).toISOString(),payload=bytes('Synthetic historical failed bytes');
      database.query(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,
        inline,content_id,disposition,created_at,updated_at,delete_after) VALUES(?,?,? ,?,'text/plain',?,?,'draft',?,NULL,0,NULL,'attachment',?,?,?)`)
        .run(attachmentId,user,draftTarget.id,name,payload.length,key,state,now,now,retiring);
      bucket.values.set(key,payload);return {id:attachmentId,key,payload};
    };
    const select=(actor=a,t:CollectionTarget=draftTarget)=>selectFailedFileRecovery(env,actor,bytes({ownerUserId:actor.userId,target:t}));
    const command=async(id:string)=>{
      const s=await select();
      return {ownerUserId:a.userId,target:draftTarget,schemaVersion:s.schemaVersion,revision:s.revision,expectedUpdatedAt:s.updatedAt,
        bodyRevision:s.bodyRevision,attachmentRevision:s.attachmentRevision,attachmentId:id,operationId:op(),confirm:true};
    };
    const abandon=(c:object,actor=a)=>abandonFailedFile(env,actor,bytes(c));
    const receipt=(c:Awaited<ReturnType<typeof command>>,actor=a)=>lookupFile(DB as unknown as D1Database,actor,new URLSearchParams({id:draftTarget.id,entityKind:'draft',folder:'drafts'}),
      new Headers({'x-composition-operation-id':c.operationId,'x-composition-request-sha256':hash(bytes(c))}));
    return {...f,a,draftTarget,ready,seed,recoverySelect:select,recoveryCommand:command,abandon,receipt};
  }
  describe('definitely failed attachment recovery metadata only',()=>{
    test('one at a time, exact historical receipt even while another failed row remains; ready files/body preserved across schemas53–56',async()=>{
      for(const schema of [53,54,55,56] as const){
        const f=await failedRecoverySetup(schema),{database,DB,bucket,ready,seed,recoverySelect:select,recoveryCommand:command,abandon,receipt}=f;
        const a=seed('first.txt'),b=seed('second.txt'),before=f.row(),faults={...f.faults};
        const readyRow=database.query('SELECT * FROM workspace_attachments WHERE id=?').get(ready!.attachmentId);
        await expect(f.editor()).rejects.toMatchObject({status:409});
        const bucketBinding=(f.env as CloudflareEnv).BUCKET;
        // Recovery must work without invoking a bucket at all.
        delete (f.env as {BUCKET?:R2Bucket}).BUCKET;
        const s=await select();expect(s).toMatchObject({version:1,schemaVersion:schema,status:'failed',readyCount:1,attachmentRevision:1});
        expect(s.failed.map(v=>v.id).sort()).toEqual([a.id,b.id].sort());expect(s.revision).toMatch(/^fr1\.[a-f0-9]{64}$/);
        expect(JSON.stringify(s)).not.toMatch(/outbound\/v1|Synthetic historical failed bytes|Original|hidden@example|token_hash|sha256/);
        const c=await command(a.id),r=await abandon(c);
        expect(r).toMatchObject({action:'remove',attachmentId:a.id,attachmentRevision:2,requestSha256:hash(bytes(c))});
        expect(await receipt(c)).toEqual(r);expect(await abandon(c)).toEqual(r);
        expect((await select()).failed.map(v=>v.id)).toEqual([b.id]);await expect(f.editor()).rejects.toMatchObject({status:409});
        await expect(abandon({...c,operationId:op()})).rejects.toMatchObject({status:409});
        const d=await command(b.id),second=await abandon(d);expect(second.attachmentRevision).toBe(3);expect(await receipt(d)).toEqual(second);
        expect(await select()).toMatchObject({status:'clear',failed:[],readyCount:1});
        expect(database.query('SELECT * FROM workspace_attachments WHERE id=?').get(ready!.attachmentId)).toEqual(readyRow);
        expect(f.row()).toEqual({...before,attachment_revision:3,updated_at:second.updatedAt});
        for(const x of [a,b]){
          expect(database.query('SELECT state,delete_after FROM workspace_attachments WHERE id=?').get(x.id)).toMatchObject({state:'delete_pending',delete_after:expect.any(String)});
          expect(bucket.values.get(x.key)).toEqual(x.payload);
        }
        expect(f.faults).toEqual(faults); // No bucket read, copy, or cleanup.
        (f.env as CloudflareEnv).BUCKET=bucketBinding;
        expect((await f.editor()).attachments.map(v=>v.id)).toEqual([ready!.attachmentId]);
        expect(database.query("SELECT count(*) AS n FROM workspace_draft_file_operations WHERE action='remove'").get()).toEqual({n:2});
        expect(Math.max(...DB.bindings.map(v=>v.count))).toBeLessThanOrEqual(95);
      }
    });
    test('uploading siblings, unsafe shared key, foreign owner or managed scope, expired/unreserved gates deny without writes',async()=>{
      const f=await failedRecoverySetup(),{database,a,draftTarget,seed,recoverySelect:select,recoveryCommand:command,abandon}=f;
      const failed=seed(),planned=await command(failed.id),uploading=seed('active.txt','uploading');
      expect(await select()).toMatchObject({status:'uploading',failed:[]});
      await expect(abandon(planned)).rejects.toMatchObject({status:409});
      expect(database.query('SELECT state FROM workspace_attachments WHERE id=?').get(uploading.id)).toEqual({state:'uploading'});
      database.query('DELETE FROM workspace_attachments WHERE id=?').run(uploading.id);
      const valid=await command(failed.id);
      await expect(abandon({...valid,attachmentId:f.ready!.attachmentId})).rejects.toMatchObject({status:409});
      await expect(abandon({...valid,confirm:false})).rejects.toMatchObject({status:400});
      await expect(abandon({...valid,schemaVersion:55})).rejects.toMatchObject({status:400});
      await expect(abandon({...valid,operationId:op(-86401)})).rejects.toMatchObject({status:410});
      await expect(select(a,{...draftTarget,addressId:'team'})).rejects.toMatchObject({status:409});
      await expect(select({...a,tokenHash:'not-authorized'})).rejects.toMatchObject({status:409});
      const sharedId=crypto.randomUUID();
      database.query("INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state) VALUES(?,?,'other-entity','shared.txt','text/plain',1,?,'draft','failed')").run(sharedId,a.userId,failed.key);
      await expect(select()).rejects.toMatchObject({status:409});await expect(abandon(valid)).rejects.toMatchObject({status:409});
      database.query('DELETE FROM workspace_attachments WHERE id=?').run(sharedId);
      database.query('UPDATE workspace_attachments SET r2_key=? WHERE id=?').run('outbound/v1/unsafe',failed.id);
      await expect(select()).rejects.toMatchObject({status:409});
      expect(database.query("SELECT count(*) AS n FROM workspace_draft_file_operations WHERE action='remove'").get()).toEqual({n:0});
      expect(database.query('SELECT state FROM workspace_attachments WHERE id=?').get(failed.id)).toEqual({state:'failed'});
    });
    test('atomic stale row, ABA draft or sender, foreign hidden attachment and schema rollback fail closed',async()=>{
      for(const mutate of [
        (f:Awaited<ReturnType<typeof failedRecoverySetup>>,id:string)=>f.database.query("UPDATE workspace_attachments SET state='uploading' WHERE id=?").run(id),
        (f:Awaited<ReturnType<typeof failedRecoverySetup>>)=>f.database.exec("UPDATE workspace_drafts SET body='Other'; UPDATE workspace_drafts SET body='Original'"),
        (f:Awaited<ReturnType<typeof failedRecoverySetup>>)=>f.database.exec("UPDATE mail_addresses SET send_enabled=0 WHERE id='ada'"),
        (f:Awaited<ReturnType<typeof failedRecoverySetup>>)=>f.database.exec("UPDATE workspace_schema_metadata SET schema_version=52"),
        (f:Awaited<ReturnType<typeof failedRecoverySetup>>,id:string)=>f.database.query("UPDATE workspace_attachments SET filename='changed.txt' WHERE id=?").run(id),
        (f:Awaited<ReturnType<typeof failedRecoverySetup>>)=>{
          const id=crypto.randomUUID();f.database.exec("INSERT INTO workspace_users(id,name,email,role,forwarding_enabled) VALUES('other-owner','Other','other@example.test','Owner',0)");
          f.database.query("INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state) VALUES(?,'other-owner','same','foreign.txt','text/plain',1,?,'draft','failed')").run(id,attachmentKey(id));
        }
      ]){
        const f=await failedRecoverySetup(),x=f.seed(),c=await f.recoveryCommand(x.id);
        f.DB.beforeBatch=()=>{f.DB.beforeBatch=undefined;mutate(f,x.id);};
        await expect(f.abandon(c)).rejects.toMatchObject({status:409});
        expect(f.database.query("SELECT count(*) AS n FROM workspace_draft_file_operations WHERE action='remove'").get()).toEqual({n:0});
        expect((f.database.query('SELECT state FROM workspace_attachments WHERE id=?').get(x.id) as {state:string}).state).not.toBe('delete_pending');
      }
    });
    test('lost D1 acknowledgment stays exact GET-only, no recancel or physical deletion; aged receipt unresolved',async()=>{
      const f=await failedRecoverySetup(),x=f.seed(),c=await f.recoveryCommand(x.id),prepare=f.DB.prepare.bind(f.DB),faults={...f.faults};
      f.DB.afterCommit=()=>{f.DB.prepare=()=>{throw Error('lost receipt');};throw Error('lost ACK');};
      await expect(f.abandon(c)).rejects.toMatchObject({status:503});
      f.DB.prepare=prepare;f.DB.afterCommit=undefined;
      const r=await f.receipt(c);expect(r).toMatchObject({action:'remove',attachmentId:x.id,attachmentRevision:2});
      expect(await f.abandon(c)).toEqual(r);expect(f.faults).toEqual(faults);expect(f.bucket.values.get(x.key)).toEqual(x.payload);
      f.database.query('UPDATE workspace_draft_file_operations SET expires_at=0 WHERE operation_id=?').run(c.operationId);
      await expect(f.receipt(c)).rejects.toMatchObject({status:404});
      expect(f.database.query('SELECT state FROM workspace_attachments WHERE id=?').get(x.id)).toEqual({state:'delete_pending'});
      expect(f.database.query("SELECT count(*) AS n FROM workspace_draft_file_operations WHERE action='remove'").get()).toEqual({n:1});
    });
  });

  test('file command preserves opaque fields, order and bytes with historical receipts', async () => {
    const { command,submit,editor,lookup,counts,row,database,faults } = fileSetup();
    const before = row();
    const request = await command();
    const first = await submit(request);
    expect(first).toMatchObject({ action: 'add',id: 'same',attachmentRevision: 1,requestSha256: hash(frame(request)) });
    expect(JSON.stringify(first)).not.toMatch(/hidden|outbound|测试|token_hash|filename/u);
    expect(await submit(request)).toEqual(first);
    const empty = new Uint8Array();
    const second = await submit(await command(addFile(empty)),empty);
    const rename = await command({ action: 'rename',attachmentId: first.attachmentId,filename: 'new.bin' });
    await expect(submit({ ...rename,attachments: [...rename.attachments].reverse() },empty)).rejects.toMatchObject({ status: 409 });
    const changed = await submit(rename,empty);
    expect(await submit(rename,empty)).toEqual(changed);
    expect((await editor()).attachments).toMatchObject([{ id: first.attachmentId,filename: 'new.bin',sha256: hash(binary) },
      { id: second.attachmentId,size: 0 }]);
    const remove = await command({ action: 'remove',attachmentId: first.attachmentId });
    const removed = await submit(remove,empty);
    expect(await lookup(remove,empty)).toEqual(removed);
    expect((await editor()).attachments.map(f => f.id)).toEqual([second.attachmentId]);
    expect(counts()).toEqual({ ready: 1,pending: 1,committed: 4 });
    expect(faults).toMatchObject({ puts: 2,gets: 2,deletes: 0 });
    expect(row()).toEqual({ ...before,updated_at: removed.updatedAt,attachment_revision: 4 });
    database.exec('DELETE FROM workspace_drafts');
    expect(await lookup(request)).toEqual(first);
    await expect(lookup(request,binary,'wrong')).rejects.toMatchObject({ status: 404 });
    await expect(lookup({ ...request,revision: '0'.repeat(64) })).rejects.toMatchObject({ status: 409 });
  });

  test('file commands reject malformed frames, header lies, names, digest, size, keys and stale scope', async () => {
    const { command,submit,env,counts,faults } = fileSetup();
    const request = await command();
    for (const filename of ['','../x','a\\b','new\n.txt','a\u202eb','e\u0301','中'.repeat(86),'\ud800']) {
      await expect(submit({ ...request,change: { ...addFile(),filename } })).rejects.toMatchObject({ status: 400 });
    }
    for (const change of [{ contentType: 'a/x;evil' },{ contentType: 'A/B' },{ contentType: 'a/'+ 'b'.repeat(126) },
      { size: 3 },{ size: 5 },{ sha256: '0'.repeat(64) },{ action: 'copy' },{ inline: true }]) {
      await expect(submit({ ...request,change: { ...addFile(),...change } })).rejects.toMatchObject({ status: 400 });
    }
    for (const item of [{ ownerUserId: 'wrong' },{ send: true },{ target: sent },{ target: inbound }]) {
      await expect(submit({ ...request,...item })).rejects.toMatchObject({ status: 400 });
    }
    for (const item of [{ target: { ...target,addressId: 'team' } },{ target: { ...target,id: 'other' } },
      { attachmentRevision: 1 },{ bodyRevision: 'stale' },{ expectedUpdatedAt: 'other' },{ revision: 'a'.repeat(64) }]) {
      await expect(submit({ ...request,...item })).rejects.toMatchObject({ status: 409 });
    }
    await expect(submit({ ...request,operationId: '1000000000.'+crypto.randomUUID() })).rejects.toMatchObject({ status: 410 });
    await expect(changeFile(env,a,frame('{"change":{},'+JSON.stringify(request).slice(1)))).rejects.toMatchObject({ status: 400 });
    await expect(changeFile(env,a,frame(' '.repeat(16385)))).rejects.toMatchObject({ status: 413 });
    const read = (length: string|null,body: Uint8Array = binary) => fileFrame(new Request('http://localhost',{
      method: 'POST',body: new Uint8Array(body),headers: { 'content-type': 'application/octet-stream',
        ...(length===null ? {} : { 'content-length': length }) } }));
    for (const length of ['3','5','x']) await expect(read(length)).rejects.toMatchObject({ status: 400 });
    await expect(read(null,new Uint8Array(8*1024*1024+16389))).rejects.toMatchObject({ status: 413 });
    expect(await read(null)).toEqual(binary);
    expect(faults.puts).toBe(0);
    expect(counts()).toEqual({ ready: 0,pending: 0,committed: 0 });
  });

  test('file commands serialize same operation and competing changes without a second upload', async () => {
    for (const same of [true,false]) {
      const { command,submit,lookup,counts,faults } = fileSetup();
      const request = await command();
      const other = same ? request : await command();
      const results = await Promise.allSettled([submit(request),submit(other)]);
      const receipt = await lookup(request);
      expect(results[0]).toEqual({ status: 'fulfilled',value: receipt });
      if (results[1].status==='fulfilled') expect(results[1].value).toEqual(receipt);
      else expect([409,503]).toContain(results[1].reason.status);
      const changed = new Uint8Array([7,5,3,1]);
      await expect(submit({ ...request,change: addFile(changed) },changed)).rejects.toMatchObject({ status: 409 });
      expect(faults.puts).toBe(1);
      expect(counts()).toEqual({ ready: 1,pending: 0,committed: 1 });
    }
  });

  test('file reservation and activation both require exact active session, owner, identity and generation', async () => {
    for (const phase of [1,2]) for (const sql of [
      "UPDATE workspace_sessions SET revoked_at='now'",
      "DELETE FROM workspace_owner",
      "UPDATE workspace_drafts SET deleted_at='now'",
      "UPDATE workspace_drafts SET subject='changed';UPDATE workspace_drafts SET subject='Draft'",
      "UPDATE workspace_drafts SET attachment_revision=5",
      "UPDATE mail_domains SET enabled=0",
      "UPDATE mail_addresses SET display_name='Different' WHERE id='ada'",
      "UPDATE mail_addresses SET send_enabled=0 WHERE id='ada'"
    ]) {
      const { database,DB,submit,command,counts,faults } = fileSetup();
      const input = await command();
      let step = 0;
      DB.beforeBatch = () => { if (++step===phase) database.exec(sql); };
      await expect(submit(input)).rejects.toMatchObject({ status: 409 });
      expect(counts()).toEqual({ ready: 0,pending: phase-1,committed: 0 });
      expect(faults).toMatchObject({ puts: phase-1,deletes: 0 });
    }
  });

  test('file readback and expiry faults leave only an inert cleanup target and no retry', async () => {
    for (const stage of ['put','read','short','long','digest','version','metadata','due','receipt']) {
      const { database,DB,submit,command,counts,faults,lookup,row } = fileSetup();
      const input = await command();
      faults.stage = stage;
      if (stage==='due') DB.afterCommit = () => database.exec("UPDATE workspace_attachments SET delete_after='2001-01-01'");
      if (stage==='receipt') database.exec(`CREATE TRIGGER abort_receipt BEFORE UPDATE ON workspace_draft_file_operations
        BEGIN SELECT RAISE(ABORT,'failure'); END`);
      await expect(submit(input)).rejects.toThrow();
      await expect(lookup(input)).rejects.toMatchObject({ status: 404 });
      await expect(submit(input)).rejects.toMatchObject({ status: 503,retryable: false });
      expect(faults).toMatchObject({ puts: 1,deletes: 0 });
      expect(counts()).toEqual({ ready: 0,pending: 1,committed: 0 });
      expect(row().attachment_revision).toBe(0);
    }
  });

  test('file ack loss resolves by read only, including loss of the first reconciliation', async () => {
    const { DB,command,submit,lookup,counts,faults } = fileSetup();
    const input = await command();
    const prepare = DB.prepare.bind(DB);
    let n=0;
    DB.afterCommit = () => {
      if (++n===2) {
        DB.prepare = sql => {
          const stmt = prepare(sql);
          stmt.first = async () => { throw new Error('read unavailable'); };
          return stmt;
        };
        throw new Error('lost');
      }
    };
    await expect(submit(input)).rejects.toMatchObject({ status: 503 });
    DB.prepare = prepare;
    expect(await lookup(input)).toMatchObject({ attachmentRevision: 1,operationId: input.operationId });
    expect(faults).toMatchObject({ puts: 1,deletes: 0 });
    expect(counts()).toEqual({ ready: 1,pending: 0,committed: 1 });
  });

  test('file limits include the exact 8 MiB, 12 MiB and ten boundaries', async () => {
    const { submit,command,counts,faults } = fileSetup();
    const add = async (size: number) => {
      const value = new Uint8Array(size);
      return submit(await command(addFile(value)),value);
    };
    const mib = 1024*1024;
    await expect(add(8*mib+1)).rejects.toMatchObject({ status: 413 });
    await add(8*mib);
    await add(4*mib);
    await expect(add(1)).rejects.toMatchObject({ status: 409 });
    for (let i=0;i<8;i++) await add(0);
    await expect(add(0)).rejects.toMatchObject({ status: 409 });
    expect(counts()).toEqual({ ready: 10,pending: 0,committed: 10 });
    expect(faults.puts).toBe(10);
  });

  test('file reservations cannot be restarted by legacy PUT and legacy edits fence stale typed commands', async () => {
    const { env,session,DB,database,faults,command,submit,editor,counts } = fileSetup();
    faults.stage = 'read';
    await expect(submit(await command())).rejects.toMatchObject({ status: 503 });
    const pending = database.query('SELECT id FROM workspace_attachments').get() as { id: string };
    expect((await draftAttachmentSnapshot(DB as unknown as D1Database,a.userId,'same')).attachments).toEqual([]);
    await expect(uploadDraftAttachment(env,session,{ ...addFile(),draftId: 'same',attachmentId: pending.id,
      attachmentRevision: 0,body: new Response(binary).body })).rejects.toMatchObject({ status: 409 });
    faults.stage = '';
    const { attachmentId } = await submit(await command());
    const remove = await command({ action: 'remove',attachmentId });
    await updateDraftAttachmentName(env,session,{ draftId: 'same',attachmentId,attachmentRevision: 1,filename: 'legacy.bin' });
    await expect(submit(remove,new Uint8Array())).rejects.toMatchObject({ status: 409 });
    expect((await editor()).attachments).toMatchObject([{ id: attachmentId,filename: 'legacy.bin' }]);
    expect(counts()).toEqual({ ready: 1,pending: 1,committed: 1 });
    expect(faults).toMatchObject({ puts: 2,deletes: 0 });
  });

  test('file rename and retirement reject moved, shared, in-flight, stale or changed objects', async () => {
    for (const sql of [
      "UPDATE workspace_attachments SET user_id='foreign'",
      "UPDATE workspace_attachments SET state='uploading'",
      "UPDATE workspace_attachments SET filename='x'; UPDATE workspace_attachments SET filename='测试🙂.bin'",
      "UPDATE workspace_attachments SET inline=1",
      "UPDATE workspace_attachments SET sha256=NULL",
      "UPDATE workspace_attachments SET relation_type='message'",
      `INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key)
         SELECT 'other','foreign','unrelated','foreign',r2_key FROM workspace_attachments`,
      'version'
    ]) {
      const { submit,command,DB,database,faults,row } = fileSetup();
      const { attachmentId } = await submit(await command());
      const input = await command({ action: 'remove',attachmentId });
      const empty = new Uint8Array();
      await expect(submit({ ...input,attachments: [{ ...input.attachments[0],filename: 'wrong' }] },empty))
        .rejects.toMatchObject({ status: 409 });
      if (sql==='version') faults.stage = sql;
      else DB.beforeBatch = () => database.exec(sql);
      await expect(submit(input,empty)).rejects.toMatchObject({ status: 409 });
      expect(row().attachment_revision).toBe(1);
      expect(faults.deletes).toBe(0);
    }
  });

  test('file claims are bounded, expire, and reject wrong Owner and session without exposing receipts', async () => {
    const { command,submit,lookup,database,DB,env,counts } = fileSetup();
    const input = await command();
    const query = new URLSearchParams({ entityKind: 'draft',folder: 'drafts',id: 'same' });
    const headers = new Headers({ 'x-composition-operation-id': input.operationId,'x-composition-request-sha256': hash(frame(input)) });
    await submit(input);
    for (const actor of [{ ...a,userId: 'foreign' },{ ...a,tokenHash: 'wrong' }]) {
      await expect(lookupFile(DB as unknown as D1Database,actor,query,headers)).rejects.toMatchObject({ status: 404 });
      await expect(changeFile(env,actor,frame(input))).rejects.toThrow();
    }
    database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1023)
      INSERT INTO workspace_draft_file_operations(operation_id,owner_user_id,draft_id,action,attachment_id,request_sha256,expires_at)
      SELECT printf('%047d',i),'user-1','same','add','f',printf('%064d',1),2999999999 FROM n`);
    await expect(submit(await command())).rejects.toMatchObject({ status: 409 });
    database.exec('UPDATE workspace_draft_file_operations SET expires_at=1');
    await expect(lookup(input)).rejects.toMatchObject({ status: 404 });
    await submit(await command());
    expect(database.query('SELECT count(*) n FROM workspace_draft_file_operations').get()).toEqual({ n: 1009 });
    expect(counts()).toMatchObject({ ready: 2 });
  });

  async function sendSetup(withFile = true,withBody = false) {
    const state = fileSetup();
    const { database,DB,session,editor } = state;
    const env: CloudflareEnv = Object.assign(state.env as CloudflareEnv,{
      APP_ENV: 'test',ALLOW_FAKE_SERVICES: 'true',OUTBOUND_PROVIDER: 'fake'
    });
    const actor = { ...session,...a };
    database.exec(`UPDATE workspace_schema_metadata SET schema_version=51;
      DELETE FROM workspace_messages;
      UPDATE mail_domains SET resend_status='verified',resend_sending_status='enabled',
        resend_checked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute');
      UPDATE mail_addresses SET signature='-- Ada' WHERE id='ada';
      UPDATE workspace_drafts SET cc_json='[{"name":"","email":"copy@example.test"}]',
        in_reply_to='<parent@example.test>',"references"='<root@example.test> <parent@example.test>'`);
    if (withFile) await state.submit(await state.command());
    if (withBody) database.query('UPDATE workspace_drafts SET body=?').run('x'.repeat(280000));
    const current = await editor();
    const operationId = 'confirmed-v1.'+crypto.randomUUID();
    const pins = { ownerUserId: a.userId,target,operationId,revision: current.revision,expectedUpdatedAt: current.updatedAt,
      bodyRevision: current.bodyRevision,attachmentRevision: current.attachmentRevision,
      attachmentIds: current.attachments.map(f => f.id),bcc: [addr('hidden@example.test','Secret')] };
    const preflight = (patch = {}) => preflightSend(env,actor,bytes({ ...pins,...patch }));
    const preview = await preflight();
    const input = { ...pins,previewSha256: preview.previewSha256,confirm: true };
    const gateway = new FakeOutboundGateway();
    const confirm = (patch = {},g = gateway) => confirmSend(env,actor,bytes({ ...input,...patch }),g);
    const receipt = (sum = hash(bytes(input))) => lookupSend(DB as unknown as D1Database,a,
      new URLSearchParams({ entityKind: 'draft',folder: 'drafts',id: target.id }),
      new Headers({ 'x-composition-operation-id': operationId,'x-composition-request-sha256': sum }));
    const count = () => database.query(`SELECT (SELECT count(*) FROM workspace_confirmed_sends) AS claims,
      (SELECT count(*) FROM workspace_messages) AS sent,(SELECT count(*) FROM workspace_drafts) AS drafts,
      (SELECT count(*) FROM workspace_delivery_attempts) AS attempts`).get();
    return { ...state,env,actor,preview,input,pins,gateway,confirm,preflight,receipt,count };
  }

  // Apply the exact formal migration in an isolated local schema-52 fixture;
  // the real API/configuration is still separately gated.
  async function realSetup(withFile=true,withBody=false,storedBody=false,fileCount=withFile?1:0) {
    const target=realTarget,state=fileSetup(target),{database,DB,session}=state;
    const env=state.env as CloudflareEnv;
    database.exec(`UPDATE workspace_schema_metadata SET schema_version=52;
      DELETE FROM workspace_messages;
      UPDATE mail_domains SET resend_status='verified',resend_sending_status='enabled',
        resend_checked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute');
      UPDATE mail_addresses SET signature='-- Ada' WHERE id='ada';
      UPDATE workspace_drafts SET cc_json='[{"name":"","email":"copy@example.test"}]',
        in_reply_to='<parent@example.test>',"references"='<root@example.test> <parent@example.test>'`);
    const oldDraft=database.query('SELECT * FROM workspace_drafts').get();
    database.exec(realMigration);database.exec(deliveryMigration);database.exec(depthMigration);database.exec(lineageMigration);
    expect(database.query('SELECT * FROM workspace_drafts').get()).toEqual(oldDraft);
    // Synthetic verified Reply marker using the same immutable receipt shape.
    // Live integration exercises actual typed create/from-source endpoints.
    const time=new Date().toISOString(),creationOp=op(),sum='a'.repeat(64);
    database.query('UPDATE workspace_drafts SET created_at=?,updated_at=?,thread_key="references",idempotency_key=? WHERE id=?')
      .run(time,time,'flaremail:draft:'+target.id,target.id);
    database.query('INSERT INTO workspace_draft_create_operations VALUES(?,?,?,?,?,?,?)')
      .run(creationOp,a.userId,target.id,sum,time,null,Math.floor(Date.now()/1000)+86400);
    database.query('INSERT INTO workspace_draft_lineage VALUES(?,?,?,?,?,?,?,?,?)')
      .run(target.id,a.userId,creationOp,sum,'reply',sum,sum,sum,time);
    for(let i=0;i<fileCount;i++)await state.submit(await state.command());
    if(withBody)database.query('UPDATE workspace_drafts SET body=?').run('x'.repeat(280000));
    let sourceBody:Awaited<ReturnType<typeof prepareBodyObject>>=null;
    if(storedBody){
      sourceBody=await prepareBodyObject('draft','a1234567-1234-4aab-8abc-123456789abc','x'.repeat(280000),'');
      if(!sourceBody)throw Error('fixture requires canonical body');
      await env.BUCKET!.put(sourceBody.key,sourceBody.bytes,{onlyIf:{etagDoesNotMatch:'*'},sha256:sourceBody.sha256,
        httpMetadata:{contentType:'application/json; charset=utf-8'}});
      database.query(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,text_bytes,
        html_bytes,state,created_at,updated_at) VALUES(?,'user-1','draft','a1234567-1234-4aab-8abc-123456789abc',?,?,?,?,0,'active','now','now')`)
        .run(sourceBody.id,sourceBody.key,sourceBody.sizeBytes,sourceBody.sha256,sourceBody.textBytes);
      database.query("UPDATE workspace_drafts SET body_object_id=? WHERE id='a1234567-1234-4aab-8abc-123456789abc'").run(sourceBody.id);
    }
    DB.enforceD1Bindings=true;
    const actor={...session,...a},current=await loadComposition(env,actor,target,true);
    const operationId='real-v1.'+crypto.randomUUID();
    const pins={ownerUserId:a.userId,target,operationId,revision:current.revision,expectedUpdatedAt:current.row.updatedAt,
      bodyRevision:current.row.bodyId,attachmentRevision:current.row.attachmentRevision,attachmentIds:current.files.map(f=>f.id),
      to:[addr('friend@example.test','Friend')],cc:[addr('copy@example.test')],bcc:[addr('hidden@example.test','Secret')]};
    let preparations=0,providerCalls=0,poison=false;
    const prepare=(input:OutboundMailInput)=>{
      preparations++;
      // Synthetic pure serializer; the adapter's actual serializer is a separate
      // reviewed source tranche. Include exact binary bytes, not an arbitrary digest.
      const snapshot=JSON.stringify(input,(_,v)=>v instanceof Uint8Array?Array.from(v):v);
      return Object.freeze({provider:'resend' as const,idempotencyKey:input.idempotencyKey,
        payloadSha256:hash(new TextEncoder().encode(snapshot+(poison?'changed':''))),
        // Kernel MUST NOT invoke this closure.
        submitOnce:()=>{providerCalls++;throw Error('provider call forbidden');}});
    };
    const preflight=(patch={})=>preflightStagedRealSend(env,actor,bytes({...pins,...patch}),prepare);
    const preview=await preflight(),input={...pins,previewSha256:preview.previewSha256,confirm:true};
    const confirm=(patch={},who=actor)=>confirmStagedRealSend(env,who,bytes({...input,...patch}),prepare);
    const receipt=(sum=hash(bytes(input)),who:typeof a=actor,operation=operationId,draftId:string=target.id)=>
      lookupStagedRealSend(env,who,new URLSearchParams({entityKind:'draft',folder:'drafts',id:draftId}),
        new Headers({'x-composition-operation-id':operation,'x-composition-request-sha256':sum}));
    const count=()=>database.query(`SELECT (SELECT count(*) FROM workspace_real_send_intents) claims,
      (SELECT count(*) FROM workspace_messages) sent,(SELECT count(*) FROM workspace_drafts) drafts,
      (SELECT count(*) FROM workspace_delivery_attempts) attempts`).get();
    return {...state,env,actor,pins,input,preview,prepare,preflight,confirm,receipt,count,sourceBody,
      calls:()=>({preparations,providerCalls}),poison:()=>{poison=true;}};
  }

  test.each([53,54,55,56])('formal schema %i retains ordinary typed compose, body edit and attachment CRUD without any send intent',async(schema)=>{
    const f=await fileSetup();
    f.database.exec('UPDATE workspace_schema_metadata SET schema_version=52');
    f.database.exec(realMigration);
    if(schema>=54)f.database.exec(deliveryMigration);
    if(schema>=55)f.database.exec(depthMigration);
    if(schema===56)f.database.exec(lineageMigration);
    const {senders}=await listCreateSenders(f.DB as unknown as D1Database,a);
    const created=await createDraft(f.env,a,bytes({ownerUserId:a.userId,operationId:op(),from:senders[0],to:[],cc:[],bcc:[],subject:'New',body:'New body'}));
    expect(created).toMatchObject({action:'create',outcome:'committed'});
    const e=await f.editor();
    const edited=await patchComposition(f.env,a,bytes({target,ownerUserId:a.userId,revision:e.revision,operationId:op(),
      expectedUpdatedAt:e.updatedAt,bodyRevision:e.bodyRevision,attachmentRevision:e.attachmentRevision,
      attachmentIds:e.attachments.map(x=>x.id),patch:{subject:'Updated',body:'Updated body'}}));
    expect(edited).toMatchObject({id:'same',outcome:'committed'});
    expect(await f.editor()).toMatchObject({subject:'Updated',body:'Updated body'});
    const added=await f.submit(await f.command());
    expect(added).toMatchObject({action:'add',attachmentRevision:1});
    const renamed=await f.submit(await f.command({action:'rename',attachmentId:added.attachmentId,filename:'new.bin'}),new Uint8Array());
    expect(renamed).toMatchObject({action:'rename',attachmentRevision:2});
    expect((await f.editor()).attachments[0]).toMatchObject({filename:'new.bin'});
    await f.submit(await f.command({action:'remove',attachmentId:added.attachmentId}),new Uint8Array());
    expect((await f.editor()).attachments).toEqual([]);
    expect(f.database.query('SELECT count(*) n FROM workspace_real_send_intents').get()).toEqual({n:0});
  });

  describe('schema56 live-kernel synthetic',()=>{
  const target=realTarget;
  test('new real send binds permanent typed lineage without changing ordinary editor revision; rejects unknown and Reply All before reserve',async()=>{
    const f=await realSetup(false),normal=await f.editor(),observed=await loadComposition(f.env,f.actor,realTarget,true);
    expect(observed.revision).toBe(normal.revision);expect(observed.row.lineagePin).toBeTruthy();
    // Corrupt the isolated fixture only, restoring the exact storage guard.
    const guard=(f.database.query("SELECT sql FROM sqlite_master WHERE name='draft_lineage_update'").get() as {sql:string}).sql;
    f.database.exec("DROP TRIGGER draft_lineage_update;UPDATE workspace_draft_lineage SET kind='replyAll';"+guard);
    await expect(f.preflight()).rejects.toMatchObject({code:'REAL_SEND_LINEAGE_UNVERIFIED'});
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
    const deleteGuard=(f.database.query("SELECT sql FROM sqlite_master WHERE name='draft_lineage_delete'").get() as {sql:string}).sql;
    f.database.exec('DROP TRIGGER draft_lineage_delete;DELETE FROM workspace_draft_lineage;'+deleteGuard);
    await expect(f.preflight()).rejects.toMatchObject({code:'REAL_SEND_LINEAGE_UNVERIFIED'});
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
  });

  test('preflight pin changes invalidate same editor revision and post-claim lineage mutations cannot hand off',async()=>{
    const tamper=(f:Awaited<ReturnType<typeof realSetup>>)=>{
      const guard=(f.database.query("SELECT sql FROM sqlite_master WHERE name='draft_lineage_update'").get() as {sql:string}).sql;
      f.database.exec("DROP TRIGGER draft_lineage_update;UPDATE workspace_draft_lineage SET candidate_sha256='"+'b'.repeat(64)+"';"+guard);
    };
    const f=await realSetup(false),revision=(await f.editor()).revision;
    tamper(f);
    expect((await f.editor()).revision).toBe(revision);
    const changed=await f.preflight();expect(changed.payloadSha256).toBe(f.preview.payloadSha256);
    expect(changed.objectPinsSha256).not.toBe(f.preview.objectPinsSha256);
    expect(changed.previewSha256).not.toBe(f.preview.previewSha256);
    await expect(f.confirm()).rejects.toMatchObject({status:409});
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
    const reserve=await realSetup(false),original=reserve.DB.prepare.bind(reserve.DB);
    reserve.DB.prepare=(sql:string)=>{
      if(sql.startsWith('INSERT INTO workspace_real_send_intents('))tamper(reserve);
      return original(sql);
    };
    await expect(reserve.confirm()).rejects.toMatchObject({status:409});
    expect(reserve.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
    const claim=await realSetup(false);
    claim.DB.beforeBatch=()=>{claim.DB.beforeBatch=undefined;tamper(claim);};
    const failedClaim=await claim.confirm();
    expect(failedClaim.grant).toBeNull();expect(failedClaim.receipt.draftConsumed).toBe(false);
    expect(claim.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    expect(claim.calls().providerCalls).toBe(0);
    const g=await realSetup(false),claimed=await g.confirm();expect(claimed.grant).toBeTruthy();
    tamper(g);
    expect(await takeStagedRealHandoff(claimed.grant!)).toBeNull();
    expect((await g.receipt()).handoffObserved).toBe(false);expect(g.calls().providerCalls).toBe(0);
    expect(await takeStagedRealHandoff(claimed.grant!)).toBeNull();
  });

  test('formal schema56 reserved unconsumed drafts are read-only before staging any ordinary edit object',async()=>{
    const f=await realSetup(false);
    const orig=f.DB.prepare.bind(f.DB);
    f.DB.prepare=(sql:string)=>{
      const s=orig(sql);
      if(!sql.startsWith('UPDATE workspace_real_send_intents SET claimed_at='))return s;
      return {bind:()=>{throw Error('claim unavailable');}} as unknown as D1PreparedStatement;
    };
    expect((await f.confirm()).receipt.draftConsumed).toBe(false);
    f.DB.prepare=orig;
    const e=await f.editor(),objectsBefore=f.bucket.values.size,putsBefore=f.faults.puts;
    const before=f.database.query('SELECT * FROM workspace_drafts').get();
    const payload={target,ownerUserId:a.userId,revision:e.revision,operationId:op(),expectedUpdatedAt:e.updatedAt,
      bodyRevision:e.bodyRevision,attachmentRevision:e.attachmentRevision,attachmentIds:e.attachments.map(x=>x.id),
      patch:{body:'x'.repeat(280000)}};
    await expect(patchComposition(f.env,a,bytes(payload))).rejects.toMatchObject({code:'REAL_DRAFT_RESERVED'});
    await expect(saveWorkspaceDraft(f.env,f.session,{...input(),draftId:'a1234567-1234-4aab-8abc-123456789abc',expectedUpdatedAt:e.updatedAt,body:'x'.repeat(280000)})).rejects.toMatchObject({code:'REAL_DRAFT_RESERVED'});
    await expect(saveWorkspaceDraft(f.env,f.session,{...input(),draftId:'a1234567-1234-4aab-8abc-123456789abc',saveAsCopy:true})).rejects.toMatchObject({code:'REAL_DRAFT_RESERVED'});
    await expect(f.submit(await f.command())).rejects.toMatchObject({code:'REAL_DRAFT_RESERVED'});
    const text=await readDraftText(f.env,a.userId,'a1234567-1234-4aab-8abc-123456789abc');
    await expect(patchDraftText(f.env,a.userId,'a1234567-1234-4aab-8abc-123456789abc',bytes({ownerUserId:a.userId,operationId:op(),expectedUpdatedAt:text.receipt.updatedAt,
      bodyRevision:text.receipt.bodyRevision,attachmentRevision:text.receipt.attachmentRevision,editRevision:text.editRevision,
      subject:'x',body:'x'.repeat(280000)}))).rejects.toMatchObject({code:'REAL_DRAFT_RESERVED'});
    expect(f.database.query('SELECT * FROM workspace_drafts').get()).toEqual(before);
    expect(f.database.query('SELECT count(*) n FROM mail_body_objects').get()).toEqual({n:0});
    expect(f.bucket.values.size).toBe(objectsBefore);expect(f.faults.puts).toBe(putsBefore);
    expect(f.database.query('SELECT count(*) n FROM workspace_draft_file_operations').get()).toEqual({n:0});
    expect((await f.receipt()).draftConsumed).toBe(false);
  });

  test('staged real send preserves exact payload, consumes draft once, transfers verified files and only hands off live grant once',async()=>{
    const f=await realSetup();
    expect(f.preview).toMatchObject({version:2,simulation:false,text:'Original\n\n-- Ada',bccCount:1,
      replyTo:[addr('team@example.test','Team')]});
    // Bun 1.4.4 replaces fields matched by expect.any() in toMatchObject.
    // Keep the original digests intact for the exact handoff comparison below.
    expect(f.preview.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(f.preview.objectPinsSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(f.preview)).not.toMatch(/hidden|Secret|outbound\//);
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
    await expect(f.receipt()).rejects.toMatchObject({code:'REAL_SEND_UNCONFIRMED'});
    const result=await f.confirm();
    expect(result.receipt).toMatchObject({outcome:'unknown',handoffObserved:false,retryAllowed:false,simulation:false,messageId:'a1234567-1234-4aab-8abc-123456789abc'});
    expect(JSON.stringify(result.receipt)).not.toMatch(/@|Original|hidden|Secret|outbound|payload|executor/i);
    expect(result.grant).toBeTruthy();
    expect(f.count()).toEqual({claims:1,sent:1,drafts:0,attempts:1});
    expect(f.database.query('SELECT status,attempts,provider_message_id,submitted_at,delivered_at FROM workspace_delivery_statuses').get()).toEqual(
      {status:'submitting',attempts:1,provider_message_id:null,submitted_at:null,delivered_at:null});
    expect(f.database.query('SELECT body,bcc_json FROM workspace_messages').get()).toEqual(
      {body:f.preview.text,bcc_json:'[{"name":"Secret","email":"hidden@example.test"}]'});
    expect(f.database.query('SELECT relation_type FROM workspace_attachments').get()).toEqual({relation_type:'message'});
    expect(f.calls().providerCalls).toBe(0);
    const duplicate=await f.confirm();
    expect(duplicate).toEqual({receipt:result.receipt,grant:null});
    const [one,two]=await Promise.all([takeStagedRealHandoff(result.grant!),takeStagedRealHandoff(result.grant!)]);
    const winner=one??two;
    expect([one,two].filter(Boolean)).toHaveLength(1);
    expect(winner?.payloadSha256).toBe(f.preview.payloadSha256);
    expect(f.calls().providerCalls).toBe(0);
    expect((await f.receipt()).handoffObserved).toBe(true);
    expect((await f.confirm()).grant).toBeNull();
    expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
    expect(()=>f.database.exec("INSERT INTO workspace_drafts(id,user_id) VALUES('a1234567-1234-4aab-8abc-123456789abc','user-1')")).toThrow();
    expect(()=>f.database.exec('DELETE FROM workspace_real_send_intents')).toThrow('real send receipt permanent');
    expect(()=>f.database.exec('UPDATE workspace_real_send_intents SET handoff_at=NULL')).toThrow('real send intent immutable');
    expect(()=>f.database.exec("UPDATE workspace_delivery_statuses SET attempts=2")).toThrow('real send lookup-only');
    expect(()=>f.database.exec("UPDATE workspace_delivery_attempts SET attempt_number=2")).toThrow('real send lookup-only');
    expect(()=>f.database.exec("INSERT OR REPLACE INTO workspace_delivery_attempts SELECT * FROM workspace_delivery_attempts")).toThrow('real send lookup-only');
    // The existing retry boundary already refuses this reserved namespace.
    const key='flaremail:confirmed:'+f.input.operationId;
    expect(()=>assertPersistedDeliveryRetryable({status:'failed',resultKind:'temporary_failure',attempts:1,
      idempotencyKey:key,messageIdempotencyKey:key,attemptStartedAt:new Date().toISOString()})).toThrow('lookup-only');
  });

  // Test SQL only against a synthetic in-memory DB. SQLite REPLACE can
  // silently delete a conflicting OLD row without normal DELETE triggers.
  function replaceFixtureRow(database:Database,table:string,row:Record<string,SQLQueryBindings>,patch:Record<string,SQLQueryBindings|undefined>={}) {
    const value={...row,...patch},keys=Object.keys(value);
    return database.query(`INSERT OR REPLACE INTO ${table}(${keys.map(k=>'"'+k+'"').join(',')}) VALUES(${keys.map(()=>'?').join(',')})`)
      .run(...keys.map(k=>{const v=value[k];if(v===undefined)throw Error('undefined fixture field');return v;}));
  }

  test('failed-file recovery cannot open or mutate a reserved real-send draft',async()=>{
    const f=await realSetup(true,false,true);
    const prepare=f.DB.prepare.bind(f.DB);
    f.DB.prepare=(sql:string)=>{
      const statement=prepare(sql);
      if(!sql.startsWith('INSERT INTO workspace_real_send_intents('))return statement;
      return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{await bound.run();throw Error('lost reservation ack');}};}} as unknown as D1PreparedStatement;
    };
    const reservation=await f.confirm();f.DB.prepare=prepare;expect(reservation.receipt.draftConsumed).toBe(false);
    const before=f.database.query('SELECT * FROM workspace_drafts').get();
    await expect(selectFailedFileRecovery(f.env,a,bytes({ownerUserId:a.userId,target:realTarget}))).rejects.toMatchObject({code:'REAL_DRAFT_RESERVED'});
    expect(f.database.query('SELECT * FROM workspace_drafts').get()).toEqual(before);
  });
  test('staged real reservation freezes existing PK and all unique conflict keys despite recursive_triggers=OFF',async()=>{
    const f=await realSetup(true,false,true);
    f.database.exec('PRAGMA recursive_triggers=OFF');
    const original=f.DB.prepare.bind(f.DB);
    f.DB.prepare=(sql:string)=>{
      const statement=original(sql);
      if(!sql.startsWith('INSERT INTO workspace_real_send_intents('))return statement;
      return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{await bound.run();throw Error('lost reservation ack');}};}} as unknown as D1PreparedStatement;
    };
    const reservation=await f.confirm();f.DB.prepare=original;
    expect(reservation.receipt.draftConsumed).toBe(false);
    const file=f.database.query('SELECT * FROM workspace_attachments').get() as Record<string,SQLQueryBindings>;
    const body=f.database.query("SELECT * FROM mail_body_objects WHERE state='active'").get() as Record<string,SQLQueryBindings>;
    const draft=f.database.query("SELECT * FROM workspace_drafts WHERE id='a1234567-1234-4aab-8abc-123456789abc'").get() as Record<string,SQLQueryBindings>;
    for(const patch of [{relation_type:'message',message_id:'foreign',r2_key:'other-key'},{relation_type:'message',id:'foreign-file'}]){
      expect(()=>replaceFixtureRow(f.database,'workspace_attachments',file,patch)).toThrow('real send draft reserved');
    }
    for(const patch of [{entity_type:'workspace_message',entity_id:'foreign',r2_key:'other-body'},{entity_type:'workspace_message',id:'foreign-body'}]){
      expect(()=>replaceFixtureRow(f.database,'mail_body_objects',body,patch)).toThrow('real send draft reserved');
    }
    expect(()=>replaceFixtureRow(f.database,'workspace_drafts',draft,{id:'foreign-draft'})).toThrow();
    // UPDATE OR REPLACE can also displace a different frozen row.
    replaceFixtureRow(f.database,'workspace_attachments',file,{id:'other-file',relation_type:'message',message_id:'foreign',r2_key:'foreign-key'});
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_attachments SET id=? WHERE id='other-file'").run(file.id)).toThrow('real send draft reserved');
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_attachments SET message_id=?,r2_key=? WHERE id='other-file'")
      .run(file.message_id,file.r2_key)).toThrow('real send draft reserved');
    replaceFixtureRow(f.database,'mail_body_objects',body,{id:'other-body',entity_type:'workspace_message',entity_id:'foreign',r2_key:'foreign-body-key'});
    expect(()=>f.database.query("UPDATE OR REPLACE mail_body_objects SET id=? WHERE id='other-body'").run(body.id)).toThrow('real send draft reserved');
    expect(()=>f.database.query("UPDATE OR REPLACE mail_body_objects SET r2_key=? WHERE id='other-body'").run(body.r2_key)).toThrow('real send draft reserved');
    f.database.exec("INSERT INTO workspace_drafts(id,user_id,idempotency_key) VALUES('other-draft','user-1','other')");
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_drafts SET idempotency_key=? WHERE id='other-draft'").run(draft.idempotency_key)).toThrow();
    // SQLite TEXT PRIMARY KEY in a rowid table permits NULL. SQL != OLD.id
    // would silently skip the frozen conflict due to three-valued logic.
    // The existing draft-generation trigger rejects a NULL draft primary key.
    expect(()=>f.database.exec("INSERT INTO workspace_drafts(id,user_id,idempotency_key) VALUES(NULL,'user-1','nullable-draft')")).toThrow('NOT NULL constraint failed');
    replaceFixtureRow(f.database,'workspace_attachments',file,{id:null,relation_type:'message',message_id:'nullable-source',r2_key:'nullable-key'});
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_attachments SET id=? WHERE id IS NULL").run(file.id)).toThrow('real send draft reserved');
    replaceFixtureRow(f.database,'mail_body_objects',body,{id:null,entity_type:'workspace_message',entity_id:'nullable-source',r2_key:'nullable-body-key'});
    expect(()=>f.database.query("UPDATE OR REPLACE mail_body_objects SET r2_key=? WHERE id IS NULL").run(body.r2_key)).toThrow('real send draft reserved');
    expect(f.database.query('SELECT * FROM workspace_attachments WHERE id=?').get(file.id)).toEqual(file);
    expect(f.database.query('SELECT * FROM mail_body_objects WHERE id=?').get(body.id)).toEqual(body);
    expect(f.database.query("SELECT * FROM workspace_drafts WHERE id='a1234567-1234-4aab-8abc-123456789abc'").get()).toEqual(draft);
    expect((await f.receipt()).draftConsumed).toBe(false);expect(f.calls().providerCalls).toBe(0);
  });

  test('staged real claimed status and attempt cannot be replaced, deleted/reinserted or updated via other unique keys',async()=>{
    const f=await realSetup(false);f.database.exec('PRAGMA recursive_triggers=OFF');
    const claim=await f.confirm();
    const status=f.database.query('SELECT * FROM workspace_delivery_statuses').get() as Record<string,SQLQueryBindings>;
    const attempt=f.database.query('SELECT * FROM workspace_delivery_attempts').get() as Record<string,SQLQueryBindings>;
    for(const patch of [{provider:'fake',attempts:2,idempotency_key:'incorrect'},{message_id:'foreign'},{status:'submitted'},{}]){
      expect(()=>replaceFixtureRow(f.database,'workspace_delivery_statuses',status,patch)).toThrow('lookup-only');
    }
    for(const patch of [{message_id:'foreign',provider:'fake',idempotency_key:'incorrect'},{id:'other-attempt'},{status:'sent'},{}]){
      expect(()=>replaceFixtureRow(f.database,'workspace_delivery_attempts',attempt,patch)).toThrow('lookup-only');
    }
    expect(()=>f.database.exec("DELETE FROM workspace_delivery_statuses WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'")).toThrow('lookup-only');
    expect(()=>f.database.exec("DELETE FROM workspace_delivery_attempts WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'")).toThrow('lookup-only');
    expect(()=>f.database.exec("UPDATE workspace_delivery_statuses SET status='submitted' WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'")).toThrow('lookup-only');
    expect(()=>f.database.exec("UPDATE workspace_delivery_attempts SET status='sent' WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'")).toThrow('lookup-only');
    replaceFixtureRow(f.database,'workspace_delivery_statuses',status,{message_id:'foreign',idempotency_key:'foreign-key',provider:'fake'});
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_delivery_statuses SET idempotency_key=? WHERE message_id='foreign'").run(status.idempotency_key)).toThrow('lookup-only');
    expect(()=>f.database.exec("UPDATE OR REPLACE workspace_delivery_statuses SET message_id='a1234567-1234-4aab-8abc-123456789abc' WHERE message_id='foreign'")).toThrow('lookup-only');
    replaceFixtureRow(f.database,'workspace_delivery_attempts',attempt,{id:'foreign-attempt',message_id:'foreign',idempotency_key:'foreign-key',provider:'fake'});
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_delivery_attempts SET id=? WHERE id='foreign-attempt'").run(attempt.id)).toThrow('lookup-only');
    expect(()=>f.database.exec("UPDATE OR REPLACE workspace_delivery_attempts SET message_id='a1234567-1234-4aab-8abc-123456789abc' WHERE id='foreign-attempt'")).toThrow('lookup-only');
    replaceFixtureRow(f.database,'workspace_delivery_statuses',status,{message_id:null,idempotency_key:'nullable-status-key',provider:'fake'});
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_delivery_statuses SET idempotency_key=? WHERE message_id IS NULL").run(status.idempotency_key)).toThrow('lookup-only');
    replaceFixtureRow(f.database,'workspace_delivery_attempts',attempt,{id:null,message_id:'nullable-source',idempotency_key:'nullable-key',provider:'fake'});
    expect(()=>f.database.query("UPDATE OR REPLACE workspace_delivery_attempts SET id=? WHERE id IS NULL").run(attempt.id)).toThrow('lookup-only');
    expect(f.database.query("SELECT * FROM workspace_delivery_statuses WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'").get()).toEqual(status);
    expect(f.database.query("SELECT * FROM workspace_delivery_attempts WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'").get()).toEqual(attempt);
    // Correct initial claim remains handoff-eligible and still unknown.
    expect(await takeStagedRealHandoff(claim.grant!)).toBeTruthy();
    expect((await f.receipt()).outcome).toBe('unknown');
    expect((await f.confirm()).grant).toBeNull();expect(f.calls().providerCalls).toBe(0);
  });

  test('staged real send rejects actual GET metadata drift with HEAD unchanged and cancels unread attachment body',async()=>{
    const variants:Array<(o:R2Object)=>object>=[
      ()=>({checksums:{}}),()=>({checksums:{sha256:new ArrayBuffer(32)}}),
      ()=>({customMetadata:{attachmentId:'foreign',lifecycle:'draft'}}),
      o=>({customMetadata:{...o.customMetadata,lifecycle:'message'}}),
      o=>({customMetadata:{...o.customMetadata,messageId:'a1234567-1234-4aab-8abc-123456789abc'}}),
      ()=>({httpMetadata:{contentType:'text/plain'}}),
      o=>({httpMetadata:{...o.httpMetadata,contentEncoding:'gzip'}}),
      ()=>({version:'wrong'}),()=>({key:'wrong'}),o=>({size:o.size+1})
    ];
    for(const mutate of variants){
      const f=await realSetup(true),get=f.bucket.get.bind(f.bucket);
      let cancellations=0;
      f.bucket.get=async key=>{
        const original=await get(key);
        if(!original)return original;
        const o=original as unknown as R2Object;
        const body=new ReadableStream<Uint8Array>({cancel(){cancellations++;}});
        return {...original,...mutate(o),body} as never;
      };
      await expect(f.confirm()).rejects.toMatchObject({status:409});
      expect(cancellations).toBe(1);
      expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
      expect(f.calls().providerCalls).toBe(0);
    }
  });

  test('staged real send strict body GET and HEAD proof applies to canonical source and staged sent body',async()=>{
    const f=await realSetup(false,false,true),get=f.bucket.get.bind(f.bucket);
    let cancellations=0;
    f.bucket.get=async key=>{
      const o=await get(key);
      if(key!==f.sourceBody!.key||!o)return o;
      return {...o,checksums:{},body:new ReadableStream<Uint8Array>({cancel(){cancellations++;}})} as never;
    };
    await expect(f.confirm()).rejects.toMatchObject({status:409});
    expect(cancellations).toBe(1);expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
    const g=await realSetup(false,true),stagedGet=g.bucket.get.bind(g.bucket);
    g.bucket.get=async key=>{
      const o=await stagedGet(key);
      if(!o)return o;
      return {...o,httpMetadata:{contentType:'application/json; charset=utf-8',contentEncoding:'gzip'},
        body:new ReadableStream<Uint8Array>({cancel(){cancellations++;}})} as never;
    };
    const blocked=await g.confirm();
    expect(blocked.grant).toBeNull();expect(blocked.receipt.draftConsumed).toBe(false);
    expect(g.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});expect(cancellations).toBe(2);
    // Positive canonical source/body-stage transfer still works.
    const h=await realSetup(false,false,true),claimed=await h.confirm();
    expect((await takeStagedRealHandoff(claimed.grant!))?.payloadSha256).toBe(h.preview.payloadSha256);
  });

  test('staged real send checks complete HEAD metadata immediately before reserve and before/after handoff CAS',async()=>{
    const f=await realSetup(true),head=f.bucket.head.bind(f.bucket);
    const mutate=async(key:string)=>{
      const o=await head(key);
      return o?{...o,httpMetadata:{contentType:'application/octet-stream',contentEncoding:'gzip'}} as never:o;
    };
    const badPrepare=(input:OutboundMailInput)=>{
      const result=f.prepare(input);f.bucket.head=mutate;return result;
    };
    await expect(confirmStagedRealSend(f.env,f.actor,bytes(f.input),badPrepare)).rejects.toMatchObject({status:409});
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
    const reserved=await realSetup(true),reserveHead=reserved.bucket.head.bind(reserved.bucket);
    const reservePrepare=reserved.DB.prepare.bind(reserved.DB);
    reserved.DB.prepare=(sql:string)=>{
      const statement=reservePrepare(sql);
      if(!sql.startsWith('INSERT INTO workspace_real_send_intents('))return statement;
      return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{
        const won=await bound.run();
        reserved.bucket.head=async key=>{const o=await reserveHead(key);return o?{...o,httpMetadata:{contentType:'application/octet-stream',contentEncoding:'gzip'}} as never:o;};
        return won;
      }};}} as unknown as D1PreparedStatement;
    };
    const held=await reserved.confirm();
    expect(held.grant).toBeNull();expect(held.receipt.draftConsumed).toBe(false);
    expect(reserved.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    for(const after of [false,true]){
      const g=await realSetup(true),result=await g.confirm(),originalHead=g.bucket.head.bind(g.bucket);
      if(after){
        const original=g.DB.prepare.bind(g.DB);
        g.DB.prepare=(sql:string)=>{
          const statement=original(sql);
          if(!sql.startsWith('UPDATE workspace_real_send_intents SET handoff_at='))return statement;
          return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{
            const won=await bound.run();
            g.bucket.head=async key=>{const o=await originalHead(key);return o?{...o,customMetadata:{attachmentId:'foreign',lifecycle:'draft'}} as never:o;};
            return won;
          }};}} as unknown as D1PreparedStatement;
        };
      }else g.bucket.head=async key=>{const o=await originalHead(key);return o?{...o,checksums:{sha256:new ArrayBuffer(32)}} as never:o;};
      expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
      expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
      expect((await g.receipt()).handoffObserved).toBe(after);
      expect((await g.receipt()).outcome).toBe('unknown');
      expect(g.calls().providerCalls).toBe(0);
    }
  });

  test('staged real send maximal ordered attachments and staged body keep EVERY D1 statement within 100 bound parameters',async()=>{
    const f=await realSetup(true,true,false,10);
    expect(f.pins.attachmentIds).toHaveLength(10);
    const claimed=await f.confirm();
    expect(claimed.receipt.draftConsumed).toBe(true);
    expect(await takeStagedRealHandoff(claimed.grant!)).toBeTruthy();
    expect((await f.receipt()).handoffObserved).toBe(true);
    expect(f.database.query("SELECT count(*) n FROM workspace_attachments WHERE relation_type='message'").get()).toEqual({n:10});
    const counts=f.DB.bindings;
    const max=Math.max(...counts.map(x=>x.count));
    // Cloudflare D1 imposes 100 binds per individual statement, even in
    // a batch. Assert both the hard limit and the reserved margin.
    expect(counts.length).toBeGreaterThan(20);
    expect(max).toBeLessThanOrEqual(95);
    for(const sql of ['INSERT INTO workspace_real_send_intents','INSERT INTO mail_body_objects','UPDATE workspace_real_send_intents SET claimed_at=',
      'UPDATE workspace_real_send_intents SET handoff_at=','SELECT 1 FROM workspace_real_send_intents WHERE']){
      expect(counts.some(x=>x.sql.startsWith(sql)&&x.count>0&&x.count<=95)).toBe(true);
    }
  });

  test('staged real send binds the exact reviewed Resend serializer and retains the original prepared closure through handoff',async()=>{
    const f=await realSetup(true);
    const calls:PreparedConfirmedResend[]=[];
    const prep=(input:OutboundMailInput)=>{
      const prepared=prepareConfirmedResend(input);
      expect(prepared.payloadSha256).toBe(hash(new TextEncoder().encode(serializeResendRequest(input))));
      expect(input.attachments![0].bytes).toEqual(binary);
      calls.push(prepared);return prepared;
    };
    const original=globalThis.fetch;let requests=0;
    globalThis.fetch=(async()=>{requests++;throw Error('No network in staged send tests');}) as unknown as typeof fetch;
    try{
      const preview=await preflightStagedRealSend(f.env,f.actor,bytes(f.pins),prep);
      const result=await confirmStagedRealSend(f.env,f.actor,bytes({...f.pins,previewSha256:preview.previewSha256,confirm:true}),prep);
      expect(calls).toHaveLength(2);
      expect(calls[0].payloadSha256).toBe(calls[1].payloadSha256);
      expect(preview.payloadSha256).toBe(calls[1].payloadSha256);
      expect(await takeStagedRealHandoff(result.grant!)).toBe(calls[1]);
      expect(requests).toBe(0);expect(result.receipt.outcome).toBe('unknown');
    }finally{globalThis.fetch=original;}
  });

  const realProviderID='12345678-1234-4abc-8abc-123456789abc';
  const jsonResponse=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
  async function dispatchSetup(fileCount=1,large=false) {
    const f=await realSetup(fileCount>0,large,false,fileCount);
    const preview=await preflightStagedRealSend(f.env,f.actor,bytes(f.pins),prepareConfirmedResend);
    const input={...f.pins,previewSha256:preview.previewSha256,confirm:true},raw=bytes(input),sum=hash(raw);
    const receipt=(actor:typeof a=f.actor)=>f.receipt(sum,actor);
    const requests:Array<{url:string,key:string|null,digest:string}>=[];
    const dispatch=(respond:()=>Promise<Response>|Response,options:Partial<Parameters<PreparedConfirmedResend['submitOnce']>[1]>={})=>
      dispatchStagedRealSend(f.env,f.actor,raw,{apiKey:'synthetic_test_only',fetch:async(url,init)=>{
        requests.push({url:String(url),key:new Headers(init?.headers).get('idempotency-key'),
          digest:hash(new TextEncoder().encode(String(init?.body)))});
        expect(String(url)).toBe('https://api.resend.com/emails');expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('manual');expect(init?.credentials).toBe('omit');
        expect(f.database.query('SELECT handoff_at FROM workspace_real_send_intents').get()).toEqual({handoff_at:expect.any(String)});
        return respond();
      },...options});
    const observation=()=>f.database.query('SELECT * FROM workspace_real_send_results').get();
    const status=()=>f.database.query('SELECT status,attempts,provider_message_id,submitted_at,delivered_at,sent_at,last_error FROM workspace_delivery_statuses').get();
    const attempt=()=>f.database.query('SELECT status,attempt_number,provider_message_id,completed_at,error FROM workspace_delivery_attempts').get();
    return {...f,preview,input,raw,receipt,requests,dispatch,observation,status,attempt};
  }
  test('staged real orchestration uses actual prepared serializer once and atomically records accepted not delivered',async()=>{
    const f=await dispatchSetup(10,true);
    const r=await f.dispatch(()=>jsonResponse({id:realProviderID}));
    expect(r).toMatchObject({outcome:'accepted',providerMessageId:realProviderID,remoteStatus:200,reason:null,
      handoffObserved:true,draftConsumed:true,observedAt:expect.any(String),retryAllowed:false});
    expect(f.requests).toEqual([{url:'https://api.resend.com/emails',key:'flaremail:confirmed:'+f.input.operationId,digest:f.preview.payloadSha256}]);
    expect(f.observation()).toMatchObject({operation_id:f.input.operationId,draft_id:'a1234567-1234-4aab-8abc-123456789abc',owner_user_id:a.userId,payload_sha256:f.preview.payloadSha256,
      outcome:'accepted',provider_message_id:realProviderID,remote_status:200,executor_sha256:expect.any(String),handoff_at:expect.any(String)});
    expect(f.status()).toEqual({status:'submitted',attempts:1,provider_message_id:realProviderID,submitted_at:r.observedAt,
      delivered_at:null,sent_at:null,last_error:''});
    expect(f.attempt()).toEqual({status:'submitted',attempt_number:1,provider_message_id:realProviderID,completed_at:r.observedAt,error:null});
    expect(await f.receipt()).toEqual(r);
    expect(await f.dispatch(()=>{throw Error('must not dispatch twice');})).toEqual(r);
    expect(f.requests).toHaveLength(1);
    expect(JSON.stringify(r)).not.toMatch(/hidden|Secret|payload|executor|synthetic_test_only|Original/);
    expect(Math.max(...f.DB.bindings.map(x=>x.count))).toBeLessThanOrEqual(95);
    await expect(f.receipt({...f.actor,tokenHash:'foreign'})).rejects.toMatchObject({status:404});
    expect(f.database.query('SELECT count(*) n FROM workspace_outbound_receipts').get()).toEqual({n:0});
    expect(f.database.query("SELECT count(*) n FROM workspace_attachments WHERE relation_type='message'").get()).toEqual({n:10});
    f.database.exec('PRAGMA recursive_triggers=OFF');
    for(const sql of ["DELETE FROM workspace_real_send_results","UPDATE workspace_real_send_results SET outcome='unknown'",
      "INSERT OR REPLACE INTO workspace_real_send_results SELECT * FROM workspace_real_send_results",
      "UPDATE workspace_delivery_statuses SET status='delivered'","UPDATE workspace_delivery_attempts SET status='delivered'"]){
      expect(()=>f.database.exec(sql)).toThrow();
    }
    const attempt=f.database.query('SELECT * FROM workspace_delivery_attempts').get() as Record<string,SQLQueryBindings>;
    expect(()=>replaceFixtureRow(f.database,'workspace_delivery_attempts',attempt,{id:'other-attempt',message_id:'other',provider:'fake'})).toThrow('lookup-only');
    expect(()=>f.database.exec(`INSERT INTO workspace_outbound_receipts(message_id,user_id,provider,result_kind,last_event_at)
      VALUES('a1234567-1234-4aab-8abc-123456789abc','user-1','fake','accepted','now')`)).toThrow('lookup-only');
    expect(await f.receipt()).toEqual(r);
  });

  test('staged real orchestration distinguishes rejection, stopped before fetch, malformed and transport unknown',async()=>{
    for(const [mode,outcome,reason,status,n] of [
      ['rejected','rejected','invalid_attachment',422,1],
      ['stopped','stopped','configuration',null,0],
      ['malformed','unknown','provider_response',200,1],
      ['transport','unknown','transport',null,1]
    ] as const){
      const f=await dispatchSetup(0);
      const r=await f.dispatch(()=>{
        if(mode==='transport')throw Error('private raw provider text');
        return mode==='rejected'?jsonResponse({statusCode:422,name:'invalid_attachment',message:'private provider text'},422):
          jsonResponse({id:'bogus'});
      },mode==='stopped'?{apiKey:''}:{});
      expect(r).toMatchObject({outcome,reason,remoteStatus:status,providerMessageId:null,retryAllowed:false,observedAt:expect.any(String)});
      expect(f.requests).toHaveLength(n);expect(JSON.stringify(f.observation())).not.toContain('private');
      expect(f.status()).toMatchObject({status:outcome==='unknown'?'submitting':'failed',attempts:1,provider_message_id:null,submitted_at:null,delivered_at:null});
      expect(f.attempt()).toMatchObject({status:outcome==='unknown'?'submitting':'failed',attempt_number:1,provider_message_id:null,
        completed_at:outcome==='unknown'?null:r.observedAt});
      expect(await f.receipt()).toEqual(r);
      expect(await f.dispatch(()=>{throw Error('not allowed');})).toEqual(r);expect(f.requests).toHaveLength(n);
    }
  });

  test('staged real orchestration persists observation despite session revoke after dispatch, with fresh lookup required',async()=>{
    const f=await dispatchSetup(0);
    await expect(f.dispatch(()=>{
      f.database.exec("UPDATE workspace_sessions SET revoked_at='now'");
      return jsonResponse({id:realProviderID});
    })).rejects.toMatchObject({code:'REAL_SEND_UNKNOWN'});
    expect(f.requests).toHaveLength(1);
    expect(f.observation()).toMatchObject({outcome:'accepted',provider_message_id:realProviderID});
    expect(f.status()).toMatchObject({status:'submitted',provider_message_id:realProviderID});
    await expect(f.receipt()).rejects.toMatchObject({status:404});
    f.database.exec("UPDATE workspace_sessions SET revoked_at=NULL");
    expect(await f.receipt()).toMatchObject({outcome:'accepted',providerMessageId:realProviderID});
    expect(await f.dispatch(()=>{throw Error('no second call');})).toMatchObject({outcome:'accepted'});
    expect(f.requests).toHaveLength(1);
  });

  test('staged real orchestration result storage failure or lost ACK never repeats transport or writes',async()=>{
    for(const loss of ['before','after','projection'] as const){
      const f=await dispatchSetup(0);
      let writes=0;
      if(loss==='projection')f.database.exec(`CREATE TRIGGER synthetic_observation_failure BEFORE UPDATE ON workspace_delivery_attempts
        WHEN NEW.status='submitted' BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
      const orig=f.DB.prepare.bind(f.DB);
      f.DB.prepare=(sql:string)=>{
        const s=orig(sql);
        if(!sql.startsWith('INSERT INTO workspace_real_send_results'))return s;
        return {bind:(...args:unknown[])=>{const b=s.bind(...args);return {run:async()=>{
          writes++;if(loss==='before')throw Error('before write');
          const r=await b.run();if(loss==='after')throw Error('lost observation ACK');return r;
        }};}} as unknown as D1PreparedStatement;
      };
      const r=await f.dispatch(()=>jsonResponse({id:realProviderID}));
      expect(r).toMatchObject({outcome:loss==='after'?'accepted':'unknown',handoffObserved:true,draftConsumed:true,
        observedAt:loss==='after'?expect.any(String):null,retryAllowed:false});
      expect(f.status()).toMatchObject({status:loss==='after'?'submitted':'submitting',attempts:1,
        provider_message_id:loss==='after'?realProviderID:null});
      expect(f.attempt()).toMatchObject({status:loss==='after'?'submitted':'submitting',attempt_number:1});
      if(loss!=='after')expect(f.observation()).toBeNull();
      expect(await f.dispatch(()=>{throw Error('must not re-dispatch');})).toEqual(r);
      expect(f.requests).toHaveLength(1);expect(writes).toBe(1);
    }
  });

  test('staged real orchestration fails closed on stale confirmation/reservation or stale prior delivery and forged result tuple',async()=>{
    const f=await dispatchSetup(0);
    f.database.exec("UPDATE workspace_drafts SET subject='changed'");
    await expect(f.dispatch(()=>{throw Error('never allowed');})).rejects.toMatchObject({status:409});
    expect(f.requests).toHaveLength(0);expect(f.observation()).toBeNull();
    const g=await dispatchSetup(0);
    // Simulate storage outage after an acknowledged reservation but before consumption.
    const original=g.DB.prepare.bind(g.DB);
    g.DB.prepare=(sql:string)=>{
      const s=original(sql);
      if(!sql.startsWith('UPDATE workspace_real_send_intents SET claimed_at='))return s;
      return {bind:()=>{throw Error('claim unavailable');}} as unknown as D1PreparedStatement;
    };
    const r=await g.dispatch(()=>{throw Error('must not call provider');});
    expect(r).toMatchObject({outcome:'unknown',draftConsumed:false,handoffObserved:false,observedAt:null});
    expect(g.requests).toHaveLength(0);expect(g.observation()).toBeNull();expect(g.count()).toMatchObject({claims:1,drafts:1,sent:0});
    expect(await g.dispatch(()=>{throw Error('must not reclaim');})).toEqual(r);

    const h=await dispatchSetup(0);
    const result=await confirmStagedRealSend(h.env,h.actor,h.raw,prepareConfirmedResend);
    expect(await takeStagedRealHandoff(result.grant!)).toBeTruthy();
    const tuple=h.database.query('SELECT operation_id,draft_id,owner_user_id,executor_sha256,payload_sha256,handoff_at FROM workspace_real_send_intents').get() as Record<string,SQLQueryBindings>;
    const candidate={...tuple,observed_at:new Date().toISOString(),outcome:'accepted',reason:null,remote_status:200,provider_message_id:realProviderID};
    for(const patch of [{operation_id:'foreign'},{draft_id:'foreign'},{owner_user_id:'foreign'},
      {executor_sha256:'0'.repeat(64)},{payload_sha256:'0'.repeat(64)},{handoff_at:'2020-01-01T00:00:00.000Z'},
      {provider_message_id:'invalid'},{remote_status:500},{reason:'raw message'},{outcome:'unknown',reason:'transport'}]){
      expect(()=>replaceFixtureRow(h.database,'workspace_real_send_results',candidate,patch)).toThrow();
    }
    expect(h.observation()).toBeNull();
    expect(h.status()).toMatchObject({status:'submitting',provider_message_id:null});
    // Simulate a conflicting (already-associated) provider ID in a legacy row.
    const foreign=h.database.query('SELECT * FROM workspace_delivery_statuses').get() as Record<string,SQLQueryBindings>;
    replaceFixtureRow(h.database,'workspace_delivery_statuses',foreign,{message_id:'foreign',provider_message_id:realProviderID,idempotency_key:'other'});
    expect(()=>replaceFixtureRow(h.database,'workspace_real_send_results',candidate)).toThrow('observation conflict');
    expect(h.observation()).toBeNull();expect(h.requests).toHaveLength(0);
  });

  test('staged real orchestration refuses conflicting provider association or missing result guard after dispatch',async()=>{
    for(const danger of ['provider_collision','missing_guard'] as const){
      const f=await dispatchSetup(0);
      const r=await f.dispatch(()=>{
        if(danger==='provider_collision'){
          const existing=f.database.query('SELECT * FROM workspace_delivery_statuses').get() as Record<string,SQLQueryBindings>;
          replaceFixtureRow(f.database,'workspace_delivery_statuses',existing,{message_id:'foreign',user_id:'foreign',
            idempotency_key:'old-key',provider_message_id:realProviderID,status:'submitted'});
        }else f.database.exec('DROP TRIGGER real_send_result_project');
        return jsonResponse({id:realProviderID});
      });
      expect(r).toMatchObject({outcome:'unknown',handoffObserved:true,observedAt:null,providerMessageId:null,retryAllowed:false});
      expect(f.observation()).toBeNull();
      expect(f.database.query("SELECT status,provider_message_id FROM workspace_delivery_statuses WHERE message_id='a1234567-1234-4aab-8abc-123456789abc'").get())
        .toEqual({status:'submitting',provider_message_id:null});
      expect(f.requests).toHaveLength(1);
      if(danger==='provider_collision')expect(await f.dispatch(()=>{throw Error('no re-dispatch');})).toEqual(r);
      else await expect(f.dispatch(()=>{throw Error('no re-dispatch');})).rejects.toMatchObject({code:'REAL_SEND_UNAVAILABLE'});
      expect(f.requests).toHaveLength(1);
    }
  });

  test('staged real orchestration competing confirm and handoff ACK loss allow at most one transport call',async()=>{
    const f=await dispatchSetup(0);
    const rs=await Promise.all([f.dispatch(()=>jsonResponse({id:realProviderID})),f.dispatch(()=>jsonResponse({id:realProviderID}))]);
    expect(f.requests).toHaveLength(1);expect(rs.some(r=>r.outcome==='accepted')).toBe(true);
    expect(await f.receipt()).toMatchObject({outcome:'accepted'});
    const g=await dispatchSetup(0);
    const orig=g.DB.prepare.bind(g.DB);
    g.DB.prepare=(sql:string)=>{
      const s=orig(sql);
      if(!sql.startsWith('UPDATE workspace_real_send_intents SET handoff_at='))return s;
      return {bind:(...args:unknown[])=>{const b=s.bind(...args);return {run:async()=>{await b.run();throw Error('lost handoff ACK');}};}} as unknown as D1PreparedStatement;
    };
    const unknown=await g.dispatch(()=>{throw Error('must not call provider');});
    expect(unknown).toMatchObject({outcome:'unknown',handoffObserved:true,observedAt:null,draftConsumed:true});
    expect(g.requests).toHaveLength(0);expect(g.observation()).toBeNull();
    expect(await g.dispatch(()=>{throw Error('no second call');})).toEqual(unknown);
    expect(g.requests).toHaveLength(0);
  });

  test('staged real send digest has independent real namespace, payload and object pins UTF-8 vector',()=>{
    const operationId='real-v1.12345678-1234-4abc-8def-123456789abc';
    const result=sendDigest({ownerUserId:'owner',operationId,id:'d1',addressId:'a1',domainId:'zone',
      revision:'a'.repeat(64),identityRevision:'b'.repeat(64),from:addr('ada@example.test','Ada'),
      to:[addr('to@example.test','李🙂')],cc:[],replyTo:[addr('team@example.test','Team')],
      subject:'A/B',text:'e\u0301\r\n内容\n\n署名',messageId:'<'+operationId+'@example.test>',inReplyTo:null,references:null,
      attachments:[{id:'f1',filename:'附件.bin',contentType:'application/octet-stream',size:2,sha256:hash(new Uint8Array([0,255]))}]},
      [addr('hidden@example.test')],{payloadSha256:'c'.repeat(64),objectPinsSha256:'d'.repeat(64)});
    expect(result).toBe('49822d6c99bfc2eeda2442d915f0a63f1fa0679d0654d44a0dd203ccfa688f4b');
  });

  test('staged real send is unavailable on all existing schema versions and leaves ordinary schema52/fake contracts alone',async()=>{
    const f=await realSetup(false);
    expect(await hasStagedRealSendStorage(f.env.DB)).toBe(true);
    expect((await getWorkspaceCapabilities(f.env)).drafts).toBe(true); // formal 55 safe ordinary reads
    for(const version of [43,44,48,49,50,51,52]){
      f.database.query("UPDATE workspace_schema_metadata SET schema_version=? WHERE schema_name='flaremail'").run(version);
      expect(await hasStagedRealSendStorage(f.env.DB)).toBe(false);
      await expect(f.preflight()).rejects.toMatchObject({status:503});
      expect((await getWorkspaceCapabilities(f.env)).drafts).toBe(true);
    }
    f.database.exec("UPDATE workspace_schema_metadata SET schema_version=53 WHERE schema_name='flaremail'");
    expect(await hasStagedRealSendStorage(f.env.DB)).toBe(true);
    await expect(f.preflight()).rejects.toMatchObject({status:503});
    f.database.exec("UPDATE workspace_schema_metadata SET schema_version=54 WHERE schema_name='flaremail'");
    await expect(f.preflight()).rejects.toMatchObject({status:503});
    f.database.exec("UPDATE workspace_schema_metadata SET schema_version=55 WHERE schema_name='flaremail'");
    await expect(f.preflight()).rejects.toMatchObject({status:503});
    f.database.exec("UPDATE workspace_schema_metadata SET schema_version=56 WHERE schema_name='flaremail'");
    await expect(f.preflight({operationId:'confirmed-v1.'+crypto.randomUUID()})).rejects.toMatchObject({status:400});
    const fakeEnv={...f.env,APP_ENV:'test',ALLOW_FAKE_SERVICES:'true',OUTBOUND_PROVIDER:'fake'} as CloudflareEnv;
    // Direct fake helper cannot claim on 55, even though safe ordinary
    // runtime reads, draft writes and typed selection now accept 55.
    const {to:_,cc:__,...fakePins}=f.pins;
    await expect(preflightSend(fakeEnv,f.actor,bytes({...fakePins,operationId:'confirmed-v1.'+crypto.randomUUID()}))).rejects.toMatchObject({status:409});
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
  });

  test('staged real send refuses role, stale snapshot, payload or exact preview tampering before claim',async()=>{
    for(const patch of [{to:[addr('attacker@example.test')]},{cc:[]},{bcc:[]},{revision:'0'.repeat(64)},
      {previewSha256:'f'.repeat(64)},{confirm:false},{operationId:'confirmed-v1.'+crypto.randomUUID()},
      {attachmentIds:['unapproved']}]){
      const f=await realSetup(false);
      await expect(f.confirm(patch)).rejects.toThrow();
      expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});expect(f.calls().providerCalls).toBe(0);
    }
    const f=await realSetup();
    f.poison();await expect(f.confirm()).rejects.toMatchObject({status:409});
    expect(f.count()).toEqual({claims:0,sent:0,drafts:1,attempts:0});
  });

  test('staged real send same request races have exactly one observed live grant, changed operation cannot consume again',async()=>{
    const f=await realSetup();
    const [a,b]=await Promise.all([f.confirm(),f.confirm()]);
    expect([a.grant,b.grant].filter(Boolean)).toHaveLength(1);
    expect(a.receipt.operationId).toBe(b.receipt.operationId);
    expect(a.receipt.requestSha256).toBe(b.receipt.requestSha256);
    expect((await f.receipt()).draftConsumed).toBe(true);
    expect(f.count()).toEqual({claims:1,sent:1,drafts:0,attempts:1});
    const other={operationId:'real-v1.'+crypto.randomUUID()};
    await expect(f.confirm(other)).rejects.toThrow();
    expect(f.count()).toEqual({claims:1,sent:1,drafts:0,attempts:1});
  });

  test('staged real send claim transport loss returns lookup-only unknown and never reconstructs grant',async()=>{
    const f=await realSetup();
    f.DB.afterCommit=()=>{throw Error('lost claim acknowledgement');};
    const result=await f.confirm();
    expect(result.grant).toBeNull();expect(result.receipt.outcome).toBe('unknown');
    expect((await f.receipt()).handoffObserved).toBe(false);
    expect((await f.confirm()).grant).toBeNull();
    expect(f.count()).toEqual({claims:1,sent:1,drafts:0,attempts:1});
    expect(f.calls().providerCalls).toBe(0);
    await expect(f.receipt('0'.repeat(64))).rejects.toMatchObject({status:409});
    await expect(f.receipt(undefined,{...a,userId:'foreign'})).rejects.toMatchObject({status:404});
    await expect(f.receipt(undefined,{...a,tokenHash:'wrong'})).rejects.toMatchObject({status:404});
    await expect(f.receipt(undefined,a,'confirmed-v1.'+crypto.randomUUID())).rejects.toMatchObject({status:400});
    await expect(f.receipt(undefined,a,undefined,'foreign')).rejects.toMatchObject({status:409});
  });

  test('staged real send lost reservation acknowledgement does not consume draft; exact or different operation cannot reclaim',async()=>{
    const f=await realSetup(true);
    const operationId='real-v1.'+crypto.randomUUID(),otherPreview=await f.preflight({operationId});
    const original=f.DB.prepare.bind(f.DB);
    f.DB.prepare=(sql:string)=>{
      const statement=original(sql);
      if(!sql.startsWith('INSERT INTO workspace_real_send_intents('))return statement;
      return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{await bound.run();throw Error('lost reservation ack');}};}} as unknown as D1PreparedStatement;
    };
    const result=await f.confirm();f.DB.prepare=original;
    expect(result.grant).toBeNull();expect(result.receipt).toMatchObject({draftConsumed:false,claimedAt:null,outcome:'unknown'});
    expect(f.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    expect((await f.confirm()).grant).toBeNull();expect(await f.receipt()).toEqual(result.receipt);
    await expect(f.preflight({operationId})).rejects.toMatchObject({status:409});
    await expect(f.confirm({operationId,previewSha256:otherPreview.previewSha256})).rejects.toThrow();
    expect(f.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    expect(()=>f.database.exec("UPDATE workspace_drafts SET subject='others'")).toThrow('real send draft reserved');
    expect(()=>f.database.exec("DELETE FROM workspace_drafts")).toThrow('real send draft reserved');
    expect(()=>f.database.exec("UPDATE workspace_attachments SET filename='changed.txt'")).toThrow('real send draft reserved');
  });

  test('staged real send failed atomic claim cannot be tried again even when no Sent or delivery attempt ever materialized',async()=>{
    const f=await realSetup(false);
    const operationId='real-v1.'+crypto.randomUUID(),otherPreview=await f.preflight({operationId});
    const original=f.DB.batch.bind(f.DB);f.DB.batch=async()=>{throw Error('claim never executed');};
    const result=await f.confirm();f.DB.batch=original;
    expect(result.grant).toBeNull();expect(result.receipt).toMatchObject({draftConsumed:false,claimedAt:null});
    expect(f.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    expect((await f.confirm()).grant).toBeNull();
    await expect(f.preflight({operationId})).rejects.toMatchObject({status:409});
    await expect(f.confirm({operationId,previewSha256:otherPreview.previewSha256})).rejects.toThrow();
    expect(f.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    expect(f.calls().providerCalls).toBe(0);
  });

  test('staged real handoff refuses postclaim identity ABA, changed sent payload, file bytes/version and schema, and cannot retry',async()=>{
    for(const mutate of [
      (f:Awaited<ReturnType<typeof realSetup>>)=>f.database.exec("UPDATE mail_addresses SET send_enabled=0 WHERE id='ada'; UPDATE mail_addresses SET send_enabled=1 WHERE id='ada'"),
      (f:Awaited<ReturnType<typeof realSetup>>)=>f.database.exec("UPDATE workspace_messages SET bcc_json='[]'"),
      (f:Awaited<ReturnType<typeof realSetup>>)=>{f.faults.stage='version';},
      (f:Awaited<ReturnType<typeof realSetup>>)=>f.database.exec("UPDATE workspace_attachments SET filename='other.txt'"),
      (f:Awaited<ReturnType<typeof realSetup>>)=>f.database.exec("UPDATE workspace_schema_metadata SET schema_version=52 WHERE schema_name='flaremail'"),
      (f:Awaited<ReturnType<typeof realSetup>>)=>f.database.exec("UPDATE workspace_sessions SET revoked_at='now'")
    ]){
      const f=await realSetup();
      const result=await f.confirm();mutate(f);
      expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
      expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
      expect(f.database.query('SELECT handoff_at FROM workspace_real_send_intents').get()).toEqual({handoff_at:null});
      expect(f.calls().providerCalls).toBe(0);
    }
  });

  test('staged real claim and handoff enforce exact storage gates inside write boundary, even if trigger removed late',async()=>{
    const f=await realSetup(false);
    f.DB.beforeBatch=()=>f.database.exec('DROP TRIGGER real_send_no_delete');
    const reserved=await f.confirm();
    expect(reserved.grant).toBeNull();expect(reserved.receipt.draftConsumed).toBe(false);
    expect(f.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    const h=await realSetup(false),result=await h.confirm();
    const prepare=h.DB.prepare.bind(h.DB);
    h.DB.prepare=(sql:string)=>{
      const statement=prepare(sql);
      if(!sql.startsWith('UPDATE workspace_real_send_intents SET handoff_at='))return statement;
      return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{
        h.database.exec('DROP TRIGGER real_send_single_attempt');return bound.run();
      }};}} as unknown as D1PreparedStatement;
    };
    expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
    expect(h.database.query('SELECT handoff_at FROM workspace_real_send_intents').get()).toEqual({handoff_at:null});
    expect(h.calls().providerCalls).toBe(0);
  });

  test('staged real handoff lost CAS acknowledgement burns grant; observed handoff never means accepted',async()=>{
    const f=await realSetup(false),result=await f.confirm();
    const prepare=f.DB.prepare.bind(f.DB);
    f.DB.prepare=(sql:string)=>{
      const statement=prepare(sql);
      if(!sql.startsWith('UPDATE workspace_real_send_intents SET handoff_at='))return statement;
      return {bind:(...args:unknown[])=>{const bound=statement.bind(...args);return {run:async()=>{await bound.run();throw Error('lost handoff ack');}};}} as unknown as D1PreparedStatement;
    };
    expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
    f.DB.prepare=prepare;
    expect(await takeStagedRealHandoff(result.grant!)).toBeNull();
    expect((await f.receipt()).handoffObserved).toBe(true);
    expect((await f.receipt()).outcome).toBe('unknown');
    expect((await f.confirm()).grant).toBeNull();
    expect(f.calls().providerCalls).toBe(0);
  });

  test('staged real claim atomic guard refuses same-time draft changes and preserves source on batch failure',async()=>{
    const f=await realSetup(false,true);
    f.DB.beforeBatch=()=>f.database.exec("UPDATE workspace_drafts SET bcc_json='[]'");
    const failed=await f.confirm();
    expect(failed.grant).toBeNull();expect(failed.receipt.draftConsumed).toBe(false);
    expect(f.count()).toEqual({claims:1,sent:0,drafts:1,attempts:0});
    expect(f.database.query("SELECT state FROM mail_body_objects WHERE entity_type='draft'").all()).toEqual([{state:'delete_pending'}]);
    expect(f.faults.deletes).toBe(0);
    const w=await realSetup(false,true);
    const result=await w.confirm();
    expect(w.database.query("SELECT entity_type,state FROM mail_body_objects").get()).toEqual({entity_type:'workspace_message',state:'active'});
    expect((await takeStagedRealHandoff(result.grant!))?.payloadSha256).toBe(w.preview.payloadSha256);
    expect(w.faults.deletes).toBe(0);
  });

  });

  test('confirmed send freezes complete roles, final signature and ordered verified bytes once', async () => {
    const { preview,input,gateway,confirm,receipt,count,database } = await sendSetup();
    expect(preview).toMatchObject({ text: 'Original\n\n-- Ada',bccCount: 1,replyTo: [addr('team@example.test','Team')] });
    expect(JSON.stringify(preview)).not.toMatch(/hidden|Secret|synthetic|outbound\//);
    expect(preview.previewSha256).toBe(sendDigest(preview,input.bcc));
    await expect(receipt()).rejects.toMatchObject({ code: 'SEND_UNCONFIRMED' });
    const result = await confirm();
    expect(result).toMatchObject({ outcome: 'accepted',simulation: true,messageId: 'same',retryAllowed: false });
    expect(await confirm()).toEqual(result);
    expect(await receipt()).toEqual(result);
    expect(JSON.stringify(result)).not.toMatch(/@|Original|hidden|Secret|synthetic|provider/i);
    expect(count()).toEqual({ claims: 1,sent: 1,drafts: 0,attempts: 1 });
    expect(gateway.sent).toHaveLength(1);
    expect(gateway.sent[0]).toMatchObject({ from: 'Ada <ada@example.test>',text: preview.text,
      to: ['Friend <friend@example.test>'],cc: ['copy@example.test'],bcc: ['Secret <hidden@example.test>'],
      replyTo: ['Team <team@example.test>'],headers: { 'Message-ID': preview.messageId,
        'In-Reply-To': '<parent@example.test>',References: preview.references } });
    expect(gateway.sent[0].attachments![0].bytes).toEqual(binary);
    expect(database.query('SELECT relation_type FROM workspace_attachments').get()).toEqual({ relation_type: 'message' });
    expect(database.query('SELECT reply_to_json,body FROM workspace_messages').get()).toEqual({
      reply_to_json: JSON.stringify(preview.replyTo),body: preview.text });
  });

  test('confirmed send rejects client overrides, malformed, opaque, stale and non-fake submissions', async () => {
    const { actor,env,input,count,confirm,preflight,gateway,database } = await sendSetup();
    for (const patch of [{ body: 'substitute' },{ confirm: false },{ bcc: [] },{ bcc: [addr('another@example.test')] },
      { ownerUserId: 'other' },{ target: sent },{ target: { ...target,domainId: 'wrong' } },
      { target: { ...target,addressId: 'team' } },{ attachmentIds: [] },{ attachmentRevision: 9 },
      { bodyRevision: 'other' },{ expectedUpdatedAt: 'old' },{ revision: 'a'.repeat(64) },{ previewSha256: 'b'.repeat(64) }]) {
      await expect(confirm(patch)).rejects.toThrow();
    }
    await expect(confirmSend(env,actor,bytes('{"confirm":true,'+JSON.stringify(input).slice(1)),gateway)).rejects.toThrow();
    for (const change of [{ APP_ENV: 'production' },{ OUTBOUND_PROVIDER: 'resend' },{ ALLOW_FAKE_SERVICES: 'false' }]) {
      await expect(confirmSend({ ...env,...change } as CloudflareEnv,actor,bytes(input),gateway))
        .rejects.toMatchObject({ code: 'SEND_UNAVAILABLE' });
    }
    await expect(preflight({ bcc: [] })).rejects.toThrow();
    database.exec("UPDATE workspace_drafts SET bcc_json='[broken'");
    await expect(preflight({ revision: (await selectComposition(env,a,bytes({ ownerUserId: a.userId,target }))).revision })).rejects.toThrow();
    expect(count()).toEqual({ claims: 0,sent: 0,drafts: 1,attempts: 0 });
    expect(gateway.sent).toHaveLength(0);
  });

  test('confirmed send only allows the original winning executor, even during a lost provider response', async () => {
    const { input,confirm,receipt,gateway,count,env,actor,database } = await sendSetup(false);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered=resolve; });
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release=resolve; });
    const original = gateway.send.bind(gateway);
    gateway.send = async payload => {
      const accepted = await original(payload);
      entered();
      await wait;
      return accepted;
    };
    const first = confirm();
    await started;
    expect((await confirm()).outcome).toBe('unknown');
    expect((await receipt()).outcome).toBe('unknown');
    await expect(confirm({ previewSha256: 'a'.repeat(64) })).rejects.toMatchObject({ status: 409 });
    await expect(confirm({ operationId: 'confirmed-v1.'+crypto.randomUUID() })).rejects.toThrow();
    await expect(confirmSend(env,actor,bytes(' '+JSON.stringify(input)),gateway)).rejects.toMatchObject({ status: 409 });
    await expect(receipt('a'.repeat(64))).rejects.toMatchObject({ status: 409 });
    await expect(sendWorkspaceMessage(env,actor,{ toEmail: 'x@example.test',body: 'changed',subject: 'new' },
      { requestId: input.operationId,gateway })).rejects.toMatchObject({ status: 409 });
    await expect(sendWorkspaceMessage(env,actor,{ draftId: 'same',toEmail: 'x@example.test',body: 'changed',subject: 'new' },
      { requestId: 'other',gateway })).rejects.toMatchObject({ code: 'DRAFT_NOT_FOUND' });
    await expect(retryWorkspaceMessageDelivery(env,actor,'same',{ gateway })).rejects.toMatchObject({ reason: 'confirmed_send' });
    release();
    expect(await first).toMatchObject({ outcome: 'accepted' });
    expect(count()).toEqual({ claims: 1,sent: 1,drafts: 0,attempts: 1 });
    database.exec("DELETE FROM workspace_messages; UPDATE workspace_confirmed_sends SET claimed_at='2001-01-01'");
    expect(() => database.exec("INSERT INTO workspace_drafts(id,user_id) VALUES('same','user-1')")).toThrow();
    expect((await confirm()).outcome).toBe('accepted');
    expect(gateway.sent).toHaveLength(1);
  });

  test('confirmed send races another key and a concurrent identical intent at the D1 boundary', async () => {
    for (const same of [true,false]) {
      const { confirm,preflight,gateway,count } = await sendSetup();
      const operationId = 'confirmed-v1.'+crypto.randomUUID();
      const { previewSha256 } = await preflight({ operationId });
      const results = await Promise.allSettled([confirm(),confirm(same?{}:{ operationId,previewSha256 })]);
      expect(results.filter(r => r.status==='fulfilled')).toHaveLength(same?2:1);
      expect(count()).toEqual({ claims: 1,sent: 1,drafts: 0,attempts: 1 });
      expect(gateway.sent).toHaveLength(1);
    }
  });

  test('confirmed send rejects same-time ABA, role, session, health, identity and current file races inside claim', async () => {
    for (const sql of ["UPDATE workspace_drafts SET body='changed';UPDATE workspace_drafts SET body='Original'",
      "UPDATE workspace_drafts SET deleted_at='now'","UPDATE workspace_drafts SET bcc_json='[]'",
      "UPDATE workspace_drafts SET in_reply_to=NULL","UPDATE workspace_owner SET user_id='other'",
      "UPDATE workspace_sessions SET revoked_at='now'","UPDATE workspace_sessions SET token_hash='other'",
      "UPDATE mail_addresses SET signature='changed'","UPDATE mail_addresses SET receive_enabled=0 WHERE id='team'",
      "UPDATE mail_domains SET enabled=0;UPDATE mail_domains SET enabled=1","UPDATE mail_domains SET resend_status='stale'",
      "UPDATE workspace_attachments SET filename='renamed.txt'","UPDATE workspace_attachments SET state='delete_pending'"]) {
      const { database,DB,confirm,count,gateway } = await sendSetup();
      DB.beforeBatch = () => database.exec(sql);
      await expect(confirm()).rejects.toThrow();
      expect(gateway.sent).toHaveLength(0);
      expect(count()).toEqual({ claims: 0,sent: 0,drafts: 1,attempts: 0 });
    }
  });

  test('confirmed send verifies attachment GET and stops after claim if the object, sender or session changes', async () => {
    for (const stage of ['digest','metadata','version','short','long','read']) {
      const { faults,confirm,count,gateway } = await sendSetup();
      faults.stage = stage;
      await expect(confirm()).rejects.toThrow();
      expect(gateway.sent).toHaveLength(0);
      expect(count()).toMatchObject({ claims: 0,drafts: 1 });
    }
    for (const stage of ['version','alias','body','revoke']) {
      const { faults,DB,database,confirm,gateway } = await sendSetup();
      DB.afterCommit = () => {
        DB.afterCommit=undefined;
        if (stage==='alias') database.exec("UPDATE mail_addresses SET receive_enabled=0 WHERE id='team'");
        if (stage==='version') faults.stage='version';
        if (stage==='body') database.exec("UPDATE workspace_messages SET body='changed'");
        if (stage==='revoke') database.exec("UPDATE workspace_sessions SET revoked_at='now'");
      };
      if (stage==='revoke') await expect(confirm()).rejects.toThrow();
      else expect((await confirm()).outcome).toBe('stopped');
      expect(database.query('SELECT outcome FROM workspace_confirmed_sends').get()).toEqual({ outcome: 'stopped' });
      expect(gateway.sent).toHaveLength(0);
    }
  });

  test('confirmed send keeps active staged bytes after lost D1 acknowledgements and never compensates', async () => {
    for (const step of ['rollback','claim','accept','receipt','put','expired']) {
      const { database,DB,confirm,receipt,faults,gateway,count,bucket } = await sendSetup(false,true);
      let batches = 0;
      DB.afterCommit = () => {
        batches++;
        if ((step==='claim' && batches===1) || (step==='accept' && batches===2)) throw Error('lost ack');
      };
      if (step==='put') faults.stage='put';
      if (step==='expired') DB.beforeBatch = () => database.exec("UPDATE mail_body_objects SET delete_after='2001-01-01'");
      if (step==='rollback') database.exec(`CREATE TRIGGER fail_attempt BEFORE INSERT ON workspace_delivery_attempts
        BEGIN SELECT RAISE(ABORT,'abort'); END`);
      if (step==='receipt') database.exec(`CREATE TRIGGER fail_acceptance BEFORE INSERT ON workspace_outbound_receipts
        BEGIN SELECT RAISE(ABORT,'abort'); END`);
      if (step==='rollback' || step==='put' || step==='expired') {
        await expect(confirm()).rejects.toThrow();
        await expect(receipt()).rejects.toMatchObject({ code: 'SEND_UNCONFIRMED' });
        expect(count()).toEqual({ claims: 0,sent: 0,drafts: 1,attempts: 0 });
        expect(database.query('SELECT state,entity_type FROM mail_body_objects WHERE delete_after IS NOT NULL').get())
          .toEqual({ state: 'delete_pending',entity_type: 'draft' });
      } else {
        const outcome = step==='accept'?'accepted':'unknown';
        expect((await confirm()).outcome).toBe(outcome);
        expect((await confirm()).outcome).toBe(outcome);
        expect((await receipt()).outcome).toBe(outcome);
        const row = database.query(`SELECT r2_key FROM mail_body_objects b JOIN workspace_messages m
          ON b.id=m.body_object_id WHERE b.state='active' AND b.entity_type='workspace_message'`).get() as { r2_key: string };
        expect(bucket.values.get(row.r2_key)?.length).toBeGreaterThan(280000);
        expect(count()).toEqual({ claims: 1,sent: 1,drafts: 0,attempts: 1 });
      }
      expect(faults.deletes).toBe(0);
      expect(gateway.sent).toHaveLength(step==='receipt' || step==='accept'?1:0);
    }
  });

  test('confirmed send never exposes provider text or retries unknown or rejected submissions', async () => {
    for (const kind of ['timeout','network_unknown','client_error','invalid_response'] as const) {
      const { confirm,receipt,actor,env } = await sendSetup(false);
      const gateway = new FakeOutboundGateway({ error: new OutboundGatewayError(kind,'Secret hidden@example.test',
        { remoteStatus: 422,retryable: false }) });
      const result = await confirm({},gateway);
      expect(result.outcome).toBe(kind==='client_error'?'rejected':'unknown');
      expect(await receipt()).toEqual(result);
      expect(JSON.stringify(result)).not.toMatch(/Secret|hidden/);
      expect(await confirm({},gateway)).toEqual(result);
      await expect(retryWorkspaceMessageDelivery(env,actor,'same',{ gateway })).rejects.toMatchObject({ reason: 'confirmed_send' });
      expect(gateway.sent).toHaveLength(1);
    }
  });

  test('confirmed send uses the native UTF-8 digest vector without NFC, JSON or CRLF changes', () => {
    const operationId = 'confirmed-v1.12345678-1234-4abc-8def-123456789abc';
    const result = sendDigest({ ownerUserId: 'owner',operationId,id: 'd1',addressId: 'a1',domainId: 'zone',
      revision: 'a'.repeat(64),identityRevision: 'b'.repeat(64),from: addr('ada@example.test','Ada'),
      to: [addr('to@example.test','李🙂')],cc: [],replyTo: [addr('team@example.test','Team')],
      subject: 'A/B',text: 'e\u0301\r\n内容\n\n署名',messageId: '<'+operationId+'@example.test>',inReplyTo: null,references: null,
      attachments: [{ id: 'f1',filename: '附件.bin',contentType: 'application/octet-stream',size: 2,
        sha256: hash(new Uint8Array([0,255])) }] },[addr('hidden@example.test')]);
    expect(result).toBe('787e617c9f97fc720ab9f519fa9a36f6bce363913ceda5356fa310e4859312e3');
  });

  test('confirmed send and a legacy draft send cannot both submit the same draft', async () => {
    const { confirm,gateway,actor,env,count } = await sendSetup(false);
    const legacy = new FakeOutboundGateway();
    const pair = await Promise.allSettled([confirm(),sendWorkspaceMessage(env,actor,
      { draftId: target.id,subject: 'Legacy',body: 'Original',toEmail: 'friend@example.test' },
      { gateway: legacy,requestId: 'old-web' })]);
    expect(pair.filter(v => v.status==='fulfilled')).toHaveLength(1);
    expect(gateway.sent.length+legacy.sent.length).toBe(1);
    expect(count()).toMatchObject({ drafts: 0,sent: 1,attempts: 1 });
  });

  test('confirmed send rejects missing provider acknowledgement and same-time identity ABA', async () => {
    const { confirm,database,gateway,receipt } = await sendSetup(false);
    database.exec("UPDATE mail_addresses SET signature='changed' WHERE id='ada';UPDATE mail_addresses SET signature='-- Ada' WHERE id='ada'");
    await expect(confirm()).rejects.toMatchObject({ status: 409 });
    expect(gateway.sent).toHaveLength(0);
    await expect(receipt()).rejects.toMatchObject({ status: 404 });
    const current = await sendSetup(false);
    const fake = new FakeOutboundGateway({ result: { status: 'submitted',remoteStatus: 202,providerMessageId: '' } });
    expect((await current.confirm({},fake)).outcome).toBe('unknown');
    expect((await current.receipt()).outcome).toBe('unknown');
    expect(fake.sent).toHaveLength(1);
  });
});
