import type {
  MailAiBehaviorSettings, MailAiProviderSettings, MailAiProviderSettingsView,
  MailAiRoutingStrategy, MailAiSettingsView
} from '$lib/domain/mail/ai';
import { MAIL_AI_PROVIDER_LIMIT } from '$lib/domain/mail/ai';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { ApiError } from '$lib/server/http/api';
import { resolveMailAiConfiguration, type MailAiConfig } from './config';
import {
  canEncrypt, decrypt, defaults, encrypt, environmentAiKey, invalid, parseAiBehavior, parseLegacyAiSettings, parseProviderFields,
  readAiSettingsRecord, unavailable, validKey, view, type SavedSettings
} from './legacy-settings';

type ProviderFields = Omit<MailAiProviderSettings, 'hasApiKey'>;
interface StoredProvider extends ProviderFields {
  encryptedKey: string | null;
}
export interface ProviderSettings {
  version: 2;
  settings: MailAiBehaviorSettings;
  providers: StoredProvider[];
  defaultProviderId: string | null;
  strategy: MailAiRoutingStrategy;
  revision: string;
  classificationConsent: string | null;
  nextProvider: number;
}

const conflict = () => new ApiError(409, 'AI_SETTINGS_CONFLICT', 'AI settings changed. Reload before saving.');
const providerId = (id: unknown): id is string => typeof id === 'string'
  && /^(?:legacy|server|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(id);
const strategy = (value: unknown): value is MailAiRoutingStrategy => value === 'default-only' || value === 'round-robin';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}

function behavior(settings: MailAiBehaviorSettings): MailAiBehaviorSettings {
  const { enabled, automaticClassification, summaryLanguage, backgroundLanguage } = settings;
  return { enabled, automaticClassification, summaryLanguage, backgroundLanguage };
}

function providerFields(value: unknown, id: string): ProviderFields {
  const row = object(value);
  if (typeof row.name !== 'string' || row.name.length > 80 || !row.name.trim() || /[\x00-\x1f\x7f]/u.test(row.name)) throw invalid();
  return { id, name: row.name.trim(), ...parseProviderFields(row) };
}

function parseBehavior(value: unknown) {
  const settings = object(value);
  onlyKeys(settings, ['enabled', 'automaticClassification', 'summaryLanguage', 'backgroundLanguage']);
  if (typeof settings.automaticClassification !== 'boolean' || typeof settings.summaryLanguage !== 'string'
    || typeof settings.backgroundLanguage !== 'string') throw invalid();
  return parseAiBehavior(settings);
}

function readProviderSettings(raw: string | null): ProviderSettings {
  try {
    const row = object(raw ? JSON.parse(raw) : null);
    if (row.version !== 2 || !Array.isArray(row.providers) || row.providers.length > MAIL_AI_PROVIDER_LIMIT
      || !strategy(row.strategy) || typeof row.revision !== 'string' || !row.revision
      || !Number.isSafeInteger(row.nextProvider) || Number(row.nextProvider) < 0
      || (row.classificationConsent !== null && (typeof row.classificationConsent !== 'string'
        || !/^[a-f0-9-]{36}$/u.test(row.classificationConsent)))) throw invalid();
    const providers = row.providers.map((item): StoredProvider => {
      const provider = object(item);
      if (!providerId(provider.id) || (provider.encryptedKey !== null && typeof provider.encryptedKey !== 'string')
        || (provider.enabled === true && !provider.encryptedKey)) throw invalid();
      return { ...providerFields(provider, provider.id), encryptedKey: provider.encryptedKey };
    });
    const enabled = providers.filter((provider) => provider.enabled);
    const settings = parseBehavior(row.settings);
    const defaultProviderId = row.defaultProviderId;
    if (new Set(providers.map((provider) => provider.id)).size !== providers.length
      || (enabled.length ? !enabled.some((provider) => provider.id === defaultProviderId) : defaultProviderId !== null)
      || (settings.enabled && !enabled.length)
      || Boolean(row.classificationConsent) !== (settings.enabled && settings.automaticClassification)) throw invalid();
    return {
      version: 2, providers, settings, revision: row.revision, strategy: row.strategy, defaultProviderId: defaultProviderId as string | null,
      classificationConsent: row.classificationConsent, nextProvider: Number(row.nextProvider)
    };
  } catch {
    throw new ApiError(503, 'AI_SETTINGS_INVALID', 'Saved AI settings are invalid.');
  }
}

export async function loadProviderSettings(env: CloudflareEnv, owner: string) {
  const row = await readAiSettingsRecord(env, owner);
  return row?.providerType ? { providers: readProviderSettings(row.providers), legacy: null }
    : { providers: null, legacy: parseLegacyAiSettings(row?.settings) };
}

function oldProvider(env: CloudflareEnv, legacy: SavedSettings | null): StoredProvider | null {
  const settings = legacy ?? defaults(env);
  const { apiFormat, timeoutMs, maxInputChars } = settings;
  const baseUrl = settings.baseUrl.length <= 2048 ? settings.baseUrl : '';
  const model = /[\r\n]/u.test(settings.model) ? '' : settings.model;
  const hasKey = legacy ? Boolean(legacy.encryptedKey) : Boolean(environmentAiKey(env));
  const validServerConfig = legacy || resolveMailAiConfiguration({ ...env, AI_ENABLED: 'true' }).config;
  if (!baseUrl && !model && !hasKey) return null;
  return {
    id: legacy ? 'legacy' : 'server', name: legacy ? 'Existing provider' : 'Server provider',
    enabled: Boolean(baseUrl && model && hasKey && validServerConfig), baseUrl, model, apiFormat, timeoutMs, maxInputChars,
    encryptedKey: legacy?.encryptedKey ?? null
  };
}

function publicProvider(provider: StoredProvider, envKey = false): MailAiProviderSettings {
  const { encryptedKey, ...fields } = provider;
  return { ...fields, hasApiKey: Boolean(encryptedKey) || envKey };
}

function settingsView(env: CloudflareEnv, saved: ProviderSettings): MailAiProviderSettingsView {
  const { settings, providers, defaultProviderId, strategy, revision } = saved;
  return { settings, providers: providers.map((provider) => publicProvider(provider)), defaultProviderId, strategy, revision, source: 'workspace', canSave: canEncrypt(env) };
}

export async function readMailAiProviderSettings(env: CloudflareEnv, owner: string): Promise<MailAiProviderSettingsView> {
  const saved = await loadProviderSettings(env, owner);
  if (saved.providers) return settingsView(env, saved.providers);
  const provider = oldProvider(env, saved.legacy);
  return {
    settings: behavior(saved.legacy ?? defaults(env)),
    providers: provider ? [publicProvider(provider, !saved.legacy && Boolean(environmentAiKey(env)))] : [],
    defaultProviderId: provider?.enabled ? provider.id : null,
    strategy: 'default-only', revision: saved.legacy?.revision ?? '', source: saved.legacy ? 'workspace' : 'server',
    canSave: canEncrypt(env)
  };
}

export async function readMailAiSettings(env: CloudflareEnv, owner: string): Promise<MailAiSettingsView> {
  const saved = await loadProviderSettings(env, owner);
  if (!saved.providers) return view(env, saved.legacy);
  const { settings, providers, defaultProviderId, revision } = saved.providers;
  const selected = providers.find((provider) => provider.id === defaultProviderId);
  const { baseUrl, model, timeoutMs, maxInputChars, apiFormat } = selected ?? defaults({} as CloudflareEnv);
  return {
    settings: { ...settings, baseUrl, model, timeoutMs, maxInputChars, apiFormat },
    hasApiKey: Boolean(selected?.encryptedKey), canSave: false, source: 'workspace', revision
  };
}

export function routingProviders(saved: ProviderSettings) {
  if (saved.strategy === 'default-only') return saved.providers.filter((provider) => provider.id === saved.defaultProviderId);
  const enabled = saved.providers.filter((provider) => provider.enabled);
  const first = enabled.findIndex((provider) => provider.id === saved.defaultProviderId);
  return first > 0 ? [...enabled.slice(first), ...enabled.slice(0, first)] : enabled;
}

function routingEndpoints(saved: ProviderSettings) {
  return JSON.stringify([...new Set(routingProviders(saved).map((provider) => provider.baseUrl))].sort());
}

async function upgrade(env: CloudflareEnv, owner: string, legacy: SavedSettings | null): Promise<ProviderSettings> {
  const provider = oldProvider(env, legacy);
  const settings = behavior(legacy ?? defaults(env));
  // Keep an encrypted v1 key readable until this provider is edited; the new
  // environment key is persisted only as ciphertext at the first workspace save.
  const envKey = legacy ? null : environmentAiKey(env);
  if (provider && envKey) {
    provider.encryptedKey = await encrypt(env, owner, provider.baseUrl, envKey, provider.id);
  }
  // A deployment with incomplete environment values cannot enable AI merely
  // by saving a new provider into an otherwise disabled workspace.
  if (!provider?.enabled) settings.enabled = false;
  return {
    version: 2, settings, providers: provider ? [provider] : [],
    defaultProviderId: provider?.enabled ? provider.id : null, strategy: 'default-only',
    revision: legacy?.revision ?? '', classificationConsent: legacy?.classificationConsent ?? null, nextProvider: 0
  };
}

async function readProviderKey(env: CloudflareEnv, owner: string, provider: StoredProvider) {
  if (!provider.encryptedKey) return null;
  const legacyKey = provider.id === 'legacy' && provider.encryptedKey.startsWith('v1.');
  return decrypt(env, owner, provider.baseUrl, provider.encryptedKey, legacyKey ? undefined : provider.id);
}

export async function configurationForProvider(env: CloudflareEnv, owner: string, provider: StoredProvider): Promise<MailAiConfig> {
  const apiKey = await readProviderKey(env, owner, provider);
  if (!apiKey) throw unavailable();
  const { baseUrl, model, apiFormat, timeoutMs, maxInputChars } = provider;
  return { apiKey, baseUrl, model, apiFormat, timeoutMs, maxInputChars };
}

async function updateProvider(env: CloudflareEnv, owner: string, current: ProviderSettings, value: unknown) {
  const input = object(value);
  onlyKeys(input, ['id', 'name', 'enabled', 'baseUrl', 'model', 'apiFormat', 'timeoutMs', 'maxInputChars', 'apiKey', 'clearApiKey']);
  if ((input.id !== undefined && !providerId(input.id)) || (input.apiKey !== undefined && input.apiKey !== '' && !validKey(input.apiKey))
    || (input.clearApiKey !== undefined && typeof input.clearApiKey !== 'boolean') || (input.apiKey && input.clearApiKey)) throw invalid();
  const previous = current.providers.find((provider) => provider.id === input.id);
  if (input.id !== undefined && !previous) throw new ApiError(404, 'AI_PROVIDER_NOT_FOUND', 'AI provider not found.');
  if (!previous && current.providers.length >= MAIL_AI_PROVIDER_LIMIT) throw new ApiError(400, 'AI_PROVIDER_LIMIT', `Up to ${MAIL_AI_PROVIDER_LIMIT} providers may be saved.`);
  const fields = providerFields(input, previous?.id ?? crypto.randomUUID());
  if (previous?.encryptedKey && previous.baseUrl !== fields.baseUrl && !input.clearApiKey && !input.apiKey) {
    throw new ApiError(400, 'AI_KEY_REENTRY_REQUIRED', 'Re-enter the API key when changing the endpoint.');
  }
  let encryptedKey = input.clearApiKey ? null : previous?.encryptedKey ?? null;
  if (validKey(input.apiKey)) {
    encryptedKey = await encrypt(env, owner, fields.baseUrl, input.apiKey, fields.id);
  } else if (previous && encryptedKey?.startsWith('v1.')) {
    const key = await readProviderKey(env, owner, previous);
    if (key) encryptedKey = await encrypt(env, owner, fields.baseUrl, key, fields.id);
  }
  if (fields.enabled && !encryptedKey) throw new ApiError(400, 'AI_KEY_REQUIRED', 'An API key is required to enable the provider.');
  const next = { ...fields, encryptedKey };
  return previous ? current.providers.map((provider) => provider.id === next.id ? next : provider) : [...current.providers, next];
}

export async function saveMailAiProviderSettings(env: CloudflareEnv, owner: string, value: unknown): Promise<MailAiProviderSettingsView> {
  if (!canEncrypt(env)) throw unavailable();
  const input = object(value);
  if (typeof input.revision !== 'string' || input.revision.length > 128) throw invalid();
  const saved = await loadProviderSettings(env, owner);
  const expectedRevision = saved.providers?.revision ?? saved.legacy?.revision ?? '';
  if (expectedRevision !== input.revision) throw conflict();
  const current = saved.providers ?? await upgrade(env, owner, saved.legacy);
  const next = { ...current };
  if (input.action === 'save-settings') {
    onlyKeys(input, ['action', 'revision', 'settings', 'defaultProviderId', 'strategy']);
    if ((input.defaultProviderId !== null && !providerId(input.defaultProviderId)) || !strategy(input.strategy)) throw invalid();
    next.settings = parseBehavior(input.settings);
    if ((input.defaultProviderId !== null || next.settings.enabled)
      && !current.providers.some((provider) => provider.enabled && provider.id === input.defaultProviderId)) {
      throw new ApiError(400, 'AI_DEFAULT_PROVIDER_REQUIRED', 'Choose an enabled default AI provider.');
    }
    next.defaultProviderId = input.defaultProviderId;
    next.strategy = input.strategy;
  } else if (input.action === 'save-provider') {
    onlyKeys(input, ['action', 'revision', 'provider']);
    next.providers = await updateProvider(env, owner, current, input.provider);
  } else if (input.action === 'delete-provider') {
    onlyKeys(input, ['action', 'revision', 'providerId']);
    if (!providerId(input.providerId)) throw invalid();
    next.providers = current.providers.filter((provider) => provider.id !== input.providerId);
    if (next.providers.length === current.providers.length) throw new ApiError(404, 'AI_PROVIDER_NOT_FOUND', 'AI provider not found.');
  } else {
    throw invalid();
  }

  const enabled = next.providers.filter((provider) => provider.enabled);
  if (!enabled.some((provider) => provider.id === next.defaultProviderId)) next.defaultProviderId = enabled[0]?.id ?? null;
  const targetsChanged = routingEndpoints(current) !== routingEndpoints(next);
  const settings = { ...next.settings };
  if (!next.defaultProviderId) settings.enabled = false;
  if (!settings.enabled || (targetsChanged && current.settings.automaticClassification)) settings.automaticClassification = false;
  next.settings = settings;
  next.classificationConsent = settings.automaticClassification ? current.classificationConsent ?? crypto.randomUUID() : null;
  const ids = (record: ProviderSettings) => routingProviders(record).map((provider) => [provider.id, provider.baseUrl]);
  const resetRotation = current.strategy !== next.strategy || current.defaultProviderId !== next.defaultProviderId
    || JSON.stringify(ids(current)) !== JSON.stringify(ids(next));
  next.revision = crypto.randomUUID();
  await writeProviderSettings(env, owner, next, expectedRevision, resetRotation, targetsChanged);
  return settingsView(env, next);
}

async function writeProviderSettings(env: CloudflareEnv, owner: string, next: ProviderSettings, expected: string, resetRotation: boolean, revokeTelegram: boolean) {
  const timestamp = new Date().toISOString();
  const fallback: SavedSettings = {
    enabled: false, automaticClassification: false, classificationConsent: null, baseUrl: '', model: '',
    apiFormat: 'chat-completions', timeoutMs: 15000, maxInputChars: 16000, summaryLanguage: 'auto',
    backgroundLanguage: 'zh-CN', revision: next.revision, encryptedKey: null
  };
  const providerJson = JSON.stringify({ ...next, nextProvider: 0 });
  const fallbackJson = JSON.stringify(fallback);
  // Keep an explicit disabled v1 value so old Workers cannot fall back to
  // deployment credentials after a v2 configuration has been saved.
  const save = env.DB.prepare(`INSERT INTO workspace_settings (user_id, theme, settings_json, created_at, updated_at)
    SELECT ?, 'system', json_object('mailAiProviders', json(?), 'mailAi', json(?)), ?, ?
    WHERE ? = '' OR EXISTS (SELECT 1 FROM workspace_settings WHERE user_id = ?)
    ON CONFLICT(user_id) DO UPDATE SET settings_json = json_set(workspace_settings.settings_json, '$.mailAi', json(?),
      '$.mailAiProviders', json_set(json(?), '$.nextProvider', CASE WHEN ? THEN 0
        ELSE COALESCE(json_extract(workspace_settings.settings_json, '$.mailAiProviders.nextProvider'), 0) END)), updated_at = ?
    WHERE COALESCE(json_extract(workspace_settings.settings_json, '$.mailAiProviders.revision'),
      json_extract(workspace_settings.settings_json, '$.mailAi.revision'), '') = ? RETURNING user_id`)
    .bind(owner, providerJson, fallbackJson, timestamp, timestamp, expected, owner, fallbackJson, providerJson, Number(resetRotation), timestamp, expected);
  if (!revokeTelegram) {
    if (!await save.first()) throw conflict();
    return;
  }

  const newRevision = `EXISTS (SELECT 1 FROM workspace_settings
    WHERE user_id = ? AND json_extract(settings_json, '$.mailAiProviders.revision') = ?)`;
  const [result] = await env.DB.batch([
    save,
    env.DB.prepare(`UPDATE workspace_telegram_bindings SET ai_summary_enabled = 0, updated_at = ?
      WHERE user_id = ? AND ai_summary_enabled = 1 AND ${newRevision}`).bind(timestamp, owner, owner, next.revision),
    env.DB.prepare(`UPDATE workspace_telegram_deliveries SET ai_summary_enabled = 0
      WHERE owner_user_id = ? AND ai_summary_enabled = 1 AND status IN ('pending', 'retryable', 'processing', 'failed', 'unknown_delivery')
        AND ${newRevision}`).bind(owner, owner, next.revision)
  ]);
  if (!result.meta.changes) throw conflict();
}

export async function reserveProviderTurn(env: CloudflareEnv, owner: string, saved: ProviderSettings, count: number) {
  const row = await env.DB.prepare(`UPDATE workspace_settings
    SET settings_json = json_set(settings_json, '$.mailAiProviders.nextProvider',
      (json_extract(settings_json, '$.mailAiProviders.nextProvider') + 1) % ?)
    WHERE user_id = ? AND json_extract(settings_json, '$.mailAiProviders.revision') = ?
    RETURNING json_extract(settings_json, '$.mailAiProviders.nextProvider') AS nextProvider`)
    .bind(count, owner, saved.revision).first<{ nextProvider: number }>();
  if (!row) throw new ApiError(409, 'AI_SETTINGS_CHANGED', 'AI settings changed. Please retry.');
  return (row.nextProvider + count - 1) % count;
}
