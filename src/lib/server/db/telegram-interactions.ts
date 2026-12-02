import type { TelegramBindingRow } from './telegram';

export type TelegramCapability = 'body' | 'reply' | 'organize' | 'block';
type InteractionKind = 'menu' | 'reply_input' | 'reply_confirm';
type InteractionState = 'waiting_input' | 'waiting_confirmation' | 'executing' |
  'completed' | 'cancelled' | 'expired' | 'failed' | 'unknown';

export interface TelegramInteractionScope {
  ownerId: string;
  bindingId: string;
  authorizationVersion: number;
  interactionVersion: number;
  botIdentity: string;
  userId: string;
  chatId: string;
}

export interface TelegramInteractionRow {
  id: string;
  email_message_id: string;
  telegram_message_id: string | null;
  kind: InteractionKind;
  state: InteractionState;
  payload: string | null;
  selected_slot: number | null;
  expires_at: string;
  updated_at: string;
}

export const NOTIFICATION_ACTION_TTL_MS = 7 * 24 * 60 * 60_000;
export const CONVERSATION_TTL_MS = 30 * 60_000;
const EXECUTION_TIMEOUT_MS = 2 * 60_000;
const UNKNOWN_RETENTION_MS = 24 * 60 * 60_000;

const scopedRow = `
  owner_user_id = ? AND binding_id = ? AND authorization_version = ?
  AND interaction_version = ? AND bot_identity = ? AND telegram_user_id = ? AND telegram_chat_id = ?
`;

function scopeValues(scope: TelegramInteractionScope) {
  return [scope.ownerId, scope.bindingId, scope.authorizationVersion, scope.interactionVersion,
    scope.botIdentity, scope.userId, scope.chatId] as const;
}

export function telegramInteractionScope(binding: TelegramBindingRow, botIdentity: string): TelegramInteractionScope | null {
  if (binding.state !== 'active' || !binding.telegram_user_id || !binding.telegram_chat_id
      || binding.interaction_enabled !== 1 || binding.privacy_mode !== 0 || typeof binding.interaction_version !== 'number') return null;
  return {
    ownerId: binding.user_id,
    bindingId: binding.binding_id,
    authorizationVersion: binding.authorization_version,
    interactionVersion: binding.interaction_version,
    botIdentity,
    userId: binding.telegram_user_id,
    chatId: binding.telegram_chat_id
  };
}

// All column names are defined here. Neither the inbound update nor stored
// callback payloads supply SQL identifiers.
const capabilityColumn = {
  body: 'body_enabled',
  reply: 'reply_enabled',
  organize: 'organize_enabled',
  block: 'block_sender_enabled'
} as const;

function bindingCriteria(capability?: TelegramCapability) {
  return `
    b.user_id = ? AND b.binding_id = ? AND b.authorization_version = ? AND b.interaction_version = ?
    AND b.telegram_user_id = ? AND b.telegram_chat_id = ?
    AND b.state = 'active' AND b.interaction_enabled = 1 AND b.privacy_mode = 0
    AND EXISTS (SELECT 1 FROM workspace_telegram_webhooks AS w WHERE w.user_id = b.user_id AND w.bot_identity = ?)
    ${capability ? `AND b.${capabilityColumn[capability]} = 1` : ''}
  `;
}

function bindingValues(scope: TelegramInteractionScope) {
  return [scope.ownerId, scope.bindingId, scope.authorizationVersion, scope.interactionVersion,
    scope.userId, scope.chatId, scope.botIdentity] as const;
}

export function telegramMutationAuthorizationPredicate(scope: TelegramInteractionScope, capability: 'organize' | 'block') {
  return {
    sql: `EXISTS (
      SELECT 1 FROM workspace_telegram_bindings AS b
      JOIN workspace_owner AS o ON o.singleton = 1 AND o.user_id = b.user_id
      JOIN workspace_users AS u ON u.id = b.user_id
      WHERE ${bindingCriteria(capability)}
    )`,
    bindings: bindingValues(scope)
  };
}

export async function isTelegramInteractionAuthorized(
  db: D1Database, scope: TelegramInteractionScope, capability?: TelegramCapability, emailId?: string
) {
  return Boolean(await db.prepare(`
    SELECT 1 FROM workspace_telegram_bindings AS b JOIN workspace_owner AS o ON o.singleton = 1 AND o.user_id = b.user_id
      JOIN workspace_users AS u ON u.id = b.user_id
    WHERE ${bindingCriteria(capability)}
      ${emailId !== undefined ? `AND EXISTS (
        SELECT 1 FROM email_messages AS e
        LEFT JOIN workspace_email_states AS s ON s.user_id = e.owner_user_id AND s.email_message_id = e.id
        WHERE e.id = ? AND e.owner_user_id = b.user_id AND s.deleted_at IS NULL AND s.quarantined_at IS NULL
      )` : ''}
  `).bind(...bindingValues(scope), ...(emailId !== undefined ? [emailId] : [])).first());
}

export async function createTelegramInteraction(db: D1Database, scope: TelegramInteractionScope, input: {
  emailId: string;
  messageId?: string;
  deliveryId?: string;
  kind: InteractionKind;
  payload?: unknown;
  ttlMs?: number;
}) {
  const id = crypto.randomUUID().replace(/-/gu, '');
  const now = Date.now();
  const result = await db.prepare(`
    INSERT INTO workspace_telegram_interactions
      (id, owner_user_id, binding_id, authorization_version, interaction_version, bot_identity, telegram_user_id,
       telegram_chat_id, email_message_id, telegram_message_id, delivery_id, kind, state, payload, created_at, expires_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM workspace_telegram_bindings AS b JOIN workspace_owner AS o ON o.singleton = 1 AND o.user_id = b.user_id
      JOIN workspace_users AS u ON u.id = b.user_id
      WHERE ${bindingCriteria(input.kind === 'menu' ? undefined : 'reply')}
    ) AND EXISTS (SELECT 1 FROM email_messages WHERE id = ? AND owner_user_id = ?)
  `).bind(id, ...scopeValues(scope), input.emailId, input.messageId ?? null, input.deliveryId ?? null, input.kind,
    input.kind === 'reply_input' ? 'waiting_input' : 'waiting_confirmation',
    input.payload === undefined ? null : JSON.stringify(input.payload), new Date(now).toISOString(),
    new Date(now + (input.ttlMs ?? CONVERSATION_TTL_MS)).toISOString(), new Date(now).toISOString(),
    ...bindingValues(scope), input.emailId, scope.ownerId).run();
  return result.meta.changes === 1 ? id : null;
}

export async function attachTelegramInteractionMessage(db: D1Database, id: string, messageId: string) {
  await db.prepare(`
    UPDATE workspace_telegram_interactions SET telegram_message_id = ?
    WHERE id = ? AND telegram_message_id IS NULL AND state IN ('waiting_input', 'waiting_confirmation')
  `).bind(messageId, id).run();
}

export function getTelegramInteraction(db: D1Database, scope: TelegramInteractionScope, id: string, messageId: string) {
  return db.prepare(`
    SELECT * FROM workspace_telegram_interactions
    WHERE id = ? AND telegram_message_id = ? AND ${scopedRow}
  `).bind(id, messageId, ...scopeValues(scope)).first<TelegramInteractionRow>();
}

export function getTelegramReplyPrompt(db: D1Database, scope: TelegramInteractionScope, messageId: string) {
  return db.prepare(`
    SELECT * FROM workspace_telegram_interactions
    WHERE telegram_message_id = ? AND kind = 'reply_input' AND ${scopedRow}
    LIMIT 1
  `).bind(messageId, ...scopeValues(scope)).first<TelegramInteractionRow>();
}

export async function getTelegramReplyDelivery(db: D1Database, scope: TelegramInteractionScope, messageId: string) {
  const cutoff = new Date(Date.now() - NOTIFICATION_ACTION_TTL_MS).toISOString();
  const result = await db.prepare(`
    SELECT email_message_id FROM workspace_telegram_deliveries
    WHERE owner_user_id = ? AND telegram_message_id = ? AND bot_identity = ?
      AND binding_id = ? AND authorization_version = ? AND interaction_version = ?
      AND status = 'sent' AND completed_at > ?
    LIMIT 2
  `).bind(scope.ownerId, messageId, scope.botIdentity, scope.bindingId,
    scope.authorizationVersion, scope.interactionVersion, cutoff).all<{ email_message_id: string }>();
  return result.results.length === 1 ? result.results[0].email_message_id : null;
}

export async function claimTelegramInteraction(
  db: D1Database, scope: TelegramInteractionScope, interaction: TelegramInteractionRow,
  slot: number | null, capability?: TelegramCapability
) {
  const now = new Date().toISOString();
  const result = await db.prepare(`
    UPDATE workspace_telegram_interactions SET state = 'executing', selected_slot = ?, updated_at = ?
    WHERE id = ? AND telegram_message_id = ? AND ${scopedRow}
      AND (state = ? OR (? IN (1, 2) AND kind = 'reply_confirm' AND state = 'failed' AND selected_slot = 1 AND payload IS NOT NULL))
      AND expires_at > ?
      AND EXISTS (
        SELECT 1 FROM workspace_telegram_bindings AS b JOIN workspace_owner AS o ON o.singleton = 1 AND o.user_id = b.user_id
      JOIN workspace_users AS u ON u.id = b.user_id
        WHERE ${bindingCriteria(capability)}
      )
  `).bind(slot, now, interaction.id, interaction.telegram_message_id, ...scopeValues(scope),
    interaction.kind === 'reply_input' ? 'waiting_input' : 'waiting_confirmation', slot, now, ...bindingValues(scope)).run();
  return result.meta.changes === 1;
}

export async function finishTelegramInteraction(
  db: D1Database, id: string, state: 'completed' | 'cancelled' | 'failed' | 'unknown',
  options: { retryEdit?: boolean } = {}
) {
  const now = Date.now();
  await db.prepare(`
    UPDATE workspace_telegram_interactions
    SET state = ?, payload = CASE WHEN kind = 'reply_confirm'
      AND ((? = 'unknown' AND selected_slot = 0) OR (? = 1 AND selected_slot = 1))
      THEN payload ELSE NULL END,
      updated_at = ?, expires_at = CASE WHEN ? = 'unknown' THEN ? ELSE expires_at END
    WHERE id = ? AND state = 'executing'
  `).bind(state, state, Number(options.retryEdit ?? false), new Date(now).toISOString(), state,
    new Date(now + UNKNOWN_RETENTION_MS).toISOString(), id).run();
}

export async function cleanupTelegramInteractions(db: D1Database, now: string) {
  const nowMs = Date.parse(now);
  const stale = new Date(nowMs - EXECUTION_TIMEOUT_MS).toISOString();
  const purge = new Date(nowMs - UNKNOWN_RETENTION_MS).toISOString();
  const unknownExpiry = new Date(nowMs + UNKNOWN_RETENTION_MS).toISOString();
  await db.batch([
    db.prepare(`
      UPDATE workspace_telegram_interactions SET state = 'failed', updated_at = ?
      WHERE id IN (
        SELECT action.id FROM workspace_telegram_interactions AS action
        JOIN workspace_telegram_bindings AS b ON b.user_id = action.owner_user_id
        JOIN workspace_owner AS o ON o.singleton = 1 AND o.user_id = b.user_id
        JOIN workspace_telegram_webhooks AS w ON w.user_id = b.user_id AND w.bot_identity = action.bot_identity
        WHERE action.state = 'executing' AND action.kind = 'reply_confirm' AND action.selected_slot = 1
          AND action.updated_at < ? AND action.expires_at > ? AND action.payload IS NOT NULL
          AND b.state = 'active' AND b.interaction_enabled = 1 AND b.reply_enabled = 1 AND b.privacy_mode = 0
          AND b.binding_id = action.binding_id AND b.authorization_version = action.authorization_version
          AND b.interaction_version = action.interaction_version
          AND b.telegram_chat_id = action.telegram_chat_id AND b.telegram_user_id = action.telegram_user_id
        ORDER BY action.updated_at LIMIT 500
      )
    `).bind(now, stale, now),
    db.prepare(`
      UPDATE workspace_telegram_interactions
      SET state = 'unknown', payload = CASE WHEN kind = 'reply_confirm' AND selected_slot = 0 THEN payload ELSE NULL END,
        updated_at = ?, expires_at = ?
      WHERE id IN (SELECT id FROM workspace_telegram_interactions WHERE state = 'executing' AND updated_at < ?
        ORDER BY updated_at LIMIT 500)
    `).bind(now, unknownExpiry, stale),
    db.prepare(`
      UPDATE workspace_telegram_interactions
      SET state = 'expired', payload = NULL, updated_at = ?
      WHERE id IN (SELECT id FROM workspace_telegram_interactions
        WHERE (state IN ('waiting_input', 'waiting_confirmation') OR
          (state = 'failed' AND kind = 'reply_confirm' AND selected_slot = 1 AND payload IS NOT NULL))
          AND expires_at <= ?
        ORDER BY expires_at LIMIT 500)
    `).bind(now, now),
    db.prepare(`
      DELETE FROM workspace_telegram_interactions
      WHERE id IN (SELECT id FROM workspace_telegram_interactions
        WHERE expires_at <= ? AND updated_at <= ? AND state <> 'executing'
        ORDER BY expires_at LIMIT 500)
    `).bind(now, purge)
  ]);
}

export async function recordTelegramInteractionUpdate(db: D1Database, botIdentity: string, updateId: string) {
  const now = new Date().toISOString();
  const result = await db.prepare(`
    INSERT INTO workspace_telegram_updates
      (update_id, processing_token, status, result_code, created_at, processed_at)
    VALUES (?, ?, 'processed', 'interaction_received', ?, ?)
    ON CONFLICT(update_id) DO NOTHING
  `).bind(`${botIdentity}:${updateId}`, crypto.randomUUID(), now, now).run();
  return result.meta.changes === 1;
}
