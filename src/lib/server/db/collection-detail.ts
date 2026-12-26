import type { DeliveryStatus, MailboxEntityKind, MailFolder } from '$lib/domain/mail';
import type { WorkspaceContext } from '$lib/server/workspace/shared';
import type { MailboxQuery } from '$lib/server/workspace/mailbox-query';
import type { ActiveSessionCapabilityRow } from './sessions';

export type CollectionQuery = MailboxQuery & { section: 'archive' | 'starred' | 'label' };
export type CollectionTarget = {
  entityKind: MailboxEntityKind; id: string; folder: MailFolder; addressId: string; domainId: string;
};
export type CollectionRow = CollectionTarget & {
  entityId: string; objectKind: 'draft' | 'workspace_message' | 'email_message';
  addressEmail: string; labelName: string | null; archivedAt: string | null;
  sentAt: string; subject: string; isRead: number; starred: number; deliveryStatus: DeliveryStatus | null;
  sender: string; senderName: string | null; recipient: string; toJson: string; cc: string; ccJson: string; replyJson: string;
  bodyId: string | null; objectKey: string | null; objectDigest: string | null; objectSize: number | null;
  textBytes: number | null; htmlBytes: number | null; hasHtml: number; inlineSource: number; selectedBody?: string | null;
};

export const collectionTextLimit = 1024 * 1024;
export const collectionObjectLimit = 2 * collectionTextLimit;

// Each branch uses fixed table identifiers. The list, single-item read and
// final confirmation share all predicates, including the typed label link.
function branch(kind: MailboxEntityKind, query: CollectionQuery | null, target: CollectionTarget | undefined, text: boolean) {
  const inbound = kind === 'inbound';
  const draft = kind === 'draft';
  const message = kind === 'message';
  const owner = inbound ? 'm.owner_user_id' : 'm.user_id';
  const table = inbound ? 'email_messages' : draft ? 'workspace_drafts' : 'workspace_messages';
  const objectKind = inbound ? 'email_message' : draft ? 'draft' : 'workspace_message';
  const publicId = inbound ? "('email:'||m.id)" : 'm.id';
  const folder = inbound ? "'inbox'" : draft ? "'drafts'" : 'm.folder';
  const receive = inbound ? '1' : draft ? '0' : "m.folder='inbox'";
  const address = inbound ? 'm.mail_address_id' : draft ? 'm.sender_address_id'
    : "CASE WHEN m.folder='sent' THEN m.sender_address_id ELSE m.recipient_address_id END";
  const email = inbound ? 'm."to"' : draft ? 'm.from_email'
    : "CASE WHEN m.folder='sent' THEN m.from_email ELSE m.to_email END";
  const state = inbound ? 's' : 'm';
  const archive = draft ? 'NULL' : state + '.archived_at';
  const timestamp = inbound ? 'm."timestamp"' : draft ? 'm.updated_at' : 'm.sent_at';
  const body = inbound ? 'm.text_body' : 'm.body';
  const label = query?.section === 'label';
  // Migration 0002 copied snippets into text_body. Only the ingest writer
  // records both matching keys. Never return those private values.
  const inlineSource = inbound ? "coalesce(length(m.dedupe_key)>0 AND m.idempotency_key=m.dedupe_key,0)" : '1';
  const clauses = [
    `${state}.deleted_at IS NULL`,
    `a.email COLLATE BINARY=${email} AND a.email COLLATE BINARY=(a.local_part||'@'||d.domain_name)`,
    `CASE WHEN ${receive} THEN a.receive_enabled=1 AND a.routing_state IN ('active','imported') ELSE a.send_enabled=1 END`,
    '(m.body_object_id IS NULL OR b.id IS NOT NULL)',
    `length(m.id)>0 AND length(${publicId})<=256 AND m.id NOT LIKE 'email:%' AND m.id NOT GLOB '*[^a-zA-Z0-9:._-]*'`,
    'length(CAST(m.subject AS BLOB))<=4096',
    `length(CAST(m.to_json||m.cc_json||m.reply_to_json||m.cc||${inbound ? 'm."from"' : 'm.from_name||m.from_email||m.to_email'} AS BLOB))<=16384`
  ];
  if (inbound) clauses.push(`m.direction='inbound' AND m.recipient_status='managed' AND m.mail_domain_id=d.id AND s.quarantined_at IS NULL`);
  if (message) clauses.push(`((m.direction='outbound' AND m.folder='sent') OR (m.direction='inbound' AND m.folder='inbox'))`);
  if (query?.section === 'archive') clauses.push(archive + ' IS NOT NULL');
  if (query?.section === 'starred') clauses.push(state + '.is_starred=1');
  if (query?.identityFilter) clauses.push((query.identityFilter.kind === 'domain' ? 'd.id' : 'a.id') + '=actor.filterId');
  if (target) clauses.push(`m.id=? AND ${folder}=? AND a.id=? AND d.id=?`);

  return `SELECT '${kind}' AS entityKind, ${publicId} AS id, m.id AS entityId, ${folder} AS folder,
      ${archive} AS archivedAt, ${timestamp} AS sentAt, m.subject,
      ${draft ? '1' : inbound ? 'coalesce(s.is_read,0)' : 'm.is_read'} AS isRead,
      coalesce(${state}.is_starred,0) AS starred,
      ${message ? 'delivery.status' : draft ? "'draft'" : 'NULL'} AS deliveryStatus,
      ${message ? 'delivery.updated_at' : 'NULL'} AS deliveryTime,
      ${inbound ? 'm."from" AS sender,NULL AS senderName,\'\' AS recipient' :
        'm.from_email AS sender,m.from_name AS senderName,m.to_email AS recipient'},
      m.to_json AS toJson,m.cc,m.cc_json AS ccJson,m.reply_to_json AS replyJson,
      a.id AS addressId, a.email AS addressEmail, d.id AS domainId,
      json_array(a.created_at,a.updated_at,a.display_name,a.routing_state,a.send_enabled,a.receive_enabled,
        d.created_at,d.updated_at,d.domain_name) AS identityVersion,
      json_array(CAST(doc.id AS TEXT),m.created_at,${state}.updated_at,${state}.trash_revision,
        ${inbound ? 's.id' : draft ? 'm.attachment_revision' : 'm.message_id'}) AS entityVersion,
      ${label ? 'l.name AS labelName,json_array(l.created_at,l.updated_at,link.created_at,CAST(link.rowid AS TEXT))' :
        'NULL AS labelName,NULL'} AS labelVersion,
      '${objectKind}' AS objectKind,m.body_object_id AS bodyId,b.r2_key AS objectKey,
      b.sha256 AS objectDigest,b.size_bytes AS objectSize,b.updated_at AS objectTime,
      b.text_bytes AS textBytes,b.html_bytes AS htmlBytes,
      ${draft ? '0' : "(m.html_body<>'')"} AS hasHtml, ${inlineSource} AS inlineSource
      ${text ? `, CASE WHEN m.body_object_id IS NULL AND length(CAST(${body} AS BLOB))<=${collectionTextLimit}
        THEN ${body} END AS selectedBody` : ''}
    FROM ${table} m JOIN actor ON actor.owner=${owner}
    ${inbound ? 'LEFT JOIN workspace_email_states s ON s.user_id=actor.owner AND s.email_message_id=m.id' : ''}
    JOIN mail_addresses a ON a.id=${address} AND a.owner_user_id=actor.owner
      AND a.lifecycle_status='active' AND a.deleted_at IS NULL AND length(trim(a.updated_at))>0
    JOIN mail_domains d ON d.id=a.domain_id AND d.owner_user_id=actor.owner AND d.enabled=1 AND length(trim(d.updated_at))>0
    JOIN workspace_search_documents doc ON doc.user_id=actor.owner AND doc.entity_kind='${kind}'
      AND doc.entity_id=m.id AND doc.mail_address_id=a.id
    ${label ? `JOIN mail_message_labels link ON link.owner_user_id=actor.owner AND link.message_id=m.id
      AND link.message_kind='${message ? 'workspace' : kind}' AND link.label_id=actor.labelId
      JOIN mail_labels l ON l.owner_user_id=actor.owner AND l.id=link.label_id` : ''}
    ${message ? `LEFT JOIN workspace_delivery_statuses delivery ON m.folder='sent'
      AND delivery.message_id=m.id AND delivery.user_id=actor.owner` : ''}
    LEFT JOIN mail_body_objects b ON b.id=m.body_object_id AND b.owner_user_id=actor.owner
      AND b.entity_id=m.id AND b.entity_type='${objectKind}' AND b.state='active' AND b.delete_after IS NULL
    WHERE ${clauses.join(' AND ')}`;
}

// Explicit active targets share the exact typed mapping, with no collection
// membership assumption. Only explicit composition requests include inline text. Caller supplies the authenticated actor.
export function activeTargetSql(target: CollectionTarget, text = false) {
  return branch(target.entityKind, null, target, text);
}

export function collectionRows(db: D1Database, session: ActiveSessionCapabilityRow, workspace: WorkspaceContext,
  query: CollectionQuery, target?: CollectionTarget, text = false) {
  const kinds: MailboxEntityKind[] = target ? [target.entityKind] :
    query.section === 'archive' ? ['message','inbound'] : ['message','inbound','draft'];
  const cursor = query.cursor;
  const values = [query.identityFilter?.id ?? null, query.labelId ?? null, session.user_id,
    workspace.id, session.token_hash, session.expires_at, workspace.authMethod ?? 'local', workspace.principalId ?? null];
  if (target) values.push(target.entityKind === 'inbound' ? target.id.slice(6) : target.id,
    target.folder, target.addressId, target.domainId);
  if (cursor) values.push(cursor.timestamp, cursor.id, cursor.entityKind);
  return db.prepare(`WITH actor AS (
    SELECT u.id AS owner,? AS filterId,? AS labelId FROM workspace_owner o
    JOIN workspace_users u ON u.id=o.user_id JOIN workspace_sessions s ON s.user_id=u.id
    WHERE o.singleton=1 AND u.id=? AND s.id=? AND s.token_hash=? AND s.expires_at=?
      AND s.auth_method=? AND s.principal_id IS ? AND s.revoked_at IS NULL AND julianday(s.expires_at)>julianday('now'))
    SELECT * FROM (${kinds.map(kind => branch(kind,query,target,text)).join(' UNION ALL ')})
    ${cursor ? 'WHERE (sentAt,id,entityKind)<(?,?,?)' : ''}
    ORDER BY sentAt DESC,id DESC,entityKind DESC LIMIT ?`)
    .bind(...values, target ? 2 : query.limit + 1).all<CollectionRow>();
}
