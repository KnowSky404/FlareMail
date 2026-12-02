ALTER TABLE workspace_telegram_bindings ADD COLUMN interaction_enabled INTEGER NOT NULL DEFAULT 0 CHECK (interaction_enabled IN (0, 1));
ALTER TABLE workspace_telegram_bindings ADD COLUMN body_enabled INTEGER NOT NULL DEFAULT 0 CHECK (body_enabled IN (0, 1));
ALTER TABLE workspace_telegram_bindings ADD COLUMN reply_enabled INTEGER NOT NULL DEFAULT 0 CHECK (reply_enabled IN (0, 1));
ALTER TABLE workspace_telegram_bindings ADD COLUMN organize_enabled INTEGER NOT NULL DEFAULT 0 CHECK (organize_enabled IN (0, 1));
ALTER TABLE workspace_telegram_bindings ADD COLUMN block_sender_enabled INTEGER NOT NULL DEFAULT 0 CHECK (block_sender_enabled IN (0, 1));
ALTER TABLE workspace_telegram_bindings ADD COLUMN locale TEXT NOT NULL DEFAULT 'zh-CN' CHECK (locale IN ('zh-CN', 'en'));
ALTER TABLE workspace_telegram_bindings ADD COLUMN interaction_version INTEGER NOT NULL DEFAULT 1 CHECK (interaction_version > 0);

ALTER TABLE workspace_telegram_deliveries ADD COLUMN interaction_version INTEGER CHECK (interaction_version > 0);
ALTER TABLE workspace_telegram_deliveries ADD COLUMN bot_identity TEXT;
CREATE INDEX idx_workspace_telegram_deliveries_interactive_target
  ON workspace_telegram_deliveries(owner_user_id, telegram_message_id, bot_identity)
  WHERE status = 'sent' AND bot_identity IS NOT NULL;

CREATE TABLE workspace_telegram_webhooks (
  user_id TEXT PRIMARY KEY REFERENCES workspace_users(id) ON DELETE CASCADE,
  bot_identity TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE workspace_telegram_interactions (
  id TEXT PRIMARY KEY NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  email_message_id TEXT NOT NULL REFERENCES email_messages(id) ON DELETE CASCADE,
  binding_id TEXT NOT NULL,
  authorization_version INTEGER NOT NULL CHECK (authorization_version > 0),
  interaction_version INTEGER NOT NULL CHECK (interaction_version > 0),
  bot_identity TEXT NOT NULL,
  telegram_user_id TEXT NOT NULL,
  telegram_chat_id TEXT NOT NULL,
  telegram_message_id TEXT,
  delivery_id TEXT REFERENCES workspace_telegram_deliveries(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('menu', 'reply_input', 'reply_confirm')),
  state TEXT NOT NULL CHECK (state IN ('waiting_input', 'waiting_confirmation', 'executing', 'completed', 'cancelled', 'expired', 'failed', 'unknown')),
  payload TEXT CHECK (length(CAST(payload AS BLOB)) <= 32768),
  selected_slot INTEGER CHECK (selected_slot >= 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_workspace_telegram_interactions_reply_target
  ON workspace_telegram_interactions(telegram_chat_id, telegram_message_id, bot_identity)
  WHERE telegram_message_id IS NOT NULL AND kind = 'reply_input';
CREATE INDEX idx_workspace_telegram_interactions_expiry
  ON workspace_telegram_interactions(expires_at, id);
CREATE INDEX idx_workspace_telegram_interactions_executing
  ON workspace_telegram_interactions(updated_at, id) WHERE state = 'executing';
CREATE INDEX idx_workspace_telegram_interactions_owner
  ON workspace_telegram_interactions(owner_user_id, state);
CREATE INDEX idx_workspace_telegram_interactions_email
  ON workspace_telegram_interactions(email_message_id);
CREATE INDEX idx_workspace_telegram_interactions_delivery
  ON workspace_telegram_interactions(delivery_id) WHERE delivery_id IS NOT NULL;

-- Keep changes to interaction authorization independent of the notification queue.
-- Clear pending reply text in the same write that revokes its authorization.
CREATE TRIGGER workspace_telegram_interaction_authorization
AFTER UPDATE OF binding_id, state, authorization_version, privacy_mode, interaction_enabled,
  body_enabled, reply_enabled, organize_enabled, block_sender_enabled ON workspace_telegram_bindings
WHEN NEW.interaction_version = OLD.interaction_version AND (
  NEW.binding_id <> OLD.binding_id OR NEW.state <> OLD.state OR NEW.authorization_version <> OLD.authorization_version
  OR NEW.privacy_mode <> OLD.privacy_mode OR NEW.interaction_enabled <> OLD.interaction_enabled
  OR NEW.body_enabled <> OLD.body_enabled OR NEW.reply_enabled <> OLD.reply_enabled
  OR NEW.organize_enabled <> OLD.organize_enabled OR NEW.block_sender_enabled <> OLD.block_sender_enabled
)
BEGIN
  UPDATE workspace_telegram_bindings
  SET interaction_version = OLD.interaction_version + 1,
    interaction_enabled = CASE WHEN NEW.state = 'active' AND NEW.authorization_version = OLD.authorization_version THEN NEW.interaction_enabled ELSE 0 END,
    body_enabled = CASE WHEN NEW.state = 'active' AND NEW.authorization_version = OLD.authorization_version THEN NEW.body_enabled ELSE 0 END,
    reply_enabled = CASE WHEN NEW.state = 'active' AND NEW.authorization_version = OLD.authorization_version THEN NEW.reply_enabled ELSE 0 END,
    organize_enabled = CASE WHEN NEW.state = 'active' AND NEW.authorization_version = OLD.authorization_version THEN NEW.organize_enabled ELSE 0 END,
    block_sender_enabled = CASE WHEN NEW.state = 'active' AND NEW.authorization_version = OLD.authorization_version THEN NEW.block_sender_enabled ELSE 0 END
  WHERE user_id = NEW.user_id;
END;

CREATE TRIGGER workspace_telegram_cancel_revoked_interactions
AFTER UPDATE OF interaction_version ON workspace_telegram_bindings
WHEN NEW.interaction_version <> OLD.interaction_version
BEGIN
  UPDATE workspace_telegram_interactions
  SET state = 'cancelled', payload = NULL, updated_at = NEW.updated_at
  WHERE owner_user_id = NEW.user_id
    AND (state IN ('waiting_input', 'waiting_confirmation')
      OR (state = 'failed' AND kind = 'reply_confirm' AND selected_slot = 1 AND payload IS NOT NULL));
END;

UPDATE workspace_schema_metadata SET schema_version = 44,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE schema_name = 'flaremail';
