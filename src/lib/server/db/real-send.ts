import type { ConfirmedResendResult } from '$lib/server/outbound/confirmed-resend';
import type { serializeMessageForInsert } from '$lib/server/workspace/shared';
import { type CompositionRow,stagedRealSource } from './composition';
import { type Actor,auth,stagedRealActor } from './organization';
import { identityArgs,stagedRealIdentitySql,type Staging } from './confirmed-send';
import { assertOneDraftChange,deleteDraft } from './drafts';
import { markBodyObjectDeletePending } from './body';
import { insertMessage } from './messages';
import { transferDraftAttachmentsToMessage } from './attachments';

export type RealIntent = {
  operationId:string; requestSha256:string; previewSha256:string; payloadSha256:string;
  sourceRevision:string; identityRevision:string; objectPinsSha256:string; executorSha256:string; claimedAt:string;
};
export type RealReceipt = Omit<RealIntent,'claimedAt'|'executorSha256'> & {id:string;ownerUserId:string;outcome:ConfirmedResendResult['outcome'];reservedAt:string;claimedAt:string|null;handoffAt:string|null;observedAt:string|null;reason:string|null;remoteStatus:number|null;providerMessageId:string|null};
type Sent=ReturnType<typeof serializeMessageForInsert>;

// Keep this predicate identical at capability check and inside every write
// boundary; dropping an essential trigger or changing schema cannot race a
// previously observed capability into authorizing a new claim or handoff.
export const realStorage=`EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (53,54))
  AND (SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN
    ('workspace_real_send_intents','workspace_send_clock','workspace_confirmed_sends',
    'workspace_composition_operations','workspace_draft_generations','workspace_real_send_results'))=6
  AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN
    ('real_send_no_recreate','real_send_no_rename_to_consumed','real_send_no_replace','real_send_no_delete',
    'real_send_one_handoff','real_send_single_attempt','real_send_attempt_identity','real_send_single_attempt_delete',
    'real_send_single_status_insert','real_send_single_status','real_send_single_status_delete',
    'real_send_reserved_draft_update','real_send_reserved_draft_delete','real_send_reserved_file_insert','real_send_reserved_file_update',
    'real_send_reserved_file_delete','real_send_reserved_body_insert','real_send_reserved_body_update','real_send_reserved_body_delete',
    'confirmed_no_recreate','confirmed_addresses_insert','confirmed_addresses_update','confirmed_addresses_delete',
    'confirmed_domains_insert','confirmed_domains_update','confirmed_domains_delete',
    'composition_draft_insert','composition_draft_update','composition_draft_delete',
    'composition_attachment_insert','composition_attachment_update','composition_attachment_delete',
    'real_send_result_insert','real_send_result_update','real_send_result_delete','real_send_result_project',
    'real_send_legacy_receipt_insert','real_send_legacy_receipt_update','real_send_legacy_receipt_delete'))=39
  AND EXISTS(SELECT 1 FROM workspace_send_clock WHERE singleton=1)`;
const submissionStorage=`${realStorage} AND EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=53)`;
export async function hasRealSubmissionStorage(db:D1Database) {
  return !!await db.prepare(`SELECT 1 WHERE ${submissionStorage}`).first();
}
export async function hasStagedRealSendStorage(db:D1Database) {
  // This is NOT normal runtime capability support.
  return !!await db.prepare(`SELECT 1 WHERE ${realStorage}`).first();
}
export function hasRealReservationForDraft(db:D1Database,a:Actor,draftId:string) {
  return db.prepare(`${stagedRealActor} SELECT 1 FROM workspace_real_send_intents JOIN actor ON owner_user_id=actor.owner WHERE draft_id=?`)
    .bind(...auth(a),draftId).first();
}

export function realReceipt(db:D1Database,a:Actor,operationId:string) {
  return db.prepare(`${stagedRealActor}
    SELECT r.operation_id AS operationId,r.draft_id AS id,r.owner_user_id AS ownerUserId,r.request_sha256 AS requestSha256,
      r.preview_sha256 AS previewSha256,r.payload_sha256 AS payloadSha256,r.source_revision AS sourceRevision,
      r.identity_revision AS identityRevision,r.object_pins_sha256 AS objectPinsSha256,
      COALESCE(o.outcome,r.outcome) AS outcome,r.reserved_at AS reservedAt,r.claimed_at AS claimedAt,r.handoff_at AS handoffAt,
      o.observed_at AS observedAt,o.reason,o.remote_status AS remoteStatus,o.provider_message_id AS providerMessageId
    FROM workspace_real_send_intents r JOIN actor ON r.owner_user_id=actor.owner
      LEFT JOIN workspace_real_send_results o ON o.operation_id=r.operation_id AND o.draft_id=r.draft_id
        AND o.owner_user_id=r.owner_user_id AND o.executor_sha256=r.executor_sha256
        AND o.payload_sha256=r.payload_sha256 AND o.handoff_at=r.handoff_at
    WHERE r.operation_id=?`)
    .bind(...auth(a),operationId).first<RealReceipt>();
}

function guard(a:Actor,r:CompositionRow,pin:string,intent:RealIntent,phase:'reserve'|'stage'|'claim'='reserve') {
  const source=stagedRealSource(a,r);
  const ledger=intentPins(a,r,intent);
  // A claim's outer UPDATE already pins the identical immutable intent and
  // null claimed/handoff state. Do not bind the same 11 values twice.
  const intentGuard=phase==='stage'?
    `EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE ${ledger.sql} AND claimed_at IS NULL AND handoff_at IS NULL)`:
    phase==='reserve'?'NOT EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE operation_id=? OR draft_id=?)':'1=1';
  // Correlate all absence/ownership predicates to just two bound coordinates.
  // D1 limits every statement (including individual batch statements) to 100
  // bound parameters; no exact source/identity/intent check is discarded.
  return {sql:`${submissionStorage} AND ${source.sql} AND EXISTS (WITH real_identity AS MATERIALIZED (${stagedRealIdentitySql}) SELECT 1 FROM real_identity WHERE pin COLLATE BINARY=?)
    AND ${intentGuard}
    AND EXISTS(SELECT 1 FROM (SELECT ? AS draftId,? AS owner) p
      WHERE NOT EXISTS(SELECT 1 FROM workspace_confirmed_sends WHERE draft_id=p.draftId)
      AND NOT EXISTS(SELECT 1 FROM workspace_messages WHERE id=p.draftId)
      AND NOT EXISTS(SELECT 1 FROM workspace_delivery_statuses WHERE message_id=p.draftId)
      AND NOT EXISTS(SELECT 1 FROM workspace_delivery_attempts WHERE message_id=p.draftId)
      AND NOT EXISTS(SELECT 1 FROM workspace_attachments WHERE relation_type='draft' AND message_id=p.draftId AND user_id<>p.owner)
      AND NOT EXISTS(SELECT 1 FROM workspace_attachments WHERE relation_type='message' AND message_id=p.draftId)
      AND NOT EXISTS(SELECT 1 FROM workspace_draft_file_operations WHERE owner_user_id=p.owner AND draft_id=p.draftId AND updated_at IS NULL
        AND expires_at>CAST(strftime('%s','now') AS INTEGER)))`,
    args:[...source.args,...identityArgs(a,r),pin,...(phase==='stage'?ledger.args:phase==='reserve'?[intent.operationId,r.id]:[]),r.id,a.userId]};
}

// Reserve a permanent immutable intent BEFORE attempting any consumption.
// Only a positively acknowledged fresh insert allows the original request to
// proceed to the claim. A lost/failed claim cannot be reclaimed from a read.
export function reserveRealIntent(db:D1Database,a:Actor,r:CompositionRow,pin:string,intent:RealIntent) {
  const g=guard(a,r,pin,intent);
  return db.prepare(`INSERT INTO workspace_real_send_intents(operation_id,draft_id,owner_user_id,request_sha256,
    preview_sha256,payload_sha256,source_revision,identity_revision,object_pins_sha256,executor_sha256,outcome,reserved_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,'unknown',? WHERE ${g.sql}`)
    .bind(intent.operationId,r.id,a.userId,intent.requestSha256,intent.previewSha256,intent.payloadSha256,
      intent.sourceRevision,intent.identityRevision,intent.objectPinsSha256,intent.executorSha256,intent.claimedAt,...g.args).run();
}

export function reserveRealSentBody(db:D1Database,a:Actor,r:CompositionRow,pin:string,intent:RealIntent,stage:Staging) {
  const {object:o,cleanup}=stage,g=guard(a,r,pin,intent,'stage');
  return db.prepare(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,
    text_bytes,html_bytes,state,created_at,updated_at,delete_after)
    SELECT ?,?,'draft',?,?,?,?,?,0,'delete_pending',?,?,? WHERE ${g.sql}`)
    .bind(o.id,a.userId,r.id,o.key,o.sizeBytes,o.sha256,o.textBytes,intent.claimedAt,intent.claimedAt,cleanup,...g.args).run();
}

// The permanent claim, sent copy (unknown/submitting), attempt #1, body
// activation, ordered ready attachments and consumed draft succeed together.
// Nothing here contacts a provider or reports acceptance.
export async function claimRealSend(db:D1Database,a:Actor,r:CompositionRow,pin:string,intent:RealIntent,
  sent:Sent,stage:Staging|null,ids:string[],attempt:D1PreparedStatement[]) {
  const g=guard(a,r,pin,intent,'claim'),ledger=intentPins(a,r,intent);
  const statements=[
    db.prepare(`UPDATE workspace_real_send_intents SET claimed_at=? WHERE ${ledger.sql}
      AND claimed_at IS NULL AND handoff_at IS NULL AND ${g.sql}`)
      .bind(intent.claimedAt,...ledger.args,...g.args),assertOneDraftChange(db)
  ];
  if(stage){
    const {object:o,cleanup}=stage;
    statements.push(db.prepare(`UPDATE mail_body_objects SET entity_type='workspace_message',state='active',delete_after=NULL
      WHERE id=? AND owner_user_id=? AND entity_type='draft' AND entity_id=? AND state='delete_pending'
      AND r2_key=? AND sha256=? AND size_bytes=? AND text_bytes=? AND html_bytes=0 AND updated_at=?
      AND delete_after=? AND datetime(delete_after)>datetime('now')`)
      .bind(o.id,a.userId,r.id,o.key,o.sha256,o.sizeBytes,o.textBytes,intent.claimedAt,cleanup),assertOneDraftChange(db));
  }
  if(r.bodyId) statements.push(markBodyObjectDeletePending(db,r.bodyId,new Date(Date.now()+86400000).toISOString(),
    intent.claimedAt),assertOneDraftChange(db));
  statements.push(insertMessage(db,sent),assertOneDraftChange(db));
  if(ids.length) statements.push(transferDraftAttachmentsToMessage(db,{userId:a.userId,draftId:r.id,messageId:r.id,
    updatedAt:intent.claimedAt,attachmentIds:ids,expectedRevision:r.attachmentRevision!}),
    db.prepare(`INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
      SELECT '__real_send_file_guard__',0,'' WHERE changes()<>?`).bind(ids.length));
  statements.push(db.prepare(`INSERT INTO mail_message_labels(owner_user_id,label_id,message_kind,message_id,created_at)
    SELECT owner_user_id,label_id,'workspace',message_id,created_at FROM mail_message_labels
    WHERE owner_user_id=? AND message_kind='draft' AND message_id=?`).bind(a.userId,r.id),
    deleteDraft(db,a.userId,r.id),assertOneDraftChange(db));
  // Attempt insert depends on changes() of the immediately preceding status insert.
  statements.push(...attempt,assertOneDraftChange(db));
  const results=await db.batch(statements);
  return results.length===statements.length && results[0]?.meta?.changes===1 && results.every(x=>x.success);
}

// All exact post-claim Sent, delivery, body, file and identity pins are
// observed in the SAME query as the compare-and-set for handoff.
function sentGuard(a:Actor,r:CompositionRow,pin:string,intent:RealIntent,s:Sent,stage:Staging|null) {
  const files=JSON.parse(r.files).map((f:Record<string,unknown>)=>
    [f.id,f.filename,f.mime,f.size,f.sha256,f.key,f.created,intent.claimedAt]);
  const o=stage?.object;
  // Group the exact predicate families, including the strict post-claim
  // Sent/attempt/file pins, to stay within Workerd D1's depth-100 limit.
  // Materialized identity prevents flattening a correlated projection into
  // this already bounded comparison; all pins still participate atomically.
  return {sql:`${submissionStorage} AND EXISTS(SELECT 1 FROM workspace_messages m
    JOIN workspace_delivery_statuses d ON d.message_id=m.id AND d.user_id=m.user_id
    WHERE (
      (m.id=? AND m.user_id=? AND d.status='submitting' AND d.attempts=1 AND d.provider='resend'
        AND d.provider_message_id IS NULL AND d.submitted_at IS NULL AND d.sent_at IS NULL AND d.delivered_at IS NULL)
      AND (EXISTS(SELECT 1 FROM workspace_delivery_attempts x WHERE x.message_id=m.id AND x.user_id=m.user_id
        AND x.attempt_number=1 AND x.status='submitting' AND x.idempotency_key=m.idempotency_key
        AND x.provider='resend' AND x.provider_message_id IS NULL AND x.completed_at IS NULL)
        AND (SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=m.id)=1
        AND NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM workspace_drafts WHERE id=m.id))
      AND (d.idempotency_key=m.idempotency_key AND m.folder='sent' AND m.direction='outbound'
        AND m.deleted_at IS NULL AND m.archived_at IS NULL AND m.idempotency_key=?)
    ) AND (
      (m.to_email=? AND m.cc=? AND m.from_name=? AND m.from_email=? AND m.sender_address_id=?)
      AND (m.to_json=? AND m.cc_json=? AND m.bcc_json=? AND m.reply_to_json=? AND m.subject=? AND m.body=?)
      AND (m.html_body='' AND m.body_object_id IS ? AND m.message_id=? AND m.in_reply_to IS ?
        AND m."references" IS ? AND m.thread_key IS ?)
    ) AND (
      (m.body_object_id IS NULL OR EXISTS(SELECT 1 FROM mail_body_objects b WHERE b.id=m.body_object_id
        AND b.owner_user_id=m.user_id AND b.entity_type='workspace_message' AND b.entity_id=m.id AND b.state='active'
        AND b.delete_after IS NULL AND b.r2_key=? AND b.sha256=? AND b.size_bytes=? AND b.text_bytes=? AND b.html_bytes=0))
      AND ((SELECT json_group_array(json_array(id,filename,content_type,size,sha256,r2_key,created_at,updated_at))
        FROM (SELECT * FROM workspace_attachments f WHERE relation_type='message' AND message_id=m.id
          AND NOT EXISTS(SELECT 1 FROM workspace_attachments x WHERE x.id<>f.id AND x.r2_key=f.r2_key)
          AND user_id=m.user_id AND state='ready' AND inline=0 AND disposition='attachment' AND content_id IS NULL
          AND delete_after IS NULL ORDER BY created_at,id LIMIT 11))=?
        AND (SELECT count(*) FROM workspace_attachments WHERE relation_type='message' AND message_id=m.id)=?)
    )) AND EXISTS(WITH real_identity AS MATERIALIZED (${stagedRealIdentitySql}) SELECT 1 FROM real_identity WHERE pin COLLATE BINARY=?)`,
    args:[r.id,a.userId,s.idempotencyKey,s.toEmail,s.cc,s.fromName,s.fromEmail,s.senderAddressId,s.toJson,s.ccJson,s.bccJson,
      s.replyToJson,s.subject,s.body,s.bodyObjectId,s.messageId,s.inReplyTo,s.references,s.threadKey,o?.key??null,o?.sha256??null,
      o?.sizeBytes??null,o?.textBytes??null,JSON.stringify(files),files.length,...identityArgs(a,r),pin]};
}
function intentPins(a:Actor,r:CompositionRow,i:RealIntent) {
  return {sql:`operation_id=? AND draft_id=? AND owner_user_id=? AND request_sha256=? AND preview_sha256=?
    AND payload_sha256=? AND source_revision=? AND identity_revision=? AND object_pins_sha256=? AND executor_sha256=? AND reserved_at=? AND outcome='unknown'`,
    args:[i.operationId,r.id,a.userId,i.requestSha256,i.previewSha256,i.payloadSha256,i.sourceRevision,i.identityRevision,
      i.objectPinsSha256,i.executorSha256,i.claimedAt]};
}
export function claimRealHandoff(db:D1Database,a:Actor,r:CompositionRow,pin:string,i:RealIntent,s:Sent,stage:Staging|null,time:string) {
  const g=sentGuard(a,r,pin,i,s,stage),intent=intentPins(a,r,i);
  return db.prepare(`UPDATE workspace_real_send_intents SET handoff_at=? WHERE ${intent.sql} AND claimed_at=reserved_at AND handoff_at IS NULL AND ${g.sql}`)
    .bind(time,...intent.args,...g.args).run();
}
export function verifyRealHandoff(db:D1Database,a:Actor,r:CompositionRow,pin:string,i:RealIntent,s:Sent,stage:Staging|null,time:string) {
  const g=sentGuard(a,r,pin,i,s,stage),intent=intentPins(a,r,i);
  return db.prepare(`SELECT 1 FROM workspace_real_send_intents WHERE ${intent.sql} AND claimed_at=reserved_at AND handoff_at=? AND ${g.sql}`)
    .bind(...intent.args,time,...g.args).first();
}


/** Only called by the original live orchestrator after its handoff CAS.
 * No fresh session check: revocation during a provider call must not erase
 * the already-authorized result. The immutable intent, original owner,
 * executor, payload and exact handoff presence gate this one append. The
 * database trigger validates & projects prior status/attempt atomically. */
export function recordRealObservation(db:D1Database,a:Actor,r:CompositionRow,i:RealIntent,handoffAt:string,
  result:ConfirmedResendResult,observedAt:string) {
  const ledger=intentPins(a,r,i);
  return db.prepare(`INSERT INTO workspace_real_send_results(operation_id,draft_id,owner_user_id,executor_sha256,
    payload_sha256,handoff_at,observed_at,outcome,reason,remote_status,provider_message_id)
    SELECT operation_id,draft_id,owner_user_id,executor_sha256,payload_sha256,handoff_at,?,?,?,?,?
    FROM workspace_real_send_intents WHERE ${ledger.sql}
      AND claimed_at=reserved_at AND handoff_at=? AND ${realStorage}
      AND NOT EXISTS(SELECT 1 FROM workspace_real_send_results WHERE operation_id=workspace_real_send_intents.operation_id)`)
    .bind(observedAt,result.outcome,'reason'in result?result.reason:null,'remoteStatus'in result?result.remoteStatus:null,
      result.outcome==='accepted'?result.providerMessageId:null,...ledger.args,handoffAt).run();
}
