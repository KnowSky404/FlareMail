import { requireUnreservedDraft } from './draft-reservation';
import { hasProtectedDraftLineage } from '$lib/server/db/draft-lineage';
import { parseAddressJson } from '$lib/domain/mail';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { getMailboxMetrics } from '$lib/server/db/mailbox';
import { findBodyObject, insertBodyObject, markBodyObjectDeletePending } from '$lib/server/db/body';
import { prepareBodyObject, projectBody, putBodyObject, readBodyObject } from '$lib/server/body';
import { findOwnedDraft, insertDraft, assertOneDraftChange, draftGuardFailed, updateDraftIfVersion } from '$lib/server/db/drafts';
import { createDraftMessage, mapDraftRow, serializeDraftForInsert, type ComposeInput, type WorkspaceContext } from '$lib/server/workspace/shared';
import { draftReceipt, draftOutcomeUnknown, nextDraftTime, validateDraftVersion } from './draft-version';
import { draftAttachmentsQuery, type StoredAttachmentRow } from '$lib/server/db/attachments';
import { visibleAttachments } from '$lib/server/workspace/attachment';
import { sanitizeComposeInput } from '$lib/server/workspace/compose-body';
import { getManagedMailAddress } from '$lib/server/db/mail-identities';
import { ApiError } from '$lib/server/http/api';

export class DraftConflictError extends Error {
  readonly code = 'DRAFT_CONFLICT';
  constructor(readonly current: ReturnType<typeof createDraftMessage>) {
    super('服务器版本已更新。');
    this.name = 'DraftConflictError';
  }
}

export class DraftNotFoundError extends Error {
  readonly code = 'DRAFT_NOT_FOUND';
  constructor() {
    super('草稿不存在或已被删除。');
    this.name = 'DraftNotFoundError';
  }
}

export class DraftBodyReloadRequiredError extends Error {
  readonly code = 'DRAFT_BODY_RELOAD_REQUIRED';
  constructor() {
    super('草稿正文已分层存储，请重新载入完整正文后再编辑。');
    this.name = 'DraftBodyReloadRequiredError';
  }
}

export async function saveWorkspaceDraft(env: CloudflareEnv | undefined, session: WorkspaceContext, input: ComposeInput, typed = false) {
  if (session.storage !== 'd1' || !env?.DB) throw new Error('工作区存储未配置，无法保存草稿。');
  validateDraftVersion(input, typed);
  const normalizedInput = sanitizeComposeInput(input);
  if(normalizedInput.draftId)await requireUnreservedDraft(env.DB,session.userId,normalizedInput.draftId);
  const requestedId = normalizedInput.saveAsCopy ? undefined : normalizedInput.draftId;
  const currentRow = requestedId ? await findOwnedDraft(env.DB, session.userId, requestedId, { activeOnly: true }) : null;
  if (requestedId && !currentRow) throw new DraftNotFoundError();
  let protectedOrigin=false;
  if(currentRow){
    try{protectedOrigin=await hasProtectedDraftLineage(env.DB,session.userId,currentRow.id);}
    catch{throw new ApiError(503,'DRAFT_LINEAGE_UNAVAILABLE','草稿来源暂时无法确认，请稍后重新读取。',undefined,undefined,false);}
  }
  const protectedThread=protectedOrigin&&currentRow?{
    messageId:currentRow.message_id??null,inReplyTo:currentRow.in_reply_to??null,references:currentRow.references??null
  }:null;
  if(protectedThread&&Object.entries(protectedThread).some(([field,value])=>{
    const supplied=normalizedInput[field as keyof typeof protectedThread];
    return supplied!==undefined&&supplied!==value;
  }))throw new ApiError(409,'DRAFT_LINEAGE_CONFLICT','来源草稿的原始邮件线程不能改写。',undefined,undefined,false);
  const currentBodyRevision = currentRow?.body_object_id ?? null;
  const requestedBodyRevision = normalizedInput.bodyRevision;
  const attachmentRevision = currentRow?.attachment_revision ?? 0;
  if (currentRow && (
    normalizedInput.expectedUpdatedAt !== currentRow.updated_at
    || (normalizedInput.attachmentRevision ?? 0) !== attachmentRevision
    || (requestedBodyRevision !== undefined && requestedBodyRevision !== currentBodyRevision)
  )) throw new DraftConflictError(mapDraftRow(currentRow, session.profile));
  const preserveCanonicalBody = currentBodyRevision !== null && requestedBodyRevision === undefined;
  if (preserveCanonicalBody && (normalizedInput.body !== currentRow?.body || normalizedInput.html?.trim())) {
    throw new DraftBodyReloadRequiredError();
  }
  const previousObject = currentRow && currentBodyRevision
    ? await findBodyObject(env.DB, currentBodyRevision, session.userId, 'draft', currentRow.id)
    : null;
  if (currentBodyRevision && !previousObject) throw new DraftBodyReloadRequiredError();

  const defaultSender = !currentRow && normalizedInput.senderAddressId === undefined
    ? await env.DB.prepare(`
        SELECT id FROM mail_addresses
        WHERE owner_user_id = ? AND is_default_sender = 1
        LIMIT 1
      `).bind(session.userId).first<{ id: string }>()
    : null;
  const senderAddressId = normalizedInput.senderAddressId === undefined
    ? currentRow?.sender_address_id ?? defaultSender?.id ?? null
    : normalizedInput.senderAddressId;
  const selectedSender = senderAddressId
    ? await getManagedMailAddress(env.DB, session.userId, senderAddressId)
    : null;
  if (senderAddressId && !selectedSender) {
    throw new ApiError(409, 'DRAFT_SENDER_NOT_AVAILABLE', '所选发件地址不属于当前工作区或已不存在。', undefined, undefined, false);
  }
  const from = selectedSender
    ? {
        ...session.profile,
        name: selectedSender.display_name || selectedSender.local_part,
        email: selectedSender.email,
        signature: selectedSender.signature
      }
    : { ...session.profile, name: '', email: '', signature: '' };

  const timestamp = nextDraftTime(currentRow?.updated_at);
  const draft = createDraftMessage({ id: requestedId, from, senderAddressId, replyTo: parseAddressJson(currentRow?.reply_to_json), to: normalizedInput.to, toEmail: normalizedInput.toEmail, cc: normalizedInput.cc, bcc: normalizedInput.bcc,
    subject: normalizedInput.subject, body: normalizedInput.body, html: normalizedInput.html, starred: Boolean(currentRow?.is_starred), updatedAt: timestamp,
    messageId: protectedThread?protectedThread.messageId??undefined:normalizedInput.messageId,
    inReplyTo: protectedThread?protectedThread.inReplyTo??undefined:normalizedInput.inReplyTo,
    references: protectedThread?protectedThread.references??undefined:normalizedInput.references });
  const serialized = serializeDraftForInsert(session.userId, draft);
  if(protectedThread&&currentRow){
    serialized.messageId=protectedThread.messageId;serialized.inReplyTo=protectedThread.inReplyTo;
    serialized.references=protectedThread.references;serialized.threadKey=currentRow.thread_key??null;
    serialized.idempotencyKey=currentRow.idempotency_key??serialized.idempotencyKey;
  }
  // Legacy compose does not edit Reply-To. Preserve even opaque stored
  // bytes and continue ignoring any client-supplied Reply-To header.
  if (currentRow?.reply_to_json != null) serialized.replyToJson = currentRow.reply_to_json;
  serialized.createdAt = currentRow?.created_at ?? timestamp;
  serialized.updatedAt = timestamp;
  if (preserveCanonicalBody && previousObject) {
    if (!env.BUCKET) throw new DraftBodyReloadRequiredError();
    const canonical = await readBodyObject(env.BUCKET, previousObject.r2_key, previousObject.size_bytes, previousObject.sha256);
    draft.body = canonical.textBody;
    draft.html = canonical.htmlBody;
  }
  const bodyObject = preserveCanonicalBody ? null : await prepareBodyObject('draft', draft.id, draft.body, draft.html ?? '', { force: Boolean(draft.html?.trim()) });
  if (bodyObject && !env.BUCKET) throw new Error('BODY_STORAGE_UNAVAILABLE');
  if (bodyObject) await putBodyObject(env.BUCKET, bodyObject);
  const projection = projectBody(draft.body);
  serialized.body = preserveCanonicalBody ? currentRow!.body : bodyObject ? projection.textBody : draft.body;
  serialized.bodyObjectId = preserveCanonicalBody ? currentBodyRevision : bodyObject?.id ?? null;
  const cleanupAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const newBodyStatement = bodyObject ? insertBodyObject(env.DB, {
    id: bodyObject.id, owner_user_id: session.userId, entity_type: 'draft', entity_id: draft.id,
    r2_key: bodyObject.key, size_bytes: bodyObject.sizeBytes, sha256: bodyObject.sha256,
    text_bytes: bodyObject.textBytes, html_bytes: bodyObject.htmlBytes, createdAt: timestamp
  }) : null;

  // Keep the CAS, both pointer transitions and the response snapshot in one
  // transaction. A failed CHECK rolls back all D1 effects, including triggers.
  const statements = [
    currentRow ? updateDraftIfVersion(env.DB, { ...serialized, previous: currentRow, object: previousObject }) : insertDraft(env.DB, serialized),
    assertOneDraftChange(env.DB)
  ];
  if (newBodyStatement) statements.push(newBodyStatement);
  if (previousObject && previousObject.id !== serialized.bodyObjectId) {
    statements.push(markBodyObjectDeletePending(env.DB, previousObject.id, cleanupAt, timestamp));
  }
  statements.push(draftAttachmentsQuery(env.DB, session.userId, draft.id));
  let results;
  try {
    results = await env.DB.batch<StoredAttachmentRow>(statements);
  } catch (error) {
    // A transport error may follow a successful commit. Only a confirmed
    // rollback permits deletion of this attempt's unique staged object.
    if (!currentRow || !draftGuardFailed(error)) throw draftOutcomeUnknown(draft.id);
    if (bodyObject) await env.BUCKET.delete(bodyObject.key).catch(() => undefined);
    const latest = await findOwnedDraft(env.DB, session.userId, draft.id, { activeOnly: true });
    if (!latest) throw new DraftNotFoundError();
    throw new DraftConflictError(mapDraftRow(latest, session.profile));
  }
  const rows = results.at(-1)?.results;
  if (!rows || results.length !== statements.length || results.some((result) => !result.success)) throw draftOutcomeUnknown(draft.id);
  const attachments = visibleAttachments(rows);
  draft.hasAttachments = attachments.length > 0;
  const receipt = draftReceipt(session.userId, {
    id: draft.id, updated_at: timestamp, body_object_id: serialized.bodyObjectId, attachment_revision: attachmentRevision
  });
  return {
    message: draft,
    html: draft.html ?? '',
    metrics: await getMailboxMetrics(env.DB, session.userId).catch(() => { throw draftOutcomeUnknown(draft.id); }),
    metricsScope: { identityFilter: null },
    bodyRevision: receipt.bodyRevision,
    attachments,
    attachmentRevision,
    receipt
  };
}
