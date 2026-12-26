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
  async head(key: string) {
    this.duringHead?.();
    const bytes = this.objects.get(key);
    return bytes ? { key, version: this.version, size: this.reportedSizes.get(key) ?? bytes.byteLength,
      checksums: { sha256: this.checksums.get(key) }, customMetadata: this.customMetadata } : null;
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
    return { key, version: this.version, customMetadata: this.customMetadata, checksums: { sha256: this.checksums.get(key) }, size: this.reportedSizes.get(key) ?? owned.byteLength, body, arrayBuffer: async () => { this.duringRead?.(); return owned.buffer; } } as unknown as R2ObjectBody;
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
