import { decodeListCursor, encodeListCursor } from '$lib/server/workspace/list-cursor';
import { nowIso } from '$lib/server/workspace/shared';
import { isSupportedWorkspaceSchemaVersion, isWorkspaceRuntimeSchemaVersion } from './schema-version';
import type { TelegramSettingsPatch } from '$lib/domain/telegram-settings';
import type { Locale } from '$lib/i18n/locale';

export type TelegramBindingState = 'candidate' | 'active' | 'revoked';
export type TelegramDeliveryStatus = 'pending' | 'processing' | 'retryable' | 'sent' | 'failed' | 'unknown_delivery' | 'cancelled';

export interface TelegramBindingRow {
  user_id: string;
  binding_id: string;
  state: TelegramBindingState;
  telegram_user_id: string | null;
  telegram_chat_id: string | null;
  telegram_username: string | null;
  telegram_display_name: string;
  candidate_challenge_id: string | null;
  candidate_expires_at: string | null;
  enabled: number;
  privacy_mode: number;
  summary_enabled: number;
  ai_summary_enabled: number;
  authorization_version: number;
  interaction_enabled?: number;
  body_enabled?: number;
  reply_enabled?: number;
  organize_enabled?: number;
  block_sender_enabled?: number;
  locale?: Locale;
  interaction_version?: number;
  bound_at: string | null;
  confirmed_at: string | null;
  revoked_at: string | null;
  last_sent_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramChallengeRow {
  id: string;
  owner_user_id: string;
  token_hash: string;
  status: 'pending' | 'consumed' | 'replaced' | 'expired';
  expires_at: string;
  consumed_at: string | null;
  consumed_update_id: string | null;
  replaced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramDeliveryRow {
  id: string;
  owner_user_id: string;
  email_message_id: string;
  channel: 'telegram';
  binding_id: string;
  authorization_version: number;
  privacy_mode: number;
  summary_enabled: number;
  ai_summary_enabled: number;
  ai_attempted: number;
  status: TelegramDeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  claim_token: string | null;
  lease_expires_at: string | null;
  external_started: number;
  external_started_at: string | null;
  telegram_message_id: string | null;
  interaction_version?: number | null;
  bot_identity?: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramDeliveryDetailRow extends TelegramDeliveryRow {
  subject: string;
  received_at: string;
}

export interface ClaimedTelegramDelivery {
  id: string;
  owner_user_id: string;
  email_message_id: string;
  binding_id: string;
  authorization_version: number;
  attempts: number;
  max_attempts: number;
  claim_token: string;
  telegram_chat_id: string;
  privacy_mode: number;
  summary_enabled: number;
  ai_summary_enabled: number;
  ai_attempted: number;
  telegram_username: string | null;
  timezone: string;
  from_address: string;
  to_address: string;
  subject: string;
  received_at: string;
  snippet: string;
  attachment_count: number;
}

interface ClaimedTelegramDeliveryLease {
  id: string;
  owner_user_id: string;
  email_message_id: string;
  binding_id: string;
  authorization_version: number;
  attempts: number;
  max_attempts: number;
  claim_token: string;
}

const resultChanges = (result: D1Result<unknown> | undefined) => Number(result?.meta?.changes ?? 0);

export function telegramTableProbe(db: D1Database) {
  return db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN (
      'workspace_telegram_bindings',
      'workspace_telegram_bind_challenges',
      'workspace_telegram_updates',
      'workspace_telegram_deliveries',
      'workspace_telegram_rate_limits',
      'workspace_telegram_delivery_limits'
    )
  `).all<{ name: string }>();
}

const telegramRequiredColumns = {
  workspace_telegram_bindings: [
    'user_id', 'binding_id', 'state', 'telegram_user_id', 'telegram_chat_id', 'telegram_username',
    'telegram_display_name', 'candidate_challenge_id', 'candidate_expires_at', 'enabled',
    'privacy_mode', 'summary_enabled', 'ai_summary_enabled', 'authorization_version', 'bound_at', 'confirmed_at',
    'revoked_at', 'last_sent_at', 'last_error_code', 'last_error_at', 'created_at', 'updated_at'
  ],
  workspace_telegram_bind_challenges: [
    'id', 'owner_user_id', 'token_hash', 'status', 'expires_at', 'consumed_at', 'consumed_update_id',
    'replaced_at', 'created_at', 'updated_at'
  ],
  workspace_telegram_updates: ['update_id', 'processing_token', 'status', 'result_code', 'created_at', 'processed_at'],
  workspace_telegram_deliveries: [
    'id', 'owner_user_id', 'email_message_id', 'channel', 'binding_id', 'authorization_version', 'privacy_mode',
    'summary_enabled', 'ai_summary_enabled', 'ai_attempted', 'status', 'attempts', 'max_attempts', 'next_attempt_at', 'claim_token',
    'lease_expires_at', 'external_started', 'external_started_at', 'telegram_message_id',
    'last_error_code', 'last_error_at', 'completed_at', 'created_at', 'updated_at'
  ],
  workspace_telegram_rate_limits: ['user_id', 'action', 'attempt_count', 'window_started_at', 'reset_at', 'updated_at'],
  workspace_telegram_delivery_limits: ['scope', 'next_allowed_at', 'cooldown_until', 'updated_at']
} as const;

async function hasRequiredTelegramColumns(db: D1Database) {
  const checks = await Promise.all(Object.entries(telegramRequiredColumns).map(async ([table, columns]) => {
    const result = await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
    const present = new Set(result.results?.map(({ name }) => name));
    return columns.every((column) => present.has(column));
  }));
  return checks.every(Boolean);
}

export async function hasTelegramTables(db: D1Database) {
  try {
    const result = await telegramTableProbe(db);
    if (new Set(result.results?.map(({ name }) => name)).size !== 6) return false;
    const metadata = await db.prepare(
      'SELECT schema_version FROM workspace_schema_metadata WHERE schema_name = ?'
    ).bind('flaremail').first<{ schema_version: number }>();
    if (!isWorkspaceRuntimeSchemaVersion(metadata?.schema_version)) return false;
    return await hasRequiredTelegramColumns(db);
  } catch {
    return false;
  }
}

const interactiveTelegramColumns = {
  workspace_telegram_bindings: [
    'interaction_enabled', 'body_enabled', 'reply_enabled', 'organize_enabled',
    'block_sender_enabled', 'interaction_version', 'locale'
  ],
  workspace_telegram_deliveries: ['interaction_version', 'bot_identity'],
  workspace_telegram_webhooks: ['user_id', 'bot_identity', 'updated_at'],
  workspace_telegram_interactions: [
    'id', 'owner_user_id', 'email_message_id', 'binding_id', 'authorization_version',
    'interaction_version', 'bot_identity', 'telegram_user_id', 'telegram_chat_id',
    'telegram_message_id', 'delivery_id', 'kind', 'state', 'payload', 'selected_slot',
    'created_at', 'expires_at', 'updated_at'
  ]
} as const;

export async function hasInteractiveTelegramTables(db: D1Database) {
  const groups = Object.entries(interactiveTelegramColumns);
  const counts = groups.map(([table, columns]) =>
    `SELECT COUNT(*) FROM pragma_table_info('${table}') WHERE name IN (${columns.map((column) => `'${column}'`).join(', ')})`);
  try {
    const row = await db.prepare(`
      SELECT schema_version, (${counts.join(') + (')}) AS present_columns, (
        SELECT COUNT(*) FROM sqlite_master
        WHERE type = 'trigger' AND name IN (
          'workspace_telegram_interaction_authorization', 'workspace_telegram_cancel_revoked_interactions'
        )
      ) AS present_triggers
      FROM workspace_schema_metadata WHERE schema_name = 'flaremail'
    `).first<{ schema_version: number; present_columns: number; present_triggers: number }>();
    return isSupportedWorkspaceSchemaVersion(row?.schema_version)
      && row?.present_columns === groups.reduce((total, [, columns]) => total + columns.length, 0)
      && row?.present_triggers === 2;
  } catch {
    return false;
  }
}

export async function readTelegramWebhookIdentity(db: D1Database, userId: string): Promise<string | null> {
  const row = await db.prepare(`
    SELECT bot_identity FROM workspace_telegram_webhooks WHERE user_id = ?
  `).bind(userId).first<{ bot_identity: string }>();
  return row?.bot_identity ?? null;
}

export async function saveTelegramWebhookIdentity(db: D1Database, userId: string, identity: string) {
  const now = nowIso();
  await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET interaction_version = interaction_version + 1, updated_at = ?
      WHERE user_id = ?
        AND EXISTS (
          SELECT 1 FROM workspace_telegram_webhooks
          WHERE user_id = ? AND bot_identity <> ?
        )
    `).bind(now, userId, userId, identity),
    db.prepare(`
      INSERT INTO workspace_telegram_webhooks (user_id, bot_identity, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET bot_identity = excluded.bot_identity, updated_at = excluded.updated_at
    `).bind(userId, identity, now)
  ]);
}

export async function cleanupTelegramState(db: D1Database, now: string, maxRows = 500) {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(maxRows)));
  const nowMs = Date.parse(now);
  const referenceMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const challengeCutoff = new Date(referenceMs - 30 * 24 * 60 * 60 * 1000).toISOString();
  const deliveryCutoff = new Date(referenceMs - 180 * 24 * 60 * 60 * 1000).toISOString();
  const results = await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_bind_challenges
      SET status = 'expired', updated_at = ?
      WHERE status = 'pending' AND expires_at <= ?
        AND id IN (
          SELECT id FROM workspace_telegram_bind_challenges
          WHERE status = 'pending' AND expires_at <= ?
          ORDER BY expires_at ASC, id ASC LIMIT ?
        )
    `).bind(now, now, now, safeLimit),
    db.prepare(`
      UPDATE workspace_telegram_deliveries
      SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL,
        completed_at = ?, updated_at = ?
      WHERE owner_user_id IN (
        SELECT user_id FROM workspace_telegram_bindings
        WHERE state = 'candidate' AND candidate_expires_at IS NOT NULL AND candidate_expires_at <= ?
        ORDER BY candidate_expires_at ASC, user_id ASC LIMIT ?
      )
        AND status IN ('pending', 'retryable', 'processing')
        AND external_started = 0
    `).bind(now, now, now, safeLimit),
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET state = 'revoked', enabled = 0, telegram_user_id = NULL, telegram_chat_id = NULL,
        telegram_username = NULL, telegram_display_name = '', candidate_challenge_id = NULL,
        candidate_expires_at = NULL, authorization_version = authorization_version + 1,
        revoked_at = ?, updated_at = ?
      WHERE user_id IN (
        SELECT user_id FROM workspace_telegram_bindings
        WHERE state = 'candidate' AND candidate_expires_at IS NOT NULL AND candidate_expires_at <= ?
        ORDER BY candidate_expires_at ASC, user_id ASC LIMIT ?
      )
    `).bind(now, now, now, safeLimit),
    db.prepare(`
      DELETE FROM workspace_telegram_bind_challenges
      WHERE status IN ('consumed', 'replaced', 'expired') AND updated_at < ?
        AND id IN (
          SELECT id FROM workspace_telegram_bind_challenges
          WHERE status IN ('consumed', 'replaced', 'expired') AND updated_at < ?
          ORDER BY updated_at ASC, id ASC LIMIT ?
        )
    `).bind(challengeCutoff, challengeCutoff, safeLimit),
    db.prepare(`
      DELETE FROM workspace_telegram_updates
      WHERE status IN ('processed', 'ignored') AND created_at < ?
        AND update_id IN (
          SELECT update_id FROM workspace_telegram_updates
          WHERE status IN ('processed', 'ignored') AND created_at < ?
          ORDER BY created_at ASC, update_id ASC LIMIT ?
        )
    `).bind(challengeCutoff, challengeCutoff, safeLimit),
    db.prepare(`
      DELETE FROM workspace_telegram_deliveries
      WHERE status IN ('sent', 'failed', 'cancelled') AND completed_at IS NOT NULL AND completed_at < ?
        AND id IN (
          SELECT id FROM workspace_telegram_deliveries
          WHERE status IN ('sent', 'failed', 'cancelled') AND completed_at IS NOT NULL AND completed_at < ?
          ORDER BY completed_at ASC, id ASC LIMIT ?
        )
    `).bind(deliveryCutoff, deliveryCutoff, safeLimit)
  ]);
  return {
    expiredChallenges: resultChanges(results[0]),
    cancelledExpiredCandidates: resultChanges(results[1]),
    expiredCandidates: resultChanges(results[2]),
    deletedChallenges: resultChanges(results[3]),
    deletedUpdates: resultChanges(results[4]),
    deletedDeliveries: resultChanges(results[5])
  };
}

export function findTelegramBinding(db: D1Database, userId: string) {
  return db.prepare(`SELECT * FROM workspace_telegram_bindings WHERE user_id = ?`).bind(userId).first<TelegramBindingRow>();
}

export function findTelegramBindingByChat(db: D1Database, chatId: string) {
  return db.prepare(`
    SELECT * FROM workspace_telegram_bindings
    WHERE telegram_chat_id = ? AND state IN ('candidate', 'active')
    LIMIT 1
  `).bind(chatId).first<TelegramBindingRow>();
}

export async function createTelegramChallenge(
  db: D1Database,
  userId: string,
  challengeId: string,
  tokenHash: string,
  expiresAt: string
) {
  const now = nowIso();
  const result = await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_bind_challenges
      SET status = 'replaced', replaced_at = ?, updated_at = ?
      WHERE owner_user_id = ? AND status = 'pending'
    `).bind(now, now, userId),
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET state = 'revoked', enabled = 0, telegram_user_id = NULL, telegram_chat_id = NULL,
        telegram_username = NULL, telegram_display_name = '', candidate_challenge_id = NULL,
        candidate_expires_at = NULL, revoked_at = ?, updated_at = ?
      WHERE user_id = ? AND state = 'candidate'
    `).bind(now, now, userId),
    db.prepare(`
      INSERT INTO workspace_telegram_bind_challenges
        (id, owner_user_id, token_hash, status, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?)
    `).bind(challengeId, userId, tokenHash, expiresAt, now, now)
  ]);
  return { replaced: resultChanges(result[0]), challengeId };
}

export interface TelegramWebhookBindingInput {
  updateId: string;
  processingToken: string;
  challengeHash: string;
  telegramUserId: string;
  telegramChatId: string;
  telegramUsername: string | null;
  telegramDisplayName: string;
  now: string;
}

export async function consumeTelegramChallenge(
  db: D1Database,
  input: TelegramWebhookBindingInput
): Promise<'bound' | 'duplicate' | 'invalid' | 'conflict'> {
  // The update row starts in `processing`; the same D1 batch consumes the
  // challenge, creates/replaces the candidate binding, and publishes the
  // final update status. A duplicate update cannot consume a challenge
  // because the processing-token predicate rejects a different token.
  const result = await db.batch([
    db.prepare(`
      INSERT INTO workspace_telegram_updates
        (update_id, processing_token, status, result_code, created_at, processed_at)
      VALUES (?, ?, 'processing', 'received', ?, ?)
      ON CONFLICT(update_id) DO NOTHING
    `).bind(input.updateId, input.processingToken, input.now, input.now),
    db.prepare(`
      UPDATE workspace_telegram_bind_challenges
      SET status = 'consumed', consumed_at = ?, consumed_update_id = ?, updated_at = ?
      WHERE token_hash = ? AND status = 'pending' AND expires_at > ?
        AND NOT EXISTS (
          SELECT 1 FROM workspace_telegram_updates
          WHERE update_id = ? AND processing_token <> ?
        )
    `).bind(input.now, input.updateId, input.now, input.challengeHash, input.now, input.updateId, input.processingToken),
    db.prepare(`
      INSERT INTO workspace_telegram_bindings (
        user_id, binding_id, state, telegram_user_id, telegram_chat_id,
        telegram_username, telegram_display_name, candidate_challenge_id,
        candidate_expires_at, enabled, privacy_mode, summary_enabled,
        authorization_version, bound_at, created_at, updated_at
      )
      SELECT c.owner_user_id, lower(hex(randomblob(16))), 'candidate', ?, ?, ?, ?, c.id,
        c.expires_at, 0, 0, 0, 1, ?, ?, ?
      FROM workspace_telegram_bind_challenges AS c
      WHERE c.token_hash = ? AND c.status = 'consumed' AND c.consumed_update_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM workspace_telegram_bindings AS target
          WHERE target.telegram_chat_id = ? AND target.state IN ('candidate', 'active')
        )
        AND NOT EXISTS (
          SELECT 1 FROM workspace_telegram_updates
          WHERE update_id = ? AND processing_token <> ?
        )
      ON CONFLICT(user_id) DO UPDATE SET
        state = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.state ELSE 'candidate' END,
        telegram_user_id = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.telegram_user_id ELSE excluded.telegram_user_id END,
        telegram_chat_id = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.telegram_chat_id ELSE excluded.telegram_chat_id END,
        telegram_username = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.telegram_username ELSE excluded.telegram_username END,
        telegram_display_name = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.telegram_display_name ELSE excluded.telegram_display_name END,
        candidate_challenge_id = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.candidate_challenge_id ELSE excluded.candidate_challenge_id END,
        candidate_expires_at = CASE WHEN workspace_telegram_bindings.state = 'active' THEN workspace_telegram_bindings.candidate_expires_at ELSE excluded.candidate_expires_at END,
        updated_at = excluded.updated_at
      WHERE workspace_telegram_bindings.state <> 'active'
    `).bind(
      input.telegramUserId,
      input.telegramChatId,
      input.telegramUsername,
      input.telegramDisplayName,
      input.now,
      input.now,
      input.now,
      input.challengeHash,
      input.updateId,
      input.telegramChatId,
      input.updateId,
      input.processingToken
    ),
    db.prepare(`
      UPDATE workspace_telegram_updates AS u
      SET status = CASE WHEN EXISTS (
          SELECT 1
          FROM workspace_telegram_bind_challenges AS c
          JOIN workspace_telegram_bindings AS b ON b.candidate_challenge_id = c.id AND b.state = 'candidate'
          WHERE c.token_hash = ? AND c.status = 'consumed' AND c.consumed_update_id = ?
        ) THEN 'processed' ELSE 'ignored' END,
        result_code = CASE
          WHEN EXISTS (
            SELECT 1
            FROM workspace_telegram_bind_challenges AS c
            JOIN workspace_telegram_bindings AS b ON b.candidate_challenge_id = c.id AND b.state = 'candidate'
            WHERE c.token_hash = ? AND c.status = 'consumed' AND c.consumed_update_id = ?
          ) THEN 'bound'
          WHEN EXISTS (
            SELECT 1 FROM workspace_telegram_bind_challenges AS c
            WHERE c.token_hash = ? AND c.status = 'consumed' AND c.consumed_update_id = ?
          ) THEN 'binding_conflict'
          ELSE 'invalid_challenge'
        END,
        processed_at = ?
      WHERE update_id = ? AND processing_token = ?
    `).bind(
      input.challengeHash,
      input.updateId,
      input.challengeHash,
      input.updateId,
      input.challengeHash,
      input.updateId,
      input.now,
      input.updateId,
      input.processingToken
    )
  ]);
  if (resultChanges(result[0]) === 0) return 'duplicate';
  if (resultChanges(result[1]) === 0) return 'invalid';
  if (resultChanges(result[2]) === 0) return 'conflict';
  return 'bound';
}

export async function recordTelegramIgnoredUpdate(db: D1Database, updateId: string, resultCode: string) {
  const now = nowIso();
  const result = await db.prepare(`
    INSERT INTO workspace_telegram_updates
      (update_id, processing_token, status, result_code, created_at, processed_at)
    VALUES (?, ?, 'ignored', ?, ?, ?)
    ON CONFLICT(update_id) DO NOTHING
  `).bind(updateId, crypto.randomUUID(), resultCode, now, now).run();
  return resultChanges(result) > 0;
}

export async function processTelegramStopUpdate(
  db: D1Database,
  input: { updateId: string; telegramChatId: string; now?: string }
) {
  const now = input.now ?? nowIso();
  const processingToken = crypto.randomUUID();
  const results = await db.batch([
    db.prepare(`
      INSERT INTO workspace_telegram_updates
        (update_id, processing_token, status, result_code, created_at, processed_at)
      VALUES (?, ?, 'processing', 'stop', ?, ?)
      ON CONFLICT(update_id) DO NOTHING
    `).bind(input.updateId, processingToken, now, now),
    db.prepare(`
      UPDATE workspace_telegram_deliveries
      SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL,
        completed_at = ?, updated_at = ?
      WHERE owner_user_id IN (
        SELECT user_id FROM workspace_telegram_bindings
        WHERE telegram_chat_id = ? AND state IN ('candidate', 'active')
      )
        AND status IN ('pending', 'retryable', 'processing')
        AND external_started = 0
        AND EXISTS (
          SELECT 1 FROM workspace_telegram_updates
          WHERE update_id = ? AND processing_token = ? AND status = 'processing'
        )
    `).bind(now, now, input.telegramChatId, input.updateId, processingToken),
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET state = 'revoked', enabled = 0, telegram_user_id = NULL, telegram_chat_id = NULL,
        telegram_username = NULL, telegram_display_name = '', candidate_challenge_id = NULL,
        candidate_expires_at = NULL, authorization_version = authorization_version + 1,
        revoked_at = ?, updated_at = ?
      WHERE telegram_chat_id = ? AND state IN ('candidate', 'active')
        AND EXISTS (
          SELECT 1 FROM workspace_telegram_updates
          WHERE update_id = ? AND processing_token = ? AND status = 'processing'
        )
    `).bind(now, now, input.telegramChatId, input.updateId, processingToken),
    db.prepare(`
      UPDATE workspace_telegram_updates
      SET status = 'ignored', processed_at = ?
      WHERE update_id = ? AND processing_token = ? AND status = 'processing'
    `).bind(now, input.updateId, processingToken)
  ]);

  return {
    duplicate: resultChanges(results[0]) === 0,
    revoked: resultChanges(results[2]) > 0
  };
}

export async function activateTelegramBinding(db: D1Database, userId: string, now = nowIso()) {
  const result = await db.prepare(`
    UPDATE workspace_telegram_bindings
    SET state = 'active', enabled = 0, confirmed_at = ?, candidate_challenge_id = NULL,
      candidate_expires_at = NULL, updated_at = ?
    WHERE user_id = ? AND state = 'candidate' AND telegram_chat_id IS NOT NULL
      AND candidate_challenge_id IS NOT NULL AND candidate_expires_at > ?
  `).bind(now, now, userId, now).run();
  return resultChanges(result) > 0;
}

const telegramSettingsColumns = {
  enabled: 'enabled',
  privacyMode: 'privacy_mode',
  summaryEnabled: 'summary_enabled',
  aiSummaryEnabled: 'ai_summary_enabled',
  interactionEnabled: 'interaction_enabled',
  bodyEnabled: 'body_enabled',
  replyEnabled: 'reply_enabled',
  organizeEnabled: 'organize_enabled',
  blockSenderEnabled: 'block_sender_enabled',
  locale: 'locale'
} as const satisfies Record<keyof TelegramSettingsPatch, string>;

export async function updateTelegramSettings(
  db: D1Database,
  userId: string,
  settings: TelegramSettingsPatch & { bindingId?: string; authorizationVersion?: number }
) {
  const current = await findTelegramBinding(db, userId);
  const bindingId = settings.bindingId ?? current?.binding_id;
  const authorizationVersion = settings.authorizationVersion ?? current?.authorization_version;
  if (current?.state !== 'active' || current.binding_id !== bindingId || current.authorization_version !== authorizationVersion) return null;

  const keys = (Object.keys(telegramSettingsColumns) as (keyof TelegramSettingsPatch)[])
    .filter((key) => settings[key] !== undefined);
  if (!keys.length) return current;
  const values = keys.map((key) => typeof settings[key] === 'boolean' ? Number(settings[key]) : settings[key]);
  const now = nowIso();
  const [updated] = await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET ${keys.map((key) => `${telegramSettingsColumns[key]} = ?`).join(', ')}, updated_at = ?
      WHERE user_id = ? AND state = 'active' AND binding_id = ? AND authorization_version = ?
    `).bind(...values, now, userId, bindingId, authorizationVersion),
    ...(settings.enabled === false ? [db.prepare(`
      UPDATE workspace_telegram_deliveries
      SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL,
        completed_at = ?, updated_at = ?
      WHERE changes() = 1 AND owner_user_id = ? AND status IN ('pending', 'retryable', 'processing') AND external_started = 0
    `).bind(now, now, userId)] : [])
  ]);
  if (resultChanges(updated) === 0) return null;
  const binding = await findTelegramBinding(db, userId);
  return binding?.state === 'active' && binding.binding_id === bindingId && binding.authorization_version === authorizationVersion
    ? binding : null;
}

export async function revokeTelegramBinding(db: D1Database, userId: string) {
  const now = nowIso();
  const results = await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET state = 'revoked', enabled = 0, telegram_user_id = NULL, telegram_chat_id = NULL,
        telegram_username = NULL, telegram_display_name = '', candidate_challenge_id = NULL,
        candidate_expires_at = NULL, authorization_version = authorization_version + 1,
        revoked_at = ?, updated_at = ?
      WHERE user_id = ?
    `).bind(now, now, userId),
    db.prepare(`
      UPDATE workspace_telegram_deliveries
      SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
      WHERE owner_user_id = ? AND status IN ('pending', 'retryable', 'processing') AND external_started = 0
    `).bind(now, now, userId)
  ]);
  return resultChanges(results[0]) > 0;
}

export function insertTelegramDeliveryIfEligible(
  db: D1Database,
  input: { deliveryId: string; ownerUserId: string; emailMessageId: string; nextAttemptAt: string; now: string }
) {
  return db.prepare(`
    INSERT INTO workspace_telegram_deliveries (
      id, owner_user_id, email_message_id, channel, binding_id,
      authorization_version, privacy_mode, summary_enabled, ai_summary_enabled, status, attempts, max_attempts, next_attempt_at,
      created_at, updated_at
    )
    SELECT ?, e.owner_user_id, e.id, 'telegram', b.binding_id,
      b.authorization_version, b.privacy_mode, b.summary_enabled, b.ai_summary_enabled, 'pending', 0, 5, ?, ?, ?
    FROM email_messages AS e
    JOIN workspace_telegram_bindings AS b
      ON b.user_id = e.owner_user_id AND b.state = 'active' AND b.enabled = 1
    LEFT JOIN workspace_email_states AS s
      ON s.user_id = e.owner_user_id AND s.email_message_id = e.id
    WHERE e.id = ? AND e.owner_user_id = ? AND e.recipient_status IN ('managed', 'unregistered')
      AND s.deleted_at IS NULL
    ON CONFLICT(channel, owner_user_id, email_message_id) DO NOTHING
  `).bind(input.deliveryId, input.nextAttemptAt, input.now, input.now, input.emailMessageId, input.ownerUserId);
}

export async function listTelegramDeliveryPage(db: D1Database, userId: string, limit = 20, cursorValue: string | null = null) {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
  const cursor = decodeListCursor(cursorValue, 'telegram', userId);
  const result = await db.prepare(`
    SELECT d.*, e.subject, COALESCE(e.created_at, e."timestamp") AS received_at
    FROM workspace_telegram_deliveries AS d
    JOIN email_messages AS e ON e.id = d.email_message_id AND e.owner_user_id = d.owner_user_id
    WHERE d.owner_user_id = ?
      ${cursor ? 'AND (d.created_at < ? OR (d.created_at = ? AND d.id < ?))' : ''}
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT ?
  `).bind(userId, ...(cursor ? [cursor.timestamp, cursor.timestamp, cursor.id] : []), safeLimit + 1).all<TelegramDeliveryDetailRow>();
  const rows = result.results ?? [];
  const deliveries = rows.slice(0, safeLimit);
  const last = deliveries.at(-1);
  const hasMore = rows.length > safeLimit;
  return { deliveries, hasMore, nextCursor: hasMore && last ? encodeListCursor({ scope: 'telegram', owner: userId, timestamp: last.created_at, id: last.id }) : null };
}

export async function listTelegramDeliveries(db: D1Database, userId: string, limit = 20) {
  return (await listTelegramDeliveryPage(db, userId, limit)).deliveries;
}

export async function retryTelegramDelivery(db: D1Database, userId: string, deliveryId: string) {
  const now = nowIso();
  const result = await db.prepare(`
    UPDATE workspace_telegram_deliveries
    SET status = 'pending', attempts = 0, next_attempt_at = ?, claim_token = NULL, lease_expires_at = NULL,
      external_started = 0, external_started_at = NULL, last_error_code = NULL,
      last_error_at = NULL, updated_at = ?
    WHERE id = ? AND owner_user_id = ? AND status IN ('failed', 'retryable', 'unknown_delivery')
      AND EXISTS (
        SELECT 1 FROM workspace_telegram_bindings AS b
        WHERE b.user_id = workspace_telegram_deliveries.owner_user_id
          AND b.binding_id = workspace_telegram_deliveries.binding_id
          AND b.state = 'active' AND b.enabled = 1
          AND b.authorization_version = workspace_telegram_deliveries.authorization_version
      )
  `).bind(now, now, deliveryId, userId).run();
  return resultChanges(result) > 0;
}

export async function claimTelegramDelivery(db: D1Database, now: string, leaseUntil: string) {
  const claimToken = crypto.randomUUID();
  const row = await db.prepare(`
    UPDATE workspace_telegram_deliveries
    SET status = 'processing', attempts = attempts + 1, claim_token = ?, lease_expires_at = ?,
      external_started = 0, external_started_at = NULL, updated_at = ?
    WHERE id = (
      SELECT id FROM workspace_telegram_deliveries
      WHERE (status IN ('pending', 'retryable') AND next_attempt_at <= ? AND attempts < max_attempts)
         OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND external_started = 0 AND attempts < max_attempts)
      ORDER BY next_attempt_at ASC, created_at ASC, id ASC
      LIMIT 1
    )
    RETURNING id, owner_user_id, email_message_id, binding_id, authorization_version,
      attempts, max_attempts, claim_token
  `).bind(claimToken, leaseUntil, now, now, now).first<ClaimedTelegramDeliveryLease>();
  if (!row) return null;
  const detail = await db.prepare(`
    SELECT d.id, d.owner_user_id, d.email_message_id, d.binding_id, d.authorization_version,
      d.attempts, d.max_attempts, d.claim_token, b.telegram_chat_id,
      CASE WHEN b.privacy_mode = 1 OR d.privacy_mode = 1 THEN 1 ELSE 0 END AS privacy_mode,
      CASE WHEN b.privacy_mode = 1 OR d.privacy_mode = 1 THEN 0
        WHEN b.summary_enabled = 1 AND d.summary_enabled = 1 THEN 1 ELSE 0 END AS summary_enabled,
      CASE WHEN b.privacy_mode = 0 AND d.privacy_mode = 0 AND b.summary_enabled = 1 AND d.summary_enabled = 1
        AND b.ai_summary_enabled = 1 AND d.ai_summary_enabled = 1 THEN 1 ELSE 0 END AS ai_summary_enabled,
      d.ai_attempted, b.telegram_username, u.timezone,
      e."from" AS from_address, e."to" AS to_address, e.subject,
      COALESCE(e.created_at, e."timestamp") AS received_at, e.snippet,
      (SELECT COUNT(*) FROM workspace_attachments AS a WHERE a.message_id = e.id AND a.relation_type = 'inbound') AS attachment_count
    FROM workspace_telegram_deliveries AS d
    JOIN workspace_telegram_bindings AS b
      ON b.user_id = d.owner_user_id AND b.binding_id = d.binding_id
      AND b.state = 'active' AND b.enabled = 1
      AND b.authorization_version = d.authorization_version
    JOIN workspace_users AS u ON u.id = d.owner_user_id
    JOIN email_messages AS e ON e.id = d.email_message_id AND e.owner_user_id = d.owner_user_id
      AND e.recipient_status IN ('managed', 'unregistered')
    LEFT JOIN workspace_email_states AS s
      ON s.user_id = d.owner_user_id AND s.email_message_id = e.id
    WHERE d.id = ? AND d.claim_token = ? AND s.deleted_at IS NULL
  `).bind(row.id, row.claim_token).first<ClaimedTelegramDelivery>();
  if (!detail) {
    await markTelegramCancelled(db, row.id, row.claim_token, 'binding_not_active');
    return null;
  }
  return detail;
}

export async function markTelegramCancelled(db: D1Database, deliveryId: string, claimToken: string, errorCode = 'binding_not_active') {
  const now = nowIso();
  await db.prepare(`
    UPDATE workspace_telegram_deliveries
    SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL,
      last_error_code = ?, last_error_at = ?, completed_at = ?, updated_at = ?
    WHERE id = ? AND claim_token = ? AND status = 'processing'
  `).bind(errorCode, now, now, now, deliveryId, claimToken).run();
}

const telegramAiAuthorization = `d.id = ? AND d.claim_token = ? AND d.status = 'processing' AND d.external_started = 0
  AND d.lease_expires_at > ? AND d.ai_summary_enabled = 1 AND d.summary_enabled = 1 AND d.privacy_mode = 0
  AND EXISTS (SELECT 1 FROM workspace_telegram_bindings AS b
    WHERE b.user_id = d.owner_user_id AND b.binding_id = d.binding_id
      AND b.authorization_version = d.authorization_version AND b.state = 'active' AND b.enabled = 1
      AND b.privacy_mode = 0 AND b.summary_enabled = 1 AND b.ai_summary_enabled = 1)
  AND EXISTS (SELECT 1 FROM email_messages AS e LEFT JOIN workspace_email_states AS s
    ON s.user_id = d.owner_user_id AND s.email_message_id = e.id
    WHERE e.owner_user_id = d.owner_user_id AND e.id = d.email_message_id
      AND e.recipient_status IN ('managed', 'unregistered') AND s.deleted_at IS NULL AND s.quarantined_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM blocked_senders AS blocked
        WHERE blocked.owner_user_id = d.owner_user_id AND blocked.email = lower(trim(
          CASE WHEN instr(e."from", '<') > 0 AND instr(e."from", '>') > instr(e."from", '<')
            THEN substr(e."from", instr(e."from", '<') + 1, instr(e."from", '>') - instr(e."from", '<') - 1)
            ELSE e."from" END))))`;

/** Reserve before the provider call; Telegram retries must never bill AI again. */
export async function reserveTelegramAiAttempt(db: D1Database, deliveryId: string, claimToken: string, now = nowIso()) {
  const row = await db.prepare(`UPDATE workspace_telegram_deliveries AS d SET ai_attempted = 1, updated_at = ?
    WHERE ${telegramAiAuthorization} AND d.ai_attempted = 0 RETURNING id`)
    .bind(now, deliveryId, claimToken, now).first<{ id: string }>();
  return Boolean(row);
}

/** Recheck at the external AI boundary after body, claim and quota awaits. */
export async function isReservedTelegramAiAuthorized(db: D1Database, deliveryId: string, claimToken: string, now = nowIso()) {
  const row = await db.prepare(`SELECT d.id FROM workspace_telegram_deliveries AS d
    WHERE ${telegramAiAuthorization} AND d.ai_attempted = 1`)
    .bind(deliveryId, claimToken, now).first<{ id: string }>();
  return Boolean(row);
}

/** A short inbound dispatch leaves AI work for Cron without spending a send attempt. */
export function deferTelegramDelivery(db: D1Database, deliveryId: string, claimToken: string, nextAttemptAt: string) {
  return db.prepare(`UPDATE workspace_telegram_deliveries SET status = 'pending', attempts = MAX(0, attempts - 1),
    claim_token = NULL, lease_expires_at = NULL, next_attempt_at = ?, updated_at = ?
    WHERE id = ? AND claim_token = ? AND status = 'processing' AND external_started = 0`)
    .bind(nextAttemptAt, nowIso(), deliveryId, claimToken).run();
}

export async function markTelegramExternalStarted(
  db: D1Database,
  deliveryId: string,
  claimToken: string,
  now = nowIso(),
  interactiveSchema = false
): Promise<{ privacyMode: boolean; summaryEnabled: boolean; aiSummaryEnabled: boolean; interactionVersion?: number } | null> {
  const row = await db.prepare(`
    UPDATE workspace_telegram_deliveries AS d
    SET external_started = 1,
      privacy_mode = CASE
        WHEN d.privacy_mode = 1 OR EXISTS (
          SELECT 1 FROM workspace_telegram_bindings AS current_binding
          WHERE current_binding.user_id = d.owner_user_id
            AND current_binding.binding_id = d.binding_id
            AND current_binding.state = 'active'
            AND current_binding.enabled = 1
            AND current_binding.authorization_version = d.authorization_version
            AND current_binding.privacy_mode = 1
        ) THEN 1 ELSE 0 END,
      summary_enabled = CASE
        WHEN d.privacy_mode = 1 OR EXISTS (
          SELECT 1 FROM workspace_telegram_bindings AS current_binding
          WHERE current_binding.user_id = d.owner_user_id
            AND current_binding.binding_id = d.binding_id
            AND current_binding.state = 'active'
            AND current_binding.enabled = 1
            AND current_binding.authorization_version = d.authorization_version
            AND current_binding.privacy_mode = 1
        ) THEN 0
        WHEN d.summary_enabled = 1 AND EXISTS (
          SELECT 1 FROM workspace_telegram_bindings AS current_binding
          WHERE current_binding.user_id = d.owner_user_id
            AND current_binding.binding_id = d.binding_id
            AND current_binding.state = 'active'
            AND current_binding.enabled = 1
            AND current_binding.authorization_version = d.authorization_version
            AND current_binding.summary_enabled = 1
        ) THEN 1
        ELSE 0 END,
      ai_summary_enabled = CASE WHEN d.privacy_mode = 0 AND d.summary_enabled = 1 AND d.ai_summary_enabled = 1 AND EXISTS (
        SELECT 1 FROM workspace_telegram_bindings AS b WHERE b.user_id = d.owner_user_id
          AND b.binding_id = d.binding_id AND b.authorization_version = d.authorization_version
          AND b.state = 'active' AND b.enabled = 1 AND b.privacy_mode = 0
          AND b.summary_enabled = 1 AND b.ai_summary_enabled = 1
      ) AND EXISTS (
        SELECT 1 FROM email_messages AS e LEFT JOIN workspace_email_states AS s
          ON s.user_id = d.owner_user_id AND s.email_message_id = e.id
        WHERE e.owner_user_id = d.owner_user_id AND e.id = d.email_message_id
          AND s.deleted_at IS NULL AND s.quarantined_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM blocked_senders AS blocked
            WHERE blocked.owner_user_id = d.owner_user_id AND blocked.email = lower(trim(
              CASE WHEN instr(e."from", '<') > 0 AND instr(e."from", '>') > instr(e."from", '<')
                THEN substr(e."from", instr(e."from", '<') + 1, instr(e."from", '>') - instr(e."from", '<') - 1)
                ELSE e."from" END)))
      ) THEN 1 ELSE 0 END,
      external_started_at = ?, updated_at = ?
    WHERE d.id = ? AND d.claim_token = ? AND d.status = 'processing' AND d.lease_expires_at > ?
      AND EXISTS (
        SELECT 1 FROM workspace_telegram_bindings AS b
        WHERE b.user_id = d.owner_user_id
          AND b.binding_id = d.binding_id
          AND b.state = 'active' AND b.enabled = 1
          AND b.authorization_version = d.authorization_version
      )
      AND EXISTS (
        SELECT 1 FROM email_messages AS e
        LEFT JOIN workspace_email_states AS s
          ON s.user_id = d.owner_user_id AND s.email_message_id = e.id
        WHERE e.id = d.email_message_id
          AND e.owner_user_id = d.owner_user_id
          AND e.recipient_status IN ('managed', 'unregistered') AND s.deleted_at IS NULL
      )
    RETURNING privacy_mode, summary_enabled, ai_summary_enabled
      ${interactiveSchema ? `, (
        SELECT b.interaction_version FROM workspace_telegram_bindings AS b
        WHERE b.user_id = workspace_telegram_deliveries.owner_user_id
      ) AS interaction_version` : ''}
  `).bind(now, now, deliveryId, claimToken, now).first<{
    privacy_mode: number; summary_enabled: number; ai_summary_enabled: number; interaction_version?: number
  }>();
  return row ? {
    privacyMode: row.privacy_mode === 1,
    summaryEnabled: row.summary_enabled === 1,
    aiSummaryEnabled: row.ai_summary_enabled === 1,
    ...(typeof row.interaction_version === 'number' ? { interactionVersion: row.interaction_version } : {})
  } : null;
}

export async function markTelegramSent(db: D1Database, input: {
  deliveryId: string;
  claimToken: string;
  messageId: string;
  botIdentity?: string;
  interactionVersion?: number;
  interactionId?: string;
}) {
  const now = nowIso();
  const interactive = input.botIdentity !== undefined && input.interactionVersion !== undefined;
  const result = await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_deliveries
      SET status = 'sent', claim_token = NULL, lease_expires_at = NULL, telegram_message_id = ?,
        completed_at = ?, last_error_code = NULL, last_error_at = NULL, updated_at = ?
        ${interactive ? ', bot_identity = ?, interaction_version = ?' : ''}
      WHERE id = ? AND claim_token = ? AND status = 'processing'
    `).bind(input.messageId, now, now, ...(interactive ? [input.botIdentity, input.interactionVersion] : []), input.deliveryId, input.claimToken),
    ...(interactive && input.interactionId ? [db.prepare(`
      UPDATE workspace_telegram_interactions AS interaction
      SET telegram_message_id = ?, updated_at = ?
      WHERE changes() = 1 AND id = ? AND delivery_id = ?
        AND bot_identity = ? AND interaction_version = ?
        AND kind = 'menu' AND state = 'waiting_confirmation' AND telegram_message_id IS NULL
        AND EXISTS (
          SELECT 1 FROM workspace_telegram_deliveries AS delivery
          WHERE delivery.id = interaction.delivery_id AND delivery.owner_user_id = interaction.owner_user_id
            AND delivery.email_message_id = interaction.email_message_id AND delivery.binding_id = interaction.binding_id
            AND delivery.authorization_version = interaction.authorization_version
        )
    `).bind(input.messageId, now, input.interactionId, input.deliveryId, input.botIdentity, input.interactionVersion)] : []),
    db.prepare(`
      UPDATE workspace_telegram_bindings AS binding
      SET last_sent_at = ?, last_error_code = NULL, last_error_at = NULL, updated_at = ?
      WHERE EXISTS (
        SELECT 1 FROM workspace_telegram_deliveries AS delivery
        WHERE delivery.id = ? AND delivery.owner_user_id = binding.user_id
          AND delivery.binding_id = binding.binding_id AND delivery.authorization_version = binding.authorization_version
          AND delivery.status = 'sent' AND delivery.completed_at = ?
      )
    `).bind(now, now, input.deliveryId, now)
  ]);
  if (resultChanges(result[0]) !== 1) throw new Error('TELEGRAM_DELIVERY_FINALIZE_FAILED');
}

export async function markTelegramUnknown(db: D1Database, deliveryId: string, claimToken: string, errorCode = 'unknown_delivery') {
  const now = nowIso();
  const result = await db.prepare(`
    UPDATE workspace_telegram_deliveries
    SET status = 'unknown_delivery', claim_token = NULL, lease_expires_at = NULL,
      last_error_code = ?, last_error_at = ?, completed_at = ?, updated_at = ?
    WHERE id = ? AND claim_token = ? AND status = 'processing'
  `).bind(errorCode, now, now, now, deliveryId, claimToken).run();
  if (resultChanges(result) === 0) throw new Error('TELEGRAM_DELIVERY_UNKNOWN_FINALIZE_FAILED');
}

export async function markTelegramFailure(
  db: D1Database,
  input: { deliveryId: string; claimToken: string; status: 'retryable' | 'failed'; errorCode: string; nextAttemptAt?: string }
) {
  const now = nowIso();
  const result = await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_deliveries
      SET status = ?, next_attempt_at = ?, claim_token = NULL, lease_expires_at = NULL,
        external_started = 0, external_started_at = NULL, last_error_code = ?, last_error_at = ?,
        completed_at = CASE WHEN ? = 'failed' THEN ? ELSE NULL END, updated_at = ?
      WHERE id = ? AND claim_token = ? AND status = 'processing'
    `).bind(
      input.status,
      input.nextAttemptAt ?? now,
      input.errorCode,
      now,
      input.status,
      input.status === 'failed' ? now : null,
      now,
      input.deliveryId,
      input.claimToken
    ),
    db.prepare(`
      UPDATE workspace_telegram_bindings
      SET last_error_code = ?, last_error_at = ?, updated_at = ?
      WHERE binding_id = (SELECT binding_id FROM workspace_telegram_deliveries WHERE id = ?)
    `).bind(input.errorCode, now, now, input.deliveryId)
  ]);
  if (resultChanges(result[0]) === 0) throw new Error('TELEGRAM_DELIVERY_FINALIZE_FAILED');
}

export async function markTelegramStaleUnknown(db: D1Database, now: string) {
  const result = await db.prepare(`
    UPDATE workspace_telegram_deliveries
    SET status = 'unknown_delivery', claim_token = NULL, lease_expires_at = NULL,
      last_error_code = 'worker_interrupted_after_send', last_error_at = ?, completed_at = ?, updated_at = ?
    WHERE status = 'processing' AND external_started = 1
      AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
  `).bind(now, now, now, now).run();
  return resultChanges(result);
}

export async function reserveTelegramDeliveryScope(db: D1Database, scope: string, now: string, nextAllowedAt: string) {
  const result = await db.prepare(`
    INSERT INTO workspace_telegram_delivery_limits (scope, next_allowed_at, cooldown_until, updated_at)
    VALUES (?, ?, NULL, ?)
    ON CONFLICT(scope) DO UPDATE SET next_allowed_at = excluded.next_allowed_at, updated_at = excluded.updated_at
      WHERE (workspace_telegram_delivery_limits.cooldown_until IS NULL OR workspace_telegram_delivery_limits.cooldown_until <= ?)
        AND (workspace_telegram_delivery_limits.next_allowed_at IS NULL OR workspace_telegram_delivery_limits.next_allowed_at <= ?)
  `).bind(scope, nextAllowedAt, now, now, now).run();
  return resultChanges(result) > 0;
}

export async function setTelegramDeliveryCooldown(db: D1Database, scope: string, cooldownUntil: string) {
  const now = nowIso();
  await db.prepare(`
    INSERT INTO workspace_telegram_delivery_limits (scope, cooldown_until, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET cooldown_until = excluded.cooldown_until, updated_at = excluded.updated_at
  `).bind(scope, cooldownUntil, now).run();
}

export async function consumeTelegramActionLimit(
  db: D1Database,
  userId: string,
  action: string,
  nowMs = Date.now(),
  windowMs = 60 * 60 * 1000,
  maxAttempts = 10
) {
  const resetAt = nowMs + windowMs;
  const result = await db.prepare(`
    INSERT INTO workspace_telegram_rate_limits (user_id, action, attempt_count, window_started_at, reset_at, updated_at)
    VALUES (?, ?, 1, ?, ?, ?)
    ON CONFLICT(user_id, action) DO UPDATE SET
      attempt_count = CASE WHEN workspace_telegram_rate_limits.reset_at <= ? THEN 1 ELSE workspace_telegram_rate_limits.attempt_count + 1 END,
      reset_at = excluded.reset_at,
      updated_at = excluded.updated_at,
      window_started_at = excluded.window_started_at
    WHERE workspace_telegram_rate_limits.reset_at <= ?
       OR workspace_telegram_rate_limits.attempt_count < ?
  `).bind(userId, action, nowMs, resetAt, nowMs, nowMs, nowMs, maxAttempts).run();
  if (resultChanges(result) > 0) return { allowed: true, retryAfterSeconds: 0 };
  const row = await db.prepare(`SELECT reset_at FROM workspace_telegram_rate_limits WHERE user_id = ? AND action = ?`).bind(userId, action).first<{ reset_at: number }>();
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((Number(row?.reset_at ?? nowMs + windowMs) - nowMs) / 1000)) };
}
