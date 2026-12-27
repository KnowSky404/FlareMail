import { restore, restoreList, restoreDetail } from './trash-restore';
import { lookupOrganization, organize, previewOrganization } from './organization';
import { createHash, randomBytes } from 'node:crypto';
import { hashSessionToken } from '$lib/server/auth/token';
import { collectionDetail, collectionPage } from './collection-detail';
import { activeSearchPage, activeSearchBody } from './active-search';
import { prepareBodyObject } from '$lib/server/body';
import { FLAREMAIL_SCHEMA_VERSION } from '$lib/server/db/schema-version';
import { patchWorkspaceMessage } from './message';
import { patchInboundFlags } from '$lib/server/db/messages';
import { getMailboxMetrics } from '$lib/server/db/mailbox';
import { listWorkspaceTrash } from './trash';
import { listQuarantinedMail, releaseQuarantinedMail } from '$lib/server/db/blocked-senders';
import { changeMailboxCategories } from './categories';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SQLQueryBindings } from 'bun:sqlite';
import { loadMailboxPage, loadWorkspaceSnapshot, mutateWorkspaceMailbox } from './mailbox';
import { parseMailboxQuery } from './mailbox-query';
import type { WorkspaceContext } from './shared';
import { buildMailThreads, parseMailSearchQuery } from '$lib/domain/mail';
import { createMailLabel, deleteMailLabel, listMailLabels, renameMailLabel, setMailMessageLabel, setManyMailMessageLabels } from '$lib/server/db/labels';

class TestStatement {
  private bindings: unknown[] = [];

  constructor(private readonly database: Database, private readonly sql: string) {}

  bind(...bindings: unknown[]) {
    if (bindings.length > 100) throw new Error('D1 parameters exceed 100');
    this.bindings = bindings;
    return this as unknown as D1PreparedStatement;
  }

  async all<T>() {
    return { results: this.database.query(this.sql).all(...this.bindings as SQLQueryBindings[]) as T[] };
  }

  async first<T>() {
    return (this.database.query(this.sql).get(...this.bindings as SQLQueryBindings[]) ?? null) as T | null;
  }

  run() {
    const query = this.database.query(this.sql);
    const params = this.bindings as SQLQueryBindings[];
    if (/\bRETURNING id\b/iu.test(this.sql)) {
      const results = query.all(...params);
      return { results, meta: { changes: results.length } };
    }
    const result = query.run(...params);
    return { meta: { changes: Number(result.changes) } };
  }
}

class TestD1 {
  queries: string[] = [];
  beforeBatch?: () => void;
  beforePrepare?: (sql: string) => void;
  constructor(private readonly database: Database) {}
  prepare(sql: string) {
    this.beforePrepare?.(sql);
    this.queries.push(sql);
    return new TestStatement(this.database, sql) as unknown as D1PreparedStatement;
  }

  async batch(statements: D1PreparedStatement[]) {
    this.beforeBatch?.();
    this.database.exec('BEGIN');
    try {
      const results = statements.map((statement) => (statement as unknown as TestStatement).run());
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

const databases: Database[] = [];
afterEach(() => {
  while (databases.length) databases.pop()?.close();
});

function fixture(beforeBlocklistMigration?: (database: Database) => void) {
  const database = new Database(':memory:');
  databases.push(database);
  if (beforeBlocklistMigration) {
    const directory = resolve(import.meta.dir, '../../../../migrations');
    for (const file of readdirSync(directory).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort()) {
      if (file.startsWith('0029_')) break;
      database.exec(readFileSync(resolve(directory, file), 'utf8'));
    }
    beforeBlocklistMigration(database);
    for (const file of readdirSync(directory).filter((name) => /^\d{4}_.+\.sql$/.test(name) && name >= '0029_').sort()) {
      database.exec(readFileSync(resolve(directory, file), 'utf8'));
    }
  } else {
    database.exec(readFileSync(resolve(import.meta.dir, '../../../../schema.sql'), 'utf8'));
  }
  database.exec(`INSERT INTO workspace_sessions (id, user_id, token_hash, expires_at)
    VALUES ('session-1', 'user-1', 'synthetic-hash', '2999-01-01T00:00:00.000Z')`);
  const insertWorkspace = database.query(`
    INSERT INTO workspace_messages (
      id, user_id, folder, from_name, from_email, to_name, to_email,
      subject, preview, body, sent_at, labels_json, is_read, is_starred
    ) VALUES (?, 'user-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)
  `);
  insertWorkspace.run(
    'inbox-z', 'inbox', 'Zed', 'zed@example.test', 'Ada', 'ada@example.test',
    'Alpha incident', 'preview z', 'body z', '2026-08-13T12:00:00.000Z', 0, 1
  );
  insertWorkspace.run(
    'inbox-a', 'inbox', 'Amy', 'amy@example.test', 'Ada', 'ada@example.test',
    'Routine report', 'preview a', 'body a', '2026-08-13T11:00:00.000Z', 1, 0
  );
  insertWorkspace.run(
    'sent-1', 'sent', 'Ada', 'ada@example.test', 'Bob', 'bob@example.test',
    'Delivery report', 'sent preview', 'sent body', '2026-08-13T09:00:00.000Z', 1, 0
  );
  database.query(`UPDATE workspace_messages SET cc = 'Legacy Copy <legacy-copy@example.test>' WHERE id = 'sent-1'`).run();
  database.query(`
    INSERT INTO email_messages (
      id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key,
      text_body, direction
    ) VALUES ('incoming-1', 'user-1', 'Carol <carol@example.test>', 'ada@example.test',
      'Inbound alert', '2026-08-13T13:00:00.000Z', 'incoming preview', 'raw/incoming-1',
      'incoming body', 'inbound')
  `).run();
  database.query(`
    INSERT INTO workspace_drafts (id, user_id, to_email, subject, body, is_starred, updated_at)
    VALUES ('draft-1', 'user-1', 'd@example.test', 'Draft alert', 'draft body', 1,
      '2026-08-13T10:00:00.000Z')
  `).run();
  database.query(`
    INSERT INTO workspace_delivery_statuses (
      message_id, user_id, status, attempts, idempotency_key, provider, last_event, last_event_at
    ) VALUES ('sent-1', 'user-1', 'delivered', 1, 'idem-1', 'resend', 'email.delivered',
      '2026-08-13T09:10:00.000Z')
  `).run();
  database.query(`
    INSERT INTO workspace_outbound_receipts (
      message_id, user_id, provider, result_kind, remote_status, response_preview,
      last_event, last_event_at
    ) VALUES ('sent-1', 'user-1', 'resend', 'accepted', 200, 'accepted',
      'email.delivered', '2026-08-13T09:10:00.000Z')
  `).run();

  const workspace: WorkspaceContext = {
    id: 'session-1',
    userId: 'user-1',
    profile: {
      name: 'Ada', role: 'Operator', email: 'ada@example.test', company: 'Example',
      location: 'Berlin', timezone: 'Europe/Berlin', forwardingEnabled: true, signature: ''
    },
    incomingSequence: 0,
    createdAt: '2026-08-13T00:00:00.000Z',
    updatedAt: '2026-08-13T00:00:00.000Z',
    storage: 'd1'
  };
  return {
    env: { DB: new TestD1(database) as unknown as D1Database, BUCKET: {} as R2Bucket },
    workspace,
    database
  };
}

const query = (folder: 'inbox' | 'sent' | 'drafts', overrides: Record<string, unknown> = {}) => {
  const result = {
    folder,
    section: folder,
    cursor: null,
    limit: 40,
    query: '',
    search: null as ReturnType<typeof parseMailSearchQuery> | null,
    filter: 'all' as const,
    deliveryStatus: null,
    ...overrides
  };
  result.search = result.query ? parseMailSearchQuery(result.query) : null;
  return result;
};

const mutationScope = (
  section: 'inbox' | 'sent' | 'archive' = 'inbox',
  identityFilter: { kind: 'domain' | 'address'; id: string } | null = null,
  threadScope: 'selected' | 'filtered' | 'owner' = 'selected',
  queryText = '',
  filter: 'all' | 'unread' | 'starred' | 'attention' = 'all'
) => ({
  section,
  identityFilter,
  threadScope,
  ...(threadScope === 'filtered' ? { query: queryText, filter } : {})
});

function insertCrossAddressThread(database: Database) {
  database.exec(`
    INSERT INTO mail_domains (id, owner_user_id, domain_name, cloudflare_zone_id, worker_name) VALUES
      ('domain-a', 'user-1', 'alpha.example', 'zone-a', 'flaremail'),
      ('domain-b', 'user-1', 'beta.example', 'zone-b', 'flaremail');
    INSERT INTO mail_addresses (id, owner_user_id, domain_id, email, local_part, receive_enabled, routing_state) VALUES
      ('address-a', 'user-1', 'domain-a', 'ada@alpha.example', 'ada', 1, 'active'),
      ('address-b', 'user-1', 'domain-b', 'ada@beta.example', 'ada', 1, 'active');
    UPDATE email_messages
    SET message_id = '<shared-rfc@example.test>', thread_key = 'shared-rfc',
      mail_domain_id = 'domain-a', mail_address_id = 'address-a'
    WHERE id = 'incoming-1';
    INSERT INTO email_messages (
      id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key,
      text_body, direction, message_id, thread_key, mail_domain_id, mail_address_id
    ) VALUES ('incoming-b', 'user-1', 'Carol <carol@example.test>', 'ada@beta.example',
      'Inbound alert', '2026-08-13T13:00:00.000Z', 'incoming preview', 'raw/incoming-b',
      'incoming body', 'inbound', '<shared-rfc@example.test>', 'shared-rfc', 'domain-b', 'address-b');
    INSERT INTO workspace_messages (
      id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview,
      body, sent_at, labels_json, is_read, is_starred, message_id, thread_key, recipient_address_id
    ) VALUES ('inbox-b', 'user-1', 'inbox', 'Carol', 'carol@example.test', 'Ada',
      'ada@beta.example', 'Inbound alert', 'incoming preview', 'body',
      '2026-08-13T13:00:00.000Z', '[]', 0, 0, '<shared-rfc@example.test>', 'shared-rfc', 'address-b');
    INSERT INTO email_messages (
      id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key,
      text_body, direction, message_id, thread_key, mail_domain_id, mail_address_id
    ) VALUES ('incoming-a-read', 'user-1', 'Carol <carol@example.test>', 'ada@alpha.example',
      'Older shared reply', '2026-08-13T12:30:00.000Z', 'older preview', 'raw/incoming-a-read',
      'older body', 'inbound', '<shared-rfc@example.test>', 'shared-rfc', 'domain-a', 'address-a');
    INSERT INTO workspace_email_states (
      id, user_id, email_message_id, is_read, is_starred, created_at, updated_at
    ) VALUES ('state-incoming-a-read', 'user-1', 'incoming-a-read', 1, 0,
      '2026-08-13T12:30:00.000Z', '2026-08-13T12:30:00.000Z');
  `);
}

describe('quarantined mailbox visibility', () => {
  test('excludes quarantine from views, metrics, search and thread mutations until release', async () => {
    const { env, workspace, database } = fixture();
    const label = await createMailLabel(env.DB, 'user-1', 'Important');
    database.exec(`
      UPDATE email_messages SET thread_key = 'shared' WHERE id = 'incoming-1';
      UPDATE workspace_messages SET thread_key = 'shared' WHERE id = 'inbox-z';
      INSERT INTO workspace_email_states (id, user_id, email_message_id, is_starred, quarantined_at)
        VALUES ('quarantine-state', 'user-1', 'incoming-1', 1, '2026-11-01T00:00:00.000Z');
    `);
    database.query(`INSERT INTO mail_message_labels (owner_user_id, label_id, message_kind, message_id, created_at)
      VALUES ('user-1', ?, 'inbound', 'incoming-1', '2026-11-01T00:00:00.000Z')`).run(label.id);
    const hidden = 'email:incoming-1';
    expect((await loadMailboxPage(env, workspace, query('inbox'))).messages.map((item) => item.id)).not.toContain(hidden);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'Inbound alert' }))).messages.map((item) => item.id)).not.toContain(hidden);
    expect((await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred')))).messages.map((item) => item.id)).not.toContain(hidden);
    expect((await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ folder: 'label', label: label.id })))).messages.map((item) => item.id)).not.toContain(hidden);
    const metrics = await getMailboxMetrics(env.DB, 'user-1');
    expect(metrics.inboxCount).toBe(2);
    expect(metrics.unreadCount).toBe(1);
    expect(metrics.starredCount).toBe(2);
    await mutateWorkspaceMailbox(env, workspace, { action: 'read', messageIds: ['inbox-z'], threadKeys: ['shared'], scope: mutationScope('inbox', null, 'owner') });
    expect(database.query("SELECT is_read FROM workspace_email_states WHERE id = 'quarantine-state'").get()).toEqual({ is_read: 0 });
    // The compatibility bridge can archive quarantine while feature code is rolled back.
    database.query("UPDATE workspace_email_states SET archived_at = '2026-11-02T00:00:00Z' WHERE id = 'quarantine-state'").run();
    await releaseQuarantinedMail(env.DB, 'user-1', 'incoming-1');
    expect((await loadMailboxPage(env, workspace, query('inbox'))).messages.map((item) => item.id)).toContain(hidden);
    expect(database.query("SELECT archived_at FROM workspace_email_states WHERE id = 'quarantine-state'").get()).toEqual({ archived_at: null });
    expect((await getMailboxMetrics(env.DB, 'user-1')).inboxCount).toBe(3);
  });

  test('counts quarantined mail trashed during bridge rollback', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`INSERT INTO workspace_email_states (id, user_id, email_message_id, deleted_at, quarantined_at)
      VALUES ('rollback-trash', 'user-1', 'incoming-1', '2026-11-02T00:00:00Z', '2026-11-01T00:00:00Z')`);
    const trash = await listWorkspaceTrash(env, workspace);
    expect(trash.items.map(({ id }) => id)).toContain('email:incoming-1');
    expect(trash.metrics.trashCount).toBe(1);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'Inbound alert is:trash' }))).messages.map(({ id }) => id)).toContain('email:incoming-1');
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'Inbound alert' }))).messages.map(({ id }) => id)).not.toContain('email:incoming-1');
    expect((await listQuarantinedMail(env.DB, 'user-1', null)).items).toHaveLength(0);
  });

  test('paginates quarantine without crossing owner scope', async () => {
    const { env, database } = fixture();
    for (let i = 0; i < 81; i++) {
      const id = `quarantined-${String(i).padStart(2, '0')}`;
      database.query(`INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key)
        VALUES (?, 'user-1', 'sender@example.test', 'ada@example.test', ?, '2026-11-01T00:00:00.000Z', ?)`)
        .run(id, id, `raw/${id}`);
      database.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at)
        VALUES (?, 'user-1', ?, '2026-11-01T00:00:00.000Z')`).run(`state-${id}`, id);
    }
    const pages = [await listQuarantinedMail(env.DB, 'user-1', null)];
    for (let i = 1; i < 5; i++) pages.push(await listQuarantinedMail(env.DB, 'user-1', pages[i - 1].nextCursor));
    expect(pages.map((page) => page.items.length)).toEqual([20, 20, 20, 20, 1]);
    expect(new Set(pages.flatMap((page) => page.items.map((item) => item.id))).size).toBe(81);
    const sql = (env.DB as unknown as TestD1).queries.at(-1)!;
    const plan = database.query(`EXPLAIN QUERY PLAN ${sql}`).all('user-1', 'user-1', '2026-11-01T00:00:00.000Z', 'quarantined-10', 21) as Array<{ detail: string }>;
    expect(plan.map((step) => step.detail).join(' ')).toMatch(/idx_workspace_email_states_quarantine.*\(quarantined_at,email_message_id\)</u);
    expect(plan.some((step) => step.detail.includes('TEMP B-TREE'))).toBe(false);
    let current = pages[4];
    for (let i = 3; i >= 0; i--) {
      current = await listQuarantinedMail(env.DB, 'user-1', current.previousCursor, 'previous');
      expect(current.items.map((item) => item.id)).toEqual(pages[i].items.map((item) => item.id));
    }
    expect(current.previousCursor).toBeNull();
    await expect(listQuarantinedMail(env.DB, 'user-2', pages[0].nextCursor)).rejects.toMatchObject({ status: 400 });
    await expect(listQuarantinedMail(env.DB, 'user-1', null, 'previous')).rejects.toMatchObject({ status: 400 });
  });
});

describe('D1 mailbox pages', () => {
  test('pages distinct Sent attention from the pending index with Owner, identity and search scope', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);
    database.exec(`
      UPDATE workspace_messages SET sender_address_id = 'address-a' WHERE id = 'sent-1';
      WITH variants(id, owner, sender, subject, deleted_at) AS (VALUES
        ('sent-2', 'user-1', 'address-a', 'Delivery update', NULL),
        ('sent-outside', 'user-1', 'address-b', 'Delivery update', NULL),
        ('sent-no-match', 'user-1', 'address-a', 'Monthly report', NULL),
        ('sent-trash', 'user-1', 'address-a', 'Delivery update', '2026-08-14T00:00:00.000Z'),
        ('sent-foreign', 'user-2', 'address-a', 'Delivery update', NULL),
        ('sent-future', 'user-1', 'address-a', 'Delivery update', NULL)
      )
      INSERT INTO workspace_messages
        (id, user_id, folder, from_name, from_email, to_name, to_email, subject, sent_at, sender_address_id, deleted_at)
      SELECT id, owner, 'sent', '', 'ada@example.test', '', 'bob@example.test', subject, '2026-08-13T09:00:00.000Z', sender, deleted_at
      FROM variants;
      INSERT INTO workspace_delivery_attention (user_id, message_id, kind, attempt_number, eligible_at)
      SELECT user_id, id, 'bounced', 1,
        CASE WHEN id = 'sent-future' THEN '2099-01-01T00:00:00.000Z' ELSE '2026-08-13T09:10:00.000Z' END
      FROM workspace_messages WHERE folder = 'sent';
      INSERT INTO workspace_delivery_attention (user_id, message_id, kind, attempt_number, eligible_at)
      VALUES ('user-1', 'sent-1', 'failed', 1, '2026-08-13T09:10:00.000Z');
    `);

    const unscoped = await loadMailboxPage(env, workspace, query('sent', { filter: 'attention' }));
    expect(unscoped.searchTotal).toBe(4);
    const sql = (env.DB as unknown as TestD1).queries.find((sql) => sql.includes('AS search_total'))!;
    const plan = database.query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(null, null, 'user-1', 'user-1', 'sent', 41).map(({ detail }) => detail);
    const pending = plan.findIndex((step) => /SEARCH a .*workspace_delivery_attention_pending/u.test(step));
    const message = plan.findIndex((step) => /SEARCH m .*\(id=\?\)/u.test(step));
    expect(pending).toBeGreaterThanOrEqual(0);
    expect(message).toBeGreaterThan(pending);

    const params = { folder: 'sent', filter: 'attention', identity: 'address:address-a', q: 'subject:Delivery', limit: '1' };
    const first = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams(params)));
    expect(first.messages.map(({ id }) => id)).toEqual(['sent-2']);
    expect(first.searchTotal).toBe(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ ...params, cursor: first.nextCursor! })));
    expect(second.messages.map(({ id }) => id)).toEqual(['sent-1']);
    expect(second.nextCursor).toBeNull();
  });

  test('reports indexed attachment presence for inbound, workspace, sent and draft rows', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      INSERT INTO workspace_attachments (id, user_id, message_id, filename, content_type, size, r2_key, relation_type) VALUES
        ('inbound-file', 'user-1', 'incoming-1', 'inbound.txt', 'text/plain', 1, 'inbound/file', 'inbound'),
        ('workspace-file', 'user-1', 'inbox-z', 'workspace.txt', 'text/plain', 1, 'workspace/file', 'inbound'),
        ('sent-file', 'user-1', 'sent-1', 'sent.txt', 'text/plain', 1, 'sent/file', 'message'),
        ('draft-file', 'user-1', 'draft-1', 'draft.txt', 'text/plain', 1, 'draft/file', 'draft'),
        ('wrong-relation-file', 'user-1', 'inbox-a', 'draft.txt', 'text/plain', 1, 'wrong-relation/file', 'draft'),
        ('foreign-file', 'user-2', 'inbox-a', 'foreign.txt', 'text/plain', 1, 'foreign/file', 'inbound');
    `);

    const inbox = await loadMailboxPage(env, workspace, query('inbox'));
    expect(inbox.messages.map(({ id, hasAttachments }) => [id, hasAttachments])).toEqual([
      ['email:incoming-1', true], ['inbox-z', true], ['inbox-a', false]
    ]);
    const sent = await loadMailboxPage(env, workspace, query('sent'));
    expect(sent.messages.find(({ id }) => id === 'sent-1')?.hasAttachments).toBe(true);
    const drafts = await loadMailboxPage(env, workspace, query('drafts'));
    expect(drafts.messages.find(({ id }) => id === 'draft-1')?.hasAttachments).toBe(true);

    const datedAttachments = await loadMailboxPage(env, workspace, query('inbox', { query: 'date:2026-08-13 attachment:yes' }));
    expect(datedAttachments.messages.map(({ id }) => id)).toEqual(['email:incoming-1', 'inbox-z']);
    expect(datedAttachments.searchHitFields).toEqual(['attachment', 'date']);
    const withoutAttachments = await loadMailboxPage(env, workspace, query('inbox', { query: 'date:2026-08-13 attachment:no' }));
    expect(withoutAttachments.messages.map(({ id }) => id)).toEqual(['inbox-a']);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'date:2026-08-12 attachment:yes' }))).messages).toEqual([]);
    expect((await loadMailboxPage(env, workspace, query('sent', { query: 'date:2026-08-13 attachment:yes' }))).messages.map(({ id }) => id)).toEqual(['sent-1']);
    expect((await loadMailboxPage(env, workspace, query('drafts', { query: 'date:2026-08-13 attachment:yes' }))).messages.map(({ id }) => id)).toEqual(['draft-1']);
  });

  test('persists Owner labels across all mail sources with bounded cross-folder pagination', async () => {
    const { env, workspace, database } = fixture();
    database.query("INSERT INTO workspace_users (id, name, role) VALUES ('user-1', 'Ada', 'owner'), ('user-2', 'Bob', 'owner')").run();
    const label = await createMailLabel(env.DB, workspace.userId, '  Project   Alpha  ');
    expect(label.name).toBe('Project Alpha');
    expect((await listMailLabels(env.DB, workspace.userId)).map((item) => item.id)).toEqual([label.id]);
    expect(listMailLabels(env.DB, 'user-2')).resolves.toEqual([]);
    expect(createMailLabel(env.DB, workspace.userId, 'project alpha')).rejects.toMatchObject({ status: 409 });
    expect(setMailMessageLabel(env.DB, 'user-2', label.id, { kind: 'workspace', id: 'inbox-z' }, true)).rejects.toMatchObject({ status: 404 });
    for (const target of [
      { kind: 'workspace', id: 'inbox-z' },
      { kind: 'workspace', id: 'sent-1' },
      { kind: 'draft', id: 'draft-1' },
      { kind: 'inbound', id: 'incoming-1' }
    ] as const) {
      expect((await setMailMessageLabel(env.DB, workspace.userId, label.id, target, true))[0]).toEqual(label);
    }
    expect(setMailMessageLabel(env.DB, workspace.userId, label.id, { kind: 'workspace', id: 'missing' }, true)).rejects.toMatchObject({ status: 404 });
    const first = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ folder: 'label', label: label.id, limit: '2' })));
    expect(first.messages.map((item) => item.id)).toEqual(['email:incoming-1', 'inbox-z']);
    expect(first.messages[0]?.userLabels).toEqual([label]);
    expect(first.searchTotal).toBe(4);
    expect(first.hasMore).toBe(true);
    const second = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ folder: 'label', label: label.id, limit: '2', cursor: first.nextCursor! })));
    expect(second.messages.map((item) => item.id)).toEqual(['draft-1', 'sent-1']);
    expect(second.hasMore).toBe(false);
    expect(parseMailboxQuery.bind(null, new URLSearchParams({ folder: 'label', label: 'other-label', cursor: first.nextCursor! }))).toThrow();
    database.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, deleted_at)
      VALUES ('state-1', 'user-1', 'incoming-1', '2026-08-14T00:00:00.000Z')`).run();
    expect(setMailMessageLabel(env.DB, workspace.userId, label.id, { kind: 'inbound', id: 'incoming-1' }, true))
      .rejects.toMatchObject({ status: 404 });
    expect((await renameMailLabel(env.DB, workspace.userId, label.id, 'Project Beta')).name).toBe('Project Beta');
    expect((await setMailMessageLabel(env.DB, workspace.userId, label.id, { kind: 'draft', id: 'draft-1' }, false))).toEqual([]);
    await deleteMailLabel(env.DB, workspace.userId, label.id);
    expect(await listMailLabels(env.DB, workspace.userId)).toEqual([]);
    expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 0 });
    const secondLabel = await createMailLabel(env.DB, workspace.userId, 'Cleanup');
    await setMailMessageLabel(env.DB, workspace.userId, secondLabel.id, { kind: 'workspace', id: 'inbox-a' }, true);
    database.query("DELETE FROM workspace_users WHERE id = 'user-1'").run();
    expect(database.query('SELECT COUNT(*) AS total FROM mail_labels').get()).toEqual({ total: 0 });
    expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 0 });
  });

  test('searches persisted labels across mail sources alongside legacy labels and other filters', async () => {
    const { env, workspace, database } = fixture();
    database.query("UPDATE workspace_messages SET labels_json = '[\"Operations\"]' WHERE id = 'inbox-z'").run();
    const label = await createMailLabel(env.DB, workspace.userId, 'Project Alpha');
    for (const target of [
      { kind: 'workspace', id: 'inbox-a' },
      { kind: 'workspace', id: 'sent-1' },
      { kind: 'draft', id: 'draft-1' },
      { kind: 'inbound', id: 'incoming-1' }
    ] as const) await setMailMessageLabel(env.DB, workspace.userId, label.id, target, true);

    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'label:"Project Alpha"' }))).messages.map(({ id }) => id))
      .toEqual(['email:incoming-1', 'inbox-a']);
    expect((await loadMailboxPage(env, workspace, query('sent', { query: 'label:"Project Alpha"' }))).messages.map(({ id }) => id))
      .toEqual(['sent-1']);
    expect((await loadMailboxPage(env, workspace, query('drafts', { query: 'label:"Project Alpha"' }))).messages.map(({ id }) => id))
      .toEqual(['draft-1']);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'subject:Routine label:"Project Alpha"' }))).messages.map(({ id }) => id))
      .toEqual(['inbox-a']);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'label:Operations' }))).messages.map(({ id }) => id))
      .toEqual(['inbox-z']);

    await renameMailLabel(env.DB, workspace.userId, label.id, 'Project Beta');
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'label:"Project Alpha"' }))).messages).toEqual([]);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'from:carol@example.test label:"Project Beta"' }))).messages.map(({ id }) => id))
      .toEqual(['email:incoming-1']);
    await setMailMessageLabel(env.DB, workspace.userId, label.id, { kind: 'workspace', id: 'inbox-a' }, false);
    expect((await loadMailboxPage(env, workspace, query('inbox', { query: 'label:"Project Beta"' }))).messages.map(({ id }) => id))
      .toEqual(['email:incoming-1']);
  });
  test('loads labels for a full 100-message page within the D1 parameter limit', async () => {
    const { env, workspace, database } = fixture();
    const insert = database.query(`INSERT INTO workspace_messages
      (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at, labels_json)
      VALUES (?, 'user-1', 'inbox', 'Sender', 'sender@example.test', 'Owner', 'owner@example.test', 'Personal', '', '', '2026-08-14T12:00:00.000Z', '[]')`);
    for (let index = 0; index < 100; index++) insert.run(`large-page-${index}`);
    const label = await createMailLabel(env.DB, workspace.userId, 'Follow up');
    await setMailMessageLabel(env.DB, workspace.userId, label.id, { kind: 'workspace', id: 'large-page-0' }, true);

    const page = await loadMailboxPage(env, workspace, query('inbox', { limit: 100 }));
    expect(page.messages).toHaveLength(100);
    expect(page.messages.filter((message) => message.userLabels?.length).map(({ id, userLabels }) => ({ id, userLabels })))
      .toEqual([{ id: 'large-page-0', userLabels: [label] }]);
  });

  test('bulk-labels only selected Owner mail across folders in one transaction', async () => {
    const { env, workspace, database } = fixture();
    database.query("INSERT INTO workspace_users (id, name, role) VALUES ('user-1', 'Ada', 'owner'), ('user-2', 'Bob', 'owner')").run();
    database.query(`INSERT INTO workspace_messages
      (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at, labels_json, is_read, is_starred)
      VALUES ('foreign-mail', 'user-2', 'inbox', 'Bob', 'bob@example.test', 'Ada', 'ada@example.test',
        'Other owner', '', '', '2026-08-13T12:00:00.000Z', '[]', 0, 0)`).run();
    const label = await createMailLabel(env.DB, workspace.userId, 'Bulk');
    const targets = [
      { kind: 'workspace', id: 'inbox-z' },
      { kind: 'workspace', id: 'sent-1' },
      { kind: 'draft', id: 'draft-1' },
      { kind: 'inbound', id: 'incoming-1' }
    ] as const;
    expect(setManyMailMessageLabels(env.DB, workspace.userId, label.id, [targets[0], { kind: 'workspace', id: 'foreign-mail' }], true))
      .rejects.toMatchObject({ status: 404 });
    expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 0 });
    expect(await setManyMailMessageLabels(env.DB, workspace.userId, label.id, [...targets, targets[0]], true)).toBe(4);
    expect(database.query(`SELECT message_kind, message_id FROM mail_message_labels ORDER BY message_kind, message_id`).all())
      .toEqual([
        { message_kind: 'draft', message_id: 'draft-1' },
        { message_kind: 'inbound', message_id: 'incoming-1' },
        { message_kind: 'workspace', message_id: 'inbox-z' },
        { message_kind: 'workspace', message_id: 'sent-1' }
      ]);
    expect(setManyMailMessageLabels(env.DB, workspace.userId, label.id, [targets[0], { kind: 'workspace', id: 'foreign-mail' }], false))
      .rejects.toMatchObject({ status: 404 });
    expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 4 });
    expect(setManyMailMessageLabels(env.DB, workspace.userId, label.id, Array(101).fill(targets[0]), true))
      .rejects.toMatchObject({ status: 400 });
    expect(setManyMailMessageLabels(env.DB, workspace.userId, label.id, [{ kind: 'inbound', id: '../wrong' }], true))
      .rejects.toMatchObject({ status: 400 });
    database.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, deleted_at)
      VALUES ('deleted-inbound', 'user-1', 'incoming-1', '2026-08-14T00:00:00.000Z')`).run();
    expect(setManyMailMessageLabels(env.DB, workspace.userId, label.id, [targets[0], targets[3]], false))
      .rejects.toMatchObject({ status: 404 });
    expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 4 });
    expect(await setManyMailMessageLabels(env.DB, workspace.userId, label.id, targets.slice(0, 3), false)).toBe(3);
    expect(database.query('SELECT message_kind, message_id FROM mail_message_labels').all())
      .toEqual([{ message_kind: 'inbound', message_id: 'incoming-1' }]);
  });
  test('paginates global Starred across inbound, archived, sent and drafts without leaking other owners', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      UPDATE workspace_messages SET archived_at = '2026-08-13T12:05:00.000Z' WHERE id = 'inbox-z';
      UPDATE workspace_messages SET is_starred = 1 WHERE id = 'sent-1';
      INSERT INTO workspace_email_states (id, user_id, email_message_id, is_read, is_starred, created_at, updated_at)
        VALUES ('incoming-state', 'user-1', 'incoming-1', 0, 1, '2026-08-13T13:00:00.000Z', '2026-08-13T13:00:00.000Z');
      INSERT INTO workspace_messages
        (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at, is_starred)
        VALUES ('foreign-star', 'user-2', 'sent', 'Other', 'other@example.test', 'Other', 'other@example.test',
          'Private', 'private', 'private', '2026-08-13T14:00:00.000Z', 1);
    `);

    const first = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred&limit=2')));
    expect(first.messages.map(({ id }) => id)).toEqual(['email:incoming-1', 'inbox-z']);
    expect(first.metrics?.starredCount).toBe(4);
    expect(first.hasMore).toBe(true);
    const second = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({
      folder: 'starred', limit: '2', cursor: first.nextCursor!
    })));
    expect(second.messages.map(({ id }) => id)).toEqual(['draft-1', 'sent-1']);
    expect(second.hasMore).toBe(false);
    expect(() => parseMailboxQuery(new URLSearchParams({ folder: 'inbox', cursor: first.nextCursor! }))).toThrow();

    const archived = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred&q=is%3Aarchived')));
    expect(archived.messages.map(({ id }) => id)).toEqual(['inbox-z']);
    const trashed = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred&q=is%3Atrash')));
    expect(trashed.messages).toEqual([]);
    const searched = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred&q=subject%3Aalert')));
    expect(searched.messages.map(({ id }) => id)).toEqual(['email:incoming-1', 'draft-1']);
    expect(searched.searchTotal).toBe(2);
    const unread = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred&filter=unread')));
    expect(unread.messages.map(({ id }) => id)).toEqual(['email:incoming-1', 'inbox-z']);
  });

  test('filters inbound, sent, drafts, search, metrics, options and cursors by owned domain and address', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      INSERT INTO mail_domains (id, owner_user_id, domain_name, cloudflare_zone_id, worker_name) VALUES
        ('domain-a', 'user-1', 'alpha.example', 'zone-a', 'flaremail'),
        ('domain-b', 'user-1', 'beta.example', 'zone-b', 'flaremail');
      INSERT INTO mail_addresses (id, owner_user_id, domain_id, email, local_part, receive_enabled, routing_state) VALUES
        ('address-a1', 'user-1', 'domain-a', 'ada@alpha.example', 'ada', 1, 'active'),
        ('address-a2', 'user-1', 'domain-a', 'sales@alpha.example', 'sales', 1, 'active'),
        ('address-b1', 'user-1', 'domain-b', 'ada@beta.example', 'ada', 1, 'active');
      UPDATE workspace_messages SET recipient_address_id = 'address-a1' WHERE id = 'inbox-z';
      UPDATE workspace_messages SET recipient_address_id = 'address-a2' WHERE id = 'inbox-a';
      UPDATE workspace_messages SET sender_address_id = 'address-a2' WHERE id = 'sent-1';
      UPDATE workspace_drafts SET sender_address_id = 'address-b1' WHERE id = 'draft-1';
      UPDATE email_messages SET mail_domain_id = 'domain-b', mail_address_id = 'address-b1' WHERE id = 'incoming-1';
    `);

    const loaded = await loadWorkspaceSnapshot(env, workspace, {
      activeFolder: 'inbox', identityFilter: { kind: 'domain', id: 'domain-a' }
    });
    expect(loaded.workspace.mailIdentityOptions.domains.map((domain) => domain.domainName)).toEqual(['alpha.example', 'beta.example']);
    expect(loaded.workspace.mailIdentityOptions.addresses).toHaveLength(3);
    expect(loaded.workspace.mailboxPages.inbox?.messages.map(({ id }) => id).sort()).toEqual(['inbox-a', 'inbox-z']);
    expect(loaded.workspace.metrics).toMatchObject({ inboxCount: 2, archiveCount: 0, unreadCount: 1, starredCount: 1 });
    const scopedStarred = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('folder=starred&identity=domain%3Adomain-a')));
    expect(scopedStarred.messages.map(({ id }) => id)).toEqual(['inbox-z']);
    expect(scopedStarred.metrics?.starredCount).toBe(1);

    const sent = await loadMailboxPage(env, workspace, query('sent', { identityFilter: { kind: 'domain', id: 'domain-a' } }));
    expect(sent.messages.map(({ id }) => id)).toEqual(['sent-1']);
    expect(sent.metrics).toMatchObject({ sentCount: 1, inboxCount: 2, unreadCount: 1 });

    const drafts = await loadMailboxPage(env, workspace, query('drafts', { identityFilter: { kind: 'address', id: 'address-b1' } }));
    expect(drafts.messages.map(({ id }) => id)).toEqual(['draft-1']);
    expect(drafts.metrics).toMatchObject({ draftsCount: 1, inboxCount: 1, unreadCount: 1 });

    const searched = await loadMailboxPage(env, workspace, query('inbox', {
      query: 'subject:alert', identityFilter: { kind: 'address', id: 'address-b1' }
    }));
    expect(searched.messages.map(({ id }) => id)).toEqual(['email:incoming-1']);
    expect(searched.searchTotal).toBe(1);

    const first = await loadMailboxPage(env, workspace, query('inbox', {
      limit: 1, identityFilter: { kind: 'domain', id: 'domain-a' }
    }));
    expect(first.nextCursor).not.toBeNull();
    const nextQuery = parseMailboxQuery(new URLSearchParams({
      folder: 'inbox', identity: 'domain:domain-a', limit: '1', cursor: first.nextCursor!
    }));
    const second = await loadMailboxPage(env, workspace, nextQuery);
    expect(second.messages.map(({ id }) => id)).toHaveLength(1);
    expect(() => parseMailboxQuery(new URLSearchParams({
      folder: 'inbox', identity: 'address:address-a1', limit: '1', cursor: first.nextCursor!
    }))).toThrow();
  });

  test('merges inbound and workspace messages with a stable opaque cursor', async () => {
    const { env, workspace } = fixture();
    const first = await loadMailboxPage(env, workspace, query('inbox', { limit: 2 }));
    expect(first.messages.map(({ id }) => id)).toEqual(['email:incoming-1', 'inbox-z']);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();

    const second = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ cursor: first.nextCursor! })));
    expect(second.messages.map(({ id }) => id)).toEqual(['inbox-a']);
    expect(second.hasMore).toBe(false);
  });

  test('applies server-side search and unread/starred filters', async () => {
    const { env, workspace } = fixture();
    const searched = await loadMailboxPage(env, workspace, query('inbox', { query: 'incident' }));
    expect(searched.messages.map(({ id }) => id)).toEqual(['inbox-z']);
    const inboundSearch = await loadMailboxPage(env, workspace, query('inbox', { query: 'carol@example.test' }));
    expect(inboundSearch.messages.map(({ id }) => id)).toEqual(['email:incoming-1']);
    const legacyCcSearch = await loadMailboxPage(env, workspace, query('sent', { query: 'legacy-copy' }));
    expect(legacyCcSearch.messages.map(({ id }) => id)).toEqual(['sent-1']);
    const unread = await loadMailboxPage(env, workspace, query('inbox', { filter: 'unread' }));
    expect(unread.messages.map(({ id }) => id)).toEqual(['email:incoming-1', 'inbox-z']);
    const starredDrafts = await loadMailboxPage(env, workspace, query('drafts', { filter: 'starred' }));
    expect(starredDrafts.messages.map(({ id }) => id)).toEqual(['draft-1']);
  });

  test('executes advanced FTS filters with bounded snippets, totals and owner isolation', async () => {
    const { env, workspace, database } = fixture();
    database.query(`UPDATE workspace_messages SET labels_json = '["Operations"]', bcc_json = '[{"name":"Hidden","email":"secret@example.test"}]' WHERE id = 'inbox-z'`).run();
    database.query(`INSERT INTO workspace_attachments (id, user_id, message_id, filename, content_type, size, r2_key)
      VALUES ('attachment-z', 'user-1', 'inbox-z', 'incident.txt', 'text/plain', 12, 'fixtures/incident.txt')`).run();
    database.query(`INSERT INTO workspace_messages
      (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at)
      VALUES ('foreign-incident', 'user-2', 'inbox', 'Zed', 'zed@example.test', 'Other', 'other@example.test', 'Alpha incident', 'private', 'private', '2026-08-13T14:00:00.000Z')`).run();

    const page = await loadMailboxPage(env, workspace, query('inbox', {
      query: 'from:zed@example.test subject:incident label:Operations is:unread has:attachment after:2026-08-12'
    }));
    expect(page.messages.map(({ id }) => id)).toEqual(['inbox-z']);
    expect(page.searchTotal).toBe(1);
    expect(page.searchHitFields).toEqual(['from', 'subject', 'label', 'state', 'attachment', 'date']);
    expect(page.messages[0]?.searchSnippet).toContain(String.fromCharCode(57344));
    expect(page.messages[0]?.searchHitFields).toEqual(page.searchHitFields);

    const bccSearch = await loadMailboxPage(env, workspace, query('inbox', { query: 'secret@example.test' }));
    expect(bccSearch.messages).toEqual([]);

    database.query(`UPDATE workspace_drafts SET subject = 'Updated roadmap', body = 'FTS trigger refresh' WHERE id = 'draft-1'`).run();
    const draftSearch = await loadMailboxPage(env, workspace, query('drafts', { query: 'subject:roadmap status:draft' }));
    expect(draftSearch.messages.map(({ id }) => id)).toEqual(['draft-1']);
  });

  test('combines FTS with delivery, archive and trash state filters', async () => {
    const { env, workspace } = fixture();
    const delivered = await loadMailboxPage(env, workspace, query('sent', { query: 'report status:delivered' }));
    expect(delivered.messages.map(({ id }) => id)).toEqual(['sent-1']);

    await mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['inbox-z'], scope: mutationScope() });
    const archived = await loadMailboxPage(env, workspace, query('inbox', { query: 'incident is:archived' }));
    expect(archived.messages.map(({ id }) => id)).toEqual(['inbox-z']);

    await mutateWorkspaceMailbox(env, workspace, { action: 'trash', messageIds: ['inbox-z'], scope: mutationScope('archive') });
    const trashed = await loadMailboxPage(env, workspace, query('inbox', { query: 'incident is:trash' }));
    expect(trashed.messages.map(({ id }) => id)).toEqual(['inbox-z']);
  });

  test('joins delivery state without per-message queries and returns global metrics', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      INSERT INTO workspace_delivery_statuses (message_id, user_id, status, last_event_at) VALUES
        ('queued-global', 'user-1', 'queued', datetime('now')),
        ('submitting-fresh', 'user-1', 'submitting', datetime('now')),
        ('submitting-stale', 'user-1', 'submitting', datetime('now', '-20 minutes')),
        ('delayed-global', 'user-1', 'delayed', datetime('now')),
        ('failed-global', 'user-1', 'failed', datetime('now')),
        ('suppressed-global', 'user-1', 'suppressed', datetime('now')),
        ('bounced-global', 'user-1', 'bounced', datetime('now')),
        ('complained-global', 'user-1', 'complained', datetime('now')),
        ('foreign-failed', 'user-2', 'failed', datetime('now'))
    `);
    // Delivery counters describe active sent mail, not orphaned delivery rows.
    database.exec(`
      INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email,
        subject, preview, body, sent_at, labels_json, is_read, is_starred)
      SELECT ds.message_id, ds.user_id, 'sent', m.from_name, m.from_email, m.to_name, m.to_email,
        ds.message_id, '', '', m.sent_at, '[]', 1, 0
      FROM workspace_delivery_statuses AS ds CROSS JOIN workspace_messages AS m
      WHERE m.id = 'sent-1' AND ds.message_id <> 'sent-1';
      INSERT INTO workspace_delivery_statuses (message_id, user_id, status) VALUES
        ('orphan-failed', 'user-1', 'failed');
    `);
    const page = await loadMailboxPage(env, workspace, query('sent', { deliveryStatus: 'delivered' }));
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].deliveryStatus).toBe('delivered');
    expect(page.messages[0].deliveryLastEvent).toBe('email.delivered');
    expect(page.metrics).toEqual({
      inboxCount: 3,
      archiveCount: 0,
      sentCount: 9,
      draftsCount: 1,
      trashCount: 0,
      unreadCount: 2,
      starredCount: 2,
      queuedCount: 3,
      delayedCount: 1,
      failedCount: 2,
      bouncedCount: 1,
      complainedCount: 1,
      staleDeliveryCount: 1
    });
    database.exec(`
      UPDATE workspace_messages SET deleted_at = datetime('now') WHERE id = 'failed-global';
      UPDATE workspace_messages SET folder = 'inbox' WHERE id = 'suppressed-global';
      UPDATE workspace_messages SET sender_address_id = 'address-a' WHERE id IN ('queued-global', 'delayed-global');
    `);
    expect(await getMailboxMetrics(env.DB, workspace.userId)).toMatchObject({ failedCount: 0, trashCount: 1 });
    expect(await getMailboxMetrics(env.DB, workspace.userId, { kind: 'address', id: 'address-a' })).toMatchObject({
      sentCount: 2, queuedCount: 1, delayedCount: 1, failedCount: 0, bouncedCount: 0, complainedCount: 0, staleDeliveryCount: 0
    });
  });

  test('loads only the active inbox page, selects no inbound body, and computes metrics once', async () => {
    const { env, workspace } = fixture();
    const db = env.DB as unknown as TestD1;
    const loaded = await loadWorkspaceSnapshot(env, workspace);

    expect(loaded.workspace.activeFolder).toBe('inbox');
    expect(Object.keys(loaded.workspace.mailboxPages)).toEqual(['inbox']);
    expect(loaded.workspace.mailbox.sent).toEqual([]);
    expect(loaded.workspace.mailbox.drafts).toEqual([]);
    expect(loaded.workspace.activePage.hasMore).toBe(false);
    expect(loaded.workspace.activePage.messages.find((message) => message.source === 'inbound')?.body).toBe('');
    expect(db.queries.filter((sql) => sql.includes('SELECT d.id'))).toHaveLength(0);
    expect(db.queries.filter((sql) => sql.includes('FROM workspace_messages AS m'))).toHaveLength(2);
    expect(db.queries.filter((sql) => sql.includes('AS inbox_count'))).toHaveLength(1);
    expect(db.queries.some((sql) => /\btext_body\b/u.test(sql))).toBe(false);
  });

  test('fresh-login snapshot exposes metrics and a usable next cursor for the active folder', async () => {
    const { env, workspace, database } = fixture();
    for (let index = 0; index < 45; index += 1) {
      database.query(`
        INSERT INTO workspace_messages (
          id, user_id, folder, from_name, from_email, to_name, to_email,
          subject, preview, body, sent_at, labels_json, is_read, is_starred
        ) VALUES (?, 'user-1', 'inbox', 'Bulk', 'bulk@example.test', 'Ada', 'ada@example.test',
          'Bulk subject', 'Bulk preview', 'Bulk body', ?, '[]', 1, 0)
      `).run(`bulk-${index}`, new Date(1_800_000_000_000 - index).toISOString());
    }

    const loaded = await loadWorkspaceSnapshot(env, workspace);
    const firstPage = loaded.workspace.activePage;
    expect(loaded.workspace.metrics.inboxCount).toBe(48);
    expect(firstPage.messages).toHaveLength(40);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).not.toBeNull();

    const nextPage = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ cursor: firstPage.nextCursor! })));
    expect(nextPage.messages.length).toBeGreaterThan(0);
    expect(nextPage.metrics).toBeUndefined();
  });

  test('does not expose the legacy system sender in the workspace snapshot', async () => {
    const { env, workspace } = fixture();
    const loaded = await loadWorkspaceSnapshot({ ...env, OUTBOUND_FROM_EMAIL: 'mailer@example.test' }, workspace);
    expect(loaded.workspace.profile.email).toBe('ada@example.test');
    expect('outboundSenderEmail' in loaded.workspace).toBe(false);
  });

  test('loads sent on demand without preloading inbox or drafts pages', async () => {
    const { env, workspace } = fixture();
    const db = env.DB as unknown as TestD1;
    const loaded = await loadWorkspaceSnapshot(env, workspace, { activeFolder: 'sent' });

    expect(loaded.workspace.activeFolder).toBe('sent');
    expect(Object.keys(loaded.workspace.mailboxPages)).toEqual(['sent']);
    expect(loaded.workspace.mailbox.inbox).toEqual([]);
    expect(loaded.workspace.mailbox.drafts).toEqual([]);
    expect(db.queries.filter((sql) => sql.includes('SELECT e.id AS email_id'))).toHaveLength(0);
    expect(db.queries.filter((sql) => sql.includes('SELECT d.id'))).toHaveLength(0);
    expect(db.queries.filter((sql) => sql.includes('FROM workspace_messages AS m'))).toHaveLength(2);
  });

  test.each(['owner', 'filtered'] as const)('prevents %s bulk actions from expanding malformed legacy threads', async (threadScope) => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id, thread_key) VALUES
        ('legacy-unknown-a', 'user-1', 'Bad <foo..bar@example.com>', 'owner@example.test', 'Legacy A', '2026-08-13T14:00:00.000Z', 'raw/legacy-a', 'bogus', 'rfc:legacy@example.test'),
        ('legacy-unknown-b', 'user-1', '', 'owner@example.test', 'Legacy B', '2026-08-13T14:01:00.000Z', 'raw/legacy-b', 'bogus', 'rfc:legacy@example.test'),
        ('legacy-known', 'user-1', 'known@example.test', 'owner@example.test', 'Legacy C', '2026-08-13T14:02:00.000Z', 'raw/legacy-c', '<legacy@example.test>', 'rfc:legacy@example.test');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:legacy-'));
    const threads = buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox');
    expect(threads).toHaveLength(3);
    expect(messages.filter(({ id }) => id.startsWith('email:legacy-unknown-')).every(({ threadKey }) => threadKey === null)).toBe(true);
    expect(messages.find(({ id }) => id === 'email:legacy-unknown-a')).toMatchObject({ fromName: 'Bad', fromEmail: 'foo..bar@example.com', threadKey: null });

    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:legacy-known'], threadKeys: ['rfc:legacy@example.test'],
      scope: mutationScope('inbox', null, threadScope)
    })).rejects.toMatchObject({ code: 'AMBIGUOUS_MAILBOX_THREAD' });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:legacy-unknown-a'], threadKeys: ['rfc:legacy@example.test'],
      scope: mutationScope('inbox', null, threadScope)
    })).rejects.toMatchObject({ code: 'INVALID_MAILBOX_THREAD_SELECTION' });
    await mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['email:legacy-unknown-a'], scope: mutationScope() });
    const states = database.query(`
      SELECT e.id, s.archived_at FROM email_messages AS e LEFT JOIN workspace_email_states AS s
      ON s.email_message_id = e.id AND s.user_id = 'user-1'
      WHERE e.id IN ('legacy-unknown-a', 'legacy-unknown-b') ORDER BY e.id
    `).all() as Array<{ id: string; archived_at: string | null }>;
    expect(states[0]!.archived_at).not.toBeNull();
    expect(states[1]!.archived_at).toBeNull();
  });

  test('retains a special-format sender in mailbox search results', async () => {
    const { env, workspace } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key)
      VALUES ('special-sender', 'user-1', 'José <josé@example.com>', 'owner@example.test', 'Special sender', '2026-08-13T14:00:00Z', 'raw/special');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox', { query: 'from:josé@example.com' }));
    expect(page.messages.find(({ id }) => id === 'email:special-sender')).toMatchObject({ fromName: 'José', fromEmail: 'josé@example.com' });
  });

  test('keeps unrelated messages with a malformed legacy RFC key separate and prevents expansion', async () => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id, thread_key) VALUES
        ('bad-rfc-a', 'user-1', 'alice@example.com', 'owner@example.test', 'Invoice', '2026-08-13T14:00:00Z', 'raw/a', 'unknown', 'rfc:unknown'),
        ('bad-rfc-b', 'user-1', 'bob@example.com', 'owner@example.test', 'Job offer', '2026-08-13T14:01:00Z', 'raw/b', 'unknown', 'rfc:unknown');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:bad-rfc-'));
    expect(messages.every(({ threadKey }) => threadKey === null)).toBe(true);
    expect(buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox')).toHaveLength(2);
    await expect(mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['email:bad-rfc-a'], threadKeys: ['rfc:unknown'], scope: mutationScope('inbox', null, 'owner') })).rejects.toMatchObject({ code: 'INVALID_MAILBOX_THREAD_SELECTION' });
    await mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['email:bad-rfc-a'], scope: mutationScope() });
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id IN ('bad-rfc-a', 'bad-rfc-b') AND archived_at IS NOT NULL").get()).toEqual({ count: 1 });
  });

  test('shows differing legacy thread keys separately before applying a thread action', async () => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, thread_key) VALUES
        ('legacy-name-a', 'user-1', 'Alice "A" <alice@example.com>', 'owner@example.test', 'Same subject', '2026-08-13T14:00:00Z', 'raw/a', 'same subject::alice "a" <alice@example.com>'),
        ('legacy-name-b', 'user-1', 'Alice "B" <alice@example.com>', 'owner@example.test', 'Same subject', '2026-08-13T14:01:00Z', 'raw/b', 'same subject::alice "b" <alice@example.com>');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:legacy-name-'));
    expect(buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox')).toHaveLength(2);
    await mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['email:legacy-name-a'], threadKeys: ['same subject::alice "a" <alice@example.com>'], scope: mutationScope('inbox', null, 'owner') });
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id IN ('legacy-name-a', 'legacy-name-b') AND archived_at IS NOT NULL").get()).toEqual({ count: 1 });
  });

  test.each(['owner', 'filtered'] as const)('applies %s thread actions to messages with the same canonical sender key', async (threadScope) => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, thread_key) VALUES
        ('canonical-a', 'user-1', 'Alice A <alice@example.com>', 'owner@example.test', 'Same subject', '2026-08-13T14:00:00Z', 'raw/a', 'same subject::alice@example.com'),
        ('canonical-b', 'user-1', 'Alice B <alice@example.com>', 'owner@example.test', 'Same subject', '2026-08-13T14:01:00Z', 'raw/b', 'same subject::alice@example.com');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:canonical-'));
    expect(buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox')).toHaveLength(1);
    await mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['email:canonical-a'], threadKeys: ['same subject::alice@example.com'], scope: mutationScope('inbox', null, threadScope) });
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id IN ('canonical-a', 'canonical-b') AND archived_at IS NOT NULL").get()).toEqual({ count: 2 });
  });

  test.each(['owner', 'filtered'] as const)('rejects %s expansion into a different displayed fallback thread', async (threadScope) => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, thread_key) VALUES
        ('collision-selected', 'user-1', 'alice@example.com', 'owner@example.test', 'Same', '2026-08-13T14:00:00.000Z', 'raw/selected', 'collision'),
        ('collision-sender', 'user-1', 'bob@example.com', 'owner@example.test', 'Same', '2026-08-13T14:01:00.000Z', 'raw/sender', 'collision'),
        ('collision-subject', 'user-1', 'alice@example.com', 'owner@example.test', 'Other', '2026-08-13T14:02:00.000Z', 'raw/subject', 'collision');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:collision-'));
    expect(buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox')).toHaveLength(3);
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:collision-selected'], threadKeys: ['collision'], scope: mutationScope('inbox', null, threadScope)
    })).rejects.toMatchObject({ code: 'AMBIGUOUS_MAILBOX_THREAD' });
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id LIKE 'collision-%' AND archived_at IS NOT NULL").get()).toEqual({ count: 0 });
  });

  test('rejects expansion into an unrelated RFC thread sharing a stored key', async () => {
    const { env, workspace } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id, thread_key) VALUES
        ('rfc-collision-a', 'user-1', 'alice@example.com', 'owner@example.test', 'Same', '2026-08-13T14:00:00.000Z', 'raw/a', '<one@example.test>', 'collision'),
        ('rfc-collision-b', 'user-1', 'alice@example.com', 'owner@example.test', 'Same', '2026-08-13T14:01:00.000Z', 'raw/b', '<two@example.test>', 'collision');
    `));
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:rfc-collision-a'], threadKeys: ['collision'], scope: mutationScope('inbox', null, 'owner')
    })).rejects.toMatchObject({ code: 'AMBIGUOUS_MAILBOX_THREAD' });
  });

  test('keeps RFC-prefixed fallback subjects eligible for thread actions', async () => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, thread_key) VALUES
        ('rfc-subject-a', 'user-1', 'Alice A <alice@example.com>', 'owner@example.test', 'RFC: Production rollout', '2026-08-13T14:00:00Z', 'raw/a', 'rfc: production rollout::alice@example.com'),
        ('rfc-subject-b', 'user-1', 'Alice B <alice@example.com>', 'owner@example.test', 'RFC: Production rollout', '2026-08-13T14:01:00Z', 'raw/b', 'rfc: production rollout::alice@example.com');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:rfc-subject-'));
    expect(messages.every(({ threadKey }) => threadKey === 'rfc: production rollout::alice@example.com')).toBe(true);
    expect(buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox')).toHaveLength(1);
    await mutateWorkspaceMailbox(env, workspace, { action: 'archive', messageIds: ['email:rfc-subject-a'], threadKeys: ['rfc: production rollout::alice@example.com'], scope: mutationScope('inbox', null, 'owner') });
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id IN ('rfc-subject-a', 'rfc-subject-b') AND archived_at IS NOT NULL").get()).toEqual({ count: 2 });
  });

  test('includes a quoted sender in valid thread-scoped actions', async () => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, thread_key) VALUES
        ('quoted-thread', 'user-1', 'Alice "Ace" Smith <alice@example.test>', 'owner@example.test', 'Quoted thread', '2026-08-13T14:00:00Z', 'raw/quoted', 'quoted-thread-key'),
        ('known-thread', 'user-1', 'alice@example.test', 'owner@example.test', 'Quoted thread', '2026-08-13T14:01:00Z', 'raw/known', 'quoted-thread-key');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    expect(page.messages.find(({ id }) => id === 'email:quoted-thread')).toMatchObject({ fromName: 'Alice "Ace" Smith', fromEmail: 'alice@example.test', threadKey: 'quoted-thread-key' });
    await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:known-thread'], threadKeys: ['quoted-thread-key'], scope: mutationScope('inbox', null, 'owner')
    });
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id IN ('quoted-thread', 'known-thread') AND archived_at IS NOT NULL").get()).toEqual({ count: 2 });
  });

  test('allows a filtered thread action when ambiguous mail is outside the filter', async () => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id, thread_key) VALUES
        ('legacy-read-unknown', 'user-1', '', 'owner@example.test', 'First', '2026-08-13T14:00:00.000Z', 'raw/read-unknown', 'bogus', 'rfc:filter@example.test'),
        ('legacy-unread-known', 'user-1', 'known@example.test', 'owner@example.test', 'Second', '2026-08-13T14:01:00.000Z', 'raw/unread-known', '<filter@example.test>', 'rfc:filter@example.test');
      INSERT INTO workspace_email_states (id, user_id, email_message_id, is_read) VALUES ('legacy-read-state', 'user-1', 'legacy-read-unknown', 1);
    `));
    await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:legacy-unread-known'], threadKeys: ['rfc:filter@example.test'],
      scope: mutationScope('inbox', null, 'filtered', '', 'unread')
    });
    expect(database.query(`SELECT archived_at FROM workspace_email_states WHERE email_message_id = 'legacy-read-unknown'`).get()).toEqual({ archived_at: null });
    expect((database.query(`SELECT archived_at FROM workspace_email_states WHERE email_message_id = 'legacy-unread-known'`).get() as { archived_at: string | null }).archived_at).not.toBeNull();
  });

  test.each(['owner', 'filtered'] as const)('handles a legacy display-form recipient in %s sent thread actions', async (threadScope) => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email, to_json, subject, sent_at, thread_key)
      VALUES ('legacy-sent-display', 'user-1', 'sent', 'Owner', 'owner@example.test', 'Bob', 'Bob <bob@example.com>', '[]', 'Legacy sent', '2026-08-13T14:00:00Z', 'legacy:sent-display');
    `));
    const page = await loadMailboxPage(env, workspace, query('sent'));
    expect(page.messages.find(({ id }) => id === 'legacy-sent-display')).toMatchObject({ toEmail: 'bob@example.com', threadKey: 'legacy:sent-display' });
    await mutateWorkspaceMailbox(env, workspace, { action: 'star', messageIds: ['legacy-sent-display'], threadKeys: ['legacy:sent-display'], scope: mutationScope('sent', null, threadScope) });
    expect(database.query("SELECT is_starred FROM workspace_messages WHERE id = 'legacy-sent-display'").get()).toEqual({ is_starred: 1 });
  });

  test('does not expand a malformed legacy workspace thread into senderless mail', async () => {
    const { env, workspace } = fixture((legacy) => legacy.exec(`
      INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email, subject, sent_at, message_id, thread_key) VALUES
        ('legacy-workspace-unknown', 'user-1', 'inbox', '', '', '', '', 'First', '2026-08-13T14:00:00.000Z', 'bogus', 'rfc:workspace@example.test'),
        ('legacy-workspace-known', 'user-1', 'inbox', 'Known', 'known@example.test', '', '', 'Second', '2026-08-13T14:01:00.000Z', '<workspace@example.test>', 'rfc:workspace@example.test');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    expect(page.messages.find(({ id }) => id === 'legacy-workspace-unknown')?.threadKey).toBeNull();
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['legacy-workspace-known'], threadKeys: ['rfc:workspace@example.test'],
      scope: mutationScope('inbox', null, 'owner')
    })).rejects.toMatchObject({ code: 'AMBIGUOUS_MAILBOX_THREAD' });
  });

  test('keeps valid RFC replies grouped when a legacy message has no stored key', async () => {
    const { env, workspace } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id, in_reply_to, thread_key) VALUES
        ('missing-key-root', 'user-1', 'alice@example.com', 'owner@example.test', 'Legacy thread', '2026-08-13T14:00:00Z', 'raw/root', '<missing-root@example.test>', NULL, NULL),
        ('missing-key-reply', 'user-1', 'alice@example.com', 'owner@example.test', 'Re: Legacy thread', '2026-08-13T14:01:00Z', 'raw/reply', '<missing-reply@example.test>', '<missing-root@example.test>', 'rfc:missing-root@example.test');
    `));
    const page = await loadMailboxPage(env, workspace, query('inbox'));
    const messages = page.messages.filter(({ id }) => id.startsWith('email:missing-key-'));
    expect(messages.find(({ id }) => id === 'email:missing-key-root')?.threadKey).toBeUndefined();
    expect(buildMailThreads({ inbox: messages, sent: [], drafts: [] }, 'inbox')).toHaveLength(1);
  });

  test.each(['rfc:root@example.test', 'rfc:<root@example.test>'])('keeps valid RFC threads expandable with key %s', async (threadKey) => {
    const { env, workspace, database } = fixture((legacy) => legacy.exec(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id, thread_key) VALUES
        ('legacy-valid-unknown', 'user-1', '', 'owner@example.test', 'Valid thread', '2026-08-13T14:00:00.000Z', 'raw/valid-a', '<root@example.test>', '${threadKey}'),
        ('legacy-valid-known', 'user-1', 'known@example.test', 'owner@example.test', 'Valid thread', '2026-08-13T14:01:00.000Z', 'raw/valid-b', '<root@example.test>', '${threadKey}');
    `));
    await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['email:legacy-valid-known'], threadKeys: [threadKey],
      scope: mutationScope('inbox', null, 'owner')
    });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id IN ('legacy-valid-unknown', 'legacy-valid-known') AND archived_at IS NOT NULL`).get()).toEqual({ count: 2 });
  });

  test('archives and restores mixed inbound/workspace selections atomically', async () => {
    const { env, workspace, database } = fixture();
    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive',
      messageIds: ['inbox-z', 'email:incoming-1', 'inbox-z'],
      scope: mutationScope()
    });

    expect(result.summaries).toHaveLength(2);
    expect(result.movement.map((item) => item.id).sort()).toEqual(['email:incoming-1', 'inbox-z']);
    expect((database.query(`SELECT archived_at FROM workspace_messages WHERE id = 'inbox-z'`).get() as { archived_at: string | null }).archived_at).not.toBeNull();
    expect((database.query(`SELECT archived_at FROM workspace_email_states WHERE user_id = 'user-1' AND email_message_id = 'incoming-1'`).get() as { archived_at: string | null }).archived_at).not.toBeNull();

    const archivePage = await loadMailboxPage(env, workspace, query('inbox', { section: 'archive' }));
    expect(archivePage.folder).toBe('archive');
    expect(archivePage.messages.map(({ id }) => id).sort()).toEqual(['email:incoming-1', 'inbox-z']);

    await mutateWorkspaceMailbox(env, workspace, { action: 'unarchive', messageIds: ['inbox-z', 'email:incoming-1'], scope: mutationScope('archive') });
    const inboxPage = await loadMailboxPage(env, workspace, query('inbox'));
    expect(inboxPage.messages.map(({ id }) => id).sort()).toEqual(['email:incoming-1', 'inbox-a', 'inbox-z']);
  });

  test('rejects a partially owned selection before issuing a mutation', async () => {
    const { env, workspace, database } = fixture();
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive',
      messageIds: ['inbox-z', 'not-owned'],
      scope: mutationScope()
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
    expect((database.query(`SELECT archived_at FROM workspace_messages WHERE id = 'inbox-z'`).get() as { archived_at: string | null }).archived_at).toBeNull();
  });

  test('moves an owned mixed selection to trash and updates global metrics', async () => {
    const { env, workspace, database } = fixture();
    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'trash',
      messageIds: ['inbox-z', 'email:incoming-1'],
      scope: mutationScope()
    });

    expect((database.query(`SELECT deleted_at FROM workspace_messages WHERE id = 'inbox-z'`).get() as { deleted_at: string | null }).deleted_at).not.toBeNull();
    expect((database.query(`SELECT deleted_at FROM workspace_email_states WHERE user_id = 'user-1' AND email_message_id = 'incoming-1'`).get() as { deleted_at: string | null }).deleted_at).not.toBeNull();
    expect(result.metrics.trashCount).toBe(2);
    expect((await loadMailboxPage(env, workspace, query('inbox'))).messages.map(({ id }) => id)).not.toContain('inbox-z');
  });

  test('mutates only explicitly selected starred messages across inbox, sent and inbound', async () => {
    const { env, workspace, database } = fixture();
    database.query("UPDATE workspace_messages SET is_starred = 1 WHERE id = 'sent-1'").run();
    database.query(`INSERT INTO workspace_email_states
      (id, user_id, email_message_id, is_starred, created_at, updated_at)
      VALUES ('starred-inbound', 'user-1', 'incoming-1', 1, '2026-08-13T00:00:00Z', '2026-08-13T00:00:00Z')`).run();
    const scope = { section: 'starred' as const, identityFilter: null, threadScope: 'selected' as const };

    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read', messageIds: ['inbox-z', 'inbox-a'], scope
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
    expect(database.query("SELECT is_read FROM workspace_messages WHERE id = 'inbox-z'").get()).toEqual({ is_read: 0 });
    expect(database.query("SELECT is_read FROM workspace_email_states WHERE email_message_id = 'incoming-1'").get()).toEqual({ is_read: 0 });

    const selected = ['inbox-z', 'sent-1', 'email:incoming-1'];
    const result = await mutateWorkspaceMailbox(env, workspace, { action: 'read', messageIds: selected, scope });
    expect(result.summaries.map(({ id }) => id).sort()).toEqual([...selected].sort());
    expect(database.query("SELECT is_read FROM workspace_messages WHERE id = 'inbox-z'").get()).toEqual({ is_read: 1 });
    expect(database.query("SELECT is_read FROM workspace_messages WHERE id = 'sent-1'").get()).toEqual({ is_read: 1 });
    expect(database.query("SELECT is_read FROM workspace_email_states WHERE email_message_id = 'incoming-1'").get()).toEqual({ is_read: 1 });

    await mutateWorkspaceMailbox(env, workspace, { action: 'unstar', messageIds: selected, scope });
    expect(database.query("SELECT is_starred FROM workspace_messages WHERE id = 'inbox-z'").get()).toEqual({ is_starred: 0 });
    expect(database.query("SELECT is_starred FROM workspace_messages WHERE id = 'sent-1'").get()).toEqual({ is_starred: 0 });
    expect(database.query("SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-1'").get()).toEqual({ is_starred: 0 });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'trash', messageIds: ['inbox-z'], scope
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
  });

  test('enforces user label membership and identity scope before mixed-view writes', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);
    database.query("UPDATE workspace_messages SET recipient_address_id = 'address-a' WHERE id = 'inbox-z'").run();
    database.query("UPDATE workspace_messages SET sender_address_id = 'address-a' WHERE id = 'sent-1'").run();
    const label = await createMailLabel(env.DB, workspace.userId, 'Follow Up');
    for (const target of [
      { kind: 'workspace', id: 'inbox-z' },
      { kind: 'workspace', id: 'sent-1' },
      { kind: 'workspace', id: 'inbox-b' },
      { kind: 'draft', id: 'draft-1' },
      { kind: 'inbound', id: 'incoming-1' }
    ] as const) await setMailMessageLabel(env.DB, workspace.userId, label.id, target, true);
    const scope = {
      section: 'label' as const, labelId: label.id,
      identityFilter: { kind: 'address' as const, id: 'address-a' }, threadScope: 'selected' as const
    };

    for (const invalidId of ['inbox-a', 'inbox-b', 'draft-1']) {
      await expect(mutateWorkspaceMailbox(env, workspace, {
        action: 'read', messageIds: ['inbox-z', invalidId], scope
      })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
    }
    expect(database.query("SELECT is_read FROM workspace_messages WHERE id = 'inbox-z'").get()).toEqual({ is_read: 0 });

    const selected = ['inbox-z', 'sent-1', 'email:incoming-1'];
    const result = await mutateWorkspaceMailbox(env, workspace, { action: 'read', messageIds: selected, scope });
    expect(result.summaries.map(({ id }) => id).sort()).toEqual([...selected].sort());
    expect(result.metricsScope.identityFilter).toEqual(scope.identityFilter);
    expect(database.query("SELECT is_read FROM workspace_messages WHERE id = 'inbox-b'").get()).toEqual({ is_read: 0 });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: selected, scope
    })).rejects.toMatchObject({ code: 'MAILBOX_ACTION_INVALID' });
    expect(database.query("SELECT archived_at FROM workspace_messages WHERE id = 'inbox-z'").get()).toEqual({ archived_at: null });
    await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['inbox-z', 'email:incoming-1'], scope
    });
    expect(database.query("SELECT archived_at FROM workspace_messages WHERE id = 'inbox-z'").get()).not.toEqual({ archived_at: null });

    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read', messageIds: ['inbox-z'], scope: { ...scope, labelId: 'missing-label' }
    })).rejects.toMatchObject({ code: 'MAIL_LABEL_NOT_FOUND' });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read', messageIds: ['inbox-z'], threadKeys: ['shared-rfc'],
      scope: { ...scope, threadScope: 'owner' }
    })).rejects.toMatchObject({ code: 'INVALID_MAILBOX_THREAD_SELECTION' });
  });

  test.each([
    ['archive', { column: 'archived_at', expected: 'not-null' }],
    ['unarchive', { column: 'archived_at', expected: null }],
    ['read', { column: 'is_read', expected: 1 }],
    ['unread', { column: 'is_read', expected: 0 }],
    ['star', { column: 'is_starred', expected: 1 }],
    ['unstar', { column: 'is_starred', expected: 0 }]
  ] as const)('creates unique inbound state rows and applies %s idempotently', async (action, assertion) => {
    const { env, workspace, database } = fixture();
    const insert = database.query(`
      INSERT INTO email_messages (
        id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key, text_body, direction
      ) VALUES (?, 'user-1', 'Bulk <bulk@example.test>', 'ada@example.test', ?, ?, 'preview', ?, 'body', 'inbound')
    `);
    const messageIds = ['fresh-1', 'fresh-2', 'fresh-3'];
    for (const [index, id] of messageIds.entries()) {
      insert.run(id, `Fresh ${index}`, `2026-08-13T14:0${index}:00.000Z`, `raw/${id}`);
    }
    const selected = messageIds.map((id) => `email:${id}`);

    await mutateWorkspaceMailbox(env, workspace, { action, messageIds: selected, scope: mutationScope() });
    await mutateWorkspaceMailbox(env, workspace, {
      action,
      messageIds: selected,
      scope: mutationScope(action === 'archive' ? 'archive' : 'inbox')
    });

    const rows = database.query(`
      SELECT id, email_message_id, is_read, is_starred, archived_at
      FROM workspace_email_states
      WHERE user_id = 'user-1' AND email_message_id IN ('fresh-1', 'fresh-2', 'fresh-3')
      ORDER BY email_message_id
    `).all() as Array<Record<string, string | number | null>>;
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);
    for (const row of rows) {
      if (assertion.expected === 'not-null') expect(row[assertion.column]).not.toBeNull();
      else expect(row[assertion.column]).toBe(assertion.expected);
    }
  });

  test('rejects mixed workspace and foreign inbound selections without partial writes', async () => {
    const { env, workspace, database } = fixture();
    database.query(`
      INSERT INTO email_messages (
        id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key, direction
      ) VALUES ('foreign-1', 'user-2', 'Foreign <foreign@example.test>', 'other@example.test',
        'Foreign', '2026-08-13T14:00:00.000Z', 'foreign', 'raw/foreign-1', 'inbound')
    `).run();

    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'archive',
      messageIds: ['inbox-z', 'email:incoming-1', 'email:foreign-1'],
      scope: mutationScope()
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });

    expect((database.query(`SELECT archived_at FROM workspace_messages WHERE id = 'inbox-z'`).get() as { archived_at: string | null }).archived_at).toBeNull();
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE user_id = 'user-1'`).get()).toEqual({ count: 0 });
  });

  test('rejects selections larger than the mutation limit before writing', async () => {
    const { env, workspace, database } = fixture();
    const ids = Array.from({ length: 101 }, (_, index) => `mail-${index}`);
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ids,
      scope: mutationScope()
    })).rejects.toMatchObject({ code: 'MAILBOX_SELECTION_TOO_LARGE' });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states`).get()).toEqual({ count: 0 });
  });

  test.each(['archive', 'read', 'star', 'trash'] as const)(
    'keeps address B unchanged when address A mutates a shared RFC thread (%s)',
    async (action) => {
      const { env, workspace, database } = fixture();
      insertCrossAddressThread(database);

      const result = await mutateWorkspaceMailbox(env, workspace, {
        action,
        messageIds: ['email:incoming-1'],
        threadKeys: ['shared-rfc'],
        scope: mutationScope('inbox', { kind: 'address', id: 'address-a' }, 'filtered', '', 'all')
      });

      expect(result.summaries.map((summary) => summary.id).sort()).toEqual(['email:incoming-1', 'email:incoming-a-read']);
      const bState = database.query(`
        SELECT is_read, is_starred, archived_at, deleted_at
        FROM workspace_email_states WHERE user_id = 'user-1' AND email_message_id = 'incoming-b'
      `).get();
      expect(bState).toBeNull();
      const workspaceB = database.query(`
        SELECT is_read, is_starred, archived_at, deleted_at FROM workspace_messages WHERE id = 'inbox-b'
      `).get() as { is_read: number; is_starred: number; archived_at: string | null; deleted_at: string | null };
      expect(workspaceB).toEqual({ is_read: 0, is_starred: 0, archived_at: null, deleted_at: null });
    }
  );

  test('selected-message scope does not expand to other messages in its thread', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);

    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'star',
      messageIds: ['email:incoming-1'],
      scope: mutationScope('inbox', { kind: 'address', id: 'address-a' }, 'selected')
    });

    expect(result.summaries.map((summary) => summary.id)).toEqual(['email:incoming-1']);
    expect(database.query(`SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-1'`).get()).toEqual({ is_starred: 1 });
    expect(database.query(`SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-a-read'`).get()).toEqual({ is_starred: 0 });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id = 'incoming-b'`).get()).toEqual({ count: 0 });
  });

  test('filtered thread actions change only messages matching the current unread filter', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);

    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'star',
      messageIds: ['email:incoming-1'],
      threadKeys: ['shared-rfc'],
      scope: mutationScope('inbox', { kind: 'address', id: 'address-a' }, 'filtered', '', 'unread')
    });

    expect(result.summaries.map((summary) => summary.id)).toEqual(['email:incoming-1']);
    expect(database.query(`SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-1'`).get()).toEqual({ is_starred: 1 });
    expect(database.query(`SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-a-read'`).get()).toEqual({ is_starred: 0 });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id = 'incoming-b'`).get()).toEqual({ count: 0 });
  });

  test('trashes 100 pending Sent messages without exceeding the D1 parameter limit', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      UPDATE workspace_messages SET thread_key = 'legacy:sent-thread' WHERE id = 'sent-1';
      UPDATE workspace_delivery_statuses SET status = 'delayed' WHERE message_id = 'sent-1';
    `);
    const addMessage = database.query(`
      INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email, subject, body, thread_key, sent_at)
      SELECT ?, user_id, folder, from_name, from_email, to_name, to_email, subject, body, thread_key, sent_at
      FROM workspace_messages WHERE id = 'sent-1'
    `);
    const addStatus = database.query(`
      INSERT INTO workspace_delivery_statuses (message_id, user_id, status, attempts, last_event_at)
      VALUES (?, ?, 'delayed', 1, '2026-01-01T00:00:00.000Z')
    `);
    const messageIds = ['sent-1'];
    for (let index = 1; index < 100; index++) {
      const id = `pending-sent-${index}`;
      addMessage.run(id);
      addStatus.run(id, workspace.userId);
      messageIds.push(id);
    }
    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'trash', messageIds, threadKeys: ['legacy:sent-thread'],
      scope: mutationScope('sent', null, 'filtered', '', 'attention')
    });
    expect(result.skippedCount).toBe(0);
    expect(result.summaries.map(({ id }) => id).sort()).toEqual(messageIds.sort());
    expect(database.query("SELECT COUNT(*) AS count FROM workspace_messages WHERE deleted_at IS NOT NULL AND thread_key = 'legacy:sent-thread'").get())
      .toEqual({ count: 100 });
  });

  test('rechecks pending attention on the write and reports only changed Sent messages', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      UPDATE workspace_messages SET thread_key = 'legacy:sent-thread' WHERE id = 'sent-1';
      UPDATE workspace_delivery_statuses SET status = 'delayed' WHERE message_id = 'sent-1';
    `);
    const db = env.DB as unknown as TestD1;
    db.beforeBatch = () => {
      database.exec("UPDATE workspace_delivery_attention SET state = 'acknowledged' WHERE message_id = 'sent-1'");
      db.beforeBatch = undefined;
    };
    const input = { action: 'trash' as const, messageIds: ['sent-1'], threadKeys: ['legacy:sent-thread'],
      scope: mutationScope('sent', null, 'filtered', '', 'attention') };
    expect(await mutateWorkspaceMailbox(env, workspace, input)).toMatchObject({ summaries: [], skippedCount: 1 });
    expect(database.query("SELECT deleted_at FROM workspace_messages WHERE id = 'sent-1'").get()).toEqual({ deleted_at: null });

    database.exec("UPDATE workspace_delivery_attention SET state = 'open' WHERE message_id = 'sent-1'");
    expect((await mutateWorkspaceMailbox(env, workspace, input)).summaries.map(({ id }) => id)).toEqual(['sent-1']);
  });

  test.each([{ query: '', deliveryStatus: 'delayed' }, { query: 'status:delayed' }] as const)(
    'skips a Sent thread message that leaves its delivery scope %o', async ({ query, ...deliveryScope }) => {
      const { env, workspace, database } = fixture();
      database.exec(`
        UPDATE workspace_messages SET thread_key = 'legacy:sent-thread' WHERE id = 'sent-1';
        UPDATE workspace_delivery_statuses SET status = 'delayed' WHERE message_id = 'sent-1';
      `);
      const db = env.DB as unknown as TestD1;
      db.beforeBatch = () => {
        database.exec("UPDATE workspace_delivery_statuses SET status = 'bounced' WHERE message_id = 'sent-1'");
        db.beforeBatch = undefined;
      };
      const result = await mutateWorkspaceMailbox(env, workspace, {
        action: 'trash', messageIds: ['sent-1'], threadKeys: ['legacy:sent-thread'],
        scope: { ...mutationScope('sent', null, 'filtered', query, 'attention'), ...deliveryScope }
      });
      expect(result).toMatchObject({ summaries: [], skippedCount: 1 });
      expect(database.query("SELECT deleted_at FROM workspace_messages WHERE id = 'sent-1'").get()).toEqual({ deleted_at: null });
    });

  test.each([
    ['is:starred', "UPDATE workspace_messages SET is_starred = 0 WHERE id = 'sent-1'"],
    ['is:unread', "UPDATE workspace_messages SET is_read = 1 WHERE id = 'sent-1'"],
    ['label:review', "DELETE FROM mail_message_labels WHERE message_id = 'sent-1'"],
    ['has:attachment', "DELETE FROM workspace_attachments WHERE id = 'sent-file'"]
  ])('skips a Sent Attention thread message that stops matching %s before the write', async (search, change) => {
    const { env, workspace, database } = fixture();
    database.exec(`
      INSERT INTO workspace_users (id, name, role) VALUES ('user-1', 'Ada', 'owner');
      UPDATE workspace_messages SET thread_key = 'legacy:sent-thread', is_starred = 1, is_read = 0 WHERE id = 'sent-1';
      UPDATE workspace_delivery_statuses SET status = 'delayed' WHERE message_id = 'sent-1';
      INSERT INTO workspace_attachments (id, user_id, message_id, filename, content_type, size, r2_key, relation_type)
      VALUES ('sent-file', 'user-1', 'sent-1', 'sent.txt', 'text/plain', 1, 'sent/file', 'message');
    `);
    const label = await createMailLabel(env.DB, workspace.userId, 'Review');
    await setMailMessageLabel(env.DB, workspace.userId, label.id, { kind: 'workspace', id: 'sent-1' }, true);
    const db = env.DB as unknown as TestD1;
    db.beforeBatch = () => {
      database.exec(change);
      db.beforeBatch = undefined;
    };
    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'trash', messageIds: ['sent-1'], threadKeys: ['legacy:sent-thread'],
      scope: mutationScope('sent', null, 'filtered', search, 'attention')
    });
    expect(result).toMatchObject({ summaries: [], skippedCount: 1 });
    expect(database.query("SELECT deleted_at FROM workspace_messages WHERE id = 'sent-1'").get()).toEqual({ deleted_at: null });
  });

  test.each([true, false])('counts a selection that leaves attention before anchor validation (%s) or expansion', async (beforeRequest) => {
    const { env, workspace, database } = fixture();
    database.exec(`
      UPDATE workspace_messages SET thread_key = 'legacy:sent-thread' WHERE id = 'sent-1';
      UPDATE workspace_delivery_statuses SET status = 'delayed' WHERE message_id = 'sent-1';
    `);
    const db = env.DB as unknown as TestD1;
    const acknowledge = () => database.exec("UPDATE workspace_delivery_attention SET state = 'acknowledged' WHERE message_id = 'sent-1'");
    if (beforeRequest) acknowledge();
    else db.beforePrepare = (sql) => {
      if (!sql.includes('m.thread_key IN')) return;
      db.beforePrepare = undefined;
      acknowledge();
    };
    const input = { action: 'trash' as const, messageIds: ['sent-1'], threadKeys: ['legacy:sent-thread'],
      scope: mutationScope('sent', null, 'filtered', '', 'attention') };
    expect(await mutateWorkspaceMailbox(env, workspace, input)).toMatchObject({ summaries: [], skippedCount: 1 });
    expect(database.query("SELECT deleted_at FROM workspace_messages WHERE id = 'sent-1'").get()).toEqual({ deleted_at: null });
  });

  test('applies the full filtered Sent search to explicitly selected unthreaded messages', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`
      UPDATE workspace_messages SET subject = 'Invoice thread', thread_key = 'legacy:sent-thread' WHERE id = 'sent-1';
      INSERT INTO workspace_messages
        (id, user_id, folder, from_name, from_email, to_name, to_email, subject, sent_at)
      VALUES ('unthreaded-invoice', 'user-1', 'sent', 'Ada', 'ada@example.test', 'Bob', 'bob@example.test', 'Invoice without thread', '2026-08-13T09:00:00.000Z'),
        ('unthreaded-status', 'user-1', 'sent', 'Ada', 'ada@example.test', 'Bob', 'bob@example.test', 'Status update', '2026-08-13T09:00:00.000Z');
      UPDATE workspace_delivery_statuses SET status = 'delayed' WHERE message_id = 'sent-1';
      INSERT INTO workspace_delivery_statuses (message_id, user_id, status, attempts, last_event_at)
      SELECT id, user_id, 'delayed', 1, '2026-08-13T09:00:00.000Z' FROM workspace_messages WHERE id LIKE 'unthreaded-%';
    `);
    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'trash', messageIds: ['sent-1', 'unthreaded-invoice', 'unthreaded-status'], threadKeys: ['legacy:sent-thread'],
      scope: mutationScope('sent', null, 'filtered', 'subject:Invoice', 'attention')
    });
    expect(result.skippedCount).toBe(1);
    expect(result.summaries.map(({ id }) => id).sort()).toEqual(['sent-1', 'unthreaded-invoice']);
    expect(database.query("SELECT deleted_at FROM workspace_messages WHERE id = 'unthreaded-status'").get()).toEqual({ deleted_at: null });
  });

  test('filtered thread actions apply the current server-side search query', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);

    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'star',
      messageIds: ['email:incoming-1'],
      threadKeys: ['shared-rfc'],
      scope: mutationScope('inbox', { kind: 'address', id: 'address-a' }, 'filtered', 'subject:alert')
    });

    expect(result.summaries.map((summary) => summary.id)).toEqual(['email:incoming-1']);
    expect(database.query(`SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-1'`).get()).toEqual({ is_starred: 1 });
    expect(database.query(`SELECT is_starred FROM workspace_email_states WHERE email_message_id = 'incoming-a-read'`).get()).toEqual({ is_starred: 0 });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE email_message_id = 'incoming-b'`).get()).toEqual({ count: 0 });
  });

  test('whole Owner thread expansion is explicit and crosses address filters', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);

    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['email:incoming-1'],
      threadKeys: ['shared-rfc'],
      scope: mutationScope('inbox', { kind: 'address', id: 'address-a' }, 'owner')
    });

    expect(result.summaries.map((summary) => summary.id).sort()).toEqual([
      'email:incoming-1', 'email:incoming-a-read', 'email:incoming-b', 'inbox-b'
    ]);
    expect(database.query(`SELECT is_read FROM workspace_email_states WHERE email_message_id = 'incoming-b'`).get()).toEqual({ is_read: 1 });
    expect(database.query(`SELECT is_read FROM workspace_messages WHERE id = 'inbox-b'`).get()).toEqual({ is_read: 1 });
    expect(result.metricsScope.identityFilter).toEqual({ kind: 'address', id: 'address-a' });
  });

  test('rejects out-of-scope IDs before writes', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);
    database.query(`
      INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key, direction)
      VALUES ('foreign-inbox', 'user-2', 'Foreign <f@example.test>', 'f@beta.example', 'Foreign',
        '2026-08-13T14:00:00.000Z', 'foreign', 'raw/foreign-inbox', 'inbound')
    `).run();

    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['email:incoming-b'],
      scope: mutationScope('inbox', { kind: 'address', id: 'address-a' })
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['email:foreign-inbox'],
      scope: mutationScope()
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['sent-1'],
      scope: mutationScope('inbox')
    })).rejects.toMatchObject({ code: 'MAILBOX_MESSAGE_NOT_FOUND' });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['email:incoming-1'],
      scope: mutationScope('inbox', { kind: 'address', id: 'missing-address' })
    })).rejects.toMatchObject({ code: 'MAIL_IDENTITY_NOT_FOUND' });
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['email:incoming-1'],
      scope: mutationScope('inbox', { kind: 'address', id: '../address-a' })
    })).rejects.toMatchObject({ code: 'INVALID_MAILBOX_SCOPE' });

    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE user_id = 'user-1'`).get()).toEqual({ count: 1 });
    expect(database.query(`SELECT is_read FROM workspace_messages WHERE id = 'inbox-b'`).get()).toEqual({ is_read: 0 });
  });

  test('rejects owner thread expansion above the cap before writes', async () => {
    const { env, workspace, database } = fixture();
    insertCrossAddressThread(database);
    const insert = database.query(`
      INSERT INTO email_messages (
        id, owner_user_id, "from", "to", subject, "timestamp", snippet, raw_key,
        text_body, direction, message_id, thread_key, mail_domain_id, mail_address_id
      ) VALUES (?, 'user-1', 'Carol <carol@example.test>', 'ada@beta.example', 'Overflow',
        '2026-08-13T12:00:00.000Z', 'overflow', ?, 'body', 'inbound',
        '<shared-rfc@example.test>', 'shared-rfc', 'domain-b', 'address-b')
    `);
    for (let index = 0; index < 98; index += 1) insert.run(`overflow-${index}`, `raw/overflow-${index}`);

    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'read',
      messageIds: ['email:incoming-1'],
      threadKeys: ['shared-rfc'],
      scope: mutationScope('inbox', { kind: 'address', id: 'address-a' }, 'owner')
    })).rejects.toMatchObject({ code: 'MAILBOX_SELECTION_TOO_LARGE' });

    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_email_states WHERE user_id = 'user-1'`).get()).toEqual({ count: 1 });
    expect(database.query(`SELECT is_read FROM workspace_messages WHERE id = 'inbox-b'`).get()).toEqual({ is_read: 0 });
  });
});

describe('inbox category pages and manual overrides', () => {
  function categoryFixture() {
    const value = fixture();
    value.database.query(`UPDATE workspace_messages SET subject = 'Special offer', message_id = '<category-thread@example.test>', thread_key = 'shared-topic' WHERE id = 'inbox-z'`).run();
    value.database.query(`UPDATE workspace_messages SET message_id = '<category-thread@example.test>', thread_key = 'shared-topic' WHERE id = 'inbox-a'`).run();
    value.database.query(`UPDATE email_messages SET subject = 'Special offer', message_id = '<category-thread@example.test>', thread_key = 'shared-topic' WHERE id = 'incoming-1'`).run();
    return value;
  }

  test('filters both message sources before LIMIT and counts category matches before pagination', async () => {
    const { env, workspace } = categoryFixture();
    const first = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=promotions&limit=1')));
    expect(first.messages.map((message) => message.id)).toEqual(['email:incoming-1']);
    expect(first.messages[0]).toMatchObject({ inboxCategory: 'promotions', inboxCategoryOverride: null });
    expect(first.searchTotal).toBe(2);
    expect(first.category).toBe('promotions');
    expect(first.hasMore).toBe(true);
    const second = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams({ category: 'promotions', limit: '1', cursor: first.nextCursor! })));
    expect(second.messages.map((message) => message.id)).toEqual(['inbox-z']);
    expect(second.hasMore).toBe(false);
    expect(second.searchTotal).toBeUndefined();
    const primary = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=primary&limit=1')));
    expect(primary.messages.map((message) => message.id)).toEqual(['inbox-a']);
    expect(primary.hasMore).toBe(false);
    expect(primary.searchTotal).toBe(1);
    const unread = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=primary&filter=unread')));
    expect(unread.messages).toEqual([]);
    expect(unread.searchTotal).toBe(0);
  });

  test('combines category with FTS and preserves category in initial snapshots', async () => {
    const { env, workspace } = categoryFixture();
    const page = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=promotions&q=subject:offer')));
    expect(page.messages).toHaveLength(2);
    expect(page.searchTotal).toBe(2);
    const snapshot = await loadWorkspaceSnapshot(env, workspace, { category: 'primary' });
    expect(snapshot.workspace.activePage.category).toBe('primary');
    expect(snapshot.workspace.activePage.messages.map((message) => message.id)).toEqual(['inbox-a']);
  });

  test('persists a manual override and resetting it restores automatic classification', async () => {
    const { env, workspace, database } = categoryFixture();
    const scope = { section: 'inbox' as const, identityFilter: null, category: 'promotions' as const };
    const result = await changeMailboxCategories(env, workspace, { ids: ['email:incoming-1', 'inbox-z'], category: 'primary', scope });
    expect(result.summaries).toHaveLength(2);
    expect(result.summaries.every((message) => message.inboxCategory === 'primary' && message.inboxCategoryOverride === 'primary')).toBe(true);
    const remaining = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=promotions')));
    expect(remaining.messages).toEqual([]);
    expect(database.query(`SELECT from_email, to_email FROM workspace_messages WHERE id = 'inbox-z'`).get())
      .toEqual({ from_email: 'zed@example.test', to_email: 'ada@example.test' });
    const restored = await changeMailboxCategories(env, workspace, { ids: ['email:incoming-1', 'inbox-z'], category: null, scope: { ...scope, category: 'primary' } });
    expect(restored.summaries.every((message) => message.inboxCategory === 'promotions' && message.inboxCategoryOverride === null)).toBe(true);
  });

  test('rejects another owner or any out-of-scope selection without changing other selected mail', async () => {
    const { env, workspace, database } = categoryFixture();
    const scope = { section: 'inbox' as const, identityFilter: null, category: 'promotions' as const };
    await expect(changeMailboxCategories(env, { ...workspace, userId: 'another-owner' }, { ids: ['inbox-z'], category: 'primary', scope })).rejects.toMatchObject({ status: 404 });
    for (const otherId of ['inbox-a', 'sent-1', 'draft-1', 'missing']) {
      await expect(changeMailboxCategories(env, workspace, { ids: ['inbox-z', otherId], category: 'primary', scope })).rejects.toMatchObject({ status: 404 });
      expect(database.query(`SELECT inbox_category_v2 FROM workspace_messages WHERE id = 'inbox-z'`).get()).toEqual({ inbox_category_v2: null });
    }
  });

  test('scopes selected and filtered thread mutations to the current category', async () => {
    const { env, workspace, database } = categoryFixture();
    await expect(mutateWorkspaceMailbox(env, workspace, {
      action: 'trash', messageIds: ['inbox-a'],
      scope: { ...mutationScope(), category: 'promotions' }
    })).rejects.toMatchObject({ status: 404 });
    const result = await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: ['inbox-z'], threadKeys: ['shared-topic'],
      scope: { ...mutationScope('inbox', null, 'filtered'), category: 'promotions' }
    });
    expect(result.summaries.map((message) => message.id).sort()).toEqual(['email:incoming-1', 'inbox-z']);
    expect(database.query(`SELECT archived_at FROM workspace_messages WHERE id = 'inbox-a'`).get()).toEqual({ archived_at: null });
    const remaining = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=promotions')));
    expect(remaining.messages).toEqual([]);
  });
});

test('category pagination keeps equal-timestamp ties deterministic across sources and excludes foreign mail', async () => {
  const { env, workspace, database } = fixture();
  database.exec(`UPDATE email_messages SET inbox_category_v2 = 'updates', "timestamp" = '2026-08-13T12:00:00.000Z';
    UPDATE workspace_messages SET inbox_category_v2 = 'updates' WHERE folder = 'inbox';
    INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, inbox_category_v2)
    VALUES ('foreign-social', 'other-owner', 'notice@linkedin.com', 'other@example.test', 'Foreign', '2026-08-13T15:00:00.000Z', 'raw/foreign', 'updates');`);
  const found: string[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ category: 'updates', limit: '1' });
    if (cursor) params.set('cursor', cursor);
    const page = await loadMailboxPage(env, workspace, parseMailboxQuery(params));
    found.push(...page.messages.map((message) => message.id));
    cursor = page.nextCursor;
  } while (cursor);
  expect(found).toEqual(['inbox-z', 'email:incoming-1', 'inbox-a']);
});

test('category bulk changes support the 100-message limit with bounded D1 parameter counts', async () => {
  const { env, workspace, database } = fixture();
  const insert = database.query(`INSERT INTO workspace_messages
    (id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at, labels_json)
    VALUES (?, 'user-1', 'inbox', 'Sender', 'sender@example.test', 'Owner', 'owner@example.test', 'Personal', '', '', '2026-08-13T12:00:00.000Z', '[]')`);
  const ids = Array.from({ length: 100 }, (_, index) => `bulk-category-${index}`);
  for (const id of ids) insert.run(id);
  const result = await changeMailboxCategories(env, workspace, {
    ids, category: 'updates', scope: { section: 'inbox', identityFilter: null, category: 'primary' }
  });
  expect(result.summaries).toHaveLength(100);
  expect(result.summaries.every((row) => row.inboxCategory === 'updates')).toBe(true);
  expect((env.DB as unknown as TestD1).queries.every((sql) => (sql.match(/\?/gu) ?? []).length <= 100)).toBe(true);
});

test('category changes and tab pages retain the selected address boundary', async () => {
  const { env, workspace, database } = fixture();
  insertCrossAddressThread(database);
  database.exec(`UPDATE email_messages SET inbox_category_v2 = 'updates';
    UPDATE workspace_messages SET inbox_category_v2 = 'updates' WHERE folder = 'inbox';`);
  const page = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams('category=updates&identity=address:address-a')));
  expect(page.messages.map((message) => message.id)).toEqual(['email:incoming-1', 'email:incoming-a-read']);
  expect(page.searchTotal).toBe(2);
  await expect(changeMailboxCategories(env, workspace, {
    ids: ['email:incoming-1', 'email:incoming-b'], category: 'primary',
    scope: { section: 'inbox', identityFilter: { kind: 'address', id: 'address-a' }, category: 'updates' }
  })).rejects.toMatchObject({ status: 404 });
  expect(database.query(`SELECT inbox_category_v2 FROM email_messages WHERE id = 'incoming-1'`).get()).toEqual({ inbox_category_v2: 'updates' });
});


test('concurrent read and star patches persist both flags and read-only draft patches never overwrite stars', async () => {
  const { env, workspace, database } = fixture();
  database.query("INSERT OR REPLACE INTO workspace_schema_metadata (schema_name, schema_version, updated_at) VALUES ('flaremail', ?, '2026-10-09T00:00:00.000Z')").run(FLAREMAIL_SCHEMA_VERSION);
  for (const id of ['inbox-a', 'email:incoming-1', 'draft-1']) {
    await patchWorkspaceMessage(env, workspace, id, { read: false, starred: false });
    await Promise.all([
      patchWorkspaceMessage(env, workspace, id, { read: true }),
      patchWorkspaceMessage(env, workspace, id, { starred: true })
    ]);
    const final = await patchWorkspaceMessage(env, workspace, id, {});
    expect(final?.message).toMatchObject({ read: true, starred: true, body: '' });
  }
  expect((await getMailboxMetrics(env.DB, workspace.userId)).unreadCount).toBe(1);
});

test('flag writes preserve archive and never resurrect deleted mail', async () => {
  const { env, workspace, database } = fixture();
  database.query("INSERT OR REPLACE INTO workspace_schema_metadata (schema_name, schema_version, updated_at) VALUES ('flaremail', ?, '2026-10-09T00:00:00.000Z')").run(FLAREMAIL_SCHEMA_VERSION);
  await env.DB.batch([patchInboundFlags(env.DB, workspace.userId, 'incoming-1', { read: true }, '2026-10-09T00:00:00.000Z')]);
  database.exec("UPDATE workspace_email_states SET archived_at = '2026-10-09T00:00:00.000Z' WHERE email_message_id = 'incoming-1'");
  const changed = await patchWorkspaceMessage(env, workspace, 'email:incoming-1', { starred: true });
  expect(changed?.message).toMatchObject({ read: true, starred: true, archivedAt: '2026-10-09T00:00:00.000Z' });
  database.exec("UPDATE workspace_email_states SET deleted_at = '2026-10-09T00:01:00.000Z' WHERE email_message_id = 'incoming-1'; UPDATE workspace_messages SET deleted_at = '2026-10-09T00:01:00.000Z' WHERE id = 'inbox-a'");
  await env.DB.batch([patchInboundFlags(env.DB, workspace.userId, 'incoming-1', { read: false }, '2026-10-09T00:02:00.000Z')]);
  expect(database.query("SELECT is_read, deleted_at FROM workspace_email_states WHERE email_message_id = 'incoming-1'").get()).toEqual({ is_read: 1, deleted_at: '2026-10-09T00:01:00.000Z' });
  expect(await patchWorkspaceMessage(env, workspace, 'inbox-a', { read: true })).toBeNull();
});

describe('session-bound mailbox keysets', () => {
  test.each(['2026-08-13T13:00:00.000Z', '2026-08-13T13:00:00Z'])(
    'orders same-ID messages, inbound and drafts across one-row page boundaries at %s', async (timestamp) => {
    const { env, workspace, database } = fixture();
    database.exec(`
      UPDATE email_messages SET "timestamp" = '${timestamp}' WHERE id = 'incoming-1';
      UPDATE workspace_messages SET id = 'email:incoming-1', sent_at = '${timestamp}' WHERE id = 'inbox-z';
      UPDATE workspace_drafts SET id = 'email:incoming-1', updated_at = '${timestamp}';
      INSERT INTO workspace_email_states (id, user_id, email_message_id, is_starred)
        VALUES ('state', 'user-1', 'incoming-1', 1);
      INSERT INTO workspace_messages (id, user_id, folder, from_name, from_email, to_name, to_email, subject, body, sent_at, is_starred)
        VALUES ('Z', 'user-1', 'sent', '', '', '', '', '', '', '${timestamp}', 1),
               ('a', 'user-1', 'sent', '', '', '', '', '', '', '${timestamp}', 1),
               ('foreign', 'user-2', 'inbox', '', '', '', '', '', '', '${timestamp}', 1);
    `);
    const params = new URLSearchParams({ folder: 'starred', limit: '1' });
    for (const [id, entityKind, folder] of [
      ['email:incoming-1', 'message', 'inbox'], ['email:incoming-1', 'inbound', 'inbox'],
      ['email:incoming-1', 'draft', 'drafts'], ['a', 'message', 'sent'], ['Z', 'message', 'sent']
    ]) {
      const page = await loadMailboxPage(env, workspace, parseMailboxQuery(params));
      expect(page).toMatchObject({ folder: 'starred', section: 'starred', category: 'all', labelId: null,
        messages: [{ id, entityKind, folder, ownerUserId: workspace.userId }] });
      if (id === 'Z') expect(page.nextCursor).toBeNull();
      else params.set('cursor', page.nextCursor!);
    }
  });

  test('rejects forged positions, changed scope, foreign owners, switched and revoked sessions before listing', async () => {
    const { env, workspace, database } = fixture();
    const first = await loadMailboxPage(env, workspace, query('inbox', { limit: 1 }));
    const cursor = first.nextCursor!;
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    const db = env.DB as unknown as TestD1;
    db.queries = [];
    const reject = async (session: WorkspaceContext, token: string, q = '') => {
      await expect(loadMailboxPage(env, session, parseMailboxQuery(new URLSearchParams({ cursor: token, q }))))
        .rejects.toMatchObject({ status: 400, code: 'INVALID_CURSOR' });
    };
    for (const change of [{ id: 'other' }, { timestamp: '2026-09-01T12:00:00.000Z' }, { entityKind: 'message' },
      { query: 'changed' }, { mac: 'a'.repeat(43) }]) {
      await reject(workspace, Buffer.from(JSON.stringify({ ...raw, ...change })).toString('base64url'), change.query);
    }
    database.exec(`INSERT INTO workspace_sessions (id, user_id, token_hash, expires_at) VALUES
      ('other', 'user-2', 'second-hash', '2999-01-01T00:00:00.000Z'),
      ('switched', 'user-1', 'third-hash', '2999-01-01T00:00:00.000Z')`);
    await reject({ ...workspace, id: 'other', userId: 'user-2' }, cursor);
    await reject({ ...workspace, id: 'switched' }, cursor);
    await reject({ ...workspace, userId: 'user-2' }, cursor);
    database.exec("UPDATE workspace_sessions SET revoked_at = '2026-08-13T12:00:00.000Z'");
    await reject(workspace, cursor);
    expect(db.queries.every((sql) => sql.includes('FROM workspace_sessions'))).toBe(true);
  });

  test('keeps foreign delivery attempt timestamps out of sent rows', async () => {
    const { env, workspace, database } = fixture();
    database.exec(`INSERT INTO workspace_delivery_attempts (id, message_id, user_id, attempt_number, status, started_at)
      VALUES ('foreign-attempt', 'sent-1', 'user-2', 1, 'failed', '2026-08-13T12:00:00.000Z')`);
    const page = await loadMailboxPage(env, workspace, query('sent'));
    expect(page.messages[0]).toMatchObject({ entityKind: 'message', folder: 'sent', ownerUserId: 'user-1', deliveryAttemptStartedAt: null });
  });
});

describe('active search result proofs', () => {
  const sent = 'folder=sent&query=report&identity=domain:zone&status=delivered';
  const inbox = 'folder=inbox&query=alert';
  const drafts = 'folder=drafts&query=alert';
  type Hit = Awaited<ReturnType<typeof activeSearchPage>>['messages'][number];
  const selected = (query: string, hit: Hit) => {
    const params = new URLSearchParams(query);
    params.delete('cursor');
    params.delete('limit');
    for (const field of ['entityKind', 'id', 'addressId', 'domainId'] as const) params.set(field, hit[field]);
    return params;
  };

  function setup() {
    const { env: storage, database, workspace } = fixture();
    const env = { ...storage, SEARCH_PROOF_SIGNING_KEY: randomBytes(32).toString('hex') };
    database.exec(`INSERT INTO workspace_owner VALUES (1,'user-1');
      INSERT INTO mail_domains (id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES ('zone','user-1','example.test','zone','worker'),('other','other','other.test','other','worker');
      INSERT INTO mail_addresses (id,owner_user_id,domain_id,email,local_part,display_name)
        VALUES ('addr','user-1','zone','ada@example.test','ada','Ada'),('other','other','other','other@other.test','other','Other');
      UPDATE workspace_messages SET recipient_address_id='addr',direction='inbound' WHERE folder='inbox';
      UPDATE workspace_messages SET sender_address_id='addr',bcc_json='[private-bcc]' WHERE folder='sent';
      UPDATE email_messages SET mail_address_id='addr',mail_domain_id='zone',recipient_status='managed';
      UPDATE workspace_drafts SET sender_address_id='addr', from_email='ada@example.test', from_name='Ada'`);
    const page = (query: string) => activeSearchPage(env, workspace, new URLSearchParams(query));
    const first = async (query: string) => {
      const rows = (await page(query)).messages;
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };
    const body = (query: string, hit: Hit, proof: string | null = hit.proof) =>
      activeSearchBody(env, workspace, selected(query, hit), proof);
    return { env, workspace, database, page, body, first };
  }

  test('fails closed before any search SQL without a dedicated key and keeps legacy pagination independent', async () => {
    const { env, workspace, first, database } = setup();
    const hit = await first(sent);
    const log = (env.DB as unknown as TestD1).queries;
    log.length = 0;
    const { SEARCH_PROOF_SIGNING_KEY: key, ...legacy } = env;
    for (const candidate of [legacy, ...['', key.slice(1), key + '0', '00'.repeat(32), 'af'.repeat(32),
      'g'.repeat(64), key + '\n', 'A' + key.slice(1)].map(value => ({ ...legacy, SEARCH_PROOF_SIGNING_KEY: value }))]) {
      const unavailable = { status: 503, code: 'SEARCH_PROOF_UNAVAILABLE' };
      await expect(activeSearchPage(candidate, workspace, new URLSearchParams(sent))).rejects.toMatchObject(unavailable);
      await expect(activeSearchBody(candidate, workspace, selected(sent, hit), hit.proof)).rejects.toMatchObject(unavailable);
    }
    expect(log).toHaveLength(0);
    database.exec("UPDATE workspace_messages SET subject='Inbound alert' WHERE id='inbox-z'");
    const old = (suffix: string) => loadMailboxPage(legacy, workspace, parseMailboxQuery(new URLSearchParams(inbox + suffix)));
    const page = await old('&limit=1');
    expect(page.nextCursor).toBeTruthy();
    expect((await old('&cursor=' + page.nextCursor)).messages).toHaveLength(1);
  });

  test('refuses a cookie-derived signing key and attempted renewal of an expired selection', async () => {
    const { env, database, workspace, first, body } = setup();
    const cookieHash = await hashSessionToken('isolated-cookie-fixture');
    database.query('UPDATE workspace_sessions SET token_hash=?').run(cookieHash);
    const hit = await first(sent);
    const original = Date.now;
    try {
      Date.now = () => hit.expiresAt * 1000;
      await expect(body(sent, hit)).rejects.toMatchObject({ status: 409 });
      // A second local test signer only knows the synthetic cookie digest.
      const untrusted = { ...env, SEARCH_PROOF_SIGNING_KEY: Buffer.from(cookieHash, 'base64url').toString('hex') };
      const alternate = (await activeSearchPage(untrusted, workspace, new URLSearchParams(sent))).messages[0]!;
      expect(alternate.expiresAt).toBe(hit.expiresAt + 300);
      expect(alternate.revision).not.toBe(hit.revision);
      const log = (env.DB as unknown as TestD1).queries;
      log.length = 0;
      for (const proof of [alternate.proof, alternate.proof.replace(alternate.revision, hit.revision),
        hit.proof.replace(String(hit.expiresAt), String(alternate.expiresAt))]) {
        await expect(body(sent, hit, proof)).rejects.toMatchObject({ code: 'INVALID_ACTIVE_SEARCH' });
      }
      expect(log.some(sql => sql.includes('workspace_messages'))).toBe(false);
    } finally { Date.now = original; }
  });

  test('rotating either server key or session digest invalidates proofs, revisions and search cursors', async () => {
    const { env, database, page, body } = setup();
    database.exec("UPDATE workspace_messages SET subject='Inbound alert' WHERE id='inbox-z'");
    for (const rotate of [() => { env.SEARCH_PROOF_SIGNING_KEY = randomBytes(32).toString('hex'); },
      () => database.exec("UPDATE workspace_sessions SET token_hash='replacement'")]) {
      const previous = await page(inbox + '&limit=1');
      const hit = previous.messages[0]!;
      expect(previous.nextCursor).toBeTruthy();
      expect(JSON.stringify(previous).includes(env.SEARCH_PROOF_SIGNING_KEY)).toBe(false);
      rotate();
      await expect(body(inbox, hit)).rejects.toMatchObject({ code: 'INVALID_ACTIVE_SEARCH' });
      await expect(page(inbox + '&cursor=' + previous.nextCursor)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
      const next = (await page(inbox + '&limit=1')).messages[0]!;
      expect(next.revision).not.toBe(hit.revision);
      expect((await body(inbox, next)).revision).toBe(next.revision);
    }
  });

  test('proves each typed source without body prefetch, hidden fields or writes', async () => {
    const { env, first, body } = setup();
    for (const [scope, kind, value] of [[sent, 'message', 'sent body'], [inbox, 'inbound', 'incoming body'],
      [drafts, 'draft', 'draft body'], ['folder=inbox&query=Alpha&filter=unread&identity=address:addr', 'message', 'body z']] as const) {
      const hit = await first(scope);
      expect(hit).toMatchObject({ status: 'active', entityKind: kind, domainId: 'zone', addressId: 'addr', ownerUserId: 'user-1' });
      expect(hit.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now()/1000) + 300);
      expect(hit.proof).toHaveLength(102);
      expect(Object.keys(hit).sort()).toEqual(['addressId', 'deliveryStatus', 'domainId', 'entityKind', 'expiresAt',
        'folder', 'id', 'ownerUserId', 'proof', 'read', 'revision', 'sentAt', 'starred', 'status', 'subject']);
      expect(hit.subject).not.toMatch(/private|body|bcc|token|synthetic-hash|objectKey|provider|snippet/iu);
      const text = await body(scope, hit);
      expect(text).toMatchObject({ id: hit.id, revision: hit.revision, body: value, bodyState: 'text' });
      expect(await body(scope, hit)).toEqual(text);
    }
    const logs = (env.DB as unknown as TestD1).queries;
    expect(logs.every(sql => sql.trimStart().startsWith('SELECT'))).toBe(true);
    expect(logs.find(sql => sql.includes('AS generation'))).not.toContain('AS selectedBody');
  });

  test('rechecks advanced filters and never interprets another source as an attachment', async () => {
    const { database, first, page, body } = setup();
    database.exec(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key,relation_type,state)
      VALUES('f','user-1','sent-1','f','test','inbound','ready')`);
    const scope = 'folder=sent&query=' + encodeURIComponent('subject:report to:bob date:2026-08-13 has:attachment status:delivered');
    expect((await page(scope)).messages).toHaveLength(0);
    database.exec("UPDATE workspace_attachments SET relation_type='message'");
    const hit = await first(scope);
    database.exec("UPDATE workspace_attachments SET state='delete_pending'");
    await expect(body(scope, hit)).rejects.toMatchObject({ status: 409 });
    expect((await page('folder=sent&query=report&filter=attention')).messages).toHaveLength(0);
    const label = await first('folder=inbox&query=label:Inbound&category=primary');
    expect(label.entityKind).toBe('inbound');
  });

  test('refuses ambiguous, empty or inactive scopes even with quoting or escaping', async () => {
    const { page } = setup();
    for (const raw of ['is:trash', '"is:trash"', 'is\\:trash', 'is:archived', '""', '  a ', ' ', 'a\0b']) {
      await expect(page('folder=inbox&query=' + encodeURIComponent(raw))).rejects.toMatchObject({ status: 400 });
    }
    for (const scope of ['folder=archive&query=alert', 'query=alert', 'folder=inbox', inbox + '&folder=inbox',
      inbox + '&query=alert', inbox + '&identity=', inbox + '&section=trash', inbox + '&unknown=a',
      inbox + '&limit=01', inbox + '&limit=101', sent + '&status=sent']) {
      await expect(page(scope)).rejects.toMatchObject({ status: 400 });
    }
    await expect(page(inbox + '&identity=domain:other')).rejects.toMatchObject({ status: 404 });
  });

  test('checks signature, exact Unicode and typed selection before querying any message', async () => {
    const { env, database, workspace, first, body } = setup();
    database.exec("UPDATE workspace_messages SET subject='邮件 Café+🙂' WHERE id='sent-1'");
    const scope = 'folder=sent&query=' + encodeURIComponent('邮件 Café+🙂');
    const hit = await first(scope);
    const log = (env.DB as unknown as TestD1).queries;
    log.length = 0;
    for (const token of [null, '', 'x'.repeat(4097), hit.proof + '=', hit.proof.replace(/^sp1\.\d+/u, 'sp1.0000000000'),
      hit.proof.slice(0, -1) + (hit.proof.endsWith('x') ? 'y' : 'x'), hit.proof + ',' + hit.proof]) {
      await expect(body(scope, hit, token)).rejects.toMatchObject({ status: 400 });
    }
    for (const other of [scope.replace('Cafe%CC%81','Caf%C3%A9'), scope + '&filter=unread', scope + '&identity=domain:zone',
      scope + '&status=delivered', scope.replace('sent','inbox')]) {
      await expect(body(other, hit)).rejects.toMatchObject({ status: 400 });
    }
    for (const [key, value] of [['id','other'], ['entityKind','inbound'], ['domainId','other'], ['addressId','other']] as const) {
      const params = selected(scope, hit);
      params.set(key, value);
      await expect(activeSearchBody(env, workspace, params, hit.proof)).rejects.toMatchObject({ status: 400 });
    }
    expect(log.some(sql => sql.includes('workspace_messages'))).toBe(false);
  });

  test('separates cursor purposes and ties across identical public IDs', async () => {
    const { database, page, env, workspace, body } = setup();
    database.exec(`UPDATE workspace_messages SET id='email:incoming-1', subject='Inbound alert',
      sent_at='2026-08-13T13:00:00.000Z' WHERE id='inbox-z'`);
    const first = await page(inbox + '&limit=1');
    expect(first.nextCursor).toBeTruthy();
    const next = inbox + '&cursor=' + first.nextCursor;
    const second = await page(next);
    expect(second.nextCursor).toBeNull();
    const left = first.messages[0]!, right = second.messages[0]!;
    expect(left.id).toBe(right.id);
    expect([left.entityKind,right.entityKind]).toEqual(['message','inbound']);
    expect((await body(inbox, left)).body).toBe('body z');
    expect((await body(inbox, right)).body).toBe('incoming body');
    await expect(body(inbox, right, left.proof)).rejects.toMatchObject({ status: 400 });
    await expect(page(next + '&filter=starred')).rejects.toMatchObject({ status: 400 });
    await expect(loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams(next)))).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    const old = await loadMailboxPage(env, workspace, parseMailboxQuery(new URLSearchParams(inbox + '&limit=1')));
    await expect(page(inbox + '&cursor=' + old.nextCursor)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  });

  test.each([
    [sent,"UPDATE workspace_messages SET body='different' WHERE id='sent-1'"],
    [sent,"UPDATE workspace_messages SET archived_at='now'"],
    [sent,"UPDATE workspace_messages SET deleted_at='now'"],
    [sent,"UPDATE workspace_messages SET sender_address_id=NULL"],
    [sent,"UPDATE workspace_messages SET user_id='other'"],
    [sent,"UPDATE workspace_delivery_statuses SET status='failed'"],
    [sent,"UPDATE mail_addresses SET updated_at='changed'"],
    [sent,"UPDATE mail_addresses SET lifecycle_status='disabled'"],
    [sent,"UPDATE mail_addresses SET owner_user_id='other'"],
    [sent,"UPDATE mail_domains SET owner_user_id='other'"],
    [sent,"UPDATE mail_domains SET enabled=0"],
    [sent,"UPDATE workspace_search_documents SET mail_address_id='other'"],
    [sent,"UPDATE workspace_search_documents SET subject_text='unrelated' WHERE entity_kind='message'"],
    [inbox,"UPDATE email_messages SET mail_domain_id='other'"],
    [inbox,"UPDATE email_messages SET recipient_status='unregistered'"],
    [inbox,"UPDATE email_messages SET direction='outbound'"],
    [inbox,"UPDATE email_messages SET text_body='different'"],
    [inbox,"INSERT INTO workspace_email_states(id,user_id,email_message_id,quarantined_at) VALUES('s','user-1','incoming-1','now')"],
    [inbox,"INSERT INTO workspace_email_states(id,user_id,email_message_id,deleted_at) VALUES('s','user-1','incoming-1','now')"],
    [drafts,"UPDATE workspace_drafts SET attachment_revision=attachment_revision+1"],
    [drafts,"UPDATE workspace_drafts SET deleted_at='now'"],
    [drafts,"UPDATE workspace_drafts SET body='different'"]
  ])('refuses a changed result for %s after %s', async (scope, sql) => {
    const { database, first, body } = setup();
    const hit = await first(scope);
    database.exec(sql);
    await expect(body(scope, hit)).rejects.toMatchObject({ status: 409 });
  });

  test('returns no text when the singleton Owner changes during final session confirmation', async () => {
    const { env, database, first, body } = setup();
    const hit = await first(sent);
    let lookups = 0;
    (env.DB as unknown as TestD1).beforePrepare = sql => {
      if (sql.includes('FROM workspace_sessions s') && ++lookups === 2) database.exec("UPDATE workspace_owner SET user_id='other'");
    };
    await expect(body(sent, hit)).rejects.toMatchObject({ status: 401 });
  });

  test('distinguishes verified empty text, an incomplete projection and a missing canonical object', async () => {
    const { database, first, body, page } = setup();
    database.exec("UPDATE email_messages SET text_body=''");
    expect(await body(inbox, await first(inbox))).toMatchObject({ body: '', bodyState: 'empty' });
    database.query('UPDATE email_messages SET text_body=?').run('a'.repeat(128 * 1024 - 3));
    await expect(body(inbox, await first(inbox))).rejects.toMatchObject({ code: 'BODY_INCOMPLETE' });
    const hit = await first(sent);
    database.exec("UPDATE workspace_messages SET body_object_id='absent'");
    await expect(body(sent, hit)).rejects.toMatchObject({ status: 409 });
    expect((await page(sent)).messages).toHaveLength(0);
  });

  test('isolates sessions and owners, caps expiry and rejects old proofs', async () => {
    const { database, workspace, first, body } = setup();
    const until = Math.floor(Date.now()/1000) + 30;
    database.query('UPDATE workspace_sessions SET expires_at=?').run(new Date(until * 1000).toISOString());
    const hit = await first(sent);
    expect(hit.expiresAt).toBe(until);
    database.exec("INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('new','user-1','new-hash','2999-01-01T00:00:00.000Z')");
    workspace.id = 'new';
    await expect(body(sent, hit)).rejects.toMatchObject({ status: 400 });
    workspace.userId = 'other';
    await expect(body(sent, hit)).rejects.toMatchObject({ status: 401 });
    workspace.userId = 'user-1';
    workspace.id = 'session-1';
    database.exec("UPDATE workspace_sessions SET expires_at='2999-01-01T00:00:00.000Z'");
    const original = Date.now;
    try {
      Date.now = () => until * 1000;
      await expect(body(sent, hit)).rejects.toMatchObject({ status: 409 });
    } finally { Date.now = original; }
    database.exec("UPDATE workspace_sessions SET revoked_at='revoked'");
    await expect(body(sent, hit)).rejects.toMatchObject({ status: 401 });
  });

  test.each(["UPDATE workspace_messages SET subject='changed'", "UPDATE mail_body_objects SET state='delete_pending'",
    "UPDATE workspace_owner SET user_id='other'", "UPDATE workspace_sessions SET revoked_at='now'"])(
    'rechecks after a verified canonical read racing %s', async sql => {
      const { env, database, first, body } = setup();
      const object = (await prepareBodyObject('workspace_message', 'sent-1', 'canonical', '<p>private</p>', { force: true }))!;
      database.query(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,created_at,updated_at)
        VALUES (?,'user-1','workspace_message','sent-1',?,?,?,'then','then')`).run(object.id, object.key, object.sizeBytes, object.sha256);
      database.query("UPDATE workspace_messages SET body_object_id=? WHERE id='sent-1'").run(object.id);
      const hit = await first(sent);
      let race = false;
      env.BUCKET = { get: async () => ({ size: object.sizeBytes, arrayBuffer: async () => {
        if (race) database.exec(sql);
        return object.bytes.buffer;
      } }) } as unknown as R2Bucket;
      expect((await body(sent, hit)).body).toBe('canonical');
      race = true;
      await expect(body(sent, hit)).rejects.toMatchObject({ status: sql.includes('sessions') ? 401 : 409 });
    });
});

describe('read-only collection proof v1', () => {
  const archive = 'collection=archive';
  const starred = 'collection=starred';
  const label = 'collection=label&label=work';
  type Hit = Awaited<ReturnType<typeof collectionPage>>['messages'][number];
  function setup() {
    const { env: storage, database, workspace } = fixture();
    const env = { ...storage, SEARCH_PROOF_SIGNING_KEY: randomBytes(32).toString('hex') };
    database.exec(`INSERT INTO workspace_schema_metadata VALUES('flaremail',46,'now');
      INSERT INTO workspace_users(id,name,role) VALUES('user-1','Ada','owner'),('other','Other','owner');
      INSERT INTO workspace_owner VALUES(1,'user-1');
      INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES('zone','user-1','example.test','zone','worker');
      INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,receive_enabled,send_enabled,routing_state)
        VALUES('addr','user-1','zone','ada@example.test','ada','Ada',1,1,'active');
      INSERT INTO mail_labels VALUES('work','user-1','项目','项目','then','then'),('private','other','Other','other','then','then');
      UPDATE workspace_messages SET recipient_address_id='addr',direction='inbound' WHERE folder='inbox';
      UPDATE workspace_messages SET sender_address_id='addr',bcc_json='[private-bcc]',is_starred=1 WHERE folder='sent';
      UPDATE workspace_messages SET archived_at='2026-08-14T00:00:00Z' WHERE id IN ('inbox-z','sent-1');
      UPDATE email_messages SET mail_address_id='addr',mail_domain_id='zone',recipient_status='managed',
        dedupe_key='synthetic-source',idempotency_key='synthetic-source',
        reply_to_json='[{"name":"Reply","email":"reply@example.test"}]';
      INSERT INTO workspace_email_states(id,user_id,email_message_id,is_starred,archived_at)
        VALUES('state','user-1','incoming-1',1,'2026-08-14T00:00:00Z');
      UPDATE workspace_drafts SET sender_address_id='addr',from_email='ada@example.test',from_name='Ada',bcc_json='[private-bcc]';
      INSERT INTO mail_message_labels VALUES
        ('user-1','work','workspace','sent-1','then'),('user-1','work','inbound','incoming-1','then'),
        ('user-1','work','draft','draft-1','then')`);
    const page = (q: string) => collectionPage(env, workspace, new URLSearchParams(q));
    const hit = async (q: string, id: string) => (await page(q)).messages.find(m => m.id === id)!;
    const detail = (q: string, item: Hit, proof: string | null = item.proof) => {
      const params = new URLSearchParams(q);
      for (const key of ['entityKind','id','folder','domainId','addressId'] as const) params.append(key,item[key]);
      return collectionDetail(env, workspace, params, proof);
    };
    return { env, workspace, database, page, hit, detail, db: env.DB as unknown as TestD1 };
  }

  test('returns complete text and visible headers for exact members, never marks read or queries FTS', async () => {
    const { db, database, page, detail } = setup();
    const before = database.query('SELECT total_changes() AS n').get();
    for (const [q,ids] of [
      [archive,['email:incoming-1','inbox-z','sent-1']],
      [starred,['email:incoming-1','inbox-z','draft-1','sent-1']],
      [label,['email:incoming-1','draft-1','sent-1']]
    ] as const) {
      const list = await page(q);
      expect(list.messages.map(m => m.id)).toEqual([...ids]);
      expect(JSON.stringify(list)).not.toMatch(/"body"|synthetic-hash|private-bcc|legacy-copy|reply@example|"provider"|raw_key/iu);
      for (const item of list.messages) {
        const data = await detail(q,item);
        expect(data).toMatchObject({ id: item.id, entityKind: item.entityKind, folder: item.folder, addressEmail: 'ada@example.test',
          read: item.read, bodyState: 'text', body: ({ 'email:incoming-1':'incoming body','inbox-z':'body z','draft-1':'draft body','sent-1':'sent body' })[item.id] });
        expect(JSON.stringify(data)).not.toMatch(/"bcc\w*"|objectKey|synthetic-hash|"provider"|"html"|raw_key|private-bcc|"proof"/iu);
        if (item.entityKind === 'inbound') expect(data.replyTo[0]?.email).toBe('reply@example.test');
        if (item.folder === 'sent') expect(data.cc[0]?.email).toBe('legacy-copy@example.test');
        if (q === label) expect(data.labelName).toBe('项目');
      }
    }
    expect(database.query('SELECT total_changes() AS n').get()).toEqual(before);
    expect(db.queries.some(sql => /workspace_search_fts|\b(?:insert|update|delete)\b/iu.test(sql))).toBeFalse();
  });

  test('paginates colliding types at the same second, with collection and identity scoped cursors', async () => {
    const { database, page, detail } = setup();
    database.exec(`DELETE FROM workspace_drafts;
      INSERT INTO workspace_drafts(id,user_id,subject,body,from_email,sender_address_id,is_starred,updated_at)
        VALUES('sent-1','user-1','Draft','isolated','ada@example.test','addr',1,'2026-08-13T09:00:00Z');
      UPDATE workspace_messages SET sent_at='2026-08-13T09:00:00Z' WHERE id='sent-1'`);
    const first = await page(starred + '&limit=3');
    const left = first.messages[2]!;
    const cursor = '&cursor=' + first.nextCursor;
    const right = (await page(starred + cursor)).messages[0]!;
    expect([left.entityKind,right.entityKind]).toEqual(['message','draft']);
    expect(left.id).toBe(right.id);
    expect((await detail(starred,right)).body).toBe('isolated');
    await expect(detail(starred,right,left.proof)).rejects.toMatchObject({ status: 400 });
    for (const q of [archive,label,starred + '&identity=domain:zone']) await expect(page(q + cursor)).rejects.toMatchObject({ status: 400 });
    await expect(page(starred + cursor + 'x')).rejects.toMatchObject({ status: 400 });
  });

  test('rejects wrong or missing selectors and forged or expired proofs before loading content', async () => {
    const { env, page, hit, detail, db, database, workspace } = setup();
    const q = label + '&identity=address:addr';
    const item = await hit(q,'sent-1');
    for (const bad of ['', 'collection=trash', label + '&label=other', starred + '&label=work', archive + '&query=foo',
      starred + '&limit=41', archive + '&folder=sent']) await expect(page(bad)).rejects.toMatchObject({ status: 400 });
    await expect(page('collection=label&label=private')).rejects.toMatchObject({ status: 404 });
    await expect(collectionDetail(env,workspace,new URLSearchParams(q),item.proof)).rejects.toMatchObject({ status: 400 });
    db.queries.length = 0;
    for (const changed of [{addressId:'other'},{domainId:'other'},{id:'inbox-z'},{id:'email:sent-1'},{folder:'inbox' as const}]) {
      await expect(detail(q,{ ...item,...changed })).rejects.toMatchObject({ status: 400 });
    }
    for (const wrong of [null,item.proof + 'x',item.proof.replace('cp1','sp1'),item.proof.replace(String(item.expiresAt),String(item.expiresAt + 60))]) {
      await expect(detail(q,item,wrong)).rejects.toMatchObject({ status: 400 });
    }
    for (const other of [archive,starred,label,q + '&entityKind=draft']) await expect(detail(other,item)).rejects.toMatchObject({ status: 400 });
    const clock = Date.now;
    try {
      Date.now = () => item.expiresAt * 1000;
      await expect(detail(q,item)).rejects.toMatchObject({ status: 409 });
    } finally { Date.now = clock; }
    database.exec("INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('other','user-1','other','2999-01-01T00:00:00.000Z')");
    workspace.id = 'other';
    await expect(detail(q,item)).rejects.toMatchObject({ status: 400 });
    workspace.id = 'session-1';
    env.SEARCH_PROOF_SIGNING_KEY = randomBytes(32).toString('hex');
    await expect(detail(q,item)).rejects.toMatchObject({ status: 400 });
    env.SEARCH_PROOF_SIGNING_KEY = '';
    await expect(detail(q,item)).rejects.toMatchObject({ status: 503 });
    await expect(page(q)).rejects.toMatchObject({ status: 503 });
    expect(db.queries.some(sql => sql.includes('workspace_messages'))).toBeFalse();
  });

  test.each([
    [archive,'email:incoming-1',"UPDATE workspace_email_states SET archived_at=NULL"],
    [archive,'sent-1',"UPDATE workspace_messages SET archived_at=NULL"],
    [starred,'email:incoming-1',"UPDATE workspace_email_states SET is_starred=0"],
    [starred,'draft-1',"UPDATE workspace_drafts SET is_starred=0"],
    [starred,'sent-1',"UPDATE workspace_messages SET archived_at=NULL"],
    [label,'sent-1',"UPDATE mail_message_labels SET message_kind='draft' WHERE message_id='sent-1'"],
    [label,'draft-1',"DELETE FROM mail_message_labels"],
    [label,'email:incoming-1',"UPDATE mail_labels SET name='Renamed'"],
    [label,'email:incoming-1',"UPDATE email_messages SET mail_domain_id='other'"],
    [starred,'email:incoming-1',"UPDATE email_messages SET \"to\"='Ada@example.test'"],
    [archive,'email:incoming-1',"UPDATE email_messages SET recipient_status='unregistered'"],
    [starred,'email:incoming-1',"UPDATE workspace_email_states SET quarantined_at='now'"],
    [label,'email:incoming-1',"UPDATE email_messages SET owner_user_id='other'"],
    [archive,'inbox-z',"UPDATE workspace_messages SET recipient_address_id=NULL"],
    [archive,'sent-1',"UPDATE workspace_messages SET sender_address_id=NULL"],
    [archive,'inbox-z',"UPDATE mail_addresses SET receive_enabled=0"],
    [starred,'draft-1',"UPDATE mail_addresses SET send_enabled=0"],
    [label,'sent-1',"UPDATE mail_domains SET enabled=0"],
    [starred,'sent-1',"UPDATE mail_addresses SET owner_user_id='other'"],
    [starred,'sent-1',"UPDATE workspace_messages SET body='changed'"],
    [starred,'draft-1',"UPDATE workspace_drafts SET attachment_revision=1"],
    [label,'draft-1',"UPDATE workspace_drafts SET deleted_at='now'; UPDATE workspace_drafts SET deleted_at=NULL"],
    [label,'draft-1',"UPDATE workspace_drafts SET body_object_id='absent'"]
  ])('checks current %s membership of %s after %s', async (q,id,change) => {
    const { database, hit, detail } = setup();
    const item = await hit(q,id);
    database.exec(change);
    await expect(detail(q,item)).rejects.toMatchObject({ status: 409 });
  });

  test('rechecks inline selection and current authentication context together before disclosure', async () => {
    const { database, db, hit, detail } = setup();
    const item = await hit(starred,'sent-1');
    let reads = 0;
    db.beforePrepare = sql => {
      if (sql.includes('WITH actor AS') && ++reads === 2) database.exec("UPDATE workspace_sessions SET principal_id='changed'");
    };
    await expect(detail(starred,item)).rejects.toMatchObject({ status: 409 });
    expect(reads).toBe(2);
  });

  test('bounds headers, inline text and canonical objects without issuing oversized reads', async () => {
    const { env, database, hit, detail, page } = setup();
    database.query("UPDATE workspace_messages SET subject=? WHERE id='sent-1'").run('a'.repeat(4097));
    expect((await page(label)).messages.some(row => row.id === 'sent-1')).toBeFalse();
    database.query("UPDATE workspace_drafts SET body=?").run('a'.repeat(1024 * 1024 + 1));
    await expect(detail(label,await hit(label,'draft-1'))).rejects.toMatchObject({ code: 'BODY_INCOMPLETE' });
    const object = (await prepareBodyObject('draft','draft-1','body','',{ force: true }))!;
    database.query(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,
      text_bytes,html_bytes,created_at,updated_at) VALUES (?,'user-1','draft','draft-1',?,2097153,?,4,0,'then','then')`)
      .run(object.id,object.key,object.sha256);
    database.query('UPDATE workspace_drafts SET body_object_id=?').run(object.id);
    let reads = 0;
    env.BUCKET = { get: async () => { reads++; return null; } } as unknown as R2Bucket;
    await expect(detail(label,await hit(label,'draft-1'))).rejects.toMatchObject({ code: 'BODY_INCOMPLETE' });
    database.exec("UPDATE mail_body_objects SET r2_key='wrong',size_bytes=4");
    await expect(detail(label,await hit(label,'draft-1'))).rejects.toMatchObject({ status: 409 });
    expect(reads).toBe(0);
  });

  test('never certifies a migrated snippet as an inline body after managed address backfill', async () => {
    const { database, hit, detail } = setup();
    const first = await hit(label,'email:incoming-1');
    database.exec("UPDATE email_messages SET idempotency_key=NULL");
    await expect(detail(label,first)).rejects.toMatchObject({ status: 409 });
    database.exec('UPDATE email_messages SET text_body=snippet');
    await expect(detail(label,await hit(label,'email:incoming-1'))).rejects.toMatchObject({ code: 'BODY_INCOMPLETE' });
  });

  test('distinguishes empty text, HTML-only and projection boundaries without falling back to Web', async () => {
    const { database, hit, detail } = setup();
    database.exec("UPDATE email_messages SET text_body=''");
    expect((await detail(label,await hit(label,'email:incoming-1'))).bodyState).toBe('empty');
    database.exec("UPDATE email_messages SET html_body='<p>private</p>'");
    await expect(detail(label,await hit(label,'email:incoming-1'))).rejects.toMatchObject({ code: 'BODY_INCOMPLETE' });
    database.query("UPDATE email_messages SET text_body=?").run('a'.repeat(128 * 1024 - 3));
    await expect(detail(label,await hit(label,'email:incoming-1'))).rejects.toMatchObject({ code: 'BODY_INCOMPLETE' });
    database.exec('UPDATE workspace_schema_metadata SET schema_version=45');
    await expect(hit(label,'sent-1')).rejects.toMatchObject({ status: 503 });
  });

  test.each(["UPDATE workspace_owner SET user_id='other'", "UPDATE workspace_sessions SET revoked_at='now'",
    "DELETE FROM mail_message_labels", "UPDATE workspace_messages SET deleted_at='now'",
    "UPDATE mail_addresses SET lifecycle_status='disabled'", "UPDATE mail_body_objects SET state='delete_pending'",
    "UPDATE workspace_messages SET body_object_id=NULL", "UPDATE mail_body_objects SET owner_user_id='other'",
    "UPDATE mail_body_objects SET entity_type='draft'", "UPDATE mail_body_objects SET sha256='changed'"])(
    'rechecks after canonical R2 read racing %s', async change => {
      const { database, env, hit, detail } = setup();
      const object = (await prepareBodyObject('workspace_message','sent-1','canonical','<p>private</p>',{ force: true }))!;
      database.query(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,
        text_bytes,html_bytes,created_at,updated_at) VALUES (?,'user-1','workspace_message','sent-1',?,?,?,?,?,'then','then')`)
        .run(object.id,object.key,object.sizeBytes,object.sha256,object.textBytes,object.htmlBytes);
      database.query("UPDATE workspace_messages SET body_object_id=? WHERE id='sent-1'").run(object.id);
      const item = await hit(label,'sent-1');
      let mode = 'ok';
      env.BUCKET = { get: async () => ({ size: object.sizeBytes, arrayBuffer: async () => {
        if (mode === 'race') database.exec(change);
        return mode === 'bad' ? new ArrayBuffer(object.sizeBytes) : object.bytes.buffer;
      } }) } as unknown as R2Bucket;
      expect((await detail(label,item)).body).toBe('canonical');
      mode = 'bad';
      await expect(detail(label,item)).rejects.toMatchObject({ status: 409 });
      mode = 'race';
      await expect(detail(label,item)).rejects.toMatchObject({ status: 409 });
    });
});

describe('typed organization v1', () => {
  const actor = { id: 'session-1', userId: 'user-1', tokenHash: 'synthetic-hash' };
  const ownerUserId = actor.userId;
  const bytes = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
  const op = (offset = 0) => (Math.floor(Date.now()/1000)+offset)+'.'+crypto.randomUUID();
  const target = (entityKind: string, id: string, folder: string) =>
    ({ entityKind, id, folder, addressId: 'addr', domainId: 'zone' });
  const message = target('message','inbox-z','inbox');
  const inbound = target('inbound','email:incoming-1','inbox');
  const draft = target('draft','draft-1','drafts');
  const sent = target('message','sent-1','sent');

  function setup() {
    const { env: { DB }, database } = fixture();
    database.exec(`INSERT INTO workspace_schema_metadata VALUES('flaremail',47,'now');
      INSERT INTO workspace_users(id,name,role) VALUES('user-1','Ada','owner'),('other','Other','owner');
      INSERT INTO workspace_owner VALUES(1,'user-1');
      INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES('zone','user-1','example.test','zone','worker');
      INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,receive_enabled,send_enabled,routing_state)
        VALUES('addr','user-1','zone','ada@example.test','ada','Ada',1,1,'active');
      INSERT INTO mail_labels VALUES('work','user-1','项目','项目','then','then'),
        ('other','user-1','Other','other','then','then'),('private','other','Other','other','then','then');
      UPDATE workspace_messages SET recipient_address_id='addr',direction='inbound' WHERE folder='inbox';
      UPDATE workspace_messages SET sender_address_id='addr' WHERE folder='sent';
      UPDATE email_messages SET mail_address_id='addr',mail_domain_id='zone',recipient_status='managed';
      UPDATE workspace_drafts SET sender_address_id='addr',from_email='ada@example.test',bcc_json='[private-bcc]'`);
    const preview = (targets?: typeof draft[]) => previewOrganization(DB,actor,targets ? bytes({ ownerUserId,targets }) : undefined);
    const command = async (action: string, targets?: typeof draft[], name: string|null=null) => {
      const result = await preview(targets);
      const label = action.endsWith('Label') ? result.labels.find(l => l.id === 'work') : null;
      return { ownerUserId, action, operationId: op(), labelId: label?.id ?? null, labelRevision: label?.revision ?? null,
        name, targets: result.items.map(({ entityKind,id,folder,addressId,domainId,revision }) =>
          ({ entityKind,id,folder,addressId,domainId,revision })) };
    };
    const count = (table: string) => database.query('SELECT count(*) AS n FROM '+table).get();
    const post = (input: unknown) => organize(DB,actor,bytes(input));
    return { DB,database,preview,command,post,count,db: DB as unknown as TestD1 };
  }

  test('applies exact typed links to three colliding raw IDs, then deletes only the specified label', async () => {
    const { database,preview,command,post,count } = setup();
    database.exec(`INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_email,subject)
      VALUES('inbox-z','user-1','addr','ada@example.test','Same ID');
      INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",subject,raw_key,mail_address_id,mail_domain_id,recipient_status)
      VALUES('inbox-z','user-1','x@example.test','ada@example.test','2026-08-13T13:00:00Z','Same','unused','addr','zone','managed');
      INSERT INTO mail_message_labels VALUES('user-1','other','workspace','inbox-z','then')`);
    const group = [message,{ ...draft,id: 'inbox-z' },{ ...inbound,id: 'email:inbox-z' }];
    const before = await preview(group);
    expect(before.labels.map(l => l.id)).toEqual(['other','work']);
    expect(JSON.stringify(before)).not.toMatch(/private|synthetic-hash|raw_key|snapshot|bodyId|token/iu);
    expect((await post(await command('addLabel',group))).affected).toBe(3);
    expect(count('mail_message_labels')).toEqual({ n: 4 });
    await post(await command('removeLabel',[group[1]]));
    expect((await preview(group)).items.map(t => t.labelIds)).toEqual([['other','work'],[],['work']]);
    await post(await command('deleteLabel'));
    expect(count('mail_message_labels')).toEqual({ n: 1 });
    expect(count('mail_labels')).toEqual({ n: 2 });
    expect((await preview(group)).items.map(t => t.labelIds)).toEqual([['other'],[],[]]);
  });

  test('normalizes only canonical names, rejects duplicate keys, bad sizes, selectors and unknown fields', async () => {
    const { preview,command,post } = setup();
    const save = await command('renameLabel',undefined,'É😀');
    for (const name of ['', ' ', 'a  b', 'x\u200b', 'e\u0301', '\ud800','a'.repeat(49),'😀'.repeat(25)]) {
      await expect(post({ ...save,name })).rejects.toMatchObject({ status: 400 });
    }
    await expect(post({ ...save,name: 'OTHER' })).rejects.toMatchObject({ status: 409 });
    await expect(post({ ...save,labelId: 'private' })).rejects.toMatchObject({ status: 409 });
    await expect(post(JSON.stringify(save).replace('{','{"na\\u006de":"a",'))).rejects.toMatchObject({ status: 400 });
    for (const input of [{ action: 'trash' },{ ownerUserId: 'other' },{ thread: 'all' },{ operationId: op(120) }]) {
      await expect(post({ ...save,...input })).rejects.toMatchObject({ status: 400 });
    }
    for (const targets of [[],[draft,draft],Array.from({ length: 9 },(_,i) => ({ ...draft,id: 'd'+i })),
      [{ ...inbound,id: 'incoming-1' }],[{ ...inbound,id: 'email:email:x' }],[{ ...message,id: 'email:incoming-1' }]]) {
      await expect(preview(targets)).rejects.toMatchObject({ status: 400 });
    }
    await post(save);
    expect((await preview()).labels.find(l => l.id === 'work')).toMatchObject({ name: 'É😀',nameKey: 'é😀' });
    await post(await command('renameLabel',undefined,'😀'.repeat(24)));
    await post(await command('renameLabel',undefined,'x'.repeat(48)));
  });

  test('uses exact transitions and leaves unrelated state, body and recipient data intact', async () => {
    const { database,preview,command,post } = setup();
    await post(await command('read',[inbound,message]));
    await post(await command('archive',[inbound,message]));
    expect((await preview([inbound,message])).items.every(t => t.read && t.archivedAt)).toBe(true);
    await post(await command('unarchive',[inbound,message]));
    await post(await command('unread',[message,inbound,sent]));
    await post(await command('star',[inbound,sent]));
    await post(await command('unstar',[inbound,message,draft,sent]));
    expect((await preview([inbound,message,sent])).items.every(t => !t.starred && !t.read && !t.archivedAt)).toBe(true);
    expect(database.query('SELECT body,bcc_json,is_starred FROM workspace_drafts').get()).toEqual({
      body: 'draft body', bcc_json: '[private-bcc]',is_starred: 0 });
    await expect(post(await command('archive',[message,sent]))).rejects.toMatchObject({ status: 409 });
    await expect(post(await command('read',[draft]))).rejects.toMatchObject({ status: 409 });
    await expect(post(await command('unstar',[inbound]))).rejects.toMatchObject({ status: 409 });
  });

  test('compares current session, exact Owner, membership, managed identity, and document inside the batch', async () => {
    for (const sql of [
      "UPDATE workspace_sessions SET revoked_at='now'", "UPDATE workspace_sessions SET token_hash='replacement'",
      "UPDATE workspace_owner SET user_id='other'", "UPDATE mail_domains SET enabled=0",
      "UPDATE mail_addresses SET receive_enabled=0", "UPDATE mail_addresses SET send_enabled=0",
      "UPDATE mail_addresses SET owner_user_id='other'", "UPDATE email_messages SET recipient_status='unregistered'",
      "UPDATE workspace_drafts SET deleted_at='now'", "UPDATE workspace_messages SET archived_at='now'",
      "UPDATE workspace_messages SET subject='replaced' WHERE id='inbox-z'",
      "INSERT INTO workspace_email_states(user_id,email_message_id,quarantined_at) VALUES('user-1','incoming-1','now')",
      "INSERT INTO mail_message_labels VALUES('user-1','work','draft','draft-1','then'); DELETE FROM mail_message_labels",
      "UPDATE mail_labels SET name='X' WHERE id='work'; UPDATE mail_labels SET name='项目' WHERE id='work'"
    ]) {
      const { db,database,command,post,count } = setup();
      const batch = await command('addLabel',[inbound,message,draft]);
      db.beforeBatch = () => database.exec(sql);
      await expect(post(batch)).rejects.toMatchObject({ status: 409 });
      expect(count('workspace_organization_operations')).toEqual({ n: 0 });
      expect(count('mail_message_labels')).toEqual({ n: 0 });
    }
  });

  test('rejects swapped types, revisions, foreign sessions and wrong underlying identities', async () => {
    const { DB,post,preview,command } = setup();
    for (const target of [{ ...draft,addressId: 'bad' },{ ...inbound,domainId: 'other' },
      { ...message,folder: 'sent' },{ ...draft,id: message.id }]) await expect(preview([target])).rejects.toMatchObject({ status: 409 });
    await expect(previewOrganization(DB,{ ...actor,userId: 'other' })).rejects.toMatchObject({ status: 409 });
    const input = await command('addLabel',[message,draft]);
    input.targets[1].revision = input.targets[0].revision;
    await expect(post(input)).rejects.toMatchObject({ status: 409 });
  });

  test('racing rename and delete have one winner and invalidate the old membership selection', async () => {
    const { command,post,count } = setup();
    const link = await command('addLabel',[inbound]);
    const rename = await command('renameLabel',undefined,'Changed');
    const results = await Promise.allSettled([post(rename),post(await command('deleteLabel'))]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    await expect(post(link)).rejects.toMatchObject({ status: 409 });
    expect(count('workspace_organization_operations')).toEqual({ n: 1 });
  });

  test('legacy rename, delete and bulk prechecks cannot overwrite intervening label changes', async () => {
    for (const change of [
      (db: D1Database) => renameMailLabel(db,ownerUserId,'work','Later'),
      (db: D1Database) => deleteMailLabel(db,ownerUserId,'work'),
      (db: D1Database) => setManyMailMessageLabels(db,ownerUserId,'work',[{ kind: 'draft',id: draft.id }],true)
    ]) {
      const { DB,db,database,count } = setup();
      db.beforeBatch = () => database.exec("UPDATE mail_labels SET name='First',name_key='first' WHERE id='work'");
      await expect(change(DB)).rejects.toMatchObject({ status: 409 });
      expect(database.query("SELECT name FROM mail_labels WHERE id='work'").get()).toEqual({ name: 'First' });
      expect(count('mail_message_labels')).toEqual({ n: 0 });
    }
    const { DB,database } = setup();
    database.exec('DROP TABLE workspace_organization_clock');
    for (const op of ['insert','update','delete']) {
      for (const tbl of ['label','link']) database.exec('DROP TRIGGER organization_'+tbl+'_'+op);
    }
    await renameMailLabel(DB,ownerUserId,'work','Legacy');
    await setManyMailMessageLabels(DB,ownerUserId,'work',[{ kind: 'draft',id: draft.id }],true);
    await deleteMailLabel(DB,ownerUserId,'work');
    expect(await listMailLabels(DB,ownerUserId)).toEqual([{ id: 'other',name: 'Other' }]);
  });

  test('caps live receipts atomically and refuses an unknown outcome without replay', async () => {
    const { db,database,command,post,count } = setup();
    const cmd = await command('addLabel',[message]);
    database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024)
      INSERT INTO workspace_organization_operations SELECT printf('%047d',i),'user-1',printf('%064d',i),
        'addLabel',1,'now',4102444800 FROM n`);
    await expect(post(cmd)).rejects.toMatchObject({ status: 409 });
    expect(count('mail_message_labels')).toEqual({ n: 0 });
    database.exec('UPDATE workspace_organization_operations SET expires_at=0');
    const batch = db.batch.bind(db);
    let calls = 0;
    db.batch = async statements => {
      calls++;
      await batch(statements);
      db.beforePrepare = () => { throw new Error('read unavailable'); };
      throw new Error('lost acknowledgment');
    };
    await expect(post(cmd)).rejects.toMatchObject({ status: 503 });
    expect(calls).toBe(1);
    expect(count('mail_message_labels')).toEqual({ n: 1 });
    expect(count('workspace_organization_operations')).toEqual({ n: 1009 });
  });

  test('rolls back a partially applied batch, including clock and receipt, on zero row and late failure', async () => {
    for (const sql of ["SELECT RAISE(IGNORE)", "SELECT RAISE(ABORT,'fixture')"]) {
      const { database,command,post,count } = setup();
      const cmd = await command('addLabel',[message,inbound,draft]);
      const clock = () => database.query('SELECT * FROM workspace_organization_clock').get();
      const before = clock();
      database.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON mail_message_labels
        WHEN NEW.message_kind='draft' BEGIN ${sql}; END`);
      await expect(post(cmd)).rejects.toMatchObject({ status: sql.includes('IGNORE') ? 409 : 503 });
      expect(count('mail_message_labels')).toEqual({ n: 0 });
      expect(count('workspace_organization_operations')).toEqual({ n: 0 });
      expect(clock()).toEqual(before);
    }
  });

  test('one effect, exact read-only recovery after lost acknowledgement, payload conflicts and expired IDs', async () => {
    const { DB,db,command,post,count } = setup();
    const cmd = await command('addLabel',[draft,message]);
    const batch = db.batch.bind(db);
    db.batch = async statements => { await batch(statements); throw new Error('lost reply'); };
    const [first,second] = await Promise.all([post(cmd),post(cmd)]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ outcome: 'committed',affected: 2 });
    expect(count('workspace_organization_operations')).toEqual({ n: 1 });
    expect(count('mail_message_labels')).toEqual({ n: 2 });
    const lookup = (id: string, digest = first.requestSha256) => lookupOrganization(DB,actor,id,digest);
    expect(await lookup(cmd.operationId)).toEqual(first);
    await expect(lookup(op())).rejects.toMatchObject({ status: 404 });
    await expect(lookup(cmd.operationId,'0'.repeat(64))).rejects.toMatchObject({ status: 409 });
    await expect(post({ ...cmd,targets: cmd.targets.reverse() })).rejects.toMatchObject({ status: 409 });
    await expect(post({ ...cmd,operationId: op(-86401) })).rejects.toMatchObject({ status: 410 });
    await expect(lookupOrganization(DB,{ ...actor,userId: 'other' },cmd.operationId,first.requestSha256)).rejects.toMatchObject({ status: 404 });
  });

  function filing() {
    const state = setup();
    const { database,DB } = state;
    database.exec('UPDATE workspace_schema_metadata SET schema_version=52');
    const read = (section: string,targets: typeof message[],category: string|null=null,action='trash',filter='all',labelId: string|null=null) => ({
      ownerUserId,action,category,scope: { section,category: filter,labelId },
      targets: targets.map(t => ({ ...t,addressEmail: 'ada@example.test' }))
    });
    const preview = (input: unknown) => previewOrganization(DB,actor,bytes(input));
    const confirm = async (input: ReturnType<typeof read>) => {
      const { items } = await preview(input);
      return { ...input,operationId: op(),targets: input.targets.map((t,i) => ({ ...t,revision: items[i].revision })) };
    };
    const list = async () => (await restoreList(DB,actor,new URLSearchParams('limit=40'))).items;
    const undo = async (id: string) => {
      const t = (await list()).find(v => v.id===id)!;
      expect(await restoreDetail(DB,actor,t,t.revision)).toMatchObject({ item: t });
      return restore(DB,actor,t,bytes({ ownerUserId,revision: t.revision,operationId: op() }));
    };
    return { ...state,read,preview,confirm,list,undo };
  }

  test('filing moves typed Inbox, Archive, Sent and drafts through the actual restore reader', async () => {
    const { database,read,preview,confirm,post,list,undo } = filing();
    database.exec(`INSERT INTO workspace_email_states(id,user_id,email_message_id,is_read,is_starred,archived_at)
      VALUES('state','user-1','incoming-1',1,1,'2026-08-13T10:00:00Z');
      INSERT INTO mail_message_labels VALUES('user-1','work','inbound','incoming-1','then');
      INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key,relation_type)
        VALUES('f','user-1','draft-1','a.txt','unused','draft')`);
    for (const [section,t] of [['inbox',message],['archive',inbound],['sent',sent],['drafts',draft]] as const) {
      const input = read(section,[t]);
      const before = await preview(input);
      expect(JSON.stringify(before)).not.toMatch(/private|synthetic|body|raw_key|categorySender|snapshot|subject_json|r2_key/iu);
      const command = await confirm(input);
      expect(await post(command)).toMatchObject({ action: 'trash',affected: 1,outcome: 'committed' });
      expect(await list()).toMatchObject([{ id: t.id,entityKind: t.entityKind,originalFolder: section }]);
      await expect(preview(input)).rejects.toMatchObject({ status: 409 });
      await undo(t.id);
      expect(await list()).toHaveLength(0);
      expect((await preview(input)).items[0].revision).not.toBe(before.items[0].revision);
      await expect(post({ ...command,operationId: op() })).rejects.toMatchObject({ status: 409 });
      expect((await post(command)).outcome).toBe('committed');
      expect(await list()).toHaveLength(0);
    }
    expect(database.query('SELECT body,bcc_json,attachment_revision FROM workspace_drafts').get())
      .toEqual({ body: 'draft body',bcc_json: '[private-bcc]',attachment_revision: 2 });
    expect(database.query('SELECT is_read,is_starred,archived_at FROM workspace_email_states').get())
      .toEqual({ is_read: 1,is_starred: 1,archived_at: '2026-08-13T10:00:00Z' });
    expect(database.query('SELECT message_kind FROM mail_message_labels').get()).toEqual({ message_kind: 'inbound' });
    expect(database.query('SELECT r2_key,state FROM workspace_attachments').get()).toEqual({ r2_key: 'unused',state: 'ready' });
    expect(database.query('SELECT status FROM workspace_delivery_statuses').get()).toEqual({ status: 'delivered' });
  });

  test('filing sets all six overrides and resets to retained automatic metadata for both Inbox sources', async () => {
    const { database,read,confirm,preview,post } = filing();
    database.exec("UPDATE email_messages SET ai_inbox_category='promotions';UPDATE workspace_messages SET subject='Security alert'");
    for (const category of ['primary','transactions','security','updates','subscriptions','promotions',null]) {
      const request = read('inbox',[message,inbound],category,'setCategory');
      const cmd = await confirm(request);
      expect(await post(cmd)).toMatchObject({ action: 'setCategory',affected: 2 });
      await expect(preview(request)).rejects.toMatchObject({ status: 409 });
      expect((await preview(read('inbox',[message,inbound]))).items).toMatchObject([
        { inboxCategory: category??'security',inboxCategoryOverride: category },
        { inboxCategory: category??'promotions',inboxCategoryOverride: category }
      ]);
    }
    expect(database.query('SELECT ai_inbox_category,text_body FROM email_messages').get())
      .toEqual({ ai_inbox_category: 'promotions',text_body: 'incoming body' });
  });

  test('filing rejects mixed APIs, obsolete aliases, invalid scopes, stale claims and changed request bytes', async () => {
    const { DB,post,count,preview,read,confirm } = filing();
    const q = read('inbox',[message]);
    const t = q.targets[0];
    for (const request of [{ ...q,ownerUserId: 'other' },{ ...q,action: 'empty' },{ ...q,threadScope: 'owner' },
      { ...q,targets: [] },{ ...q,targets: [t,t] },{ ...q,targets: Array(9).fill(t) },
      { ...q,targets: [{ ...t,id: 'bad.id' }] },{ ...q,targets: [{ ...t,domainId: 'other' }] },
      { ...q,targets: [{ ...t,addressEmail: 'Other@example.test' }] },{ ...q,targets: [{ ...t,entityKind: 'inbound' }] },
      read('archive',[message]),read('inbox',[sent]),read('inbox',[inbound],'social','setCategory'),
      read('inbox',[message],'forums','setCategory'),read('inbox',[draft],'primary','setCategory'),
      read('inbox',[message],null,'trash','updates'),read('sent',[sent],'security','setCategory'),
      read('starred',[sent]),read('label',[message],null,'trash','all','private')]) {
      await expect(preview(request)).rejects.toThrow();
    }
    expect(count('workspace_organization_operations')).toEqual({ n: 0 });
    const cmd = await confirm(q);
    const raw = JSON.stringify(cmd);
    const digest = createHash('sha256').update(raw).digest('hex');
    await expect(post(raw.replace('"action"', '"action":"trash","action"'))).rejects.toMatchObject({ status: 400 });
    await expect(post({ ...cmd,action: 'setCategory',category: 'transactions' })).rejects.toMatchObject({ status: 409 });
    await expect(post({ ...cmd,scope: { ...cmd.scope,section: 'starred' } })).rejects.toMatchObject({ status: 409 });
    const lookup = (opId: string) => lookupOrganization(DB,actor,opId,digest);
    await expect(lookup(cmd.operationId)).rejects.toMatchObject({ status: 404 });
    const first = await post(raw);
    expect(first.requestSha256).toBe(digest);
    expect(JSON.stringify(first)).not.toMatch(/@|subject|private|body|label|email:/i);
    await expect(post(raw+' ')).rejects.toMatchObject({ status: 409 });
    expect(await lookup(cmd.operationId)).toEqual(first);
    await expect(lookup(op(-86401))).rejects.toMatchObject({ status: 410 });
    await expect(post({ ...cmd,operationId: op(-86401) })).rejects.toMatchObject({ status: 410 });
    await expect(lookupOrganization(DB,{ ...actor,tokenHash: 'wrong' },cmd.operationId,digest)).rejects.toMatchObject({ status: 404 });
    expect(count('workspace_organization_operations')).toEqual({ n: 1 });
  });

  test.each([
    ['zone','alias@example.test'],['second','alias@second.test']
  ])('filing rejects same-Owner batches mixing managed addresses in %s', async (domainId,addressEmail) => {
    const { database,read,confirm,preview,post,count,command } = filing();
    database.exec(`INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name)
        VALUES('second','user-1','second.test','second','worker');
      UPDATE workspace_messages SET is_starred=1,ai_inbox_category='updates' WHERE id='inbox-z';
      INSERT INTO workspace_email_states(id,user_id,email_message_id,is_starred) VALUES('state','user-1','incoming-1',1);
      INSERT INTO mail_message_labels VALUES('user-1','work','workspace','inbox-z','then'),
        ('user-1','work','inbound','incoming-1','then')`);
    database.query(`INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,receive_enabled,send_enabled,routing_state)
      VALUES('alias','user-1',?,?,'alias',1,1,'active')`).run(domainId,addressEmail);
    database.query(`UPDATE email_messages SET "to"=?,mail_address_id='alias',mail_domain_id=?,ai_inbox_category='updates'
      WHERE id='incoming-1'`).run(addressEmail,domainId);
    const alias = { ...inbound,addressId: 'alias',domainId };
    const changes = () => database.query('SELECT total_changes() AS n').get();
    const before = changes();
    for (const q of [read('inbox',[message]), read('inbox',[message],'security','setCategory','updates'),
      read('starred',[message]),read('label',[message],null,'trash','all','work')]) {
      // Each selection has a genuine current revision. Combining them must still fail.
      const other = { ...q,targets: [{ ...alias,addressEmail }] };
      const first = await confirm(q), second = await confirm(other);
      await expect(post({ ...first,targets: [...first.targets,...second.targets] })).rejects.toMatchObject({ status: 400 });
      await expect(preview({ ...q,targets: [...q.targets,...other.targets] })).rejects.toMatchObject({ status: 400 });
      expect(changes()).toEqual(before);
      expect(count('workspace_organization_operations')).toEqual({ n: 0 });
    }
    // Original actions still support multi-address selections and their canonical digest.
    const legacy = await command('unstar',[message,alias]);
    const digest = createHash('sha256').update(JSON.stringify(['organization-v1',legacy.operationId,ownerUserId,
      'unstar',null,null,null,legacy.targets.map(t => [t.entityKind,t.id,t.folder,t.addressId,t.domainId,t.revision])])).digest('hex');
    expect(await post(legacy)).toMatchObject({ affected: 2,requestSha256: digest });
  });

  test('filing guards the current caller, view, actor, exact membership, source and same-millisecond ABA in SQL', async () => {
    for (const sql of [
      "UPDATE workspace_sessions SET revoked_at='now'", "UPDATE workspace_sessions SET token_hash='changed'",
      "UPDATE workspace_owner SET user_id='other'", "UPDATE mail_addresses SET receive_enabled=0",
      'UPDATE mail_domains SET enabled=0;UPDATE mail_domains SET enabled=1',
      "UPDATE email_messages SET owner_user_id='other'", "UPDATE email_messages SET mail_address_id=NULL",
      "UPDATE email_messages SET mail_domain_id='other'", "UPDATE email_messages SET \"to\"='else@example.test'",
      "UPDATE email_messages SET inbox_category_v2='security';UPDATE email_messages SET inbox_category_v2=NULL",
      "UPDATE email_messages SET ai_inbox_category='transactions';UPDATE email_messages SET ai_inbox_category=NULL",
      "UPDATE email_messages SET \"from\"='override@example.test'", "UPDATE email_messages SET subject='Invoice'",
      "UPDATE workspace_messages SET inbox_category_v2='primary';UPDATE workspace_messages SET inbox_category_v2=NULL",
      "UPDATE workspace_messages SET archived_at='now'","UPDATE workspace_messages SET deleted_at='now'",
      "UPDATE workspace_email_states SET quarantined_at='now'",
      "DELETE FROM mail_message_labels WHERE message_kind='workspace'",
      "CREATE TEMP TABLE prior AS SELECT * FROM email_messages;DELETE FROM email_messages;INSERT INTO email_messages SELECT * FROM prior"
    ]) {
      const { database,db,post,read,confirm,count } = filing();
      database.exec(`INSERT INTO workspace_email_states(id,user_id,email_message_id) VALUES('state','user-1','incoming-1');
        INSERT INTO mail_message_labels VALUES('user-1','work','workspace','inbox-z','then')`);
      const cmd = await confirm(read('inbox',[message,inbound],'subscriptions','setCategory'));
      db.beforeBatch = () => database.exec(sql);
      await expect(post(cmd)).rejects.toMatchObject({ status: 409 });
      expect(count('workspace_organization_operations')).toEqual({ n: 0 });
      expect(database.query("SELECT inbox_category_v2 FROM workspace_messages WHERE id='inbox-z'").get())
        .toEqual({ inbox_category_v2: null });
    }
  });

  test('filing fences draft composition, staged uploads, active or ambiguous send, state and legacy collisions', async () => {
    for (const sql of [
      "UPDATE workspace_drafts SET body='y';UPDATE workspace_drafts SET body='draft body'",
      "UPDATE workspace_drafts SET attachment_revision=9007199254740990",
      `INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key,relation_type,state)
        VALUES('file','user-1','draft-1','a','not-real','draft','uploading')`,
      `INSERT INTO workspace_draft_file_operations VALUES(printf('%047d',1),'user-1','draft-1',printf('%064d',1),
        'add','upload',NULL,NULL,NULL,4000000000)`,
      `INSERT INTO mail_body_objects VALUES('b','user-1','draft','draft-1','key',2,'hash',1,0,'delete_pending','now','now','2099-01-01')`,
      "UPDATE workspace_delivery_statuses SET status='submitting'",
      `INSERT INTO workspace_confirmed_sends VALUES('op','sent-1','user-1',printf('%064d',1),printf('%064d',1),'unknown','now',NULL)`
    ]) {
      const { database,db,confirm,post,read,count,list } = filing();
      database.exec("UPDATE workspace_messages SET is_starred=1 WHERE id='sent-1'");
      const cmd = await confirm(read('starred',[sent,draft]));
      db.beforeBatch = () => database.exec(sql);
      await expect(post(cmd)).rejects.toMatchObject({ status: 409 });
      expect(await list()).toHaveLength(0);
      expect(count('workspace_organization_operations')).toEqual({ n: 0 });
    }
  });

  test('filing rolls back all eight moves on a zero write, missing restore identity, wrong category or receipt failure', async () => {
    for (const step of ['zero','restore','category','receipt']) {
      const { database,db,read,post,confirm,count,list } = filing();
      const targets = Array.from({ length: 8 },(_,i) => ({ ...message,id: 'e4-'+i }));
      for (const t of targets) database.query(`INSERT INTO workspace_messages
        (id,user_id,folder,direction,recipient_address_id,from_name,from_email,to_name,to_email,subject,body,sent_at)
        VALUES(?,'user-1','inbox','inbound','addr','A','a@example.test','Ada','ada@example.test','sub','body','2026-01-01')`).run(t.id);
      const cmd = await confirm(step==='category' ? read('inbox',targets,'security','setCategory') : read('inbox',targets));
      const before = database.query('SELECT * FROM workspace_filing_clock').get();
      database.exec(step==='receipt' ? `CREATE TRIGGER stop BEFORE INSERT ON workspace_organization_operations BEGIN SELECT RAISE(IGNORE); END`
        : step==='zero' ? `CREATE TRIGGER stop BEFORE UPDATE OF deleted_at ON workspace_messages WHEN NEW.id='e4-7' BEGIN SELECT RAISE(IGNORE); END`
        : step==='restore' ? `CREATE TRIGGER stop AFTER UPDATE OF deleted_at ON workspace_messages WHEN NEW.id='e4-7'
          BEGIN UPDATE mail_addresses SET receive_enabled=0; END`
        : `CREATE TRIGGER stop AFTER UPDATE OF inbox_category_v2 ON workspace_messages WHEN NEW.id='e4-7' AND NEW.inbox_category_v2='security'
          BEGIN UPDATE workspace_messages SET inbox_category_v2=NULL WHERE id=NEW.id; END`);
      await expect(post(cmd)).rejects.toMatchObject({ status: 409 });
      expect(database.query('SELECT * FROM workspace_filing_clock').get()).toEqual(before);
      expect(database.query('SELECT count(*) n FROM workspace_messages WHERE deleted_at IS NOT NULL OR inbox_category_v2 IS NOT NULL').get()).toEqual({ n: 0 });
      expect(count('workspace_organization_operations')).toEqual({ n: 0 });
      expect(await list()).toHaveLength(0);
      expect(Math.max(...db.queries.map(q => bytes(q).length))).toBeLessThan(100000);
    }
  });

  test('filing binds typed label membership across colliding IDs and resolves a concurrent lost acknowledgement', async () => {
    const { database,db,DB,read,post,confirm,count,list } = filing();
    database.exec(`INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_email,subject)
      VALUES('inbox-z','user-1','addr','ada@example.test','Same ID');
      INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",subject,raw_key,mail_address_id,mail_domain_id,recipient_status)
      VALUES('inbox-z','user-1','x@example.test','ada@example.test','2026-08-13T13:00:00Z','Same','unused','addr','zone','managed');
      INSERT INTO mail_message_labels VALUES('user-1','work','workspace','inbox-z','then'),
        ('user-1','work','inbound','inbox-z','then'),('user-1','work','draft','inbox-z','then')`);
    const cmd = await confirm(read('label',[message,{ ...inbound,id: 'email:inbox-z' },{ ...draft,id: 'inbox-z' }],null,'trash','all','work'));
    const batch = db.batch.bind(db);
    db.batch = async statements => { await batch(statements); throw Error('lost ack'); };
    const [first,second] = await Promise.all([post(cmd),post(cmd)]);
    expect(first).toEqual(second);
    expect(first.affected).toBe(3);
    expect(await lookupOrganization(DB,actor,first.operationId,first.requestSha256)).toEqual(first);
    expect((await list()).map(t => t.entityKind).sort()).toEqual(['draft','inbound','message']);
    expect(count('mail_message_labels')).toEqual({ n: 3 });
    expect(count('workspace_organization_operations')).toEqual({ n: 1 });
  });
});
