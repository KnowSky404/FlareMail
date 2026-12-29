import type { PreparedBodyObject } from '$lib/server/body';
import { activateCompositionBody, candidateGuard, type CompositionRow, type Edit, type HistoricalReplyRow } from './composition';
import { assertOneDraftChange } from './drafts';
import { actor, auth, type Actor } from './organization';
import { creationModeGuard,creationModeArgs,recordDraftLineage,type CreationLineage,type DraftCreationMode } from './draft-lineage';

export type Sender = { addressId: string; domainId: string; email: string; name: string; snapshot: string };
export type Original = { row: CompositionRow; inReplyTo: string | null; references: string | null; historical?: HistoricalReplyRow };
function guard(a: Actor,source?: Original) {
  return source ? candidateGuard(a,source.row,source.historical) : { sql: '',values: [] };
}
type Draft = { id: string; subject: string; body: string; toEmail: string; cc: string;
  toJson: string; ccJson: string; bccJson: string };
type Confirmation = { operationId: string; requestSha256: string; id: string;
  updatedAt: string; bodyRevision: string | null; expiresAt: number };

export function hasCreateStorage(db: D1Database) {
  return db.prepare(`SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (49,50,51,52,53,54,55,56)
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_draft_create_operations')
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_draft_create_owner')`).first();
}

const clock = "CAST(strftime('%s','now') AS INTEGER)";
const senders = `${actor}
  SELECT a.id AS addressId,d.id AS domainId,a.email,coalesce(nullif(a.display_name,''),a.local_part) AS name,
    json_array('draft-create-v1',actor.session,a.id,a.email,a.display_name,a.local_part,a.created_at,a.updated_at,
      d.id,d.domain_name,d.created_at,d.updated_at) AS snapshot
  FROM actor JOIN mail_addresses a ON a.owner_user_id=actor.owner
  JOIN mail_domains d ON d.id=a.domain_id AND d.owner_user_id=actor.owner
  WHERE a.lifecycle_status='active' AND a.deleted_at IS NULL AND a.send_enabled=1 AND d.enabled=1
    AND a.email COLLATE BINARY=(a.local_part||'@'||d.domain_name)
    AND length(trim(a.updated_at))>0 AND length(trim(d.updated_at))>0
    AND length(CAST(a.id||d.id||a.email||coalesce(a.display_name,'')||a.created_at||a.updated_at||
      d.created_at||d.updated_at AS BLOB))<=2048
    AND EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (49,50,51,52,53,54,55,56))
    AND NOT EXISTS (SELECT 1 FROM mail_addresses WHERE owner_user_id=actor.owner LIMIT 1 OFFSET 100)`;

export async function createSenders(db: D1Database,a: Actor) {
  return db.prepare(senders+' ORDER BY a.id LIMIT 100').bind(...auth(a)).all<Sender>();
}

export async function creationReceipt(db: D1Database,a: Actor,operation: string) {
  return db.prepare(`${actor} SELECT operation_id AS operationId,request_sha256 AS requestSha256,draft_id AS id,
    updated_at AS updatedAt,body_object_id AS bodyRevision,expires_at AS expiresAt
    FROM workspace_draft_create_operations JOIN actor ON owner_user_id=actor.owner
    WHERE operation_id=? AND expires_at>${clock}`).bind(...auth(a),operation).first<Confirmation>();
}

// Compare the selected server row again in each write, including session validity.
// A global operation key prevents a different Owner from claiming a prior request.
const allowed = `EXISTS (SELECT 1 FROM (${senders}) WHERE snapshot COLLATE BINARY=?)
  AND ?>${clock} AND NOT EXISTS (SELECT 1 FROM workspace_draft_create_operations WHERE operation_id=?)
  AND NOT EXISTS (SELECT 1 FROM workspace_draft_create_operations
    WHERE owner_user_id=? AND expires_at>${clock} LIMIT 1 OFFSET 1023)`;
const pins = (a: Actor,s: Sender,e: Edit) => [...auth(a),s.snapshot,e.expiresAt,e.operationId,a.userId];

export function reserveCreation(db: D1Database,a: Actor,s: Sender,e: Edit,id: string,o: PreparedBodyObject,mode:DraftCreationMode,source?: Original) {
  const check = guard(a,source);
  return db.prepare(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,
    text_bytes,html_bytes,state,created_at,updated_at,delete_after)
    SELECT ?,?,'draft',?,?,?,?,?,0,'delete_pending',?,?,? WHERE (${allowed}) AND (${creationModeGuard(mode)})${check.sql}`)
    .bind(o.id,a.userId,id,o.key,o.sizeBytes,o.sha256,o.textBytes,e.time,e.time,e.cleanup,...pins(a,s,e),...creationModeArgs(mode,e.operationId),...check.values).run();
}

export function commitCreation(db: D1Database,a: Actor,s: Sender,e: Edit,d: Draft,o: PreparedBodyObject | null,mode:DraftCreationMode,lineage:CreationLineage,source?: Original) {
  const check = guard(a,source);
  const batch = [
    db.prepare(`INSERT INTO workspace_drafts(id,user_id,to_email,cc,to_json,cc_json,bcc_json,subject,body,
      body_object_id,idempotency_key,sender_address_id,from_name,from_email,created_at,updated_at,in_reply_to,"references",thread_key)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (${allowed}) AND (${creationModeGuard(mode)})${check.sql}`)
      .bind(d.id,a.userId,d.toEmail,d.cc,d.toJson,d.ccJson,d.bccJson,d.subject,d.body,o?.id ?? null,
        'flaremail:draft:'+d.id,s.addressId,s.name,s.email,e.time,e.time,
        source?.inReplyTo ?? null,source?.references ?? null,source?.references ?? source?.inReplyTo ?? null,...pins(a,s,e),...creationModeArgs(mode,e.operationId),...check.values),
    assertOneDraftChange(db)
  ];
  if (o) batch.push(...activateCompositionBody(db,a,d.id,e,o));
  batch.push(
    db.prepare(`DELETE FROM workspace_draft_create_operations WHERE operation_id IN (
      SELECT operation_id FROM workspace_draft_create_operations WHERE owner_user_id=? AND expires_at<=${clock}
      ORDER BY expires_at LIMIT 16)`).bind(a.userId),
    db.prepare(`INSERT INTO workspace_draft_create_operations
      (operation_id,owner_user_id,draft_id,request_sha256,updated_at,body_object_id,expires_at)
      ${actor} SELECT ?,owner,r.id,?,r.updated_at,r.body_object_id,? FROM workspace_drafts r
      JOIN actor ON owner=r.user_id JOIN workspace_draft_generations g ON g.draft_id=r.id
      JOIN workspace_search_documents doc ON doc.user_id=owner AND doc.entity_kind='draft'
        AND doc.entity_id=r.id AND doc.mail_address_id=r.sender_address_id
      WHERE r.id=? AND r.deleted_at IS NULL AND r.updated_at=? AND r.body_object_id IS ?
        AND r.attachment_revision=0 AND ?>${clock}`)
      .bind(...auth(a),e.operationId,e.requestSha256,e.expiresAt,d.id,e.time,o?.id ?? null,e.expiresAt),
    assertOneDraftChange(db));
  if(mode==='lineage')batch.push(recordDraftLineage(db,a,e,d.id,lineage),assertOneDraftChange(db));
  return db.batch(batch);
}
