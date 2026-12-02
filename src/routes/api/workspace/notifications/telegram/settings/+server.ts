import type { RequestHandler } from './$types';
import type { RequestEvent } from '@sveltejs/kit';
import { ApiError, apiSuccess, readJsonBody, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { findTelegramBinding, hasInteractiveTelegramTables, hasTelegramTables, updateTelegramSettings } from '$lib/server/db/telegram';
import { resolveTelegramConfig } from '$lib/server/telegram/config';
import { publicTelegramSettings, telegramFeatureError, telegramWorkspaceStatus } from '$lib/server/telegram/workspace';
import { TELEGRAM_INTERACTION_PERMISSION_KEYS, TELEGRAM_SETTING_KEYS, type TelegramSettingKey, type TelegramSettingsPatch } from '$lib/domain/telegram-settings';
import { isSupportedLocale } from '$lib/i18n/locale';

async function requireTelegramSchema(event: RequestEvent) {
  const env = getRequestEnv(event);
  if (!env?.DB) throw new ApiError(503, 'WORKSPACE_UNAVAILABLE', '工作区存储暂不可用。');
  const featureError = telegramFeatureError(resolveTelegramConfig(env));
  if (featureError) throw new ApiError(featureError.status, featureError.code, featureError.message, undefined, undefined, featureError.status >= 500);
  if (!await hasTelegramTables(env.DB)) throw new ApiError(503, 'SCHEMA_NOT_READY', 'Telegram 通知数据结构尚未就绪。');
  return env;
}

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  const env = getRequestEnv(event);
  if (!env?.DB) throw new ApiError(503, 'WORKSPACE_UNAVAILABLE', '工作区存储暂不可用。');
  return apiSuccess(event, await telegramWorkspaceStatus(env, session.userId));
});

export const PATCH: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  const env = await requireTelegramSchema(event);
  const body = await readJsonBody<Partial<Record<TelegramSettingKey | 'locale', unknown>>>(event, { maxBytes: 8 * 1024 });
  const settings: TelegramSettingsPatch = {};
  for (const key of TELEGRAM_SETTING_KEYS) {
    const value = body?.[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new ApiError(400, 'INVALID_TELEGRAM_SETTINGS', 'Telegram 设置值无效。', undefined, undefined, false);
    settings[key] = value;
  }
  if (body?.locale !== undefined) {
    if (!isSupportedLocale(body.locale)) throw new ApiError(400, 'INVALID_TELEGRAM_SETTINGS', 'Telegram 语言设置无效。', undefined, undefined, false);
    settings.locale = body.locale;
  }
  if (Object.keys(settings).length === 0) throw new ApiError(400, 'INVALID_TELEGRAM_SETTINGS', '至少提供一个 Telegram 设置。', undefined, undefined, false);
  const interactionPatch = settings.locale !== undefined || TELEGRAM_INTERACTION_PERMISSION_KEYS.some((key) => settings[key] !== undefined);
  if (interactionPatch && !await hasInteractiveTelegramTables(env.DB)) {
    throw new ApiError(503, 'SCHEMA_NOT_READY', 'Telegram 邮件交互数据结构尚未就绪。');
  }
  const binding = await findTelegramBinding(env.DB, session.userId);
  if (!binding || binding.state !== 'active') throw new ApiError(409, 'TELEGRAM_NOT_BOUND', '请先完成 Telegram 绑定确认。', undefined, undefined, false);
  const updated = await updateTelegramSettings(env.DB, session.userId, {
    ...settings,
    bindingId: binding.binding_id,
    authorizationVersion: binding.authorization_version
  });
  if (!updated) throw new ApiError(409, 'TELEGRAM_BINDING_CHANGED', 'Telegram 绑定已变化，请刷新设置。', undefined, undefined, false);
  return apiSuccess(event, { settings: publicTelegramSettings(updated) });
});

export const PUT = PATCH;
