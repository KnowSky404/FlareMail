import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { WorkspaceContext } from '$lib/server/workspace/shared';
import { GET as GET_ATTACHMENT } from '../attachments/[attachmentId]/+server';
import { GET as GET_HTML } from './+server';

class Statement {
  private values: SQLQueryBindings[] = [];

  constructor(private readonly database: Database, private readonly sql: string) {}

  bind(...values: unknown[]) {
    this.values = values as SQLQueryBindings[];
    return this as unknown as D1PreparedStatement;
  }

  async first<T>() {
    return (this.database.query(this.sql).get(...this.values) as T | null) ?? null;
  }

  async all<T>() {
    return { results: this.database.query(this.sql).all(...this.values) as T[] };
  }
}

class D1 {
  constructor(readonly database: Database) {}

  prepare(sql: string) {
    return new Statement(this.database, sql) as unknown as D1PreparedStatement;
  }
}

class Bucket {
  readonly objects = new Map<string, Uint8Array>();

  async head(key: string) {
    return { key, version: 'v1', size: this.objects.get(key)?.byteLength };
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    const body = new Response(bytes.slice().buffer as ArrayBuffer).body;
    return {
      body, key, version: 'v1',
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer
    } as R2ObjectBody;
  }
}

const databases: Database[] = [];

const workspace = (userId = 'user-1'): WorkspaceContext => ({
  id: `session-${userId}`,
  userId,
  storage: 'd1',
  incomingSequence: 0,
  createdAt: '2026-08-19T00:00:00.000Z',
  updatedAt: '2026-08-19T00:00:00.000Z',
  profile: {
    name: 'User',
    role: '',
    email: `${userId}@example.test`,
    company: '',
    location: '',
    timezone: 'UTC',
    forwardingEnabled: false,
    signature: ''
  }
});

function event(
  path: string,
  env: { DB: D1; BUCKET: Bucket },
  params: { id: string; attachmentId?: string },
  userId: string | null = 'user-1'
) {
  return {
    request: new Request(`https://flaremail.test${path}`),
    url: new URL(`https://flaremail.test${path}`),
    params,
    locals: { workspaceSession: userId ? workspace(userId) : null },
    platform: { env }
  } as never;
}

function fixture() {
  const database = new Database(':memory:');
  databases.push(database);
  database.exec(readFileSync(resolve(import.meta.dir, '../../../../../../../schema.sql'), 'utf8'));
  database.query(`
    INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone, forwarding_enabled, signature)
    VALUES ('user-1', 'user-1@example.test', 'User', '', 'user-1@example.test', '', '', 'UTC', 0, '')
  `).run();
  database.query(`
    INSERT INTO workspace_sessions (id, user_id, token_hash, expires_at)
    VALUES ('session-user-1', 'user-1', 'test-session-token-hash', '2099-01-01T00:00:00.000Z')
  `).run();
  database.query(`
    INSERT INTO email_messages (
      id, message_id, "from", "to", subject, "timestamp", snippet, raw_key, raw_size,
      text_body, html_body, owner_user_id
    ) VALUES (
      'mail-1', '<mail-1@example.test>', 'Sender <sender@example.test>', 'user-1@example.test',
      'HTML fixture', '2026-08-19T00:00:00.000Z', 'Safe fallback', 'raw/mail-1.eml', 10,
      'Safe fallback',
      '<p onclick="alert(1)">Hello <a href="https://example.com/login">https://different.example/login</a></p><script>alert(1)</script><img src="https://tracker.example/pixel"><img src="http://insecure.example/pixel"><img src="cid:logo@example.test" alt="logo"><img src="cid:vector@example.test" alt="vector">',
      'user-1'
    )
  `).run();
  database.query(`
    INSERT INTO workspace_attachments (id, user_id, message_id, filename, content_type, size, inline, content_id, r2_key)
    VALUES
      ('att-png', 'user-1', 'mail-1', 'logo.png', 'image/png', 3, 1, '<logo@example.test>', 'inbound/2026-08-19/mail-1/attachments/att-png/image'),
      ('att-svg', 'user-1', 'mail-1', 'vector.svg', 'image/svg+xml', 5, 1, '<vector@example.test>', 'inbound/2026-08-19/mail-1/attachments/att-svg/image'),
      ('att-other', 'user-2', 'mail-1', 'other.png', 'image/png', 3, 1, '<other@example.test>', 'inbound/2026-08-19/mail-1/attachments/att-other/image')
  `).run();
  const DB = new D1(database);
  const BUCKET = new Bucket();
  BUCKET.objects.set('inbound/2026-08-19/mail-1/attachments/att-png/image', new Uint8Array([1, 2, 3]));
  BUCKET.objects.set('inbound/2026-08-19/mail-1/attachments/att-svg/image', new TextEncoder().encode('<svg>'));
  BUCKET.objects.set('inbound/2026-08-19/mail-1/attachments/att-other/image', new Uint8Array([4, 5, 6]));
  return { database, env: { DB, BUCKET } };
}

afterEach(() => {
  while (databases.length) databases.pop()?.close();
});

describe('HTML reader workspace routes', () => {
  test('returns an isolated document with owned CID images and remote images blocked by default', async () => {
    const { env } = fixture();
    const response = await GET_HTML(event(
      '/api/workspace/messages/email:mail-1/html?remote=0',
      env,
      { id: 'email:mail-1' }
    ));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self'");
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self' https://flaremail.test");
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-popups allow-popups-to-escape-sandbox');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(html).not.toContain('onclick=');
    expect(html).not.toContain('alert(1)');
    expect(html).not.toContain('tracker.example');
    expect(html).toContain('/api/workspace/messages/email%3Amail-1/attachments/att-png?inline=1&amp;cid_session=session-user-1');
    expect(html).toContain('&amp;cid_signature=');
    expect(html).not.toContain('/attachments/att-svg');
    expect(html).toContain('title="https://example.com/login"');
    expect(html).not.toContain('fm-link-notices');
    expect(html).not.toContain('fm-privacy-note');
  });

  test('preserves presentation without permitting CSS resource requests in Unsafe HTML', async () => {
    const { database, env } = fixture();
    database.query('UPDATE email_messages SET html_body = ? WHERE id = ?').run(
      '<style>.card{background:url(https://tracker.example/css);color:#123456}@import "https://tracker.example/import";</style><table class="card" cellpadding="0" cellspacing="0"><tr><td style="padding:24px;background-color:#eee">Newsletter</td></tr></table>',
      'mail-1'
    );
    const response = await GET_HTML(event('/api/workspace/messages/email:mail-1/html?mode=unsafe', env, { id: 'email:mail-1' }));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('.fm-email-content .fm-user-card{color:#123456}');
    expect(html).toContain('style="padding:24px;background-color:#eee"');
    expect(html).toContain('<meta name="color-scheme" content="light">');
    expect(html).not.toContain('tracker.example');
    expect(html).not.toContain('th, td { border:');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("font-src 'none'");
  });

  test('retains the visible empty-body fallback after all sender content is removed', async () => {
    const { database, env } = fixture();
    database.query('UPDATE email_messages SET html_body = ? WHERE id = ?').run(
      '<style>p{display:none}</style><script>evil</script>', 'mail-1'
    );
    const response = await GET_HTML(event('/api/workspace/messages/email:mail-1/html', env, { id: 'email:mail-1' }));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('这封邮件没有可显示的 HTML 正文。');
    expect(html).not.toContain('display:none');
    expect(html).not.toContain('evil');
  });

  test('loads only HTTPS remote images in explicitly selected Unsafe HTML', async () => {
    const { env } = fixture();
    const response = await GET_HTML(event(
      '/api/workspace/messages/email:mail-1/html?mode=unsafe',
      env,
      { id: 'email:mail-1' }
    ));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self' https://flaremail.test https:");
    expect(response.headers.get('content-security-policy')).not.toContain('http:');
    expect(html).toContain('https://tracker.example/pixel');
    expect(html).not.toContain('http://insecure.example/pixel');
    expect(html).toContain('<title>不安全 HTML 邮件视图</title>');
    expect(html).not.toContain('fm-privacy-note');
    expect(html).not.toContain('fm-link-notices');
    expect(html).not.toContain('onclick=');
    expect(html).not.toContain('alert(1)');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("form-action 'none'");
    expect(response.headers.get('content-security-policy')).toContain("frame-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(response.headers.get('content-security-policy')).not.toContain('allow-scripts');
    expect(response.headers.get('content-security-policy')).not.toContain('allow-same-origin');
  });

  test.each(['?remote=1', '?mode=safe&remote=1', '?mode=UNSAFE', '?mode=unknown'])('never enables remote images through %s', async (query) => {
    const { env } = fixture();
    const response = await GET_HTML(event(
      `/api/workspace/messages/email:mail-1/html${query}`,
      env,
      { id: 'email:mail-1' }
    ));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<title>安全 HTML 邮件视图</title>');
    expect(html).not.toContain('tracker.example');
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self' https://flaremail.test;");
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  test.each(['safe', 'unsafe'])('blocks active content and unsafe URLs in %s mode', async (mode) => {
    const { database, env } = fixture();
    database.query('UPDATE email_messages SET html_body = ? WHERE id = ?').run(
      '<p onmouseover="alert(1)">Readable</p><form action="https://tracker.example/post"><input name="secret"></form><iframe src="https://tracker.example/frame"></iframe><svg onload="alert(1)"></svg><a href="javascript:alert(1)">Bad link</a><img src="data:image/svg+xml,bad">',
      'mail-1'
    );
    const response = await GET_HTML(event(
      `/api/workspace/messages/email:mail-1/html?mode=${mode}`,
      env,
      { id: 'email:mail-1' }
    ));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Readable');
    expect(html).not.toMatch(/onmouseover|alert\(1\)|<form|<input|<iframe|<svg|javascript:|data:image|tracker\.example/u);
  });

  test.each(['safe', 'unsafe'])('requires authentication for %s mode', async (mode) => {
    const { env } = fixture();
    const response = await GET_HTML(event(
      `/api/workspace/messages/email:mail-1/html?mode=${mode}`,
      env,
      { id: 'email:mail-1' },
      null
    ));

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self' https://flaremail.test;");
    expect(await response.text()).not.toContain('Safe fallback');
  });

  test.each(['safe', 'unsafe'])('does not reveal another owner\'s HTML or attachment records in %s mode', async (mode) => {
    const { env } = fixture();
    const html = await GET_HTML(event(
      `/api/workspace/messages/email:mail-1/html?mode=${mode}`,
      env,
      { id: 'email:mail-1' },
      'user-2'
    ));
    const attachment = await GET_ATTACHMENT(event(
      '/api/workspace/messages/email:mail-1/attachments/att-png?inline=1',
      env,
      { id: 'email:mail-1', attachmentId: 'att-png' },
      'user-2'
    ));

    expect(html.status).toBe(404);
    expect(attachment.status).toBe(404);
  });

  test('serves only owned safe image MIME types inline and forces SVG to download', async () => {
    const { env } = fixture();
    const png = await GET_ATTACHMENT(event(
      '/api/workspace/messages/email:mail-1/attachments/att-png?inline=1',
      env,
      { id: 'email:mail-1', attachmentId: 'att-png' }
    ));
    const svg = await GET_ATTACHMENT(event(
      '/api/workspace/messages/email:mail-1/attachments/att-svg?inline=1',
      env,
      { id: 'email:mail-1', attachmentId: 'att-svg' }
    ));

    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(png.headers.get('content-disposition')).toStartWith('inline;');
    expect(png.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await png.arrayBuffer()).toHaveLength(3);

    expect(svg.status).toBe(200);
    expect(svg.headers.get('content-type')).toBe('application/octet-stream');
    expect(svg.headers.get('content-disposition')).toStartWith('attachment;');
    expect(await svg.text()).toBe('<svg>');
  });

  test('serves a CID image without ambient cookies only through its scoped capability', async () => {
    const { env } = fixture();
    const htmlResponse = await GET_HTML(event(
      '/api/workspace/messages/email:mail-1/html',
      env,
      { id: 'email:mail-1' }
    ));
    const html = await htmlResponse.text();
    const source = html.match(/src="([^"]*attachments\/att-png[^"]*)"/u)?.[1].replaceAll('&amp;', '&');
    expect(source).toBeTruthy();

    const authorized = await GET_ATTACHMENT(event(
      source!,
      env,
      { id: 'email:mail-1', attachmentId: 'att-png' },
      null
    ));
    const tampered = await GET_ATTACHMENT(event(
      source!.replace('/att-png?', '/att-svg?'),
      env,
      { id: 'email:mail-1', attachmentId: 'att-svg' },
      null
    ));

    expect(authorized.status).toBe(200);
    expect(authorized.headers.get('content-type')).toBe('image/png');
    expect(tampered.status).toBe(401);
    const params = { id: 'email:mail-1', attachmentId: 'att-png' };
    const changed = new URL(source!, 'https://flaremail.test');
    changed.searchParams.set('cid_signature', 'invalid');
    expect((await GET_ATTACHMENT(event(changed.pathname + changed.search, env, params))).status).toBe(401);
    expect((await GET_ATTACHMENT(event(source! + '&entityKind=inbound&folder=inbox', env, params, null))).status).toBe(400);
    expect((await GET_ATTACHMENT(event(source! + '&inline=1', env, params, null))).status).toBe(400);
  });
});
