import type { WorkspaceContext } from '$lib/server/workspace/shared';
import { activeTargetSql, type CollectionTarget } from './collection-detail';
import { assertOneDraftChange as assertOneChange, updateDraftStarred } from './drafts';

export type Actor = Pick<WorkspaceContext, 'userId' | 'id' | 'authMethod' | 'principalId'> & { tokenHash: string };
export type LabelRow = { id: string; name: string; nameKey: string; snapshot: string };
export type ItemRow = CollectionTarget & {
  subject: string; addressEmail: string; archivedAt: string | null; isRead: number; starred: number;
  links: string; snapshot: string;
};
export type Action = 'renameLabel' | 'deleteLabel' | 'addLabel' | 'removeLabel' |
  'star' | 'unstar' | 'read' | 'unread' | 'archive' | 'unarchive';
type Receipt = {
  operationId: string; action: Action; requestSha256: string; affected: number; expiresAt: number; committedAt: string;
};

export async function hasOrganizationStorage(db: D1Database) {
  const triggers = ['label','link','state'].flatMap(name => ['insert','update','delete'].map(op => name+'_'+op))
    .concat(['message','draft','inbound'].map(name => name+'_update'));
  const found = await db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_organization_operations'
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_organization_clock')
    AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN (${triggers.map(() => '?')}))=?`)
    .bind(...triggers.map(name => 'organization_'+name),triggers.length).first();
  return !!found && !!await db.prepare('SELECT 1 FROM workspace_organization_clock WHERE singleton=1').first();
}

const clock = "CAST(strftime('%s','now') AS INTEGER)";
export const actor = `WITH actor AS (
  SELECT u.id AS owner, json_array(u.id,s.id,s.token_hash,s.expires_at,s.auth_method,s.principal_id) AS session,
    CAST(c.catalog AS TEXT) AS catalog, CAST(c.selection AS TEXT) AS selection
  FROM workspace_owner o JOIN workspace_users u ON u.id=o.user_id
  JOIN workspace_sessions s ON s.user_id=u.id JOIN workspace_organization_clock c ON c.singleton=1
  WHERE o.singleton=1 AND u.id=? AND s.id=? AND s.token_hash=? AND s.auth_method=? AND s.principal_id IS ?
    AND s.revoked_at IS NULL AND julianday(s.expires_at)>julianday('now')
    AND EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (47,48,49,50,51)))`;
export const auth = (a: Actor) => [a.userId,a.id,a.tokenHash,a.authMethod ?? 'local',a.principalId ?? null];
const raw = (t: CollectionTarget) => t.entityKind === 'inbound' ? t.id.slice(6) : t.id;
const kind = (t: CollectionTarget) => t.entityKind === 'message' ? 'workspace' : t.entityKind;
const params = (a: Actor, t: CollectionTarget) => [...auth(a),raw(t),t.folder,t.addressId,t.domainId];

const labels = `${actor} SELECT l.id,l.name,l.name_key AS nameKey,
  json_array('label-v1',actor.session,actor.catalog,l.id,l.name,l.name_key,l.created_at,l.updated_at) AS snapshot
  FROM actor LEFT JOIN mail_labels l ON l.owner_user_id=actor.owner`;

export function catalog(db: D1Database, a: Actor) {
  // A single null label is an authenticated empty catalog. Zero rows denies access.
  return db.prepare(labels+' ORDER BY l.name_key,l.id LIMIT 101').bind(...auth(a)).all<LabelRow>();
}

function itemSql(t: CollectionTarget) {
  return `${actor}, target AS (${activeTargetSql(t)}), selected AS (
    SELECT target.*, (SELECT json_group_array(label_id) FROM (
      SELECT label_id FROM mail_message_labels WHERE owner_user_id=actor.owner
      AND message_kind='${kind(t)}' AND message_id=target.entityId ORDER BY label_id LIMIT 101)) AS links
    FROM target CROSS JOIN actor)
    SELECT id,entityKind,folder,addressId,addressEmail,domainId,subject,archivedAt,isRead,starred,links,
      json_array('item-v1',actor.session,actor.catalog,actor.selection,entityKind,id,folder,
        addressId,addressEmail,domainId,identityVersion,entityVersion,subject,sentAt,archivedAt,isRead,starred,
        deliveryStatus,deliveryTime,bodyId,objectKey,objectDigest,objectSize,objectTime,links) AS snapshot
    FROM selected CROSS JOIN actor WHERE json_array_length(links)<=100`;
}

export function selectedItem(db: D1Database, a: Actor, t: CollectionTarget) {
  return db.prepare(itemSql(t)).bind(...params(a,t)).first<ItemRow>();
}

export async function confirmation(db: D1Database, a: Actor, operationId: string) {
  return db.prepare(`${actor} SELECT operation_id AS operationId,request_sha256 AS requestSha256,action,
    affected,committed_at AS committedAt,expires_at AS expiresAt FROM workspace_organization_operations
    JOIN actor ON owner_user_id=actor.owner WHERE operation_id=? AND expires_at>${clock}`)
    .bind(...auth(a),operationId).first<Receipt>();
}

function change(db: D1Database, a: Actor, t: ItemRow, action: Action, label: LabelRow | null, now: string) {
  const id = raw(t);
  if (action === 'addLabel') {
    return db.prepare('INSERT INTO mail_message_labels(owner_user_id,label_id,message_kind,message_id,created_at) VALUES(?,?,?,?,?)')
      .bind(a.userId,label!.id,kind(t),id,now);
  }
  if (action === 'removeLabel') {
    return db.prepare('DELETE FROM mail_message_labels WHERE owner_user_id=? AND label_id=? AND message_kind=? AND message_id=?')
      .bind(a.userId,label!.id,kind(t),id);
  }
  if (t.entityKind === 'draft') return updateDraftStarred(db,a.userId,id,action === 'star',now);
  const column = action === 'star' || action === 'unstar' ? 'is_starred'
    : action === 'read' || action === 'unread' ? 'is_read' : 'archived_at';
  const value = action === 'archive' ? now : action === 'unarchive' ? null : Number(action === 'star' || action === 'read');
  if (t.entityKind === 'inbound') {
    return db.prepare(`INSERT INTO workspace_email_states(id,user_id,email_message_id,${column},updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(user_id,email_message_id) DO UPDATE SET
      ${column}=excluded.${column},updated_at=excluded.updated_at WHERE deleted_at IS NULL AND quarantined_at IS NULL`)
      .bind(crypto.randomUUID(),a.userId,id,value,now);
  }
  return db.prepare(`UPDATE workspace_messages SET ${column}=?,updated_at=?
    WHERE user_id=? AND id=? AND folder=? AND deleted_at IS NULL`).bind(value,now,a.userId,id,t.folder);
}

// All comparisons precede all effects. A failing CHECK rolls back the entire
// D1 batch, including pruning, generation changes and the operation receipt.
export function commitOrganization(db: D1Database, a: Actor, op: Omit<Receipt,'committedAt'|'affected'>,
  label: LabelRow | null, rename: { name: string; key: string } | null, items: ItemRow[]) {
  const now = new Date().toISOString();
  const batch: D1PreparedStatement[] = [];
  const guard = (query: string, bindings: (string|null)[]) => batch.push(db.prepare(`
    INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
    SELECT '__organization_guard__',0,'' WHERE NOT EXISTS (${query})`).bind(...bindings));
  const write = (statement: D1PreparedStatement) => batch.push(statement,assertOneChange(db));
  if (label) guard(labels+' WHERE l.id=? AND snapshot COLLATE BINARY=?',[...auth(a),label.id,label.snapshot]);
  for (const item of items) {
    guard(itemSql(item)+' AND snapshot COLLATE BINARY=?',[...params(a,item),item.snapshot]);
  }
  if (rename) {
    write(db.prepare(`UPDATE mail_labels SET name=?,name_key=?,updated_at=? WHERE owner_user_id=? AND id=?
      AND NOT EXISTS (SELECT 1 FROM mail_labels WHERE owner_user_id=? AND id<>? AND name_key=?)`)
      .bind(rename.name,rename.key,now,a.userId,label!.id,a.userId,label!.id,rename.key));
  } else if (op.action === 'deleteLabel') {
    batch.push(db.prepare('DELETE FROM mail_message_labels WHERE owner_user_id=? AND label_id=?').bind(a.userId,label!.id));
    write(db.prepare('DELETE FROM mail_labels WHERE owner_user_id=? AND id=?').bind(a.userId,label!.id));
  } else {
    for (const item of items) write(change(db,a,item,op.action,label,now));
  }
  batch.push(db.prepare(`DELETE FROM workspace_organization_operations WHERE operation_id IN (
    SELECT operation_id FROM workspace_organization_operations WHERE owner_user_id=? AND expires_at<=${clock} ORDER BY expires_at LIMIT 16)`).bind(a.userId));
  write(db.prepare(`INSERT INTO workspace_organization_operations
    (operation_id,owner_user_id,request_sha256,action,affected,committed_at,expires_at)
    ${actor} SELECT ?,owner,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),? FROM actor
    WHERE ?>${clock} AND NOT EXISTS (SELECT 1 FROM workspace_organization_operations
      WHERE owner_user_id=actor.owner AND expires_at>${clock} LIMIT 1 OFFSET 1023)
    ON CONFLICT(operation_id) DO NOTHING`)
    .bind(...auth(a),op.operationId,op.requestSha256,op.action,items.length || 1,op.expiresAt,op.expiresAt));
  return db.batch(batch);
}
