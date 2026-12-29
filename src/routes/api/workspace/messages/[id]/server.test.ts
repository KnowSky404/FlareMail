import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { GET } from './+server';
import { GET as getBody } from './body/+server';
import { BODY_LIMITS, prepareBodyObject, projectBody } from '$lib/server/body';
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
  const replyProof={kind:'flaremail-reply-authority-v1',sender:{name:'Sender',address:'sender@example.test'},
    replyTo:null,thread:{parent:null,inReplyTo:null,references:null}};
  update.run(JSON.stringify([proof, list,replyProof]));
  const detail=await (await getDetail(ownerEvent)).json();
  expect(detail).toMatchObject({ data: { detail: { headers: [list], unsubscribe: { url, oneClick: true } } } });
  expect(JSON.stringify(detail)).not.toContain(replyProof.kind);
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
  update.run(JSON.stringify([proof, list,{kind:'flaremail-reply-authority-v1',
    sender:{name:'Sender',address:'sender@example.test'},replyTo:null,thread:{parent:null,inReplyTo:null,references:null}}]));
  expect((await frame('user-2')).status).toBe(404);
  expect((await frame('user-1', 'https://other.example.test')).status).toBe(409);
  const response = await frame('user-1');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-security-policy')).toContain(`connect-src ${origin};`);
  expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
  const html=await response.text();
  expect(html).toContain('fetch("https://lists.example.test/leave?token=mail"');
  expect(html).not.toContain('flaremail-reply-authority-v1');
  db.query(`INSERT INTO workspace_email_states
    (id, user_id, email_message_id, quarantined_at)
    VALUES ('state-quarantined', 'user-1', 'email-deep', '2026-09-09T12:01:00.000Z')`).run();
  expect((await frame('user-1')).status).toBe(404);
});

describe('typed body reads', () => {
  const sent = 'entityKind=message&folder=sent';
  const inbound = 'entityKind=inbound&folder=inbox';
  const draft = 'entityKind=draft&folder=drafts';

  function setup() {
    const { db, env } = fixture();
    db.exec(`INSERT INTO workspace_messages
      (id, user_id, folder, from_name, from_email, to_name, to_email, sent_at, body, bcc_json, html_body)
      VALUES ('shared', 'user-1', 'sent', '', '', '', '', '2026-01-01', 'sent text', '["bcc-private"]', '<p>private html</p>'),
             ('email:email-deep', 'user-1', 'inbox', '', '', '', '', '2026-01-01', 'workspace text', '[]', '');
      INSERT INTO workspace_drafts (id, user_id, body)
        VALUES ('shared', 'user-1', 'draft text'), ('only-draft', 'user-1', 'private draft');
      UPDATE email_messages SET text_body = 'inbound text' WHERE id = 'email-deep'`);
    const read = (params: string, id = 'shared', owner = 'user-1') => {
      const value = event(env, owner, id) as unknown as { url: URL; request: Request };
      value.url = new URL(`https://flaremail.test/api/workspace/messages/${encodeURIComponent(id)}/body?${params}`);
      value.request = new Request(value.url);
      return getBody(value as never);
    };
    return { db, env, read };
  }

  test('resolves the requested kind even across identical public IDs and never falls back to a draft', async () => {
    const { read } = setup();
    for (const [query, id, body] of [
      [sent, 'shared', 'sent text'], [draft, 'shared', 'draft text'], [inbound, 'email:email-deep', 'inbound text'],
      ['entityKind=message&folder=inbox', 'email:email-deep', 'workspace text']
    ]) {
      const response = await read(query, id);
      expect(response.status).toBe(200);
      const payload = await response.json() as { data: unknown };
      expect(payload.data).toEqual({ id, ...Object.fromEntries(new URLSearchParams(query)), ownerUserId: 'user-1',
        body, bodyState: 'text', attachments: [] });
      expect((await read(query, id, 'user-2')).status).toBe(404);
    }
    expect((await read('', 'only-draft')).status).toBe(404);
    expect((await read(sent, 'only-draft')).status).toBe(404);
    expect((await read('entityKind=message&folder=inbox')).status).toBe(404);
  });

  test('rejects partial, duplicate, mixed and unknown scopes without downgrading to a Web read', async () => {
    const { read } = setup();
    for (const params of ['folder=sent', 'entityKind=message', sent + '&folder=sent', sent + '&trash=1',
      'trash=1', 'folder=drafts&entityKind=message', 'owner=user-1', 'entityKind=inbound&folder=inbox',
      'entityKind=unknown&folder=inbox', 'folder=sent&trash=0']) {
      const response = await read(params);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toMatch(/sent text|draft text|private/u);
    }
  });

  test('uses separate Web trash scope and rejects inactive, restored and quarantined targets', async () => {
    const { db, read } = setup();
    expect((await read('')).status).toBe(200);
    expect((await read('trash=1&folder=sent')).status).toBe(404);
    db.exec(`UPDATE workspace_messages SET deleted_at = 'gone';
      UPDATE workspace_drafts SET deleted_at = 'gone';
      INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at)
        VALUES ('state', 'user-1', 'email-deep', 'quarantined')`);
    for (const params of ['', sent, draft, 'trash=1&folder=inbox']) expect((await read(params)).status).toBe(404);
    expect((await read(inbound, 'email:email-deep')).status).toBe(404);
    db.exec("UPDATE workspace_email_states SET quarantined_at = NULL, deleted_at = 'gone'");
    expect((await read(inbound, 'email:email-deep')).status).toBe(404);
    for (const [folder, body] of [['sent', 'sent text'], ['drafts', 'draft text']]) {
      const params = 'trash=1&folder=' + folder;
      expect(await (await read(params)).json()).toMatchObject({ data: { body } });
      expect((await read(params, 'shared', 'user-2')).status).toBe(404);
    }
    db.exec('UPDATE workspace_messages SET deleted_at = NULL');
    expect((await read('trash=1&folder=sent')).status).toBe(404);
  });

  async function tiered(text: string, duringRead?: (db: Database) => void) {
    const { db, env, read } = setup();
    const object = (await prepareBodyObject('workspace_message', 'shared', text, 'private html', { force: true }))!;
    db.query(`INSERT INTO mail_body_objects
      (id, owner_user_id, entity_type, entity_id, r2_key, size_bytes, sha256, state, created_at, updated_at)
      VALUES (?, 'user-1', 'workspace_message', 'shared', ?, ?, ?, 'active', 'v1', 'v1')`)
      .run(object.id, object.key, object.sizeBytes, object.sha256);
    db.query("UPDATE workspace_messages SET body_object_id = ? WHERE id = 'shared'").run(object.id);
    let reads = 0;
    Object.assign(env, { BUCKET: { async get(key: string) {
      reads++;
      if (key !== object.key) return null;
      duringRead?.(db);
      return { size: object.sizeBytes, arrayBuffer: async () => object.bytes.slice().buffer };
    } } });
    return { db, read, reads: () => reads };
  }

  test('refuses potentially truncated inbound projections including a split UTF-8 boundary', async () => {
    const { db, read } = setup();
    const update = db.query("UPDATE email_messages SET text_body = ? WHERE id = 'email-deep'");
    const limit = BODY_LIMITS.projectionTextBytes;
    for (const text of ['x'.repeat(200 * 1024), ...[1, 2, 3].map((gap) => 'x'.repeat(limit - gap) + '📩')]) {
      update.run(projectBody(text).textBody);
      const response = await read(inbound, 'email:email-deep');
      expect(response.status).toBe(409);
      expect(await response.text()).not.toContain('xxxx');
    }
    update.run('x'.repeat(limit - 4));
    expect((await read(inbound, 'email:email-deep')).status).toBe(200);
  });

  test('reads the canonical text and discards it if the inbound row becomes quarantined during I/O', async () => {
    const text = '已验证正文 📩';
    const { db, env, read } = setup();
    const object = (await prepareBodyObject('email_message', 'email-deep', text, '', { force: true }))!;
    db.query(`INSERT INTO mail_body_objects
      (id, owner_user_id, entity_type, entity_id, r2_key, size_bytes, sha256, state, created_at, updated_at)
      VALUES (?, 'user-1', 'email_message', 'email-deep', ?, ?, ?, 'active', 'v1', 'v1')`)
      .run(object.id, object.key, object.sizeBytes, object.sha256);
    db.query("UPDATE email_messages SET body_object_id = ? WHERE id = 'email-deep'").run(object.id);
    let quarantine = false;
    Object.assign(env, { BUCKET: { async get() {
      if (quarantine) db.exec(`INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at)
        VALUES ('state', 'user-1', 'email-deep', 'quarantined')`);
      return { size: object.sizeBytes, arrayBuffer: async () => object.bytes.slice().buffer };
    } } });
    expect(await (await read(inbound, 'email:email-deep')).json()).toMatchObject({ data: { body: text, bodyState: 'text' } });
    quarantine = true;
    const response = await read(inbound, 'email:email-deep');
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(text);
  });

  test('distinguishes verified empty text from missing and corrupt objects without projection fallback', async () => {
    const { db, read } = await tiered('');
    expect(await (await read(sent)).json()).toMatchObject({ data: { body: '', bodyState: 'empty' } });
    db.exec("UPDATE mail_body_objects SET sha256 = 'bad'");
    const corrupt = await read(sent);
    expect(corrupt.status).toBe(409);
    expect(await corrupt.text()).not.toMatch(/sent text|private html|body\/v1/u);
    db.exec('DELETE FROM mail_body_objects');
    expect((await read(sent)).status).toBe(404);
  });

  test('does not read R2 for a foreign, misbound or inactive body pointer', async () => {
    const { db, read, reads } = await tiered('secret');
    for (const change of ["owner_user_id = 'user-2'", "entity_type = 'draft'", "entity_id = 'other'", "state = 'delete_pending'"]) {
      db.exec("UPDATE mail_body_objects SET owner_user_id = 'user-1', entity_type = 'workspace_message', entity_id = 'shared', state = 'active'");
      db.exec('UPDATE mail_body_objects SET ' + change);
      expect((await read(sent)).status).toBe(404);
    }
    expect(reads()).toBe(0);
  });

  for (const change of [
    "workspace_messages SET deleted_at = 'gone'", "workspace_messages SET folder = 'inbox'",
    "workspace_messages SET updated_at = 'v2'", "workspace_messages SET user_id = 'other'",
    'workspace_messages SET body_object_id = NULL', "mail_body_objects SET state = 'delete_pending'",
    "mail_body_objects SET r2_key = 'replaced'", "mail_body_objects SET sha256 = 'replaced'"
  ]) {
    test('discards the prior canonical body after concurrent ' + change, async () => {
      const { read, reads } = await tiered('secret', (db) => db.exec('UPDATE ' + change));
      const response = await read(sent);
      expect(reads()).toBe(1);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toMatch(/secret|sent text|body\/v1|private html/u);
    });
  }
});
