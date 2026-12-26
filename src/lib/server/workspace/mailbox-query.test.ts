import { describe, expect, test } from 'bun:test';
import { ApiError } from '$lib/server/http/api';
import {
  buildD1LikeSearchPattern,
  decodeMailboxCursor,
  encodeMailboxCursor as encode,
  parseMailboxQuery
} from './mailbox-query';

const binding = { userId: 'owner-a', sessionId: 'session-a', tokenHash: 'synthetic-hash' };
function encodeMailboxCursor(input: Omit<Parameters<typeof encode>[0], 'entityKind'>) {
  return encode({ ...input, entityKind: 'message' }, binding);
}

describe('mailbox query contract', () => {
  test('applies bounded defaults', () => {
    expect(parseMailboxQuery(new URLSearchParams())).toMatchObject({
      folder: 'inbox', limit: 40, query: '', filter: 'all', deliveryStatus: null, cursor: null
    });
  });

  test('round trips an opaque stable cursor', () => {
    const encoded = encodeMailboxCursor({
      folder: 'sent',
      timestamp: '2026-08-13T12:00:00.000Z',
      id: 'sent-live-2',
      query: '',
      filter: 'all',
      deliveryStatus: null
    });
    expect(decodeMailboxCursor(encoded, 'sent', 'sent', {
      query: '', filter: 'all', deliveryStatus: null
    })).toMatchObject({
      version: 3, entityKind: 'message', section: 'sent',
      folder: 'sent',
      timestamp: '2026-08-13T12:00:00.000Z',
      id: 'sent-live-2',
      query: '',
      filter: 'all',
      deliveryStatus: null
    });
  });

  test('rejects cross-folder and malformed cursors', () => {
    const cursor = encodeMailboxCursor({
      folder: 'inbox', timestamp: '2026-08-13T12:00:00.000Z', id: 'email:1',
      query: '', filter: 'all', deliveryStatus: null
    });
    expect(() => decodeMailboxCursor(cursor, 'drafts', 'drafts', { query: '', filter: 'all', deliveryStatus: null })).toThrow(ApiError);
    expect(() => decodeMailboxCursor('not-json', 'inbox', 'inbox', { query: '', filter: 'all', deliveryStatus: null })).toThrow(ApiError);
  });

  test('requires the global Starred folder and binds its cursor to that view', () => {
    const first = parseMailboxQuery(new URLSearchParams('folder=starred&filter=unread&limit=2'));
    expect(first).toMatchObject({ folder: 'starred', section: 'starred', filter: 'unread' });
    expect(() => parseMailboxQuery(new URLSearchParams('folder=inbox&section=starred'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams('folder=starred&section=inbox'))).toThrow(ApiError);
    const cursor = encodeMailboxCursor({
      folder: 'starred', section: 'starred', timestamp: '2026-08-13T12:00:00.000Z', id: 'email:1',
      query: '', filter: 'unread', deliveryStatus: null
    });
    expect(parseMailboxQuery(new URLSearchParams({ folder: 'starred', filter: 'unread', cursor })).cursor?.id).toBe('email:1');
    expect(() => parseMailboxQuery(new URLSearchParams({ folder: 'starred', filter: 'all', cursor }))).toThrow(ApiError);
  });

  test('requires a label ID and binds pagination to that exact label', () => {
    expect(() => parseMailboxQuery(new URLSearchParams('folder=label'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams('folder=inbox&label=label-a'))).toThrow(ApiError);
    const cursor = encodeMailboxCursor({
      folder: 'label', section: 'label', labelId: 'label-a', timestamp: '2026-08-13T12:00:00.000Z',
      id: 'email:1', query: '', filter: 'all', deliveryStatus: null
    });
    expect(parseMailboxQuery(new URLSearchParams({ folder: 'label', label: 'label-a', cursor })).cursor?.id).toBe('email:1');
    expect(() => parseMailboxQuery(new URLSearchParams({ folder: 'label', label: 'label-b', cursor }))).toThrow(ApiError);
  });

  test('rejects a cursor reused with different search or filters', () => {
    const cursor = encodeMailboxCursor({
      folder: 'sent', timestamp: '2026-08-13T12:00:00.000Z', id: 'email:1',
      query: 'from:alice@example.test', filter: 'unread', deliveryStatus: 'failed'
    });
    expect(() => parseMailboxQuery(new URLSearchParams(`folder=sent&q=${encodeURIComponent('from:other@example.test')}&filter=unread&status=failed&cursor=${encodeURIComponent(cursor)}`)))
      .toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams(`folder=sent&q=${encodeURIComponent('from:alice@example.test')}&filter=all&status=failed&cursor=${encodeURIComponent(cursor)}`)))
      .toThrow(ApiError);
  });

  test('validates filters, status, query and limits', () => {
    expect(() => parseMailboxQuery(new URLSearchParams('folder=spam'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams('filter=read'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams('folder=inbox&status=failed'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams('limit=101'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams(`q=${'x'.repeat(201)}`))).toThrow(ApiError);
  });

  test('requires the Sent section and folder for the attention filter', () => {
    expect(parseMailboxQuery(new URLSearchParams('folder=sent&filter=attention')))
      .toMatchObject({ section: 'sent', folder: 'sent', filter: 'attention' });
    expect(() => parseMailboxQuery(new URLSearchParams('section=sent&filter=attention'))).toThrow(ApiError);
    expect(() => parseMailboxQuery(new URLSearchParams('folder=sent&section=inbox&filter=attention'))).toThrow(ApiError);
  });

  test('bounds the complete LIKE pattern by UTF-8 bytes', () => {
    expect(new TextEncoder().encode(buildD1LikeSearchPattern('x'.repeat(48))).byteLength).toBe(50);
    expect(() => buildD1LikeSearchPattern('x'.repeat(49))).toThrow(ApiError);
    expect(new TextEncoder().encode(buildD1LikeSearchPattern('中'.repeat(16))).byteLength).toBe(50);
    expect(() => buildD1LikeSearchPattern('中'.repeat(17))).toThrow(ApiError);
    expect(new TextEncoder().encode(buildD1LikeSearchPattern('😀'.repeat(12))).byteLength).toBe(50);
    expect(() => buildD1LikeSearchPattern('😀'.repeat(13))).toThrow(ApiError);
    expect(new TextEncoder().encode(buildD1LikeSearchPattern('e\u0301'.repeat(16))).byteLength).toBe(50);
    expect(() => buildD1LikeSearchPattern('e\u0301'.repeat(17))).toThrow(ApiError);
  });

  test('routes long Unicode input to FTS and returns stable parser errors before repository execution', () => {
    expect(parseMailboxQuery(new URLSearchParams(`q=${encodeURIComponent('中'.repeat(17))}`)).search?.terms)
      .toEqual(['中'.repeat(17)]);
    try {
      parseMailboxQuery(new URLSearchParams(`q=${encodeURIComponent('unknown:value')}`));
      throw new Error('expected query to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 400, code: 'INVALID_SEARCH_QUERY' });
      expect((error as ApiError).fieldErrors).toEqual({ query: ['搜索表达式包含不支持的操作符。'] });
    }
  });
});

describe('inbox category query boundaries', () => {
  test('keeps all as the backward-compatible default and validates tab names', () => {
    expect(parseMailboxQuery(new URLSearchParams()).category).toBe('all');
    expect(parseMailboxQuery(new URLSearchParams('category=promotions')).category).toBe('promotions');
    expect(() => parseMailboxQuery(new URLSearchParams('category=invalid'))).toThrow();
    expect(() => parseMailboxQuery(new URLSearchParams('folder=sent&category=social'))).toThrow();
    expect(() => parseMailboxQuery(new URLSearchParams('folder=archive&category=primary'))).toThrow();
  });

  test('binds each cursor to the category that produced it', () => {
    const cursor = encodeMailboxCursor({
      folder: 'inbox', section: 'inbox', timestamp: '2026-09-01T12:00:00.000Z', id: 'message-1',
      query: '', filter: 'all', deliveryStatus: null, category: 'updates'
    });
    expect(parseMailboxQuery(new URLSearchParams({ category: 'updates', cursor })).cursor?.category).toBe('updates');
    expect(() => parseMailboxQuery(new URLSearchParams({ category: 'primary', cursor }))).toThrow();
    expect(() => parseMailboxQuery(new URLSearchParams({ cursor }))).toThrow();
    const legacyCursor = encodeMailboxCursor({
      folder: 'inbox', section: 'inbox', timestamp: '2026-09-01T12:00:00.000Z', id: 'message-1',
      query: '', filter: 'all', deliveryStatus: null
    });
    expect(parseMailboxQuery(new URLSearchParams({ cursor: legacyCursor })).category).toBe('all');
  });
});

test('legacy inbox category parameters normalize before cursor and scope validation', () => {
  for (const category of ['social', 'forums']) {
    expect(parseMailboxQuery(new URLSearchParams({ category })).category).toBe('updates');
  }
});

describe('mailbox cursor v3', () => {
  const base = {
    folder: 'inbox', timestamp: '2026-09-01T12:00:00.000Z', id: 'message-1',
    query: '', filter: 'all', deliveryStatus: null
  } as const;
  const parse = (cursor: string, q = '') => parseMailboxQuery(new URLSearchParams({ cursor, q }));

  for (const query of ['中文', '😀', 'e\u0301', 'a+b', 'é', '中'.repeat(200)]) {
    test(`preserves the exact UTF-8 query for ${query.slice(0, 4)}`, () => {
      const cursor = encodeMailboxCursor({ ...base, query });
      expect(cursor).toMatch(/^[A-Za-z0-9_-]{1,4096}$/u);
      expect(parse(cursor, query).cursor).toMatchObject({ version: 3, query });
      expect(Buffer.from(cursor, 'base64url').toString('utf8')).not.toContain(binding.tokenHash);
    });
  }

  test('preserves valid UTC seconds and milliseconds as distinct binary keys', () => {
    for (const timestamp of ['2024-02-29T23:59:59Z', '2024-02-29T23:59:59.000Z', '2024-02-29T23:59:59.999Z', '+010000-01-01T00:00:00.000Z']) {
      expect(parse(encodeMailboxCursor({ ...base, timestamp })).cursor?.timestamp).toBe(timestamp);
    }
  });

  test('rejects invalid calendar values and unsupported timestamp spellings in both directions', () => {
    const valid = JSON.parse(Buffer.from(encodeMailboxCursor(base), 'base64url').toString());
    const error = expect.objectContaining({ status: 400, code: 'INVALID_CURSOR' });
    for (const timestamp of [
      '2023-02-29T12:00:00Z', '2026-04-31T12:00:00.000Z', '2026-13-01T12:00:00Z',
      '2026-01-01T24:00:00Z', '2026-01-01T12:00:60Z', '2026-01-01T12:00:00+00:00',
      '2026-01-01 12:00:00', '2026-01-01T12:00:00.1Z', '2026-01-01T12:00:00.0000Z',
      '2026-01-01t12:00:00z', '2026-01-01T12:00:00Z ', '2026-01-01T12:00:00Z\n'
    ]) {
      const malformed = Buffer.from(JSON.stringify({ ...valid, timestamp })).toString('base64url');
      expect(() => parse(malformed)).toThrow(error);
      expect(() => encodeMailboxCursor({ ...base, timestamp })).toThrow(error);
    }
  });

  test('rejects stale v2, noncanonical, malformed, oversize and incomplete tokens', () => {
    const valid = encodeMailboxCursor(base);
    const json = Buffer.from(valid, 'base64url').toString();
    const raw = JSON.parse(json);
    const pack = (text: string) => Buffer.from(text).toString('base64url');
    const v2 = (query: string) => Buffer.from(JSON.stringify({ version: 2, ...base, query }), 'latin1').toString('base64url');
    for (const cursor of [
      '', 'AA', 'a'.repeat(4097), valid + '=', valid + ' ', valid + '/', valid + '+', valid.slice(0, -1),
      v2(''), v2('é'), '_w', pack('null'), pack('[]'), pack('{"version":3,' + json.slice(1)),
      ...[{ version: 4 }, { timestamp: '2026' }, { id: '' }, { entityKind: 'unknown' }, { mac: null },
        { section: undefined }, { identityFilter: {} }, { category: null }, { extra: true }]
        .map((change) => pack(JSON.stringify({ ...raw, ...change })))
    ]) {
      expect(() => parse(cursor)).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_CURSOR' }));
    }
  });

  test('rejects conflicting folder/section, duplicate or ambiguous parameters and status changes', () => {
    for (const params of ['folder=archive&section=inbox', 'folder=sent&section=inbox', 'folder=drafts&section=sent',
      'folder=inbox&section=drafts', 'q=a&query=b', 'cursor=&cursor=x', 'identity=&identity=domain:a', 'filter=all&filter=unread']) {
      expect(() => parseMailboxQuery(new URLSearchParams(params))).toThrow(ApiError);
    }
    const cursor = encodeMailboxCursor({ ...base, folder: 'sent', deliveryStatus: 'failed' });
    expect(() => parseMailboxQuery(new URLSearchParams({ folder: 'sent', status: 'delivered', cursor }))).toThrow(ApiError);
    const archive = encodeMailboxCursor({ ...base, section: 'archive' });
    expect(() => parse(archive)).toThrow(ApiError);
    expect(parseMailboxQuery(new URLSearchParams({ folder: 'archive', cursor: archive })).folder).toBe('inbox');
  });
});
