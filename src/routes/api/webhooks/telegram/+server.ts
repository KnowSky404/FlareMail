import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { hasTelegramTables, hasInteractiveTelegramTables, findTelegramBindingByChat, consumeTelegramChallenge, processTelegramStopUpdate, recordTelegramIgnoredUpdate } from '$lib/server/db/telegram';
import { resolveTelegramBotId, resolveTelegramConfig, resolveTelegramInteractionIdentity, resolveTelegramWebhookSecretFromEnvironment } from '$lib/server/telegram/config';
import { buildTelegramHelpPayload } from '$lib/server/telegram/message';
import { answerTelegramCallbackQuery, sendTelegramMessage, type TelegramInlineKeyboardMarkup } from '$lib/server/telegram/api';
import { sha256Base64Url } from '$lib/server/telegram/utils';
import { parseTelegramUpdate } from '$lib/server/telegram/update';
import { handleTelegramInteraction } from '$lib/server/telegram/interaction';
import { recordTelegramInteractionUpdate } from '$lib/server/db/telegram-interactions';
import { createTranslator, normalizeLocale } from '$lib/i18n';

export const _maxTelegramWebhookBodyBytes = 64 * 1024;

class TelegramWebhookBodyTooLargeError extends Error {}

async function readBoundedBody(request: Request) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > _maxTelegramWebhookBodyBytes) {
        await reader.cancel().catch(() => undefined);
        throw new TelegramWebhookBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function constantTimeEqual(left: string, right: string) {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return difference === 0;
}

function parseCommand(text: string, botUsername: string | null) {
  const match = text.trim().match(/^\/(start|stop|help)(?:@([A-Za-z0-9_]{5,32}))?(?:\s+([^\s]{1,64}))?\s*$/iu);
  if (!match) return null;
  if (match[2] && (!botUsername || match[2].toLowerCase() !== botUsername.toLowerCase())) return null;
  return { command: match[1].toLowerCase(), argument: match[3] ?? null };
}

async function sendBestEffort(env: CloudflareEnv, chatId: string, text: string, replyMarkup?: TelegramInlineKeyboardMarkup) {
  await sendTelegramMessage(env, {
    chatId,
    text,
    disableWebPagePreview: true,
    replyMarkup
  }).catch(() => undefined);
}

function webhookJson(body: Record<string, unknown>, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('cache-control', 'no-store');
  return json(body, { ...init, headers });
}

export const POST: RequestHandler = async (event) => {
  const env = event.platform?.env as CloudflareEnv | undefined;
  const configuredSecret = await resolveTelegramWebhookSecretFromEnvironment(env);
  const suppliedSecret = event.request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';

  // This check deliberately happens before body parsing and before any D1
  // access. The route is also excluded from the normal session preflight in
  // hooks.server.ts for the same reason.
  if (!configuredSecret || !constantTimeEqual(configuredSecret, suppliedSecret)) {
    return webhookJson({ ok: false, error: 'Webhook verification failed.' }, { status: 401 });
  }

  const config = resolveTelegramConfig(env);
  if (!config.enabled) return webhookJson({ ok: false, code: 'TELEGRAM_DISABLED' }, { status: 404 });
  if (!config.ready || !env?.DB) return webhookJson({ ok: false, code: 'TELEGRAM_NOT_READY' }, { status: 503 });

  const declaredLength = Number(event.request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > _maxTelegramWebhookBodyBytes) {
    return webhookJson({ ok: false, code: 'WEBHOOK_BODY_TOO_LARGE' }, { status: 413 });
  }
  let body: string;
  try {
    body = await readBoundedBody(event.request);
  } catch (error) {
    if (error instanceof TelegramWebhookBodyTooLargeError) return webhookJson({ ok: false, code: 'WEBHOOK_BODY_TOO_LARGE' }, { status: 413 });
    return webhookJson({ ok: false, code: 'WEBHOOK_BODY_INVALID' }, { status: 400 });
  }

  let update: ReturnType<typeof parseTelegramUpdate>;
  try {
    update = parseTelegramUpdate(JSON.parse(body), resolveTelegramBotId(config));
  } catch {
    return webhookJson({ ok: false, code: 'INVALID_UPDATE' }, { status: 400 });
  }
  if (update.kind === 'invalid') return webhookJson({ ok: false, code: 'INVALID_UPDATE' }, { status: 400 });
  if (update.kind === 'invalid_id') return webhookJson({ ok: false, code: 'INVALID_UPDATE_ID' }, { status: 400 });
  const ctx = event.platform?.context ?? event.platform?.ctx;
  const callbackId = update.kind === 'callback' || update.kind === 'ignored' ? update.callbackQueryId : undefined;
  if (callbackId) {
    const acknowledgment = answerTelegramCallbackQuery(env, { callbackQueryId: callbackId }).catch(() => undefined);
    if (ctx) ctx.waitUntil(acknowledgment);
    else await acknowledgment;
  }
  if (!await hasTelegramTables(env.DB)) return webhookJson({ ok: false, code: 'SCHEMA_NOT_READY' }, { status: 503 });

  const updateId = update.updateId;
  if (update.kind === 'ignored') {
    try {
      await recordTelegramIgnoredUpdate(env.DB, updateId, update.reason);
    } catch {
      return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
    }
    return webhookJson({ ok: true });
  }

  if (update.kind === 'callback' || update.hasReply) {
    try {
      const identity = await resolveTelegramInteractionIdentity(config);
      if (identity && config.appBaseUrl && (update.kind === 'callback' || update.replyToMessageId)
          && await hasInteractiveTelegramTables(env.DB)
          && await recordTelegramInteractionUpdate(env.DB, identity, updateId)) {
        const action = handleTelegramInteraction(env, update, { identity, appBaseUrl: config.appBaseUrl }).catch(() => undefined);
        if (ctx) ctx.waitUntil(action);
        else await action;
      }
    } catch {
      return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
    }
    return webhookJson({ ok: true });
  }

  const { chatId, userId } = update;
  const command = update.text ? parseCommand(update.text, config.botUsername) : null;
  if (!command) {
    try {
      await recordTelegramIgnoredUpdate(env.DB, updateId, 'ignored_message');
    } catch {
      return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
    }
    return webhookJson({ ok: true });
  }

  if (command.command === 'help' || (command.command === 'start' && !command.argument)) {
    let recorded = false;
    try {
      recorded = await recordTelegramIgnoredUpdate(env.DB, updateId, 'help');
    } catch {
      return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
    }
    if (recorded) {
      ctx?.waitUntil((async () => {
        const binding = await findTelegramBindingByChat(env.DB, chatId);
        const help = buildTelegramHelpPayload(config.appBaseUrl!, normalizeLocale(binding?.locale));
        await sendBestEffort(env, chatId, help.text, help.reply_markup);
      })().catch(() => undefined));
    }
    return webhookJson({ ok: true });
  }

  if (command.command === 'stop') {
    let stop: { duplicate: boolean; revoked: boolean };
    let locale: ReturnType<typeof normalizeLocale>;
    try {
      locale = normalizeLocale((await findTelegramBindingByChat(env.DB, chatId))?.locale);
      stop = await processTelegramStopUpdate(env.DB, { updateId, telegramChatId: chatId });
    } catch {
      return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
    }
    if (!stop.duplicate) {
      ctx?.waitUntil(sendBestEffort(env, chatId, createTranslator(locale)(stop.revoked ? 'telegramBot.unbound' : 'telegramBot.noBinding')));
    }
    return webhookJson({ ok: true });
  }

  const challengeToken = command.argument!;
  if (!/^[A-Za-z0-9_-]{32,64}$/u.test(challengeToken)) {
    try {
      await recordTelegramIgnoredUpdate(env.DB, updateId, 'invalid_challenge_token');
    } catch {
      return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
    }
    return webhookJson({ ok: true });
  }
  const processingToken = crypto.randomUUID();
  let outcome: Awaited<ReturnType<typeof consumeTelegramChallenge>>;
  try {
    outcome = await consumeTelegramChallenge(env.DB, {
      updateId,
      processingToken,
      challengeHash: await sha256Base64Url(challengeToken),
      telegramUserId: userId,
      telegramChatId: chatId,
      telegramUsername: update.username,
      telegramDisplayName: update.displayName,
      now: new Date().toISOString()
    });
  } catch {
    return webhookJson({ ok: false, code: 'TEMPORARY_DATABASE_FAILURE' }, { status: 503 });
  }
  if (outcome === 'bound') {
    ctx?.waitUntil((async () => {
      const binding = await findTelegramBindingByChat(env.DB, chatId);
      await sendBestEffort(env, chatId, createTranslator(normalizeLocale(binding?.locale))('telegramBot.candidate'));
    })().catch(() => undefined));
  } else if (outcome === 'invalid' || outcome === 'conflict') {
    const text = createTranslator('zh-CN')(outcome === 'invalid' ? 'telegramBot.invalidBinding' : 'telegramBot.conflictingBinding');
    ctx?.waitUntil(sendBestEffort(env, chatId, text));
  }
  return webhookJson({ ok: true });
};
