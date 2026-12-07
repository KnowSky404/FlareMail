import type { MailInboxCategory } from './categories';

/** Bump whenever the prompt, input projection or result contract changes. */
export const MAIL_AI_VERSION = 3;

export interface MailAiInput {
  subject: string;
  sender: string;
  body: string;
  language: string;
  truncated: boolean;
}

export interface MailAiAnalysis {
  summary: string;
  keyPoints: string[];
  actionItems: string[];
  /** Verbatim excerpts, never inferred or normalized dates. */
  dates: string[];
  language: string;
  suggestion: { category: MailInboxCategory; confidence: number; reason: string } | null;
}

export interface MailAiResponse {
  status: 'disabled' | 'unconfigured' | 'unsupported' | 'empty' | 'processing' | 'ready';
  analysis: MailAiAnalysis | null;
  truncated?: boolean;
  updatedAt?: number;
  refreshing?: boolean;
  appliedCategory?: MailInboxCategory;
  language?: string;
}

export const mailAiTranslationLanguages = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'it', 'pt', 'ar'] as const;
export type MailAiTranslationLanguage = typeof mailAiTranslationLanguages[number];

export function isMailAiTranslationLanguage(value: unknown): value is MailAiTranslationLanguage {
  return typeof value === 'string' && (mailAiTranslationLanguages as readonly string[]).includes(value);
}

export interface MailAiTranslation {
  text: string;
  language: MailAiTranslationLanguage;
  truncated: boolean;
}

export const mailAiApiFormats = ['chat-completions', 'responses'] as const;
export type MailAiApiFormat = typeof mailAiApiFormats[number];

export interface MailAiBehaviorSettings {
  enabled: boolean;
  automaticClassification: boolean;
  summaryLanguage: string;
  backgroundLanguage: 'zh-CN' | 'en';
}

export interface MailAiSettings extends MailAiBehaviorSettings {
  baseUrl: string;
  model: string;
  apiFormat: MailAiApiFormat;
  timeoutMs: number;
  maxInputChars: number;
}

export const MAIL_AI_PROVIDER_LIMIT = 10;
export type MailAiRoutingStrategy = 'default-only' | 'round-robin';

export interface MailAiProviderSettings extends Pick<MailAiSettings, 'enabled' | 'baseUrl' | 'model' | 'apiFormat' | 'timeoutMs' | 'maxInputChars'> {
  id: string;
  name: string;
  hasApiKey: boolean;
}

export interface MailAiProviderSettingsView {
  settings: MailAiBehaviorSettings;
  providers: MailAiProviderSettings[];
  defaultProviderId: string | null;
  strategy: MailAiRoutingStrategy;
  revision: string;
  source: 'server' | 'workspace';
  canSave: boolean;
}

export type MailAiProviderSettingsAction = { revision: string } & (
  | { action: 'save-settings'; settings: MailAiBehaviorSettings; defaultProviderId: string | null; strategy: MailAiRoutingStrategy }
  | { action: 'save-provider'; provider: Omit<MailAiProviderSettings, 'id' | 'hasApiKey'> & { id?: string; apiKey?: string; clearApiKey?: boolean } }
  | { action: 'delete-provider'; providerId: string }
);

export interface MailAiSettingsView {
  settings: MailAiSettings;
  hasApiKey: boolean;
  canSave: boolean;
  revision: string;
  source: 'server' | 'workspace';
}

/** A language code, never a free-form instruction to the model. */
export function parseMailAiLanguage(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 64 || value === 'auto' || !/^[a-z0-9-]+$/iu.test(value)) return null;
  try {
    const language = Intl.getCanonicalLocales(value)[0];
    return language && language !== 'auto' && language.length <= 64 ? language : null;
  } catch { return null; }
}
