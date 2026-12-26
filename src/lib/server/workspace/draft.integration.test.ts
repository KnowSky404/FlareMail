import { createHash } from 'node:crypto';
import { readDraftText, patchDraftText, lookupDraftText, requireTextSchema } from './draft-text';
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
  async run() { return this.runSync(); }
  runSync() { const results = this.db.query(this.sql).all(...this.values); return { success: true, results, meta: { changes: Number((this.db.query('SELECT changes() AS changes').get() as { changes: number }).changes) } }; }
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
  async put(key: string, value?: Uint8Array) { this.objects.add(key); if (value) this.values.set(key, new Uint8Array(value)); return { size: value?.byteLength }; }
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
    expect(database.query('SELECT state FROM mail_body_objects').get()).toEqual({ state: 'delete_pending' });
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
