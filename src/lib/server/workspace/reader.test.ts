import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { WorkspaceContext } from './shared';
import { buildWorkspaceBackHref, readWorkspaceMessage } from './reader';

class Statement {
  private values: SQLQueryBindings[] = [];

  constructor(private readonly db: Database, private readonly sql: string) {}

  bind(...values: unknown[]) {
    this.values = values as SQLQueryBindings[];
    return this as unknown as D1PreparedStatement;
  }

  async first<T>() {
    return (this.db.query(this.sql).get(...this.values) as T | null) ?? null;
  }
}

class D1 {
  constructor(readonly db: Database) {}

  prepare(sql: string) {
    return new Statement(this.db, sql) as unknown as D1PreparedStatement;
  }
}

const profile = {
  name: 'Owner', role: 'Owner', email: 'owner@example.test', company: '', location: '', timezone: 'UTC',
  forwardingEnabled: false, signature: ''
};

const session = (userId: string): WorkspaceContext => ({
  id: `session-${userId}`,
  userId,
  storage: 'd1',
  incomingSequence: 0,
  createdAt: '',
  updatedAt: '',
  profile
});

const databases: Database[] = [];

function fixture() {
  const db = new Database(':memory:');
  databases.push(db);
  db.exec(readFileSync(new URL('../../../../schema.sql', import.meta.url), 'utf8'));
  db.query(`INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone)
    VALUES ('user-1', 'owner@example.test', 'Owner', 'Owner', 'owner@example.test', '', '', 'UTC'),
      ('user-2', 'other@example.test', 'Other', 'Member', 'other@example.test', '', '', 'UTC')`).run();
  db.query(`INSERT INTO workspace_messages
    (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at, labels_json)
    VALUES ('workspace-1', 'user-1', 'sent', 'Owner', 'owner@example.test', 'Reader', 'reader@example.test',
      'Workspace subject', 'Workspace preview', 'private workspace body', '2026-09-12T12:00:00.000Z', '[]')`).run();
  db.query(`INSERT INTO email_messages
    (id, message_id, "from", "to", subject, "timestamp", snippet, text_body, html_body, raw_key, raw_size, dedupe_key, owner_user_id)
    VALUES ('inbound-1', '<inbound@example.test>', 'Sender <sender@example.test>', 'owner@example.test',
      'Inbound subject', '2026-09-12T13:00:00.000Z', 'Inbound preview', 'private inbound body', '<p>private</p>',
      'raw/inbound-1', 20, 'dedupe-inbound-1', 'user-1')`).run();
  return { db, env: { DB: new D1(db) } as unknown as CloudflareEnv };
}

afterEach(() => {
  while (databases.length) databases.pop()?.close();
});

describe('standalone message reader', () => {
  test('returns owner-scoped metadata without exposing the canonical body', async () => {
    const value = fixture();
    const workspace = await readWorkspaceMessage(value.env, session('user-1'), 'workspace-1');
    const inbound = await readWorkspaceMessage(value.env, session('user-1'), 'email:inbound-1');

    expect(workspace).toMatchObject({ id: 'workspace-1', source: 'workspace', subject: 'Workspace subject', body: '' });
    expect(inbound).toMatchObject({ id: 'email:inbound-1', source: 'inbound', subject: 'Inbound subject', body: '' });
  });

  test('returns retry metadata for a Sent message opened directly', async () => {
    const { db, env } = fixture();
    const key = 'flaremail:send:workspace-1';
    const startedAt = '2026-09-12T12:00:00.000Z';
    db.exec(`
      INSERT INTO workspace_delivery_statuses (message_id, user_id, status, attempts, idempotency_key, last_event)
      VALUES ('workspace-1', 'user-1', 'delayed', 1, '${key}', 'submission');
      INSERT INTO workspace_delivery_attempts (id, message_id, user_id, attempt_number, status, started_at)
      VALUES ('attempt', 'workspace-1', 'user-1', 1, 'delayed', '${startedAt}');
    `);
    expect(await readWorkspaceMessage(env, session('user-1'), 'workspace-1')).toMatchObject({
      body: '', deliveryStatus: 'delayed', deliveryIdempotencyKey: key, deliveryAttemptStartedAt: startedAt
    });
  });

  test('reports stored quarantine state even for a direct reader URL', async () => {
    const value = fixture();
    value.db.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at)
      VALUES ('quarantine', 'user-1', 'inbound-1', '2026-11-01T00:00:00.000Z')`).run();
    const message = await readWorkspaceMessage(value.env, session('user-1'), 'email:inbound-1');
    expect(message?.quarantinedAt).toBe('2026-11-01T00:00:00.000Z');
    expect(buildWorkspaceBackHref(new URL('https://flaremail.test/messages/email%3Ainbound-1'), message!))
      .toBe('/?folder=settings&message=email%3Ainbound-1&tab=blocked#quarantine');
    value.db.query("UPDATE workspace_email_states SET quarantined_at = NULL WHERE id = 'quarantine'").run();
    expect((await readWorkspaceMessage(value.env, session('user-1'), 'email:inbound-1'))?.quarantinedAt).toBeNull();
  });

  test('unifies missing, foreign, and deleted messages as hidden', async () => {
    const value = fixture();
    expect(await readWorkspaceMessage(value.env, session('user-2'), 'workspace-1')).toBeNull();
    expect(await readWorkspaceMessage(value.env, session('user-1'), 'missing')).toBeNull();

    value.db.query(`UPDATE workspace_messages SET deleted_at = '2026-09-12T14:00:00.000Z' WHERE id = 'workspace-1'`).run();
    value.db.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, deleted_at)
      VALUES ('state-1', 'user-1', 'inbound-1', '2026-09-12T14:00:00.000Z')`).run();

    expect(await readWorkspaceMessage(value.env, session('user-1'), 'workspace-1')).toBeNull();
    expect(await readWorkspaceMessage(value.env, session('user-1'), 'email:inbound-1')).toBeNull();
  });

  test('preserves only the safe workspace query contract in the return link', () => {
    const url = new URL('https://flaremail.test/messages/workspace-1?folder=sent&q=from%3Areader%40example.test&filter=starred&message=other&body=private&token=secret');
    const message = {
      id: 'workspace-1', folder: 'sent', source: 'workspace', archivedAt: null
    } as Parameters<typeof buildWorkspaceBackHref>[1];

    expect(buildWorkspaceBackHref(url, message)).toBe('/?folder=sent&message=workspace-1&q=from%3Areader%40example.test&filter=starred');
    expect(buildWorkspaceBackHref(url, message)).not.toContain('body=');
    expect(buildWorkspaceBackHref(url, message)).not.toContain('token=');
  });
});

test('reader retains validated category, identity, and label return context', () => {
  const message = { id: 'inbox-1', folder: 'inbox', source: 'workspace', archivedAt: null } as Parameters<typeof buildWorkspaceBackHref>[1];
  expect(buildWorkspaceBackHref(new URL('https://flaremail.test/messages/inbox-1?folder=inbox&category=promotions&identity=address%3Aaddress-1'), message))
    .toBe('/?folder=inbox&message=inbox-1&category=promotions&identity=address%3Aaddress-1');
  expect(buildWorkspaceBackHref(new URL('https://flaremail.test/messages/inbox-1?folder=label&label=project-1&identity=domain%3Adomain-1'), message))
    .toBe('/?folder=label&message=inbox-1&identity=domain%3Adomain-1&label=project-1');
  expect(buildWorkspaceBackHref(new URL('https://flaremail.test/messages/inbox-1?folder=starred&category=promotions'), message))
    .toBe('/?folder=starred&message=inbox-1');
  expect(buildWorkspaceBackHref(new URL('https://flaremail.test/messages/inbox-1?folder=label&label=../bad&identity=token%3Asecret&category=spam'), message))
    .toBe('/?folder=inbox&message=inbox-1');
});

test('reader retains only validated quarantine page context', () => {
  const message = { id: 'email:inbound-1', folder: 'inbox', source: 'inbound', archivedAt: null } as Parameters<typeof buildWorkspaceBackHref>[1];
  const valid = new URL('https://flaremail.test/messages/email%3Ainbound-1?folder=settings&tab=blocked&quarantineCursor=cursor_2&quarantinePage=3&quarantineDirection=previous#quarantine');
  expect(buildWorkspaceBackHref(valid, message)).toBe('/?folder=settings&message=email%3Ainbound-1&tab=blocked&quarantineCursor=cursor_2&quarantinePage=3&quarantineDirection=previous#quarantine');
  valid.searchParams.set('quarantineCursor', '../bad');
  expect(buildWorkspaceBackHref(valid, message)).not.toContain('quarantineCursor');
  valid.searchParams.set('quarantineCursor', 'cursor_2');
  valid.searchParams.set('quarantinePage', '-1');
  expect(buildWorkspaceBackHref(valid, message)).not.toContain('quarantineCursor');
});

test('returns to the same Sent attention filter from an independent reader', () => {
  const value = { id: 'sent-1', folder: 'sent' } as Parameters<typeof buildWorkspaceBackHref>[1];
  expect(buildWorkspaceBackHref(new URL('https://flaremail.test/messages/sent-1?folder=sent&filter=attention'), value))
    .toBe('/?folder=sent&message=sent-1&filter=attention');
});
