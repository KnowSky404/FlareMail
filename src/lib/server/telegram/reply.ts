import {
  appendComposeSignature,
  createReplyComposeInput,
  fromInboundMessageId,
  isInboundMessageId,
  normalizeMailboxEmail,
  parseAddressJson,
  validateComposeInput,
  type ComposeInput
} from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { findOwnedInboundState } from '$lib/server/db/inbound';
import { ApiError } from '$lib/server/http/api';
import { parseInboundRecipient } from '$lib/server/inbound/recipient';
import { resolveManagedMailSender } from '$lib/server/mail-identities/sending';
import { isOutboundGatewayError, type OutboundMailGateway } from '$lib/server/outbound/gateway';
import { findWorkspaceOutboundSubmission, OutboundRateLimitError, sendWorkspaceMessage } from '$lib/server/workspace/outbound';
import { mapInboundRow, type WorkspaceContext } from '$lib/server/workspace/shared';
import { sha256Base64Url } from './utils';

export const MAX_TELEGRAM_REPLY_LENGTH = 2400;
// Reserve room for the sender, recipient, subject and localized preview labels.
const MAX_PREVIEW_BODY_LENGTH = 2500;
// Match the migration's maximum persisted interaction payload.
const MAX_SNAPSHOT_BYTES = 32 * 1024;
const SUBMISSION_PENDING_MS = 30_000;

export class TelegramReplyError extends Error {
  constructor(
    readonly code: 'message_unavailable' | 'sender_unavailable' | 'invalid_reply' | 'preview_too_large' | 'snapshot_changed' | 'rate_limited' | 'submission_unavailable',
    readonly retryAfterSeconds?: number
  ) {
    super(code);
    this.name = 'TelegramReplyError';
  }
}

export interface TelegramReplyMetadata {
  senderEmail: string;
  recipientEmail: string;
  subject: string;
}

export interface TelegramReplySnapshot extends TelegramReplyMetadata {
  senderName: string;
  /** Keep the exact input for the edit step. The compose input contains the normalized version. */
  body: string;
  previewBody: string;
  /** Binds the confirmation to the normalized compose and RFC fields. */
  composeFingerprint: string;
}

export interface TelegramReplySubmission {
  state: 'submitting' | 'submitted' | 'delivered' | 'failed' | 'unknown';
  messageId: string;
}

async function loadReplySource(env: CloudflareEnv, context: WorkspaceContext, messageId: string) {
  if (!env.DB || context.storage !== 'd1' || !isInboundMessageId(messageId)) {
    throw new TelegramReplyError('message_unavailable');
  }
  const row = await findOwnedInboundState(env.DB, context.userId, fromInboundMessageId(messageId), {
    includeBody: false, includeReplyTo: true
  });
  if (!row || row.quarantined_at) throw new TelegramReplyError('message_unavailable');
  if (!row.mail_address_id) throw new TelegramReplyError('sender_unavailable');
  const sender = await resolveManagedMailSender(env.DB, context.userId, row.mail_address_id).catch((error: unknown) => {
    if (error instanceof ApiError) throw new TelegramReplyError('sender_unavailable');
    throw error;
  });
  const recipient = parseInboundRecipient(row.to);
  const senderEmail = normalizeMailboxEmail(sender.address.email);
  // Inbound routing retains the full envelope address even when a plus alias matched the managed base.
  if (!recipient || (senderEmail !== recipient.recipient && senderEmail !== recipient.base)) {
    throw new TelegramReplyError('sender_unavailable');
  }
  const message = mapInboundRow(row, context.profile);
  const compose = createReplyComposeInput(message, '', { replyTo: parseAddressJson(row.reply_to_json) });
  return { compose, sender: sender.address };
}

export async function getTelegramReplyMetadata(env: CloudflareEnv, context: WorkspaceContext, messageId: string): Promise<TelegramReplyMetadata> {
  const { compose, sender } = await loadReplySource(env, context, messageId);
  const validated = validateComposeInput(compose);
  if (!validated.ok) throw new TelegramReplyError('invalid_reply');
  return { senderEmail: sender.email, recipientEmail: validated.value.toEmail ?? '', subject: validated.value.subject };
}

async function buildTelegramReply(env: CloudflareEnv, context: WorkspaceContext, messageId: string, body: string): Promise<{ snapshot: TelegramReplySnapshot; input: ComposeInput }> {
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_TELEGRAM_REPLY_LENGTH) {
    throw new TelegramReplyError('invalid_reply');
  }
  const { compose, sender } = await loadReplySource(env, context, messageId);
  const validated = validateComposeInput({ ...compose, body });
  if (!validated.ok) throw new TelegramReplyError('invalid_reply');
  const input = validated.value;
  const previewBody = appendComposeSignature(input.body, sender.signature);
  if (previewBody.length > MAX_PREVIEW_BODY_LENGTH) throw new TelegramReplyError('preview_too_large');
  const snapshot: TelegramReplySnapshot = {
    senderEmail: sender.email,
    recipientEmail: input.toEmail ?? '',
    subject: input.subject,
    senderName: sender.display_name || sender.local_part,
    body,
    previewBody,
    composeFingerprint: await sha256Base64Url(JSON.stringify(input))
  };
  if (utf8ByteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES) {
    throw new TelegramReplyError('preview_too_large');
  }
  return { snapshot, input };
}

export async function prepareTelegramReply(env: CloudflareEnv, context: WorkspaceContext, messageId: string, body: string): Promise<TelegramReplySnapshot> {
  return (await buildTelegramReply(env, context, messageId, body)).snapshot;
}

function replyRequestId(requestId: string) {
  if (!/^[A-Za-z0-9_-]{1,96}$/u.test(requestId)) throw new TelegramReplyError('invalid_reply');
  return `telegram:${requestId}`;
}

export async function getTelegramReplySubmission(env: CloudflareEnv, context: WorkspaceContext, requestId: string): Promise<TelegramReplySubmission | null> {
  const persisted = await findWorkspaceOutboundSubmission(env, context, replyRequestId(requestId));
  if (!persisted) return null;
  const { delivery, messageId } = persisted;
  if (!delivery) return { state: 'unknown', messageId };

  switch (delivery.status) {
    case 'delivered': return { state: 'delivered', messageId };
    case 'submitted':
    case 'sent': return { state: 'submitted', messageId };
    case 'delayed': {
      if (delivery.provider_message_id) return { state: 'submitted', messageId };
      const remoteStatus = delivery.remote_status ?? 0;
      const uncertain = (remoteStatus >= 200 && remoteStatus < 300) || remoteStatus >= 500;
      return { state: uncertain ? 'unknown' : 'failed', messageId };
    }
    case 'failed':
    case 'bounced':
    case 'complained':
    case 'suppressed': return { state: 'failed', messageId };
    case 'submitting': {
      const startedAt = Date.parse(delivery.attempt_started_at ?? '');
      const age = Date.now() - startedAt;
      const pending = !delivery.last_error && age >= 0 && age < SUBMISSION_PENDING_MS;
      return { state: pending ? 'submitting' : 'unknown', messageId };
    }
    default: return { state: 'unknown', messageId };
  }
}

/** Submit the confirmed snapshot, never regenerating an idempotency key for the same action. */
export async function sendTelegramReply(
  env: CloudflareEnv,
  context: WorkspaceContext,
  messageId: string,
  snapshot: TelegramReplySnapshot,
  requestId: string,
  assertAuthorized: () => Promise<void>,
  gateway?: OutboundMailGateway
): Promise<TelegramReplySubmission> {
  await assertAuthorized();
  const existing = await getTelegramReplySubmission(env, context, requestId);
  if (existing) return existing;

  const checkSnapshot = async () => {
    const current = await buildTelegramReply(env, context, messageId, snapshot.body);
    if (JSON.stringify(current.snapshot) !== JSON.stringify(snapshot)) throw new TelegramReplyError('snapshot_changed');
    return current;
  };
  const current = await checkSnapshot();
  await assertAuthorized();
  try {
    await sendWorkspaceMessage(env, context, current.input, {
      requestId: replyRequestId(requestId),
      gateway,
      beforeProviderSubmit: async (message) => {
        if (message.fromEmail !== snapshot.senderEmail || message.fromName !== snapshot.senderName || message.body !== snapshot.previewBody) {
          throw new TelegramReplyError('snapshot_changed');
        }
        await checkSnapshot();
        await assertAuthorized();
      }
    });
  } catch (error) {
    if (error instanceof OutboundRateLimitError) throw new TelegramReplyError('rate_limited', error.retryAfterSeconds);
    if (error instanceof TelegramReplyError) throw error;
    const result = await getTelegramReplySubmission(env, context, requestId);
    if (result) return result.state === 'submitting' ? { ...result, state: 'unknown' } : result;
    if (isOutboundGatewayError(error) && error.kind === 'configuration') throw new TelegramReplyError('submission_unavailable');
    throw error;
  }
  const result = await getTelegramReplySubmission(env, context, requestId);
  if (!result) throw new Error('Persisted Telegram reply is unavailable.');
  return result;
}
