import { actor,auth,type Actor } from './organization';
import type { Edit } from './composition';

export type DraftLineageKind='manual'|'reply'|'replyAll'|'forward';
export type CreationLineage={kind:'manual'}|{kind:Exclude<DraftLineageKind,'manual'>;
  sourceTargetSha256:string;sourceRevisionSha256:string;candidateSha256:string};
export type DraftCreationMode='legacy'|'lineage';
export const draftLineageStorage=`EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=56)
  AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_draft_lineage')
  AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN (
    'draft_lineage_insert','draft_lineage_update','draft_lineage_delete','draft_lineage_no_recreate',
    'draft_lineage_draft_identity','draft_lineage_no_receipt_replay','draft_lineage_receipt_update'))=7`;
export async function hasDraftLineageStorage(db:D1Database) {
  return !!await db.prepare(`SELECT 1 WHERE ${draftLineageStorage}`).first();
}
export async function creationMode(db:D1Database):Promise<DraftCreationMode|null> {
  const row=await db.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").first<{schema_version:number}>();
  if(row?.schema_version===56)return await hasDraftLineageStorage(db)?'lineage':null;
  return row&&[49,50,51,52,53,54,55].includes(row.schema_version)?'legacy':null;
}

// Reuse inside both reservation and final D1 batch. A live schema change
// cannot silently convert a new typed creation into an unclassified draft.
export function creationModeGuard(mode:DraftCreationMode) {
  return mode==='lineage'?`${draftLineageStorage} AND NOT EXISTS(SELECT 1 FROM workspace_draft_lineage WHERE operation_id=?)`:
    "EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (49,50,51,52,53,54,55))";
}
export function creationModeArgs(mode:DraftCreationMode,operationId:string) {return mode==='lineage'?[operationId]:[];}

/** Same atomic typed creation transaction, directly after the existing
 * transient creation receipt. The BEFORE INSERT trigger independently pins
 * the exact newly created draft/receipt and the immutable origin. */
export function recordDraftLineage(db:D1Database,a:Actor,e:Edit,id:string,lineage:CreationLineage) {
  const source=lineage.kind==='manual'?null:lineage;
  return db.prepare(`${actor} INSERT INTO workspace_draft_lineage(draft_id,owner_user_id,operation_id,request_sha256,kind,
    source_target_sha256,source_revision_sha256,candidate_sha256,created_at)
    SELECT ?,owner,?,?,?,?,?,?,? FROM actor WHERE ${draftLineageStorage}`)
    .bind(...auth(a),id,e.operationId,e.requestSha256,lineage.kind,source?.sourceTargetSha256??null,
      source?.sourceRevisionSha256??null,source?.candidateSha256??null,e.time);
}

/** Returns null for unavailable scope, {kind:null} for a current older draft.
 * Read only the minimal classifier; source digests are never exposed. */
export function scopedDraftLineage(db:D1Database,a:Actor,draftId:string) {
  return db.prepare(`${actor} SELECT l.kind FROM actor JOIN workspace_drafts d ON d.user_id=actor.owner
    LEFT JOIN workspace_draft_lineage l ON l.draft_id=d.id AND l.owner_user_id=actor.owner
    WHERE d.id=? AND d.deleted_at IS NULL AND ${draftLineageStorage}`)
    .bind(...auth(a),draftId).first<{kind:DraftLineageKind|null}>();
}
export function durableDraftCreation(db:D1Database,a:Actor,operationId:string) {
  return db.prepare(`${actor} SELECT l.draft_id AS id,l.operation_id AS operationId,l.request_sha256 AS requestSha256,l.kind,
    CASE WHEN EXISTS(SELECT 1 FROM workspace_drafts d WHERE d.id=l.draft_id AND d.user_id=l.owner_user_id AND d.deleted_at IS NULL)
      THEN 'active' ELSE 'not-active' END AS draftAvailability
    FROM actor JOIN workspace_draft_lineage l ON l.owner_user_id=actor.owner
    WHERE l.operation_id=? AND ${draftLineageStorage}`)
    .bind(...auth(a),operationId).first<{id:string;operationId:string;requestSha256:string;kind:DraftLineageKind;draftAvailability:'active'|'not-active'}>();
}

// Legacy draft edit compatibility: a typed draft keeps its server-generated
// RFC headers; absent lineage on <=55 requires no new table read at all.
export async function hasProtectedDraftLineage(db:D1Database,owner:string,draftId:string) {
  const row=await db.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").first<{schema_version:number}>();
  if(!row||(Number.isInteger(row.schema_version)&&row.schema_version<56))return false;
  if(row?.schema_version!==56||!await hasDraftLineageStorage(db))throw Error('Draft lineage policy unavailable.');
  return !!await db.prepare(`SELECT 1 FROM workspace_draft_lineage WHERE owner_user_id=? AND draft_id=? AND ${draftLineageStorage}`)
    .bind(owner,draftId).first();
}

// Exact server-only pin, reused in current draft selection and the post-consume
// Sent CAS. Immutable origin is not authority to send: all present payload,
// recipients, identity, files and user confirmation remain independently pinned.
export const lineagePinSql="json_array('draft-lineage-pin-v1',l.owner_user_id,l.draft_id,l.kind,l.operation_id,l.request_sha256,l.source_target_sha256,l.source_revision_sha256,l.candidate_sha256,l.created_at)";
export const lineageForDraftSql=(draftId:string,owner:string)=>`(SELECT ${lineagePinSql} FROM workspace_draft_lineage l WHERE l.draft_id=${draftId} AND l.owner_user_id=${owner})`;

const uuid4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const operation=/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const sha256=/^[0-9a-f]{64}$/u;
const exact=(p:RegExp,v:unknown):v is string=>typeof v==='string'&&p.exec(v)?.[0]===v;
export function realDraftLineageKind(pin:unknown,owner:string,draftId:string):Exclude<DraftLineageKind,'replyAll'>|null {
  if(typeof pin!=='string'||pin.length>2048||!exact(uuid4,draftId))return null;
  try {
    const v:unknown=JSON.parse(pin);
    if(!Array.isArray(v)||v.length!==10||v[0]!=='draft-lineage-pin-v1'||v[1]!==owner||v[2]!==draftId||
      !exact(operation,v[4])||!exact(sha256,v[5])||typeof v[9]!=='string'||new Date(v[9]).toISOString()!==v[9])return null;
    const kind=v[3];
    if(kind==='manual')return v.slice(6,9).every(x=>x===null)?kind:null;
    if(kind!=='reply'&&kind!=='forward')return null;
    return v.slice(6,9).every(x=>exact(sha256,x))?kind:null;
  }catch{return null;}
}
