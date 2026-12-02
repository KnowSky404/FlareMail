import { mailInboxCategories, toInboundMessageId } from '$lib/domain/mail';
import { createTranslator, normalizeLocale, type MessageKey, type Translator } from '$lib/i18n';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import {
  consumeTelegramActionLimit, findTelegramBindingByChat,
  type TelegramBindingRow
} from '$lib/server/db/telegram';
import {
  attachTelegramInteractionMessage, claimTelegramInteraction, createTelegramInteraction, finishTelegramInteraction,
  getTelegramInteraction, getTelegramReplyDelivery, getTelegramReplyPrompt, isTelegramInteractionAuthorized,
  NOTIFICATION_ACTION_TTL_MS, telegramInteractionScope, telegramMutationAuthorizationPredicate,
  type TelegramCapability, type TelegramInteractionScope
} from '$lib/server/db/telegram-interactions';
import { findUserById } from '$lib/server/db/users';
import { ApiError } from '$lib/server/http/api';
import { mapUserRowToProfile, type WorkspaceContext } from '$lib/server/workspace/shared';
import {
  editTelegramMessageReplyMarkup, editTelegramMessageText, sendTelegramMessage, TelegramApiError,
  type TelegramFetch, type TelegramInlineKeyboardMarkup
} from './api';
import {
  getTelegramSenderStatus, listTelegramMailLabels, mutateTelegramMail, readTelegramBodyPage, readTelegramMail,
  type TelegramMailMutation, type TelegramMailState
} from './mail-actions';
import { telegramMailButton } from './message';
import {
  getTelegramReplyMetadata, getTelegramReplySubmission, prepareTelegramReply, sendTelegramReply,
  TelegramReplyError, type TelegramReplyMetadata, type TelegramReplySnapshot, type TelegramReplySubmission
} from './reply';
import type { TelegramCallbackUpdate, TelegramUserMessageUpdate } from './update';
import { isTelegramCallbackDataLengthValid, truncateTelegramText } from './utils';

type Action =
  | { kind: 'main' | 'more' | 'category' | 'reply' | 'close' | 'cancel' }
  | { kind: 'body'; page: number; fromNotification?: true }
  | { kind: 'labels'; page: number }
  | { kind: 'confirm'; mutation: Extract<TelegramMailMutation, { kind: 'block' }> | { kind: 'trash' }; version: string | null }
  | { kind: 'mutate'; mutation: TelegramMailMutation; version: string | null };

type MenuRow = Array<{ text: string; action: Action }>;
type MenuPayload = { actions: Action[] };
type Runtime = {
  env: CloudflareEnv;
  scope: TelegramInteractionScope;
  binding: TelegramBindingRow;
  workspace: WorkspaceContext;
  appBaseUrl: string;
  t: Translator;
  fetchImpl?: TelegramFetch;
};

class InteractionDenied extends Error {}

export function encodeTelegramCallback(id: string, slot: number) {
  const value = `t1:${id}:${slot}`;
  if (!isTelegramCallbackDataLengthValid(value) || !parseTelegramCallback(value)) throw new Error('Invalid Telegram callback.');
  return value;
}

export function parseTelegramCallback(data: string) {
  if (!isTelegramCallbackDataLengthValid(data)) return null;
  const match = /^t1:([a-f0-9]{32}):([0-9]|[1-2][0-9]|3[01])$/u.exec(data);
  return match ? { id: match[1], slot: Number(match[2]) } : null;
}

function buildKeyboard(id: string, rows: MenuRow[], emailId: string, runtime: Runtime): TelegramInlineKeyboardMarkup {
  let slot = 0;
  return {
    inline_keyboard: [
      ...rows.map((row) => row.map(({ text }) => ({
        text: truncateTelegramText(text, 64), callback_data: encodeTelegramCallback(id, slot++)
      }))),
      [telegramMailButton(runtime.appBaseUrl, emailId, runtime.t)]
    ]
  };
}

function workspaceFor(user: NonNullable<Awaited<ReturnType<typeof findUserById>>>): WorkspaceContext {
  return {
    id: '', userId: user.id, storage: 'd1', profile: mapUserRowToProfile(user),
    incomingSequence: user.incoming_sequence, createdAt: '', updatedAt: ''
  };
}

async function runtimeFor(env: CloudflareEnv, binding: TelegramBindingRow, identity: string, appBaseUrl: string, fetchImpl?: TelegramFetch) {
  const scope = telegramInteractionScope(binding, identity);
  if (!scope || !await isTelegramInteractionAuthorized(env.DB, scope)) return null;
  const user = await findUserById(env.DB, scope.ownerId);
  if (!user) return null;
  const runtime: Runtime = { env, scope, binding, workspace: workspaceFor(user), appBaseUrl, t: createTranslator(normalizeLocale(binding.locale)), fetchImpl };
  return runtime;
}

async function assertAuthorized(runtime: Runtime, capability?: TelegramCapability, emailId?: string) {
  if (await isTelegramInteractionAuthorized(runtime.env.DB, runtime.scope, capability, emailId)) return;
  if (emailId && await isTelegramInteractionAuthorized(runtime.env.DB, runtime.scope, capability)) {
    throw new ApiError(404, 'MAILBOX_MESSAGE_NOT_FOUND', 'Mail message is unavailable.');
  }
  throw new InteractionDenied();
}

function mainRows(runtime: Runtime, mail: TelegramMailState): MenuRow[] {
  const { binding, t } = runtime;
  const organize = binding.organize_enabled === 1;
  const rows: MenuRow[] = [];
  const mutation = (text: string, value: TelegramMailMutation) => ({
    text, action: { kind: 'mutate' as const, mutation: value, version: mail.version }
  });
  if (mail.trashed) return organize ? [[mutation(t('telegramBot.restore'), { kind: 'restore', deletedAt: mail.deletedAt })]] : [];
  const message = mail.message;
  const readReply: MenuRow = [];
  if (binding.body_enabled === 1) readReply.push({ text: t('telegramBot.readBody'), action: { kind: 'body', page: 0, fromNotification: true } });
  if (binding.reply_enabled === 1 && message.recipientAddressId) readReply.push({ text: t('telegramBot.reply'), action: { kind: 'reply' } });
  if (readReply.length) rows.push(readReply);
  if (organize) {
    rows.push([
      mutation(t(message.read ? 'telegramBot.markUnread' : 'telegramBot.markRead'), { kind: 'read', enabled: !message.read }),
      ...(!message.archivedAt ? [{
        text: t('telegramBot.category', { value: t(`mail.category.${message.inboxCategory ?? 'primary'}`) }),
        action: { kind: 'category' as const }
      }] : [])
    ], [
      mutation(t(message.starred ? 'telegramBot.unstar' : 'telegramBot.star'), { kind: 'star', enabled: !message.starred }),
      mutation(t(message.archivedAt ? 'telegramBot.unarchive' : 'telegramBot.archive'), { kind: 'archive', enabled: !message.archivedAt })
    ]);
  }
  if (organize || binding.block_sender_enabled === 1) rows.push([{ text: t('telegramBot.more'), action: { kind: 'more' } }]);
  return rows;
}

export async function buildTelegramNotificationActions(env: CloudflareEnv, input: {
  binding: TelegramBindingRow; botIdentity: string; appBaseUrl: string; emailId: string; deliveryId: string;
}) {
  const runtime = await runtimeFor(env, input.binding, input.botIdentity, input.appBaseUrl);
  if (!runtime) return null;
  const mail = await readTelegramMail(env, runtime.workspace, toInboundMessageId(input.emailId));
  if (!mail?.message) return null;
  const rows = mainRows(runtime, mail);
  if (!rows.length) return null;
  const id = await createTelegramInteraction(env.DB, runtime.scope, {
    kind: 'menu', emailId: input.emailId, deliveryId: input.deliveryId, ttlMs: NOTIFICATION_ACTION_TTL_MS,
    payload: { actions: rows.flat().map(({ action }) => action) }
  });
  return id ? {
    id, markup: buildKeyboard(id, rows, input.emailId, runtime),
    botIdentity: input.botIdentity, interactionVersion: runtime.scope.interactionVersion
  } : null;
}

function onlyWeb(runtime: Runtime, emailId: string): TelegramInlineKeyboardMarkup {
  return { inline_keyboard: [[telegramMailButton(runtime.appBaseUrl, emailId, runtime.t)]] };
}

async function feedback(runtime: Runtime, key: MessageKey, emailId?: string) {
  await sendTelegramMessage(runtime.env, {
    chatId: runtime.scope.chatId, text: runtime.t(key), disableWebPagePreview: true,
    protectContent: true, replyMarkup: emailId ? onlyWeb(runtime, emailId) : undefined
  }, runtime).catch(() => undefined);
}

async function publishMenu(runtime: Runtime, emailId: string, rows: MenuRow[], input: {
  messageId?: string; text?: string; capability?: TelegramCapability; kind?: 'reply_confirm';
  payload?: TelegramReplySnapshot; fallback?: MessageKey; ttlMs?: number; verifyMail?: boolean;
}) {
  const id = rows.length ? await createTelegramInteraction(runtime.env.DB, runtime.scope, {
    emailId, kind: input.kind ?? 'menu', messageId: input.messageId, ttlMs: input.ttlMs,
    payload: input.payload ?? { actions: rows.flat().map(({ action }) => action) }
  }) : null;
  if (rows.length && !id) throw new InteractionDenied();
  const replyMarkup = id ? buildKeyboard(id, rows, emailId, runtime) : onlyWeb(runtime, emailId);
  const chatId = runtime.scope.chatId;
  await assertAuthorized(runtime, input.capability, input.verifyMail ? emailId : undefined);
  if (input.messageId) {
    try {
      if (input.text) {
        await editTelegramMessageText(runtime.env, { chatId, messageId: input.messageId, text: input.text, replyMarkup }, runtime);
      } else {
        await editTelegramMessageReplyMarkup(runtime.env, { chatId, messageId: input.messageId, replyMarkup }, runtime);
      }
    } catch (error) {
      // Never repeat a mailbox write or disclose content in the fallback.
      if (!(error instanceof TelegramApiError) || error.kind !== 'permanent') throw error;
      await assertAuthorized(runtime, input.capability);
      await feedback(runtime, input.fallback ?? 'telegramBot.expired', emailId);
      return false;
    }
    return true;
  }
  const sent = await sendTelegramMessage(runtime.env, {
    chatId, text: input.text ?? runtime.t('telegramBot.actions'), replyMarkup, protectContent: true, disableWebPagePreview: true
  }, runtime);
  if (id) await attachTelegramInteractionMessage(runtime.env.DB, id, sent.messageId);
  return true;
}

function button(t: Translator, key: MessageKey, action: Action) {
  return { text: t(key), action };
}

function pageRow(t: Translator, kind: 'body' | 'labels', page: number, totalPages: number): MenuRow {
  const result: MenuRow = [];
  if (page > 0) result.push(button(t, 'telegramBot.prev', { kind, page: page - 1 }));
  if (page + 1 < totalPages) result.push(button(t, 'telegramBot.next', { kind, page: page + 1 }));
  return result;
}

async function renderMain(runtime: Runtime, emailId: string, messageId: string, mail: TelegramMailState | null, status?: MessageKey, fallback = status) {
  return publishMenu(runtime, emailId, mail ? mainRows(runtime, mail) : [], {
    messageId, text: status ? runtime.t(status) : undefined, fallback,
    ttlMs: NOTIFICATION_ACTION_TTL_MS
  });
}

async function rateLimit(runtime: Runtime, action: string, limit: number, windowMs: number) {
  if (!(await consumeTelegramActionLimit(runtime.env.DB, runtime.scope.ownerId, action, Date.now(), windowMs, limit)).allowed) {
    throw new ApiError(429, 'TELEGRAM_INTERACTION_LIMIT', 'Telegram interaction limit exceeded.');
  }
}

function replyHeader(t: Translator, key: 'telegramBot.replyTitle' | 'telegramBot.preview', value: TelegramReplyMetadata) {
  return [t(key), t('telegramBot.sender', { value: value.senderEmail }),
    t('telegramBot.recipient', { value: value.recipientEmail }), t('telegramBot.subject', { value: value.subject })].join('\n');
}

async function openReplyPrompt(runtime: Runtime, emailId: string, previous?: TelegramReplySnapshot) {
  await rateLimit(runtime, 'interaction-reply', 12, 10 * 60_000);
  await assertAuthorized(runtime, 'reply');
  const info = await getTelegramReplyMetadata(runtime.env, runtime.workspace, toInboundMessageId(emailId));
  const id = await createTelegramInteraction(runtime.env.DB, runtime.scope, { kind: 'reply_input', emailId });
  if (!id) throw new InteractionDenied();
  await assertAuthorized(runtime, 'reply', emailId);
  const text = [replyHeader(runtime.t, 'telegramBot.replyTitle', info),
    runtime.t(previous ? 'telegramBot.forceReplyEdit' : 'telegramBot.forceReply'),
    ...(previous ? [previous.body] : [])].join('\n\n');
  const sent = await sendTelegramMessage(runtime.env, {
    chatId: runtime.scope.chatId, text, disableWebPagePreview: true, protectContent: true,
    replyMarkup: { force_reply: true }
  }, runtime);
  await attachTelegramInteractionMessage(runtime.env.DB, id, sent.messageId);
}

function submissionKey(result: TelegramReplySubmission | null, executing = false): MessageKey {
  if (!result) return executing ? 'telegramBot.submitting' : 'telegramBot.sendUnknown';
  return {
    submitting: 'telegramBot.submitting', submitted: 'telegramBot.submitted', delivered: 'telegramBot.delivered',
    failed: 'telegramBot.sendFailed', unknown: 'telegramBot.sendUnknown'
  }[result.state] as MessageKey;
}

function errorKey(error: unknown): MessageKey {
  if (error instanceof InteractionDenied) return 'telegramBot.expired';
  if (error instanceof TelegramReplyError) {
    return {
      message_unavailable: 'telegramBot.unavailable', sender_unavailable: 'telegramBot.senderUnavailable',
      invalid_reply: 'telegramBot.invalidReply', preview_too_large: 'telegramBot.invalidReply',
      snapshot_changed: 'telegramBot.changedReply', rate_limited: 'telegramBot.limited',
      submission_unavailable: 'telegramBot.submissionUnavailable'
    }[error.code] as MessageKey;
  }
  if (error instanceof ApiError) {
    if (error.status === 409) return 'telegramBot.stale';
    if (error.status === 404) return 'telegramBot.unavailable';
    if (error.status === 429) return 'telegramBot.limited';
  }
  return 'telegramBot.failed';
}

function capabilityFor(action: Action): TelegramCapability | undefined {
  switch (action.kind) {
    case 'body': return 'body';
    case 'reply': return 'reply';
    case 'category':
    case 'labels': return 'organize';
    case 'confirm':
    case 'mutate': return action.mutation.kind === 'block' ? 'block' : 'organize';
  }
}

async function handleMenuAction(runtime: Runtime, emailId: string, messageId: string, action: Action) {
  const { env, workspace, t } = runtime;
  const mailId = toInboundMessageId(emailId);
  const capability = capabilityFor(action);
  await assertAuthorized(runtime, capability);
  if (action.kind === 'mutate') {
    const mutationCapability = action.mutation.kind === 'block' ? 'block' : 'organize';
    const mail = await mutateTelegramMail(env, workspace, mailId, action.mutation,
      () => assertAuthorized(runtime, mutationCapability), action.version,
      telegramMutationAuthorizationPredicate(runtime.scope, mutationCapability));
    const status = action.mutation.kind === 'trash' ? 'telegramBot.trashed' : 'telegramBot.done';
    // Keep original notification text if this is a quick read/star/archive action.
    const isConfirmation = action.mutation.kind === 'trash' || action.mutation.kind === 'block' || action.mutation.kind === 'restore';
    try {
      const edited = await renderMain(runtime, emailId, messageId, mail, isConfirmation ? status : undefined, status);
      if (edited && !isConfirmation) {
        await assertAuthorized(runtime, capability);
        await feedback(runtime, status);
      }
    } catch (error) {
      if (!(error instanceof TelegramApiError && error.kind === 'rate_limited') &&
          await isTelegramInteractionAuthorized(env.DB, runtime.scope, capability).catch(() => false)) {
        await feedback(runtime, status, emailId);
      }
    }
    return;
  }
  if (action.kind === 'close' || action.kind === 'cancel') {
    await publishMenu(runtime, emailId, [], { messageId, text: t(action.kind === 'close' ? 'telegramBot.closed' : 'telegramBot.cancelled') });
    return;
  }

  const mail = await readTelegramMail(env, workspace, mailId);
  if (!mail?.message) {
    await renderMain(runtime, emailId, messageId, mail, mail?.trashed ? 'telegramBot.trashed' : 'telegramBot.unavailable');
    return;
  }
  const back = [button(t, 'telegramBot.back', { kind: 'main' })];
  const message = mail.message;

  switch (action.kind) {
    case 'main':
      await renderMain(runtime, emailId, messageId, mail);
      break;
    case 'more': {
      const rows: MenuRow[] = [];
      if (runtime.binding.organize_enabled === 1) {
        rows.push([button(t, 'telegramBot.labels', { kind: 'labels', page: 0 })],
          [button(t, 'telegramBot.trash', { kind: 'confirm', mutation: { kind: 'trash' }, version: mail.version })]);
      }
      if (runtime.binding.block_sender_enabled === 1) {
        const sender = await getTelegramSenderStatus(env, workspace, mailId);
        if (sender) {
          const mutation = {
            kind: 'block' as const, address: sender.address, enabled: !sender.blocked, blockedAt: sender.blockedAt
          };
          rows.push([button(t, sender.blocked ? 'telegramBot.unblock' : 'telegramBot.block',
            { kind: sender.blocked ? 'mutate' : 'confirm', mutation, version: mail.version })]);
        }
      }
      await publishMenu(runtime, emailId, [...rows, back], { messageId });
      break;
    }
    case 'category': {
      if (message.archivedAt) throw new ApiError(409, 'MAILBOX_STATE_CHANGED', 'The mail state changed.');
      const fromCategory = message.inboxCategory ?? 'primary';
      const entry = (category: typeof fromCategory | null) => ({
        text: category ? `${category === fromCategory ? '✓ ' : ''}${t(`mail.category.${category}`)}` : t('telegramBot.autoCategory'),
        action: { kind: 'mutate' as const, mutation: {
          kind: 'category' as const, category, fromCategory, fromOverride: message.inboxCategoryOverride ?? null
        }, version: mail.version }
      });
      const rows = [mailInboxCategories.slice(0, 2).map(entry), mailInboxCategories.slice(2, 4).map(entry),
        mailInboxCategories.slice(4).map(entry), [entry(null)], back];
      await publishMenu(runtime, emailId, rows, { messageId, capability });
      break;
    }
    case 'confirm': {
      if (mail.version !== action.version) throw new ApiError(409, 'MAILBOX_STATE_CHANGED', 'The mail state changed.');
      const text = action.mutation.kind === 'block'
        ? t('telegramBot.blockPrompt', { address: action.mutation.address })
        : t('telegramBot.trashPrompt');
      await renderMain(runtime, emailId, messageId, mail);
      await publishMenu(runtime, emailId, [
        [button(t, 'telegramBot.confirm', { ...action, kind: 'mutate' }), button(t, 'telegramBot.cancel', { kind: 'cancel' })]
      ], { text, capability, verifyMail: true });
      break;
    }
    case 'labels': {
      const labels = await listTelegramMailLabels(env, workspace, mailId, action.page);
      const rows: MenuRow[] = labels.items.map((label) => [{
        text: `${label.enabled ? '✓ ' : ''}${label.name}`,
        action: { kind: 'mutate', mutation: { kind: 'label', labelId: label.id, enabled: !label.enabled, linkedAt: label.linkedAt }, version: mail.version }
      }]);
      const navigation = pageRow(t, 'labels', labels.page, labels.totalPages);
      if (navigation.length) rows.push(navigation);
      if (!labels.items.length) await feedback(runtime, 'telegramBot.noLabels');
      await publishMenu(runtime, emailId, [...rows, back], { messageId, capability });
      break;
    }
    case 'body': {
      await rateLimit(runtime, 'interaction-body', 12, 60_000);
      const body = await readTelegramBodyPage(env, workspace, mailId, action.page, AbortSignal.timeout(5_000));
      const navigation = pageRow(t, 'body', body.page, body.totalPages);
      if (action.fromNotification) await renderMain(runtime, emailId, messageId, mail);
      // Page navigation edits the body message and preserves the notification.
      await publishMenu(runtime, emailId, [...(navigation.length ? [navigation] : []), [button(t, 'telegramBot.close', { kind: 'close' })]], {
        text: [t('telegramBot.page', { page: body.page + 1, total: body.totalPages }), body.text,
          ...(body.truncated ? [t('telegramBot.truncated')] : [])].join('\n\n'),
        messageId: action.fromNotification ? undefined : messageId, capability, verifyMail: true
      });
      break;
    }
    case 'reply':
      await renderMain(runtime, emailId, messageId, mail);
      await openReplyPrompt(runtime, emailId);
      break;
  }
}

export async function handleTelegramInteraction(
  env: CloudflareEnv, update: TelegramCallbackUpdate | TelegramUserMessageUpdate,
  config: { identity: string; appBaseUrl: string; fetchImpl?: TelegramFetch }
) {
  const binding = await findTelegramBindingByChat(env.DB, update.chatId);
  if (!binding || binding.telegram_user_id !== update.userId) return;
  const runtime = await runtimeFor(env, binding, config.identity, config.appBaseUrl, config.fetchImpl);
  if (!runtime) {
    if (update.kind === 'callback' &&
        (await consumeTelegramActionLimit(env.DB, binding.user_id, 'interaction-feedback', Date.now(), 60_000, 3)).allowed) {
      await sendTelegramMessage(env, {
        chatId: update.chatId, text: createTranslator(normalizeLocale(binding.locale))('telegramBot.expired'), disableWebPagePreview: true
      }, config).catch(() => undefined);
    }
    return;
  }

  let interactionId: string | undefined;
  let sending = false;
  let emailId: string | undefined;
  try {
    await rateLimit(runtime, 'interaction-update', 50, 60_000);
    if (update.kind === 'message') {
      if (!update.replyToMessageId || update.text === null) return;
      await assertAuthorized(runtime, 'reply');
      const parent = await getTelegramReplyPrompt(env.DB, runtime.scope, update.replyToMessageId);
      emailId = parent ? parent.email_message_id : await getTelegramReplyDelivery(env.DB, runtime.scope, update.replyToMessageId) ?? undefined;
      if (!emailId) return;
      const cancel = update.text.trim().toLowerCase() === '/cancel';
      if (!parent) await rateLimit(runtime, 'interaction-reply', 12, 10 * 60_000);
      if (parent && !await claimTelegramInteraction(env.DB, runtime.scope, parent, null, 'reply')) throw new InteractionDenied();
      interactionId = parent?.id;
      if (cancel && parent) {
        await finishTelegramInteraction(env.DB, parent.id, 'cancelled');
        await feedback(runtime, 'telegramBot.cancelled');
        return;
      }
      try {
        const snapshot = await prepareTelegramReply(env, runtime.workspace, toInboundMessageId(emailId), update.text);
        const t = runtime.t;
        await publishMenu(runtime, emailId, [
          [button(t, 'telegramBot.send', { kind: 'main' }), button(t, 'telegramBot.edit', { kind: 'reply' })],
          [button(t, 'telegramBot.cancel', { kind: 'cancel' })]
        ], { text: `${replyHeader(t, 'telegramBot.preview', snapshot)}\n\n${snapshot.previewBody}`,
          kind: 'reply_confirm', payload: snapshot, capability: 'reply', verifyMail: true });
      } catch (error) {
        if (parent && error instanceof TelegramReplyError && ['invalid_reply', 'preview_too_large'].includes(error.code)) {
          await openReplyPrompt(runtime, emailId);
        }
        throw error;
      }
      if (interactionId) await finishTelegramInteraction(env.DB, interactionId, 'completed');
      return;
    }

    const parsed = parseTelegramCallback(update.data);
    if (!parsed) throw new InteractionDenied();
    const row = await getTelegramInteraction(env.DB, runtime.scope, parsed.id, update.messageId);
    if (!row || row.expires_at <= new Date().toISOString() || row.kind === 'reply_input') throw new InteractionDenied();
    emailId = row.email_message_id;
    if (row.kind === 'reply_confirm') {
      if (parsed.slot > 2) throw new InteractionDenied();
      await assertAuthorized(runtime, 'reply');
      if (!await claimTelegramInteraction(env.DB, runtime.scope, row, parsed.slot, 'reply')) {
        if (parsed.slot === 0) {
          const latest = await getTelegramInteraction(env.DB, runtime.scope, row.id, update.messageId);
          if (latest?.selected_slot === 0) {
            const status = await getTelegramReplySubmission(env, runtime.workspace, row.id);
            await assertAuthorized(runtime, 'reply');
            const key = !status && latest.state === 'failed' ? 'telegramBot.submissionUnavailable' :
              submissionKey(status, latest.state === 'executing');
            await feedback(runtime, key, emailId);
            return;
          }
        }
        throw new InteractionDenied();
      }
      interactionId = row.id;
      switch (parsed.slot) {
        case 0: {
          const snapshot = JSON.parse(row.payload ?? 'null') as TelegramReplySnapshot | null;
          if (!snapshot) throw new InteractionDenied();
          sending = true;
          const result = await sendTelegramReply(env, runtime.workspace, toInboundMessageId(row.email_message_id), snapshot, row.id,
            () => assertAuthorized(runtime, 'reply', row.email_message_id));
          await finishTelegramInteraction(env.DB, row.id, result.state === 'unknown' || result.state === 'submitting' ? 'unknown' :
            result.state === 'failed' ? 'failed' : 'completed');
          interactionId = undefined;
          const status = submissionKey(result);
          try {
            await publishMenu(runtime, emailId, [], { messageId: update.messageId, text: runtime.t(status), capability: 'reply', fallback: status });
          } catch (error) {
            if (!(error instanceof TelegramApiError && error.kind === 'rate_limited') &&
                await isTelegramInteractionAuthorized(env.DB, runtime.scope, 'reply').catch(() => false)) {
              await feedback(runtime, status, emailId);
            }
          }
          break;
        }
        case 1: {
          const snapshot = JSON.parse(row.payload ?? 'null') as TelegramReplySnapshot | null;
          if (!snapshot) throw new InteractionDenied();
          try {
            await openReplyPrompt(runtime, emailId, snapshot);
          } catch (error) {
            // If the replacement prompt is unavailable, only the edit button
            // can reclaim this snapshot. The previous send button stays invalid.
            await finishTelegramInteraction(env.DB, row.id, 'failed', { retryEdit: true });
            interactionId = undefined;
            throw error;
          }
          await finishTelegramInteraction(env.DB, row.id, 'completed');
          interactionId = undefined;
          await publishMenu(runtime, emailId, [], {
            messageId: update.messageId, text: runtime.t('telegramBot.forceReplyEdit'), capability: 'reply'
          }).catch(() => undefined);
          break;
        }
        case 2:
          await publishMenu(runtime, emailId, [], { messageId: update.messageId, text: runtime.t('telegramBot.cancelled'), capability: 'reply' });
          await finishTelegramInteraction(env.DB, row.id, 'cancelled');
          interactionId = undefined;
          break;
      }
    } else {
      const action = (JSON.parse(row.payload ?? '{}') as Partial<MenuPayload>).actions?.[parsed.slot];
      if (!action || !await claimTelegramInteraction(env.DB, runtime.scope, row, parsed.slot, capabilityFor(action))) throw new InteractionDenied();
      interactionId = row.id;
      await handleMenuAction(runtime, emailId, update.messageId, action);
      if (action.kind === 'cancel') {
        await finishTelegramInteraction(env.DB, row.id, 'cancelled');
        interactionId = undefined;
      }
    }
    if (interactionId) await finishTelegramInteraction(env.DB, interactionId, 'completed');
  } catch (error) {
    const unknown = sending && !(error instanceof InteractionDenied || error instanceof TelegramReplyError || error instanceof ApiError);
    if (interactionId) await finishTelegramInteraction(env.DB, interactionId, unknown ? 'unknown' : 'failed').catch(() => undefined);
    if (error instanceof InteractionDenied || (error instanceof ApiError && error.status === 429)) {
      if ((await consumeTelegramActionLimit(env.DB, runtime.scope.ownerId, 'interaction-feedback', Date.now(), 60_000, 3)).allowed) {
        await feedback(runtime, errorKey(error));
      }
      return;
    }
    if (!await isTelegramInteractionAuthorized(env.DB, runtime.scope).catch(() => false)) return;
    if (error instanceof TelegramApiError && error.kind === 'rate_limited') return;
    if (error instanceof ApiError && error.status === 409 && update.kind === 'callback' && emailId && interactionId) {
      const current = await readTelegramMail(env, runtime.workspace, toInboundMessageId(emailId)).catch(() => null);
      await renderMain(runtime, emailId, update.messageId, current).catch(() => undefined);
    }
    await feedback(runtime, unknown ? 'telegramBot.sendUnknown' : errorKey(error), emailId);
  }
}
