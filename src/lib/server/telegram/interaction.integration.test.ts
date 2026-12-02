import { expect, test } from 'bun:test';
import { POST } from '../../../routes/api/webhooks/telegram/+server';
import { prepareBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { insertBodyObject } from '$lib/server/db/body';
import { createMailLabel } from '$lib/server/db/labels';
import { FLAREMAIL_SCHEMA_VERSION } from '$lib/server/db/schema-version';
import { revokeTelegramBinding, saveTelegramWebhookIdentity, updateTelegramSettings } from '$lib/server/db/telegram';
import { openMcpTestDatabase } from '$lib/server/mcp/d1.test-fixture';
import { resolveTelegramConfig, resolveTelegramInteractionIdentity } from './config';
import { dispatchTelegramOutbox } from './dispatcher';
import { parseTelegramCallback } from './interaction';

type TelegramButton = { text: string; callback_data?: string; url?: string };
type TelegramPayload = {
  message_id?: number;
  text?: string;
  reply_markup?: { inline_keyboard: TelegramButton[][] };
  protect_content?: boolean;
  link_preview_options?: { is_disabled: boolean };
  parse_mode?: string;
};
type TelegramCall = { method: string; payload: TelegramPayload; sentMessageId?: number };

const secret = 'synthetic-telegram-webhook-secret';
const stamp = '2026-11-23T12:00:00.000Z';
const bodyFirst = '/stop is mail content here.';
const bodyLast = 'End of synthetic body.';
const body = bodyFirst + 'x'.repeat(4_000) + bodyLast;

function callbackFrom(payload: TelegramPayload, label: string) {
  const entry = payload.reply_markup?.inline_keyboard.flat().find((item) => item.text === label);
  if (!entry?.callback_data) throw new Error(`Missing callback for ${label}`);
  return entry.callback_data;
}

async function openInteractionFixture(options: { privacy?: boolean; webhookUpgraded?: boolean } = {}) {
  const sqlite = openMcpTestDatabase();
  const { database, db } = sqlite;
  database.query(`INSERT INTO workspace_schema_metadata (schema_name, schema_version, updated_at)
    VALUES ('flaremail', ?, ?)`).run(FLAREMAIL_SCHEMA_VERSION, stamp);
  database.query(`INSERT INTO workspace_telegram_bindings (user_id, binding_id, state, telegram_user_id,
      telegram_chat_id, enabled, privacy_mode, summary_enabled, authorization_version, interaction_enabled, body_enabled,
      organize_enabled, block_sender_enabled, locale, created_at, updated_at)
    VALUES ('owner', 'binding', 'active', '42', '42', 1, ?, 1, 1, 1, 1, 1, 1, 'en', ?, ?)`)
    .run(Number(options.privacy ?? false), stamp, stamp);
  database.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, snippet, text_body, raw_key,
      dedupe_key, owner_user_id, created_at, recipient_status)
    VALUES ('mail', 'Sender <sender@example.test>', 'managed@example.test', 'Synthetic subject', ?,
      'Synthetic summary', ?, 'raw/private.eml', 'dedupe', 'owner', ?, 'managed')`).run(stamp, body, stamp);
  database.query(`INSERT INTO workspace_telegram_deliveries (id, owner_user_id, email_message_id, channel, binding_id,
      authorization_version, privacy_mode, summary_enabled, status, next_attempt_at, created_at, updated_at)
    VALUES ('delivery', 'owner', 'mail', 'telegram', 'binding', 1, ?, 1, 'pending', ?, ?, ?)`)
    .run(Number(options.privacy ?? false), stamp, stamp, stamp);

  const env: CloudflareEnv = {
    DB: db, BUCKET: {} as R2Bucket, APP_ENV: 'test', ALLOW_FAKE_SERVICES: 'true', OUTBOUND_PROVIDER: 'demo',
    TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
    TELEGRAM_WEBHOOK_SECRET: secret, TELEGRAM_BOT_USERNAME: 'flaremail_bot', APP_BASE_URL: 'http://127.0.0.1:8787'
  } satisfies CloudflareEnv;
  const identity = await resolveTelegramInteractionIdentity(resolveTelegramConfig(env));
  if (!identity) throw new Error('Synthetic Bot configuration is invalid');
  if (options.webhookUpgraded !== false) await saveTelegramWebhookIdentity(db, 'owner', identity);

  const calls: TelegramCall[] = [];
  let nextMessageId = 10_001;
  let failEdit: number | undefined;
  const mockTelegram = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.telegram.org') throw new Error('Unexpected provider request');
    const method = url.pathname.split('/').at(-1)!;
    const payload = JSON.parse(String(init?.body)) as TelegramPayload;
    const sentMessageId = method === 'sendMessage' ? nextMessageId++ : undefined;
    calls.push({ method, payload, sentMessageId });
    if (method.startsWith('editMessage') && failEdit) {
      const status = failEdit;
      failEdit = undefined;
      return Response.json({ ok: false, error_code: status }, { status });
    }
    const result = sentMessageId ? { message_id: sentMessageId }
      : method.startsWith('editMessage') ? { message_id: payload.message_id } : true;
    return Response.json({ ok: true, result });
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockTelegram as typeof fetch;

  async function callback(updateId: number, data: string, messageId: number, options: {
    secret?: string;
    chatType?: string;
  } = {}) {
    const pending: Promise<unknown>[] = [];
    const response = await POST({
      request: new Request('http://127.0.0.1:8787/api/webhooks/telegram', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': options.secret ?? secret },
        body: JSON.stringify({ update_id: updateId, callback_query: {
          id: `callback-${updateId}`, from: { id: 42, is_bot: false }, data,
          message: {
            message_id: messageId, date: 1_700_000_000, from: { id: 123456, is_bot: true },
            chat: { id: 42, type: options.chatType ?? 'private' }
          }
        } })
      }),
      platform: { env, context: { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } } }
    } as unknown as Parameters<typeof POST>[0]);
    await Promise.all(pending);
    return response;
  }

  async function notify() {
    expect(await dispatchTelegramOutbox(env, { limit: 1, fetchImpl: mockTelegram })).toMatchObject({ sent: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('sendMessage');
    return calls[0]!.payload;
  }

  let nextUpdateId = 500;
  async function tap(source: TelegramPayload, label: string, messageId = 10_001) {
    const before = calls.length;
    expect((await callback(nextUpdateId++, callbackFrom(source, label), messageId)).status).toBe(200);
    const changed = calls.slice(before).findLast(({ payload }) => payload.reply_markup !== undefined);
    if (!changed) throw new Error(`Missing updated controls for ${label}`);
    return changed;
  }

  return {
    ...sqlite, env, calls, callback, notify, tap, failNextEdit: (status: number) => { failEdit = status; },
    [Symbol.dispose]: () => {
      globalThis.fetch = originalFetch;
      sqlite[Symbol.dispose]();
    }
  };
}

test('dispatches a notification and opens, pages, and closes the body through verified webhook callbacks', async () => {
  using fixture = await openInteractionFixture();
  const { calls, database, callback, notify } = fixture;
  const notification = await notify();
  expect(notification.text).toContain('Synthetic subject');
  expect(notification.text).not.toContain(bodyFirst);
  const readBody = callbackFrom(notification, 'Read full email');
  expect(parseTelegramCallback(readBody)).not.toBeNull();
  expect(readBody).not.toContain('managed@example.test');

  expect((await callback(101, readBody, 10_001)).status).toBe(200);
  expect(calls.map(({ method }) => method)).toEqual(['sendMessage', 'answerCallbackQuery', 'editMessageReplyMarkup', 'sendMessage']);
  const notificationEdit = calls[2]!.payload;
  expect(String(notificationEdit.message_id)).toBe('10001');
  expect(callbackFrom(notificationEdit, 'Mark as read')).toBeString();
  const firstPage = calls[3]!.payload;
  expect(firstPage.text).toContain('Page 1 of 2');
  expect(firstPage.text).toContain(bodyFirst);
  expect(firstPage.text).not.toContain(bodyLast);
  expect(firstPage.protect_content).toBe(true);
  expect(firstPage.parse_mode).toBeUndefined();
  expect(firstPage.link_preview_options?.is_disabled).toBe(true);

  expect((await callback(102, callbackFrom(firstPage, 'Next'), 10_002)).status).toBe(200);
  const second = calls.at(-1)!;
  expect(second.method).toBe('editMessageText');
  expect(String(second.payload.message_id)).toBe('10002');
  expect(second.payload.text).toContain('Page 2 of 2');
  expect(second.payload.text).toContain(bodyLast);

  expect((await callback(103, callbackFrom(second.payload, 'Previous'), 10_002)).status).toBe(200);
  const previous = calls.at(-1)!.payload;
  expect(previous.text).toContain('Page 1 of 2');
  expect((await callback(104, callbackFrom(previous, 'Close body'), 10_002)).status).toBe(200);
  const closed = calls.at(-1)!;
  expect(closed.method).toBe('editMessageText');
  expect(closed.payload.text).toBe('Email body closed.');
  expect(closed.payload.reply_markup?.inline_keyboard.flat()).toEqual([
    { text: 'View in FlareMail', url: 'http://127.0.0.1:8787/?folder=inbox&message=email%3Amail' }
  ]);
  expect(database.query('SELECT * FROM workspace_email_states').all()).toEqual([]);
  expect(database.query('SELECT state FROM workspace_telegram_bindings').get()).toEqual({ state: 'active' });
  expect(database.query('SELECT COUNT(*) AS total FROM workspace_telegram_interactions WHERE payload LIKE ?').get(`%${bodyFirst}%`))
    .toEqual({ total: 0 });
});

test('rejects bad secrets, group callbacks and callbacks copied onto another message without consuming valid controls', async () => {
  using fixture = await openInteractionFixture();
  const { calls, callback, notify } = fixture;
  const readBody = callbackFrom(await notify(), 'Read full email');
  expect((await callback(201, readBody, 10_001, { secret: 'incorrect-secret' })).status).toBe(401);
  expect(calls).toHaveLength(1);
  expect((await callback(202, readBody, 10_001, { chatType: 'group' })).status).toBe(200);
  expect((await callback(203, readBody, 10_099)).status).toBe(200);
  expect(calls.some(({ payload }) => payload.text?.includes(bodyFirst))).toBe(false);
  expect((await callback(204, readBody, 10_001)).status).toBe(200);
  expect(calls.filter(({ payload }) => payload.text?.includes(bodyFirst))).toHaveLength(1);
  expect((await callback(204, readBody, 10_001)).status).toBe(200);
  expect(calls.filter(({ payload }) => payload.text?.includes(bodyFirst))).toHaveLength(1);
});

test.each(['body permission', 'privacy mode', 'binding'] as const)('previously issued controls cannot disclose body after revoking %s', async (revoked) => {
  using fixture = await openInteractionFixture();
  const { calls, callback, notify, db, database } = fixture;
  const readBody = callbackFrom(await notify(), 'Read full email');
  if (revoked === 'binding') await revokeTelegramBinding(db, 'owner');
  else await updateTelegramSettings(db, 'owner', revoked === 'body permission' ? { bodyEnabled: false } : { privacyMode: true });
  expect((await callback(301, readBody, 10_001)).status).toBe(200);
  expect(calls.some(({ payload }) => payload.text?.includes(bodyFirst))).toBe(false);
  expect(database.query("SELECT COUNT(*) AS total FROM workspace_telegram_interactions WHERE state = 'waiting_confirmation'").get())
    .toEqual({ total: 0 });
});

test.each(['privacy', 'trash', 'quarantine', 'hard deletion'] as const)(
  'withholds sensitive text when %s takes effect during an R2 body read', async (change) => {
    using fixture = await openInteractionFixture();
    const { env, db, database, calls, callback, notify } = fixture;
    const readBody = callbackFrom(await notify(), 'Read full email');
    const bodyObject = (await prepareBodyObject('email_message', 'mail', body, '', { force: true }))!;
    await insertBodyObject(db, {
      id: bodyObject.id, owner_user_id: 'owner', entity_type: 'email_message', entity_id: 'mail',
      r2_key: bodyObject.key, size_bytes: bodyObject.sizeBytes, sha256: bodyObject.sha256,
      text_bytes: bodyObject.textBytes, html_bytes: bodyObject.htmlBytes, createdAt: stamp
    }).run();
    database.query("UPDATE email_messages SET body_object_id = ? WHERE id = 'mail'").run(bodyObject.id);
    let reads = 0;
    env.BUCKET = {
      get: async (key: string) => key !== bodyObject.key ? null : {
        size: bodyObject.sizeBytes,
        arrayBuffer: async () => {
          reads++;
          if (change === 'privacy') await updateTelegramSettings(db, 'owner', { privacyMode: true });
          else if (change === 'hard deletion') database.query("DELETE FROM email_messages WHERE id = 'mail'").run();
          else database.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, deleted_at, quarantined_at)
            VALUES ('mail-state', 'owner', 'mail', ?, ?)`).run(change === 'trash' ? stamp : null, change === 'quarantine' ? stamp : null);
          return bodyObject.bytes.buffer;
        }
      }
    } as R2Bucket;
    expect((await callback(350, readBody, 10_001)).status).toBe(200);
    expect(reads).toBe(1);
    expect(calls.some(({ payload }) => payload.text?.includes(bodyFirst))).toBe(false);
  });

test('rejects persisted actions when their binding no longer belongs to the active workspace Owner', async () => {
  using fixture = await openInteractionFixture();
  const { calls, callback, database, notify } = fixture;
  const read = callbackFrom(await notify(), 'Read full email');
  database.query("UPDATE workspace_owner SET user_id = 'other' WHERE singleton = 1").run();
  expect((await callback(360, read, 10_001)).status).toBe(200);
  expect(calls.some(({ payload }) => payload.text?.includes(bodyFirst))).toBe(false);
  expect(database.query('SELECT state FROM workspace_telegram_interactions').all()).toEqual([{ state: 'waiting_confirmation' }]);
});

test('privacy and legacy webhook keep baseline notification and withhold interaction buttons', async () => {
  for (const options of [{ privacy: true }, { webhookUpgraded: false }]) {
    using fixture = await openInteractionFixture(options);
    const notification = await fixture.notify();
    expect(notification.reply_markup?.inline_keyboard.flat()).toEqual([
      { text: 'View in FlareMail', url: 'http://127.0.0.1:8787/?folder=inbox&message=email%3Amail' }
    ]);
    if (options.privacy) {
      expect(notification.text).not.toContain('Synthetic subject');
      expect(notification.text).not.toContain('Synthetic summary');
    } else expect(notification.text).toContain('Synthetic subject');
  }
});

test('reports an applied mutation after Telegram refuses to edit and ignores repeated clicks', async () => {
  using fixture = await openInteractionFixture();
  const { calls, callback, notify, database, failNextEdit } = fixture;
  const read = callbackFrom(await notify(), 'Mark as read');
  failNextEdit(400);
  expect((await callback(401, read, 10_001)).status).toBe(200);
  expect(database.query('SELECT is_read FROM workspace_email_states').get()).toEqual({ is_read: 1 });
  expect(calls.filter(({ method }) => method === 'sendMessage').at(-1)?.payload.text).toBe('Mail status updated.');
  expect((await callback(402, read, 10_001)).status).toBe(200);
  expect(database.query('SELECT is_read FROM workspace_email_states').get()).toEqual({ is_read: 1 });
  expect(calls.filter(({ method }) => method === 'editMessageReplyMarkup')).toHaveLength(1);
});

test('uses real callback menus to move and reset category, organize mail, and trash and restore it', async () => {
  using fixture = await openInteractionFixture();
  const { database, db, notify, tap } = fixture;
  for (let index = 0; index < 10; index++) await createMailLabel(db, 'owner', `Tag ${index}`);
  const state = () => database.query('SELECT is_read, is_starred, archived_at, deleted_at FROM workspace_email_states').get();
  const category = () => database.query("SELECT inbox_category_v2 FROM email_messages WHERE id = 'mail'").get();
  let current = await notify();

  let menu = (await tap(current, 'Category: Correspondence')).payload;
  current = (await tap(menu, 'Promotions')).payload;
  expect(category()).toEqual({ inbox_category_v2: 'promotions' });
  menu = (await tap(current, 'Category: Promotions')).payload;
  current = (await tap(menu, 'Restore automatic category')).payload;
  expect(category()).toEqual({ inbox_category_v2: null });

  current = (await tap(current, 'Mark as read')).payload;
  expect(state()).toMatchObject({ is_read: 1 });
  current = (await tap(current, 'Mark as unread')).payload;
  expect(state()).toMatchObject({ is_read: 0 });
  current = (await tap(current, 'Star')).payload;
  expect(state()).toMatchObject({ is_starred: 1 });
  current = (await tap(current, 'Unstar')).payload;
  expect(state()).toMatchObject({ is_starred: 0 });
  current = (await tap(current, 'Archive')).payload;
  expect(state()).toMatchObject({ archived_at: expect.any(String) });
  current = (await tap(current, 'Unarchive')).payload;
  expect(state()).toMatchObject({ archived_at: null });

  menu = (await tap(current, 'More actions')).payload;
  menu = (await tap(menu, 'Manage labels')).payload;
  current = (await tap(menu, 'Tag 0')).payload;
  menu = (await tap(current, 'More actions')).payload;
  menu = (await tap(menu, 'Manage labels')).payload;
  expect(callbackFrom(menu, '✓ Tag 0')).toBeString();
  menu = (await tap(menu, 'Next')).payload;
  current = (await tap(menu, 'Tag 8')).payload;
  expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 2 });
  menu = (await tap(current, 'More actions')).payload;
  menu = (await tap(menu, 'Manage labels')).payload;
  current = (await tap(menu, '✓ Tag 0')).payload;
  expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 1 });

  menu = (await tap(current, 'More actions')).payload;
  const prompt = await tap(menu, 'Move to Trash');
  expect(prompt.payload.text).toBe('Move this email to Trash? You can restore it later.');
  expect(state()).toMatchObject({ deleted_at: null });
  const trashed = await tap(prompt.payload, 'Confirm', prompt.sentMessageId!);
  expect(trashed.payload.text).toBe('Moved to Trash.');
  expect(state()).toMatchObject({ deleted_at: expect.any(String) });
  const restored = await tap(trashed.payload, 'Restore email', prompt.sentMessageId!);
  expect(restored.payload.text).toBe('Mail status updated.');
  expect(state()).toMatchObject({ deleted_at: null });
  expect(database.query('SELECT COUNT(*) AS total FROM mail_message_labels').get()).toEqual({ total: 1 });
});

test('shows the normalized sender and requires confirmation to block, then unblocks through the shared table', async () => {
  using fixture = await openInteractionFixture();
  const { database, notify, tap } = fixture;
  const rules = () => database.query('SELECT owner_user_id, email FROM blocked_senders').all();
  const notification = await notify();
  let menu = (await tap(notification, 'More actions')).payload;
  const prompt = await tap(menu, 'Block sender');
  expect(prompt.payload.text).toContain('Block sender@example.test? Future matching mail will go to quarantine');
  expect(rules()).toEqual([]);
  await tap(prompt.payload, 'Cancel', prompt.sentMessageId!);
  expect(rules()).toEqual([]);

  const remaining = fixture.calls.findLast(({ payload }) => payload.message_id === 10_001 && payload.reply_markup)!;
  menu = (await tap(remaining.payload, 'More actions')).payload;
  const confirmedPrompt = await tap(menu, 'Block sender');
  const blocked = await tap(confirmedPrompt.payload, 'Confirm', confirmedPrompt.sentMessageId!);
  expect(rules()).toEqual([{ owner_user_id: 'owner', email: 'sender@example.test' }]);
  menu = (await tap(blocked.payload, 'More actions', confirmedPrompt.sentMessageId!)).payload;
  await tap(menu, 'Unblock sender', confirmedPrompt.sentMessageId!);
  expect(rules()).toEqual([]);
  expect(database.query('SELECT quarantined_at FROM workspace_email_states').all()).toEqual([]);
});
