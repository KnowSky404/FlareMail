import type { DeliveryStatus, MailboxEntityKind, MailFolder } from '$lib/domain/mail';
import type { MailboxQuery } from '$lib/server/workspace/mailbox-query';
import { buildFtsSearchPlan, buildLabelSearchPredicate } from '$lib/server/search/fts';
import type { ActiveSessionCapabilityRow } from './sessions';
import { cursorOperator } from './mailbox';
import { inboxCategorySql } from './inbox-categories';
import { pendingDeliveryAttentionPredicate } from './delivery-attention';

export type ActiveSearch = MailboxQuery & {
  folder: MailFolder;
  search: NonNullable<MailboxQuery['search']>;
};

export type SearchTarget = { id: string; entityKind: MailboxEntityKind; domainId: string; addressId: string };

export type ResultRow = SearchTarget & {
  subject: string; sentAt: string; isRead: number; starred: number; deliveryStatus: DeliveryStatus | null;
  generation: string; createdAt: string; updatedAt: string | null; addressTime: string; domainTime: string;
  bodyId: string | null; objectKey: string | null; objectSize: number | null; objectDigest: string | null;
  entityId: string; objectKind: 'email_message' | 'workspace_message' | 'draft';
  selectedBody?: string | null;
};

// Check the singleton in the same read as the session, including on the
// final check after fetching a body. A previously authenticated session can
// otherwise outlive an Owner change during this request.
export function currentSearchSession(db: D1Database, id: string) {
  return db.prepare(`SELECT s.user_id, s.token_hash, s.expires_at FROM workspace_sessions s
    JOIN workspace_owner o ON o.singleton = 1 AND o.user_id = s.user_id
    WHERE s.id = ? AND s.token_hash IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > ?`)
    .bind(id, new Date().toISOString()).first<ActiveSessionCapabilityRow>();
}

// The page and the proof consumer share this query. In body mode restrict by
// the signed identity in SQL before reading a single inline body. List mode
// never projects text, recipients, provider fields or diagnostic payloads.
export async function activeSearchRows(db: D1Database, owner: string, query: ActiveSearch,
  kind: MailboxEntityKind, selected?: SearchTarget) {
  const inbound = kind === 'inbound';
  const draft = kind === 'draft';
  const sent = query.folder === 'sent';
  const alias = inbound ? 'e' : draft ? 'd' : 'm';
  const table = inbound ? 'email_messages' : draft ? 'workspace_drafts' : 'workspace_messages';
  const objectKind = inbound ? 'email_message' : draft ? 'draft' : 'workspace_message';
  const user = inbound ? 'e.owner_user_id' : alias + '.user_id';
  const publicId = inbound ? "('email:' || e.id)" : alias + '.id';
  const time = inbound ? 'e."timestamp"' : draft ? 'd.updated_at' : 'm.sent_at';
  const address = inbound ? 'e.mail_address_id' : draft ? 'd.sender_address_id'
    : sent ? 'm.sender_address_id' : 'm.recipient_address_id';
  const mailbox = inbound ? 'e."to"' : draft ? 'd.from_email' : sent ? 'm.from_email' : 'm.to_email';
  const read = inbound ? 'coalesce(s.is_read,0)' : draft ? '1' : 'm.is_read';
  const starred = inbound ? 'coalesce(s.is_starred,0)' : alias + '.is_starred';
  const status = sent ? 'ds.status' : draft ? "'draft'" : 'NULL';
  const { search, cursor } = query;
  const plan = buildFtsSearchPlan(search);
  const label = buildLabelSearchPredicate(search, plan.labelExpression, kind);
  const clauses = [
    user + ' = ?',
    inbound ? `e.direction = 'inbound' AND e.recipient_status = 'managed' AND e.mail_domain_id = domain.id
      AND s.deleted_at IS NULL AND s.quarantined_at IS NULL AND s.archived_at IS NULL`
      : draft ? 'd.deleted_at IS NULL' : "m.deleted_at IS NULL AND m.archived_at IS NULL AND m.folder = ?",
    `address.email COLLATE BINARY = ${mailbox}`,
    "address.email COLLATE BINARY = (address.local_part || '@' || domain.domain_name)",
    `(${alias}.body_object_id IS NULL OR b.id IS NOT NULL)`
  ];
  const values: (string | number)[] = [owner];
  if (kind === 'message') {
    clauses.push(sent ? "m.direction = 'outbound'" : "m.direction = 'inbound'");
    values.push(query.folder);
  }
  if (selected) {
    clauses.push(`${alias}.id = ? AND domain.id = ? AND address.id = ?`);
    values.push(inbound ? selected.id.slice('email:'.length) : selected.id, selected.domainId, selected.addressId);
  }
  if (query.identityFilter) {
    clauses.push(query.identityFilter.kind === 'domain' ? 'domain.id = ?' : 'address.id = ?');
    values.push(query.identityFilter.id);
  }
  if (query.filter === 'attention') clauses.push(pendingDeliveryAttentionPredicate('m'));
  if (query.filter === 'unread' || search.filters.is.includes('unread')) clauses.push(read + ' = 0');
  if (query.filter === 'starred' || search.filters.is.includes('starred')) clauses.push(starred + ' = 1');
  if (plan.expression) {
    clauses.push('workspace_search_fts MATCH ?');
    values.push(plan.expression);
  }
  if (label) {
    clauses.push(label.sql);
    values.push(...label.bindings);
  }
  if (query.category && query.category !== 'all') {
    clauses.push(inboxCategorySql(inbound ? 'e."from"' : 'm.from_email', alias + '.subject',
      alias + '.inbox_category_v2', alias + '.ai_inbox_category') + ' = ?');
    values.push(query.category);
  }
  if (query.deliveryStatus) {
    clauses.push(status + ' = ?');
    values.push(query.deliveryStatus);
  }
  if (search.filters.status.length) {
    clauses.push(`${status} IN (${search.filters.status.map(() => '?').join(',')})`);
    values.push(...search.filters.status);
  }
  if (search.filters.hasAttachment !== null) {
    clauses.push(`${search.filters.hasAttachment ? '' : 'NOT '}EXISTS (SELECT 1 FROM workspace_attachments a
      WHERE a.user_id = ${user} AND a.message_id = ${alias}.id AND a.relation_type = '${kind}'
        AND a.state = 'ready' AND a.delete_after IS NULL)`);
  }
  for (const date of search.filters.after) { clauses.push(time + ' >= ?'); values.push(date + 'T00:00:00.000Z'); }
  for (const date of search.filters.before) { clauses.push(time + ' < ?'); values.push(date + 'T00:00:00.000Z'); }
  if (cursor) {
    clauses.push(`(${time} < ? OR (${time} = ? AND ${publicId} ${cursorOperator(kind, cursor.entityKind)} ?))`);
    values.push(cursor.timestamp, cursor.timestamp, cursor.id);
  }
  values.push(selected ? 2 : query.limit + 1);
  return db.prepare(`
    SELECT ${publicId} AS id, '${kind}' AS entityKind, ${alias}.id AS entityId, '${objectKind}' AS objectKind,
      ${alias}.subject, ${time} AS sentAt, ${read} AS isRead, ${starred} AS starred, ${status} AS deliveryStatus,
      ${sent ? 'ds.updated_at' : 'NULL'} AS deliveryTime, ${draft ? 'd.attachment_revision' : 'NULL'} AS attachmentRevision,
      CAST(search_document.id AS TEXT) AS generation, search_document.indexed_at AS indexedAt,
      ${alias}.created_at AS createdAt, ${inbound ? 's.updated_at' : alias + '.updated_at'} AS updatedAt,
      address.id AS addressId, address.email AS addressEmail, address.updated_at AS addressTime,
      domain.id AS domainId, domain.domain_name AS domainName, domain.updated_at AS domainTime,
      ${alias}.body_object_id AS bodyId, b.r2_key AS objectKey, b.size_bytes AS objectSize,
      b.sha256 AS objectDigest, b.updated_at AS objectTime
      ${selected ? `, CASE WHEN ${alias}.body_object_id IS NULL THEN ${inbound ? 'e.text_body' : alias + '.body'} END AS selectedBody` : ''}
    FROM ${table} AS ${alias}
    JOIN workspace_owner o ON o.singleton = 1 AND o.user_id = ${user}
    JOIN mail_addresses address ON address.id = ${address} AND address.owner_user_id = o.user_id
      AND address.lifecycle_status = 'active' AND address.deleted_at IS NULL
    JOIN mail_domains domain ON domain.id = address.domain_id AND domain.owner_user_id = o.user_id AND domain.enabled = 1
    JOIN workspace_search_documents search_document ON search_document.user_id = o.user_id
      AND search_document.entity_kind = '${kind}' AND search_document.entity_id = ${alias}.id
      AND search_document.mail_address_id = address.id
    ${plan.expression ? 'JOIN workspace_search_fts ON workspace_search_fts.rowid = search_document.id' : ''}
    ${inbound ? 'LEFT JOIN workspace_email_states s ON s.user_id = o.user_id AND s.email_message_id = e.id' : ''}
    ${sent ? 'LEFT JOIN workspace_delivery_statuses ds ON ds.message_id = m.id AND ds.user_id = o.user_id' : ''}
    LEFT JOIN mail_body_objects b ON b.id = ${alias}.body_object_id AND b.owner_user_id = o.user_id
      AND b.entity_type = '${objectKind}' AND b.entity_id = ${alias}.id AND b.state = 'active' AND b.delete_after IS NULL
    WHERE ${clauses.join(' AND ')}
    ORDER BY ${time} DESC, ${publicId} DESC LIMIT ?
  `).bind(...values).all<ResultRow>();
}
