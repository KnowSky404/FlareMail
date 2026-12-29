import type { PreparedBodyObject } from '$lib/server/body';
import type { serializeMessageForInsert } from '$lib/server/workspace/shared';
import { transferDraftAttachmentsToMessage } from './attachments';
import { markBodyObjectDeletePending } from './body';
import { draftFileSource, type CompositionRow } from './composition';
import { assertOneDraftChange, deleteDraft } from './drafts';
import { insertMessage } from './messages';
import { actor, stagedRealActor, auth, type Actor } from './organization';

export type SendIntent = {
  operationId: string; requestSha256: string; previewSha256: string; claimedAt: string;
};
type Receipt = SendIntent & {
  outcome: 'unknown'|'stopped'|'accepted'|'rejected'; completedAt: string|null; id: string;
};
export async function hasSendStorage(db: D1Database) {
  const tables = await db.prepare(`SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (51,52)
    AND (SELECT count(*) FROM sqlite_master WHERE type='table'
      AND name IN ('workspace_confirmed_sends','workspace_send_clock'))=2
    AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN
      ('confirmed_no_recreate','confirmed_addresses_insert','confirmed_addresses_update','confirmed_addresses_delete',
      'confirmed_domains_insert','confirmed_domains_update','confirmed_domains_delete'))=7`).first();
  return !!tables && !!await db.prepare('SELECT 1 FROM workspace_send_clock WHERE singleton=1').first();
}

export function sendReceipt(db: D1Database,a: Actor,op: string) {
  return db.prepare(`${actor} SELECT operation_id AS operationId,draft_id AS id,request_sha256 AS requestSha256,
    preview_sha256 AS previewSha256,outcome,claimed_at AS claimedAt,completed_at AS completedAt
    FROM workspace_confirmed_sends JOIN actor ON owner_user_id=actor.owner WHERE operation_id=?
      AND EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (51,52))`)
    .bind(...auth(a),op).first<Receipt>();
}

// The clock includes Reply-To alias and domain changes, even disable/enable ABA.
// Session, health and signature are compared again inside the claim and before handoff.
const identitySql = (stagedReal=false) => `${stagedReal?stagedRealActor:actor}
  SELECT json_array(actor.session,CAST(c.generation AS TEXT),m.id,m.email,m.domain_id,m.signature,
      coalesce(nullif(m.display_name,''),m.local_part),m.updated_at,d.updated_at,d.resend_checked_at) AS pin,
    m.signature FROM actor JOIN mail_addresses m ON m.owner_user_id=actor.owner
    JOIN mail_domains d ON d.owner_user_id=actor.owner AND m.domain_id=d.id
    JOIN workspace_send_clock c ON c.singleton=1
    WHERE EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (${stagedReal?'53,54,55,56':'51,52'}))
      AND m.id=? AND d.id=? AND m.email COLLATE BINARY=? AND m.email COLLATE BINARY=m.local_part||'@'||d.domain_name
      AND coalesce(nullif(m.display_name,''),m.local_part) COLLATE BINARY=?
      AND m.deleted_at IS NULL AND m.lifecycle_status='active' AND m.send_enabled=1 AND d.enabled=1
      AND d.resend_status='verified' AND d.resend_sending_status='enabled'
      AND julianday('now')-julianday(d.resend_checked_at) BETWEEN 0 AND 1
      AND length(CAST(m.signature AS BLOB))<=16384`;
const identity=identitySql();
export const stagedRealIdentitySql=identitySql(true);
export const identityArgs = (a: Actor,r: CompositionRow) => [...auth(a),r.addressId,r.domainId,r.addressEmail,r.senderName];

export function sendIdentity(db: D1Database,a: Actor,r: CompositionRow,stagedReal=false) {
  return db.prepare(stagedReal?stagedRealIdentitySql:identity).bind(...identityArgs(a,r)).first<{ pin: string; signature: string }>();
}

function guard(a: Actor,r: CompositionRow,pin: string,op: string) {
  const source = draftFileSource(a,r);
  return {
    sql: `EXISTS (SELECT 1 FROM (${source.sql}) WHERE snapshot=? AND selection=?)
      AND EXISTS (SELECT 1 FROM (${identity}) WHERE pin=?)
      AND NOT EXISTS (SELECT 1 FROM workspace_confirmed_sends WHERE operation_id=? OR draft_id=?)
      AND NOT EXISTS (SELECT 1 FROM workspace_messages WHERE id=?)
      AND NOT EXISTS (SELECT 1 FROM workspace_attachments WHERE relation_type='draft' AND message_id=? AND user_id<>?)
      AND NOT EXISTS (SELECT 1 FROM workspace_attachments WHERE relation_type='message' AND message_id=?)`,
    args: [...source.values,r.snapshot,r.selection,...identityArgs(a,r),pin,op,r.id,r.id,r.id,a.userId,r.id]
  };
}
export type Staging = { object: PreparedBodyObject; cleanup: string };
// Pending rows belong to the draft until claim. The existing maintenance
// sweep can then retire even a reservation whose conditional R2 put failed.
export function reserveSentBody(db: D1Database,a: Actor,r: CompositionRow,pin: string,intent: SendIntent,stage: Staging) {
  const { object: o,cleanup } = stage, g = guard(a,r,pin,intent.operationId);
  return db.prepare(`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,
    text_bytes,html_bytes,state,created_at,updated_at,delete_after)
    SELECT ?,?,'draft',?,?,?,?,?,0,'delete_pending',?,?,? WHERE ${g.sql}`)
    .bind(o.id,a.userId,r.id,o.key,o.sizeBytes,o.sha256,o.textBytes,intent.claimedAt,intent.claimedAt,cleanup,...g.args).run();
}

type Sent = ReturnType<typeof serializeMessageForInsert>;
export async function claimSend(db: D1Database,a: Actor,r: CompositionRow,pin: string,intent: SendIntent,
  sent: Sent,stage: Staging|null,ids: string[],attempt: D1PreparedStatement[]) {
  const g = guard(a,r,pin,intent.operationId);
  const steps = [
    db.prepare(`INSERT INTO workspace_confirmed_sends(operation_id,draft_id,owner_user_id,request_sha256,
      preview_sha256,outcome,claimed_at) SELECT ?,?,?,?,?,'unknown',? WHERE ${g.sql}`)
      .bind(intent.operationId,r.id,a.userId,intent.requestSha256,intent.previewSha256,intent.claimedAt,...g.args),
    assertOneDraftChange(db)
  ];
  if (stage) {
    const { object: o,cleanup } = stage;
    steps.push(db.prepare(`UPDATE mail_body_objects SET entity_type='workspace_message',state='active',delete_after=NULL WHERE id=?
      AND owner_user_id=? AND entity_type='draft' AND entity_id=? AND state='delete_pending'
      AND r2_key=? AND sha256=? AND size_bytes=? AND text_bytes=? AND html_bytes=0 AND updated_at=?
      AND delete_after=? AND datetime(delete_after)>datetime('now')`)
      .bind(o.id,a.userId,r.id,o.key,o.sha256,o.sizeBytes,o.textBytes,intent.claimedAt,cleanup),assertOneDraftChange(db));
  }
  if (r.bodyId) steps.push(markBodyObjectDeletePending(db,r.bodyId,new Date(Date.now()+86400000).toISOString(),
    intent.claimedAt),assertOneDraftChange(db));
  steps.push(insertMessage(db,sent),assertOneDraftChange(db));
  if (ids.length) steps.push(transferDraftAttachmentsToMessage(db,{
    userId: a.userId,draftId: r.id,messageId: r.id,updatedAt: intent.claimedAt,
    attachmentIds: ids,expectedRevision: r.attachmentRevision!
  }),db.prepare(`INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
    SELECT '__send_file_guard__',0,'' WHERE changes()<>?`).bind(ids.length));
  steps.push(db.prepare(`INSERT INTO mail_message_labels(owner_user_id,label_id,message_kind,message_id,created_at)
    SELECT owner_user_id,label_id,'workspace',message_id,created_at FROM mail_message_labels
    WHERE owner_user_id=? AND message_kind='draft' AND message_id=?`).bind(a.userId,r.id),
    deleteDraft(db,a.userId,r.id),assertOneDraftChange(db),...attempt);
  const results = await db.batch(steps);
  return results.length===steps.length && results[0]?.meta?.changes===1 && results.every(r => r.success);
}

export function canSubmit(db: D1Database,a: Actor,r: CompositionRow,pin: string,intent: SendIntent,s: Sent,stage: Staging|null) {
  const files = JSON.parse(r.files).map((f: Record<string,unknown>) =>
    [f.id,f.filename,f.mime,f.size,f.sha256,f.key,f.created,intent.claimedAt]);
  const o = stage?.object;
  return db.prepare(`SELECT 1 FROM workspace_confirmed_sends i
    JOIN workspace_messages m ON m.id=i.draft_id AND m.user_id=i.owner_user_id
    JOIN workspace_delivery_statuses d ON d.message_id=m.id AND d.user_id=m.user_id
    WHERE i.operation_id=? AND i.owner_user_id=? AND i.draft_id=? AND i.request_sha256=? AND i.outcome='unknown'
      AND d.status='submitting' AND d.attempts=1 AND d.provider='fake' AND d.provider_message_id IS NULL
      AND EXISTS(SELECT 1 FROM workspace_delivery_attempts x WHERE x.message_id=m.id AND x.user_id=i.owner_user_id
        AND x.attempt_number=1 AND x.status='submitting' AND x.idempotency_key=m.idempotency_key AND x.provider='fake')
      AND d.idempotency_key=m.idempotency_key
      AND m.folder='sent' AND m.direction='outbound' AND m.to_email=? AND m.cc=? AND m.deleted_at IS NULL AND m.archived_at IS NULL AND m.idempotency_key=?
      AND m.from_name=? AND m.from_email=? AND m.sender_address_id=? AND m.to_json=? AND m.cc_json=? AND m.bcc_json=?
      AND m.reply_to_json=? AND m.subject=? AND m.body=? AND m.html_body='' AND m.body_object_id IS ?
      AND m.message_id=? AND m.in_reply_to IS ? AND m."references" IS ? AND m.thread_key IS ?
      AND (m.body_object_id IS NULL OR EXISTS(SELECT 1 FROM mail_body_objects b WHERE b.id=m.body_object_id
        AND b.owner_user_id=m.user_id AND b.entity_type='workspace_message' AND b.entity_id=m.id AND b.state='active'
        AND b.delete_after IS NULL AND b.r2_key=? AND b.sha256=? AND b.size_bytes=?))
      AND (SELECT json_group_array(json_array(id,filename,content_type,size,sha256,r2_key,created_at,updated_at))
        FROM (SELECT * FROM workspace_attachments f WHERE relation_type='message' AND message_id=m.id
          AND NOT EXISTS (SELECT 1 FROM workspace_attachments x WHERE x.id<>f.id AND x.r2_key=f.r2_key)
          AND user_id=m.user_id AND state='ready' AND inline=0 AND disposition='attachment' AND content_id IS NULL
          AND delete_after IS NULL ORDER BY created_at,id LIMIT 11))=?
      AND (SELECT count(*) FROM workspace_attachments WHERE relation_type='message' AND message_id=m.id)=?
      AND EXISTS (SELECT 1 FROM (${identity}) WHERE pin=?)`)
    .bind(intent.operationId,a.userId,r.id,intent.requestSha256,s.toEmail,s.cc,s.idempotencyKey,s.fromName,s.fromEmail,s.senderAddressId,
      s.toJson,s.ccJson,s.bccJson,s.replyToJson,s.subject,s.body,s.bodyObjectId,s.messageId,s.inReplyTo,s.references,s.threadKey,
      o?.key??null,o?.sha256??null,o?.sizeBytes??null,JSON.stringify(files),files.length,...identityArgs(a,r),pin).first();
}

export function finishSend(db: D1Database,a: Actor,intent: SendIntent,outcome: Exclude<Receipt['outcome'],'unknown'>,
  time: string,steps: D1PreparedStatement[]) {
  return db.batch([db.prepare(`UPDATE workspace_confirmed_sends SET outcome=?,completed_at=?
    WHERE operation_id=? AND owner_user_id=? AND request_sha256=? AND outcome='unknown'
      AND EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (51,52))`)
    .bind(outcome,time,intent.operationId,a.userId,intent.requestSha256),assertOneDraftChange(db),...steps]);
}
