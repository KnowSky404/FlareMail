import { toInboundMessageId } from '$lib/domain/mail';
import { createTranslator, type Locale, type Translator } from '$lib/i18n';
import type { TelegramInlineKeyboardMarkup } from './api';
import { cleanTelegramLine, cleanTelegramText, truncateTelegramText } from './utils';

export interface TelegramNotificationInput {
  appBaseUrl: string;
  emailMessageId: string;
  from: string;
  to: string;
  subject: string;
  receivedAt: string;
  timezone?: string;
  locale?: Locale;
  attachmentCount: number;
  snippet: string;
  privacyMode: boolean;
  summaryEnabled: boolean;
  aiSummary?: string;
  actions?: TelegramInlineKeyboardMarkup;
}

export interface TelegramNotificationPayload {
  text: string;
  disable_web_page_preview: true;
  reply_markup: TelegramInlineKeyboardMarkup;
}

export function telegramMailButton(appBaseUrl: string, emailMessageId: string, t: Translator) {
  const url = new URL(appBaseUrl);
  url.searchParams.set('folder', 'inbox');
  url.searchParams.set('message', toInboundMessageId(emailMessageId));
  return { text: t('telegramBot.open'), url: url.toString() };
}

export function formatTelegramReceivedAt(receivedAt: string, timezone = 'UTC', locale: Locale = 'zh-CN') {
  const date = new Date(receivedAt);
  if (Number.isNaN(date.valueOf())) return createTranslator(locale)('telegramBot.unknownField');
  let safeTimezone = 'UTC';
  try {
    new Intl.DateTimeFormat(locale, { timeZone: timezone || 'UTC' }).format(date);
    safeTimezone = timezone || 'UTC';
  } catch {
    // Keep old timezone values from aborting notification delivery.
  }
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: safeTimezone
  }).format(date);
}

export function buildTelegramNotification(input: TelegramNotificationInput): TelegramNotificationPayload {
  const t = createTranslator(input.locale ?? 'zh-CN');
  const button = telegramMailButton(input.appBaseUrl, input.emailMessageId, t);
  const webMarkup = { inline_keyboard: [[button]] };
  if (input.privacyMode) {
    return {
      text: t('telegramBot.privateNotification'),
      disable_web_page_preview: true,
      reply_markup: webMarkup
    };
  }

  const unknown = t('telegramBot.unknownField');
  const linkOmitted = t('telegramBot.linkOmitted');
  const lines = [
    t('telegramBot.notification'),
    t('telegramBot.from', { value: truncateTelegramText(cleanTelegramLine(input.from, unknown, linkOmitted), 240) }),
    t('telegramBot.to', { value: truncateTelegramText(cleanTelegramLine(input.to, unknown, linkOmitted), 254) }),
    t('telegramBot.subject', { value: truncateTelegramText(cleanTelegramLine(input.subject, t('telegramBot.noSubject'), linkOmitted), 300) }),
    t('telegramBot.receivedAt', { value: truncateTelegramText(cleanTelegramLine(
      formatTelegramReceivedAt(input.receivedAt, input.timezone, input.locale), unknown
    ), 64) }),
    t('telegramBot.attachments', { count: Math.max(0, Math.trunc(input.attachmentCount)) })
  ];
  if (input.summaryEnabled) {
    const summary = truncateTelegramText(cleanTelegramText(input.aiSummary ?? input.snippet, t('telegramBot.noSummary'), linkOmitted), 300);
    lines.push(t(input.aiSummary ? 'telegramBot.aiSummary' : 'telegramBot.summary', { value: summary }));
  }

  return {
    text: truncateTelegramText(lines.join('\n'), 1950),
    disable_web_page_preview: true,
    reply_markup: input.actions ?? webMarkup
  };
}

export function buildTelegramHelpPayload(appBaseUrl: string, locale: Locale = 'zh-CN'): TelegramNotificationPayload {
  const t = createTranslator(locale);
  return {
    text: t('telegramBot.help'),
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: t('telegramBot.openApp'), url: appBaseUrl }]] }
  };
}
