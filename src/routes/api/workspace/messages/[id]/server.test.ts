import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { GET } from './+server';
import { FLAREMAIL_SCHEMA_VERSION } from '$lib/server/db/schema-version';
import type { WorkspaceContext } from '$lib/server/workspace/shared';

class Statement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly db: Database, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.db.query(this.sql).get(...this.values) as T | null) ?? null; }
  async all<T>() { return { results: this.db.query(this.sql).all(...this.values) as T[] }; }
  async run() { const result = this.db.query(this.sql).run(...this.values); return { meta: { changes: Number(result.changes) } }; }
}

class D1 {
  constructor(readonly db: Database) {}
  prepare(sql: string) { return new Statement(this.db, sql) as unknown as D1PreparedStatement; }
  async batch(statements: D1PreparedStatement[]) {
    return this.db.transaction(() => statements.map((statement) => (statement as unknown as Statement).run()))();
  }
}

const session = (userId: string): WorkspaceContext => ({
  id: 'session',
  userId,
  storage: 'd1',
  incomingSequence: 0,
  createdAt: '',
  updatedAt: '',
  profile: {
    name: 'Owner', role: 'Owner', email: 'owner@example.test', company: '', location: '', timezone: 'UTC',
    forwardingEnabled: false, signature: ''
  }
});

const databases: Database[] = [];

function fixture() {
  const db = new Database(':memory:');
  databases.push(db);
  db.exec(readFileSync(new URL('../../../../../../schema.sql', import.meta.url), 'utf8'));
  db.query("INSERT INTO workspace_schema_metadata VALUES ('flaremail', ?, '2026-10-09T00:00:00Z')").run(FLAREMAIL_SCHEMA_VERSION);
  db.query(`INSERT INTO workspace_users
    (id, login_email, name, role, email, company, location, timezone, forwarding_enabled, signature, incoming_sequence)
    VALUES ('user-1', 'owner@example.test', 'Owner', 'Owner', 'owner@example.test', '', '', 'UTC', 0, '', 0),
      ('user-2', 'other@example.test', 'Other', 'Member', 'other@example.test', '', '', 'UTC', 0, '', 0)`).run();
  db.query(`INSERT INTO email_messages
    (id, message_id, "from", "to", subject, "timestamp", snippet, raw_key, dedupe_key, owner_user_id)
    VALUES ('email-deep', '<deep@example.test>', 'Sender <sender@example.test>', 'owner@example.test',
      'Deep target', '2026-09-09T12:00:00.000Z', 'Target preview', 'raw/email-deep', 'dedupe-deep', 'user-1')`).run();
  return { db, env: { DB: new D1(db) } };
}

function event(env: { DB: D1 }, userId: string, id: string) {
  return {
    request: new Request(`https://flaremail.test/api/workspace/messages/${encodeURIComponent(id)}`),
    url: new URL(`https://flaremail.test/api/workspace/messages/${encodeURIComponent(id)}`),
    params: { id },
    locals: { workspaceSession: session(userId) },
    platform: { env }
  } as never;
}

afterEach(() => { while (databases.length) databases.pop()?.close(); });

describe('workspace message metadata API', () => {
  test('returns owner-scoped metadata without loading the canonical body', async () => {
    const value = fixture();
    const response = await GET(event(value.env, 'user-1', 'email:email-deep'));
    expect(response.status).toBe(200);
    const payload = await response.json() as { data: { message: { id: string; subject: string; body: string }; metrics: { inboxCount: number } } };
    expect(payload.data.message).toMatchObject({ id: 'email:email-deep', subject: 'Deep target', body: '' });
    expect(payload.data.metrics.inboxCount).toBe(1);
  });

  test('does not reveal another owner or a deleted inbound message', async () => {
    const value = fixture();
    expect((await GET(event(value.env, 'user-2', 'email:email-deep'))).status).toBe(404);
    value.db.query(`INSERT INTO workspace_email_states
      (id, user_id, email_message_id, deleted_at) VALUES ('state-deleted', 'user-1', 'email-deep', '2026-09-09T12:01:00.000Z')`).run();
    expect((await GET(event(value.env, 'user-1', 'email:email-deep'))).status).toBe(404);
  });
});

test('returns body-free workspace inbox/sent metadata for deep links and preserves identities/categories', async () => {
  const { db, env } = fixture();
  db.query(`INSERT INTO workspace_messages
    (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at,
      labels_json, sender_address_id, recipient_address_id, inbox_category_v2)
    VALUES ('workspace-deep', 'user-1', 'inbox', 'Sender', 'sender@example.test', 'Owner', 'owner@example.test',
      'Deep workspace target', 'Preview', 'canonical private body must not be included', '2026-09-09T12:00:00.000Z',
      '[]', NULL, 'address-owner', 'updates'),
      ('workspace-sent', 'user-1', 'sent', 'Owner', 'owner@example.test', 'Reader', 'reader@example.test',
      'Sent target', 'Sent preview', 'private sent body', '2026-09-09T13:00:00.000Z',
      '[]', 'address-sender', NULL, NULL)`).run();
  const inbox = await GET(event(env, 'user-1', 'workspace-deep'));
  expect(inbox.status).toBe(200);
  const inboxPayload = await inbox.json();
  expect(inboxPayload).toMatchObject({ data: { message: {
    id: 'workspace-deep', source: 'workspace', folder: 'inbox', body: '',
    fromEmail: 'sender@example.test', recipientAddressId: 'address-owner', inboxCategory: 'updates', inboxCategoryOverride: 'updates'
  } } });
  expect(JSON.stringify(inboxPayload)).not.toContain('canonical private body');
  const sent = await GET(event(env, 'user-1', 'workspace-sent'));
  expect(sent.status).toBe(200);
  expect(await sent.json()).toMatchObject({ data: { message: {
    id: 'workspace-sent', folder: 'sent', body: '', senderAddressId: 'address-sender', fromEmail: 'owner@example.test'
  } } });
  expect((await GET(event(env, 'user-2', 'workspace-deep'))).status).toBe(404);
  db.query(`UPDATE workspace_messages SET deleted_at = '2026-09-09T14:00:00.000Z' WHERE id = 'workspace-deep'`).run();
  expect((await GET(event(env, 'user-1', 'workspace-deep'))).status).toBe(404);
  db.query(`INSERT INTO workspace_drafts (id, user_id, to_email, subject, body)
    VALUES ('draft-hidden', 'user-1', 'reader@example.test', 'Draft', 'private draft body')`).run();
  expect((await GET(event(env, 'user-1', 'draft-hidden'))).status).toBe(404);
});

test('message metadata GET rejects unauthenticated access for workspace deep links', async () => {
  const { env } = fixture();
  const value = event(env, 'user-1', 'workspace-deep') as unknown as { locals: object };
  value.locals = {};
  expect((await GET(value as never)).status).toBe(401);
});

describe('mailbox metrics and partial flags API', () => {
  function identities(db: Database) {
    db.exec(`INSERT INTO mail_domains (id, owner_user_id, domain_name, cloudflare_zone_id, worker_name)
      VALUES ('domain-owner', 'user-1', 'owner.test', 'zone-owner', 'flaremail'),
        ('domain-other', 'user-2', 'other.test', 'zone-other', 'flaremail');
      INSERT INTO mail_addresses (id, owner_user_id, domain_id, email, local_part)
      VALUES ('address-owner', 'user-1', 'domain-owner', 'mail@owner.test', 'mail'),
        ('address-other', 'user-2', 'domain-other', 'mail@other.test', 'mail');
      UPDATE email_messages SET mail_address_id = 'address-owner', mail_domain_id = 'domain-owner', inbox_category_v2 = 'updates';`);
  }
  function apiEvent(env: { DB: D1 }, path: string, body?: unknown, authenticated = true) {
    const value = event(env, 'user-1', 'email:email-deep') as unknown as Record<string, unknown>;
    value.url = new URL(`https://flaremail.test${path}`);
    value.request = new Request(value.url as URL, body === undefined ? {} : {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!authenticated) value.locals = {};
    return value as never;
  }

  test('reports identity-wide unread counts independently of category/search without mutating reads', async () => {
    const { db, env } = fixture();
    identities(db);
    const { GET: metrics } = await import('../../mailbox/metrics/+server');
    for (const scope of ['address:address-owner', 'domain:domain-owner']) {
      const response = await metrics(apiEvent(env, `/api/workspace/mailbox/metrics?identity=${scope}&category=primary&q=missing`));
      expect(response.status).toBe(200);
      expect(response.headers.get('server-timing')).toContain('total;dur=');
      expect(await response.json()).toMatchObject({ data: { metrics: { inboxCount: 1, unreadCount: 1 },
        metricsScope: { identityFilter: { kind: scope.split(':')[0], id: scope.split(':')[1] } } } });
    }
    expect(db.query('SELECT COUNT(*) AS count FROM workspace_email_states').get()).toEqual({ count: 0 });
    expect((await metrics(apiEvent(env, '/api/workspace/mailbox/metrics', undefined, false))).status).toBe(401);
    expect((await metrics(apiEvent(env, '/api/workspace/mailbox/metrics?identity=address:address-other'))).status).toBe(404);
    expect((await metrics(apiEvent(env, '/api/workspace/mailbox/metrics?identity=invalid'))).status).toBe(400);
  });

  test('validates flags/identity before writing and returns scoped body-free partial updates', async () => {
    const { db, env } = fixture();
    identities(db);
    const { PATCH } = await import('./flags/+server');
    const path = '/api/workspace/messages/email%3Aemail-deep/flags';
    expect((await PATCH(apiEvent(env, path, { read: true }, false))).status).toBe(401);
    expect((await PATCH(apiEvent(env, path, { read: 'yes' }))).status).toBe(400);
    expect((await PATCH(apiEvent(env, path, {}))).status).toBe(400);
    expect((await PATCH(apiEvent(env, `${path}?identity=address:address-other`, { read: true }))).status).toBe(404);
    expect(db.query('SELECT COUNT(*) AS count FROM workspace_email_states').get()).toEqual({ count: 0 });
    const read = await PATCH(apiEvent(env, `${path}?identity=address:address-owner`, { read: true }));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ data: { message: { read: true, starred: false, body: '' },
      metrics: { inboxCount: 1, unreadCount: 0 }, metricsScope: { identityFilter: { kind: 'address', id: 'address-owner' } } } });
    const star = await PATCH(apiEvent(env, path, { starred: true }));
    expect(await star.json()).toMatchObject({ data: { message: { read: true, starred: true, body: '' } } });
    db.exec("UPDATE workspace_email_states SET deleted_at = '2026-10-09T00:00:00Z'");
    expect((await PATCH(apiEvent(env, path, { read: false }))).status).toBe(404);
  });
});

test('only returns the owned message unsubscribe action and keeps the internal proof private', async () => {
  const { GET: getDetail } = await import('./detail/+server');
  const { db, env } = fixture();
  const url = 'https://lists.example.test/leave?token=mail';
  const list = { name: 'list-unsubscribe', value: `<${url}>` };
  const proof = { name: 'x-flaremail-verified-list-unsubscribe', value: url };
  const update = db.query("UPDATE email_messages SET headers_json = ? WHERE id = 'email-deep'");
  update.run(JSON.stringify([list]));
  const ownerEvent = event(env, 'user-1', 'email:email-deep');
  expect(await (await getDetail(ownerEvent)).json()).toMatchObject({ data: { detail: { unsubscribe: { url, oneClick: false } } } });
  update.run(JSON.stringify([proof, list]));
  expect(await (await getDetail(ownerEvent)).json()).toMatchObject({ data: { detail: { headers: [list], unsubscribe: { url, oneClick: true } } } });
  expect((await getDetail(event(env, 'user-2', 'email:email-deep'))).status).toBe(404);
});

test('isolates confirmed one-click contact to the stored origin for active owned mail', async () => {
  const { GET: getFrame } = await import('./unsubscribe-frame/+server');
  const { db, env } = fixture();
  const origin = 'https://lists.example.test';
  const url = origin + '/leave?token=mail';
  const update = db.query("UPDATE email_messages SET headers_json = ? WHERE id = 'email-deep'");
  const list = { name: 'list-unsubscribe', value: `<${url}>` };
  const proof = { name: 'x-flaremail-verified-list-unsubscribe', value: url };
  function frame(user: string, target = origin) {
    const input = event(env, user, 'email:email-deep') as unknown as Record<string, URL>;
    input.url.searchParams.set('target', target);
    return getFrame(input as never);
  }

  update.run(JSON.stringify([list]));
  expect((await frame('user-1')).status).toBe(404);
  update.run(JSON.stringify([proof, list]));
  expect((await frame('user-2')).status).toBe(404);
  expect((await frame('user-1', 'https://other.example.test')).status).toBe(409);
  const response = await frame('user-1');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-security-policy')).toContain(`connect-src ${origin};`);
  expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
  expect(await response.text()).toContain('fetch("https://lists.example.test/leave?token=mail"');
  db.query(`INSERT INTO workspace_email_states
    (id, user_id, email_message_id, quarantined_at)
    VALUES ('state-quarantined', 'user-1', 'email-deep', '2026-09-09T12:01:00.000Z')`).run();
  expect((await frame('user-1')).status).toBe(404);
});
