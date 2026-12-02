import { cleanTelegramLine, isTelegramCallbackDataLengthValid, normalizeTelegramId } from './utils';

type TelegramIgnoredUpdate = {
  kind: 'ignored';
  updateId: string;
  reason: 'ignored_update' | 'not_private_user_message' | 'invalid_callback_context';
  callbackQueryId?: string;
};

export type TelegramUserMessageUpdate = {
  kind: 'message';
  updateId: string;
  chatId: string;
  userId: string;
  messageId: string | null;
  text: string | null;
  hasReply: boolean;
  replyToMessageId: string | null;
  username: string | null;
  displayName: string;
};

export type TelegramCallbackUpdate = {
  kind: 'callback';
  updateId: string;
  chatId: string;
  userId: string;
  messageId: string;
  callbackQueryId: string;
  data: string;
};

type TelegramUpdate = { kind: 'invalid' } | { kind: 'invalid_id' } | TelegramIgnoredUpdate | TelegramUserMessageUpdate | TelegramCallbackUpdate;

type TelegramObject = Record<string, unknown>;

function asTelegramObject(value: unknown): TelegramObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as TelegramObject : null;
}

function privateChatId(value: unknown) {
  const chat = asTelegramObject(value);
  return chat?.type === 'private' ? normalizeTelegramId(chat.id) : null;
}

function isLocalMessage(message: TelegramObject) {
  return message.is_automatic_forward !== true && [
    'forward_origin', 'forward_from', 'forward_from_chat', 'forward_from_message_id',
    'forward_sender_name', 'forward_signature', 'forward_date', 'via_bot', 'sender_chat',
    'external_reply', 'business_connection_id', 'sender_business_bot', 'direct_messages_topic'
  ].every((field) => message[field] === undefined || message[field] === null);
}

function ownBotMessageId(value: unknown, chatId: string, botId: string | null) {
  const message = asTelegramObject(value);
  if (!botId || !message || message.date === 0 || !isLocalMessage(message) || privateChatId(message.chat) !== chatId) return null;
  const from = asTelegramObject(message.from);
  return from?.is_bot === true && normalizeTelegramId(from.id) === botId ? normalizeTelegramId(message.message_id) : null;
}

function parseCallback(value: unknown, updateId: string, botId: string | null): TelegramCallbackUpdate | TelegramIgnoredUpdate {
  const callback = asTelegramObject(value);
  const callbackQueryId = typeof callback?.id === 'string' && /^[\x21-\x7E]{1,128}$/u.test(callback.id) ? callback.id : undefined;
  const from = asTelegramObject(callback?.from);
  const userId = from?.is_bot === false ? normalizeTelegramId(from.id) : null;
  const messageId = callback && userId ? ownBotMessageId(callback.message, userId, botId) : null;
  const data = callback?.data;
  if (!callbackQueryId || !userId || !messageId || callback?.inline_message_id !== undefined ||
    callback?.game_short_name !== undefined || typeof data !== 'string' || !isTelegramCallbackDataLengthValid(data)) {
    return { kind: 'ignored', updateId, reason: 'invalid_callback_context', callbackQueryId };
  }
  return { kind: 'callback', updateId, chatId: userId, userId, messageId, callbackQueryId, data };
}

function parseMessage(value: unknown, updateId: string, botId: string | null): TelegramUserMessageUpdate | TelegramIgnoredUpdate {
  const message = asTelegramObject(value);
  const from = asTelegramObject(message?.from);
  const chatId = privateChatId(message?.chat);
  const userId = from?.is_bot === false ? normalizeTelegramId(from.id) : null;
  if (!message || !from || !userId || chatId !== userId || !isLocalMessage(message)) {
    return { kind: 'ignored', updateId, reason: 'not_private_user_message' };
  }
  const messageId = normalizeTelegramId(message.message_id);
  const username = typeof from.username === 'string' ? from.username.slice(0, 64) : null;
  const name = [from.first_name, from.last_name].filter((part): part is string => typeof part === 'string').join(' ');
  return {
    kind: 'message',
    updateId,
    chatId,
    userId,
    messageId,
    text: typeof message.text === 'string' ? message.text : null,
    hasReply: message.reply_to_message !== undefined,
    replyToMessageId: messageId ? ownBotMessageId(message.reply_to_message, chatId, botId) : null,
    username,
    displayName: cleanTelegramLine(name.trim() || (username ? `@${username}` : ''), 'Telegram 用户').slice(0, 160)
  };
}

/** Parses untrusted Telegram metadata; business authorization happens after this step. */
export function parseTelegramUpdate(value: unknown, botId: string | null): TelegramUpdate {
  const update = asTelegramObject(value);
  if (!update) return { kind: 'invalid' };
  const updateId = normalizeTelegramId(update.update_id);
  if (!updateId) return { kind: 'invalid_id' };
  const fields = Object.keys(update).filter((field) => field !== 'update_id');
  if (fields.length === 1) {
    if (fields[0] === 'callback_query') return parseCallback(update.callback_query, updateId, botId);
    if (fields[0] === 'message') return parseMessage(update.message, updateId, botId);
  }
  return { kind: 'ignored', updateId, reason: 'ignored_update' };
}
