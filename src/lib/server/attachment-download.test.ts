import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '$lib/server/attachment-integrity';
import { GET as RAW } from '../../routes/api/workspace/messages/[id]/raw/+server';
import { GET } from '../../routes/api/workspace/messages/[id]/attachments/[attachmentId]/+server';

class Statement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly db: Database, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.db.query(this.sql).get(...this.values) as T | null) ?? null; }
  async all<T>() { return { results: this.db.query(this.sql).all(...this.values) as T[] }; }
}

class Bucket {
  readonly objects = new Map<string, Uint8Array>();
  readonly reportedSizes = new Map<string, number>();
  readonly checksums = new Map<string, ArrayBuffer>();
  version = 'r2-version-1';
  reads = 0;
  duringRead?: () => void;
  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { key, version: this.version, size: bytes.byteLength } : null;
  }
  async get(key: string) {
    this.reads++;
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    const owned = bytes.slice();
    return { key, version: this.version, checksums: { sha256: this.checksums.get(key) }, size: this.reportedSizes.get(key) ?? owned.byteLength, body: new Blob([owned]).stream(), arrayBuffer: async () => { this.duringRead?.(); return owned.buffer; } } as unknown as R2ObjectBody;
  }
}

const fixture = async () => {
  const database = new Database(':memory:');
  database.exec(readFileSync(new URL('../../../schema.sql', import.meta.url), 'utf8'));
  database.query(`INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone)
    VALUES ('owner', 'owner@example.test', 'Owner', 'Owner', 'owner@example.test', '', '', 'UTC')`).run();
  database.query(`INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone)
    VALUES ('other', 'other@example.test', 'Other', 'Owner', 'other@example.test', '', '', 'UTC')`).run();
  database.query(`INSERT INTO email_messages (id, "from", "to", timestamp, raw_key, owner_user_id)
    VALUES ('mail-1', 'sender@example.test', 'owner@example.test', '2026-08-20T00:00:00Z', 'raw/mail-1', 'owner')`).run();
  const bytes = new TextEncoder().encode('first bytes');
  const second = new TextEncoder().encode('second bytes');
  const checksum = await sha256Hex(bytes);
  const secondChecksum = await sha256Hex(second);
  database.query(`INSERT INTO workspace_attachments
    (id, user_id, message_id, filename, size, r2_key, relation_type, state, sha256)
    VALUES ('attachment-1', 'owner', 'mail-1', '中文.txt', ?, 'inbound/2026-08-20/mail-1/attachments/attachment-1/file', 'inbound', 'ready', ?)`)
    .run(bytes.byteLength, checksum);
  database.query(`INSERT INTO workspace_attachments
    (id, user_id, message_id, filename, size, r2_key, relation_type, state, sha256)
    VALUES ('attachment-2', 'owner', 'mail-1', '中文.txt', ?, 'inbound/2026-08-20/mail-1/attachments/attachment-2/file', 'inbound', 'ready', ?)`)
    .run(second.byteLength, secondChecksum);
  database.query(`INSERT INTO workspace_attachments
    (id, user_id, message_id, filename, size, r2_key, relation_type, state)
    VALUES ('attachment-legacy', 'owner', 'mail-1', 'legacy.txt', 6, 'inbound/2026-08-20/mail-1/attachments/attachment-legacy/file', 'inbound', 'ready')`).run();
  database.query(`INSERT INTO workspace_attachments
    (id, user_id, message_id, filename, size, r2_key, relation_type, state)
    VALUES ('attachment-truncated', 'owner', 'mail-1', 'truncated.txt', 7, 'inbound/2026-08-20/mail-1/attachments/attachment-truncated/file', 'inbound', 'ready')`).run();
  const bucket = new Bucket();
  bucket.objects.set('inbound/2026-08-20/mail-1/attachments/attachment-1/file', bytes);
  bucket.objects.set('inbound/2026-08-20/mail-1/attachments/attachment-2/file', second);
  bucket.objects.set('inbound/2026-08-20/mail-1/attachments/attachment-legacy/file', new TextEncoder().encode('legacy'));
  bucket.objects.set('inbound/2026-08-20/mail-1/attachments/attachment-truncated/file', new TextEncoder().encode('short'));
  bucket.reportedSizes.set('inbound/2026-08-20/mail-1/attachments/attachment-truncated/file', 7);
  const env = { DB: { prepare: (sql: string) => new Statement(database, sql) as unknown as D1PreparedStatement }, BUCKET: bucket };
  const event = (userId: string | null, attachmentId: string, query = '', id = 'email:mail-1') => ({
    platform: { env },
    params: { id, attachmentId },
    locals: { workspaceSession: userId ? { userId, storage: 'd1' } : null },
    request: new Request(`https://mail.example.test/api/workspace/messages/${encodeURIComponent(id)}/${attachmentId ? 'attachments/' + attachmentId : 'raw'}?${query}`, { headers: { 'X-Request-ID': 'attachment-test' } }),
    url: new URL(`https://mail.example.test/api/workspace/messages/${encodeURIComponent(id)}/${attachmentId ? 'attachments/' + attachmentId : 'raw'}?${query}`)
  }) as never;
  return { database, bucket, event };
};

describe('inbound attachment download integrity', () => {
  test('returns verified bytes with safe Chinese filename and separates same-name objects', async () => {
    const { event } = await fixture();
    const first = await GET(event('owner', 'attachment-1'));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('first bytes');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    expect(first.headers.get('content-disposition')).toContain("filename*=UTF-8''");
    const second = await GET(event('owner', 'attachment-2'));
    expect(await second.text()).toBe('second bytes');
  });

  test('rejects checksum and size corruption, while allowing legacy rows with a degraded log path', async () => {
    const test = await fixture();
    test.bucket.objects.set('inbound/2026-08-20/mail-1/attachments/attachment-1/file', new TextEncoder().encode('corrupt!!!!'));
    const mismatch = await GET(test.event('owner', 'attachment-1'));
    expect(mismatch.status).toBe(409);
    expect((await mismatch.json()) as Record<string, unknown>).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_CHECKSUM_MISMATCH' } });

    test.database.query(`UPDATE workspace_attachments SET size = 99 WHERE id = 'attachment-2'`).run();
    const size = await GET(test.event('owner', 'attachment-2'));
    expect(size.status).toBe(409);
    expect((await size.json()) as Record<string, unknown>).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_SIZE_MISMATCH' } });

    const legacy = await GET(test.event('owner', 'attachment-legacy'));
    expect(legacy.status).toBe(200);
    expect(await legacy.text()).toBe('legacy');

    const truncated = await GET(test.event('owner', 'attachment-truncated'));
    expect(truncated.status).toBe(409);
    expect((await truncated.json()) as Record<string, unknown>).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_SIZE_MISMATCH' } });
  });

  test('returns distinct safe errors for missing objects, non-owner, and forged IDs', async () => {
    const test = await fixture();
    test.bucket.objects.delete('inbound/2026-08-20/mail-1/attachments/attachment-1/file');
    const missing = await GET(test.event('owner', 'attachment-1'));
    expect(missing.status).toBe(404);
    expect((await missing.json()) as Record<string, unknown>).toMatchObject({ ok: false, error: { code: 'ATTACHMENT_OBJECT_NOT_FOUND' } });
    const nonOwner = await GET(test.event('other', 'attachment-2'));
    expect(nonOwner.status).toBe(404);
    const forged = await GET(test.event('owner', 'forged-attachment-id'));
    expect(forged.status).toBe(404);
  });
});

describe('typed mail exports', () => {
  const inbound = 'entityKind=inbound&folder=inbox';
  const sent = 'entityKind=message&folder=sent';
  const rawKey = 'inbound/2026-08-20/mail-1/message.eml';
  const rawBytes = new TextEncoder().encode('Subject: private subject\r\n\r\nprivate body');
  const outboundId = '10000000-0000-4000-8000-000000000001';
  const outboundKey = `outbound/v1/2026-08-20/${outboundId}/20000000-0000-4000-8000-000000000002.bin`;

  async function setup() {
    const { database, bucket, event } = await fixture();
    const digest = await crypto.subtle.digest('SHA-256', rawBytes);
    const outbound = new TextEncoder().encode('sent content');
    database.query('UPDATE email_messages SET raw_key = ?, raw_size = ?, dedupe_key = ?')
      .run(rawKey, rawBytes.byteLength, `sha256:${Buffer.from(digest).toString('base64url')}:to:owner@example.test`);
    bucket.objects.set(rawKey, rawBytes);
    bucket.objects.set(outboundKey, outbound);
    database.exec(`INSERT INTO workspace_messages
      (id, user_id, folder, from_name, from_email, to_name, to_email, sent_at, body)
      VALUES ('mail-1', 'owner', 'sent', '', '', '', '', '2026-08-20', 'private text');
      INSERT INTO workspace_drafts (id, user_id, body) VALUES ('mail-1', 'owner', 'private draft')`);
    database.query(`INSERT INTO workspace_attachments
      (id, user_id, message_id, filename, size, r2_key, relation_type, state, sha256)
      VALUES (?, 'owner', 'mail-1', 'test.bin', ?, ?, 'message', 'ready', ?)`)
      .run(outboundId, outbound.byteLength, outboundKey, await sha256Hex(outbound));
    const raw = (query = inbound) => RAW(event('owner', '', query));
    const file = (query = inbound) => GET(event('owner', 'attachment-1', query));
    const outgoing = (query = sent) => GET(event('owner', outboundId, query, 'mail-1'));
    return { database, bucket, event, raw, file, outgoing, digest };
  }

  test('authenticates all routes and scopes the same internal ID before fetching bytes', async () => {
    const { event, bucket, file, raw, outgoing } = await setup();
    for (const owner of [null, 'other']) {
      const expected = owner ? 404 : 401;
      expect((await GET(event(owner, 'attachment-1', inbound))).status).toBe(expected);
      expect((await GET(event(owner, outboundId, sent, 'mail-1'))).status).toBe(expected);
      expect((await RAW(event(owner, '', inbound))).status).toBe(expected);
    }
    for (const query of ['', inbound]) expect((await GET(event('owner', outboundId, query))).status).toBe(404);
    for (const query of ['', sent]) expect((await GET(event('owner', 'attachment-1', query, 'mail-1'))).status).toBe(404);
    expect((await outgoing('entityKind=message&folder=inbox')).status).toBe(404);
    expect(bucket.reads).toBe(0);
    expect(await (await file()).text()).toBe('first bytes');
    expect(await (await outgoing()).text()).toBe('sent content');
    expect(await (await raw()).text()).toBe(new TextDecoder().decode(rawBytes));
  });

  test('does not downgrade partial, repeated, mixed CID, draft or trash selectors', async () => {
    const { bucket, file, raw } = await setup();
    for (const query of ['entityKind=inbound', 'folder=inbox', 'trash=1&folder=inbox', 'owner=owner',
      'entityKind=draft&folder=drafts', inbound + '&folder=inbox', inbound + '&cid_session=a', inbound + '&inline=1']) {
      expect((await file(query)).status).toBe(400);
      expect((await raw(query)).status).toBe(400);
    }
    expect((await raw(sent)).status).toBe(400);
    expect(bucket.reads).toBe(0);
  });

  test('limits missing-digest compatibility to historical Web inbound files', async () => {
    const { database, event, bucket, digest, raw, outgoing } = await setup();
    database.exec("UPDATE email_messages SET dedupe_key = 'rfc:synthetic'; UPDATE workspace_attachments SET sha256 = NULL");
    expect((await GET(event('owner', 'attachment-legacy', inbound))).status).toBe(409);
    expect((await outgoing('')).status).toBe(409);
    expect((await outgoing()).status).toBe(409);
    expect((await raw()).status).toBe(409);
    const legacy = await raw('');
    expect(legacy.status).toBe(200);
    expect(legacy.headers.has('content-digest')).toBe(false);
    bucket.checksums.set(rawKey, digest);
    const native = await raw();
    expect(native.status).toBe(200);
    expect(native.headers.get('content-digest')).toBe(`sha-256=:${Buffer.from(digest).toString('base64')}:`);
    bucket.objects.set(rawKey, new Uint8Array(rawBytes.byteLength));
    for (const query of [inbound, '']) expect((await raw(query)).status).toBe(409);
  });

  test('rejects malformed SHA-256 dedupe tokens even with a matching R2 checksum', async () => {
    const { database, raw, bucket, digest } = await setup();
    bucket.checksums.set(rawKey, digest);
    const valid = Buffer.from(digest).toString('base64url');
    for (const key of [`sha256:${valid}X:to:owner`, `sha256:${valid}`, `sha256:${valid}:to:`, `SHA256:${valid}:to:owner`]) {
      database.query('UPDATE email_messages SET dedupe_key = ?').run(key);
      expect((await raw()).status).toBe(409);
      expect((await raw('')).status).toBe(409);
    }
  });

  test('fails closed on disagreeing digests, missing objects and incorrect byte lengths', async () => {
    const { raw, bucket } = await setup();
    bucket.checksums.set(rawKey, new ArrayBuffer(32));
    expect((await raw()).status).toBe(409);
    bucket.checksums.clear();
    bucket.objects.set(rawKey, new Uint8Array(rawBytes.byteLength));
    expect((await raw()).status).toBe(409);
    bucket.objects.set(rawKey, rawBytes.slice(0, 4));
    expect((await raw()).status).toBe(409);
    bucket.reportedSizes.set(rawKey, rawBytes.byteLength);
    expect((await raw()).status).toBe(409);
    bucket.objects.delete(rawKey);
    expect((await raw()).status).toBe(404);
  });

  test('rejects wrong namespaces, duplicate pointers, draft attachments and excessive sizes before R2', async () => {
    const { database, bucket, raw, file, outgoing } = await setup();
    database.exec(`UPDATE workspace_attachments SET size = 15728641 WHERE relation_type = 'inbound';
      UPDATE workspace_attachments SET size = 8388609 WHERE relation_type = 'message';
      UPDATE email_messages SET raw_size = 26214401`);
    for (const get of [raw, file, outgoing]) expect((await get()).status).toBe(413);
    database.exec(`UPDATE workspace_attachments SET relation_type = 'draft' WHERE relation_type = 'message';
      INSERT INTO workspace_attachments (id, user_id, message_id, filename, r2_key)
        SELECT 'duplicate', 'other', 'other', '', r2_key FROM workspace_attachments WHERE id = 'attachment-1';
      INSERT INTO email_messages (id, "from", "to", "timestamp", raw_key, owner_user_id)
        SELECT 'other', '', '', '', raw_key, 'other' FROM email_messages`);
    for (const get of [raw, file, outgoing]) expect((await get()).status).toBe(404);
    database.exec(`UPDATE email_messages SET raw_key = 'inbound/2026-08-20/foreign/message.eml' WHERE id = 'mail-1';
      UPDATE workspace_attachments SET r2_key = 'inbound/2026-08-20/mail-1/attachments/other/file' WHERE id = 'attachment-1'`);
    for (const get of [raw, file]) expect((await get()).status).toBe(404);
    expect(bucket.reads).toBe(0);
  });

  test('rejects aliases even when damaged rows have a NULL primary key', async () => {
    const { database, bucket, raw, file } = await setup();
    database.exec(`INSERT INTO workspace_attachments (id, user_id, message_id, filename, r2_key)
        SELECT NULL, 'other', 'other', '', r2_key FROM workspace_attachments WHERE id = 'attachment-1';
      INSERT INTO email_messages (id, "from", "to", "timestamp", raw_key, owner_user_id)
        SELECT NULL, '', '', '', raw_key, NULL FROM email_messages`);
    expect((await raw()).status).toBe(404);
    expect((await file()).status).toBe(404);
    expect(bucket.reads).toBe(0);
  });

  test('discards a raw read if the RFC dedupe key changes without a digest change', async () => {
    const { database, bucket, raw, digest } = await setup();
    database.exec("UPDATE email_messages SET dedupe_key = 'rfc:old'");
    bucket.checksums.set(rawKey, digest);
    bucket.duringRead = () => database.exec("UPDATE email_messages SET dedupe_key = 'rfc:new'");
    const response = await raw();
    expect(response.status).toBe(404);
    expect(await response.text()).not.toMatch(/rfc:|private/u);
  });

  for (const field of ['quarantined_at', 'deleted_at']) {
    test('blocks inbound raw and file exports before or during ' + field, async () => {
      const { database, bucket, raw, file } = await setup();
      bucket.duringRead = () => database.exec(`INSERT INTO workspace_email_states (id, user_id, email_message_id, ${field})
        VALUES ('state', 'owner', 'mail-1', 'changed')`);
      for (const get of [raw, file]) {
        database.exec('DELETE FROM workspace_email_states');
        expect((await get()).status).toBe(404);
        expect((await get('')).status).toBe(404);
      }
      expect(bucket.reads).toBe(2);
    });
  }

  for (const [resource, sql] of [
    ['raw', "UPDATE email_messages SET owner_user_id = 'other'"],
    ['raw', "UPDATE email_messages SET raw_key = 'inbound/2025-08-20/mail-1/message.eml'"],
    ['raw', "UPDATE email_messages SET dedupe_key = 'rfc:changed'"],
    ['raw', "UPDATE email_messages SET dedupe_key = replace(dedupe_key, ':to:', 'X:to:')"],
    ['file', "UPDATE workspace_attachments SET state = 'delete_pending'"],
    ['file', "UPDATE workspace_attachments SET updated_at = 'new'"],
    ['file', "UPDATE workspace_attachments SET sha256 = 'changed'"],
    ['file', "UPDATE workspace_attachments SET r2_key = 'replaced' WHERE id = 'attachment-1'"],
    ['file', "UPDATE workspace_attachments SET user_id = 'other'"],
    ['outgoing', "UPDATE workspace_messages SET deleted_at = 'gone'"],
    ['outgoing', "UPDATE workspace_messages SET updated_at = 'changed'"],
    ['outgoing', "UPDATE workspace_messages SET folder = 'inbox'"],
    ['outgoing', "UPDATE workspace_attachments SET relation_type = 'draft'"]
  ] as const) {
    test('discards bytes after concurrent ' + sql, async () => {
      const fixture = await setup();
      fixture.bucket.duringRead = () => fixture.database.exec(sql);
      const response = await fixture[resource]();
      expect(fixture.bucket.reads).toBe(1);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toMatch(/private|sent content|first bytes|inbound\/|outbound\//u);
    });
  }

  test('discards a replaced R2 version and redacts provider exceptions', async () => {
    const { bucket, raw, outgoing, file } = await setup();
    bucket.duringRead = () => { bucket.version += '-new'; };
    for (const get of [raw, file, outgoing]) expect((await get()).status).toBe(409);
    bucket.duringRead = () => { throw new Error('credential private subject provider'); };
    const response = await raw();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/credential|private|provider|message\.eml/u);
  });
});
