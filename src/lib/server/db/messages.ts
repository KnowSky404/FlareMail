import type { SqlWritePredicate } from './write-predicate';
import { inboxCategorySql } from './inbox-categories';
import type { DeliveryStatus, InboxCategoryFilter, MailboxFilter, MailboxIdentityFilter, MailboxMutationAction, MailboxMutationSection, MailSearchQuery } from '$lib/domain/mail';
import { fromInboundMessageId, getMailThreadGroups, isInboundMessageId, parseAddressJson, parseAddressList } from '$lib/domain/mail';
import { buildFtsSearchPlan, buildLabelSearchPredicate } from '$lib/server/search/fts';
import { hasReliableThreadContext, mappedThreadKey, parseAddress, type WorkspaceCapabilities, type WorkspaceInboundRow, type WorkspaceMessageRow } from '$lib/server/workspace/shared';
import { pendingDeliveryAttentionPredicate } from './delivery-attention';
import { workspaceSearchStatePredicates } from './mailbox';

export interface OwnedMailboxMutationRow {
  id: string;
  source: 'workspace' | 'inbound';
  folder: 'inbox' | 'sent';
  thread_key: string | null;
  thread_ambiguous?: boolean;
  thread_message: Parameters<typeof getMailThreadGroups>[0][number];
  is_read: number;
  is_starred: number;
  archived_at: string | null;
}

export interface MailboxMutationSqlScope {
  category?: InboxCategoryFilter;
  section: MailboxMutationSection;
  identityFilter: MailboxIdentityFilter | null;
  labelId?: string;
  filter?: MailboxFilter;
  deliveryStatuses?: readonly DeliveryStatus[] | null;
  search?: MailSearchQuery | null;
}

export function workspaceScopeSql(alias: string, scope: MailboxMutationSqlScope | null) {
  if (!scope) return { sql: '', bindings: [] as unknown[] };
  const mixed = scope.section === 'starred' || scope.section === 'label';
  let sectionSql = scope.section === 'sent'
    ? `${alias}.folder = 'sent'`
    : scope.section === 'archive'
      ? `${alias}.folder = 'inbox' AND ${alias}.archived_at IS NOT NULL`
      : scope.section === 'starred'
        ? `${alias}.is_starred = 1`
        : scope.section === 'label'
          ? `EXISTS (SELECT 1 FROM mail_message_labels AS mutation_label
              WHERE mutation_label.owner_user_id = ${alias}.user_id AND mutation_label.message_kind = 'workspace'
                AND mutation_label.message_id = ${alias}.id AND mutation_label.label_id = ?)`
          : `${alias}.folder = 'inbox' AND ${alias}.archived_at IS NULL`;
  const bindings: unknown[] = scope.section === 'label' ? [scope.labelId ?? ''] : [];
  if (scope.section === 'sent' && scope.filter === 'attention') {
    sectionSql += ` AND ${pendingDeliveryAttentionPredicate(alias)}`;
  }
  if (scope.section === 'sent' && scope.deliveryStatuses) {
    sectionSql += ` AND EXISTS (SELECT 1 FROM workspace_delivery_statuses AS delivery
      WHERE delivery.user_id = ${alias}.user_id AND delivery.message_id = ${alias}.id
      AND delivery.status IN (SELECT value FROM json_each(?)))`;
    bindings.push(JSON.stringify(scope.deliveryStatuses));
  }
  if (scope.search !== undefined) {
    for (const predicate of workspaceSearchStatePredicates(alias, scope.filter, scope.search)) sectionSql += ` AND ${predicate}`;
    if (scope.search?.filters.label.length) {
      const labels = buildLabelSearchPredicate(scope.search, buildFtsSearchPlan(scope.search).labelExpression, 'message', alias);
      if (labels) {
        sectionSql += ` AND EXISTS (SELECT 1 FROM workspace_search_documents AS search_document
          WHERE search_document.user_id = ${alias}.user_id AND search_document.entity_kind = 'message'
            AND search_document.entity_id = ${alias}.id AND ${labels.sql})`;
        bindings.push(...labels.bindings);
      }
    }
  }
  if (scope.category && scope.category !== 'all') {
    sectionSql += ` AND ${inboxCategorySql(`${alias}.from_email`, `${alias}.subject`, `${alias}.inbox_category_v2`, `${alias}.ai_inbox_category`)} = ?`;
    bindings.push(scope.category);
  }
  if (!scope.identityFilter) return { sql: ` AND ${sectionSql}`, bindings };
  const addressColumn = mixed
    ? `(CASE WHEN ${alias}.folder = 'sent' THEN ${alias}.sender_address_id ELSE ${alias}.recipient_address_id END)`
    : `${alias}.${scope.section === 'sent' ? 'sender_address_id' : 'recipient_address_id'}`;
  const identitySql = scope.identityFilter.kind === 'address'
    ? ` AND EXISTS (
        SELECT 1 FROM mail_addresses AS mutation_scope_address
        WHERE mutation_scope_address.id = ${addressColumn}
          AND mutation_scope_address.owner_user_id = ${alias}.user_id
          AND mutation_scope_address.id = ?
      )`
    : ` AND EXISTS (
        SELECT 1 FROM mail_addresses AS mutation_scope_address
        WHERE mutation_scope_address.id = ${addressColumn}
          AND mutation_scope_address.owner_user_id = ${alias}.user_id
          AND mutation_scope_address.domain_id = ?
      )`;
  return { sql: ` AND ${sectionSql}${identitySql}`, bindings: [...bindings, scope.identityFilter.id] };
}

export function inboundScopeSql(alias: string, stateAlias: string, scope: MailboxMutationSqlScope | null) {
  if (!scope) return { sql: '', bindings: [] as unknown[] };
  if (scope.section === 'sent') return { sql: ' AND 1 = 0', bindings: [] as unknown[] };
  let sectionSql = scope.section === 'archive'
    ? `${stateAlias}.archived_at IS NOT NULL`
    : scope.section === 'starred'
      ? `COALESCE(${stateAlias}.is_starred, 0) = 1`
      : scope.section === 'label'
        ? `EXISTS (SELECT 1 FROM mail_message_labels AS mutation_label
            WHERE mutation_label.owner_user_id = ${alias}.owner_user_id AND mutation_label.message_kind = 'inbound'
              AND mutation_label.message_id = ${alias}.id AND mutation_label.label_id = ?)`
        : `${stateAlias}.archived_at IS NULL`;
  const bindings: unknown[] = scope.section === 'label' ? [scope.labelId ?? ''] : [];
  if (scope.category && scope.category !== 'all') {
    sectionSql += ` AND ${inboxCategorySql(`${alias}."from"`, `${alias}.subject`, `${alias}.inbox_category_v2`, `${alias}.ai_inbox_category`)} = ?`;
    bindings.push(scope.category);
  }
  if (!scope.identityFilter) return { sql: ` AND ${sectionSql}`, bindings };
  const identitySql = scope.identityFilter.kind === 'address'
    ? ` AND ${alias}.mail_address_id = ?`
    : ` AND ${alias}.mail_domain_id = ?`;
  return { sql: ` AND ${sectionSql}${identitySql}`, bindings: [...bindings, scope.identityFilter.id] };
}

function splitMailboxIds(messageIds: string[]) {
  return {
    workspaceIds: messageIds.filter((id) => !isInboundMessageId(id)),
    inboundIds: messageIds.filter(isInboundMessageId).map(fromInboundMessageId)
  };
}

export async function listOwnedMailboxMutationRows(
  db: D1Database,
  userId: string,
  messageIds: string[],
  scope: MailboxMutationSqlScope | null
): Promise<OwnedMailboxMutationRow[]> {
  const { workspaceIds, inboundIds } = splitMailboxIds(messageIds);
  const rows: OwnedMailboxMutationRow[] = [];
  if (workspaceIds.length) {
    const scopeClause = workspaceScopeSql('m', scope);
    const result = await db.prepare(`
      SELECT m.id, 'workspace' AS source, m.folder, m.thread_key, m.is_read, m.is_starred, m.archived_at, m.subject,
        m.from_email, m.to_email, m.to_json, m.message_id, m.in_reply_to, m."references"
      FROM workspace_messages AS m
      WHERE m.user_id = ? AND m.folder IN ('inbox', 'sent') AND m.deleted_at IS NULL${scopeClause.sql}
        AND m.id IN (SELECT value FROM json_each(?))
    `).bind(userId, ...scopeClause.bindings, JSON.stringify(workspaceIds)).all<OwnedMailboxMutationRow & Pick<WorkspaceMessageRow, 'from_email' | 'to_email' | 'to_json' | 'message_id' | 'in_reply_to' | 'references' | 'subject'>>();
    rows.push(...(result.results ?? []).map((row) => {
      const counterparty = row.folder === 'inbox' ? row.from_email : (parseAddressJson(row.to_json)[0]?.email || parseAddressList(row.to_email)[0]?.email || row.to_email);
      const reliable = hasReliableThreadContext(counterparty, row);
      return {
        ...row, thread_key: reliable ? row.thread_key : null, thread_ambiguous: !reliable,
        thread_message: {
          id: row.id, folder: row.folder, fromEmail: row.from_email, toEmail: counterparty, subject: row.subject,
          messageId: row.message_id, inReplyTo: row.in_reply_to, references: row.references,
          threadKey: mappedThreadKey(counterparty, row)
        }
      };
    }));
  }
  if (inboundIds.length && scope?.section !== 'sent') {
    const scopeClause = inboundScopeSql('e', 's', scope);
    const result = await db.prepare(`
      SELECT 'email:' || e.id AS id, 'inbound' AS source, 'inbox' AS folder, e.thread_key,
        COALESCE(s.is_read, 0) AS is_read, COALESCE(s.is_starred, 0) AS is_starred,
        s.archived_at, e."from" AS sender, e.subject, e.message_id, e.in_reply_to, e."references"
      FROM email_messages AS e
      LEFT JOIN workspace_email_states AS s
        ON s.user_id = ? AND s.email_message_id = e.id
      WHERE e.owner_user_id = ? AND s.deleted_at IS NULL AND s.quarantined_at IS NULL${scopeClause.sql}
        AND e.id IN (SELECT value FROM json_each(?))
    `).bind(userId, userId, ...scopeClause.bindings, JSON.stringify(inboundIds)).all<OwnedMailboxMutationRow & Pick<WorkspaceInboundRow, 'message_id' | 'in_reply_to' | 'references' | 'subject'> & { sender: string }>();
    rows.push(...(result.results ?? []).map((row) => {
      const counterparty = parseAddress(row.sender).email;
      const reliable = hasReliableThreadContext(counterparty, row);
      return {
        ...row, thread_key: reliable ? row.thread_key : null, thread_ambiguous: !reliable,
        thread_message: {
          id: row.id, folder: row.folder, fromEmail: counterparty, toEmail: '', subject: row.subject || '(no subject)',
          messageId: row.message_id, inReplyTo: row.in_reply_to, references: row.references,
          threadKey: mappedThreadKey(counterparty, row)
        }
      };
    }));
  }
  return rows;
}

export async function resolveOwnedMailboxThreadMessageIds(
  db: D1Database,
  userId: string,
  threadKeys: string[],
  action: MailboxMutationAction,
  maxResolved: number
): Promise<string[]> {
  if (!threadKeys.length) return [];
  const ids: string[] = [];
  const selectedThreads = JSON.stringify(threadKeys);
  const workspaceFolderScope = action === 'archive' || action === 'unarchive' ? "= 'inbox'" : "IN ('inbox', 'sent')";
  const workspaceRows = await db.prepare(`
    SELECT m.id FROM workspace_messages AS m
    WHERE m.user_id = ? AND m.deleted_at IS NULL AND m.folder ${workspaceFolderScope}
      AND m.thread_key IN (SELECT value FROM json_each(?))
    LIMIT ?
  `).bind(userId, selectedThreads, maxResolved + 1).all<{ id: string }>();
  ids.push(...(workspaceRows.results ?? []).map((row) => row.id));
  const inboundRows = await db.prepare(`
    SELECT 'email:' || e.id AS id
    FROM email_messages AS e
    LEFT JOIN workspace_email_states AS s
      ON s.user_id = ? AND s.email_message_id = e.id
    WHERE e.owner_user_id = ? AND s.deleted_at IS NULL AND s.quarantined_at IS NULL
      AND e.thread_key IN (SELECT value FROM json_each(?))
    LIMIT ?
  `).bind(userId, userId, selectedThreads, maxResolved + 1).all<{ id: string }>();
  ids.push(...(inboundRows.results ?? []).map((row) => row.id));
  return [...new Set(ids)];
}

function inboundMutationStatement(
  db: D1Database,
  userId: string,
  inboundId: string,
  action: MailboxMutationAction,
  timestamp: string,
  scope: MailboxMutationSqlScope | null,
  options: { expectedInboundVersion?: string | null; writeAuthorization?: SqlWritePredicate } = {}
) {
  const { expectedInboundVersion, writeAuthorization } = options;
  const readExpression = action === 'read' ? '1' : action === 'unread' ? '0' : 'COALESCE(s.is_read, 0)';
  const starredExpression = action === 'star' ? '1' : action === 'unstar' ? '0' : 'COALESCE(s.is_starred, 0)';
  const archiveExpression = action === 'archive'
    ? 'COALESCE(s.archived_at, ?)'
    : action === 'unarchive' ? 'NULL' : 's.archived_at';
  const deletedExpression = action === 'trash' ? '?' : 'NULL';
  const bindings: unknown[] = [crypto.randomUUID(), userId];
  if (action === 'archive') bindings.push(timestamp);
  if (action === 'trash') bindings.push(timestamp);
  bindings.push(timestamp, timestamp, userId, userId, inboundId);
  const scopeClause = inboundScopeSql('e', 's', scope);
  bindings.push(...scopeClause.bindings);
  if (expectedInboundVersion !== undefined) bindings.push(expectedInboundVersion);
  if (writeAuthorization) bindings.push(...writeAuthorization.bindings);
  const priorFlag = {
    read: 'AND COALESCE(s.is_read, 0) = 0',
    unread: 'AND COALESCE(s.is_read, 0) = 1',
    star: 'AND COALESCE(s.is_starred, 0) = 0',
    unstar: 'AND COALESCE(s.is_starred, 0) = 1'
  } as const;
  const flagClause = action in priorFlag ? priorFlag[action as keyof typeof priorFlag] : '';
  return db.prepare(`
    INSERT INTO workspace_email_states (
      id, user_id, email_message_id, is_read, is_starred, archived_at, deleted_at, created_at, updated_at
    )
    SELECT ?, ?, e.id, ${readExpression}, ${starredExpression}, ${archiveExpression}, ${deletedExpression}, ?, ?
    FROM email_messages AS e
    LEFT JOIN workspace_email_states AS s
      ON s.user_id = ? AND s.email_message_id = e.id
    WHERE e.owner_user_id = ? AND e.id = ? AND s.deleted_at IS NULL AND s.quarantined_at IS NULL${scopeClause.sql}
      ${expectedInboundVersion === undefined ? '' : `AND s.updated_at IS ? ${flagClause}`}
      ${writeAuthorization ? `AND (${writeAuthorization.sql})` : ''}
    ON CONFLICT(user_id, email_message_id) DO UPDATE SET
      is_read = excluded.is_read,
      is_starred = excluded.is_starred,
      archived_at = excluded.archived_at,
      deleted_at = excluded.deleted_at,
      updated_at = excluded.updated_at
  `).bind(...bindings);
}

export function buildMailboxMutationStatements(
  db: D1Database,
  userId: string,
  messageIds: string[],
  action: MailboxMutationAction,
  timestamp: string,
  scope: MailboxMutationSqlScope | null,
  options: { expectedInboundVersion?: string | null; writeAuthorization?: SqlWritePredicate } = {}
): D1PreparedStatement[] {
  const { workspaceIds, inboundIds } = splitMailboxIds(messageIds);
  const statements: D1PreparedStatement[] = [];
  if (workspaceIds.length) {
    const scopeClause = workspaceScopeSql('m', scope);
    const archiveExpression = action === 'archive' ? 'COALESCE(archived_at, ?)' : action === 'unarchive' ? 'NULL' : 'archived_at';
    const setParts = [
      action === 'read' ? 'is_read = 1' : action === 'unread' ? 'is_read = 0' : '',
      action === 'star' ? 'is_starred = 1' : action === 'unstar' ? 'is_starred = 0' : '',
      action === 'archive' || action === 'unarchive' ? `archived_at = ${archiveExpression}` : '',
      action === 'trash' ? 'deleted_at = COALESCE(deleted_at, ?)' : '',
      'updated_at = ?'
    ].filter(Boolean);
    const bindings: unknown[] = [];
    if (action === 'archive') bindings.push(timestamp);
    if (action === 'trash') bindings.push(timestamp);
    bindings.push(timestamp, userId, JSON.stringify(workspaceIds));
    bindings.push(...scopeClause.bindings);
    statements.push(db.prepare(`
      UPDATE workspace_messages AS m
      SET ${setParts.join(', ')}
      WHERE m.user_id = ? AND m.folder IN ('inbox', 'sent') AND m.deleted_at IS NULL
        AND m.id IN (SELECT value FROM json_each(?))${scopeClause.sql}
      ${scope?.section === 'sent' && (scope.filter === 'attention' || scope.deliveryStatuses) ? 'RETURNING id' : ''}
    `).bind(...bindings));
  }
  statements.push(...inboundIds.map((inboundId) => inboundMutationStatement(db, userId, inboundId, action, timestamp, scope, options)));
  return statements;
}

export async function listMessages(db: D1Database, userId: string) {
  return db.prepare(`
    SELECT id, folder, from_name, from_email, to_name, to_email, subject, preview, body, sent_at, labels_json, is_read, is_starred,
      message_id, in_reply_to, "references", thread_key, cc, to_json, cc_json, bcc_json, idempotency_key, archived_at, body_object_id, deleted_at,
      sender_address_id, recipient_address_id, reply_to_json, inbox_category_v2, ai_inbox_category
    FROM workspace_messages WHERE user_id = ? AND deleted_at IS NULL AND (folder <> 'inbox' OR archived_at IS NULL)
    ORDER BY sent_at DESC, created_at DESC
  `).bind(userId).all<WorkspaceMessageRow>();
}

export async function listInboundMessages(db: D1Database, userId: string, _loginEmail: string, _profileEmail: string, capabilities: WorkspaceCapabilities) {
  if (!capabilities.inboundStates) return { results: [] as WorkspaceInboundRow[] };
  return db.prepare(`
    SELECT e.id AS email_id, e."from", e."to", e.subject, e."timestamp", e.snippet, e.mail_address_id, e.mail_domain_id,
      e.message_id, e.in_reply_to, e."references", e.thread_key, s.archived_at, e.inbox_category_v2, e.ai_inbox_category,
      COALESCE(s.is_read, 0) AS is_read, COALESCE(s.is_starred, 0) AS is_starred
    FROM email_messages AS e LEFT JOIN workspace_email_states AS s
      ON s.user_id = ? AND s.email_message_id = e.id
    WHERE e.owner_user_id = ? AND s.deleted_at IS NULL AND s.quarantined_at IS NULL AND s.archived_at IS NULL
    ORDER BY e."timestamp" DESC, e.id DESC
  `).bind(userId, userId).all<WorkspaceInboundRow>();
}

export function insertMessage(db: D1Database, payload: ReturnType<typeof import('$lib/server/workspace/shared').serializeMessageForInsert>) {
  return db.prepare(`
    INSERT INTO workspace_messages (user_id, id, folder, from_name, from_email, to_name, to_email, to_json, subject, preview, body, sent_at, labels_json, is_read, is_starred,
      message_id, in_reply_to, "references", thread_key, cc, cc_json, bcc_json, sender_address_id, recipient_address_id, reply_to_json,
      idempotency_key, body_object_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(payload.userId, payload.id, payload.folder, payload.fromName, payload.fromEmail, payload.toName, payload.toEmail,
    payload.toJson, payload.subject, payload.preview, payload.body, payload.sentAt, payload.labelsJson, payload.isRead, payload.isStarred,
    payload.messageId, payload.inReplyTo, payload.references, payload.threadKey, payload.cc, payload.ccJson, payload.bccJson,
    payload.senderAddressId, payload.recipientAddressId, payload.replyToJson, payload.idempotencyKey, payload.bodyObjectId,
    payload.createdAt, payload.updatedAt);
}

export async function findMessageByIdempotencyKey(db: D1Database, userId: string, idempotencyKey: string) {
  return db.prepare(`
    SELECT id
    FROM workspace_messages WHERE user_id = ? AND idempotency_key = ?
  `).bind(userId, idempotencyKey).first<{ id: string }>();
}

export async function findOwnedWorkspaceMessage(db: D1Database, userId: string, messageId: string, options: { includeBody?: boolean; includeHtml?: boolean } = {}) {
  return db.prepare(`
    SELECT id, folder, from_name, from_email, to_name, to_email, subject, preview, ${options.includeBody === false ? "''" : 'body'} AS body, sent_at,
      labels_json, is_read, is_starred, message_id, in_reply_to, "references", thread_key, cc, to_json, cc_json, bcc_json, idempotency_key, archived_at, body_object_id, deleted_at,
      sender_address_id, recipient_address_id, reply_to_json, inbox_category_v2, ai_inbox_category
      ${options.includeHtml ? ', html_body' : ''}
    FROM workspace_messages WHERE user_id = ? AND id = ?
  `).bind(userId, messageId).first<WorkspaceMessageRow & { html_body?: string }>();
}

export function updateMessageFlags(db: D1Database, userId: string, messageId: string, patch: { read?: boolean; starred?: boolean }, timestamp: string) {
  return db.prepare(`UPDATE workspace_messages SET is_read = COALESCE(?, is_read), is_starred = COALESCE(?, is_starred), updated_at = ? WHERE user_id = ? AND id = ? AND deleted_at IS NULL`)
    .bind(patch.read === undefined ? null : Number(patch.read), patch.starred === undefined ? null : Number(patch.starred), timestamp, userId, messageId);
}

/** Patch only supplied flags; never resurrect a concurrently trashed email. */
export function patchInboundFlags(db: D1Database, userId: string, emailMessageId: string, patch: { read?: boolean; starred?: boolean }, timestamp: string) {
  const read = patch.read === undefined ? null : Number(patch.read);
  const starred = patch.starred === undefined ? null : Number(patch.starred);
  return db.prepare(`
    INSERT INTO workspace_email_states (id, user_id, email_message_id, is_read, is_starred, created_at, updated_at)
    SELECT ?, ?, e.id, COALESCE(?, 0), COALESCE(?, 0), ?, ? FROM email_messages AS e
    WHERE e.id = ? AND e.owner_user_id = ?
    ON CONFLICT(user_id, email_message_id) DO UPDATE SET
      is_read = COALESCE(?, workspace_email_states.is_read),
      is_starred = COALESCE(?, workspace_email_states.is_starred), updated_at = excluded.updated_at
    WHERE workspace_email_states.deleted_at IS NULL
  `).bind(crypto.randomUUID(), userId, read, starred, timestamp, timestamp, emailMessageId, userId, read, starred);
}

export function deleteMessage(db: D1Database, userId: string, messageId: string) {
  return db.prepare(`DELETE FROM workspace_messages WHERE user_id = ? AND id = ?`).bind(userId, messageId);
}

export function upsertInboundState(db: D1Database, userId: string, emailMessageId: string, read: boolean, starred: boolean, timestamp: string, deletedAt: string | null = null) {
  return db.prepare(`
    INSERT INTO workspace_email_states (id, user_id, email_message_id, is_read, is_starred, deleted_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, email_message_id) DO UPDATE SET
      is_read = excluded.is_read, is_starred = excluded.is_starred, deleted_at = excluded.deleted_at, updated_at = excluded.updated_at
  `).bind(crypto.randomUUID(), userId, emailMessageId, read ? 1 : 0, starred ? 1 : 0, deletedAt, timestamp, timestamp);
}

export function softDeleteInboundState(
  db: D1Database,
  userId: string,
  emailMessageId: string,
  read: boolean,
  starred: boolean,
  timestamp: string
) {
  return db.prepare(`
    INSERT INTO workspace_email_states (id, user_id, email_message_id, is_read, is_starred, deleted_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, email_message_id) DO UPDATE SET
      deleted_at = excluded.deleted_at, updated_at = excluded.updated_at
  `).bind(
    crypto.randomUUID(),
    userId,
    emailMessageId,
    read ? 1 : 0,
    starred ? 1 : 0,
    timestamp,
    timestamp,
    timestamp
  );
}
