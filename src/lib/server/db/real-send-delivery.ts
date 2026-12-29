import { auth,stagedRealActor,type Actor } from './organization';
import { realDeliveryStorage as storage,historicalRealDeliveryStorage } from './real-send-storage';

// Dedicated evidence is separate from the immutable 0053 submission result,
// attempt and status. No generic delivery event/receipt row can supply it.
export async function hasHistoricalRealDeliveryStorage(db:D1Database) {
  return !!await db.prepare(`SELECT 1 WHERE ${historicalRealDeliveryStorage}`).first();
}
export async function hasRealDeliveryEvidenceStorage(db:D1Database) {
  return !!await db.prepare(`SELECT 1 WHERE ${storage}`).first();
}

// Caller must already have verified the raw provider signature. No body or
// recipient is accepted here; the fixed event semantics is at least one
// provider-reported recipient delivery for the exact accepted message ID.
export type VerifiedRealDeliveryEvent={ownerUserId:string;providerMessageId:string;svixId:string;
  eventAt:string;bodySha256:string;observedAt:string};
export type RealDeliveryRecord='observed'|'duplicate'|'already_observed'|'unmatched'|'conflict';
type Evidence={ownerUserId:string;providerMessageId:string;svixId:string;eventAt:string;bodySha256:string};
const match=(p:RegExp,v:unknown):v is string=>typeof v==='string'&&p.exec(v)?.[0]===v;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const svix=/^msg_[A-Za-z0-9_-]{1,124}$/u;
const digest=/^[0-9a-f]{64}$/u;
const identifier=/^[A-Za-z0-9:._-]{1,256}$/u;
const iso=(v:unknown):v is string=>{try{return typeof v==='string'&&new Date(v).toISOString()===v;}catch{return false;}};
function valid(e:VerifiedRealDeliveryEvent) {
  return !!e&&match(identifier,e.ownerUserId)&&match(uuid,e.providerMessageId)&&match(svix,e.svixId)&&
    match(digest,e.bodySha256)&&iso(e.eventAt)&&iso(e.observedAt)&&Date.parse(e.eventAt)<=Date.parse(e.observedAt)+300000;
}
async function checkPrior(db:D1Database,e:VerifiedRealDeliveryEvent):Promise<RealDeliveryRecord|null> {
  const exact=await db.prepare(`SELECT owner_user_id AS ownerUserId,provider_message_id AS providerMessageId,
      svix_id AS svixId,event_created_at AS eventAt,event_body_sha256 AS bodySha256
    FROM workspace_real_send_delivery_evidence WHERE svix_id=?`).bind(e.svixId).first<Evidence>();
  if(exact)return exact.ownerUserId===e.ownerUserId&&exact.providerMessageId===e.providerMessageId&&
    exact.eventAt===e.eventAt&&exact.bodySha256===e.bodySha256?'duplicate':'conflict';
  const first=await db.prepare(`SELECT owner_user_id AS ownerUserId,handoff_at AS handoffAt FROM workspace_real_send_delivery_evidence
    WHERE provider_message_id=?`).bind(e.providerMessageId).first<{ownerUserId:string;handoffAt:string}>();
  return first?first.ownerUserId===e.ownerUserId&&Date.parse(e.eventAt)>=Date.parse(first.handoffAt)-300000?'already_observed':'conflict':null;
}

/** At most one evidence row for the accepted provider ID. Unmatched delivery
 * notifications create no durable state or send authority. An uncertain ACK
 * permits read-only recovery; do not repeat the write inside this call. */
export async function appendRealDeliveryEvidence(db:D1Database,e:VerifiedRealDeliveryEvent):Promise<RealDeliveryRecord> {
  if(!valid(e)||!await hasRealDeliveryEvidenceStorage(db))throw Error('Real delivery evidence unavailable.');
  const prior=await checkPrior(db,e);
  if(prior)return prior;
  try {
    // Exact immutable evidence coordinates are selected from the acceptance
    // row, never from the notification. The BEFORE trigger checks the full
    // intent/accepted status and single attempt immediately inside this insert.
    const result=await db.prepare(`INSERT INTO workspace_real_send_delivery_evidence(operation_id,draft_id,owner_user_id,
      provider_message_id,executor_sha256,payload_sha256,handoff_at,accepted_at,svix_id,event_type,event_created_at,event_body_sha256,observed_at)
      SELECT o.operation_id,o.draft_id,o.owner_user_id,o.provider_message_id,o.executor_sha256,o.payload_sha256,
        o.handoff_at,o.observed_at,?,'email.delivered',?,?,? FROM workspace_real_send_results o
      WHERE o.outcome='accepted' AND o.provider_message_id=? AND o.owner_user_id=? AND ${storage}
        AND EXISTS(SELECT 1 FROM workspace_owner w JOIN workspace_users u ON u.id=w.user_id WHERE w.singleton=1 AND u.id=o.owner_user_id)`)
      .bind(e.svixId,e.eventAt,e.bodySha256,e.observedAt,e.providerMessageId,e.ownerUserId).run();
    if(result.success&&result.meta?.changes===1)return 'observed';
    if(result.success&&result.meta?.changes===0)return await checkPrior(db,e)??'unmatched';
  } catch {
    // A duplicate race or a committed insert with lost acknowledgement is
    // recoverable only by reading the existing immutable evidence row.
    const observed=await checkPrior(db,e);
    if(observed)return observed;
    throw Error('Real delivery evidence unavailable.');
  }
  const observed=await checkPrior(db,e);
  if(observed)return observed;
  throw Error('Real delivery evidence unavailable.');
}

export type RealDeliveryEvidencePublic={observed:true;scope:'at-least-one-recipient';eventAt:string;observedAt:string};
/** Internal read-only projection, additionally pinned to the original request
 * and current singleton Owner session. No provider payload or recipient. */
export async function lookupRealDeliveryEvidence(db:D1Database,a:Actor,operationId:string,draftId:string,requestSha256:string) {
  if(!await hasRealDeliveryEvidenceStorage(db))throw Error('Real delivery evidence unavailable.');
  const result=await db.prepare(`${stagedRealActor} SELECT e.event_created_at AS eventAt,e.observed_at AS observedAt
    FROM workspace_real_send_intents r JOIN actor ON actor.owner=r.owner_user_id
    LEFT JOIN workspace_real_send_results o ON o.operation_id=r.operation_id AND o.outcome='accepted'
      AND o.owner_user_id=r.owner_user_id AND o.draft_id=r.draft_id AND o.executor_sha256=r.executor_sha256
      AND o.payload_sha256=r.payload_sha256 AND o.handoff_at=r.handoff_at
    LEFT JOIN workspace_real_send_delivery_evidence e ON e.operation_id=o.operation_id AND e.draft_id=o.draft_id
      AND e.owner_user_id=o.owner_user_id AND e.provider_message_id=o.provider_message_id
      AND e.executor_sha256=o.executor_sha256 AND e.payload_sha256=o.payload_sha256
      AND e.handoff_at=o.handoff_at AND e.accepted_at=o.observed_at
    WHERE r.operation_id=? AND r.draft_id=? AND r.request_sha256=? AND ${storage}`)
    .bind(...auth(a),operationId,draftId,requestSha256).first<{eventAt:string|null;observedAt:string|null}>();
  if(!result)return null;
  return {evidence:result.eventAt&&result.observedAt?{observed:true,scope:'at-least-one-recipient',eventAt:result.eventAt,observedAt:result.observedAt} satisfies RealDeliveryEvidencePublic:null};
}
export async function readRealDeliveryEvidence(db:D1Database,a:Actor,operationId:string,draftId:string,requestSha256:string) {
  return (await lookupRealDeliveryEvidence(db,a,operationId,draftId,requestSha256))?.evidence??null;
}
