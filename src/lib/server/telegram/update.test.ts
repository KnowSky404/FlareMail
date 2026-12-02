import { describe, expect, test } from 'bun:test';
import { parseTelegramUpdate } from './update';

const botId = '123456';
const user = { id: 42, is_bot: false, first_name: 'Alice' };
const chat = { id: 42, type: 'private' };
const botMessage = { message_id: 3, date: 1, from: { id: Number(botId), is_bot: true }, chat };
const incoming = { message_id: 11, date: 1, from: user, chat, text: '/stop' };
const callback = { id: 'opaque-callback-id', data: 'fm1:abc123', from: user, message: botMessage };

describe('Telegram webhook metadata', () => {
  test('recognizes a callback only with private user and current Bot message context', () => {
    expect(parseTelegramUpdate({ update_id: 1, callback_query: callback }, botId)).toEqual({
      kind: 'callback', updateId: '1', userId: '42', chatId: '42', messageId: '3',
      callbackQueryId: callback.id, data: callback.data
    });
  });

  test.each([
    { from: { ...user, is_bot: true } },
    { from: { ...user, id: 50 } },
    { message: { ...botMessage, date: 0 } },
    { message: { ...botMessage, chat: { ...chat, type: 'supergroup' } } },
    { message: { ...botMessage, chat: { ...chat, id: 43 } } },
    { message: { ...botMessage, forward_origin: { type: 'user' } } },
    { message: { ...botMessage, from: { id: 99, is_bot: true } } },
    { message: { ...botMessage, message_id: 0 } },
    { message: undefined, inline_message_id: 'opaque' },
    { game_short_name: 'game' },
    { data: '🔥'.repeat(16) + 'x' }
  ])('discards a callback with invalid context %j but retains the ID to acknowledge it', (changes) => {
    const update = parseTelegramUpdate({ update_id: 2, callback_query: { ...callback, ...changes } }, botId);
    expect(update).toEqual({ kind: 'ignored', updateId: '2', reason: 'invalid_callback_context', callbackQueryId: callback.id });
  });

  test('distinguishes a plain command from identical text in a native Reply', () => {
    expect(parseTelegramUpdate({ update_id: 1, message: incoming }, botId)).toMatchObject({
      kind: 'message', text: '/stop', hasReply: false, replyToMessageId: null
    });
    expect(parseTelegramUpdate({ update_id: 2, message: { ...incoming, reply_to_message: botMessage } }, botId)).toMatchObject({
      kind: 'message', text: '/stop', hasReply: true, replyToMessageId: '3', messageId: '11'
    });
    expect(parseTelegramUpdate({ update_id: 3, message: { ...incoming, reply_to_message: { ...botMessage, from: user } } }, botId)).toMatchObject({
      kind: 'message', text: '/stop', hasReply: true, replyToMessageId: null
    });
  });

  test.each([
    { via_bot: { id: 123 } },
    { is_automatic_forward: true },
    { forward_origin: { type: 'user' } },
    { sender_chat: { id: 42 } },
    { external_reply: { message_id: 3 } },
    { business_connection_id: 'business-connection' }
  ])('ignores relayed or non-personal messages %j', (extra) => {
    expect(parseTelegramUpdate({ update_id: 1, message: { ...incoming, ...extra } }, botId)).toEqual({
      kind: 'ignored', updateId: '1', reason: 'not_private_user_message'
    });
  });

  test('rejects malformed JSON values and ignores ambiguous or unsupported events', () => {
    expect(parseTelegramUpdate(null, botId)).toEqual({ kind: 'invalid' });
    expect(parseTelegramUpdate([callback], botId)).toEqual({ kind: 'invalid' });
    expect(parseTelegramUpdate({ update_id: {}, callback_query: callback }, botId)).toEqual({ kind: 'invalid_id' });
    expect(parseTelegramUpdate({ update_id: 1, message: incoming, callback_query: callback }, botId)).toEqual({
      kind: 'ignored', updateId: '1', reason: 'ignored_update'
    });
    expect(parseTelegramUpdate({ update_id: 2, edited_message: incoming }, botId)).toEqual({
      kind: 'ignored', updateId: '2', reason: 'ignored_update'
    });
  });
});
