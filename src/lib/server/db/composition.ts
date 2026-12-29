import { lineageForDraftSql } from './draft-lineage';
import type { PreparedBodyObject } from '$lib/server/body';
import { activeTargetSql, type CollectionRow, type CollectionTarget } from './collection-detail';
import { actor, stagedRealActor, auth, type Actor } from './organization';
import { assertOneDraftChange } from './drafts';
import { REPLY_AUTHORITY_KIND } from '$lib/server/inbound/reply-authority';

export type CompositionRow = CollectionRow & {
  snapshot: string; selection: string; deliveryTime: string | null; directory: string; files: string; profileEmail: string; loginEmail: string | null;
  bcc: string | null; attachmentRevision: number | null; updatedAt: string; objectTime: string | null;
  lineagePin?: string|null; evidence: string; replyAuthority: string | null; catchAll: string; parent: string | null; inReplyTo: string | null; refs: string | null;
};
export type DraftChanges = Partial<Record<'subject'|'body'|'body_object_id'|'to_email'|'to_json'|'cc'|'cc_json'|
  'bcc_json'|'sender_address_id'|'from_name'|'from_email'|'reply_to_json',string|null>>;
type Receipt = { operationId: string; requestSha256: string; id: string; updatedAt: string; bodyRevision: string|null;
  attachmentRevision: number; expiresAt: number };
const clock = "CAST(strftime('%s','now') AS INTEGER)";

export function hasCompositionStorage(db: D1Database) {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_composition_operations'
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_draft_generations')
    AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN (
      'composition_draft_insert','composition_draft_update','composition_draft_delete',
      'composition_attachment_insert','composition_attachment_update','composition_attachment_delete'))=6`).first();
}

// Include disabled and retired aliases in self filtering. Only active identities
// with matching managed domains can be offered as a new sender or reply address.
const directory = `SELECT json_group_array(json_object('id',id,'email',email,'domainId',domain_id,
  'name',display,'canSend',active AND send_enabled,'canReceive',active AND receive_enabled
    AND routing_state IN ('active','imported'),'addressTime',updated_at,'domainTime',domainTime)) FROM (
  SELECT a.*,coalesce(nullif(a.display_name,''),a.local_part) AS display,d.updated_at AS domainTime,
    coalesce(a.deleted_at IS NULL AND a.lifecycle_status='active' AND d.enabled=1
      AND a.email COLLATE BINARY=(a.local_part||'@'||d.domain_name)
      AND length(trim(a.updated_at))>0 AND length(trim(d.updated_at))>0,0) AS active
  FROM mail_addresses a LEFT JOIN mail_domains d ON d.owner_user_id=a.owner_user_id AND d.id=a.domain_id
  WHERE a.owner_user_id=actor.owner ORDER BY a.id LIMIT 101)`;

function projection(t: CollectionTarget,stagedReal=false) {
  const draft = t.entityKind === 'draft';
  const table = draft ? 'workspace_drafts' : t.entityKind === 'message' ? 'workspace_messages' : 'email_messages';
  return `${stagedReal?stagedRealActor:actor}, target AS (${activeTargetSql(t,true)}), current AS (
    SELECT target.*,actor.session,actor.selection,u.email AS profileEmail,u.login_email AS loginEmail,
      (SELECT json_group_array(domain_name) FROM (SELECT domain_name FROM mail_domains
        WHERE owner_user_id=actor.owner AND unknown_recipient_policy='collect' AND catch_all_target='this_worker'
        ORDER BY domain_name LIMIT 101)) AS catchAll,
      ${t.entityKind === 'inbound' ? `CASE WHEN json_valid(r.headers_json) AND length(CAST(r.headers_json AS BLOB))<=65536
        THEN (SELECT json_group_array(json(h.value)) FROM json_each(r.headers_json) h
          WHERE h.type='object' AND lower(json_extract(h.value,'$.name')) IN ('from','reply-to')) END` : "'[]'"} AS evidence,
      ${t.entityKind === 'inbound' ? `CASE WHEN json_valid(r.headers_json) AND length(CAST(r.headers_json AS BLOB))<=65536
        THEN CASE WHEN json_type(r.headers_json)='array' THEN
          (SELECT json_group_array(json(h.value)) FROM json_each(r.headers_json) h
            WHERE h.type='object' AND json_extract(h.value,'$.kind')='${REPLY_AUTHORITY_KIND}') END END` : 'NULL'} AS replyAuthority,
      ${stagedReal?`${lineageForDraftSql('target.entityId','actor.owner')} AS lineagePin,`:''}
      (${directory}) AS directory, r.message_id AS parent,r.in_reply_to AS inReplyTo,r."references" AS refs,
      ${draft ? 'g.generation,r.updated_at AS updatedAt,r.bcc_json AS bcc,r.attachment_revision AS attachmentRevision' :
        'NULL AS generation,NULL AS updatedAt,NULL AS bcc,NULL AS attachmentRevision'},
      (SELECT json_group_array(json_object('id',id,'filename',filename,'size',size,'mime',content_type,
        'key',r2_key,'sha256',sha256,'state',state,'inline',inline,'cid',content_id,'disposition',disposition,
        'created',created_at,'updated',updated_at,'retiring',delete_after,'shared',EXISTS (
          SELECT 1 FROM workspace_attachments x WHERE x.r2_key=f.r2_key AND x.id IS NOT f.id)))
        FROM (SELECT * FROM workspace_attachments WHERE user_id=actor.owner AND message_id=target.entityId
          AND relation_type='${t.entityKind}' AND state<>'delete_pending' ORDER BY created_at,id LIMIT 11) f) AS files
    FROM target CROSS JOIN actor JOIN workspace_users u ON u.id=actor.owner
    JOIN ${table} r ON r.id=target.entityId
    ${draft ? 'JOIN workspace_draft_generations g ON g.draft_id=r.id' : ''}
    WHERE EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (${stagedReal?'56':'48,49,50,51,52,53,54,55,56'}))
      AND length(CAST(coalesce(r."references",'')||coalesce(r.message_id,'')||coalesce(r.in_reply_to,'') AS BLOB))<=8192
      ${draft ? 'AND length(CAST(r.bcc_json AS BLOB))<=16384 AND coalesce(target.htmlBytes,0)=0' : ''})
    SELECT *,json_array('compose-v1',session,generation,entityKind,id,folder,entityVersion,identityVersion,addressId,
      addressEmail,domainId,profileEmail,loginEmail,directory,files,bodyId,objectKey,objectDigest,objectSize,
      textBytes,htmlBytes,objectTime) AS snapshot FROM current
    WHERE json_array_length(catchAll)<=100 AND json_array_length(directory)<=100 AND json_array_length(files)<=10
      AND length(CAST(files||directory AS BLOB))<=98304`;
}

function bindings(a: Actor, t: CollectionTarget) {
  return [...auth(a),t.entityKind === 'inbound' ? t.id.slice(6) : t.id,t.folder,t.addressId,t.domainId];
}
export function compositionRow(db: D1Database, a: Actor, t: CollectionTarget,stagedReal=false) {
  return db.prepare(projection(t,stagedReal)).bind(...bindings(a,t)).first<CompositionRow>();
}
export async function compositionReceipt(db: D1Database, a: Actor, id: string, operation: string) {
  return db.prepare(`${actor} SELECT operation_id AS operationId,request_sha256 AS requestSha256,draft_id AS id,
    updated_at AS updatedAt,body_object_id AS bodyRevision,attachment_revision AS attachmentRevision,expires_at AS expiresAt
    FROM workspace_composition_operations JOIN actor ON owner_user_id=actor.owner
    WHERE operation_id=? AND draft_id=? AND expires_at>${clock}`).bind(...auth(a),operation,id).first<Receipt>();
}

const eligible = `?>${clock} AND NOT EXISTS (SELECT 1 FROM workspace_composition_operations WHERE operation_id=?)
  AND NOT EXISTS (SELECT 1 FROM workspace_composition_operations
    WHERE owner_user_id=? AND expires_at>${clock} LIMIT 1 OFFSET 1023)`;
function matches(row: CompositionRow) {
  return `EXISTS (SELECT 1 FROM (${projection(row)}) WHERE snapshot COLLATE BINARY=?)`;
}
export type Edit = { operationId: string; requestSha256: string; expiresAt: number; time: string; cleanup: string };

export function reserveComposition(db: D1Database, a: Actor, row: CompositionRow, edit: Edit, object: PreparedBodyObject) {
  return db.prepare(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,
    text_bytes,html_bytes,state,created_at,updated_at,delete_after)
    SELECT ?,?,'draft',?,?,?,?,?,0,'delete_pending',?,?,? WHERE ${matches(row)} AND ${eligible}`)
    .bind(object.id,a.userId,row.id,object.key,object.sizeBytes,object.sha256,object.textBytes,edit.time,edit.time,
      edit.cleanup,...bindings(a,row),row.snapshot,edit.expiresAt,edit.operationId,a.userId).run();
}

export function activateCompositionBody(db: D1Database,a: Actor,id: string,edit: Edit,staged: PreparedBodyObject) {
  return [db.prepare(`UPDATE mail_body_objects SET state='active',delete_after=NULL WHERE id=?
    AND owner_user_id=? AND entity_type='draft' AND entity_id=? AND state='delete_pending' AND r2_key=? AND sha256=?
    AND size_bytes=? AND text_bytes=? AND html_bytes=0 AND updated_at=? AND delete_after=?
    AND datetime(delete_after)>datetime('now')`)
    .bind(staged.id,a.userId,id,staged.key,staged.sha256,staged.sizeBytes,staged.textBytes,edit.time,edit.cleanup),
    assertOneDraftChange(db)];
}

// Column names are selected exclusively by the server's typed patch builder.
// Keep omitted columns out of UPDATE, including byte-opaque legacy fields.
export function commitComposition(db: D1Database, a: Actor, row: CompositionRow, edit: Edit,
  changes: DraftChanges, staged: PreparedBodyObject | null) {
  const set = Object.keys(changes).map(k => k+'=?').join(',');
  const batch = [
    db.prepare(`UPDATE workspace_drafts SET ${set},updated_at=?
      WHERE id=? AND user_id=? AND deleted_at IS NULL AND ${matches(row)} AND ${eligible}`)
      .bind(...Object.values(changes),edit.time,row.id,a.userId,...bindings(a,row),row.snapshot,
        edit.expiresAt,edit.operationId,a.userId),
    assertOneDraftChange(db)
  ];
  if (staged) batch.push(...activateCompositionBody(db,a,row.id,edit,staged));
  if (row.bodyId && changes.body_object_id !== undefined) batch.push(
    db.prepare(`UPDATE mail_body_objects SET state='delete_pending',delete_after=?,updated_at=? WHERE id=?
      AND owner_user_id=? AND entity_type='draft' AND entity_id=? AND state='active'
      AND r2_key=? AND sha256=? AND updated_at=? AND delete_after IS NULL`)
      .bind(edit.cleanup,edit.time,row.bodyId,a.userId,row.id,row.objectKey,row.objectDigest,row.objectTime),
    assertOneDraftChange(db));
  batch.push(db.prepare(`DELETE FROM workspace_composition_operations WHERE operation_id IN (
    SELECT operation_id FROM workspace_composition_operations WHERE owner_user_id=? AND expires_at<=${clock}
    ORDER BY expires_at LIMIT 16)`).bind(a.userId),
    db.prepare(`INSERT INTO workspace_composition_operations
      (operation_id,owner_user_id,draft_id,request_sha256,updated_at,body_object_id,attachment_revision,expires_at)
      ${actor} SELECT ?,owner,id,?,updated_at,body_object_id,attachment_revision,? FROM workspace_drafts
      JOIN actor ON owner=user_id WHERE id=? AND deleted_at IS NULL AND updated_at=? AND body_object_id IS ?
      AND attachment_revision=? AND ?>${clock}
      AND length(CAST(to_json||cc_json||reply_to_json||cc||from_name||from_email||to_email AS BLOB))<=16384
      AND length(CAST(bcc_json AS BLOB))<=16384`).bind(...auth(a),edit.operationId,edit.requestSha256,edit.expiresAt,
        row.id,edit.time,changes.body_object_id === undefined ? row.bodyId : changes.body_object_id,
        row.attachmentRevision,edit.expiresAt), assertOneDraftChange(db));
  return db.batch(batch);
}

// Historical Reply reads only the original storage coordinates after a typed
// active source selection. The exact same projection is pinned in both draft
// creation writes (never persist a historical proof or rewrite original mail).
export type HistoricalReplyRow = { key: string; size: number; dedupe: string; recipient: string;
  date: string; headers: string; snapshot: string };
const historicalReply = `SELECT m.raw_key AS key,m.raw_size AS size,m.dedupe_key AS dedupe,
  m."to" AS recipient,m."timestamp" AS date,m.headers_json AS headers,
  json_array(m.id,m.owner_user_id,m.mail_address_id,m.mail_domain_id,m.recipient_status,m.direction,
    m.raw_key,m.raw_size,m.dedupe_key,m.idempotency_key,m."to",m."timestamp",m.headers_json,
    c.dedupe_key,c.storage_id,c.raw_key,c.status,c.created_at,c.updated_at,c.completed_at,c.claim_token) AS snapshot
  FROM email_messages m JOIN workspace_inbound_ingest_claims c
    ON c.dedupe_key=m.dedupe_key AND c.storage_id=m.id AND c.raw_key=m.raw_key
  WHERE m.id=? AND m.owner_user_id=? AND m.direction='inbound' AND m.recipient_status='managed'
    AND m.mail_address_id=? AND m.mail_domain_id=? AND m.idempotency_key=m.dedupe_key
    AND c.status='completed' AND c.completed_at IS NOT NULL
    AND julianday(c.created_at)<=julianday(c.completed_at) AND julianday(c.created_at)<=julianday(c.updated_at)
    AND length(c.created_at) BETWEEN 1 AND 64 AND length(c.updated_at) BETWEEN 1 AND 64
    AND length(c.completed_at) BETWEEN 1 AND 64 AND length(c.claim_token) BETWEEN 1 AND 64
    AND length(CAST(m.raw_key AS BLOB))<=128 AND length(CAST(m.dedupe_key AS BLOB))<=1024
    AND length(CAST(m."to" AS BLOB))<=320 AND length(m."timestamp")<=64
    AND length(CAST(m.headers_json AS BLOB))<=65536 AND m.raw_size BETWEEN 1 AND 26214400
    AND NOT EXISTS (SELECT 1 FROM email_messages x WHERE x.raw_key=m.raw_key AND x.id IS NOT m.id)
    AND NOT EXISTS (SELECT 1 FROM workspace_inbound_ingest_claims x
      WHERE x.raw_key=c.raw_key AND x.dedupe_key IS NOT c.dedupe_key)`;
const historicalBindings = (a: Actor,row: CompositionRow) => [row.entityId,a.userId,row.addressId,row.domainId];
export function historicalReplyRow(db: D1Database,a: Actor,row: CompositionRow) {
  return db.prepare(historicalReply).bind(...historicalBindings(a,row)).first<HistoricalReplyRow>();
}

// PATCH uses the draft generation. Original mail has no equivalent token.
// Also compare every source field outside snapshot that contributes to the
// revision or the derived candidate. Names here are constants, never input.
export function candidateGuard(a: Actor,row: CompositionRow,historical?: HistoricalReplyRow) {
  const fields = ['snapshot','selection','entityId','archivedAt','sentAt','subject','isRead','starred',
    'deliveryStatus','deliveryTime','sender','senderName','recipient','toJson','cc','ccJson','replyJson',
    'objectKind','hasHtml','inlineSource','selectedBody','catchAll','evidence','replyAuthority','parent','inReplyTo','refs'] as const;
  return {
    sql: ` AND EXISTS (SELECT 1 FROM (${projection(row)}) WHERE ${fields.map(k => k+' COLLATE BINARY IS ?').join(' AND ')})`
      + (historical ? ` AND EXISTS (SELECT 1 FROM (${historicalReply}) WHERE snapshot COLLATE BINARY=?)` : ''),
    values: [...bindings(a,row),...fields.map(k => row[k] ?? null),...(historical ? [...historicalBindings(a,row),historical.snapshot] : [])]
  };
}

// Only the attachment reservation itself may advance the draft generation.
// Return that observation inside the reservation batch, never by a later read.
export function draftFileSource(a: Actor,row: CompositionRow) {
  return { sql: `SELECT snapshot,selection FROM (${projection(row)})`,values: bindings(a,row) };
}

// Workerd D1 enforces a maximum expression depth of 100. Keep the exact
// projection in a materialized CTE (at most one selected row), rather than
// letting SQLite flatten its correlated expressions into 50 chained pins.
// Binary conjunction groups preserve binding order and every NULL-safe test.
function balancedAnd(parts:readonly string[]):string {
  if(parts.length===0)return '1=1';
  if(parts.length===1)return parts[0]!;
  const mid=Math.floor(parts.length/2);
  return `(${balancedAnd(parts.slice(0,mid))} AND ${balancedAnd(parts.slice(mid))})`;
}

// The dormant real-send kernel pins all composition fields, not just the
// generation: compare every selected identity, role, body and file coordinate.
export function stagedRealSource(a: Actor,row: CompositionRow) {
  const fields=['snapshot','selection','entityId','entityKind','id','folder','entityVersion','identityVersion',
    'addressId','domainId','addressEmail','profileEmail','loginEmail','directory','files','bodyId','objectKey','objectDigest',
    'objectSize','textBytes','htmlBytes','objectTime','generation','updatedAt','attachmentRevision','bcc','archivedAt',
    'sentAt','subject','isRead','starred','deliveryStatus','deliveryTime','sender','senderName','recipient','toJson','cc',
    'ccJson','replyJson','objectKind','hasHtml','inlineSource','selectedBody','catchAll','evidence','replyAuthority',
    'parent','inReplyTo','refs','lineagePin'] as const;
  return {sql:`EXISTS (WITH real_source AS MATERIALIZED (${projection(row,true)}) SELECT 1 FROM real_source WHERE ${balancedAnd(fields.map(k=>k+' COLLATE BINARY IS ?'))})`,
    args:[...bindings(a,row),...fields.map(k=>(row as unknown as Record<string,unknown>)[k]??null)]};
}
