import type { CloudflareEnv } from '$lib/server/cloudflare';
import { resolveTelegramBotId, resolveTelegramConfig, resolveTelegramWebhookSecret } from './config';
import { isTelegramCallbackDataLengthValid } from './utils';

export type TelegramFailureKind = 'temporary' | 'permanent' | 'rate_limited' | 'unknown' | 'configuration';

export class TelegramApiError extends Error {
  constructor(
    readonly kind: TelegramFailureKind,
    readonly code: string,
    readonly retryAfterSeconds?: number,
    readonly httpStatus?: number
  ) {
    super('Telegram request failed.');
    this.name = 'TelegramApiError';
  }
}

interface TelegramApiResponse {
  ok?: unknown;
  result?: unknown;
  error_code?: unknown;
  description?: unknown;
  parameters?: unknown;
}

const MAX_RESPONSE_BYTES = 32 * 1024;
export type TelegramFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type TelegramRequestOptions = { fetchImpl?: TelegramFetch; signal?: AbortSignal };
type TelegramApiMethod = 'getMe' | 'setWebhook' | 'sendMessage' | 'answerCallbackQuery' | 'editMessageText' | 'editMessageReplyMarkup';

export type TelegramInlineKeyboardButton =
  | { text: string; url: string; callback_data?: never }
  | { text: string; callback_data: string; url?: never };

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramForceReply {
  force_reply: true;
  input_field_placeholder?: string;
  selective?: boolean;
}

export interface TelegramReplyParameters {
  message_id: number;
  allow_sending_without_reply?: boolean;
}

export interface TelegramWebhookSetupResult {
  botId: string;
  botUsername: string;
  webhookPath: '/api/webhooks/telegram';
}

async function boundedText(response: Response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel('telegram response too large').catch(() => undefined);
        throw new TelegramApiError('unknown', 'response_too_large');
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

function responseParameters(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const retryAfter = (value as { retry_after?: unknown }).retry_after;
  return typeof retryAfter === 'number' && Number.isSafeInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 86_400
    ? retryAfter
    : undefined;
}

function messageId(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const id = (value as { message_id?: unknown }).message_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

function botIdentity(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const identity = value as { id?: unknown; is_bot?: unknown; username?: unknown };
  if (identity.is_bot !== true || !Number.isSafeInteger(identity.id) || (identity.id as number) <= 0 || typeof identity.username !== 'string') return null;
  const username = identity.username.trim();
  return /^[A-Za-z0-9_]{5,32}$/u.test(username)
    ? { id: String(identity.id), username }
    : null;
}

async function callTelegramApi(
  env: CloudflareEnv,
  method: TelegramApiMethod,
  payload: Record<string, unknown>,
  options: TelegramRequestOptions
) {
  const config = resolveTelegramConfig(env);
  if (!config.ready || !config.botToken) throw new TelegramApiError('configuration', 'telegram_not_ready');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const endpoint = `https://api.telegram.org/bot${config.botToken}/${method}`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      // workerd supports manual/follow, but rejects the standard error mode.
      redirect: 'manual',
      signal
    });
  } catch (error) {
    // Classify locally; never expose the exception text, which may contain
    // the Bot Token in a provider URL.
    const detail = error instanceof Error ? error.message : '';
    const code = signal.aborted ? 'request_aborted'
      : /redirect/i.test(detail) ? 'redirect_rejected'
      : /dns|resolve|enotfound/i.test(detail) ? 'dns_failed'
      : /tls|ssl|certificate/i.test(detail) ? 'tls_failed'
      : /illegal invocation|illegal receiver/i.test(detail) ? 'invalid_fetch_receiver'
      : 'network_unknown';
    throw new TelegramApiError('unknown', code);
  }

  // Never follow redirects: the URL contains the Bot Token, and setup bodies
  // can contain the webhook secret. Reject before reading the response body.
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new TelegramApiError('unknown', 'redirect_rejected', undefined, response.status);
  }

  let parsed: TelegramApiResponse | null;
  try {
    const body = await boundedText(response);
    const value: unknown = JSON.parse(body);
    parsed = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as TelegramApiResponse : null;
  } catch (error) {
    if (error instanceof TelegramApiError) throw error;
    throw new TelegramApiError('unknown', signal.aborted ? 'request_aborted' : 'invalid_response', undefined, response.status);
  }
  if (!parsed) throw new TelegramApiError('unknown', 'invalid_response', undefined, response.status);

  if (response.ok && parsed.ok === true) return parsed.result;
  const retryAfter = responseParameters(parsed.parameters);
  if (parsed.error_code === 429 || response.status === 429) throw new TelegramApiError('rate_limited', 'rate_limited', retryAfter ?? 60, response.status);
  const hasErrorCode = typeof parsed.error_code === 'number' && Number.isSafeInteger(parsed.error_code);
  if (!hasErrorCode) throw new TelegramApiError('unknown', 'missing_error_code', undefined, response.status);
  const errorCode = parsed.error_code as number;
  if ((method === 'editMessageText' || method === 'editMessageReplyMarkup') && errorCode === 400 &&
    typeof parsed.description === 'string' && /^Bad Request: message is not modified(?::|$)/iu.test(parsed.description)) {
    throw new TelegramApiError('permanent', 'message_not_modified', undefined, response.status);
  }
  if (response.status >= 500 || errorCode >= 500) throw new TelegramApiError('temporary', 'telegram_server_error', undefined, response.status);
  if (response.status === 401 || response.status === 403 || errorCode >= 400) throw new TelegramApiError('permanent', `telegram_${errorCode}`, undefined, response.status);
  throw new TelegramApiError('temporary', 'telegram_request_failed', undefined, response.status);
}

function messagePayload(text: string, disableWebPagePreview: boolean) {
  if (!text || text.length > 4096) throw new TelegramApiError('permanent', 'invalid_message_text');
  return { text, link_preview_options: { is_disabled: disableWebPagePreview } };
}

function replyMarkupPayload(markup: TelegramInlineKeyboardMarkup | TelegramForceReply | undefined) {
  if (!markup) return {};
  if ('inline_keyboard' in markup && markup.inline_keyboard.some((row) => row.some((button) =>
    button.callback_data !== undefined && !isTelegramCallbackDataLengthValid(button.callback_data)
  ))) {
    throw new TelegramApiError('permanent', 'invalid_callback_data');
  }
  return { reply_markup: markup };
}

function telegramMessageNumber(id: string | number) {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value <= 0 || String(value) !== String(id)) {
    throw new TelegramApiError('permanent', 'invalid_message_id');
  }
  return value;
}

export async function sendTelegramMessage(
  env: CloudflareEnv,
  input: {
    chatId: string;
    text: string;
    disableWebPagePreview: boolean;
    replyMarkup?: TelegramInlineKeyboardMarkup | TelegramForceReply;
    protectContent?: boolean;
    replyParameters?: TelegramReplyParameters;
  },
  options: TelegramRequestOptions = {}
) {
  const result = await callTelegramApi(env, 'sendMessage', {
    chat_id: input.chatId,
    ...messagePayload(input.text, input.disableWebPagePreview),
    ...replyMarkupPayload(input.replyMarkup),
    ...(input.protectContent ? { protect_content: true } : {}),
    ...(input.replyParameters ? { reply_parameters: {
      ...input.replyParameters,
      message_id: telegramMessageNumber(input.replyParameters.message_id)
    } } : {})
  }, options);
  const id = messageId(result);
  if (!id) throw new TelegramApiError('unknown', 'missing_message_id');
  return { messageId: id };
}

export async function answerTelegramCallbackQuery(
  env: CloudflareEnv,
  input: { callbackQueryId: string; text?: string; showAlert?: boolean },
  options: TelegramRequestOptions = {}
) {
  if (input.text && input.text.length > 200) throw new TelegramApiError('permanent', 'invalid_callback_answer');
  const result = await callTelegramApi(env, 'answerCallbackQuery', {
    callback_query_id: input.callbackQueryId,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.showAlert !== undefined ? { show_alert: input.showAlert } : {})
  }, options);
  if (result !== true) throw new TelegramApiError('unknown', 'invalid_callback_response');
}

async function editTelegramMessage(
  env: CloudflareEnv,
  method: 'editMessageText' | 'editMessageReplyMarkup',
  chatId: string,
  id: string,
  payload: Record<string, unknown>,
  options: TelegramRequestOptions
) {
  try {
    const result = await callTelegramApi(env, method, {
      chat_id: chatId, message_id: telegramMessageNumber(id), ...payload
    }, options);
    if (messageId(result) !== id) throw new TelegramApiError('unknown', 'invalid_message_edit_response');
  } catch (error) {
    // An idempotent edit can hit an unchanged message during a callback retry.
    if (!(error instanceof TelegramApiError && error.code === 'message_not_modified')) throw error;
  }
}

export async function editTelegramMessageText(
  env: CloudflareEnv,
  input: { chatId: string; messageId: string; text: string; disableWebPagePreview?: boolean; replyMarkup?: TelegramInlineKeyboardMarkup },
  options: TelegramRequestOptions = {}
) {
  await editTelegramMessage(env, 'editMessageText', input.chatId, input.messageId, {
    ...messagePayload(input.text, input.disableWebPagePreview ?? true),
    ...replyMarkupPayload(input.replyMarkup)
  }, options);
}

export async function editTelegramMessageReplyMarkup(
  env: CloudflareEnv,
  input: { chatId: string; messageId: string; replyMarkup?: TelegramInlineKeyboardMarkup },
  options: TelegramRequestOptions = {}
) {
  await editTelegramMessage(env, 'editMessageReplyMarkup', input.chatId, input.messageId,
    replyMarkupPayload(input.replyMarkup ?? { inline_keyboard: [] }), options);
}

export async function configureTelegramWebhook(
  env: CloudflareEnv,
  options: TelegramRequestOptions & { allowCallbacks?: boolean } = {}
): Promise<TelegramWebhookSetupResult> {
  const config = resolveTelegramConfig(env);
  if (!config.ready || !config.botUsername || !config.appBaseUrl) {
    throw new TelegramApiError('configuration', 'telegram_not_ready');
  }
  const webhookSecret = await resolveTelegramWebhookSecret(env, config);
  if (!webhookSecret) throw new TelegramApiError('configuration', 'telegram_not_ready');

  const setupCall = async (method: 'getMe' | 'setWebhook', payload: Record<string, unknown>) => {
    try {
      return await callTelegramApi(env, method, payload, options);
    } catch (error) {
      if (error instanceof TelegramApiError) {
        throw new TelegramApiError(error.kind, `${method === 'getMe' ? 'identity' : 'webhook'}_${error.code}`, error.retryAfterSeconds, error.httpStatus);
      }
      throw error;
    }
  };
  const identity = botIdentity(await setupCall('getMe', {}));
  if (!identity || identity.id !== resolveTelegramBotId(config)) throw new TelegramApiError('configuration', 'invalid_bot_identity');
  if (identity.username.toLowerCase() !== config.botUsername.toLowerCase()) {
    throw new TelegramApiError('configuration', 'bot_username_mismatch');
  }

  const webhookUrl = new URL('/api/webhooks/telegram', config.appBaseUrl).toString();
  const result = await setupCall('setWebhook', {
    url: webhookUrl,
    secret_token: webhookSecret,
    allowed_updates: options.allowCallbacks === false ? ['message'] : ['message', 'callback_query'],
    drop_pending_updates: false
  });
  if (result !== true) throw new TelegramApiError('unknown', 'invalid_webhook_response');

  return {
    botId: identity.id,
    botUsername: identity.username,
    webhookPath: '/api/webhooks/telegram'
  };
}
