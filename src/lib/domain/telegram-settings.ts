import type { Locale } from '$lib/i18n/locale';

export const TELEGRAM_INTERACTION_PERMISSION_KEYS = [
  'interactionEnabled', 'bodyEnabled', 'replyEnabled', 'organizeEnabled', 'blockSenderEnabled'
] as const;

export const TELEGRAM_SETTING_KEYS = [
  'enabled', 'privacyMode', 'summaryEnabled', 'aiSummaryEnabled',
  ...TELEGRAM_INTERACTION_PERMISSION_KEYS
] as const;

export type TelegramSettingKey = (typeof TELEGRAM_SETTING_KEYS)[number];
export type TelegramSettings = Record<TelegramSettingKey, boolean> & { locale: Locale };
export type TelegramSettingsPatch = Partial<TelegramSettings>;
export type TelegramWebhookStatus = 'update_required' | 'registered' | null;
