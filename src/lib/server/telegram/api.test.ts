import { describe, expect, test } from 'bun:test';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { answerTelegramCallbackQuery, configureTelegramWebhook, editTelegramMessageReplyMarkup, editTelegramMessageText, sendTelegramMessage } from './api';

const env = {
  DB: {}, BUCKET: {}, APP_ENV: 'test', ALLOW_FAKE_SERVICES: 'true', OUTBOUND_PROVIDER: 'demo',
  TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  TELEGRAM_WEBHOOK_SECRET: 'test-telegram-webhook-secret', TELEGRAM_BOT_USERNAME: 'flaremail_bot',
  APP_BASE_URL: 'http://127.0.0.1:8787'
} as unknown as CloudflareEnv;

describe('Telegram Bot API client', () => {
  test('identifies setup failure stage without exposing provider URLs', async () => {
    for (const stage of ['identity', 'webhook']) {
      let requests = 0;
      try {
        await configureTelegramWebhook(env, { fetchImpl: async () => {
          requests += 1;
          if (stage === 'webhook' && requests === 1) return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: 'flaremail_bot' } });
          throw new TypeError(`Redirect rejected: https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`);
        } });
        throw new Error('Expected setup failure');
      } catch (error) {
        expect(error).toMatchObject({ code: `${stage}_redirect_rejected` });
        expect(JSON.stringify(error)).not.toContain(env.TELEGRAM_BOT_TOKEN!);
      }
    }
  });
  test('uses only the official HTTPS endpoint and Workers-compatible manual redirect policy', async () => {
    let request: { url: string; init?: RequestInit } | undefined;
    const result = await sendTelegramMessage(env, {
      chatId: '42', text: 'safe test', disableWebPagePreview: true
    }, {
      fetchImpl: async (input, init) => {
        request = { url: String(input), init };
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
    });
    expect(result).toEqual({ messageId: '1' });
    expect(request?.url).toBe('https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyz/sendMessage');
    expect(request?.init?.redirect).toBe('manual');
    expect(request?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  test('rejects redirect responses at either setup stage without following or exposing secrets', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      for (const stage of ['identity', 'webhook']) {
        let requests = 0;
        await expect(configureTelegramWebhook(env, { fetchImpl: async (_input, init) => {
          expect(init?.redirect).toBe('manual');
          requests += 1;
          if (stage === 'webhook' && requests === 1) return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: 'flaremail_bot' } });
          return new Response(null, { status, headers: { location: `https://untrusted.example/${env.TELEGRAM_BOT_TOKEN}` } });
        } })).rejects.toMatchObject({ code: `${stage}_redirect_rejected`, httpStatus: status });
        expect(requests).toBe(stage === 'identity' ? 1 : 2);
      }
    }
  });

  test('preserves retry_after as a typed rate-limit outcome', async () => {
    await expect(sendTelegramMessage(env, {
      chatId: '42', text: 'safe test', disableWebPagePreview: true
    }, {
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 17 } }), { status: 429 })
    })).rejects.toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 17 });
  });

  test('treats an unreadable provider response as unknown delivery', async () => {
    await expect(sendTelegramMessage(env, {
      chatId: '42', text: 'safe test', disableWebPagePreview: true
    }, {
      fetchImpl: async () => new Response('x'.repeat(32 * 1024 + 1), { status: 200 })
    })).rejects.toMatchObject({ kind: 'unknown', code: 'response_too_large' });

    await expect(sendTelegramMessage(env, {
      chatId: '42', text: 'safe test', disableWebPagePreview: true
    }, {
      fetchImpl: async () => new Response('{}', { status: 200 })
    })).rejects.toMatchObject({ kind: 'unknown', code: 'missing_error_code' });

    await expect(sendTelegramMessage(env, {
      chatId: '42', text: 'safe test', disableWebPagePreview: true
    }, { fetchImpl: async () => Response.json(null) })).rejects.toMatchObject({ kind: 'unknown', code: 'invalid_response' });
  });

  test('checks the configured Bot and registers the exact webhook contract', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const result = await configureTelegramWebhook(env, {
      fetchImpl: async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return requests.length === 1
          ? new Response(JSON.stringify({ ok: true, result: { id: 123456, is_bot: true, first_name: 'FlareMail', username: 'flaremail_bot' } }), { status: 200 })
          : new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
    });

    expect(result).toEqual({ botId: '123456', botUsername: 'flaremail_bot', webhookPath: '/api/webhooks/telegram' });
    expect(requests).toEqual([
      {
        url: 'https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyz/getMe',
        body: {}
      },
      {
        url: 'https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyz/setWebhook',
        body: {
          url: 'http://127.0.0.1:8787/api/webhooks/telegram',
          secret_token: 'test-telegram-webhook-secret',
          allowed_updates: ['message', 'callback_query'],
          drop_pending_updates: false
        }
      }
    ]);
  });

  test('keeps the legacy webhook subscription when interactive storage is unavailable', async () => {
    await configureTelegramWebhook(env, {
      allowCallbacks: false,
      fetchImpl: async (input, init) => {
        if (String(input).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: 'flaremail_bot' } });
        expect(JSON.parse(String(init?.body))).toMatchObject({ allowed_updates: ['message'], drop_pending_updates: false });
        return Response.json({ ok: true, result: true });
      }
    });
  });

  test('sends a protected plain text ForceReply referencing the triggering message', async () => {
    await sendTelegramMessage(env, {
      chatId: '42', text: '<b>literal</b> [literal](https://example.test)', disableWebPagePreview: true,
      protectContent: true, replyMarkup: { force_reply: true, input_field_placeholder: 'Enter a reply' },
      replyParameters: { message_id: 9, allow_sending_without_reply: true }
    }, { fetchImpl: async (input, init) => {
      expect(String(input)).toEndWith('/sendMessage');
      expect(JSON.parse(String(init?.body))).toEqual({
        chat_id: '42', text: '<b>literal</b> [literal](https://example.test)',
        link_preview_options: { is_disabled: true }, protect_content: true,
        reply_markup: { force_reply: true, input_field_placeholder: 'Enter a reply' },
        reply_parameters: { message_id: 9, allow_sending_without_reply: true }
      });
      return Response.json({ ok: true, result: { message_id: 10 } });
    } });
  });

  test('validates callback_data by UTF-8 byte length before sending', async () => {
    const fetchImpl = async () => Response.json({ ok: true, result: { message_id: 1 } });
    const payload = (callbackData: string) => ({
      chatId: '42', text: 'safe test', disableWebPagePreview: true,
      replyMarkup: { inline_keyboard: [[{ text: 'Action', callback_data: callbackData }]] }
    });
    await expect(sendTelegramMessage(env, payload('🔥'.repeat(16)), { fetchImpl })).resolves.toEqual({ messageId: '1' });
    for (const invalid of ['', '🔥'.repeat(16) + 'x']) {
      await expect(sendTelegramMessage(env, payload(invalid), { fetchImpl: async () => {
        throw new Error('invalid callback must never reach the provider');
      } })).rejects.toMatchObject({ kind: 'permanent', code: 'invalid_callback_data' });
    }
  });

  test('acknowledges callbacks and edits a chat-scoped message using numeric message IDs', async () => {
    const calls: [string | undefined, unknown][] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split('/').at(-1);
      calls.push([method, JSON.parse(String(init?.body))]);
      return Response.json({ ok: true, result: method === 'answerCallbackQuery' ? true : { message_id: 9 } });
    };
    await answerTelegramCallbackQuery(env, { callbackQueryId: 'opaque-query-id' }, { fetchImpl });
    await editTelegramMessageText(env, { chatId: '42', messageId: '9', text: 'Page 2' }, { fetchImpl });
    await editTelegramMessageReplyMarkup(env, { chatId: '42', messageId: '9' }, { fetchImpl });
    expect(calls).toEqual([
      ['answerCallbackQuery', { callback_query_id: 'opaque-query-id' }],
      ['editMessageText', { chat_id: '42', message_id: 9, text: 'Page 2', link_preview_options: { is_disabled: true } }],
      ['editMessageReplyMarkup', { chat_id: '42', message_id: 9, reply_markup: { inline_keyboard: [] } }]
    ]);
  });

  test('treats an unchanged edit as complete and preserves typed failures for fallback', async () => {
    const input = { chatId: '42', messageId: '9', text: 'Page 2' };
    await expect(editTelegramMessageText(env, input, { fetchImpl: async () => Response.json({
      ok: false, error_code: 400, description: 'Bad Request: message is not modified: opaque details'
    }, { status: 400 }) })).resolves.toBeUndefined();
    await expect(editTelegramMessageText(env, input, { fetchImpl: async () => Response.json({
      ok: false, error_code: 400, description: 'Bad Request: message to edit not found'
    }, { status: 400 }) })).rejects.toMatchObject({ kind: 'permanent', code: 'telegram_400' });
    await expect(editTelegramMessageText(env, input, { fetchImpl: async () => Response.json({
      ok: false, error_code: 429, parameters: { retry_after: 9 }
    }, { status: 429 }) })).rejects.toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 9 });
  });

  test('combines the request timeout with an earlier caller cancellation', async () => {
    const controller = new AbortController();
    await expect(sendTelegramMessage(env, { chatId: '42', text: 'safe test', disableWebPagePreview: true }, {
      signal: controller.signal,
      fetchImpl: async (_input, init) => {
        controller.abort();
        expect(init?.signal?.aborted).toBe(true);
        throw new TypeError('Request aborted');
      }
    })).rejects.toMatchObject({ kind: 'unknown', code: 'request_aborted' });
  });

  test('applies the configured timeout when the caller omits a signal', async () => {
    await expect(sendTelegramMessage({ ...env, TELEGRAM_TIMEOUT_MS: '1000' }, {
      chatId: '42', text: 'safe test', disableWebPagePreview: true
    }, { fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('Request aborted')), { once: true });
    }) })).rejects.toMatchObject({ kind: 'unknown', code: 'request_aborted' });
  });

  test('uses the derived webhook secret when no override is configured', async () => {
    const withoutOverride = { ...env };
    delete withoutOverride.TELEGRAM_WEBHOOK_SECRET;
    let webhookBody: Record<string, unknown> | undefined;
    await configureTelegramWebhook(withoutOverride, {
      fetchImpl: async (input, init) => {
        if (String(input).endsWith('/setWebhook')) webhookBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return String(input).endsWith('/getMe')
          ? new Response(JSON.stringify({ ok: true, result: { id: 123456, is_bot: true, username: 'flaremail_bot' } }), { status: 200 })
          : new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
    });

    expect(webhookBody?.secret_token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });

  test('rejects a Bot identity that does not match the configured username', async () => {
    await expect(configureTelegramWebhook(env, {
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { id: 123456, is_bot: true, username: 'another_bot' } }), { status: 200 })
    })).rejects.toMatchObject({ kind: 'configuration', code: 'bot_username_mismatch' });
  });

  test.each([{ id: 123456, is_bot: false }, { id: 123457, is_bot: true }])('requires getMe to verify the token Bot ID %j', async (identity) => {
    await expect(configureTelegramWebhook(env, {
      fetchImpl: async (input) => {
        expect(String(input)).toEndWith('/getMe');
        return Response.json({ ok: true, result: { ...identity, username: 'flaremail_bot' } });
      }
    })).rejects.toMatchObject({ kind: 'configuration', code: 'invalid_bot_identity' });
  });
});
