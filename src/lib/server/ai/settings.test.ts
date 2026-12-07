import { afterEach, describe, expect, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { readMailAiSettings, resolveWorkspaceMailAiConfiguration, saveMailAiSettings } from './settings';
import { GET, PATCH } from '../../../routes/api/workspace/ai/settings/+server';
import type { WorkspaceContext } from '$lib/server/workspace/shared';
import type { MailAiProviderSettingsView } from '$lib/domain/mail/ai';
import { translateWorkspaceMail, workspaceMailAi } from '$lib/server/workspace/ai';
import { insertMailAiJobIfEligible, isMailAiJobAuthorized, claimMailAiJob } from '$lib/server/db/mail-ai-jobs';
import { claimTelegramDelivery, isReservedTelegramAiAuthorized, retryTelegramDelivery } from '$lib/server/db/telegram';
import { readMailAiProviderSettings, saveMailAiProviderSettings } from './provider-settings';
import { GET as getProviders, PATCH as patchProviders } from '../../../routes/api/workspace/ai/settings/providers/+server';

class Statement {
  values: SQLQueryBindings[] = [];
  constructor(private db: Database, private sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this; }
  async first<T>() { return this.db.query(this.sql).get(...this.values) as T | null; }
  runSync() { return { meta: { changes: Number(this.db.query(this.sql).run(...this.values).changes) } }; }
  async run() { return this.runSync(); }
}
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function setup() {
  const sqlite = new Database(':memory:'); databases.push(sqlite);
  sqlite.exec(readFileSync(new URL('../../../../schema.sql', import.meta.url), 'utf8'));
  sqlite.exec(`INSERT INTO workspace_users (id,login_email,name,role,email,company,location,timezone,forwarding_enabled,signature,incoming_sequence)
    VALUES ('owner','owner@example.test','Owner','Owner','owner@example.test','','','UTC',0,'',0), ('other','other@example.test','Other','Owner','other@example.test','','','UTC',0,'',0);
    INSERT INTO workspace_owner (singleton,user_id) VALUES (1,'owner');
    INSERT INTO workspace_settings (user_id,theme,settings_json,created_at,updated_at) VALUES ('owner','dark','{"unrelated":{"keep":true}}','now','now');`);
  const env = { DB: {
    prepare: (sql: string) => new Statement(sqlite, sql),
    batch: async (statements: Statement[]) => sqlite.transaction(() => statements.map((statement) => statement.runSync()))()
  }, AI_SETTINGS_KEY: 'a'.repeat(64) } as unknown as CloudflareEnv;
  const input = { enabled: true, baseUrl: 'https://vendor.com/v1', model: 'test-model', apiFormat: 'responses', timeoutMs: 15000, maxInputChars: 16000, apiKey: 'provider-secret', revision: '' };
  const save = (extra: object = {}) => saveMailAiSettings(env, 'owner', { ...input, ...extra });
  const raw = () => JSON.parse((sqlite.query("SELECT settings_json FROM workspace_settings WHERE user_id='owner'").get() as { settings_json: string }).settings_json);
  return { sqlite, env, input, save, raw };
}
const workspaceSession = (userId = 'owner'): WorkspaceContext => ({
  id: 'session', userId, storage: 'd1', incomingSequence: 0, createdAt: '', updatedAt: '',
  profile: { name: '', role: '', email: '', company: '', location: '', timezone: '', forwardingEnabled: false, signature: '' }
});
function event(env: CloudflareEnv, userId: string | null, body?: unknown) {
  const session = workspaceSession(userId ?? '');
  const url = new URL('https://mail.test/api/workspace/ai/settings');
  return { url, platform: { env }, locals: { workspaceSession: userId ? session : null }, request: new Request(url, body === undefined ? {} : { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) } as never;
}

describe('encrypted Owner AI settings', () => {
  test('defaults and environment fallback never expose keys', async () => {
    const f = setup();
    Object.assign(f.env, { AI_ENABLED: 'true', AI_BASE_URL: f.input.baseUrl, AI_MODEL: 'env-model', AI_API_KEY: 'env-secret' });
    const view = await readMailAiSettings(f.env, 'owner');
    expect(view).toMatchObject({ source: 'server', hasApiKey: true, canSave: true, revision: '', settings: { model: 'env-model', apiFormat: 'chat-completions', summaryLanguage: 'auto', backgroundLanguage: 'zh-CN' } });
    expect(JSON.stringify(view)).not.toContain('env-secret');
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('env-secret');
  });
  test('encrypts at rest, immediately applies settings, preserves other settings and only returns public fields', async () => {
    const f = setup(); const view = await f.save();
    expect(view).toMatchObject({ source: 'workspace', hasApiKey: true, settings: { model: 'test-model', apiFormat: 'responses' } });
    expect(JSON.stringify(view)).not.toContain('provider-secret'); expect(JSON.stringify(view)).not.toContain('encryptedKey');
    const raw = f.raw(); expect(raw.unrelated.keep).toBe(true); expect(raw.mailAi.encryptedKey).toStartWith('v1.');
    expect(JSON.stringify(raw)).not.toContain('provider-secret');
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config).toMatchObject({ apiKey: 'provider-secret', apiFormat: 'responses', model: 'test-model' });
    expect((f.sqlite.query("SELECT theme FROM workspace_settings WHERE user_id='owner'").get() as {theme:string}).theme).toBe('dark');
  });
  test('full endpoint settings keep their encrypted key binding on reads and later edits', async () => {
    const f = setup(); const baseUrl = f.input.baseUrl + '/responses';
    const saved = await f.save({ baseUrl });
    expect((await readMailAiSettings(f.env, 'owner')).settings.baseUrl).toBe(baseUrl);
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config).toMatchObject({ baseUrl, apiKey: 'provider-secret' });
    await f.save({ baseUrl, apiKey: '', model: 'changed-model', revision: saved.revision });
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config).toMatchObject({ baseUrl, apiKey: 'provider-secret', model: 'changed-model' });
  });
  test('blank input retains the key; explicit delete clears it without environment fallback', async () => {
    const f = setup(); const view = await f.save();
    const updated = await f.save({ apiKey: '', model: 'changed', revision: view.revision });
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('provider-secret');
    f.env.AI_API_KEY = 'must-not-fall-back';
    const removed = await f.save({ enabled: false, apiKey: '', clearApiKey: true, revision: updated.revision });
    expect(removed.hasApiKey).toBe(false); expect(f.raw().mailAi.encryptedKey).toBeNull();
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).status).toBe('disabled');
  });
  test('endpoint changes require key reentry and invalid settings are rejected without writes', async () => {
    const f = setup(); const v = await f.save();
    await expect(f.save({ apiKey: '', baseUrl: 'https://other.com/v1', revision: v.revision })).rejects.toMatchObject({ code: 'AI_KEY_REENTRY_REQUIRED' });
    for (const extra of [{ baseUrl: 'http://vendor.com/v1' }, { baseUrl: 'https://127.0.0.1' }, { apiFormat: 'unknown' }, { enabled: 'true' }, { timeoutMs: 30001 }, { maxInputChars: 1 }, { apiKey: 'bad\nkey' }, { clearApiKey: 'yes' }, { extraField: true }]) {
      await expect(f.save({ ...extra, revision: v.revision })).rejects.toMatchObject({ status: 400 });
    }
    expect((await readMailAiSettings(f.env, 'owner')).revision).toBe(v.revision);
  });
  test('canonical language preferences persist and old clients preserve them', async () => {
    const f = setup();
    const saved = await f.save({ summaryLanguage: 'ZH-tw', backgroundLanguage: 'en' });
    expect(saved.settings).toMatchObject({ summaryLanguage: 'zh-TW', backgroundLanguage: 'en' });
    const updated = await f.save({ apiKey: '', revision: saved.revision });
    expect(updated.settings).toMatchObject({ summaryLanguage: 'zh-TW', backgroundLanguage: 'en' });
    expect(await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).toMatchObject({ summaryLanguage: 'zh-TW', backgroundLanguage: 'en' });
    f.sqlite.exec("UPDATE workspace_settings SET settings_json=json_remove(settings_json,'$.mailAi.summaryLanguage','$.mailAi.backgroundLanguage') WHERE user_id='owner'");
    expect((await readMailAiSettings(f.env, 'owner')).settings).toMatchObject({ summaryLanguage: 'auto', backgroundLanguage: 'zh-CN' });
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('provider-secret');
    const legacySave = await f.save({ apiKey: '', revision: updated.revision });
    expect(legacySave.settings).toMatchObject({ summaryLanguage: 'auto', backgroundLanguage: 'zh-CN' });
    const languageOnly = await f.save({ apiKey: '', summaryLanguage: 'ja', revision: legacySave.revision });
    expect(languageOnly.settings).toMatchObject({ summaryLanguage: 'ja', backgroundLanguage: 'zh-CN' });
    const backgroundOnly = await f.save({ apiKey: '', backgroundLanguage: 'en', revision: languageOnly.revision });
    expect(backgroundOnly.settings).toMatchObject({ summaryLanguage: 'ja', backgroundLanguage: 'en' });
  });
  test('invalid language settings never change saved preferences', async () => {
    const f = setup(); const saved = await f.save({ summaryLanguage: 'ja', backgroundLanguage: 'en' });
    for (const extra of [
      ...['', 'en_US', 'Respond in Japanese', 'en\n', 'x'.repeat(65), 'en--US', null, 1, ['en']].map((summaryLanguage) => ({ summaryLanguage })),
      ...['ja', '', null, 1].map((backgroundLanguage) => ({ backgroundLanguage }))
    ]) await expect(f.save({ ...extra, revision: saved.revision })).rejects.toMatchObject({ code: 'AI_INVALID_SETTINGS' });
    expect((await readMailAiSettings(f.env, 'owner')).settings).toMatchObject({ summaryLanguage: 'ja', backgroundLanguage: 'en' });
    expect((await readMailAiSettings(f.env, 'owner')).revision).toBe(saved.revision);
  });
  test('malformed persisted language fails closed instead of falling back to environment AI', async () => {
    for (const changed of [{ summaryLanguage: null }, { summaryLanguage: 'en_US' }, { backgroundLanguage: 'ja' }]) {
      const f = setup(); await f.save();
      const saved = f.raw(); Object.assign(saved.mailAi, changed);
      f.sqlite.query("UPDATE workspace_settings SET settings_json = ? WHERE user_id='owner'").run(JSON.stringify(saved));
      await expect(readMailAiSettings(f.env, 'owner')).rejects.toMatchObject({ code: 'AI_SETTINGS_INVALID' });
      await expect(resolveWorkspaceMailAiConfiguration(f.env, 'owner')).rejects.toMatchObject({ code: 'AI_SETTINGS_INVALID' });
    }
  });
  test('fences concurrent saves and keeps the winning key', async () => {
    const f = setup(); const v = await f.save();
    const result = await Promise.allSettled([f.save({ apiKey: 'winner-or-loser-a', revision: v.revision }), f.save({ apiKey: 'winner-or-loser-b', revision: v.revision })]);
    expect(result.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(result.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const winner = (await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config;
    expect(winner).not.toBeNull();
    expect(['winner-or-loser-a', 'winner-or-loser-b']).toContain(winner!.apiKey);
  });
  test('binds ciphertext to Owner and endpoint, and allows recovery by replacing the key', async () => {
    const f = setup(); const v = await f.save();
    f.sqlite.query("INSERT INTO workspace_settings (user_id,theme,settings_json,created_at,updated_at) VALUES ('other','system',?,'now','now')").run(JSON.stringify(f.raw()));
    await expect(resolveWorkspaceMailAiConfiguration(f.env, 'other')).rejects.toMatchObject({ code: 'AI_SETTINGS_KEY_UNAVAILABLE' });
    f.sqlite.exec("UPDATE workspace_settings SET settings_json=json_set(settings_json,'$.mailAi.baseUrl','https://other.com/v1') WHERE user_id='owner'");
    await expect(resolveWorkspaceMailAiConfiguration(f.env, 'owner')).rejects.toMatchObject({ code: 'AI_SETTINGS_KEY_UNAVAILABLE' });
    await f.save({ baseUrl: 'https://other.com/v1', apiKey: 'replacement', revision: v.revision });
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('replacement');
  });
  test('missing master key fails closed; changed master key can be recovered with a replacement provider key', async () => {
    const f = setup(); delete f.env.AI_SETTINGS_KEY;
    expect((await readMailAiSettings(f.env, 'owner')).canSave).toBe(false);
    await expect(f.save()).rejects.toMatchObject({ code: 'AI_SETTINGS_KEY_UNAVAILABLE' });
    f.env.AI_SETTINGS_KEY = 'a'.repeat(64); const v = await f.save(); f.env.AI_SETTINGS_KEY = 'b'.repeat(64);
    await expect(resolveWorkspaceMailAiConfiguration(f.env, 'owner')).rejects.toMatchObject({ code: 'AI_SETTINGS_KEY_UNAVAILABLE' });
    await f.save({ revision: v.revision, apiKey: 'replacement' });
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('replacement');
  });
  test('API requires authentication and singleton Owner, uses no-store and never returns the submitted key', async () => {
    const f = setup();
    expect((await GET(event(f.env, null))).status).toBe(401);
    expect((await GET(event(f.env, 'other'))).status).toBe(403);
    expect((await PATCH(event(f.env, 'other', f.input))).status).toBe(403);
    const saved = await PATCH(event(f.env, 'owner', f.input)); expect(saved.status).toBe(200);
    expect(JSON.stringify(await saved.json())).not.toContain('provider-secret');
    const read = await GET(event(f.env, 'owner')); expect(read.headers.get('cache-control')).toContain('no-store');
    expect(JSON.stringify(await read.json())).not.toContain('provider-secret');
    expect((await PATCH(event(f.env, 'owner', { ...f.input, apiKey: 'x'.repeat(13000) }))).status).toBe(413);
  });
});

test('automatic classification consent is opt-in, preserved for old clients and renewed after revocation', async () => {
  const f = setup(); expect((await readMailAiSettings(f.env, 'owner')).settings.automaticClassification).toBe(false);
  let saved = await f.save({ automaticClassification: true });
  const firstConsent = f.raw().mailAi.classificationConsent;
  expect(typeof firstConsent).toBe('string'); expect(JSON.stringify(saved)).not.toContain(firstConsent);
  saved = await f.save({ revision: saved.revision });
  expect(saved.settings.automaticClassification).toBe(true); expect(f.raw().mailAi.classificationConsent).toBe(firstConsent);
  for (const automaticClassification of [null, 1, 'true']) {
    await expect(f.save({ automaticClassification, revision: saved.revision })).rejects.toMatchObject({ code: 'AI_INVALID_SETTINGS' });
  }
  saved = await f.save({ automaticClassification: false, revision: saved.revision }); expect(f.raw().mailAi.classificationConsent).toBeNull();
  await f.save({ automaticClassification: true, revision: saved.revision }); expect(f.raw().mailAi.classificationConsent).not.toBe(firstConsent);
});

const sampleProvider = (name: string, endpoint = name.toLowerCase()) => ({
  name, enabled: true, baseUrl: `https://${endpoint}.vendor.com/v1`, model: `model-${name}`,
  apiFormat: 'chat-completions', timeoutMs: 15000, maxInputChars: 16000, apiKey: `mock-key-${name}`
});
type Fixture = ReturnType<typeof setup>;
const addProvider = (f: Fixture, revision: string, name: string, endpoint?: string) =>
  saveMailAiProviderSettings(f.env, 'owner', { action: 'save-provider', revision, provider: sampleProvider(name, endpoint) });
const saveBehavior = (
  f: Fixture, view: MailAiProviderSettingsView, changes: Partial<MailAiProviderSettingsView['settings']>,
  strategy = view.strategy, defaultProviderId = view.defaultProviderId
) => saveMailAiProviderSettings(f.env, 'owner', {
  action: 'save-settings', revision: view.revision, settings: { ...view.settings, ...changes }, defaultProviderId, strategy
});
const removeProvider = (f: Fixture, view: MailAiProviderSettingsView, providerId: string) =>
  saveMailAiProviderSettings(f.env, 'owner', { action: 'delete-provider', revision: view.revision, providerId });

function insertMail(f: Fixture, id: string) {
  f.sqlite.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, snippet, raw_key, owner_user_id, text_body)
    VALUES (?, 'Sender <sender@example.test>', 'owner@example.test', 'Meeting', '2026-11-11', '', ?, 'owner', 'Meet on November 12.')`)
    .run(id, `raw/${id}`);
}

describe('multiple AI providers', () => {
  test('upgrades an existing encrypted configuration without changing its cache/routing or unrelated settings', async () => {
    const f = setup(); const legacy = await f.save({ automaticClassification: true });
    const before = await readMailAiProviderSettings(f.env, 'owner');
    expect(before).toMatchObject({ defaultProviderId: 'legacy', strategy: 'default-only', revision: legacy.revision, providers: [{ id: 'legacy', hasApiKey: true }] });
    insertMail(f, 'legacy-cache');
    await workspaceMailAi(f.env, workspaceSession(), 'email:legacy-cache', { analyze: true }, {
      analyze: async (input) => ({ summary: 'Cached on the legacy provider', keyPoints: [], actionItems: [], dates: [], language: input.language, suggestion: null })
    });
    const original = f.raw().mailAi;
    const updated = await addProvider(f, before.revision, 'Second');
    expect(updated).toMatchObject({ defaultProviderId: 'legacy', settings: { automaticClassification: true } });
    expect(f.raw().mailAiProviders.classificationConsent).toBe(original.classificationConsent);
    expect(f.raw().mailAi).toMatchObject({ enabled: false, encryptedKey: null, automaticClassification: false });
    expect(f.raw().unrelated).toEqual({ keep: true });
    expect(JSON.stringify(updated)).not.toContain('encryptedKey');
    expect(JSON.stringify(updated)).not.toContain('mock-key');
    expect(await readMailAiSettings(f.env, 'owner')).toMatchObject({ hasApiKey: true, canSave: false, settings: { enabled: true, model: legacy.settings.model } });
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('provider-secret');
    expect(await readSummary(f, 'legacy-cache')).toMatchObject({ status: 'ready', analysis: { summary: 'Cached on the legacy provider' } });
    await expect(f.save({ revision: updated.revision })).rejects.toMatchObject({ code: 'AI_SETTINGS_CONFLICT' });
  });

  test('migrates configured env settings without storing plaintext and does not reenable fallback when all rows are removed', async () => {
    const f = setup();
    Object.assign(f.env, { AI_ENABLED: 'true', AI_BASE_URL: f.input.baseUrl, AI_MODEL: 'env-model', AI_API_KEY: '  env-secret\n' });
    const original = await readMailAiProviderSettings(f.env, 'owner');
    expect(original).toMatchObject({ source: 'server', revision: '', defaultProviderId: 'server', providers: [{ hasApiKey: true }] });
    const saved = await saveBehavior(f, original, { summaryLanguage: 'en' });
    expect(saved).toMatchObject({ source: 'workspace', defaultProviderId: 'server', settings: { enabled: true, summaryLanguage: 'en' } });
    expect(f.raw().mailAiProviders.providers[0].encryptedKey).toStartWith('v2.');
    expect(JSON.stringify(f.raw())).not.toContain('env-secret');
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe('env-secret');
    expect(await removeProvider(f, saved, 'server')).toMatchObject({ defaultProviderId: null, settings: { enabled: false }, providers: [] });
    expect(await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).toMatchObject({ status: 'disabled' });
  });

  test('concurrent edits have one winner and keys cannot cross provider IDs on the same endpoint', async () => {
    const f = setup();
    const [a, b] = await Promise.allSettled([addProvider(f, '', 'A', 'shared'), addProvider(f, '', 'B', 'shared')]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    let state = await readMailAiProviderSettings(f.env, 'owner');
    const first = state.providers[0];
    state = await addProvider(f, state.revision, a.status === 'fulfilled' ? 'B' : 'A', 'shared');
    state = await saveBehavior(f, state, { enabled: true });
    const raw = f.raw();
    const second = state.providers[1];
    raw.mailAiProviders.providers[0].encryptedKey = raw.mailAiProviders.providers[1].encryptedKey;
    f.sqlite.query("UPDATE workspace_settings SET settings_json = ? WHERE user_id='owner'").run(JSON.stringify(raw));
    await expect(resolveWorkspaceMailAiConfiguration(f.env, 'owner')).rejects.toMatchObject({ code: 'AI_SETTINGS_KEY_UNAVAILABLE' });
    const { hasApiKey, ...row } = first;
    expect(hasApiKey).toBe(true);
    await expect(saveMailAiProviderSettings(f.env, 'owner', { action: 'save-provider', revision: state.revision,
      provider: { ...row, baseUrl: 'https://different.vendor.com/v1' } })).rejects.toMatchObject({ code: 'AI_KEY_REENTRY_REQUIRED' });
    state = await removeProvider(f, state, first.id);
    expect(state.defaultProviderId).toBe(second.id);
    expect((await resolveWorkspaceMailAiConfiguration(f.env, 'owner')).config?.apiKey).toBe(`mock-key-${second.name}`);
  });

  test('keeps Owner and validation guards at the settings API boundary', async () => {
    const f = setup();
    expect((await getProviders(event(f.env, null))).status).toBe(401);
    expect((await getProviders(event(f.env, 'other'))).status).toBe(403);
    const payload = { action: 'save-provider', revision: '', provider: sampleProvider('A') };
    expect((await patchProviders(event(f.env, 'other', payload))).status).toBe(403);
    for (const changes of [{ baseUrl: 'http://vendor.com' }, { apiKey: 'line\nbreak' }, { enabled: true, apiKey: '' }, { timeoutMs: 30001 }]) {
      const response = await patchProviders(event(f.env, 'owner', { ...payload, provider: { ...payload.provider, ...changes } }));
      expect(response.status).toBe(400);
    }
    const saved = await patchProviders(event(f.env, 'owner', payload));
    expect(saved.status).toBe(200);
    expect(JSON.stringify(await saved.json())).not.toContain('mock-key');
    const found = await getProviders(event(f.env, 'owner'));
    expect(found.headers.get('cache-control')).toContain('no-store');
    expect((await patchProviders(event(f.env, 'owner', payload))).status).toBe(409);
  });
});

test('routing scope change revokes classification and Telegram AI atomically, preserving ordinary notifications', async () => {
  const f = setup();
  let state = await addProvider(f, '', 'A');
  state = await addProvider(f, state.revision, 'B');
  state = await saveBehavior(f, state, { enabled: true, automaticClassification: true });
  for (const id of ['mail', 'failed', 'unknown_delivery']) insertMail(f, id);
  await insertMailAiJobIfEligible(f.env.DB, 'owner', 'mail').run();
  const job = await claimMailAiJob(f.env.DB);
  expect(job).not.toBeNull();
  expect(await isMailAiJobAuthorized(f.env.DB, job!)).not.toBeNull();
  f.sqlite.exec(`UPDATE email_messages SET recipient_status = 'managed';
    INSERT INTO workspace_telegram_bindings (user_id, binding_id, state, telegram_user_id, telegram_chat_id,
      enabled, summary_enabled, ai_summary_enabled, created_at, updated_at)
      VALUES ('owner', 'binding', 'active', '42', '42', 1, 1, 1, 'now', 'now');
    INSERT INTO workspace_telegram_deliveries (id, owner_user_id, email_message_id, binding_id, authorization_version,
      summary_enabled, ai_summary_enabled, ai_attempted, status, claim_token, lease_expires_at, next_attempt_at, created_at, updated_at)
      VALUES ('delivery', 'owner', 'mail', 'binding', 1, 1, 1, 1, 'processing', 'claim', 'later', 'now', 'now', 'now'),
        ('failed', 'owner', 'failed', 'binding', 1, 1, 1, 0, 'failed', NULL, NULL, 'now', 'now', 'now'),
        ('unknown_delivery', 'owner', 'unknown_delivery', 'binding', 1, 1, 1, 0, 'unknown_delivery', NULL, NULL, 'now', 'now', 'now');`);
  expect(await isReservedTelegramAiAuthorized(f.env.DB, 'delivery', 'claim', 'early')).toBe(true);

  f.sqlite.exec(`CREATE TRIGGER fail_telegram_revoke BEFORE UPDATE ON workspace_telegram_bindings
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;`);
  await expect(saveBehavior(f, state, {}, 'round-robin')).rejects.toThrow('synthetic write failure');
  expect((await readMailAiProviderSettings(f.env, 'owner')).revision).toBe(state.revision);
  expect(await isMailAiJobAuthorized(f.env.DB, job!)).not.toBeNull();
  f.sqlite.exec('DROP TRIGGER fail_telegram_revoke');

  const rotated = await saveBehavior(f, state, {}, 'round-robin');
  expect(rotated.settings.automaticClassification).toBe(false);
  expect(await isMailAiJobAuthorized(f.env.DB, job!)).toBeNull();
  expect(f.sqlite.query('SELECT enabled, summary_enabled, ai_summary_enabled FROM workspace_telegram_bindings').get())
    .toEqual({ enabled: 1, summary_enabled: 1, ai_summary_enabled: 0 });
  f.sqlite.exec('UPDATE workspace_telegram_bindings SET ai_summary_enabled = 1');
  expect(await isReservedTelegramAiAuthorized(f.env.DB, 'delivery', 'claim', 'early')).toBe(false);
  expect(f.sqlite.query("SELECT status, summary_enabled, ai_summary_enabled FROM workspace_telegram_deliveries WHERE id = 'delivery'").get())
    .toEqual({ status: 'processing', summary_enabled: 1, ai_summary_enabled: 0 });
  for (const id of ['failed', 'unknown_delivery']) {
    expect(await retryTelegramDelivery(f.env.DB, 'owner', id)).toBe(true);
    const retried = await claimTelegramDelivery(f.env.DB, '2099-01-01', '2099-01-02');
    expect(retried).toMatchObject({ id, ai_summary_enabled: 0, summary_enabled: 1 });
  }
});

function mockFetch(run: (url: string, key: string) => Response) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    return run(String(input), new Headers(init?.headers).get('authorization') ?? '');
  }) as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}
function mockAnalysis(summary: string) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
    summary, keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null
  }) } }] });
}
const analyze = (f: Fixture, id: string, regenerate = false, beforeAnalyze?: () => Promise<boolean>) =>
  workspaceMailAi(f.env, workspaceSession(), `email:${id}`, { analyze: true, regenerate, beforeAnalyze });
const readSummary = (f: Fixture, id: string) => workspaceMailAi(f.env, workspaceSession(), `email:${id}`, {});

test('rotation advances atomically for new analyses; reads, cached and denied requests leave the position alone', async () => {
  const f = setup();
  let state = await addProvider(f, '', 'A');
  state = await addProvider(f, state.revision, 'B');
  state = await saveBehavior(f, state, { enabled: true }, 'round-robin', state.providers[1].id);
  for (const id of ['first', 'denied', 'second', 'third', 'fourth']) insertMail(f, id);
  const providers: string[] = [];
  const restore = mockFetch((url, key) => {
    expect(url).toContain(key.endsWith('A') ? 'a.vendor.com' : 'b.vendor.com');
    providers.push(key);
    return mockAnalysis(key.endsWith('A') ? 'Provider A' : 'Provider B');
  });
  try {
    expect((await readSummary(f, 'first')).status).toBe('empty');
    expect(await analyze(f, 'first')).toMatchObject({ analysis: { summary: 'Provider B' } });
    expect(await readSummary(f, 'first')).toMatchObject({ analysis: { summary: 'Provider B' } });
    expect(await analyze(f, 'first')).toMatchObject({ analysis: { summary: 'Provider B' } });
    await expect(analyze(f, 'denied', false, async () => false)).rejects.toMatchObject({ code: 'AI_AUTHORIZATION_CHANGED' });
    expect(await analyze(f, 'second')).toMatchObject({ analysis: { summary: 'Provider A' } });
    await Promise.all([analyze(f, 'third'), analyze(f, 'fourth')]);
    expect(providers.slice(0, 2)).toEqual(['Bearer mock-key-B', 'Bearer mock-key-A']);
    expect(providers.slice(2).sort()).toEqual(['Bearer mock-key-A', 'Bearer mock-key-B']);
    state = await saveBehavior(f, state, {}, 'default-only', state.providers[0].id);
    expect((await readSummary(f, 'first')).status).toBe('empty');
    expect((await readSummary(f, 'second')).status).toBe('ready');
    expect(state.strategy).toBe('default-only');
  } finally { restore(); }
});

test('rotating regeneration never fails over; failed alternate preserves the valid previous summary', async () => {
  const f = setup();
  let state = await addProvider(f, '', 'A');
  state = await addProvider(f, state.revision, 'B');
  await saveBehavior(f, state, { enabled: true }, 'round-robin');
  insertMail(f, 'mail');
  const providers: string[] = [];
  const restore = mockFetch((_url, key) => {
    providers.push(key);
    return key.endsWith('B') ? new Response(null, { status: 503 }) : mockAnalysis('First success');
  });
  try {
    const first = await analyze(f, 'mail');
    f.sqlite.exec('UPDATE mail_ai_analyses SET updated_at = 0');
    await expect(analyze(f, 'mail', true)).rejects.toMatchObject({ code: 'AI_PROVIDER_UNAVAILABLE' });
    expect(providers).toEqual(['Bearer mock-key-A', 'Bearer mock-key-B']);
    expect(await readSummary(f, 'mail')).toMatchObject({ status: 'ready', updatedAt: first.updatedAt, analysis: { summary: 'First success' } });
  } finally { restore(); }
});

test('translation uses the shared round-robin turn and never fails over', async () => {
  const f = setup();
  let state = await addProvider(f, '', 'A');
  state = await addProvider(f, state.revision, 'B');
  await saveBehavior(f, state, { enabled: true }, 'round-robin');
  insertMail(f, 'mail');
  const providers: string[] = [];
  const restore = mockFetch((_url, key) => {
    providers.push(key);
    return providers.length === 1 ? mockAnalysis('First summary') : new Response(null, { status: 503 });
  });
  try {
    expect(await analyze(f, 'mail')).toMatchObject({ analysis: { summary: 'First summary' } });
    await expect(translateWorkspaceMail(f.env, workspaceSession(), 'email:mail', 'ja'))
      .rejects.toMatchObject({ code: 'AI_PROVIDER_UNAVAILABLE' });
    expect(providers).toEqual(['Bearer mock-key-A', 'Bearer mock-key-B']);
    expect(await readSummary(f, 'mail')).toMatchObject({ analysis: { summary: 'First summary' } });
  } finally { restore(); }
});
