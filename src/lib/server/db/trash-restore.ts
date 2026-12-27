import { advanceDraftTime, assertOneDraftChange as assertOneChange } from './drafts';

export type Kind = 'inbound' | 'message' | 'draft';
export type Target = { id: string; entityKind: Kind };
export type Actor = { userId: string; id: string };
export type Selection = Target & {
  ownerUserId: string; addressId: string; domainId: string; email: string;
  folder: 'inbox' | 'sent' | 'drafts'; archivedAt: string | null; deletedAt: string;
  subject: string; snapshot: string;
};
export type Confirmation = {
  operationId: string; requestSha256: string; folder: Selection['folder']; archivedAt: string | null;
  restoredAt: string; expiresAt: number;
};

const clock = "CAST(strftime('%s','now') AS INTEGER)";
const actor = `SELECT u.id AS owner, s.id AS sessionId, s.token_hash AS sessionHash
  FROM workspace_owner o JOIN workspace_users u ON u.id=o.user_id
  JOIN workspace_sessions s ON s.user_id=u.id AND s.revoked_at IS NULL
    AND length(s.token_hash)>0 AND julianday(s.expires_at)>julianday('now')
  WHERE o.singleton=1 AND u.id=? AND s.id=?`;

const sources = {
  inbound: `SELECT e.id, 'email:'||e.id AS publicId, s.user_id, 'inbox' AS folder, s.archived_at,
    s.deleted_at, s.trash_revision, e.subject, e.mail_address_id AS address, e.mail_domain_id AS domain,
    e."to" AS mailbox, json_array(s.id,s.updated_at,s.is_read,s.is_starred,e.created_at,e."timestamp",
      e.message_id,e.body_object_id) AS state
    FROM workspace_email_states s JOIN email_messages e ON e.owner_user_id=s.user_id AND s.email_message_id=e.id
    WHERE s.deleted_at IS NOT NULL AND s.quarantined_at IS NULL AND e.direction='inbound'
      AND e.recipient_status='managed' AND e.mail_domain_id IS NOT NULL`,
  message: `SELECT m.id, m.id AS publicId, m.user_id, m.folder, m.archived_at, m.deleted_at, m.trash_revision,
    m.subject, CASE WHEN m.folder='sent' THEN m.sender_address_id ELSE m.recipient_address_id END AS address,
    NULL AS domain, CASE WHEN m.folder='sent' THEN m.from_email ELSE m.to_email END AS mailbox,
    json_array(m.created_at,m.updated_at,m.body_object_id,m.is_read,m.is_starred,m.sent_at,
      ds.status,ds.attempts,ds.updated_at,os.status,os.updated_at) AS state
    FROM workspace_messages m
    LEFT JOIN workspace_delivery_statuses ds ON ds.user_id=m.user_id AND ds.message_id=m.id
    LEFT JOIN workspace_outbound_statuses os ON os.user_id=m.user_id AND os.message_id=m.id
    WHERE m.deleted_at IS NOT NULL AND ((m.direction='outbound' AND m.folder='sent')
      OR (m.direction='inbound' AND m.folder='inbox'))`,
  draft: `SELECT id, id AS publicId, user_id, 'drafts' AS folder, NULL AS archived_at, deleted_at, trash_revision,
    subject, sender_address_id AS address, NULL AS domain, from_email AS mailbox,
    json_array(created_at,updated_at,body_object_id,attachment_revision,is_starred) AS state
    FROM workspace_drafts WHERE deleted_at IS NOT NULL AND attachment_revision < 9007199254740991`
};

// A single typed projection defines list eligibility, detail and the final SQL
// compare. Only the hash of the private snapshot leaves the server.
function source(kind: Kind, single: boolean) {
  return `SELECT p.publicId AS id, '${kind}' AS entityKind, p.user_id AS ownerUserId,
    a.id AS addressId, d.id AS domainId, a.email, p.folder, p.archived_at AS archivedAt,
    p.deleted_at AS deletedAt, substr(p.subject,1,1024) AS subject,
    json_array('trash-v1',u.owner,u.sessionId,u.sessionHash,'${kind}',p.publicId,p.folder,p.archived_at,p.deleted_at,
      p.trash_revision,p.state,CAST(doc.id AS TEXT),a.id,a.email,a.created_at,a.updated_at,a.display_name,
      a.routing_state,a.send_enabled,a.receive_enabled,d.id,d.domain_name,d.created_at,d.updated_at) AS snapshot
    FROM (${sources[kind]}) p JOIN actor u ON u.owner=p.user_id
    JOIN mail_addresses a ON a.owner_user_id=p.user_id AND a.id=p.address
      AND a.lifecycle_status='active' AND a.deleted_at IS NULL
    JOIN mail_domains d ON d.owner_user_id=p.user_id AND d.id=a.domain_id AND d.enabled=1
    JOIN workspace_search_documents doc ON doc.user_id=p.user_id AND doc.entity_kind='${kind}'
      AND doc.entity_id=p.id AND doc.mail_address_id=a.id
    WHERE (p.domain IS NULL OR p.domain=d.id) AND a.email COLLATE BINARY=p.mailbox
      AND a.email COLLATE BINARY=(a.local_part||'@'||d.domain_name)
      AND ((p.folder='inbox' AND a.receive_enabled=1 AND a.routing_state IN ('active','imported'))
        OR (p.folder IN ('sent','drafts') AND a.send_enabled=1))
      AND length(trim(d.updated_at))>0 AND length(trim(a.updated_at))>0
      AND length(p.trash_revision)=32 AND length(p.deleted_at) IN (20,24)
      AND (p.deleted_at=strftime('%Y-%m-%dT%H:%M:%SZ',p.deleted_at,'+0 seconds')
        OR p.deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ',p.deleted_at,'+0 seconds'))
      AND length(p.publicId)<=256 AND length(p.id)>0 AND p.id NOT GLOB '*[^a-zA-Z0-9:_-]*'
      AND p.id NOT LIKE 'email:%' ${single ? 'AND p.id=?' : ''}`;
}

const raw = (t: Target) => t.entityKind === 'inbound' ? t.id.slice(6) : t.id;

export function selections(db: D1Database, user: Actor, limit: number, cursor: { timestamp: string; id: string; kind?: string } | null) {
  return db.prepare(`WITH actor AS (${actor}) SELECT * FROM (
    ${source('inbound', false)} UNION ALL ${source('message', false)} UNION ALL ${source('draft', false)}
    ) ${cursor ? 'WHERE (deletedAt,id,entityKind)<(?,?,?)' : ''}
    ORDER BY deletedAt DESC,id DESC,entityKind DESC LIMIT ?`)
    .bind(user.userId, user.id, ...(cursor ? [cursor.timestamp, cursor.id, cursor.kind === 'workspace' ? 'message' : cursor.kind] : []), limit + 1).all<Selection>();
}

export function selection(db: D1Database, user: Actor, target: Target) {
  return db.prepare(`WITH actor AS (${actor}) ${source(target.entityKind, true)}`)
    .bind(user.userId, user.id, raw(target)).first<Selection>();
}

export function confirmation(db: D1Database, user: Actor, t: Target, operation: string) {
  return db.prepare(`WITH actor AS (${actor}) SELECT operation_id AS operationId, request_sha256 AS requestSha256,
    folder, archived_at AS archivedAt, restored_at AS restoredAt, expires_at AS expiresAt
    FROM workspace_trash_restore_operations JOIN actor ON owner=owner_user_id
    WHERE operation_id=? AND entity_kind=? AND entity_id=? AND expires_at>${clock}`)
    .bind(user.userId, user.id, operation, t.entityKind, t.id).first<Confirmation>();
}

export function commitRestore(db: D1Database, user: Actor, row: Selection, operation: string, digest: string, expires: number) {
  const kind = row.entityKind;
  const table = { inbound: 'workspace_email_states', message: 'workspace_messages', draft: 'workspace_drafts' }[kind];
  const column = kind === 'inbound' ? 'email_message_id' : 'id';
  const version = kind === 'draft' ? `${advanceDraftTime}, attachment_revision=attachment_revision+1` : '?';
  const now = new Date().toISOString();
  return db.batch([
    db.prepare(`DELETE FROM workspace_trash_restore_operations WHERE operation_id IN (
      SELECT operation_id FROM workspace_trash_restore_operations WHERE expires_at<=${clock} ORDER BY expires_at LIMIT 16)`),
    db.prepare(`UPDATE ${table} SET deleted_at=NULL, updated_at=${version}
      WHERE user_id=? AND ${column}=? AND deleted_at IS NOT NULL
        AND EXISTS (WITH actor AS (${actor}) SELECT 1 FROM (${source(kind, true)}) WHERE snapshot COLLATE BINARY=?)
        AND ?>${clock} AND NOT EXISTS (SELECT 1 FROM workspace_trash_restore_operations WHERE operation_id=?)
        AND NOT EXISTS (SELECT 1 FROM workspace_trash_restore_operations
          WHERE owner_user_id=? AND expires_at>${clock} LIMIT 1 OFFSET 1023)`)
      .bind(now,user.userId,raw(row),user.userId,user.id,raw(row),row.snapshot,expires,operation,user.userId),
    assertOneChange(db),
    db.prepare(`INSERT INTO workspace_trash_restore_operations
      (operation_id,owner_user_id,entity_kind,entity_id,request_sha256,folder,archived_at,restored_at,expires_at)
      SELECT ?,user_id,?,?,?,?,?,?,? FROM ${table} WHERE user_id=? AND ${column}=? AND deleted_at IS NULL`)
      .bind(operation,kind,row.id,digest,row.folder,row.archivedAt,now,expires,user.userId,raw(row)),
    assertOneChange(db)
  ]);
}

export function hasRestoreStorage(db: D1Database) {
  return db.prepare(`SELECT 1 FROM sqlite_master
    WHERE type='table' AND name='workspace_trash_restore_operations'
    AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN (
      'workspace_messages_trash_insert','workspace_messages_trash_update',
      'workspace_drafts_trash_insert','workspace_drafts_trash_update',
      'workspace_email_states_trash_insert','workspace_email_states_trash_update'))=6`).first();
}

// Bulk Web actions can expand a thread between their initial selection and
// final DML. Fence the whole expansion. Pruning happens only in the same
// transaction as a new, strictly larger sequence, never on its own.
export async function bulkTrashFence(db: D1Database) {
  if (!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_trash_restore_operations'").first()) return null;
  const current = 'SELECT CAST(coalesce(max(sequence),0) AS TEXT) AS seq FROM workspace_trash_restore_operations';
  const row = await db.prepare(current).first<{ seq: string }>();
  return db.prepare(`INSERT INTO workspace_schema_metadata (schema_name,schema_version,updated_at)
    SELECT '__trash_change_guard__',0,'' WHERE (${current}) IS NOT ?`).bind(row!.seq);
}

// Only commit a move that this same typed restore reader can find. The
// deletion timestamp and original folder/identity must survive the write.
export function restorableMove(user: Actor,t: Pick<Selection,'entityKind'|'id'|'folder'|'archivedAt'|'addressId'|'domainId'>,
  email: string,deletedAt: string) {
  return {
    sql: `WITH actor AS (${actor}) SELECT 1 FROM (${source(t.entityKind,true)}) WHERE folder=? AND archivedAt IS ?
      AND addressId=? AND domainId=? AND email COLLATE BINARY=? AND deletedAt=?`,
    values: [user.userId,user.id,raw(t),t.folder,t.archivedAt,t.addressId,t.domainId,email,deletedAt]
  };
}
