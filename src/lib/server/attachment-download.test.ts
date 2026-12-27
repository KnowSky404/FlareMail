import { GET as V4 } from '../../routes/api/workspace/messages/[id]/attachments/[attachmentId]/export/v4/+server';
import { hashSessionToken } from './auth/token';
import { GET as V3 } from '../../routes/api/workspace/messages/[id]/attachments/[attachmentId]/export/v3/+server';
import { GET as DETAIL } from '../../routes/api/workspace/messages/[id]/detail/+server';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '$lib/server/attachment-integrity';
import { GET as EXPORT } from '../../routes/api/workspace/messages/[id]/attachments/[attachmentId]/export/+server';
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
  duringHead?: () => void;
  duringStream?: () => void;
  overrideStream?: () => ReadableStream<Uint8Array>;
  customMetadata?: Record<string, string>;
  httpMetadata?: { contentType: string };
  async head(key: string) {
    this.duringHead?.();
    const bytes = this.objects.get(key);
    return bytes ? { key, version: this.version, size: this.reportedSizes.get(key) ?? bytes.byteLength,
      checksums: { sha256: this.checksums.get(key) }, httpMetadata: this.httpMetadata, customMetadata: this.customMetadata } : null;
  }
  async get(key: string) {
    this.reads++;
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    const owned = bytes.slice();
    const body = this.overrideStream?.() ?? new ReadableStream<Uint8Array>({ pull: controller => {
      this.duringStream?.();
      if (owned.byteLength) controller.enqueue(owned);
      controller.close();
    } });
    return { key, version: this.version, httpMetadata: this.httpMetadata, customMetadata: this.customMetadata, checksums: { sha256: this.checksums.get(key) }, size: this.reportedSizes.get(key) ?? owned.byteLength, body, arrayBuffer: async () => { this.duringRead?.(); return owned.buffer; } } as unknown as R2ObjectBody;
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

  describe('pinned attachment export v2', () => {
    const key = 'inbound/2026-08-20/mail-1/attachments/attachment-1/file';
    const hex = '0'.repeat(64);
    type Selection = { exportRevision: string; sha256: string };
    const pins = (file: Selection) => ({ 'x-attachment-revision': file.exportRevision, 'x-attachment-sha256': file.sha256 });
    const fixture = async () => {
      const { database, bucket, event } = await setup();
      database.exec(`INSERT INTO workspace_owner VALUES(1,'owner');
        UPDATE workspace_attachments SET updated_at = created_at`);
      function request(query: string, headers: Record<string, string> = {}, owner: string | null = 'owner',
        file = 'attachment-1', id = 'email:mail-1') {
        const e = event(owner, file, query, id);
        for (const [name, value] of Object.entries(headers)) (e as { request: Request }).request.headers.set(name, value);
        return e;
      }
      const get = (mode: string, headers: Record<string, string> = {}, sentFile = false) =>
        EXPORT(request((sentFile ? sent : inbound) + '&mode=' + mode, headers, 'owner',
          sentFile ? outboundId : 'attachment-1', sentFile ? 'mail-1' : 'email:mail-1'));
      const select = async (sentFile = false) => {
        const response = await get('metadata', {}, sentFile);
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toMatch(/inbound\/|outbound\/|r2-version|private text|private draft|first bytes|sent content/u);
        return JSON.parse(text).data as Selection;
      };
      const download = (file: Selection, sentFile = false) => get('download', pins(file), sentFile);
      return { bucket, database, get, select, download, request };
    };

    test('pins both sources, including the expected inbound digest, before reading content once', async () => {
      const { bucket, select, download } = await fixture();
      const file = await select();
      const outgoing = await select(true);
      expect(bucket.reads).toBe(0);
      expect(file).toMatchObject({ version: 2, ownerUserId: 'owner', id: 'email:mail-1', folder: 'inbox', entityKind: 'inbound',
        attachmentId: 'attachment-1', filename: '中文.txt', sha256: await sha256Hex(bucket.objects.get(key)!) });
      expect(file.exportRevision).toMatch(/^v2\.[a-f0-9]{64}$/u);
      expect(await select()).toEqual(file);
      expect((await download(file, true)).status).toBe(409);
      expect((await download({ ...outgoing, sha256: file.sha256 })).status).toBe(409);
      expect(bucket.reads).toBe(0);
      for (const [selection, sentFile, expected] of [[file, false, 'first bytes'], [outgoing, true, 'sent content']] as const) {
        const response = await download(selection, sentFile);
        expect(response.status).toBe(200);
        expect(response.headers.get('x-attachment-revision')).toBe(selection.exportRevision);
        expect(response.headers.get('content-digest')).toBe('sha-256=:' + Buffer.from(selection.sha256, 'hex').toString('base64') + ':');
        expect(response.headers.get('content-disposition')).toStartWith('attachment;');
        expect(await response.text()).toBe(expected);
      }
      expect(bucket.reads).toBe(2);
    });

    test('rejects missing, duplicate, downgraded, foreign and mixed requests', async () => {
      const { bucket, select, request, get } = await fixture();
      const file = await select();
      const metadata = inbound + '&mode=metadata';
      for (const owner of [null, 'other']) expect((await EXPORT(request(metadata, {}, owner))).status).toBe(owner ? 404 : 401);
      for (const query of ['', inbound, metadata + '&mode=download', metadata + '&cid_session=x', metadata + '&inline=1',
        'entityKind=draft&folder=drafts&mode=metadata', 'trash=1&folder=inbox&mode=metadata', inbound + '&mode=unknown']) {
        expect((await EXPORT(request(query))).status).toBe(400);
      }
      const malformed: Record<string, string>[] = [{}, { 'x-attachment-revision': file.exportRevision }, { 'x-attachment-sha256': file.sha256 },
        { ...pins(file), 'x-attachment-sha256': 'A'.repeat(64) }, { ...pins(file), 'x-attachment-revision': 'v1.' + hex },
        { ...pins(file), range: 'bytes=0-1' }, { ...pins(file), 'x-attachment-revision': file.exportRevision + ',x' }];
      for (const headers of malformed) {
        expect((await get('download', headers)).status).toBe(400);
      }
      expect((await get('metadata', pins(file))).status).toBe(400);
      expect((await get('download', { ...pins(file), 'x-attachment-sha256': hex })).status).toBe(409);
      expect((await GET(request(inbound, pins(file)))).status).toBe(400);
      expect(bucket.reads).toBe(0);
    });

    test.each([
      "UPDATE workspace_attachments SET filename='changed.png'",
      "UPDATE workspace_attachments SET content_id='changed'",
      "UPDATE workspace_attachments SET disposition='inline', inline=1",
      "UPDATE workspace_attachments SET content_type='image/png'",
      "UPDATE workspace_attachments SET updated_at='2026-02-01T00:00:00Z'",
      "UPDATE workspace_attachments SET sha256=NULL",
      "UPDATE workspace_attachments SET updated_at=''",
      "UPDATE email_messages SET body_object_id='changed'",
      "INSERT INTO workspace_email_states (id,user_id,email_message_id) VALUES('s','owner','mail-1')"
    ])('refuses stale selection before GET after %s', async sql => {
      const { bucket, database, select, download } = await fixture();
      const file = await select();
      database.exec(sql);
      expect((await download(file)).status).toBe(409);
      expect(bucket.reads).toBe(0);
    });

    test('never accepts a raw MIME object as a same-ID inbound attachment', async () => {
      const { database, bucket, request, select } = await fixture();
      const file = await select();
      database.query(`UPDATE workspace_attachments SET id='mail-1', r2_key=?, size=?, sha256=?,
        content_type='message/rfc822' WHERE id='attachment-1'`).run(rawKey, rawBytes.length, await sha256Hex(rawBytes));
      bucket.customMetadata = { messageId: 'mail-1' };
      let heads = 0;
      bucket.duringHead = () => { heads++; };
      for (const mode of ['metadata', 'download']) {
        const response = await EXPORT(request(inbound + '&mode=' + mode, mode === 'metadata' ? {} : {
          ...pins(file), 'x-attachment-sha256': await sha256Hex(rawBytes)
        }, 'owner', 'mail-1'));
        expect(response.status).toBe(404);
      }
      expect(heads).toBe(0);
      expect(bucket.reads).toBe(0);
    });

    test('rejects selection-time and in-flight version changes even with identical bytes', async () => {
      const { database, bucket, select, download, get } = await fixture();
      const file = await select(true);
      database.exec("UPDATE workspace_attachments SET filename='renamed.txt' WHERE relation_type='message'");
      expect((await download(file, true)).status).toBe(409);
      const renamed = await select(true);
      expect(renamed.sha256).toBe(file.sha256);
      expect(renamed.exportRevision).not.toBe(file.exportRevision);
      bucket.version = 'replaced';
      expect((await download(renamed, true)).status).toBe(409);
      expect(bucket.reads).toBe(0);
      const current = await select(true);
      bucket.duringStream = () => { bucket.version = 'rotated'; };
      expect((await download(current, true)).status).toBe(409);
      bucket.duringHead = () => database.exec("UPDATE workspace_attachments SET filename='late.txt'");
      expect((await get('metadata')).status).toBe(409);
    });

    test.each([
      "UPDATE workspace_owner SET user_id='other'",
      "UPDATE workspace_attachments SET user_id='other'",
      "UPDATE email_messages SET owner_user_id='other'",
      "UPDATE workspace_attachments SET state='delete_pending'",
      "UPDATE workspace_attachments SET relation_type='draft'",
      "UPDATE workspace_attachments SET r2_key='wrong' WHERE id='attachment-1'",
      "INSERT INTO workspace_email_states(id,user_id,email_message_id,deleted_at) VALUES('s','owner','mail-1','deleted')",
      "INSERT INTO workspace_email_states(id,user_id,email_message_id,quarantined_at) VALUES('s','owner','mail-1','hold')",
      "INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key) SELECT NULL,'other','other','',r2_key FROM workspace_attachments WHERE id='attachment-1'"
    ])('returns no bytes after concurrent %s', async sql => {
      const { database, bucket, select, download, get } = await fixture();
      const file = await select();
      bucket.duringStream = () => database.exec(sql);
      const response = await download(file);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('first bytes');
      expect(response.headers.has('x-attachment-revision')).toBe(false);
      expect((await get('metadata')).status).toBe(404);
      expect(bucket.reads).toBe(1);
    });

    test('rejects unknown object versions, conflicting checksums, unsafe names and excessive files before GET', async () => {
      const { database, bucket, get } = await fixture();
      bucket.version = '';
      expect((await get('metadata')).status).toBe(409);
      bucket.version = 'ok';
      bucket.checksums.set(key, new ArrayBuffer(32));
      expect((await get('metadata')).status).toBe(409);
      bucket.checksums.clear();
      bucket.customMetadata = { attachmentId: 'not-my-file' };
      expect((await get('metadata')).status).toBe(409);
      bucket.customMetadata = undefined;
      database.exec("UPDATE workspace_attachments SET filename='../evil.txt'");
      expect((await get('metadata')).status).toBe(409);
      database.exec("UPDATE workspace_attachments SET size=15728641 WHERE relation_type='inbound'; UPDATE workspace_attachments SET size=8388609 WHERE relation_type='message'");
      for (const sentFile of [true,false]) expect((await get('metadata', {}, sentFile)).status).toBe(413);
      expect(bucket.reads).toBe(0);
    });

    test('refuses a different version on GET and a failed final HEAD', async () => {
      const { bucket, select, download } = await fixture();
      const file = await select();
      const originalGet = bucket.get.bind(bucket);
      bucket.get = async key => {
        bucket.version = 'v-other';
        return originalGet(key);
      };
      expect((await download(file)).status).toBe(409);
      const fresh = await select();
      bucket.duringStream = () => { bucket.duringHead = () => { throw new Error('private provider'); }; };
      const response = await download(fresh);
      expect(response.status).toBe(503);
      expect(await response.text()).not.toMatch(/private|provider|first bytes/u);
    });

    test('rejects short, long, corrupted and interrupted streams without unverified output', async () => {
      const { bucket, select, download } = await fixture();
      const file = await select();
      for (const data of ['first byte', 'first bytes!', 'wrong bytes', null]) {
        bucket.overrideStream = () => new ReadableStream({ start(controller) {
          if (data === null) controller.error(new Error('private provider credential'));
          else { controller.enqueue(new TextEncoder().encode(data)); controller.close(); }
        } });
        const response = await download(file);
        expect(response.status).toBe(data === null ? 503 : 409);
        expect(response.headers.has('content-digest')).toBe(false);
        expect(await response.text()).not.toMatch(/private|provider|credential|bytes|first byte/u);
      }
    });

    test.each([0, 15 * 1024 * 1024])('supports a verified file of %d bytes with one body read', async size => {
      const { database, bucket, select, download } = await fixture();
      const bytes = new Uint8Array(size);
      bucket.objects.set(key, bytes);
      database.query("UPDATE workspace_attachments SET size=?, sha256=? WHERE id='attachment-1'").run(size, await sha256Hex(bytes));
      const response = await download(await select());
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBe(size);
      expect(bucket.reads).toBe(1);
    });
  });
});

describe('active Inbox attachment v3', () => {
  type Metadata = { version: number; inboxRevision: string; exportRevision: string; sha256: string };
  type Detail = { inboxScope: { messageRevision: string }; attachments: { id: string; inboxRevision: string }[] };
  const query = 'entityKind=inbound&folder=inbox&mode=';
  const key = 'inbound/2026-08-20/mail-1/attachments/attachment-1/file';
  const archive = "UPDATE workspace_email_states SET archived_at='now'";
  async function inbox() {
    const { database, bucket, event } = await fixture();
    database.exec(`INSERT INTO workspace_owner VALUES(1,'owner');
      INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at)
        VALUES ('current','owner','synthetic','2999-01-01T00:00:00Z');
      INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES ('domain','owner','example.test','zone','fake');
      INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,receive_enabled,routing_state)
        VALUES ('addr','owner','domain','owner@example.test','owner',1,'active'),
               ('other-addr','owner','domain','alias@example.test','alias',1,'active');
      UPDATE email_messages SET mail_domain_id='domain',mail_address_id='addr',recipient_status='managed';
      INSERT INTO workspace_email_states(id,user_id,email_message_id) VALUES ('state','owner','mail-1');
      UPDATE workspace_attachments SET updated_at=created_at,content_type='text/plain'`);
    const request = (params: string, headers: Record<string, string> = {}, owner: string | null = 'owner',
      attachment = 'attachment-1', id = 'email:mail-1') => {
      const e = event(owner, attachment, params, id);
      if (owner) (e as { locals: { workspaceSession: { id: string } } }).locals.workspaceSession.id = 'current';
      for (const [name, value] of Object.entries(headers)) (e as { request: Request }).request.headers.set(name, value);
      return e;
    };
    const detail = (params = 'attachmentScope=inbox-v3') => DETAIL(request(params));
    const select = async () => {
      const result = await detail();
      expect(result.status).toBe(200);
      const data = (await result.json() as { data: { detail: Detail } }).data.detail;
      const file = data.attachments.find(f => f.id === 'attachment-1')!;
      return { data, headers: { 'x-inbox-revision': file.inboxRevision as string } };
    };
    const meta = (headers: Record<string, string>) => V3(request(query + 'metadata', headers));
    const read = (headers: Record<string, string>) => V3(request(query + 'download', headers));
    const check = async () => {
      const { data, headers } = await select();
      const response = await meta(headers);
      expect(response.status).toBe(200);
      const file = (await response.json() as { data: Metadata }).data;
      return { data, file, headers, pins: { ...headers,
        'x-attachment-revision': file.exportRevision as string, 'x-attachment-sha256': file.sha256 as string } };
    };
    return { database, bucket, request, detail, select, meta, read, check };
  }

  test('echoes detail identity and exact metadata before private verified bytes, keeps legacy detail unchanged', async () => {
    const { bucket, detail, read, check } = await inbox();
    const old = (await (await detail('')).json() as { data: { detail: Detail } }).data.detail;
    expect(old.inboxScope).toBeUndefined();
    expect(old.attachments[0]!.inboxRevision).toBeUndefined();
    const { data, file, pins } = await check();
    expect(bucket.reads).toBe(0);
    expect(data.inboxScope).toMatchObject({ version: 3, ownerUserId: 'owner', id: 'email:mail-1', entityKind: 'inbound',
      folder: 'inbox', status: 'active', recipientAddressId: 'addr', domainId: 'domain',
      envelopeRecipient: 'owner@example.test', sentAt: '2026-08-20T00:00:00Z' });
    expect(data.inboxScope.messageRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(file).toMatchObject({ version: 3, inboxScope: data.inboxScope, inboxRevision: pins['x-inbox-revision'],
      attachmentId: 'attachment-1', filename: '中文.txt', contentType: 'text/plain', size: 11, inline: false, contentId: null });
    expect(file.exportRevision).toMatch(/^v3\.[0-9a-f]{64}$/u);
    expect(JSON.stringify(file)).not.toMatch(/inbound\/|r2-version|first bytes|synthetic|inboxVersion/u);
    const result = await read(pins);
    expect(result.status).toBe(200);
    expect(result.headers.get('x-inbox-revision')).toBe(file.inboxRevision);
    expect(result.headers.get('x-attachment-revision')).toBe(file.exportRevision);
    expect(result.headers.get('content-length')).toBe('11');
    expect(await result.text()).toBe('first bytes');
  });

  test('requires every pin and rejects alternate scopes, wrong sessions and downgrade', async () => {
    const { request, detail, meta, read, check, bucket } = await inbox();
    const { pins, headers } = await check();
    for (const params of ['attachmentScope=', 'attachmentScope=other', 'attachmentScope=inbox-v3&attachmentScope=inbox-v3',
      'attachmentScope=inbox-v3&q=x']) expect((await detail(params)).status).toBe(400);
    for (const params of ['', 'entityKind=message&folder=inbox&mode=metadata','entityKind=inbound&folder=archive&mode=metadata',
      query + 'metadata&cid_token=1', query + 'metadata&mode=metadata', query + 'metadata&query=hi']) {
      expect((await V3(request(params, headers))).status).toBe(400);
    }
    for (const owner of [null, 'other']) {
      expect((await V3(request(query + 'metadata', headers, owner))).status).toBe(owner ? 404 : 401);
    }
    expect((await V3(request(query + 'metadata', headers, 'owner', 'attachment-2'))).status).toBe(409);
    expect((await V3(request(query + 'metadata', headers, 'owner', 'attachment-1', 'mail-1'))).status).toBe(400);
    expect((await EXPORT(request(query + 'metadata', headers))).status).toBe(400);
    expect((await GET(request('', headers))).status).toBe(400);
    expect((await meta({})).status).toBe(400);
    for (const h of [pins, { ...headers, range: 'bytes=0-1' }, { 'x-inbox-revision': 'bad' }]) {
      expect((await meta(h)).status).toBe(400);
    }
    for (const name of Object.keys(pins)) {
      const copy: Record<string, string> = { ...pins };
      delete copy[name];
      expect((await read(copy)).status).toBe(400);
    }
    expect((await read({ ...pins, 'x-attachment-revision': 'v2.' + '0'.repeat(64) })).status).toBe(400);
    for (const [name, prefix] of [['x-attachment-revision','v3.'],['x-attachment-sha256',''],['x-inbox-revision','i3.']] as const) {
      expect((await read({ ...pins, [name]: prefix + '0'.repeat(64) })).status).toBe(409);
    }
    expect(bucket.reads).toBe(0);
  });

  test.each([
    archive, "UPDATE workspace_email_states SET deleted_at='now'", "UPDATE workspace_email_states SET quarantined_at='now'",
    "UPDATE workspace_email_states SET updated_at='changed'", "UPDATE workspace_owner SET user_id='other'",
    "UPDATE workspace_sessions SET revoked_at='now'", "UPDATE workspace_sessions SET token_hash='new'",
    "UPDATE workspace_sessions SET expires_at='invalid'", "UPDATE email_messages SET owner_user_id='other'",
    "UPDATE email_messages SET recipient_status='legacy-unmapped'", "UPDATE email_messages SET mail_domain_id=NULL",
    "UPDATE email_messages SET direction='outbound'", "UPDATE email_messages SET recipient_status='unregistered'",
    "UPDATE email_messages SET mail_domain_id='wrong'", "UPDATE email_messages SET mail_address_id=NULL",
    "UPDATE email_messages SET mail_address_id='other-addr',\"to\"='alias@example.test'",
    "UPDATE email_messages SET \"to\"='OWNER@example.test'", "UPDATE email_messages SET text_body='changed'",
    "UPDATE email_messages SET timestamp='2026-08-20T00:00:01Z'", "UPDATE mail_addresses SET receive_enabled=0",
    "UPDATE mail_addresses SET lifecycle_status='disabled'", "UPDATE mail_addresses SET deleted_at='now'",
    "UPDATE mail_addresses SET routing_state='pending'", "UPDATE mail_addresses SET routing_state='error'",
    "UPDATE mail_addresses SET routing_state='imported'", "UPDATE email_messages SET \"to\"='owner+tag@example.test'",
    "UPDATE mail_addresses SET owner_user_id='other'", "UPDATE mail_addresses SET updated_at='changed'",
    "UPDATE mail_addresses SET display_name='other'", "UPDATE mail_addresses SET local_part='alias2'",
    "UPDATE mail_domains SET domain_name='EXAMPLE.TEST'", "UPDATE mail_domains SET enabled=0",
    "UPDATE mail_domains SET updated_at='changed'", "UPDATE mail_domains SET owner_user_id='other'",
    "UPDATE workspace_attachments SET filename='renamed.txt'", "UPDATE workspace_attachments SET size=12",
    "UPDATE workspace_attachments SET sha256=NULL", "UPDATE workspace_attachments SET user_id='other'",
    "UPDATE workspace_attachments SET state='delete_pending'", "UPDATE workspace_attachments SET updated_at='changed'"
  ])('invalidates both selected detail and reviewed download after %s', async sql => {
    const { database, bucket, check, meta, read } = await inbox();
    const { headers, pins } = await check();
    database.exec(sql);
    for (const response of [await meta(headers), await read(pins)]) {
      expect([404,409]).toContain(response.status);
      expect(await response.text()).not.toMatch(/first bytes|owner@example|中文.txt|inbound\//u);
    }
    expect(bucket.reads).toBe(0);
  });

  test('requires an active or imported route and pins the absence of state even on an imported address', async () => {
    const { database, detail, check, meta, read } = await inbox();
    for (const state of ['pending', 'provisioning', 'deleting', 'unknown', 'error', 'deleted']) {
      database.query('UPDATE mail_addresses SET routing_state=?').run(state);
      expect((await detail()).status).toBe(404);
    }
    database.exec("UPDATE mail_addresses SET routing_state='imported'; DELETE FROM workspace_email_states");
    const { pins, headers } = await check();
    expect((await read(pins)).status).toBe(200);
    database.exec("INSERT INTO workspace_email_states(id,user_id,email_message_id) VALUES ('new','owner','mail-1')");
    expect((await meta(headers)).status).toBe(409);
    expect((await read(pins)).status).toBe(409);
  });

  test('accepts exactly 256 KiB and allows cancellation followed by another verified selection', async () => {
    const { database, bucket, check, read } = await inbox();
    const bytes = new Uint8Array(256 * 1024).fill(97);
    bucket.objects.set(key, bytes);
    database.query("UPDATE workspace_attachments SET size=?, sha256=? WHERE id='attachment-1'")
      .run(bytes.length, await sha256Hex(bytes));
    const first = await read((await check()).pins);
    expect(first.status).toBe(200);
    await first.body!.cancel();
    const second = await read((await check()).pins);
    expect((await second.arrayBuffer()).byteLength).toBe(bytes.length);
  });

  test('archive before metadata also blocks new selections but leaves ordinary Web and v2 Archive intact', async () => {
    const { database, detail, request, select, meta } = await inbox();
    const { headers } = await select();
    database.exec(archive);
    expect((await meta(headers)).status).toBe(404);
    expect((await detail()).status).toBe(404);
    expect((await detail('')).status).toBe(200);
    expect((await GET(request(''))).status).toBe(200);
    const file = (await (await EXPORT(request(query + 'metadata'))).json() as { data: Metadata }).data;
    expect(file.version).toBe(2);
    const download = await EXPORT(request(query + 'download', { 'x-attachment-revision': file.exportRevision, 'x-attachment-sha256': file.sha256 }));
    expect(await download.text()).toBe('first bytes');
  });

  test.each(["size=262145", "content_type='image/png'", "content_id='cid'", "inline=1, disposition='inline'",
    "filename='legacy.bin'", 'sha256=NULL'])('omits usable pin for %s', async change => {
    const { database, select } = await inbox();
    database.exec('UPDATE workspace_attachments SET ' + change);
    expect((await select()).headers['x-inbox-revision']).toBeNull();
  });

  test('rejects ambiguous object ownership and refuses even the storage read after archive during download HEAD', async () => {
    const { database, bucket, check, read, meta } = await inbox();
    const { headers, pins } = await check();
    database.exec(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key)
      SELECT 'duplicate','other','foreign','other',r2_key FROM workspace_attachments WHERE id='attachment-1'`);
    expect((await meta(headers)).status).toBe(404);
    expect((await read(pins)).status).toBe(404);
    database.exec("DELETE FROM workspace_attachments WHERE id='duplicate'");
    bucket.duringHead = () => database.exec(archive);
    expect((await read(pins)).status).toBe(404);
    expect(bucket.reads).toBe(0);
  });

  test('rechecks the active managed recipient after metadata HEAD', async () => {
    const { database, bucket, select, meta } = await inbox();
    const { headers } = await select();
    bucket.duringHead = () => database.exec('UPDATE mail_domains SET enabled=0');
    expect((await meta(headers)).status).toBe(404);
  });

  test.each([archive, 'UPDATE mail_addresses SET receive_enabled=0', "UPDATE mail_domains SET updated_at='changed'",
    "UPDATE workspace_owner SET user_id='other'", "UPDATE workspace_sessions SET revoked_at='now'",
    "UPDATE workspace_attachments SET r2_key='moved' WHERE id='attachment-1'"])('returns no bytes if read races %s', async sql => {
    const { database, bucket, check, read } = await inbox();
    const { pins } = await check();
    bucket.duringStream = () => database.exec(sql);
    const response = await read(pins);
    expect([404,409]).toContain(response.status);
    expect(await response.text()).not.toContain('first bytes');
  });

  test('detects same-length corruption and replacement before and during storage reads', async () => {
    const { bucket, check, read } = await inbox();
    const { pins } = await check();
    bucket.version = 'replaced';
    expect((await read(pins)).status).toBe(409);
    expect(bucket.reads).toBe(0);
    const current = await check();
    bucket.duringStream = () => { bucket.version = 'changed-again'; };
    expect((await read(current.pins)).status).toBe(409);
    bucket.duringStream = undefined;
    const last = await check();
    bucket.objects.set(key, new TextEncoder().encode('corrupt!!!!'));
    expect((await read(last.pins)).status).toBe(409);
  });
});

describe('single binary export v4', () => {
  const inboundId = 'email:mail-1';
  const sentId = 'mail-1';
  const token = 'synthetic-local-cookie';
  const png = new Uint8Array([137,80,78,71,13,10,26,10,0,255,1]);
  const extra = 'ownerUserId=owner&addressId=addr&domainId=domain';
  const sentFile = '0255a46a-8461-4219-ae17-44ac28e2c0ee';
  type Pins = Record<string,string>;

  async function setup(sent = false,bytes = png) {
    const { database,bucket,event } = await fixture();
    const id = sent ? sentId : inboundId;
    const file = sent ? sentFile : 'attachment-1';
    const key = sent ? 'outbound/v1/2026-08-20/'+file+'/38cd57c8-6cdf-45e2-b8ec-fb9f49aefff5.bin'
      : 'inbound/2026-08-20/mail-1/attachments/attachment-1/'+encodeURIComponent('合成.png');
    const scope = sent ? 'entityKind=message&folder=sent' : 'entityKind=inbound&folder=inbox';
    const query = scope+'&'+extra+'&mode=';
    const sha256 = await sha256Hex(bytes);
    database.exec(`INSERT INTO workspace_owner VALUES(1,'owner');
      INSERT INTO workspace_schema_metadata VALUES('flaremail',50,'now');
      INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES ('domain','owner','example.test','zone','fake');
      INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,receive_enabled,send_enabled,routing_state)
        VALUES ('addr','owner','domain','owner@example.test','owner',1,1,'active'),
          ('alias','owner','domain','other@example.test','other',1,1,'active');
      UPDATE email_messages SET mail_domain_id='domain',mail_address_id='addr',recipient_status='managed';
      INSERT INTO workspace_email_states(id,user_id,email_message_id) VALUES ('state','owner','mail-1');
      INSERT INTO workspace_messages(id,user_id,folder,sender_address_id,from_name,from_email,to_name,to_email,
        sent_at,subject,body,bcc_json) VALUES('mail-1','owner','sent','addr','Owner','owner@example.test',
        'Other','private@example.test','2026-08-20T00:00:00Z','sensitive','private-body','hidden@example.test')`);
    database.query(`INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at)
      VALUES ('current','owner',?,'2999-01-01T00:00:00Z')`).run(await hashSessionToken(token));
    database.query(`UPDATE workspace_attachments SET updated_at=created_at,filename='合成.png',content_type='image/png',
      id=?,size=?,sha256=?,r2_key=?,relation_type=? WHERE id='attachment-1'`)
      .run(file,bytes.length,sha256,key,sent ? 'message' : 'inbound');
    bucket.objects.set(key,bytes);
    bucket.checksums.set(key,Uint8Array.from(Buffer.from(sha256,'hex')).buffer);
    bucket.customMetadata = sent ? { attachmentId: file,lifecycle: 'draft' } : { attachmentId: file,messageId: sentId,sha256 };
    bucket.httpMetadata = { contentType: 'image/png' };
    const request = (params: string,h: Pins = {},owner: string|null = 'owner',mail = id,attachment = file,cookie = token) => {
      const e = event(owner,attachment,params,mail);
      if (owner) {
        const locals = (e as { locals: { workspaceSession: { id: string }; workspaceSessionToken: string } }).locals;
        locals.workspaceSession.id = 'current';
        locals.workspaceSessionToken = cookie;
      }
      for (const [name,value] of Object.entries(h)) (e as { request: Request }).request.headers.set(name,value);
      return e;
    };
    const metadata = () => V4(request(query+'metadata'));
    const download = (headers: Pins) => V4(request(query+'download',headers));
    const select = async () => {
      const result = await metadata();
      expect(result.status).toBe(200);
      const { data } = await result.json() as { data: Record<string,unknown> };
      expect(data).toMatchObject({ version: 4,ownerUserId: 'owner',id,attachmentId: file,
        addressId: 'addr',domainId: 'domain',addressEmail: 'owner@example.test',
        filename: '合成.png',sha256,size: bytes.length,contentType: 'image/png',status: 'active',state: 'ready' });
      expect(data.scopeRevision).toMatch(/^[0-9a-f]{64}$/u);
      expect(data.exportRevision).toMatch(/^v4\.[0-9a-f]{64}$/u);
      expect(JSON.stringify(data)).not.toMatch(/private|sensitive|hidden|outbound\/|inbound\/|r2-version|token_hash|cookie/u);
      return { 'x-attachment-revision': data.exportRevision as string,'x-attachment-sha256': sha256 };
    };
    return { database,bucket,id,query,scope,file,key,request,metadata,download,select };
  }

  for (const sent of [false,true]) {
    const label = sent ? 'Sent' : 'Inbox';
    test(label+' verifies one current file and leaves read state and source untouched', async () => {
      const { bucket,database,select,download } = await setup(sent);
      const changes = () => database.query('SELECT total_changes() AS n').get();
      const before = changes();
      const headers = await select();
      expect(bucket.reads).toBe(0);
      const response = await download(headers);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(png.length));
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition')).toContain(encodeURIComponent('合成.png'));
      expect(response.headers.get('content-security-policy')).toContain('sandbox');
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.headers.get('x-attachment-revision')).toBe(headers['x-attachment-revision']);
      expect(response.headers.get('content-digest')).toBe('sha-256=:'+Buffer.from(headers['x-attachment-sha256'],'hex').toString('base64')+':');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
      expect(changes()).toEqual(before);
    });
  }

  test('rejects missing, duplicate, mixed, user-controlled or ambiguous selectors and pins before GET', async () => {
    const { request,select,query,bucket,scope,download } = await setup();
    const headers = await select();
    const meta = query+'metadata';
    expect((await V4(request(meta,{},null))).status).toBe(401);
    for (const invalid of [meta+'&mode=download',meta+'&entityKind=inbound',meta+'&cid_token=fake',meta+'&trash=1',
      meta.replace('addressId=addr&',''),meta.replace('folder=inbox','folder=sent'),meta.replace('inbound','draft'),
      meta.replace('ownerUserId=owner','ownerUserId=other'),meta.replace('addressId=addr','addressId=alias'),
      meta.replace('domainId=domain','domainId=other'),meta.replace('ownerUserId=owner','other=owner')]) {
      expect([400,404]).toContain((await V4(request(invalid))).status);
    }
    for (const id of ['mail-1','EMAIL:mail-1','email:email:mail-1','email:','email:../x']) {
      expect((await V4(request(meta,{},'owner',id))).status).toBe(400);
    }
    expect((await V4(request(meta,{},'other'))).status).toBe(404);
    expect((await V4(request(meta,{},'owner',inboundId,'attachment-1','wrong'))).status).toBe(404);
    expect((await V4(request(meta,headers))).status).toBe(400);
    expect((await download({})).status).toBe(400);
    for (const key of ['range','if-range','x-inbox-revision','x-search-proof','x-composition-operation-id']) {
      expect((await download({ ...headers,[key]: 'invalid' })).status).toBe(400);
    }
    for (const pin of ['v2.','v3.','v4.']) {
      expect((await download({ ...headers,'x-attachment-revision': pin+'a'.repeat(64) })).status).toBe(pin==='v4.' ? 409 : 400);
    }
    expect((await download({ ...headers,'x-attachment-sha256': '0'.repeat(64) })).status).toBe(409);
    for (const route of [GET,V3,EXPORT]) {
      expect((await route(request(scope+'&mode=download',headers))).status).toBe(400);
    }
    expect(bucket.reads).toBe(0);
  });

  for (const sent of [false,true]) {
    const label = sent ? 'Sent' : 'Inbox';
    const table = sent ? 'workspace_messages' : 'workspace_email_states';
    const changes = [
      "UPDATE workspace_sessions SET revoked_at='now'",
      "UPDATE workspace_sessions SET expires_at='2000-01-01'",
      "UPDATE workspace_owner SET user_id='other'",
      "UPDATE mail_domains SET enabled=0",
      "UPDATE mail_domains SET updated_at='changed'",
      "UPDATE mail_addresses SET updated_at='changed'",
      "UPDATE mail_addresses SET lifecycle_status='disabled'",
      "UPDATE workspace_attachments SET updated_at='changed'",
      "UPDATE workspace_attachments SET user_id='other'",
      "UPDATE workspace_attachments SET delete_after='now'",
      "UPDATE workspace_attachments SET state='failed'",
      "UPDATE workspace_attachments SET inline=1,disposition='inline'",
      "UPDATE workspace_attachments SET content_id='cid'",
      "UPDATE workspace_attachments SET sha256=NULL",
      "UPDATE workspace_attachments SET r2_key='unknown/'||id",
      `UPDATE ${table} SET archived_at='now'`,
      `UPDATE ${table} SET deleted_at='now'`,
      `UPDATE ${table} SET updated_at='changed'`,
      ...(sent ? [
        "UPDATE workspace_messages SET sender_address_id='alias',from_email='other@example.test'",
        "UPDATE workspace_messages SET folder='inbox'",
        "UPDATE workspace_messages SET direction='inbound'",
        "UPDATE mail_addresses SET send_enabled=0"
      ] : [
        "UPDATE workspace_email_states SET quarantined_at='now'",
        "UPDATE email_messages SET recipient_status='unregistered'",
        "UPDATE email_messages SET mail_address_id='alias',\"to\"='other@example.test'",
        "UPDATE email_messages SET mail_domain_id=NULL",
        "UPDATE email_messages SET \"to\"='owner+tag@example.test'",
        "UPDATE mail_addresses SET receive_enabled=0"
      ])
    ];
    test(label+' rechecks source, session and identity after HEAD and full byte verification', async () => {
      for (const [i,sql] of changes.entries()) {
        const { bucket,database,select,download } = await setup(sent);
        const headers = await select();
        const mutate = () => database.exec(sql);
        if (i%2===0) bucket.duringHead = mutate;
        else bucket.duringStream = mutate;
        const response = await download(headers);
        expect([404,409],sql).toContain(response.status);
        expect(response.headers.has('content-disposition')).toBe(false);
        expect(response.headers.has('content-digest')).toBe(false);
        expect(bucket.reads).toBe(i%2);
      }
    });
    test(label+' denies same-ID cross-kind, shared key and unsupported object metadata', async () => {
      const { bucket,database,request,scope,metadata,id,file,key,query } = await setup(sent);
      const other = sent ? 'entityKind=inbound&folder=inbox' : 'entityKind=message&folder=sent';
      expect((await V4(request(query.replace(scope,other)+'metadata',{},'owner',sent ? inboundId : sentId,file))).status).toBe(404);
      expect((await V4(request(query+'metadata',{},'owner',id,'unknown'))).status).toBe(404);
      const old = bucket.customMetadata!;
      const conflicts: Record<string,string>[] = [
        { attachmentId: 'wrong' },{ messageId: 'wrong' },{ sha256: 'x' },{ lifecycle: 'other' }
      ];
      for (const metadataChange of conflicts) {
        bucket.customMetadata = { ...old,...metadataChange };
        expect((await metadata()).status).toBe(409);
      }
      bucket.customMetadata = old;
      bucket.httpMetadata = { contentType: 'image/jpeg' };
      expect((await metadata()).status).toBe(409);
      bucket.httpMetadata = { contentType: 'image/png' };
      bucket.checksums.delete(key);
      expect((await metadata()).status).toBe(409);
      database.query(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key)
        VALUES('shared','other','unrelated','dup.png',?)`).run(key);
      expect((await metadata()).status).toBe(404);
      expect(bucket.reads).toBe(0);
    });
    test(label+' enforces declared cap and exact size, including empty and maximum', async () => {
      const max = (sent ? 8 : 15)*1024*1024;
      for (const size of [0,max]) {
        const data = new Uint8Array(size);
        if (size) data.set(png);
        const { database,select,download,metadata,bucket } = await setup(sent,data);
        const response = await download(await select());
        expect(response.status).toBe(200);
        expect((await response.arrayBuffer()).byteLength).toBe(size);
        database.query('UPDATE workspace_attachments SET size=?').run(max+1);
        expect((await metadata()).status).toBe(413);
        expect(bucket.reads).toBe(1);
      }
    });
  }

  test('rejects unsafe names, MIME/extension mismatches, alternative and active formats', async () => {
    const { database,metadata,bucket } = await setup(true);
    for (const name of ['../x.png','x\\a.png','x\n.png','x\u202e.png','x\u200b.png','a\u0301.png',
      'a.png.exe','x.exe.png','A:stream.png','nul.png','.hidden.png','a'.repeat(252)+'.png','a.jpg']) {
      database.query('UPDATE workspace_attachments SET filename=?').run(name);
      expect([409,415],name).toContain((await metadata()).status);
    }
    for (const [mime,filename] of [['text/html','mail.html'],['message/rfc822','mail.eml'],['image/svg+xml','x.svg'],
      ['application/octet-stream','x.bin'],['application/zip','a.zip'],['text/plain','a.txt'],['IMAGE/PNG','a.png']] as const) {
      database.query('UPDATE workspace_attachments SET content_type=?,filename=?').run(mime,filename);
      expect((await metadata()).status).toBe(415);
    }
    expect(bucket.reads).toBe(0);
    const fake = await setup(false,new TextEncoder().encode('<html>'));
    expect((await fake.download(await fake.select())).status).toBe(415);
  });

  test('stops on late metadata, object version, stream and byte corruption without partial response', async () => {
    for (const failure of ['head','get','final','hash','short','long','error','missing','size','renamed']) {
      const { bucket,key,download,select,database } = await setup();
      const headers = await select();
      if (failure==='head') bucket.version = 'new';
      if (failure==='get') {
        const read = bucket.get.bind(bucket);
        bucket.get = async k => { bucket.version = 'new'; return read(k); };
      }
      if (failure==='final') bucket.duringStream = () => { bucket.version='new'; };
      if (failure==='hash') bucket.objects.set(key,new Uint8Array(png.length));
      if (failure==='missing') bucket.objects.delete(key);
      if (failure==='size') bucket.reportedSizes.set(key,png.length+1);
      if (failure==='renamed') database.exec("UPDATE workspace_attachments SET filename='other.png'");
      if (['short','long','error'].includes(failure)) bucket.overrideStream = () => new ReadableStream({
        start(controller) {
          controller.enqueue(png.subarray(0,3));
          if (failure==='error') controller.error(new Error('storage error'));
          if (failure==='long') controller.enqueue(png);
          controller.close();
        }
      });
      const response = await download(headers);
      expect([404,409,503],failure).toContain(response.status);
      expect(response.headers.has('content-disposition')).toBe(false);
      expect(await response.text()).not.toMatch(/inbound\/|r2-version|sensitive|hidden|private-body/u);
    }
  });

  test('metadata rechecks after HEAD, and archive ABA or a new valid session invalidates the old pin', async () => {
    for (const sent of [false,true]) {
      const { database,bucket,select,metadata,download,query,request } = await setup(sent);
      const headers = await select();
      const table = sent ? 'workspace_messages' : 'workspace_email_states';
      const archive = () => database.exec('UPDATE '+table+" SET archived_at='now'");
      archive();
      database.exec('UPDATE '+table+' SET archived_at=NULL');
      expect((await download(headers)).status).toBe(409);
      const fresh = await select();
      const cookie = 'synthetic-new-session';
      database.query("UPDATE workspace_sessions SET token_hash=?").run(await hashSessionToken(cookie));
      expect((await V4(request(query+'download',fresh,'owner',undefined,undefined,cookie))).status).toBe(409);
      database.query("UPDATE workspace_sessions SET token_hash=?").run(await hashSessionToken(token));
      bucket.duringHead = archive;
      expect((await metadata()).status).toBe(404);
      expect(bucket.reads).toBe(0);
    }
  });

  test('applies a lower inbound cap and cancels oversized streams', async () => {
    const { query,request,select,bucket,download } = await setup();
    const limited = request(query+'metadata');
    const env = (limited as { platform: { env: { INBOUND_MAX_ATTACHMENT_BYTES?: string } } }).platform.env;
    env.INBOUND_MAX_ATTACHMENT_BYTES='4';
    expect((await V4(limited)).status).toBe(413);
    delete env.INBOUND_MAX_ATTACHMENT_BYTES;
    let cancelled = false;
    bucket.overrideStream = () => new ReadableStream({
      pull(controller) { controller.enqueue(png); },cancel() { cancelled=true; }
    });
    expect((await download(await select())).status).toBe(409);
    expect(cancelled).toBe(true);
  });

  test('exports each supported binary type only with matching extension, MIME and prefix', async () => {
    for (const [name,mime,data] of [
      ['scan.pdf','application/pdf',new TextEncoder().encode('%PDF-1.7')],
      ['photo.JPG','image/jpeg',new Uint8Array([255,216,255,0])],
      ['photo.jpeg','image/jpeg',new Uint8Array([255,216,255,1])],
      ['one.gif','image/gif',new TextEncoder().encode('GIF89a')],
      ['two.webp','image/webp',new TextEncoder().encode('RIFFabcdWEBP')]
    ] as const) {
      const { database,bucket,metadata,download } = await setup(true,data);
      database.query('UPDATE workspace_attachments SET filename=?,content_type=?').run(name,mime);
      bucket.httpMetadata = { contentType: mime };
      const response = await metadata();
      expect(response.status).toBe(200);
      const { data: file } = await response.json() as { data: { exportRevision: string } };
      const output = await download({ 'x-attachment-revision': file.exportRevision,'x-attachment-sha256': await sha256Hex(data) });
      expect(output.status).toBe(200);
      expect(new Uint8Array(await output.arrayBuffer())).toEqual(data);
    }
  });
});
