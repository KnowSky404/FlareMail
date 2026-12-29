import type { CloudflareEnv } from '$lib/server/cloudflare';
import { getWorkspaceCapabilities } from '$lib/server/db/capabilities';
import { isWorkspaceRuntimeSchemaVersion } from '$lib/server/db/schema-version';
import { assertActiveDraft, deleteDraft, draftGuardFailed, findOwnedDraft } from '$lib/server/db/drafts';
import { assertDraftAttachmentSet, listAttachmentsForEntity, transferDraftAttachmentsToMessage, type StoredAttachmentRow } from '$lib/server/db/attachments';
import { deleteBodyObjectRow, insertBodyObject, markBodyObjectDeletePending, findBodyObject } from '$lib/server/db/body';
import {
  claimOutboundRetry,
  clearSupersededReplayMarkers,
  findDeliveryStatus,
  finishDeliveryAttempt,
  insertDeliveryAttempt,
  insertOutboundEvent,
  insertOutboundStatus,
  attachMatchedOutboundEvents,
  attachRecoveredOutboundEvents,
  rememberAcceptedProviderId,
  recordAcceptedResponseOnWebhookReceipt,
  recoverAcceptedProviderAfterRejection,
  upsertOutboundReceipt,
  upsertOutboundStatus,
  type DeliveryStatusPayload
} from '$lib/server/db/deliveries';
import { findMessageByIdempotencyKey, findOwnedWorkspaceMessage, insertMessage } from '$lib/server/db/messages';
import {
  MAX_OUTBOUND_ATTACHMENT_BYTES,
  MAX_OUTBOUND_ATTACHMENT_COUNT,
  MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES,
  OutboundGatewayError,
  isOutboundGatewayError,
  type OutboundMailGateway,
  type OutboundMailAttachment,
  type OutboundMailInput
} from '$lib/server/outbound/gateway';
import { consumeOutboundSend } from '$lib/server/outbound/rate-limit';
import { createOutboundGateway, outboundProviderName } from '$lib/server/outbound/provider';
import {
  createSentMessage,
  mapDraftRow,
  nowIso,
  serializeMessageForInsert,
  serializeOutboundEventInsert,
  mapWorkspaceMessageRow,
  type ComposeInput,
  type DeliveryResultKind,
  type DeliveryStatus,
  type MailMessage,
  type WorkspaceContext
} from '$lib/server/workspace/shared';
import { parseAddressList, serializeAddress, type MailAddress } from '$lib/domain/mail';
import { getMailboxMetrics } from '$lib/server/db/mailbox';
import { prepareBodyObject, projectBody, putBodyObject, readBodyObject, type CanonicalBody } from '$lib/server/body';
import {
  assertPersistedDeliveryRetryable,
  DeliveryNotRetryableError,
  reconcilePendingResendEvents
} from '$lib/server/workspace/delivery';
import { DraftBodyReloadRequiredError, DraftConflictError } from '$lib/server/workspace/draft';
import { sanitizeComposeInput } from '$lib/server/workspace/compose-body';
import { resolveManagedMailSender } from '$lib/server/mail-identities/sending';
import { ApiError } from '$lib/server/http/api';

export interface OutboundSubmissionOptions {
  requestId?: string | null;
  gateway?: OutboundMailGateway;
  /** Revalidate a channel-specific grant after persistence, immediately before the provider call. */
  beforeProviderSubmit?: (message: Readonly<MailMessage>) => Promise<void>;
}

export class OutboundRateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Outbound send rate limit exceeded. Retry in ${retryAfterSeconds} seconds.`);
    this.name = 'OutboundRateLimitError';
  }
}

const safeRequestId = (value: string | null | undefined) => value?.trim().match(/^[A-Za-z0-9._:-]{1,128}$/u)?.[0];
const sendRequestKey = (userId: string, requestId: string) => `flaremail:send:${userId}:${requestId}`;
const headerValue = (value: string | null | undefined) => value?.replace(/[\r\n]+/g, ' ').trim() || undefined;
const isUniqueConstraintError = (error: unknown) => error instanceof Error && /unique constraint|constraint failed/iu.test(error.message);

const sender = (message: MailMessage) => {
  const email = message.fromEmail.trim();
  const name = headerValue(message.fromName) ?? '';
  return serializeAddress({ name, email });
};

const escapeHtml = (value: string) => value.replace(/[&<>"']/gu, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]!));

const localMessageId = (id: string, senderEmail: string) => {
  const domain = senderEmail.split('@')[1]?.trim() || 'flaremail.invalid';
  return `<${id.replace(/[^A-Za-z0-9._-]/g, '-')}@${domain}>`;
};

async function assertPersistedSenderAvailable(env: CloudflareEnv, userId: string, message: MailMessage) {
  if (!message.senderAddressId) {
    throw new ApiError(409, 'DELIVERY_SENDER_UNAVAILABLE', '此邮件没有可验证的历史发件地址。请检查邮件记录后再决定是否重发。', undefined, undefined, false);
  }
  const { address } = await resolveManagedMailSender(env.DB, userId, message.senderAddressId);
  if (address.email.trim().toLowerCase() !== message.fromEmail.trim().toLowerCase()) {
    throw new ApiError(409, 'DELIVERY_SENDER_CHANGED', '邮件保存的发件地址与当前受管地址不一致，未执行重发。', undefined, undefined, false);
  }
  return address;
}

export const threadKey = (message: MailMessage) => {
  const value = headerValue(message.references)?.split(/\s+/)[0] || headerValue(message.inReplyTo) || headerValue(message.messageId);
  return value ? `rfc:${value.replace(/^<|>$/g, '').toLowerCase()}` : null;
};

const providerRecipients = (addresses: readonly MailAddress[]) => addresses.map(serializeAddress);
const optionalProviderRecipients = (addresses: readonly MailAddress[]) => addresses.length ? providerRecipients(addresses) : undefined;

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

async function loadOutboundAttachments(
  env: CloudflareEnv,
  userId: string,
  relationType: 'draft' | 'message',
  entityId: string
): Promise<{ rows: StoredAttachmentRow[]; provider: OutboundMailAttachment[] }> {
  if (!env.BUCKET) throw new OutboundGatewayError('configuration', 'Outbound attachment storage is unavailable.', { retryable: false });
  const rows = await listAttachmentsForEntity(env.DB, userId, relationType, entityId, { includeNonReady: true });
  if (rows.some((row) => row.state === 'uploading' || row.state === 'failed')) {
    throw new OutboundGatewayError('client_error', 'Wait for every attachment upload to finish before sending.', { retryable: false });
  }
  const readyRows = rows.filter((row) => row.state === 'ready');
  if (readyRows.length > MAX_OUTBOUND_ATTACHMENT_COUNT) {
    throw new OutboundGatewayError('configuration', 'Outbound attachment metadata exceeds the supported count.', { retryable: false });
  }
  let declaredTotalBytes = 0;
  for (const row of readyRows) {
    if (!Number.isSafeInteger(row.size) || row.size < 0 || row.size > MAX_OUTBOUND_ATTACHMENT_BYTES) {
      throw new OutboundGatewayError('configuration', 'Outbound attachment metadata exceeds the supported size.', { retryable: false });
    }
    declaredTotalBytes += row.size;
    if (!Number.isSafeInteger(declaredTotalBytes) || declaredTotalBytes > MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES) {
      throw new OutboundGatewayError('configuration', 'Outbound attachment metadata exceeds the supported total size.', { retryable: false });
    }
  }
  const provider: OutboundMailAttachment[] = [];
  for (const row of readyRows) {
    if (!row.sha256) throw new OutboundGatewayError('configuration', 'Outbound attachment metadata is incomplete.', { retryable: false });
    const object = await env.BUCKET.get(row.r2_key);
    if (!object || object.size !== row.size || object.size > MAX_OUTBOUND_ATTACHMENT_BYTES) {
      throw new OutboundGatewayError('configuration', 'Outbound attachment integrity verification failed.', { retryable: false });
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    const digest = hex(await crypto.subtle.digest('SHA-256', bytes));
    if (digest !== row.sha256) {
      throw new OutboundGatewayError('configuration', 'Outbound attachment integrity verification failed.', { retryable: false });
    }
    provider.push({
      filename: row.filename,
      bytes,
      contentType: row.content_type,
      contentId: row.content_id ?? undefined,
      disposition: row.disposition
    });
  }
  return { rows: readyRows, provider };
}

export const gatewayInput = (
  message: MailMessage,
  idempotencyKey: string,
  body?: CanonicalBody,
  attachments?: OutboundMailAttachment[]
): OutboundMailInput => ({
  idempotencyKey,
  from: sender(message),
  to: providerRecipients(message.toAddresses ?? parseAddressList(message.toEmail)),
  cc: optionalProviderRecipients(message.ccAddresses ?? parseAddressList(message.cc ?? '')),
  bcc: optionalProviderRecipients(message.bccAddresses ?? parseAddressList(message.bcc ?? '')),
  subject: message.subject,
  text: body?.textBody ?? message.body,
  html: body?.htmlBody || undefined,
  headers: Object.fromEntries([
    ['Message-ID', headerValue(message.messageId)],
    ['In-Reply-To', headerValue(message.inReplyTo)],
    ['References', headerValue(message.references)]
  ].filter((entry): entry is [string, string] => Boolean(entry[1]))),
  tags: [{ name: 'flaremail_kind', value: 'workspace' }],
  attachments: attachments?.length ? attachments : undefined
});

const resultKind = (status: DeliveryStatus, error?: OutboundGatewayError): DeliveryResultKind => {
  if (status === 'submitted') return 'accepted';
  if (error?.kind === 'rate_limited') return 'rate_limited';
  if (status === 'submitting' || status === 'delayed') return 'temporary_failure';
  return 'permanent_failure';
};

const failedStatus = (error: OutboundGatewayError): DeliveryStatus => {
  if (error.kind === 'timeout' || error.kind === 'network_unknown' || error.kind === 'concurrent') return 'submitting';
  if (error.retryable) return 'delayed';
  return 'failed';
};

export function statusPayload(input: {
  session: WorkspaceContext; messageId: string; idempotencyKey: string; provider: string; status: DeliveryStatus;
  attempts: number; providerMessageId?: string | null; lastError?: string; remoteTimestamp: string;
}): DeliveryStatusPayload {
  return {
    messageId: input.messageId,
    userId: input.session.userId,
    status: input.status,
    attempts: input.attempts,
    idempotencyKey: input.idempotencyKey,
    provider: input.provider,
    providerMessageId: input.providerMessageId ?? null,
    lastError: input.lastError ?? '',
    submittedAt: input.status === 'submitted' ? input.remoteTimestamp : null,
    sentAt: null,
    deliveredAt: null,
    lastEvent: 'submission',
    lastEventAt: input.remoteTimestamp,
    createdAt: input.remoteTimestamp,
    updatedAt: input.remoteTimestamp
  };
}

async function refreshedResult(env: CloudflareEnv, session: WorkspaceContext, messageId: string) {
  const row = await findOwnedWorkspaceMessage(env.DB, session.userId, messageId);
  if (!row) throw new Error('Persisted outbound message is missing from the workspace.');
  const delivery = await findDeliveryStatus(env.DB, session.userId, messageId);
  const message = mapWorkspaceMessageRow(row, delivery ?? undefined);
  return { message, metrics: await getMailboxMetrics(env.DB, session.userId), metricsScope: { identityFilter: null } };
}

export async function findWorkspaceOutboundSubmission(env: CloudflareEnv, session: WorkspaceContext, requestId: string) {
  const normalized = safeRequestId(requestId);
  if (session.storage !== 'd1' || !env.DB || !normalized) return null;
  const message = await findMessageByIdempotencyKey(env.DB, session.userId, sendRequestKey(session.userId, normalized));
  if (!message) return null;
  return { messageId: message.id, delivery: await findDeliveryStatus(env.DB, session.userId, message.id) };
}

interface OutboundAttempt {
  number: number;
  startedAt: string;
}

export function startAttemptStatements(db: D1Database, session: WorkspaceContext, messageId: string, idempotencyKey: string, provider: string, attempt: OutboundAttempt) {
  const starting = statusPayload({ session, messageId, idempotencyKey, provider,
    status: 'submitting', attempts: attempt.number, remoteTimestamp: attempt.startedAt });
  return [
    attempt.number === 1 ? insertOutboundStatus(db, starting) : claimOutboundRetry(db, starting),
    insertDeliveryAttempt(db, { id: crypto.randomUUID(), messageId, userId: session.userId,
      attemptNumber: attempt.number, idempotencyKey, provider, providerMessageId: null, status: 'submitting', error: null,
      startedAt: attempt.startedAt, completedAt: null, createdAt: attempt.startedAt })
  ];
}

// The formal schema53 source does not enable any legacy sender. Existing
// versions remain compatible; production rollout must separately migrate the
// Web compose/send UI and drain in-flight old writers before applying 0053.
async function requireLegacyOutboundSchema(env:CloudflareEnv) {
  const row=await env.DB.prepare('SELECT schema_version FROM workspace_schema_metadata WHERE schema_name = ?')
    .bind('flaremail').first<{schema_version:number}>().catch(()=>null);
  if(!isWorkspaceRuntimeSchemaVersion(row?.schema_version)||(row?.schema_version===53||row?.schema_version===54||row?.schema_version===55||row?.schema_version===56)){
    throw new ApiError(503,'LEGACY_SEND_UNAVAILABLE','当前存储版本不支持旧版直接发送或重试。',undefined,undefined,false);
  }
}

function legacyBatchFence(db:D1Database) {
  // A migration between the read gate and D1 execution aborts the entire
  // legacy claim transaction before a Sent row or attempt is persisted.
  return db.prepare(`INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
    SELECT '__legacy_send_schema_guard__',0,'' WHERE NOT EXISTS(
      SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail'
        AND schema_version IN (42,43,44,45,46,47,48,49,50,51,52))`);
}

async function submitPersistedMessage(
  env: CloudflareEnv,
  session: WorkspaceContext,
  message: MailMessage,
  idempotencyKey: string,
  attempt: OutboundAttempt,
  gateway: OutboundMailGateway,
  provider: string,
  body?: CanonicalBody,
  attachments?: OutboundMailAttachment[],
  beforeProviderSubmit?: OutboundSubmissionOptions['beforeProviderSubmit']
) {
  const { number: attemptNumber, startedAt } = attempt;
  let providerStarted = false;
  let acceptedProviderId: string | undefined;
  try {
    const request = gatewayInput(message, idempotencyKey, body, attachments);
    if (beforeProviderSubmit) await beforeProviderSubmit(message);
    await requireLegacyOutboundSchema(env);
    providerStarted = true;
    const result = await gateway.send(request);
    acceptedProviderId = result.providerMessageId;
    const completedAt = nowIso();
    const state = statusPayload({ session, messageId: message.id, idempotencyKey, provider, status: 'submitted',
      attempts: attemptNumber, providerMessageId: result.providerMessageId, remoteTimestamp: completedAt });
    await env.DB.batch([
      upsertOutboundStatus(env.DB, state),
      rememberAcceptedProviderId(env.DB, state),
      finishDeliveryAttempt(env.DB, { messageId: message.id, attemptNumber, providerMessageId: result.providerMessageId,
        status: 'submitted', error: null, completedAt }),
      ...(attemptNumber > 1 ? [recoverAcceptedProviderAfterRejection(env.DB, message.id, session.userId)] : []),
      clearSupersededReplayMarkers(env.DB, message.id),
      attachMatchedOutboundEvents(env.DB, result.providerMessageId),
      upsertOutboundReceipt(env.DB, { messageId: message.id, userId: session.userId, provider, attemptNumber,
        resultKind: 'accepted', remoteStatus: result.remoteStatus, responsePreview: 'Provider accepted the message for delivery.',
        lastEvent: 'submission', lastEventAt: completedAt, createdAt: completedAt, updatedAt: completedAt }),
      recordAcceptedResponseOnWebhookReceipt(env.DB, state, result.remoteStatus),
      insertOutboundEvent(env.DB, serializeOutboundEventInsert({ svixId: `local:${message.id}:submission:${attemptNumber}`,
        messageId: message.id, userId: session.userId, provider, providerMessageId: result.providerMessageId,
        eventType: 'submission', eventCreatedAt: completedAt, summary: 'Provider accepted the message for delivery.',
        payloadJson: JSON.stringify({ status: 'submitted', remoteStatus: result.remoteStatus }) }))
    ]);
    await reconcilePendingResendEvents(env, result.providerMessageId).catch(() => undefined);
  } catch (cause) {
    if (acceptedProviderId) {
      // D1 may commit the acceptance batch even when its acknowledgement is lost.
      const persisted = await findDeliveryStatus(env.DB, session.userId, message.id);
      if (persisted?.provider_message_id === acceptedProviderId) {
        await reconcilePendingResendEvents(env, acceptedProviderId).catch(() => undefined);
        return;
      }
    }
    const error = !providerStarted
      ? new OutboundGatewayError('client_error', 'Outbound submission stopped before contacting the provider.', { retryable: false })
      : isOutboundGatewayError(cause)
        ? cause
        : new OutboundGatewayError('network_unknown', 'Outbound request outcome is unknown.', { retryable: true });
    const completedAt = nowIso();
    const status = failedStatus(error);
    const completed = status === 'submitting' ? null : completedAt;
    await env.DB.batch([
      upsertOutboundStatus(env.DB, {
        ...statusPayload({ session, messageId: message.id, idempotencyKey, provider,
          status, attempts: attemptNumber, lastError: error.message, remoteTimestamp: completedAt }),
        lastEventAt: completed ?? startedAt
      }),
      finishDeliveryAttempt(env.DB, { messageId: message.id, attemptNumber, providerMessageId: null,
        status, error: error.message, completedAt: completed }),
      ...(status === 'failed' && attemptNumber > 1 ? [
        recoverAcceptedProviderAfterRejection(env.DB, message.id, session.userId),
        attachRecoveredOutboundEvents(env.DB, message.id, session.userId)
      ] : []),
      upsertOutboundReceipt(env.DB, { messageId: message.id, userId: session.userId, provider, attemptNumber,
        resultKind: resultKind(status, error), remoteStatus: error.remoteStatus, responsePreview: error.responsePreview,
        lastEvent: 'submission', lastEventAt: completedAt, createdAt: completedAt, updatedAt: completedAt }),
      insertOutboundEvent(env.DB, serializeOutboundEventInsert({ svixId: `local:${message.id}:submission:${attemptNumber}`,
        messageId: message.id, userId: session.userId, provider, eventType: 'submission', eventCreatedAt: completedAt,
        summary: error.message, payloadJson: JSON.stringify({ status, kind: error.kind, remoteStatus: error.remoteStatus }) }))
    ]);
    if (attemptNumber > 1) {
      const current = await findDeliveryStatus(env.DB, session.userId, message.id);
      if (current?.provider_message_id) await reconcilePendingResendEvents(env, current.provider_message_id).catch(() => undefined);
    }
    if (!providerStarted) throw cause;
    if (error.kind === 'configuration' || error.kind === 'idempotency_conflict') throw error;
  }
}

export async function sendWorkspaceMessage(
  env: CloudflareEnv | undefined,
  session: WorkspaceContext,
  input: ComposeInput,
  options: OutboundSubmissionOptions = {}
) {
  if (session.storage !== 'd1' || !env) {
    throw new Error('Workspace storage is unavailable for outbound email.');
  }
  await requireLegacyOutboundSchema(env);
  const capabilities = await getWorkspaceCapabilities(env);
  if (!capabilities.outboundStatuses) throw new Error('The delivery schema is not migrated.');
  const composeInput = sanitizeComposeInput(input);
  const draftId = composeInput.draftId?.trim() || undefined;
  const messageId = draftId || `sent-live-${crypto.randomUUID()}`;
  if (/^(?:confirmed-v1\.|real-v1\.|flaremail:confirmed:)/iu.test(options.requestId?.trim()??'')) {
    throw new ApiError(409,'IDEMPOTENCY_CONFLICT','此操作只能查询确认发送回执。');
  }
  const requestId = safeRequestId(options.requestId);
  if (!draftId && !requestId) {
    throw new OutboundGatewayError('client_error', 'A valid Idempotency-Key is required for a new outbound message.', { retryable: false });
  }
  const idempotencyKey = requestId ? sendRequestKey(session.userId, requestId) : `flaremail:send:${messageId}`;
  const existing = await findMessageByIdempotencyKey(env.DB, session.userId, idempotencyKey);
  if (existing) {
    const delivery = await findDeliveryStatus(env.DB, session.userId, existing.id);
    if (delivery?.provider_message_id) {
      await reconcilePendingResendEvents(env, delivery.provider_message_id).catch(() => undefined);
    }
    return refreshedResult(env, session, existing.id);
  }
  const existingDraft = draftId && capabilities.drafts ? await findOwnedDraft(env.DB, session.userId, draftId, { activeOnly: true }) : null;
  if (draftId && (!capabilities.drafts || !existingDraft)) {
    throw new ApiError(404, 'DRAFT_NOT_FOUND', '草稿不存在或已被删除。', undefined, undefined, false);
  }
  if (existingDraft && composeInput.expectedUpdatedAt !== undefined && composeInput.expectedUpdatedAt !== existingDraft.updated_at) {
    throw new DraftConflictError(mapDraftRow(existingDraft, session.profile));
  }
  const requestedSenderId = composeInput.senderAddressId === undefined && existingDraft
    ? existingDraft.sender_address_id ?? null
    : composeInput.senderAddressId;
  const { address: senderAddress } = await resolveManagedMailSender(env.DB, session.userId, requestedSenderId);
  await requireLegacyOutboundSchema(env);
  const rateLimit = await consumeOutboundSend(env.DB, session.userId);
  if (!rateLimit.allowed) throw new OutboundRateLimitError(rateLimit.retryAfterSeconds);
  const gateway = options.gateway ?? createOutboundGateway(env);
  const provider = options.gateway ? 'injected' : outboundProviderName(env);

  const draftAttachments = existingDraft
    ? await loadOutboundAttachments(env, session.userId, 'draft', existingDraft.id)
    : { rows: [], provider: [] };
  const attachmentRevision = Number(existingDraft?.attachment_revision ?? 0);
  if (
    existingDraft
    && (draftAttachments.rows.length > 0 || composeInput.attachmentRevision !== undefined)
    && composeInput.attachmentRevision !== attachmentRevision
  ) {
    throw new DraftConflictError(mapDraftRow(existingDraft, session.profile));
  }
  let canonicalBody: CanonicalBody = { version: 1, textBody: composeInput.body, htmlBody: composeInput.html ?? '' };
  if (existingDraft?.body_object_id) {
    const requestedBodyRevision = composeInput.bodyRevision?.trim() || null;
    if (requestedBodyRevision && requestedBodyRevision !== existingDraft.body_object_id) {
      throw new DraftConflictError(mapDraftRow(existingDraft, session.profile));
    }
    if (!requestedBodyRevision && composeInput.body !== existingDraft.body) {
      throw new DraftBodyReloadRequiredError();
    }
    if (!requestedBodyRevision) {
      if (!env.BUCKET) throw new Error('BODY_STORAGE_UNAVAILABLE');
      const draftObject = await findBodyObject(env.DB, existingDraft.body_object_id, session.userId, 'draft', draftId);
      if (!draftObject) throw new Error('BODY_OBJECT_NOT_FOUND');
      canonicalBody = await readBodyObject(env.BUCKET, draftObject.r2_key, draftObject.size_bytes, draftObject.sha256);
    }
  }

  const senderProfile = {
    ...session.profile,
    name: senderAddress.display_name || senderAddress.local_part,
    email: senderAddress.email,
    signature: senderAddress.signature
  };
  const signatureHtml = senderAddress.signature.trim()
    ? `<br><br>${escapeHtml(senderAddress.signature.trim()).replace(/\r?\n/gu, '<br>')}`
    : '';
  const outboundHtml = canonicalBody.htmlBody ? `${canonicalBody.htmlBody}${signatureHtml}` : '';
  const message = createSentMessage({ id: messageId, from: senderProfile, senderAddressId: senderAddress.id, replyTo: [],
    to: composeInput.to, toEmail: composeInput.toEmail, subject: composeInput.subject,
    body: canonicalBody.textBody, html: outboundHtml, cc: composeInput.cc, bcc: composeInput.bcc, messageId: composeInput.messageId || localMessageId(messageId, senderAddress.email),
    inReplyTo: composeInput.inReplyTo, references: composeInput.references, deliveryStatus: 'submitting', deliveryAttempts: 0 });
  message.threadKey = threadKey(message);
  if (draftAttachments.rows.length) message.labels = [...message.labels, 'Attachment'];
  const timestamp = nowIso();
  const bodyObject = await prepareBodyObject('workspace_message', message.id, message.body, outboundHtml, { force: Boolean(outboundHtml.trim()) });
  if (bodyObject && !env.BUCKET) throw new Error('BODY_STORAGE_UNAVAILABLE');
  if (bodyObject) await putBodyObject(env.BUCKET, bodyObject);
  const projected = projectBody(message.body, outboundHtml, message.preview);
  const serialized = serializeMessageForInsert(session.userId, { ...message, body: bodyObject ? projected.textBody : message.body, preview: projected.snippet }, idempotencyKey);
  serialized.bodyObjectId = bodyObject?.id ?? null;
  const statements: D1PreparedStatement[] = [];
  if (existingDraft) {
    statements.push(assertActiveDraft(env.DB, session.userId, existingDraft));
    statements.push(assertDraftAttachmentSet(env.DB, {
      userId: session.userId,
      draftId: existingDraft.id,
      expectedRevision: attachmentRevision,
      attachmentIds: draftAttachments.rows.map((row) => row.id)
    }));
  }
  if (existingDraft?.body_object_id && existingDraft.body_object_id !== bodyObject?.id) {
    statements.push(markBodyObjectDeletePending(env.DB, existingDraft.body_object_id, new Date(Date.now() + 86_400_000).toISOString(), timestamp));
  }
  if (bodyObject) statements.push(insertBodyObject(env.DB, {
    id: bodyObject.id, owner_user_id: session.userId, entity_type: 'workspace_message', entity_id: message.id,
    r2_key: bodyObject.key, size_bytes: bodyObject.sizeBytes, sha256: bodyObject.sha256,
    text_bytes: bodyObject.textBytes, html_bytes: bodyObject.htmlBytes, createdAt: timestamp
  }));
  statements.push(insertMessage(env.DB, serialized));
  if (existingDraft && draftAttachments.rows.length) {
    statements.push(transferDraftAttachmentsToMessage(env.DB, {
      userId: session.userId,
      draftId: existingDraft.id,
      messageId: message.id,
      attachmentIds: draftAttachments.rows.map((row) => row.id),
      expectedRevision: attachmentRevision,
      updatedAt: timestamp
    }));
  }
  if (draftId && capabilities.drafts) {
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO mail_message_labels
      (owner_user_id, label_id, message_kind, message_id, created_at)
      SELECT owner_user_id, label_id, 'workspace', ?, created_at
      FROM mail_message_labels WHERE owner_user_id = ? AND message_kind = 'draft' AND message_id = ?`)
      .bind(message.id, session.userId, draftId));
    statements.push(deleteDraft(env.DB, session.userId, draftId));
  }
  // The initial attempt and its exact payload must survive together if the Worker stops before sending.
  const attempt = { number: 1, startedAt: nowIso() };
  statements.push(...startAttemptStatements(env.DB, session, message.id, idempotencyKey, provider, attempt));
  const d1StartedAt = Date.now();
  try {
    await requireLegacyOutboundSchema(env);
    await env.DB.batch([legacyBatchFence(env.DB),...statements]);
  } catch (error) {
    if (isUniqueConstraintError(error) || draftGuardFailed(error)) {
      const concurrent = await findMessageByIdempotencyKey(env.DB, session.userId, idempotencyKey);
      if (concurrent) {
        if (bodyObject) {
          await deleteBodyObjectRow(env.DB, bodyObject.id).run().catch(() => undefined);
          await env.BUCKET.delete(bodyObject.key).catch(() => undefined);
        }
        return refreshedResult(env, session, concurrent.id);
      }
    }
    if (bodyObject) {
      await deleteBodyObjectRow(env.DB, bodyObject.id).run().catch(() => undefined);
      await env.BUCKET.delete(bodyObject.key).catch(() => undefined);
    }
    if (existingDraft) {
      const latest = await findOwnedDraft(env.DB, session.userId, existingDraft.id, { activeOnly: true });
      if (!latest && draftGuardFailed(error)) throw new ApiError(409, 'DRAFT_STATE_CHANGED', '草稿状态已改变，请重新载入。');
      if (latest && (draftGuardFailed(error) || Number(latest.attachment_revision ?? 0) !== attachmentRevision)) {
        throw new DraftConflictError(mapDraftRow(latest, session.profile));
      }
    }
    throw error;
  }
  console.log(JSON.stringify({ event: 'outbound_phase', phase: 'd1_attempt_persist', durationMs: Date.now() - d1StartedAt }));

  await submitPersistedMessage(
    env,
    session,
    message,
    idempotencyKey,
    attempt,
    gateway,
    provider,
    bodyObject?.body,
    draftAttachments.provider,
    options.beforeProviderSubmit
  );
  return refreshedResult(env, session, message.id);
}

export async function retryWorkspaceMessageDelivery(
  env: CloudflareEnv | undefined,
  session: WorkspaceContext,
  messageId: string,
  options: Pick<OutboundSubmissionOptions, 'gateway'> = {}
) {
  if (session.storage !== 'd1' || !env) {
    throw new Error('Workspace storage is unavailable for outbound retry.');
  }
  await requireLegacyOutboundSchema(env);
  const row = await findOwnedWorkspaceMessage(env.DB, session.userId, messageId);
  if (!row) return null;
  const message = mapWorkspaceMessageRow(row);
  if (message.folder !== 'sent' || message.source !== 'workspace') return null;
  const delivery = await findDeliveryStatus(env.DB, session.userId, messageId);
  if (!delivery) {
    throw new DeliveryNotRetryableError('delivery_state_missing', 'The persisted delivery state is missing.');
  }
  try {
    assertPersistedDeliveryRetryable({
      status: delivery.status,
      resultKind: delivery.result_kind,
      lastEvent: delivery.last_event,
      attempts: delivery.attempts,
      idempotencyKey: delivery.idempotency_key,
      messageIdempotencyKey: row.idempotency_key,
      attemptStartedAt: delivery.attempt_started_at ?? delivery.last_event_at
    });
  } catch (error) {
    if (error instanceof DeliveryNotRetryableError && error.reason === 'idempotency_window_expired') {
      throw new OutboundGatewayError('idempotency_expired', 'Provider idempotency window expired; review the provider dashboard before resending.', { retryable: false });
    }
    throw error;
  }
  await assertPersistedSenderAvailable(env, session.userId, message);
  await requireLegacyOutboundSchema(env);
  const rateLimit = await consumeOutboundSend(env.DB, session.userId);
  if (!rateLimit.allowed) throw new OutboundRateLimitError(rateLimit.retryAfterSeconds);
  const gateway = options.gateway ?? createOutboundGateway(env);
  const provider = options.gateway ? delivery.provider || 'injected' : outboundProviderName(env);
  let body: CanonicalBody | undefined;
  if (row.body_object_id) {
    if (!env.BUCKET) throw new Error('BODY_STORAGE_UNAVAILABLE');
    const object = await findBodyObject(env.DB, row.body_object_id, session.userId, 'workspace_message', messageId);
    if (!object) throw new Error('BODY_OBJECT_NOT_FOUND');
    body = await readBodyObject(env.BUCKET, object.r2_key, object.size_bytes, object.sha256);
  }
  const attachments = await loadOutboundAttachments(env, session.userId, 'message', messageId);
  const attempt = { number: delivery.attempts + 1, startedAt: nowIso() };
  const d1StartedAt = Date.now();
  await requireLegacyOutboundSchema(env);
  const [,claimed] = await env.DB.batch([legacyBatchFence(env.DB),...startAttemptStatements(env.DB, session, message.id, delivery.idempotency_key, provider, attempt)]);
  if (!claimed?.meta?.changes) {
    throw new DeliveryNotRetryableError('status_not_retryable', 'The pending delivery changed before the retry could start.');
  }
  console.log(JSON.stringify({ event: 'outbound_phase', phase: 'd1_attempt_persist', durationMs: Date.now() - d1StartedAt }));
  await submitPersistedMessage(
    env,
    session,
    message,
    delivery.idempotency_key,
    attempt,
    gateway,
    provider,
    body,
    attachments.provider
  );
  return refreshedResult(env, session, message.id);
}
