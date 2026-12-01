import type { MailAiBehaviorSettings } from '$lib/domain/mail/ai';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { MailAiConfig } from './config';
import { resolveLegacyMailAiConfiguration } from './legacy-settings';
import { configurationForProvider, loadProviderSettings, reserveProviderTurn, routingProviders } from './provider-settings';

export { requireAiSettingsOwner, saveLegacyMailAiSettings as saveMailAiSettings } from './legacy-settings';
export { readMailAiSettings } from './provider-settings';

type TargetConfig = Omit<MailAiConfig, 'apiKey'>;
interface RoutingContext extends Omit<MailAiBehaviorSettings, 'enabled'> {
  revision: string | null;
  classificationConsent: string | null;
}
interface ResolvedRouting extends RoutingContext {
  status: 'configured';
  candidates: TargetConfig[];
  resolveConfig: (index: number) => Promise<MailAiConfig>;
  reserveTurn: (() => Promise<number>) | null;
  /** Used only for env credentials, where there is no D1 settings revision. */
  legacyConfig?: MailAiConfig;
}
type WorkspaceRouting = ResolvedRouting | (RoutingContext & { status: 'disabled' | 'unconfigured' });

export async function resolveWorkspaceMailAiRouting(env: CloudflareEnv, owner: string): Promise<WorkspaceRouting> {
  const saved = await loadProviderSettings(env, owner);
  if (!saved.providers) {
    const { status, config, ...general } = await resolveLegacyMailAiConfiguration(env, owner, saved.legacy);
    const context = { ...general, revision: saved.legacy?.revision ?? null };
    if (!config) return { status, ...context };
    const { baseUrl, model, apiFormat, timeoutMs, maxInputChars } = config;
    return {
      status: 'configured', ...context, candidates: [{ baseUrl, model, apiFormat, timeoutMs, maxInputChars }],
      resolveConfig: async () => config, reserveTurn: null, legacyConfig: config
    };
  }

  const stored = saved.providers;
  const { enabled, ...settings } = stored.settings;
  const context = { ...settings, revision: stored.revision, classificationConsent: stored.classificationConsent };
  if (!enabled) return { status: 'disabled', ...context };
  const providers = routingProviders(stored);
  if (!providers.length) return { status: 'unconfigured', ...context };
  return {
    status: 'configured',
    ...context,
    candidates: providers.map(({ baseUrl, model, apiFormat, timeoutMs, maxInputChars }) => ({ baseUrl, model, apiFormat, timeoutMs, maxInputChars })),
    resolveConfig: (index) => configurationForProvider(env, owner, providers[index]),
    reserveTurn: stored.strategy === 'round-robin' && providers.length > 1
      ? () => reserveProviderTurn(env, owner, stored, providers.length)
      : null
  };
}

export async function resolveWorkspaceMailAiConfiguration(env: CloudflareEnv, owner: string) {
  const routing = await resolveWorkspaceMailAiRouting(env, owner);
  const { status, automaticClassification, summaryLanguage, backgroundLanguage, classificationConsent } = routing;
  return {
    status, automaticClassification, summaryLanguage, backgroundLanguage, classificationConsent,
    config: routing.status === 'configured' ? await routing.resolveConfig(0) : null
  };
}
