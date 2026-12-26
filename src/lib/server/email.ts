import type { CloudflareEnv } from './cloudflare';
import { MAX_RECIPIENTS, isValidMailboxEmail, parseAddressList, parseMessageIds, normalizeMessageId, normalizeThreadSubject, sanitizeFilename, serializeAddressJson, serializeAddressList } from '$lib/domain/mail';
import { insertMailAiJobIfEligible } from '$lib/server/db/mail-ai-jobs';
import { insertAttachment } from '$lib/server/db/attachments';
import { insertBodyObject } from '$lib/server/db/body';
import { isBlockedSender } from '$lib/server/db/blocked-senders';
import { claimInboundIngest, completeInboundIngestClaim, completeInboundIngestClaimForExistingMessage, findInboundByDedupeKey, insertInboundMessage, releaseInboundIngestClaim } from '$lib/server/db/inbound';
import { resolveInboundRecipient } from '$lib/server/db/mail-identities';
import { hasTelegramTables, insertTelegramDeliveryIfEligible } from '$lib/server/db/telegram';
import { findUserInboundNotificationSettings } from '$lib/server/db/users';
import { parseInboundMime, InboundMimeLimitError, InboundMimeParseError } from '$lib/server/inbound/parser';
import { readPreInboundBindings, resolvePreInboundMatch } from '$lib/server/inbound/pre-inbound';
import { findInboundRoutingOwner, readInboundRouting, resolveInboundRoutingOwner } from '$lib/server/inbound/routing-ownership';
import { sendAutomaticReply, sendInboundNotification } from './outbound/system';
import { isInboundNotificationEnabled } from './workspace/profile';
import { BodyCanonicalLimitError, prepareBodyObject, projectBody, putBodyObject } from '$lib/server/body';
import { sha256Hex } from '$lib/server/attachment-integrity';
import { resolveTelegramConfig } from '$lib/server/telegram/config';
import { dispatchTelegramOutbox } from '$lib/server/telegram/dispatcher';

export const DEFAULT_INBOUND_LIMITS = Object.freeze({
  rawBytes: 25 * 1024 * 1024,
  attachmentCount: 50,
  attachmentBytes: 15 * 1024 * 1024,
  attachmentTotalBytes: 24 * 1024 * 1024
});

export class InboundRawLimitError extends Error {
  readonly code = 'INBOUND_RAW_LIMIT';
  constructor(readonly limit: number, readonly actual: number) {
    super('Inbound message exceeds the configured raw size limit.');
    this.name = 'InboundRawLimitError';
  }
}

export class InboundIngestBusyError extends Error {
  readonly code = 'INBOUND_CLAIM_BUSY';
  constructor() {
    super('INBOUND_CLAIM_BUSY');
    this.name = 'InboundIngestBusyError';
  }
}

const configuredLimit = (value: string | undefined, fallback: number, maximum: number) => {
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed) && parsed > maximum) throw new Error('INBOUND_LIMIT_CONFIGURATION_INVALID');
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const toIsoTimestamp = (value: string | null | undefined) => {
  if (!value) return new Date().toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? new Date().toISOString() : parsed.toISOString();
};

const addressLabel = (address: { name: string; address: string } | null, fallback: string) => {
  if (!address?.address) return fallback;
  if (!address.name) return address.address;
  const name = /[<>"]/u.test(address.name)
    ? `"${address.name.replace(/[\\"]/gu, (character) => `\\${character}`)}"` : address.name;
  return `${name} <${address.address}>`;
};

const addressList = (addresses: Array<{ name: string; address: string }>) =>
  addresses.map((address) => address.name ? `${address.name} <${address.address}>` : address.address).join(', ');

const canonicalAddresses = (addresses: Array<{ name: string; address: string }>) =>
  parseAddressList(addresses.map(({ name, address }) => ({ name, email: address }))).slice(0, MAX_RECIPIENTS);

const bytesToBase64Url = (value: ArrayBuffer) => {
  let binary = '';
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
};

async function sha256(value: ArrayBuffer | Uint8Array | string) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const input = bytes instanceof Uint8Array ? bytes.slice().buffer : value;
  return bytesToBase64Url(await crypto.subtle.digest('SHA-256', input as ArrayBuffer));
}

export async function createInboundDedupeKey(messageId: string | null, recipient: string, raw: ArrayBuffer) {
  const normalizedRecipient = recipient.trim().toLowerCase();
  const normalizedId = messageId ? normalizeMessageId(messageId) : null;
  return normalizedId
    ? `rfc:${normalizedId}:to:${normalizedRecipient}`
    : `sha256:${await sha256(raw)}:to:${normalizedRecipient}`;
}

export async function readBoundedRawEmail(
  stream: ReadableStream<Uint8Array>,
  declaredSize: number,
  limit: number
): Promise<ArrayBuffer> {
  if (declaredSize > limit) throw new InboundRawLimitError(limit, declaredSize);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel('inbound raw size limit exceeded');
        throw new InboundRawLimitError(limit, total);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const raw = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return raw.buffer;
}

function inboundThreadKey(input: { messageId: string | null; inReplyTo: string | null; references: string | null; subject: string; from: string }) {
  const rfcId = parseMessageIds(input.references)[0] ?? parseMessageIds(input.inReplyTo)[0] ?? parseMessageIds(input.messageId)[0];
  return rfcId ? `rfc:${rfcId}` : `${normalizeThreadSubject(input.subject)}::${input.from.trim().toLowerCase()}`;
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Error && /unique constraint|constraint failed/iu.test(error.message);
}

async function removeObjects(bucket: R2Bucket, keys: string[]) {
  const results = await Promise.allSettled(keys.map((key) => bucket.delete(key)));
  return { attempted: keys.length, failed: results.filter((result) => result.status === 'rejected').length };
}

const RUNTIME_CORRELATION_PATTERN = /^flaremail-rc1-[a-z0-9-]{1,96}$/u;

export function resolveInboundCorrelationId(headers: Headers | null | undefined, appEnv?: string) {
  const supplied = headers?.get('x-flaremail-runtime-correlation')?.trim() ?? '';
  const environment = appEnv?.trim().toLowerCase();
  if (environment && ['development', 'test', 'preview'].includes(environment) && RUNTIME_CORRELATION_PATTERN.test(supplied)) {
    return supplied;
  }
  return crypto.randomUUID();
}

const rejectReason = (code: string) => ({
  INBOUND_RAW_LIMIT: 'Message exceeds the inbound size limit.',
  INBOUND_MIME_LIMIT: 'Message exceeds the MIME attachment limit.',
  INBOUND_MIME_PARSE: 'Message could not be parsed as MIME.',
  INBOUND_MIME_PARSE_FAILED: 'Message could not be parsed as MIME.'
}[code] ?? 'Message was rejected by the inbound safety limits.').slice(0, 128);

export async function handleInboundEmail(
  message: ForwardableEmailMessage,
  env: CloudflareEnv,
  ctx?: ExecutionContext
) {
  const routing = readInboundRouting(env);
  if (routing?.environment === 'preview') throw new Error('INBOUND_ROUTING_CONFIGURATION_INVALID');
  const pre = readPreInboundBindings(
    env.PRE_INBOUND_SETTINGS, typeof env.PRE_INBOUND_DB?.prepare === 'function', typeof env.PRE_INBOUND_BUCKET?.put === 'function', Boolean(routing)
  );
  if (!pre) return storeInboundEmail(message, env, 'production', ctx);
  const match = pre.recipient ? resolvePreInboundMatch(pre.recipient, message.to) : null;
  const owner = !match && routing ? await resolveInboundRoutingOwner(routing.db, message.to) : null;
  if (!match && routing && !owner) {
    message.setReject('The recipient address is not enabled.');
    return;
  }
  const requiredStatus = owner?.kind === 'catch_all' ? 'unregistered' : 'managed';
  if (!match && owner?.environment !== 'preview') {
    return storeInboundEmail(message, env, 'production', ctx, owner ? requiredStatus : undefined);
  }
  if (!pre.enabled || match === 'subaddress') {
    console.log(JSON.stringify({
      event: 'inbound_rejected',
      environment: 'preview',
      correlationId: resolveInboundCorrelationId(message.headers, env.APP_ENV),
      code: 'INBOUND_RECIPIENT_REJECTED',
      reason: match === 'subaddress' ? 'reserved_subaddress' : 'preview_paused'
    }));
    message.setReject('The recipient address is not enabled.');
    return;
  }
  if (match === 'exact' && routing && await findInboundRoutingOwner(routing.db, 'mailbox', message.to) !== 'preview') {
    message.setReject('The recipient address is not enabled.');
    return;
  }
  if (!env.PRE_INBOUND_DB || !env.PRE_INBOUND_BUCKET) throw new Error('INBOUND_STORAGE_UNAVAILABLE');
  return storeInboundEmail(message, {
    DB: env.PRE_INBOUND_DB,
    BUCKET: env.PRE_INBOUND_BUCKET,
    APP_ENV: env.APP_ENV,
    INBOUND_MAX_RAW_BYTES: env.INBOUND_MAX_RAW_BYTES,
    INBOUND_MAX_ATTACHMENT_COUNT: env.INBOUND_MAX_ATTACHMENT_COUNT,
    INBOUND_MAX_ATTACHMENT_BYTES: env.INBOUND_MAX_ATTACHMENT_BYTES,
    INBOUND_MAX_ATTACHMENT_TOTAL_BYTES: env.INBOUND_MAX_ATTACHMENT_TOTAL_BYTES
  }, 'preview', ctx, requiredStatus);
}

async function storeInboundEmail(
  message: ForwardableEmailMessage,
  env: CloudflareEnv,
  environment: 'production' | 'preview',
  ctx?: ExecutionContext,
  requiredStatus?: 'managed' | 'unregistered'
) {
  const startedAt = Date.now();
  const correlationId = resolveInboundCorrelationId(message.headers, env.APP_ENV);
  const safeLog = (event: string, detail: Record<string, string | number | boolean | null>) => {
    console.log(JSON.stringify({ event, environment, ...detail }));
  };
  if (!env.DB) throw new Error('INBOUND_STORAGE_UNAVAILABLE');
  const recipientRoute = await resolveInboundRecipient(env.DB, message.to, startedAt, {
    requireRegisteredOwner: environment === 'preview' || Boolean(requiredStatus),
    productionObservedCatchAll: environment === 'preview' && requiredStatus === 'unregistered'
  });
  if (!recipientRoute.accepted) {
    const rejectionReasons = {
      invalid_recipient: 'The envelope recipient is invalid.',
      unknown_domain: 'The recipient domain is not configured.',
      domain_disabled: 'The recipient domain is disabled.',
      address_unavailable: 'The recipient address is not enabled.',
      address_domain_mismatch: 'The recipient address is not managed by this domain.'
    } as const;
    safeLog('inbound_rejected', {
      correlationId,
      code: 'INBOUND_RECIPIENT_REJECTED',
      reason: recipientRoute.reason,
      durationMs: Date.now() - startedAt
    });
    message.setReject(rejectionReasons[recipientRoute.reason]);
    return;
  }
  if (requiredStatus && recipientRoute.recipientStatus !== requiredStatus) {
    safeLog('inbound_rejected', { correlationId, code: 'INBOUND_RECIPIENT_REJECTED', reason: 'routing_identity_mismatch' });
    message.setReject('The recipient address is not enabled.');
    return;
  }
  if (!env.BUCKET) throw new Error('INBOUND_STORAGE_UNAVAILABLE');

  const rawLimit = configuredLimit(env.INBOUND_MAX_RAW_BYTES, DEFAULT_INBOUND_LIMITS.rawBytes, DEFAULT_INBOUND_LIMITS.rawBytes);
  let raw: ArrayBuffer;
  let parsed;
  const rawStartedAt = Date.now();
  try {
    raw = await readBoundedRawEmail(message.raw, message.rawSize, rawLimit);
    safeLog('inbound_phase', { correlationId, phase: 'raw_read', bytes: raw.byteLength, durationMs: Date.now() - rawStartedAt });
    const mimeStartedAt = Date.now();
    parsed = await parseInboundMime(raw, {
      cloudflareReceivingMx: true,
      maxAttachmentCount: configuredLimit(env.INBOUND_MAX_ATTACHMENT_COUNT, DEFAULT_INBOUND_LIMITS.attachmentCount, 100),
      maxAttachmentSize: configuredLimit(env.INBOUND_MAX_ATTACHMENT_BYTES, DEFAULT_INBOUND_LIMITS.attachmentBytes, DEFAULT_INBOUND_LIMITS.attachmentBytes),
      maxAttachmentTotalSize: configuredLimit(env.INBOUND_MAX_ATTACHMENT_TOTAL_BYTES, DEFAULT_INBOUND_LIMITS.attachmentTotalBytes, DEFAULT_INBOUND_LIMITS.attachmentTotalBytes)
    });
    safeLog('inbound_phase', { correlationId, phase: 'mime_parse', bytes: raw.byteLength, attachments: parsed.attachments.length, durationMs: Date.now() - mimeStartedAt });
  } catch (error) {
    if (error instanceof InboundRawLimitError || error instanceof InboundMimeLimitError || error instanceof InboundMimeParseError) {
      const detail: Record<string, string | number | boolean | null> = {
        correlationId,
        code: error.code,
        durationMs: Date.now() - startedAt,
        bytes: error instanceof InboundRawLimitError ? error.actual : message.rawSize
      };
      if (error instanceof InboundMimeLimitError) {
        if (error.kind === 'attachment_count') detail.count = error.actual;
        else detail.bytes = error.actual;
      }
      safeLog('inbound_rejected', detail);
      message.setReject(rejectReason(error.code));
      return;
    }
    throw error;
  }

  if (raw.byteLength !== message.rawSize && message.rawSize > 0) {
    safeLog('inbound_size_mismatch', { correlationId, declaredBytes: message.rawSize, actualBytes: raw.byteLength });
  }

  const recipient = recipientRoute.recipient;
  const messageId = parsed.messageId ?? message.headers.get('message-id');
  const dedupeKey = await createInboundDedupeKey(messageId, recipient, raw);
  const existing = await findInboundByDedupeKey(env.DB, dedupeKey);
  if (existing) {
    await completeInboundIngestClaimForExistingMessage(env.DB, dedupeKey);
    safeLog('inbound_duplicate', { correlationId, messageId: existing.id, durationMs: Date.now() - startedAt });
    return;
  }

  let quarantined = false;
  try {
    quarantined = Boolean(recipientRoute.ownerUserId && await isBlockedSender(env.DB, recipientRoute.ownerUserId, parsed.hasFromHeader ? (parsed.from?.address ?? '') : message.from));
  } catch {
    safeLog('inbound_blocklist_unavailable', { correlationId, code: 'INBOUND_BLOCKLIST_UNAVAILABLE' });
  }

  const date = toIsoTimestamp(parsed.date ?? message.headers.get('date'));
  const claim = await claimInboundIngest(env.DB, dedupeKey, (storageId) => `inbound/${date.slice(0, 10)}/${storageId}/message.eml`);
  if (!claim) {
    // The winning invocation may have committed after our first lookup. A
    // processing lease alone is never evidence that the mail was persisted.
    const committed = await findInboundByDedupeKey(env.DB, dedupeKey);
    if (committed) {
      safeLog('inbound_duplicate', { correlationId, messageId: committed.id, durationMs: Date.now() - startedAt });
      return;
    }
    safeLog('inbound_claim_busy', { correlationId, code: 'INBOUND_CLAIM_BUSY', durationMs: Date.now() - startedAt });
    // Keep this as an invocation failure, like other storage failures. An
    // explicit setReject would turn a temporary conflict into a permanent refusal.
    throw new InboundIngestBusyError();
  }
  if (claim.status === 'completed') {
    safeLog('inbound_duplicate', { correlationId, code: 'INBOUND_CLAIM_COMPLETED', durationMs: Date.now() - startedAt });
    return;
  }
  const storageId = claim.storageId;
  const claimedExisting = await findInboundByDedupeKey(env.DB, dedupeKey);
  if (claimedExisting) {
    await completeInboundIngestClaim(env.DB, dedupeKey, claim.claimToken);
    safeLog('inbound_duplicate', { correlationId, code: 'INBOUND_MESSAGE_EXISTS', durationMs: Date.now() - startedAt });
    return;
  }
  const rawKey = `inbound/${date.slice(0, 10)}/${storageId}/message.eml`;
  const ownerUserId = recipientRoute.ownerUserId;
  let telegramOwnerUserId: string | null = null;
  const telegramConfig = environment === 'production' ? resolveTelegramConfig(env) : null;
  if (telegramConfig?.ready && !quarantined) {
    try {
      if (await hasTelegramTables(env.DB)) telegramOwnerUserId = recipientRoute.ownerUserId;
    } catch {
      // Telegram is an optional secondary channel. A missing or unavailable
      // notification schema must never reject accepted inbound mail.
      telegramOwnerUserId = null;
    }
  }
  const ownerKey = ownerUserId ?? 'unassigned';
  const writtenKeys = [rawKey];
  const projected = projectBody(parsed.text, parsed.html, parsed.snippet || '(empty body)');
  let attachmentRows: Array<{
    id: string; userId: string; messageId: string; filename: string; contentType: string;
    size: number; inline: boolean; contentId: string | null; r2Key: string; sha256: string; content: Uint8Array;
  }> = [];
  let d1Finalized = false;
  let bodyObject: Awaited<ReturnType<typeof prepareBodyObject>> = null;
  try {
    attachmentRows = await Promise.all(parsed.attachments.map(async (attachment, index) => {
      const id = `${storageId.slice(0, 24)}-${String(index + 1).padStart(3, '0')}`;
      const filename = sanitizeFilename(attachment.filename);
      const r2Key = `inbound/${date.slice(0, 10)}/${storageId}/attachments/${id}/${encodeURIComponent(filename)}`;
      writtenKeys.push(r2Key);
      return { id, userId: ownerKey, messageId: storageId, filename, contentType: attachment.mimeType,
        size: attachment.size, inline: attachment.inline, contentId: attachment.contentId, r2Key,
        sha256: await sha256Hex(attachment.content), content: attachment.content };
    }));
    try {
      bodyObject = await prepareBodyObject('email_message', storageId, parsed.text, parsed.html);
    } catch (error) {
      if (!(error instanceof BodyCanonicalLimitError)) throw error;
      // The original RFC822 object remains the lossless source of truth. For
      // unusually expansive MIME decoding, persist bounded projections rather
      // than failing before the raw message reaches R2.
      safeLog('inbound_body_projection_only', {
        correlationId,
        code: error.code,
        bytes: error.actual,
        limit: error.limit
      });
      bodyObject = null;
    }
    if (bodyObject) writtenKeys.push(bodyObject.key);
    const r2StartedAt = Date.now();
    await env.BUCKET.put(rawKey, raw, {
      sha256: await sha256Hex(raw),
      httpMetadata: { contentType: 'message/rfc822' },
      customMetadata: { messageId: storageId }
    });
    if (bodyObject) await putBodyObject(env.BUCKET, bodyObject);
    await Promise.all(attachmentRows.map((attachment) => env.BUCKET.put(attachment.r2Key, attachment.content, {
      sha256: attachment.sha256,
      httpMetadata: { contentType: attachment.contentType },
      customMetadata: { messageId: storageId, attachmentId: attachment.id, sha256: attachment.sha256 }
    })));
    safeLog('inbound_phase', { correlationId, phase: 'r2_persist', bytes: raw.byteLength, attachments: attachmentRows.length, durationMs: Date.now() - r2StartedAt });

    const senderAddress = parsed.hasFromHeader ? (parsed.from?.address ?? '') : message.from;
    const from = addressLabel(parsed.from, parsed.hasFromHeader ? '' : message.from);
    const subject = parsed.subject.trim() || message.headers.get('subject')?.trim() || '(no subject)';
    const toAddresses = canonicalAddresses(parsed.to);
    const ccAddresses = canonicalAddresses(parsed.cc);
    const replyToAddresses = canonicalAddresses(parsed.replyTo);
    const coreStatements = [insertInboundMessage(env.DB, {
      id: storageId,
      messageId,
      from,
      to: recipient,
      cc: serializeAddressList(ccAddresses) || addressList(parsed.cc),
      toJson: serializeAddressJson(toAddresses),
      ccJson: serializeAddressJson(ccAddresses),
      replyToJson: serializeAddressJson(replyToAddresses),
      returnPath: parsed.returnPath,
      deliveredTo: parsed.deliveredTo,
      headersJson: JSON.stringify(parsed.headers),
      authenticationResultsJson: JSON.stringify(parsed.authenticationResults),
      subject,
      timestamp: date,
      snippet: projected.snippet,
      // D1 is a bounded projection in every case. When the canonical body
      // is too large for R2, the raw RFC822 object above remains the lossless
      // source of truth and these columns must not retain the unbounded MIME
      // decode.
      textBody: projected.textBody,
      htmlBody: projected.htmlBody,
      inReplyTo: parsed.inReplyTo,
      references: parsed.references,
      threadKey: inboundThreadKey({ messageId, inReplyTo: parsed.inReplyTo, references: parsed.references, subject, from: isValidMailboxEmail(senderAddress) ? senderAddress : `message:email:${storageId}` }),
      dedupeKey,
      rawKey,
      rawSize: raw.byteLength,
      ownerUserId,
      mailDomainId: recipientRoute.mailDomainId,
      mailAddressId: recipientRoute.mailAddressId,
      recipientStatus: recipientRoute.recipientStatus,
      bodyObjectId: bodyObject?.id ?? null
    }), ...(quarantined && ownerUserId ? [env.DB.prepare(`
      INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(crypto.randomUUID(), ownerUserId, storageId, new Date().toISOString(), new Date().toISOString(), new Date().toISOString())] : []), ...(bodyObject ? [insertBodyObject(env.DB, {
      id: bodyObject.id, owner_user_id: ownerUserId, entity_type: 'email_message', entity_id: storageId,
      r2_key: bodyObject.key, size_bytes: bodyObject.sizeBytes, sha256: bodyObject.sha256,
      text_bytes: bodyObject.textBytes, html_bytes: bodyObject.htmlBytes, createdAt: date
    })] : []), ...attachmentRows.map(({ content: _content, ...attachment }) => insertAttachment(env.DB, attachment))];
    const telegramStatement = telegramOwnerUserId ? insertTelegramDeliveryIfEligible(env.DB, {
      deliveryId: crypto.randomUUID(),
      ownerUserId: telegramOwnerUserId,
      emailMessageId: storageId,
      nextAttemptAt: new Date().toISOString(),
      now: new Date().toISOString()
    }) : null;
    const aiStatement = environment === 'production' && ownerUserId && !quarantined
      ? insertMailAiJobIfEligible(env.DB, ownerUserId, storageId) : null;
    const statements = [...coreStatements, ...(telegramStatement ? [telegramStatement] : []), ...(aiStatement ? [aiStatement] : [])];
    const d1StartedAt = Date.now();
    try {
      await env.DB.batch(statements);
    } catch (error) {
      if (!telegramStatement && !aiStatement) throw error;
      // Optional notification/AI queues must not prevent durable mail ingestion.
      safeLog('optional_mail_work_enqueue_failed', { correlationId, code: 'OPTIONAL_ENQUEUE_SKIPPED' });
      await env.DB.batch(coreStatements);
    }
    safeLog('inbound_phase', { correlationId, phase: 'd1_persist', bytes: raw.byteLength, attachments: attachmentRows.length, durationMs: Date.now() - d1StartedAt });
    d1Finalized = true;
    await completeInboundIngestClaim(env.DB, dedupeKey, claim.claimToken);
  } catch (error) {
    let duplicate = false;
    if (isUniqueConstraintError(error)) {
      try {
        duplicate = Boolean(await findInboundByDedupeKey(env.DB, dedupeKey));
      } catch {
        duplicate = false;
      }
    }
    if (!duplicate && !d1Finalized) {
      const rollback = await removeObjects(env.BUCKET, writtenKeys);
      if (rollback.failed > 0) {
        safeLog('inbound_rollback_incomplete', {
          correlationId,
          attemptedObjects: rollback.attempted,
          failedObjects: rollback.failed
        });
      }
      await releaseInboundIngestClaim(env.DB, dedupeKey, claim.claimToken).catch(() => undefined);
    }
    if (duplicate) {
      safeLog('inbound_duplicate', { correlationId, messageId: storageId, durationMs: Date.now() - startedAt });
      return;
    }
    safeLog('inbound_storage_failed', { correlationId, code: 'INBOUND_STORAGE_FAILED', durationMs: Date.now() - startedAt });
    throw error;
  }

  const followUpTasks = environment === 'preview' || quarantined ? [] : [
    (async () => {
      // The owner is resolved from the addressed recipient and is checked
      // again before dispatch. An unowned message never inherits another
      // user's notification preference.
      if (!ownerUserId) return { sent: false, reason: 'Inbound message has no workspace owner.' };
      const owner = await findUserInboundNotificationSettings(env.DB, ownerUserId);
      if (!owner || !isInboundNotificationEnabled(owner)) return { sent: false, reason: 'The owner disabled inbound notifications.' };
      return sendInboundNotification(env, { storageId, from: message.from, to: recipient, subject: parsed.subject || '(no subject)',
        timestamp: date, snippet: parsed.snippet });
    })().catch(() => {
      safeLog('inbound_notification_failed', { correlationId, messageId: storageId });
      return null;
    }),
    ...(telegramOwnerUserId && telegramConfig?.ready ? [dispatchTelegramOutbox(env, { limit: 1, timeBudgetMs: 2_000 }).catch(() => {
      safeLog('telegram_dispatch_quick_failed', { correlationId, messageId: storageId });
      return null;
    })] : []),
    sendAutomaticReply(message, env, storageId).catch(() => {
      safeLog('inbound_auto_reply_failed', { correlationId, messageId: storageId });
      return null;
    })
  ];
  if (ctx) ctx.waitUntil(Promise.all(followUpTasks));
  else await Promise.all(followUpTasks);
  safeLog('inbound_stored', { correlationId, messageId: storageId, rawBytes: raw.byteLength,
    attachments: attachmentRows.length, owned: Boolean(ownerUserId), durationMs: Date.now() - startedAt });
}
