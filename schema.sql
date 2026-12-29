CREATE TABLE IF NOT EXISTS email_messages (
  inbox_category TEXT CHECK (inbox_category IS NULL OR inbox_category IN ('primary', 'promotions', 'social', 'updates', 'forums')),
  id TEXT PRIMARY KEY,
  message_id TEXT,
  "from" TEXT NOT NULL,
  "to" TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  "timestamp" TEXT NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  raw_key TEXT NOT NULL,
  raw_size INTEGER NOT NULL DEFAULT 0,
  in_reply_to TEXT,
  "references" TEXT,
  thread_key TEXT,
  direction TEXT NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
  text_body TEXT NOT NULL DEFAULT '',
  html_body TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT,
  provider_message_id TEXT,
  idempotency_key TEXT,
  owner_user_id TEXT,
  body_object_id TEXT,
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  reply_to_json TEXT NOT NULL DEFAULT '[]',
  return_path TEXT,
  delivered_to TEXT,
  headers_json TEXT NOT NULL DEFAULT '[]',
  authentication_results_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  mail_domain_id TEXT,
  mail_address_id TEXT,
  recipient_status TEXT NOT NULL DEFAULT 'legacy-unmapped'
    CHECK (recipient_status IN ('managed', 'unregistered', 'legacy-unmapped'))
);

CREATE INDEX IF NOT EXISTS idx_email_messages_timestamp
  ON email_messages("timestamp" DESC);

CREATE INDEX IF NOT EXISTS idx_email_messages_from
  ON email_messages("from");

CREATE INDEX IF NOT EXISTS idx_email_messages_to
  ON email_messages("to");

CREATE INDEX IF NOT EXISTS idx_email_messages_message_id ON email_messages(message_id);
CREATE INDEX IF NOT EXISTS idx_email_messages_thread_key ON email_messages(thread_key, "timestamp" DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_messages_dedupe_key ON email_messages(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_messages_provider_message_id ON email_messages(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_messages_recipient_cursor ON email_messages("to", "timestamp" DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_email_messages_owner_cursor ON email_messages(owner_user_id, "timestamp" DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_email_messages_owner_address_cursor
  ON email_messages(owner_user_id, mail_address_id, "timestamp" DESC, id DESC);

CREATE TABLE IF NOT EXISTS workspace_users (
  id TEXT PRIMARY KEY,
  login_email TEXT UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  forwarding_enabled INTEGER NOT NULL DEFAULT 1,
  signature TEXT NOT NULL DEFAULT '',
  incoming_sequence INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS workspace_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  user_id TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS workspace_auth_credentials (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(username)) BETWEEN 1 AND 128),
  credential_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE mail_domains (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  domain_name TEXT NOT NULL COLLATE NOCASE
    CHECK (length(domain_name) BETWEEN 1 AND 253 AND instr(domain_name, '.') > 0),
  cloudflare_zone_id TEXT NOT NULL CHECK (length(cloudflare_zone_id) BETWEEN 1 AND 64),
  cloudflare_account_id TEXT,
  worker_name TEXT NOT NULL CHECK (length(worker_name) BETWEEN 1 AND 253),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  unknown_recipient_policy TEXT NOT NULL DEFAULT 'reject'
    CHECK (unknown_recipient_policy IN ('reject', 'collect')),
  catch_all_target TEXT NOT NULL DEFAULT 'unknown'
    CHECK (catch_all_target IN ('unknown', 'this_worker', 'external', 'drop', 'none')),
  catch_all_checked_at TEXT,
  resend_domain_id TEXT,
  resend_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (resend_status IN ('unknown', 'pending', 'verified', 'failed')),
  resend_sending_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (resend_sending_status IN ('unknown', 'enabled', 'disabled')),
  resend_checked_at TEXT,
  cloudflare_checked_at TEXT,
  cloudflare_next_check_at TEXT,
  cloudflare_check_token TEXT,
  cloudflare_check_expires_at TEXT,
  cloudflare_error_code TEXT CHECK (cloudflare_error_code IS NULL OR length(cloudflare_error_code) <= 64),
  cloudflare_error_at TEXT,
  cloudflare_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (cloudflare_failure_count >= 0),
  resend_next_check_at TEXT,
  resend_check_token TEXT,
  resend_check_expires_at TEXT,
  resend_error_code TEXT CHECK (resend_error_code IS NULL OR length(resend_error_code) <= 64),
  resend_error_at TEXT,
  resend_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (resend_failure_count >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) <= 64),
  last_error_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(owner_user_id, domain_name),
  UNIQUE(cloudflare_zone_id, domain_name)
);

CREATE TABLE mail_addresses (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE
    CHECK (
      length(email) BETWEEN 3 AND 90
      AND instr(email, '@') > 1
      AND instr(email, '@') < length(email)
      AND length(email) - length(replace(email, '@', '')) = 1
    ),
  local_part TEXT NOT NULL CHECK (length(local_part) BETWEEN 1 AND 64),
  display_name TEXT NOT NULL DEFAULT '' CHECK (length(display_name) <= 128),
  signature TEXT NOT NULL DEFAULT '' CHECK (length(CAST(signature AS BLOB)) <= 16384),
  receive_enabled INTEGER NOT NULL DEFAULT 0 CHECK (receive_enabled IN (0, 1)),
  send_enabled INTEGER NOT NULL DEFAULT 0 CHECK (send_enabled IN (0, 1)),
  lifecycle_status TEXT NOT NULL DEFAULT 'active'
    CHECK (lifecycle_status IN ('active', 'disabled', 'deleted')),
  routing_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (routing_state IN ('pending', 'provisioning', 'active', 'deleting', 'imported', 'unknown', 'error', 'deleted')),
  routing_rule_id TEXT,
  routing_rule_source TEXT CHECK (routing_rule_source IS NULL OR routing_rule_source IN ('api', 'wrangler')),
  routing_owner TEXT CHECK (routing_owner IS NULL OR routing_owner IN ('flaremail', 'imported')),
  is_default_sender INTEGER NOT NULL DEFAULT 0 CHECK (is_default_sender IN (0, 1)),
  operation_token TEXT,
  operation_expires_at TEXT,
  delete_route_policy TEXT CHECK (delete_route_policy IS NULL OR delete_route_policy IN (
    'remove_owned_route', 'retain_reject_route', 'preserve_imported_route'
  )),
  last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) <= 64),
  last_error_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(email)
);

CREATE INDEX idx_mail_domains_owner_enabled ON mail_domains(owner_user_id, enabled, domain_name);
CREATE INDEX idx_mail_domains_zone ON mail_domains(cloudflare_zone_id, domain_name);
CREATE INDEX idx_mail_domains_cloudflare_health_due
  ON mail_domains(cloudflare_next_check_at, cloudflare_check_expires_at, id);
CREATE INDEX idx_mail_domains_resend_health_due
  ON mail_domains(resend_next_check_at, resend_check_expires_at, id);
CREATE INDEX idx_mail_addresses_owner_lifecycle
  ON mail_addresses(owner_user_id, lifecycle_status, domain_id, email);
CREATE INDEX idx_mail_addresses_domain_lifecycle
  ON mail_addresses(domain_id, lifecycle_status, email);
CREATE INDEX idx_mail_addresses_routing_state
  ON mail_addresses(routing_state, updated_at);
CREATE UNIQUE INDEX idx_mail_addresses_default_sender
  ON mail_addresses(owner_user_id)
  WHERE is_default_sender = 1 AND lifecycle_status = 'active' AND send_enabled = 1;

CREATE TABLE IF NOT EXISTS workspace_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  last_seen_at TEXT,
  auth_method TEXT NOT NULL DEFAULT 'local' CHECK (auth_method IN ('local', 'cloudflare-access')),
  principal_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS workspace_messages (
  inbox_category TEXT CHECK (inbox_category IS NULL OR inbox_category IN ('primary', 'promotions', 'social', 'updates', 'forums')),
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  folder TEXT NOT NULL CHECK (folder IN ('inbox', 'sent')),
  from_name TEXT NOT NULL,
  from_email TEXT NOT NULL,
  to_name TEXT NOT NULL,
  to_email TEXT NOT NULL,
  to_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  preview TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  sent_at TEXT NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '[]',
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,
  in_reply_to TEXT,
  "references" TEXT,
  thread_key TEXT,
  direction TEXT NOT NULL DEFAULT 'outbound' CHECK (direction IN ('inbound', 'outbound')),
  text_body TEXT NOT NULL DEFAULT '',
  html_body TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  dedupe_key TEXT,
  provider_message_id TEXT,
  idempotency_key TEXT,
  archived_at TEXT,
  deleted_at TEXT,
  body_object_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  sender_address_id TEXT,
  recipient_address_id TEXT,
  reply_to_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_workspace_sessions_user_id
  ON workspace_sessions(user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_sessions_token_hash ON workspace_sessions(token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_sessions_expires_at ON workspace_sessions(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_sessions_cleanup ON workspace_sessions(revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_workspace_sessions_auth_principal
  ON workspace_sessions(auth_method, principal_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_workspace_messages_user_folder_sent_at
  ON workspace_messages(user_id, folder, sent_at DESC);

CREATE INDEX IF NOT EXISTS idx_workspace_messages_user_starred
  ON workspace_messages(user_id, is_starred);

CREATE INDEX IF NOT EXISTS idx_workspace_messages_thread_key ON workspace_messages(user_id, thread_key, sent_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_messages_dedupe_key ON workspace_messages(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_messages_idempotency_key ON workspace_messages(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_messages_provider_message_id ON workspace_messages(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_messages_user_folder_cursor ON workspace_messages(user_id, folder, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_messages_user_folder_archived ON workspace_messages(user_id, folder, archived_at, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_messages_user_trash ON workspace_messages(user_id, deleted_at, sent_at DESC, id DESC);
CREATE INDEX idx_workspace_messages_owner_sender_cursor
  ON workspace_messages(user_id, sender_address_id, sent_at DESC, id DESC);
CREATE INDEX idx_workspace_messages_owner_recipient_cursor
  ON workspace_messages(user_id, recipient_address_id, sent_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS workspace_attachments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  inline INTEGER NOT NULL DEFAULT 0 CHECK (inline IN (0, 1)),
  content_id TEXT,
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  relation_type TEXT NOT NULL DEFAULT 'inbound' CHECK (relation_type IN ('inbound', 'draft', 'message')),
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('uploading', 'ready', 'failed', 'delete_pending')),
  sha256 TEXT,
  disposition TEXT NOT NULL DEFAULT 'attachment' CHECK (disposition IN ('attachment', 'inline')),
  updated_at TEXT NOT NULL DEFAULT '',
  delete_after TEXT,
  UNIQUE(message_id, r2_key)
);

CREATE INDEX IF NOT EXISTS idx_workspace_attachments_user_message ON workspace_attachments(user_id, message_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_attachments_content_id ON workspace_attachments(message_id, content_id) WHERE content_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_attachments_user_relation
  ON workspace_attachments(user_id, relation_type, message_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_attachments_cleanup
  ON workspace_attachments(state, delete_after)
  WHERE state IN ('uploading', 'failed', 'delete_pending');

CREATE TABLE IF NOT EXISTS workspace_r2_cleanup_queue (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  reason TEXT NOT NULL CHECK (reason IN ('trash_delete')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'retryable', 'completed', 'manual_review')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  next_attempt_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  claim_token TEXT,
  lease_expires_at TEXT,
  last_error TEXT,
  completed_at TEXT,
  object_kind TEXT NOT NULL DEFAULT 'legacy' CHECK (object_kind IN ('raw', 'attachment', 'body', 'legacy')),
  source_id TEXT,
  source_owner_user_id TEXT,
  source_entity_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_workspace_r2_cleanup_queue_owner_entity
  ON workspace_r2_cleanup_queue(owner_user_id, entity_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workspace_r2_cleanup_queue_claim
  ON workspace_r2_cleanup_queue(status, next_attempt_at, created_at, id);
CREATE INDEX IF NOT EXISTS idx_workspace_r2_cleanup_queue_lease
  ON workspace_r2_cleanup_queue(status, lease_expires_at);

CREATE TABLE IF NOT EXISTS workspace_drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  to_email TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  is_starred INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,
  in_reply_to TEXT,
  "references" TEXT,
  thread_key TEXT,
  idempotency_key TEXT,
  body_object_id TEXT,
  deleted_at TEXT,
  attachment_revision INTEGER NOT NULL DEFAULT 0 CHECK (attachment_revision >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  sender_address_id TEXT,
  from_name TEXT NOT NULL DEFAULT '',
  from_email TEXT NOT NULL DEFAULT '',
  reply_to_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_workspace_drafts_user_updated_at
  ON workspace_drafts(user_id, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_drafts_idempotency_key ON workspace_drafts(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_drafts_thread_key ON workspace_drafts(user_id, thread_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_drafts_user_trash ON workspace_drafts(user_id, deleted_at, updated_at DESC, id DESC);
CREATE INDEX idx_workspace_drafts_owner_sender_cursor
  ON workspace_drafts(user_id, sender_address_id, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS mail_body_objects (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('email_message', 'workspace_message', 'draft')),
  entity_id TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL,
  text_bytes INTEGER NOT NULL DEFAULT 0 CHECK (text_bytes >= 0),
  html_bytes INTEGER NOT NULL DEFAULT 0 CHECK (html_bytes >= 0),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'delete_pending', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delete_after TEXT
);

CREATE INDEX IF NOT EXISTS idx_mail_body_cleanup ON mail_body_objects(state, delete_after);
CREATE INDEX IF NOT EXISTS idx_mail_body_owner ON mail_body_objects(owner_user_id, entity_type, entity_id);

CREATE TABLE blocked_senders (
  owner_user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, email)
);

CREATE TRIGGER blocked_senders_owner_delete AFTER DELETE ON workspace_users BEGIN
  DELETE FROM blocked_senders WHERE owner_user_id = old.id;
END;

CREATE TABLE IF NOT EXISTS workspace_email_states (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email_message_id TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  archived_at TEXT,
  quarantined_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(user_id, email_message_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_email_states_user_updated_at
  ON workspace_email_states(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_email_states_user_archived
  ON workspace_email_states(user_id, archived_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_email_states_user_trash
  ON workspace_email_states(user_id, deleted_at, updated_at DESC, email_message_id);

CREATE INDEX idx_workspace_email_states_quarantine
  ON workspace_email_states(user_id, quarantined_at DESC, email_message_id DESC)
  WHERE quarantined_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_settings (
  user_id TEXT PRIMARY KEY,
  theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('light', 'dark', 'system')),
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_workspace_settings_theme ON workspace_settings(theme);

CREATE TABLE IF NOT EXISTS workspace_outbound_statuses (
  message_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  provider_message_id TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_workspace_outbound_statuses_user_status
  ON workspace_outbound_statuses(user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_workspace_outbound_statuses_provider_message_id
  ON workspace_outbound_statuses(provider_message_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_outbound_statuses_idempotency_key
  ON workspace_outbound_statuses(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_outbound_receipts (
  message_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  result_kind TEXT NOT NULL CHECK (
    result_kind IN ('accepted', 'queued', 'temporary_failure', 'permanent_failure', 'rate_limited')
  ),
  remote_status INTEGER,
  response_preview TEXT NOT NULL DEFAULT '',
  last_event TEXT NOT NULL DEFAULT 'submission',
  last_event_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_workspace_outbound_receipts_user_provider
  ON workspace_outbound_receipts(user_id, provider, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_outbound_events (
  svix_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  event_type TEXT NOT NULL,
  event_created_at TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_workspace_outbound_events_message_id
  ON workspace_outbound_events(message_id, event_created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workspace_outbound_events_provider_message_id
  ON workspace_outbound_events(provider_message_id, event_created_at DESC);

CREATE INDEX idx_workspace_outbound_events_pending_resend
  ON workspace_outbound_events(event_created_at, provider_message_id)
  WHERE provider = 'resend' AND provider_message_id IS NOT NULL AND (
    CASE WHEN json_valid(payload_json)
      THEN COALESCE(json_extract(payload_json, '$._flaremailDeferred') = 1, 0) ELSE 0 END
  );

CREATE TABLE IF NOT EXISTS workspace_login_rate_limits (
  identity_hash TEXT PRIMARY KEY,
  attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
  window_started_at INTEGER NOT NULL,
  reset_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_login_rate_limits_reset_at
  ON workspace_login_rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS workspace_outbound_rate_limits (
  user_id TEXT PRIMARY KEY,
  attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
  window_started_at INTEGER NOT NULL,
  reset_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_outbound_rate_limits_reset_at
  ON workspace_outbound_rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS workspace_delivery_statuses (
  message_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'queued', 'submitting', 'submitted', 'sent', 'delivered', 'delayed', 'bounced', 'failed', 'complained', 'suppressed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  idempotency_key TEXT,
  provider TEXT,
  provider_message_id TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  submitted_at TEXT,
  sent_at TEXT,
  delivered_at TEXT,
  last_event TEXT,
  last_event_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS workspace_delivery_attempts (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  idempotency_key TEXT,
  provider TEXT,
  provider_message_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'submitting', 'submitted', 'sent', 'delivered', 'delayed', 'bounced', 'failed', 'complained', 'suppressed')),
  error TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(message_id, attempt_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_delivery_statuses_idempotency_key ON workspace_delivery_statuses(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_delivery_statuses_provider_message_id ON workspace_delivery_statuses(provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspace_delivery_statuses_user_status ON workspace_delivery_statuses(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_delivery_attempts_message_id ON workspace_delivery_attempts(message_id, attempt_number DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_delivery_attempts_provider_message_id ON workspace_delivery_attempts(provider_message_id) WHERE provider_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_inbound_ingest_claims (
  dedupe_key TEXT PRIMARY KEY,
  storage_id TEXT NOT NULL UNIQUE,
  claim_token TEXT NOT NULL UNIQUE,
  raw_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_workspace_inbound_ingest_claims_status_updated
  ON workspace_inbound_ingest_claims(status, updated_at);

CREATE TABLE IF NOT EXISTS workspace_schema_metadata (
  schema_name TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  updated_at TEXT NOT NULL
);

CREATE TABLE workspace_telegram_bindings (
  user_id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('candidate', 'active', 'revoked')),
  telegram_user_id TEXT,
  telegram_chat_id TEXT,
  telegram_username TEXT,
  telegram_display_name TEXT NOT NULL DEFAULT '',
  candidate_challenge_id TEXT,
  candidate_expires_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  privacy_mode INTEGER NOT NULL DEFAULT 0 CHECK (privacy_mode IN (0, 1)),
  summary_enabled INTEGER NOT NULL DEFAULT 0 CHECK (summary_enabled IN (0, 1)),
  ai_summary_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ai_summary_enabled IN (0, 1)),
  authorization_version INTEGER NOT NULL DEFAULT 1 CHECK (authorization_version > 0),
  bound_at TEXT,
  confirmed_at TEXT,
  revoked_at TEXT,
  last_sent_at TEXT,
  last_error_code TEXT,
  last_error_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    state = 'revoked'
    OR (telegram_user_id IS NOT NULL AND telegram_chat_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX idx_workspace_telegram_bindings_target
  ON workspace_telegram_bindings(telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL AND state IN ('candidate', 'active');
CREATE INDEX idx_workspace_telegram_bindings_state
  ON workspace_telegram_bindings(state, enabled, updated_at DESC);

CREATE TABLE workspace_telegram_bind_challenges (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'replaced', 'expired')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_update_id TEXT,
  replaced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_workspace_telegram_challenges_owner
  ON workspace_telegram_bind_challenges(owner_user_id, status, expires_at);
CREATE INDEX idx_workspace_telegram_challenges_expiry
  ON workspace_telegram_bind_challenges(status, expires_at);

CREATE TABLE workspace_telegram_updates (
  update_id TEXT PRIMARY KEY,
  processing_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('processing', 'processed', 'ignored')),
  result_code TEXT NOT NULL,
  created_at TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE INDEX idx_workspace_telegram_updates_created
  ON workspace_telegram_updates(created_at);

CREATE TABLE workspace_telegram_deliveries (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  email_message_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'telegram' CHECK (channel = 'telegram'),
  binding_id TEXT NOT NULL,
  authorization_version INTEGER NOT NULL CHECK (authorization_version > 0),
  privacy_mode INTEGER NOT NULL DEFAULT 0 CHECK (privacy_mode IN (0, 1)),
  summary_enabled INTEGER NOT NULL DEFAULT 0 CHECK (summary_enabled IN (0, 1)),
  ai_summary_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ai_summary_enabled IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'retryable', 'sent', 'failed', 'unknown_delivery', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  next_attempt_at TEXT NOT NULL,
  claim_token TEXT,
  lease_expires_at TEXT,
  ai_attempted INTEGER NOT NULL DEFAULT 0 CHECK (ai_attempted IN (0, 1)),
  external_started INTEGER NOT NULL DEFAULT 0 CHECK (external_started IN (0, 1)),
  external_started_at TEXT,
  telegram_message_id TEXT,
  last_error_code TEXT,
  last_error_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(channel, owner_user_id, email_message_id)
);

CREATE INDEX idx_workspace_telegram_deliveries_claim
  ON workspace_telegram_deliveries(status, next_attempt_at, created_at, id);
CREATE INDEX idx_workspace_telegram_deliveries_lease
  ON workspace_telegram_deliveries(status, lease_expires_at);
CREATE INDEX idx_workspace_telegram_deliveries_owner_history
  ON workspace_telegram_deliveries(owner_user_id, created_at DESC, id DESC);
CREATE INDEX idx_workspace_telegram_deliveries_email
  ON workspace_telegram_deliveries(owner_user_id, email_message_id);

CREATE TABLE workspace_telegram_rate_limits (
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
  window_started_at INTEGER NOT NULL,
  reset_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, action)
);

CREATE INDEX idx_workspace_telegram_rate_limits_reset
  ON workspace_telegram_rate_limits(reset_at);

CREATE TABLE workspace_telegram_delivery_limits (
  scope TEXT PRIMARY KEY,
  next_allowed_at TEXT,
  cooldown_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_workspace_telegram_delivery_limits_cooldown
  ON workspace_telegram_delivery_limits(cooldown_until, next_allowed_at);

CREATE TRIGGER workspace_users_telegram_delete_cleanup
AFTER DELETE ON workspace_users
BEGIN
  DELETE FROM workspace_telegram_delivery_limits
  WHERE scope = 'user:' || old.id
     OR scope IN (
       SELECT 'chat:' || telegram_chat_id
       FROM workspace_telegram_bindings
       WHERE user_id = old.id AND telegram_chat_id IS NOT NULL
     );

  UPDATE workspace_telegram_bind_challenges
  SET status = CASE WHEN status = 'pending' THEN 'replaced' ELSE status END,
      replaced_at = CASE WHEN status = 'pending' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE replaced_at END,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE owner_user_id = old.id AND status = 'pending';

  UPDATE workspace_telegram_deliveries
  SET status = 'cancelled', claim_token = NULL, lease_expires_at = NULL,
      completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE owner_user_id = old.id
    AND status IN ('pending', 'retryable', 'processing')
    AND external_started = 0;

  UPDATE workspace_telegram_bindings
  SET state = 'revoked', enabled = 0, telegram_user_id = NULL, telegram_chat_id = NULL,
      telegram_username = NULL, telegram_display_name = '', candidate_challenge_id = NULL,
      candidate_expires_at = NULL, authorization_version = authorization_version + 1,
      revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE user_id = old.id;

  DELETE FROM workspace_telegram_rate_limits WHERE user_id = old.id;
END;

-- Rebuildable, owner-scoped full-text projections. Canonical mail rows remain
-- the source of truth; this table deliberately excludes BCC, raw MIME,
-- attachment bytes and secrets.
CREATE TABLE workspace_search_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('inbound', 'message', 'draft')),
  entity_id TEXT NOT NULL,
  from_text TEXT NOT NULL DEFAULT '' CHECK (length(CAST(from_text AS BLOB)) <= 8192),
  to_text TEXT NOT NULL DEFAULT '' CHECK (length(CAST(to_text AS BLOB)) <= 16384),
  cc_text TEXT NOT NULL DEFAULT '' CHECK (length(CAST(cc_text AS BLOB)) <= 16384),
  subject_text TEXT NOT NULL DEFAULT '' CHECK (length(CAST(subject_text AS BLOB)) <= 4096),
  body_text TEXT NOT NULL DEFAULT '' CHECK (length(CAST(body_text AS BLOB)) <= 65536),
  labels_text TEXT NOT NULL DEFAULT '' CHECK (length(CAST(labels_text AS BLOB)) <= 16384),
  indexed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  mail_address_id TEXT,
  UNIQUE(user_id, entity_kind, entity_id)
);

CREATE INDEX idx_workspace_search_documents_owner
  ON workspace_search_documents(user_id, entity_kind, entity_id);
CREATE INDEX idx_workspace_search_documents_address
  ON workspace_search_documents(user_id, mail_address_id, entity_kind, entity_id);

CREATE VIRTUAL TABLE workspace_search_fts USING fts5(
  from_text,
  to_text,
  cc_text,
  subject_text,
  body_text,
  labels_text,
  content='workspace_search_documents',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER workspace_search_documents_ai AFTER INSERT ON workspace_search_documents BEGIN
  INSERT INTO workspace_search_fts(rowid, from_text, to_text, cc_text, subject_text, body_text, labels_text)
  VALUES (new.id, new.from_text, new.to_text, new.cc_text, new.subject_text, new.body_text, new.labels_text);
END;

CREATE TRIGGER workspace_search_documents_ad AFTER DELETE ON workspace_search_documents BEGIN
  INSERT INTO workspace_search_fts(workspace_search_fts, rowid, from_text, to_text, cc_text, subject_text, body_text, labels_text)
  VALUES ('delete', old.id, old.from_text, old.to_text, old.cc_text, old.subject_text, old.body_text, old.labels_text);
END;

CREATE TRIGGER workspace_search_documents_au AFTER UPDATE ON workspace_search_documents BEGIN
  INSERT INTO workspace_search_fts(workspace_search_fts, rowid, from_text, to_text, cc_text, subject_text, body_text, labels_text)
  VALUES ('delete', old.id, old.from_text, old.to_text, old.cc_text, old.subject_text, old.body_text, old.labels_text);
  INSERT INTO workspace_search_fts(rowid, from_text, to_text, cc_text, subject_text, body_text, labels_text)
  VALUES (new.id, new.from_text, new.to_text, new.cc_text, new.subject_text, new.body_text, new.labels_text);
END;

CREATE TRIGGER email_messages_search_ai AFTER INSERT ON email_messages WHEN new.owner_user_id IS NOT NULL BEGIN
  INSERT INTO workspace_search_documents
    (user_id, entity_kind, entity_id, from_text, to_text, cc_text, subject_text, body_text, labels_text, indexed_at, mail_address_id)
  VALUES (
    new.owner_user_id, 'inbound', new.id,
    substr(new."from", 1, 2048),
    substr(new."to" || ' ' || new.to_json, 1, 4096),
    substr(new.cc || ' ' || new.cc_json, 1, 4096),
    substr(new.subject, 1, 1024),
    substr(CASE WHEN new.text_body <> '' THEN new.text_body ELSE new.snippet END, 1, 16384),
    'Inbound Cloudflare',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    new.mail_address_id
  );
END;

CREATE TRIGGER email_messages_search_au
AFTER UPDATE OF owner_user_id, "from", "to", to_json, cc, cc_json, subject, text_body, snippet, mail_address_id ON email_messages BEGIN
  DELETE FROM workspace_search_documents WHERE entity_kind = 'inbound' AND entity_id = old.id;
  INSERT INTO workspace_search_documents
    (user_id, entity_kind, entity_id, from_text, to_text, cc_text, subject_text, body_text, labels_text, indexed_at, mail_address_id)
  SELECT
    new.owner_user_id, 'inbound', new.id,
    substr(new."from", 1, 2048),
    substr(new."to" || ' ' || new.to_json, 1, 4096),
    substr(new.cc || ' ' || new.cc_json, 1, 4096),
    substr(new.subject, 1, 1024),
    substr(CASE WHEN new.text_body <> '' THEN new.text_body ELSE new.snippet END, 1, 16384),
    'Inbound Cloudflare',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    new.mail_address_id
  WHERE new.owner_user_id IS NOT NULL;
END;

CREATE TRIGGER email_messages_search_ad AFTER DELETE ON email_messages BEGIN
  DELETE FROM workspace_search_documents WHERE entity_kind = 'inbound' AND entity_id = old.id;
END;

CREATE TRIGGER workspace_messages_search_ai AFTER INSERT ON workspace_messages BEGIN
  INSERT INTO workspace_search_documents
    (user_id, entity_kind, entity_id, from_text, to_text, cc_text, subject_text, body_text, labels_text, indexed_at, mail_address_id)
  VALUES (
    new.user_id, 'message', new.id,
    substr(new.from_name || ' ' || new.from_email, 1, 2048),
    substr(new.to_name || ' ' || new.to_email || ' ' || new.to_json, 1, 4096),
    substr(new.cc || ' ' || new.cc_json, 1, 4096),
    substr(new.subject, 1, 1024),
    substr(CASE WHEN new.text_body <> '' THEN new.text_body WHEN new.body <> '' THEN new.body ELSE new.preview END, 1, 16384),
    substr(new.labels_json, 1, 4096),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    CASE WHEN new.folder = 'sent' THEN new.sender_address_id ELSE new.recipient_address_id END
  );
END;

CREATE TRIGGER workspace_messages_search_au
AFTER UPDATE OF user_id, from_name, from_email, to_name, to_email, to_json, cc, cc_json, subject, text_body, body, preview, labels_json, sender_address_id, recipient_address_id, folder ON workspace_messages BEGIN
  DELETE FROM workspace_search_documents WHERE entity_kind = 'message' AND entity_id = old.id;
  INSERT INTO workspace_search_documents
    (user_id, entity_kind, entity_id, from_text, to_text, cc_text, subject_text, body_text, labels_text, indexed_at, mail_address_id)
  VALUES (
    new.user_id, 'message', new.id,
    substr(new.from_name || ' ' || new.from_email, 1, 2048),
    substr(new.to_name || ' ' || new.to_email || ' ' || new.to_json, 1, 4096),
    substr(new.cc || ' ' || new.cc_json, 1, 4096),
    substr(new.subject, 1, 1024),
    substr(CASE WHEN new.text_body <> '' THEN new.text_body WHEN new.body <> '' THEN new.body ELSE new.preview END, 1, 16384),
    substr(new.labels_json, 1, 4096),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    CASE WHEN new.folder = 'sent' THEN new.sender_address_id ELSE new.recipient_address_id END
  );
END;

CREATE TRIGGER workspace_messages_search_ad AFTER DELETE ON workspace_messages BEGIN
  DELETE FROM workspace_search_documents WHERE entity_kind = 'message' AND entity_id = old.id;
END;

CREATE TRIGGER workspace_drafts_search_ai AFTER INSERT ON workspace_drafts BEGIN
  INSERT INTO workspace_search_documents
    (user_id, entity_kind, entity_id, from_text, to_text, cc_text, subject_text, body_text, labels_text, indexed_at, mail_address_id)
  VALUES (
    new.user_id, 'draft', new.id, substr(new.from_name || ' ' || new.from_email, 1, 2048),
    substr(new.to_email || ' ' || new.to_json, 1, 4096),
    substr(new.cc || ' ' || new.cc_json, 1, 4096),
    substr(new.subject, 1, 1024),
    substr(new.body, 1, 16384),
    'Draft',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    new.sender_address_id
  );
END;

CREATE TRIGGER workspace_drafts_search_au
AFTER UPDATE OF user_id, to_email, to_json, cc, cc_json, subject, body, sender_address_id, from_name, from_email ON workspace_drafts BEGIN
  DELETE FROM workspace_search_documents WHERE entity_kind = 'draft' AND entity_id = old.id;
  INSERT INTO workspace_search_documents
    (user_id, entity_kind, entity_id, from_text, to_text, cc_text, subject_text, body_text, labels_text, indexed_at, mail_address_id)
  VALUES (
    new.user_id, 'draft', new.id, substr(new.from_name || ' ' || new.from_email, 1, 2048),
    substr(new.to_email || ' ' || new.to_json, 1, 4096),
    substr(new.cc || ' ' || new.cc_json, 1, 4096),
    substr(new.subject, 1, 1024),
    substr(new.body, 1, 16384),
    'Draft',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    new.sender_address_id
  );
END;

CREATE TRIGGER workspace_drafts_search_ad AFTER DELETE ON workspace_drafts BEGIN
  DELETE FROM workspace_search_documents WHERE entity_kind = 'draft' AND entity_id = old.id;
END;

CREATE TABLE mail_labels (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 48),
  name_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_user_id, id),
  UNIQUE(owner_user_id, name_key)
);

CREATE INDEX idx_mail_labels_owner_name ON mail_labels(owner_user_id, name_key);

CREATE TABLE mail_message_labels (
  owner_user_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  message_kind TEXT NOT NULL CHECK (message_kind IN ('workspace', 'draft', 'inbound')),
  message_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(owner_user_id, label_id, message_kind, message_id),
  FOREIGN KEY(owner_user_id, label_id) REFERENCES mail_labels(owner_user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_mail_message_labels_message
  ON mail_message_labels(owner_user_id, message_kind, message_id, label_id);

CREATE TRIGGER mail_message_labels_workspace_delete AFTER DELETE ON workspace_messages BEGIN
  DELETE FROM mail_message_labels
  WHERE owner_user_id = old.user_id AND message_kind = 'workspace' AND message_id = old.id;
END;

CREATE TRIGGER mail_message_labels_draft_delete AFTER DELETE ON workspace_drafts BEGIN
  DELETE FROM mail_message_labels
  WHERE owner_user_id = old.user_id AND message_kind = 'draft' AND message_id = old.id;
END;

CREATE TRIGGER mail_message_labels_inbound_delete AFTER DELETE ON email_messages BEGIN
  DELETE FROM mail_message_labels
  WHERE owner_user_id = old.owner_user_id AND message_kind = 'inbound' AND message_id = old.id;
END;

CREATE TRIGGER mail_labels_owner_delete AFTER DELETE ON workspace_users BEGIN
  DELETE FROM mail_message_labels WHERE owner_user_id = old.id;
  DELETE FROM mail_labels WHERE owner_user_id = old.id;
END;

CREATE TABLE mail_ai_analyses (
  owner_user_id TEXT NOT NULL,
  message_kind TEXT NOT NULL CHECK (message_kind IN ('inbound', 'workspace')),
  message_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  model TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
  result_json TEXT,
  claim_token TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_user_id, message_kind, message_id)
);

CREATE TABLE mail_ai_rate_limits (
  owner_user_id TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE TRIGGER mail_ai_workspace_delete AFTER DELETE ON workspace_messages BEGIN
  DELETE FROM mail_ai_analyses WHERE owner_user_id = old.user_id AND message_kind = 'workspace' AND message_id = old.id;
END;
CREATE TRIGGER mail_ai_inbound_delete AFTER DELETE ON email_messages BEGIN
  DELETE FROM mail_ai_analyses WHERE owner_user_id = old.owner_user_id AND message_kind = 'inbound' AND message_id = old.id;
END;
CREATE TRIGGER mail_ai_owner_delete AFTER DELETE ON workspace_users BEGIN
  DELETE FROM mail_ai_analyses WHERE owner_user_id = old.id;
  DELETE FROM mail_ai_rate_limits WHERE owner_user_id = old.id;
END;
-- Keep legacy constrained values for audit; new manual and AI decisions are independent.
ALTER TABLE email_messages ADD COLUMN inbox_category_v2 TEXT CHECK (inbox_category_v2 IS NULL OR inbox_category_v2 IN ('primary', 'transactions', 'security', 'updates', 'subscriptions', 'promotions'));
ALTER TABLE email_messages ADD COLUMN ai_inbox_category TEXT CHECK (ai_inbox_category IS NULL OR ai_inbox_category IN ('primary', 'transactions', 'security', 'updates', 'subscriptions', 'promotions'));
ALTER TABLE workspace_messages ADD COLUMN inbox_category_v2 TEXT CHECK (inbox_category_v2 IS NULL OR inbox_category_v2 IN ('primary', 'transactions', 'security', 'updates', 'subscriptions', 'promotions'));
ALTER TABLE workspace_messages ADD COLUMN ai_inbox_category TEXT CHECK (ai_inbox_category IS NULL OR ai_inbox_category IN ('primary', 'transactions', 'security', 'updates', 'subscriptions', 'promotions'));
UPDATE email_messages SET inbox_category_v2 = CASE WHEN inbox_category IN ('social', 'forums') THEN 'updates' ELSE inbox_category END;
UPDATE workspace_messages SET inbox_category_v2 = CASE WHEN inbox_category IN ('social', 'forums') THEN 'updates' ELSE inbox_category END;

ALTER TABLE mail_ai_analyses ADD COLUMN result_updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE mail_ai_analyses SET result_updated_at = updated_at WHERE status = 'ready';

CREATE TABLE mail_ai_jobs (
  owner_user_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  consent_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed', 'cancelled')),
  attempted INTEGER NOT NULL DEFAULT 0 CHECK (attempted IN (0, 1)),
  claim_token TEXT NOT NULL DEFAULT '',
  lease_until INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_user_id, message_id)
);
CREATE INDEX mail_ai_jobs_pending ON mail_ai_jobs(status, next_attempt_at);
CREATE TRIGGER mail_ai_jobs_inbound_delete AFTER DELETE ON email_messages BEGIN
  DELETE FROM mail_ai_jobs WHERE owner_user_id = old.owner_user_id AND message_id = old.id;
END;
CREATE TRIGGER mail_ai_jobs_owner_delete AFTER DELETE ON workspace_users BEGIN
  DELETE FROM mail_ai_jobs WHERE owner_user_id = old.id;
END;

CREATE TABLE workspace_delivery_attention_clock (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL
);
INSERT INTO workspace_delivery_attention_clock VALUES (1, 0);

CREATE TABLE workspace_delivery_attention (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES workspace_messages(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('delayed', 'failed', 'bounced', 'complained', 'suppressed', 'stale_submitting')),
  attempt_number INTEGER NOT NULL,
  eligible_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'acknowledged', 'resolved', 'superseded')),
  version INTEGER NOT NULL DEFAULT 0,
  acknowledged_at TEXT,
  closed_at TEXT,
  delayed_provider_message_id TEXT
);
CREATE INDEX workspace_delivery_attention_owner_order
  ON workspace_delivery_attention(user_id, eligible_at DESC, id DESC);
CREATE INDEX workspace_delivery_attention_owner_kind
  ON workspace_delivery_attention(user_id, kind, eligible_at DESC, id DESC);
CREATE INDEX workspace_delivery_attention_pending
  ON workspace_delivery_attention(user_id, eligible_at DESC, id DESC) WHERE state = 'open';
CREATE INDEX workspace_delivery_attention_message
  ON workspace_delivery_attention(message_id, kind, attempt_number) WHERE closed_at IS NULL;
CREATE INDEX workspace_delivery_attention_message_history
  ON workspace_delivery_attention(message_id);

CREATE TRIGGER workspace_delivery_attention_insert_version AFTER INSERT ON workspace_delivery_attention BEGIN
  UPDATE workspace_delivery_attention_clock SET version = version + 1 WHERE singleton = 1;
  UPDATE workspace_delivery_attention SET version = (SELECT version FROM workspace_delivery_attention_clock)
    WHERE id = new.id;
END;

CREATE TRIGGER workspace_delivery_attention_action_version AFTER UPDATE OF state, eligible_at ON workspace_delivery_attention
WHEN (new.state = 'open' AND old.state = 'acknowledged') OR new.eligible_at <> old.eligible_at BEGIN
  UPDATE workspace_delivery_attention_clock SET version = version + 1 WHERE singleton = 1;
  UPDATE workspace_delivery_attention SET version = (SELECT version FROM workspace_delivery_attention_clock)
    WHERE id = new.id;
END;

-- Restoring a message must not add it to a bulk confirmation snapshot taken while it was in Trash.
CREATE TRIGGER workspace_delivery_attention_visibility_version AFTER UPDATE OF deleted_at ON workspace_messages
WHEN (old.deleted_at IS NULL) <> (new.deleted_at IS NULL)
  AND EXISTS (SELECT 1 FROM workspace_delivery_attention WHERE message_id = new.id AND closed_at IS NULL) BEGIN
  UPDATE workspace_delivery_attention_clock SET version = version + 1 WHERE singleton = 1;
  UPDATE workspace_delivery_attention SET version = (SELECT version FROM workspace_delivery_attention_clock)
    WHERE message_id = new.id AND user_id = new.user_id AND closed_at IS NULL;
END;

CREATE VIEW workspace_delivery_attention_source AS
SELECT ds.user_id, ds.message_id, ds.attempts AS attempt_number,
  CASE WHEN ds.status = 'submitting' THEN 'stale_submitting' ELSE ds.status END AS kind,
  CASE WHEN ds.status = 'submitting'
    THEN strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(ds.last_event_at, ds.updated_at, ds.created_at), '+15 minutes')
    ELSE MIN(
      COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(ds.last_event_at, ds.updated_at, ds.created_at)),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    )
  END AS eligible_at
FROM workspace_delivery_statuses ds
JOIN workspace_messages m ON m.id = ds.message_id AND m.user_id = ds.user_id AND m.folder = 'sent'
WHERE ds.status IN ('submitting', 'delayed', 'failed', 'bounced', 'complained', 'suppressed');

-- A pending submission has an eligibility time, so the clock alone can make it visible.
-- Status writes, incident transitions, and their versions all commit together.
CREATE TRIGGER workspace_delivery_attention_status_insert AFTER INSERT ON workspace_delivery_statuses
WHEN new.status IN ('submitting', 'delayed', 'failed', 'bounced', 'complained', 'suppressed') BEGIN
  INSERT INTO workspace_delivery_attention (user_id, message_id, attempt_number, kind, eligible_at)
  SELECT user_id, message_id, attempt_number, kind, eligible_at FROM workspace_delivery_attention_source
  WHERE message_id = new.message_id AND eligible_at IS NOT NULL;
END;

CREATE TRIGGER workspace_delivery_attention_status_update
AFTER UPDATE OF status, attempts, last_event_at ON workspace_delivery_statuses
WHEN new.status <> old.status OR new.attempts <> old.attempts
  OR (new.status = 'submitting' AND new.last_event_at IS NOT old.last_event_at)
  OR (new.status = 'delayed' AND new.last_event = 'email.delivery_delayed' AND new.last_event IS NOT old.last_event) BEGIN
  -- Submission timestamps can move within the same attempt before it becomes stale.
  UPDATE workspace_delivery_attention
  SET eligible_at = COALESCE((SELECT eligible_at FROM workspace_delivery_attention_source WHERE message_id = new.message_id), eligible_at)
  WHERE message_id = new.message_id AND user_id = new.user_id AND closed_at IS NULL
    AND kind = 'stale_submitting' AND attempt_number = new.attempts
    AND new.status = 'submitting' AND old.status = 'submitting' AND old.attempts = new.attempts
    AND eligible_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

  DELETE FROM workspace_delivery_attention
  WHERE message_id = new.message_id AND user_id = new.user_id AND closed_at IS NULL
    AND kind = 'stale_submitting' AND (new.status <> 'submitting' OR attempt_number <> new.attempts)
    AND eligible_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

  -- A stalled retry temporarily shadows a delay for the still-current provider ID.
  UPDATE workspace_delivery_attention_clock SET version = version + 1
  WHERE singleton = 1 AND new.status IN ('submitted', 'sent')
    AND old.provider_message_id IS NOT NULL AND new.provider_message_id IS old.provider_message_id
    AND EXISTS (
      SELECT 1 FROM workspace_delivery_attention delay JOIN workspace_delivery_attention stale
        ON stale.message_id = delay.message_id AND stale.user_id = delay.user_id AND stale.attempt_number > delay.attempt_number
      WHERE delay.message_id = new.message_id AND delay.user_id = new.user_id
        AND delay.delayed_provider_message_id IS new.provider_message_id AND delay.closed_at IS NULL
        AND stale.kind IN ('stale_submitting', 'delayed', 'failed') AND stale.delayed_provider_message_id IS NULL AND stale.closed_at IS NULL
        AND stale.eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );

  UPDATE workspace_delivery_attention
  SET version = (SELECT version FROM workspace_delivery_attention_clock WHERE singleton = 1)
  WHERE message_id = new.message_id AND user_id = new.user_id AND closed_at IS NULL AND delayed_provider_message_id IS new.provider_message_id
    AND new.status IN ('submitted', 'sent')
    AND old.provider_message_id IS NOT NULL AND new.provider_message_id IS old.provider_message_id
    AND EXISTS (
      SELECT 1 FROM workspace_delivery_attention stale
      WHERE stale.message_id = new.message_id AND stale.user_id = new.user_id
        AND stale.kind IN ('stale_submitting', 'delayed', 'failed') AND stale.delayed_provider_message_id IS NULL AND stale.closed_at IS NULL
        AND stale.attempt_number > workspace_delivery_attention.attempt_number
        AND stale.eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );

  -- Keep the previous issue actionable until its retry stalls or actually progresses.
  UPDATE workspace_delivery_attention
  SET state = 'superseded', closed_at = (
    SELECT stale.eligible_at FROM workspace_delivery_attention stale
    WHERE stale.message_id = new.message_id AND stale.user_id = new.user_id
      AND stale.kind = 'stale_submitting' AND stale.closed_at IS NULL
      AND stale.attempt_number > workspace_delivery_attention.attempt_number
      AND stale.eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    ORDER BY stale.attempt_number LIMIT 1
  )
  WHERE message_id = new.message_id AND user_id = new.user_id AND closed_at IS NULL AND delayed_provider_message_id IS NULL
    AND EXISTS (
      SELECT 1 FROM workspace_delivery_attention stale
      WHERE stale.message_id = new.message_id AND stale.user_id = new.user_id
        AND stale.kind = 'stale_submitting' AND stale.closed_at IS NULL
        AND stale.attempt_number > workspace_delivery_attention.attempt_number
        AND stale.eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );

  UPDATE workspace_delivery_attention
  SET state = CASE WHEN new.status IN ('submitted', 'sent', 'delivered')
    THEN 'resolved' ELSE 'superseded' END,
    closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE message_id = new.message_id AND user_id = new.user_id AND closed_at IS NULL AND (
    (new.status IN ('delayed', 'failed', 'bounced', 'complained', 'suppressed')
      AND (kind <> new.status OR attempt_number <> new.attempts)
      AND NOT (delayed_provider_message_id IS NOT NULL AND delayed_provider_message_id IS new.provider_message_id
        AND new.status IN ('delayed', 'failed') AND new.last_event IS 'submission'))
    OR (new.status IN ('submitted', 'sent', 'delivered')
      AND NOT (kind = 'delayed' AND (
        (new.status = 'sent' AND attempt_number = new.attempts)
        OR (new.status IN ('submitted', 'sent') AND delayed_provider_message_id IS NOT NULL
          AND delayed_provider_message_id IS new.provider_message_id)
      )))
  );

  INSERT INTO workspace_delivery_attention (user_id, message_id, attempt_number, kind, eligible_at)
  SELECT src.user_id, src.message_id, src.attempt_number, src.kind, src.eligible_at
  FROM workspace_delivery_attention_source src
  WHERE src.message_id = new.message_id AND src.eligible_at IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM workspace_delivery_attention a
      WHERE a.message_id = src.message_id AND a.kind = src.kind
        AND a.attempt_number = src.attempt_number AND a.closed_at IS NULL
    );

  UPDATE workspace_delivery_attention SET delayed_provider_message_id = new.provider_message_id
  WHERE message_id = new.message_id AND user_id = new.user_id AND closed_at IS NULL
    AND kind = 'delayed' AND attempt_number = new.attempts
    AND new.status = 'delayed' AND new.last_event = 'email.delivery_delayed';
END;


UPDATE workspace_schema_metadata SET schema_version = 42,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE schema_name = 'flaremail';
CREATE TABLE mcp_policies (
  owner_id TEXT PRIMARY KEY REFERENCES workspace_users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  scopes INTEGER NOT NULL DEFAULT 3 CHECK (scopes BETWEEN 0 AND 7),
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE mcp_grants (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  scopes INTEGER NOT NULL CHECK (scopes BETWEEN 0 AND 7),
  authorized_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  activated_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX mcp_grants_owner_time ON mcp_grants(owner_id, authorized_at DESC, id DESC);
CREATE INDEX mcp_grants_expiry ON mcp_grants(expires_at);
CREATE INDEX mcp_grants_revocation ON mcp_grants(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE TABLE mcp_credentials (
  digest TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  issued_at_ms INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX mcp_credentials_grant ON mcp_credentials(grant_id);
CREATE INDEX mcp_credentials_expiry ON mcp_credentials(expires_at);

CREATE TABLE mcp_activity (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  tool TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'invalid_input', 'not_found', 'limited', 'unavailable')),
  duration_ms INTEGER NOT NULL,
  called_at INTEGER NOT NULL
);
CREATE INDEX mcp_activity_owner_time ON mcp_activity(owner_id, called_at DESC, id DESC);
CREATE INDEX mcp_activity_expiry ON mcp_activity(called_at);

CREATE TABLE mcp_consent_nonces (
  digest TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX mcp_consent_expiry ON mcp_consent_nonces(expires_at);

UPDATE workspace_schema_metadata SET schema_version = 43,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE schema_name = 'flaremail';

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

CREATE TABLE workspace_draft_text_operations (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id) = 47),
  owner_user_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256) = 64),
  updated_at TEXT NOT NULL,
  body_object_id TEXT,
  attachment_revision INTEGER NOT NULL CHECK(attachment_revision >= 0),
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_draft_text_operations_expiry ON workspace_draft_text_operations(expires_at);
CREATE INDEX idx_draft_text_operations_owner ON workspace_draft_text_operations(owner_user_id, expires_at);

UPDATE workspace_schema_metadata SET schema_version = 45,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE schema_name = 'flaremail';

ALTER TABLE workspace_messages ADD COLUMN trash_revision TEXT NOT NULL DEFAULT '';
UPDATE workspace_messages SET trash_revision = lower(hex(randomblob(16))) WHERE deleted_at IS NOT NULL;
CREATE TRIGGER workspace_messages_trash_insert AFTER INSERT ON workspace_messages
WHEN NEW.deleted_at IS NOT NULL BEGIN
  UPDATE workspace_messages SET trash_revision = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER workspace_messages_trash_update AFTER UPDATE ON workspace_messages
WHEN (NEW.deleted_at IS NOT NULL OR OLD.deleted_at IS NOT NULL) AND NEW.trash_revision = OLD.trash_revision BEGIN
  UPDATE workspace_messages SET trash_revision = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
END;

ALTER TABLE workspace_drafts ADD COLUMN trash_revision TEXT NOT NULL DEFAULT '';
UPDATE workspace_drafts SET trash_revision = lower(hex(randomblob(16))) WHERE deleted_at IS NOT NULL;
CREATE TRIGGER workspace_drafts_trash_insert AFTER INSERT ON workspace_drafts
WHEN NEW.deleted_at IS NOT NULL BEGIN
  UPDATE workspace_drafts SET trash_revision = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER workspace_drafts_trash_update AFTER UPDATE ON workspace_drafts
WHEN (NEW.deleted_at IS NOT NULL OR OLD.deleted_at IS NOT NULL) AND NEW.trash_revision = OLD.trash_revision BEGIN
  UPDATE workspace_drafts SET trash_revision = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
END;

ALTER TABLE workspace_email_states ADD COLUMN trash_revision TEXT NOT NULL DEFAULT '';
UPDATE workspace_email_states SET trash_revision = lower(hex(randomblob(16))) WHERE deleted_at IS NOT NULL;
CREATE TRIGGER workspace_email_states_trash_insert AFTER INSERT ON workspace_email_states
WHEN NEW.deleted_at IS NOT NULL BEGIN
  UPDATE workspace_email_states SET trash_revision = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER workspace_email_states_trash_update AFTER UPDATE ON workspace_email_states
WHEN (NEW.deleted_at IS NOT NULL OR OLD.deleted_at IS NOT NULL) AND NEW.trash_revision = OLD.trash_revision BEGIN
  UPDATE workspace_email_states SET trash_revision = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
END;

CREATE TABLE workspace_trash_restore_operations (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT UNIQUE NOT NULL CHECK(length(operation_id) = 47),
  owner_user_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL CHECK(entity_kind IN ('inbound','message','draft')),
  entity_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256) = 64),
  folder TEXT NOT NULL CHECK(folder IN ('inbox','sent','drafts')),
  archived_at TEXT,
  restored_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_trash_restore_expiry ON workspace_trash_restore_operations(expires_at);
CREATE INDEX idx_trash_restore_owner ON workspace_trash_restore_operations(owner_user_id, expires_at);

UPDATE workspace_schema_metadata SET schema_version = 46,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE schema_name = 'flaremail';

-- Single Owner. Fail at integer overflow, never wrap or reuse a generation.
CREATE TABLE workspace_organization_clock (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  catalog INTEGER NOT NULL CHECK(typeof(catalog)='integer' AND catalog>=0),
  selection INTEGER NOT NULL CHECK(typeof(selection)='integer' AND selection>=0)
);
INSERT INTO workspace_organization_clock VALUES(1,0,0);
CREATE TRIGGER organization_label_insert AFTER INSERT ON mail_labels BEGIN
  UPDATE workspace_organization_clock SET catalog=catalog+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_label_update AFTER UPDATE ON mail_labels BEGIN
  UPDATE workspace_organization_clock SET catalog=catalog+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_label_delete AFTER DELETE ON mail_labels BEGIN
  UPDATE workspace_organization_clock SET catalog=catalog+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_link_insert AFTER INSERT ON mail_message_labels BEGIN
  UPDATE workspace_organization_clock SET catalog=catalog+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_link_update AFTER UPDATE ON mail_message_labels BEGIN
  UPDATE workspace_organization_clock SET catalog=catalog+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_link_delete AFTER DELETE ON mail_message_labels BEGIN
  UPDATE workspace_organization_clock SET catalog=catalog+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_state_insert AFTER INSERT ON workspace_email_states BEGIN
  UPDATE workspace_organization_clock SET selection=selection+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_state_update AFTER UPDATE ON workspace_email_states BEGIN
  UPDATE workspace_organization_clock SET selection=selection+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_state_delete AFTER DELETE ON workspace_email_states BEGIN
  UPDATE workspace_organization_clock SET selection=selection+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_message_update AFTER UPDATE OF folder,direction,sender_address_id,recipient_address_id,from_email,to_email,is_read,is_starred,archived_at,deleted_at ON workspace_messages BEGIN
  UPDATE workspace_organization_clock SET selection=selection+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_draft_update AFTER UPDATE OF sender_address_id,from_email,is_starred,deleted_at ON workspace_drafts BEGIN
  UPDATE workspace_organization_clock SET selection=selection+1 WHERE singleton=1;
END;
CREATE TRIGGER organization_inbound_update AFTER UPDATE OF owner_user_id,mail_address_id,mail_domain_id,recipient_status,direction,"to" ON email_messages BEGIN
  UPDATE workspace_organization_clock SET selection=selection+1 WHERE singleton=1;
END;

CREATE TABLE workspace_organization_operations (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=47),
  owner_user_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  action TEXT NOT NULL,
  affected INTEGER NOT NULL CHECK(affected BETWEEN 1 AND 8),
  committed_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_organization_expiry ON workspace_organization_operations(expires_at);
CREATE INDEX idx_organization_owner ON workspace_organization_operations(owner_user_id,expires_at);

UPDATE workspace_schema_metadata SET schema_version = 47,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE schema_name = 'flaremail';

-- A token per live draft also fences legacy edits that restore identical values.
CREATE TABLE workspace_draft_generations (
  draft_id TEXT PRIMARY KEY NOT NULL,
  generation TEXT NOT NULL CHECK(length(generation)=32)
);
INSERT INTO workspace_draft_generations SELECT id,lower(hex(randomblob(16))) FROM workspace_drafts WHERE id IS NOT NULL;
CREATE TRIGGER composition_draft_insert AFTER INSERT ON workspace_drafts BEGIN
  INSERT INTO workspace_draft_generations VALUES(NEW.id,lower(hex(randomblob(16))))
    ON CONFLICT(draft_id) DO UPDATE SET generation=excluded.generation;
END;
CREATE TRIGGER composition_draft_update AFTER UPDATE ON workspace_drafts BEGIN
  UPDATE workspace_draft_generations SET generation=lower(hex(randomblob(16))),draft_id=NEW.id WHERE draft_id=OLD.id;
END;
CREATE TRIGGER composition_draft_delete AFTER DELETE ON workspace_drafts BEGIN
  DELETE FROM workspace_draft_generations WHERE draft_id=OLD.id;
END;
CREATE TRIGGER composition_attachment_insert AFTER INSERT ON workspace_attachments WHEN NEW.relation_type='draft' BEGIN
  UPDATE workspace_draft_generations SET generation=lower(hex(randomblob(16))) WHERE draft_id=NEW.message_id;
END;
CREATE TRIGGER composition_attachment_update AFTER UPDATE ON workspace_attachments
WHEN OLD.relation_type='draft' OR NEW.relation_type='draft' BEGIN
  UPDATE workspace_draft_generations SET generation=lower(hex(randomblob(16))) WHERE draft_id IN (OLD.message_id,NEW.message_id);
END;
CREATE TRIGGER composition_attachment_delete AFTER DELETE ON workspace_attachments WHEN OLD.relation_type='draft' BEGIN
  UPDATE workspace_draft_generations SET generation=lower(hex(randomblob(16))) WHERE draft_id=OLD.message_id;
END;

CREATE TABLE workspace_composition_operations (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=47),
  owner_user_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  updated_at TEXT NOT NULL,
  body_object_id TEXT,
  attachment_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_composition_owner ON workspace_composition_operations(owner_user_id,expires_at);

UPDATE workspace_schema_metadata SET schema_version=48,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';

-- Historical confirmations survive subsequent edits and removal of the draft.
CREATE TABLE workspace_draft_create_operations (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=47),
  owner_user_id TEXT NOT NULL,
  draft_id TEXT UNIQUE NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  updated_at TEXT NOT NULL,
  body_object_id TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_draft_create_owner ON workspace_draft_create_operations(owner_user_id,expires_at);

UPDATE workspace_schema_metadata SET schema_version=49,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';

-- Pending attempts never authorize a retry. Only a committed operation
-- carries a historical draft version. Cleanup uses workspace_attachments.
CREATE TABLE workspace_draft_file_operations (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=47),
  owner_user_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  action TEXT NOT NULL CHECK(action IN ('add','rename','remove')),
  attachment_id TEXT NOT NULL,
  updated_at TEXT,
  body_object_id TEXT,
  attachment_revision INTEGER,
  expires_at INTEGER NOT NULL,
  CHECK((updated_at IS NULL AND attachment_revision IS NULL AND body_object_id IS NULL)
     OR (updated_at IS NOT NULL AND attachment_revision IS NOT NULL AND attachment_revision>0))
);
CREATE INDEX idx_draft_file_owner ON workspace_draft_file_operations(owner_user_id,expires_at);

UPDATE workspace_schema_metadata SET schema_version=50,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';

-- Do not cascade or expire these claims, even after the Sent copy is purged.
CREATE TABLE workspace_confirmed_sends (
  operation_id TEXT PRIMARY KEY NOT NULL,
  draft_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  preview_sha256 TEXT NOT NULL CHECK(length(preview_sha256)=64),
  outcome TEXT NOT NULL CHECK(outcome IN ('unknown','accepted','rejected','stopped')),
  claimed_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TRIGGER confirmed_no_recreate BEFORE INSERT ON workspace_drafts
  WHEN EXISTS(SELECT 1 FROM workspace_confirmed_sends WHERE draft_id=NEW.id)
  BEGIN SELECT RAISE(ABORT,'draft already consumed'); END;

-- Invalidate pending confirmation on identity changes even within one millisecond.
CREATE TABLE workspace_send_clock (singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL);
INSERT INTO workspace_send_clock VALUES(1,0);
CREATE TRIGGER confirmed_addresses_insert AFTER INSERT ON mail_addresses
  BEGIN UPDATE workspace_send_clock SET generation=generation+1 WHERE singleton=1; END;
CREATE TRIGGER confirmed_addresses_update AFTER UPDATE ON mail_addresses
  BEGIN UPDATE workspace_send_clock SET generation=generation+1 WHERE singleton=1; END;
CREATE TRIGGER confirmed_addresses_delete AFTER DELETE ON mail_addresses
  BEGIN UPDATE workspace_send_clock SET generation=generation+1 WHERE singleton=1; END;
CREATE TRIGGER confirmed_domains_insert AFTER INSERT ON mail_domains
  BEGIN UPDATE workspace_send_clock SET generation=generation+1 WHERE singleton=1; END;
CREATE TRIGGER confirmed_domains_update AFTER UPDATE ON mail_domains
  BEGIN UPDATE workspace_send_clock SET generation=generation+1 WHERE singleton=1; END;
CREATE TRIGGER confirmed_domains_delete AFTER DELETE ON mail_domains
  BEGIN UPDATE workspace_send_clock SET generation=generation+1 WHERE singleton=1; END;

UPDATE workspace_schema_metadata SET schema_version=51,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';

-- A separate clock keeps new inbound traffic from invalidating draft and
-- label commands. Existing state, catalog, draft and identity clocks still apply.
CREATE TABLE workspace_filing_clock (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation>=0)
);
INSERT INTO workspace_filing_clock VALUES(1,0);
CREATE TRIGGER filing_message_insert AFTER INSERT ON workspace_messages BEGIN
  UPDATE workspace_filing_clock SET generation=generation+1 WHERE singleton=1;
END;
CREATE TRIGGER filing_message_update AFTER UPDATE OF
  id,user_id,subject,created_at,updated_at,sent_at,body_object_id,message_id,body,text_body,html_body,
  inbox_category_v2,ai_inbox_category ON workspace_messages BEGIN
  UPDATE workspace_filing_clock SET generation=generation+1 WHERE singleton=1;
END;
CREATE TRIGGER filing_message_delete AFTER DELETE ON workspace_messages BEGIN
  UPDATE workspace_filing_clock SET generation=generation+1 WHERE singleton=1;
END;
CREATE TRIGGER filing_inbound_insert AFTER INSERT ON email_messages BEGIN
  UPDATE workspace_filing_clock SET generation=generation+1 WHERE singleton=1;
END;
CREATE TRIGGER filing_inbound_update AFTER UPDATE OF
  id,"from",subject,"timestamp",created_at,body_object_id,message_id,text_body,html_body,
  inbox_category_v2,ai_inbox_category ON email_messages BEGIN
  UPDATE workspace_filing_clock SET generation=generation+1 WHERE singleton=1;
END;
CREATE TRIGGER filing_inbound_delete AFTER DELETE ON email_messages BEGIN
  UPDATE workspace_filing_clock SET generation=generation+1 WHERE singleton=1;
END;

UPDATE workspace_schema_metadata SET schema_version=52,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';

CREATE TABLE workspace_real_send_intents (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK(length(operation_id)=44 AND substr(operation_id,1,8)='real-v1.'
    AND length(replace(substr(operation_id,9),'-',''))=32 AND substr(operation_id,9) NOT GLOB '*[^0-9a-f-]*' AND substr(operation_id,17,1)='-'
    AND substr(operation_id,22,1)='-' AND substr(operation_id,23,1)='4'
    AND substr(operation_id,27,1)='-' AND substr(operation_id,28,1) IN ('8','9','a','b')
    AND substr(operation_id,32,1)='-'),
  draft_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),
  preview_sha256 TEXT NOT NULL CHECK(length(preview_sha256)=64 AND preview_sha256 NOT GLOB '*[^0-9a-f]*'),
  payload_sha256 TEXT NOT NULL CHECK(length(payload_sha256)=64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_revision TEXT NOT NULL CHECK(length(source_revision)=64 AND source_revision NOT GLOB '*[^0-9a-f]*'),
  identity_revision TEXT NOT NULL CHECK(length(identity_revision)=64 AND identity_revision NOT GLOB '*[^0-9a-f]*'),
  executor_sha256 TEXT NOT NULL CHECK(length(executor_sha256)=64 AND executor_sha256 NOT GLOB '*[^0-9a-f]*'),
  object_pins_sha256 TEXT NOT NULL CHECK(length(object_pins_sha256)=64 AND object_pins_sha256 NOT GLOB '*[^0-9a-f]*'),
  outcome TEXT NOT NULL CHECK(outcome='unknown'),
  reserved_at TEXT NOT NULL CHECK(julianday(reserved_at) IS NOT NULL),
  claimed_at TEXT CHECK(claimed_at IS NULL OR claimed_at=reserved_at),
  handoff_at TEXT CHECK(handoff_at IS NULL OR (claimed_at IS NOT NULL AND julianday(handoff_at) IS NOT NULL AND handoff_at>=claimed_at))
);
-- Retain the tombstone even after a Sent copy is removed: no draft resurrection,
-- reset, reclaim, lease expiry, replacement operation or second handoff.
CREATE TRIGGER real_send_no_recreate BEFORE INSERT ON workspace_drafts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.id)
    OR EXISTS(SELECT 1 FROM workspace_drafts d JOIN workspace_real_send_intents r ON r.draft_id=d.id
      WHERE r.claimed_at IS NULL AND d.idempotency_key=NEW.idempotency_key)
  BEGIN SELECT RAISE(ABORT,'real send draft already consumed'); END;
CREATE TRIGGER real_send_no_rename_to_consumed BEFORE UPDATE OF id ON workspace_drafts
  WHEN NEW.id IS NOT OLD.id AND EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.id)
  BEGIN SELECT RAISE(ABORT,'real send draft already consumed'); END;
-- Reject REPLACE even when SQLite recursive delete triggers are disabled.
CREATE TRIGGER real_send_no_replace BEFORE INSERT ON workspace_real_send_intents
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE operation_id=NEW.operation_id OR draft_id=NEW.draft_id)
  BEGIN SELECT RAISE(ABORT,'real send receipt permanent'); END;
-- A reserved but not consumed draft is frozen. A later reviewed manual
-- recovery path must prove no execution before allowing abandon/copy/edit.
CREATE TRIGGER real_send_reserved_draft_update BEFORE UPDATE ON workspace_drafts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.id AND claimed_at IS NULL)
    OR EXISTS(SELECT 1 FROM workspace_drafts d JOIN workspace_real_send_intents r ON r.draft_id=d.id
      WHERE r.claimed_at IS NULL AND d.id IS NOT OLD.id AND d.idempotency_key=NEW.idempotency_key)
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_draft_delete BEFORE DELETE ON workspace_drafts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.id AND claimed_at IS NULL)
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_file_insert BEFORE INSERT ON workspace_attachments
  WHEN (NEW.relation_type='draft' AND EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.message_id AND claimed_at IS NULL))
    OR EXISTS(SELECT 1 FROM workspace_attachments f JOIN workspace_real_send_intents r ON r.draft_id=f.message_id
      WHERE f.relation_type='draft' AND r.claimed_at IS NULL
      AND (f.id=NEW.id OR (f.message_id=NEW.message_id AND f.r2_key=NEW.r2_key)))
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_file_update BEFORE UPDATE ON workspace_attachments
  WHEN (OLD.relation_type='draft' AND EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.message_id AND claimed_at IS NULL))
    OR (NEW.relation_type='draft' AND EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.message_id AND claimed_at IS NULL))
    OR EXISTS(SELECT 1 FROM workspace_attachments f JOIN workspace_real_send_intents r ON r.draft_id=f.message_id
      WHERE f.relation_type='draft' AND r.claimed_at IS NULL AND f.id IS NOT OLD.id
      AND (f.id=NEW.id OR (f.message_id=NEW.message_id AND f.r2_key=NEW.r2_key)))
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_file_delete BEFORE DELETE ON workspace_attachments
  WHEN OLD.relation_type='draft' AND EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.message_id AND claimed_at IS NULL)
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_body_insert BEFORE INSERT ON mail_body_objects
  WHEN (NEW.entity_type='draft' AND NEW.state='active' AND EXISTS(
    SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.entity_id AND claimed_at IS NULL))
    OR EXISTS(SELECT 1 FROM mail_body_objects b JOIN workspace_real_send_intents r ON r.draft_id=b.entity_id
      WHERE b.entity_type='draft' AND b.state='active' AND r.claimed_at IS NULL AND (b.id=NEW.id OR b.r2_key=NEW.r2_key))
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_body_update BEFORE UPDATE ON mail_body_objects
  WHEN (OLD.entity_type='draft' AND OLD.state='active' AND EXISTS(
    SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.entity_id AND claimed_at IS NULL))
    OR (NEW.entity_type='draft' AND NEW.state='active' AND EXISTS(
      SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.entity_id AND claimed_at IS NULL))
    OR EXISTS(SELECT 1 FROM mail_body_objects b JOIN workspace_real_send_intents r ON r.draft_id=b.entity_id
      WHERE b.entity_type='draft' AND b.state='active' AND r.claimed_at IS NULL AND b.id IS NOT OLD.id
      AND (b.id=NEW.id OR b.r2_key=NEW.r2_key))
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_reserved_body_delete BEFORE DELETE ON mail_body_objects
  WHEN OLD.entity_type='draft' AND OLD.state='active' AND EXISTS(
    SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.entity_id AND claimed_at IS NULL)
  BEGIN SELECT RAISE(ABORT,'real send draft reserved'); END;
CREATE TRIGGER real_send_no_delete BEFORE DELETE ON workspace_real_send_intents
  BEGIN SELECT RAISE(ABORT,'real send receipt permanent'); END;
CREATE TRIGGER real_send_one_handoff BEFORE UPDATE ON workspace_real_send_intents
  WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.draft_id IS NOT NEW.draft_id
    OR OLD.owner_user_id IS NOT NEW.owner_user_id OR OLD.request_sha256 IS NOT NEW.request_sha256
    OR OLD.preview_sha256 IS NOT NEW.preview_sha256 OR OLD.payload_sha256 IS NOT NEW.payload_sha256
    OR OLD.source_revision IS NOT NEW.source_revision OR OLD.identity_revision IS NOT NEW.identity_revision
    OR OLD.executor_sha256 IS NOT NEW.executor_sha256 OR OLD.object_pins_sha256 IS NOT NEW.object_pins_sha256 OR OLD.outcome IS NOT NEW.outcome
    OR OLD.reserved_at IS NOT NEW.reserved_at OR NOT COALESCE(
      (OLD.claimed_at IS NULL AND NEW.claimed_at=OLD.reserved_at AND OLD.handoff_at IS NULL AND NEW.handoff_at IS NULL)
      OR (OLD.claimed_at=OLD.reserved_at AND NEW.claimed_at=OLD.claimed_at AND OLD.handoff_at IS NULL AND NEW.handoff_at IS NOT NULL),0)
  BEGIN SELECT RAISE(ABORT,'real send intent immutable'); END;
-- Append one immutable live handoff observation. A terminal evidence insert
-- atomically projects precisely the prior submitting rows via its AFTER trigger.
-- Unknown keeps both projections submitting; a receipt never grants a new send.
CREATE TABLE workspace_real_send_results (
  operation_id TEXT PRIMARY KEY NOT NULL,
  draft_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  executor_sha256 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  handoff_at TEXT NOT NULL,
  observed_at TEXT NOT NULL CHECK(julianday(observed_at) IS NOT NULL AND observed_at>=handoff_at),
  outcome TEXT NOT NULL CHECK(outcome IN ('accepted','rejected','stopped','unknown')),
  reason TEXT,
  remote_status INTEGER,
  provider_message_id TEXT UNIQUE,
  CHECK(COALESCE(
    (outcome='accepted' AND reason IS NULL AND remote_status IN (200,201,202)
      AND length(provider_message_id)=36 AND length(replace(provider_message_id,'-',''))=32
      AND provider_message_id NOT GLOB '*[^0-9a-f-]*' AND substr(provider_message_id,9,1)='-'
      AND substr(provider_message_id,14,1)='-' AND substr(provider_message_id,19,1)='-'
      AND substr(provider_message_id,24,1)='-' AND substr(provider_message_id,15,1) IN ('1','2','3','4','5','6','7','8')
      AND substr(provider_message_id,20,1) IN ('8','9','a','b'))
    OR (outcome='rejected' AND reason IN ('invalid_attachment','missing_required_field','invalid_parameter','missing_required_parameter')
      AND remote_status=422 AND provider_message_id IS NULL)
    OR (outcome='stopped' AND reason IN ('claim_mismatch','configuration','cancelled','already_used')
      AND remote_status IS NULL AND provider_message_id IS NULL)
    OR (outcome='unknown' AND reason IN ('already_attempted','timeout','interrupted','transport','provider_response')
      AND (remote_status IS NULL OR (typeof(remote_status)='integer' AND remote_status BETWEEN 100 AND 599))
      AND provider_message_id IS NULL),0))
);
CREATE TRIGGER real_send_result_insert BEFORE INSERT ON workspace_real_send_results
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_results o WHERE o.operation_id=NEW.operation_id
    OR o.draft_id=NEW.draft_id OR o.provider_message_id=NEW.provider_message_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_real_send_intents r
      JOIN workspace_delivery_statuses s ON s.message_id=r.draft_id
      JOIN workspace_delivery_attempts x ON x.message_id=r.draft_id
      WHERE r.operation_id=NEW.operation_id AND r.draft_id=NEW.draft_id AND r.owner_user_id=NEW.owner_user_id
        AND r.executor_sha256=NEW.executor_sha256 AND r.payload_sha256=NEW.payload_sha256
        AND r.claimed_at=r.reserved_at AND r.handoff_at=NEW.handoff_at AND r.outcome='unknown'
        AND s.user_id=r.owner_user_id AND s.idempotency_key='flaremail:confirmed:'||r.operation_id
        AND s.provider='resend' AND s.status='submitting' AND s.attempts=1 AND s.provider_message_id IS NULL
        AND s.submitted_at IS NULL AND s.sent_at IS NULL AND s.delivered_at IS NULL AND s.last_error=''
        AND s.last_event='submission' AND s.last_event_at=r.claimed_at AND s.created_at=r.claimed_at AND s.updated_at=r.claimed_at
        AND x.user_id=r.owner_user_id AND x.idempotency_key=s.idempotency_key AND x.provider='resend'
        AND x.attempt_number=1 AND x.status='submitting' AND x.provider_message_id IS NULL AND x.completed_at IS NULL
        AND x.error IS NULL AND x.started_at=r.claimed_at AND x.created_at=r.claimed_at
        AND (SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=r.draft_id)=1
        AND NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=r.draft_id))
    OR EXISTS(SELECT 1 FROM workspace_delivery_statuses WHERE provider_message_id=NEW.provider_message_id)
    OR EXISTS(SELECT 1 FROM workspace_delivery_attempts WHERE provider_message_id=NEW.provider_message_id)
  BEGIN SELECT RAISE(ABORT,'real send observation conflict'); END;
CREATE TRIGGER real_send_result_update BEFORE UPDATE ON workspace_real_send_results
  BEGIN SELECT RAISE(ABORT,'real send observation immutable'); END;
CREATE TRIGGER real_send_result_delete BEFORE DELETE ON workspace_real_send_results
  BEGIN SELECT RAISE(ABORT,'real send observation immutable'); END;
-- Initial claim may insert exactly one submitting status and attempt. Only
-- the exact terminal projection below may update either, once.
CREATE TRIGGER real_send_single_status_insert BEFORE INSERT ON workspace_delivery_statuses
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r
    WHERE (r.draft_id=NEW.message_id OR NEW.idempotency_key='flaremail:confirmed:'||r.operation_id)
    AND (r.claimed_at IS NULL OR NEW.message_id IS NOT r.draft_id OR NEW.user_id IS NOT r.owner_user_id
      OR NEW.idempotency_key IS NOT ('flaremail:confirmed:'||r.operation_id) OR NEW.provider IS NOT 'resend'
      OR NEW.attempts<>1 OR NEW.status IS NOT 'submitting' OR NEW.provider_message_id IS NOT NULL
      OR NEW.submitted_at IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.delivered_at IS NOT NULL
      OR NEW.last_error<>'' OR NEW.last_event IS NOT 'submission' OR NEW.last_event_at IS NOT r.claimed_at
      OR NEW.created_at IS NOT r.claimed_at OR NEW.updated_at IS NOT r.claimed_at))
    OR EXISTS(SELECT 1 FROM workspace_delivery_statuses s JOIN workspace_real_send_intents r ON r.draft_id=s.message_id
      WHERE s.message_id=NEW.message_id OR s.idempotency_key=NEW.idempotency_key OR s.provider_message_id=NEW.provider_message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_single_status BEFORE UPDATE ON workspace_delivery_statuses
  WHEN (EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id IN (OLD.message_id,NEW.message_id)
    OR NEW.idempotency_key='flaremail:confirmed:'||r.operation_id)
    AND NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      WHERE o.draft_id=OLD.message_id AND o.owner_user_id=OLD.user_id AND o.outcome<>'unknown'
      AND OLD.status='submitting' AND OLD.attempts=1 AND OLD.provider_message_id IS NULL AND OLD.updated_at=r.claimed_at
      AND NEW.message_id IS OLD.message_id AND NEW.user_id IS OLD.user_id AND NEW.attempts IS OLD.attempts
      AND NEW.idempotency_key IS OLD.idempotency_key AND NEW.provider IS OLD.provider AND NEW.created_at IS OLD.created_at
      AND NEW.status=CASE WHEN o.outcome='accepted' THEN 'submitted' ELSE 'failed' END
      AND NEW.provider_message_id IS o.provider_message_id
      AND NEW.submitted_at IS CASE WHEN o.outcome='accepted' THEN o.observed_at ELSE NULL END
      AND NEW.sent_at IS NULL AND NEW.delivered_at IS NULL
      AND NEW.last_error IS CASE WHEN o.outcome='accepted' THEN '' ELSE 'real_send_'||o.outcome||':'||o.reason END
      AND NEW.last_event='real_send_observation' AND NEW.last_event_at=o.observed_at AND NEW.updated_at=o.observed_at))
    OR EXISTS(SELECT 1 FROM workspace_delivery_statuses s JOIN workspace_real_send_intents r ON r.draft_id=s.message_id
      WHERE s.message_id IS NOT OLD.message_id AND (s.message_id=NEW.message_id OR s.idempotency_key=NEW.idempotency_key
        OR s.provider_message_id=NEW.provider_message_id))
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_single_status_delete BEFORE DELETE ON workspace_delivery_statuses
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id=OLD.message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_single_attempt BEFORE INSERT ON workspace_delivery_attempts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r
    WHERE (r.draft_id=NEW.message_id OR NEW.idempotency_key='flaremail:confirmed:'||r.operation_id)
    AND (r.claimed_at IS NULL OR NEW.message_id IS NOT r.draft_id OR NEW.user_id IS NOT r.owner_user_id
      OR NEW.idempotency_key IS NOT ('flaremail:confirmed:'||r.operation_id) OR NEW.provider IS NOT 'resend'
      OR NEW.attempt_number<>1 OR NEW.status IS NOT 'submitting' OR NEW.provider_message_id IS NOT NULL
      OR NEW.error IS NOT NULL OR NEW.completed_at IS NOT NULL OR NEW.started_at IS NOT r.claimed_at
      OR NEW.created_at IS NOT r.claimed_at
      OR NOT EXISTS(SELECT 1 FROM workspace_delivery_statuses s WHERE s.message_id=r.draft_id
        AND s.user_id=r.owner_user_id AND s.idempotency_key=NEW.idempotency_key AND s.status='submitting' AND s.attempts=1)))
    OR EXISTS(SELECT 1 FROM workspace_delivery_attempts x JOIN workspace_real_send_intents r ON r.draft_id=x.message_id
      WHERE x.id=NEW.id OR x.message_id=NEW.message_id)
    OR EXISTS(SELECT 1 FROM workspace_real_send_results o WHERE o.provider_message_id=NEW.provider_message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_attempt_identity BEFORE UPDATE ON workspace_delivery_attempts
  WHEN (EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id IN (OLD.message_id,NEW.message_id)
    OR NEW.idempotency_key='flaremail:confirmed:'||r.operation_id)
    AND NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      WHERE o.draft_id=OLD.message_id AND o.owner_user_id=OLD.user_id AND o.outcome<>'unknown'
      AND OLD.status='submitting' AND OLD.attempt_number=1 AND OLD.provider_message_id IS NULL AND OLD.completed_at IS NULL
      AND NEW.id IS OLD.id AND NEW.message_id IS OLD.message_id AND NEW.user_id IS OLD.user_id
      AND NEW.attempt_number IS OLD.attempt_number AND NEW.idempotency_key IS OLD.idempotency_key AND NEW.provider IS OLD.provider
      AND NEW.started_at IS OLD.started_at AND NEW.created_at IS OLD.created_at
      AND NEW.status=CASE WHEN o.outcome='accepted' THEN 'submitted' ELSE 'failed' END
      AND NEW.provider_message_id IS o.provider_message_id AND NEW.completed_at=o.observed_at
      AND NEW.error IS CASE WHEN o.outcome='accepted' THEN NULL ELSE 'real_send_'||o.outcome||':'||o.reason END))
    OR EXISTS(SELECT 1 FROM workspace_delivery_attempts x JOIN workspace_real_send_intents r ON r.draft_id=x.message_id
      WHERE x.id IS NOT OLD.id AND (x.id=NEW.id OR x.message_id=NEW.message_id))
    OR EXISTS(SELECT 1 FROM workspace_real_send_results o WHERE o.provider_message_id=NEW.provider_message_id
      AND NEW.message_id IS NOT o.draft_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_single_attempt_delete BEFORE DELETE ON workspace_delivery_attempts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id=OLD.message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
-- Legacy/fake receipt rows cannot supply evidence for a real intent, even
-- if a legacy caller issues a standalone receipt upsert instead of a status update.
CREATE TRIGGER real_send_legacy_receipt_insert BEFORE INSERT ON workspace_outbound_receipts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=NEW.message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_legacy_receipt_update BEFORE UPDATE ON workspace_outbound_receipts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id IN (OLD.message_id,NEW.message_id))
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_legacy_receipt_delete BEFORE DELETE ON workspace_outbound_receipts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents WHERE draft_id=OLD.message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_result_project AFTER INSERT ON workspace_real_send_results
  WHEN NEW.outcome<>'unknown'
  BEGIN
    UPDATE workspace_delivery_statuses SET status=CASE WHEN NEW.outcome='accepted' THEN 'submitted' ELSE 'failed' END,
      provider_message_id=NEW.provider_message_id,
      submitted_at=CASE WHEN NEW.outcome='accepted' THEN NEW.observed_at ELSE NULL END,
      last_error=CASE WHEN NEW.outcome='accepted' THEN '' ELSE 'real_send_'||NEW.outcome||':'||NEW.reason END,
      last_event='real_send_observation',last_event_at=NEW.observed_at,updated_at=NEW.observed_at
      WHERE message_id=NEW.draft_id AND user_id=NEW.owner_user_id AND status='submitting';
    SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'real send status conflict') END;
    UPDATE workspace_delivery_attempts SET status=CASE WHEN NEW.outcome='accepted' THEN 'submitted' ELSE 'failed' END,
      provider_message_id=NEW.provider_message_id,completed_at=NEW.observed_at,
      error=CASE WHEN NEW.outcome='accepted' THEN NULL ELSE 'real_send_'||NEW.outcome||':'||NEW.reason END
      WHERE message_id=NEW.draft_id AND user_id=NEW.owner_user_id AND attempt_number=1 AND status='submitting';
    SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'real send attempt conflict') END;
  END;
UPDATE workspace_schema_metadata SET schema_version=53,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
CREATE TABLE workspace_real_send_delivery_evidence (
  operation_id TEXT PRIMARY KEY NOT NULL,
  draft_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL UNIQUE,
  executor_sha256 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  handoff_at TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  svix_id TEXT NOT NULL UNIQUE CHECK(length(svix_id) BETWEEN 5 AND 128
    AND substr(svix_id,1,4)='msg_' AND substr(svix_id,5) NOT GLOB '*[^A-Za-z0-9_-]*'),
  event_type TEXT NOT NULL CHECK(event_type='email.delivered'),
  event_created_at TEXT NOT NULL CHECK(COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',event_created_at)=event_created_at,0)),
  event_body_sha256 TEXT NOT NULL CHECK(length(event_body_sha256)=64 AND event_body_sha256 NOT GLOB '*[^0-9a-f]*'),
  observed_at TEXT NOT NULL CHECK(COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',observed_at)=observed_at,0)
    AND julianday(observed_at)>=julianday(accepted_at)
    AND julianday(event_created_at)>=julianday(handoff_at)-5.0/1440
    AND julianday(event_created_at)<=julianday(observed_at)+5.0/1440)
);
-- The first observed delivery event can correspond to one recipient, not
-- every recipient. Each exact accepted provider operation receives at most
-- one immutable evidence row; no recipient, body, headers or payload stored.
CREATE TRIGGER real_delivery_evidence_insert BEFORE INSERT ON workspace_real_send_delivery_evidence
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=54)
    OR EXISTS(SELECT 1 FROM workspace_real_send_delivery_evidence e WHERE e.operation_id=NEW.operation_id
      OR e.draft_id=NEW.draft_id OR e.provider_message_id=NEW.provider_message_id OR e.svix_id=NEW.svix_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      JOIN workspace_delivery_statuses s ON s.message_id=r.draft_id
      JOIN workspace_delivery_attempts x ON x.message_id=r.draft_id
      WHERE o.operation_id=NEW.operation_id AND o.draft_id=NEW.draft_id AND o.owner_user_id=NEW.owner_user_id
        AND o.provider_message_id=NEW.provider_message_id AND o.executor_sha256=NEW.executor_sha256
        AND o.payload_sha256=NEW.payload_sha256 AND o.handoff_at=NEW.handoff_at AND o.observed_at=NEW.accepted_at
        AND o.outcome='accepted' AND o.reason IS NULL AND o.remote_status IN (200,201,202)
        AND r.draft_id=o.draft_id AND r.owner_user_id=o.owner_user_id AND r.executor_sha256=o.executor_sha256
        AND r.payload_sha256=o.payload_sha256 AND r.claimed_at=r.reserved_at AND r.handoff_at=o.handoff_at AND r.outcome='unknown'
        AND s.user_id=r.owner_user_id AND s.idempotency_key='flaremail:confirmed:'||r.operation_id
        AND s.provider='resend' AND s.status='submitted' AND s.attempts=1 AND s.provider_message_id=o.provider_message_id
        AND s.submitted_at=o.observed_at AND s.sent_at IS NULL AND s.delivered_at IS NULL AND s.last_error=''
        AND s.last_event='real_send_observation' AND s.last_event_at=o.observed_at AND s.created_at=r.claimed_at AND s.updated_at=o.observed_at
        AND x.user_id=r.owner_user_id AND x.idempotency_key=s.idempotency_key AND x.provider='resend'
        AND x.attempt_number=1 AND x.status='submitted' AND x.provider_message_id=o.provider_message_id
        AND x.completed_at=o.observed_at AND x.error IS NULL AND x.started_at=r.claimed_at AND x.created_at=r.claimed_at
        AND (SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=r.draft_id)=1
        AND NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=r.draft_id))
  BEGIN SELECT RAISE(ABORT,'real delivery evidence conflict'); END;
CREATE TRIGGER real_delivery_evidence_update BEFORE UPDATE ON workspace_real_send_delivery_evidence
  BEGIN SELECT RAISE(ABORT,'real delivery evidence immutable'); END;
CREATE TRIGGER real_delivery_evidence_delete BEFORE DELETE ON workspace_real_send_delivery_evidence
  BEGIN SELECT RAISE(ABORT,'real delivery evidence immutable'); END;
UPDATE workspace_schema_metadata SET schema_version=54,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
DROP TRIGGER real_delivery_evidence_insert;
CREATE TRIGGER real_delivery_evidence_insert_v55 BEFORE INSERT ON workspace_real_send_delivery_evidence
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=55)
    OR EXISTS(SELECT 1 FROM workspace_real_send_delivery_evidence e WHERE e.operation_id=NEW.operation_id
      OR e.draft_id=NEW.draft_id OR e.provider_message_id=NEW.provider_message_id OR e.svix_id=NEW.svix_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      JOIN workspace_delivery_statuses s ON s.message_id=r.draft_id
      JOIN workspace_delivery_attempts x ON x.message_id=r.draft_id
      WHERE (
              (
                (
                  (o.operation_id=NEW.operation_id AND o.draft_id=NEW.draft_id AND o.owner_user_id=NEW.owner_user_id)
                  AND (
                    (o.provider_message_id=NEW.provider_message_id AND o.executor_sha256=NEW.executor_sha256)
                    AND (o.payload_sha256=NEW.payload_sha256 AND o.handoff_at=NEW.handoff_at AND o.observed_at=NEW.accepted_at)
                  )
                )
                AND (
                  (
                    (o.outcome='accepted' AND o.reason IS NULL AND o.remote_status IN (200,201,202))
                    AND (r.draft_id=o.draft_id AND r.owner_user_id=o.owner_user_id AND r.executor_sha256=o.executor_sha256)
                  )
                  AND (
                    (r.payload_sha256=o.payload_sha256 AND r.claimed_at=r.reserved_at AND r.handoff_at=o.handoff_at AND r.outcome='unknown')
                    AND (s.user_id=r.owner_user_id AND s.idempotency_key='flaremail:confirmed:'||r.operation_id)
                  )
                )
              )
              AND (
                (
                  (
                    (s.provider='resend' AND s.status='submitted' AND s.attempts=1 AND s.provider_message_id=o.provider_message_id)
                    AND (s.submitted_at=o.observed_at AND s.sent_at IS NULL AND s.delivered_at IS NULL AND s.last_error='')
                  )
                  AND (
                    (s.last_event='real_send_observation' AND s.last_event_at=o.observed_at AND s.created_at=r.claimed_at AND s.updated_at=o.observed_at)
                    AND (x.user_id=r.owner_user_id AND x.idempotency_key=s.idempotency_key AND x.provider='resend')
                  )
                )
                AND (
                  (
                    (x.attempt_number=1 AND x.status='submitted' AND x.provider_message_id=o.provider_message_id)
                    AND (x.completed_at=o.observed_at AND x.error IS NULL AND x.started_at=r.claimed_at AND x.created_at=r.claimed_at)
                  )
                  AND (
                    ((SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=r.draft_id)=1)
                    AND (NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=r.draft_id))
                  )
                )
              )
            ))
  BEGIN SELECT RAISE(ABORT,'real delivery evidence conflict'); END;
UPDATE workspace_schema_metadata SET schema_version=55,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
DROP TRIGGER real_delivery_evidence_insert_v55;
CREATE TRIGGER real_delivery_evidence_insert_v56 BEFORE INSERT ON workspace_real_send_delivery_evidence
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=56)
    OR EXISTS(SELECT 1 FROM workspace_real_send_delivery_evidence e WHERE e.operation_id=NEW.operation_id
      OR e.draft_id=NEW.draft_id OR e.provider_message_id=NEW.provider_message_id OR e.svix_id=NEW.svix_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      JOIN workspace_delivery_statuses s ON s.message_id=r.draft_id
      JOIN workspace_delivery_attempts x ON x.message_id=r.draft_id
      WHERE (
              (
                (
                  (o.operation_id=NEW.operation_id AND o.draft_id=NEW.draft_id AND o.owner_user_id=NEW.owner_user_id)
                  AND (
                    (o.provider_message_id=NEW.provider_message_id AND o.executor_sha256=NEW.executor_sha256)
                    AND (o.payload_sha256=NEW.payload_sha256 AND o.handoff_at=NEW.handoff_at AND o.observed_at=NEW.accepted_at)
                  )
                )
                AND (
                  (
                    (o.outcome='accepted' AND o.reason IS NULL AND o.remote_status IN (200,201,202))
                    AND (r.draft_id=o.draft_id AND r.owner_user_id=o.owner_user_id AND r.executor_sha256=o.executor_sha256)
                  )
                  AND (
                    (r.payload_sha256=o.payload_sha256 AND r.claimed_at=r.reserved_at AND r.handoff_at=o.handoff_at AND r.outcome='unknown')
                    AND (s.user_id=r.owner_user_id AND s.idempotency_key='flaremail:confirmed:'||r.operation_id)
                  )
                )
              )
              AND (
                (
                  (
                    (s.provider='resend' AND s.status='submitted' AND s.attempts=1 AND s.provider_message_id=o.provider_message_id)
                    AND (s.submitted_at=o.observed_at AND s.sent_at IS NULL AND s.delivered_at IS NULL AND s.last_error='')
                  )
                  AND (
                    (s.last_event='real_send_observation' AND s.last_event_at=o.observed_at AND s.created_at=r.claimed_at AND s.updated_at=o.observed_at)
                    AND (x.user_id=r.owner_user_id AND x.idempotency_key=s.idempotency_key AND x.provider='resend')
                  )
                )
                AND (
                  (
                    (x.attempt_number=1 AND x.status='submitted' AND x.provider_message_id=o.provider_message_id)
                    AND (x.completed_at=o.observed_at AND x.error IS NULL AND x.started_at=r.claimed_at AND x.created_at=r.claimed_at)
                  )
                  AND (
                    ((SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=r.draft_id)=1)
                    AND (NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=r.draft_id))
                  )
                )
              )
            ))
  BEGIN SELECT RAISE(ABORT,'real delivery evidence conflict'); END;
-- This small permanent correlation row survives draft consumption and the
-- original 24h creation receipt. No source coordinates, content, recipients,
-- or RFC headers are stored: only three verified source digests when derived.
CREATE TABLE workspace_draft_lineage (
  draft_id TEXT PRIMARY KEY NOT NULL CHECK(length(draft_id)=36),
  owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 256),
  operation_id TEXT NOT NULL UNIQUE CHECK(length(operation_id)=47 AND substr(operation_id,11,1)='.'
    AND substr(operation_id,1,10) NOT GLOB '*[^0-9]*'),
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK(kind IN ('manual','reply','replyAll','forward')),
  source_target_sha256 TEXT,
  source_revision_sha256 TEXT,
  candidate_sha256 TEXT,
  created_at TEXT NOT NULL CHECK(COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',created_at)=created_at,0)),
  CHECK((kind='manual' AND source_target_sha256 IS NULL AND source_revision_sha256 IS NULL AND candidate_sha256 IS NULL)
    OR (kind IN ('reply','replyAll','forward') AND source_target_sha256 IS NOT NULL AND source_revision_sha256 IS NOT NULL
      AND candidate_sha256 IS NOT NULL
      AND length(source_target_sha256)=64 AND source_target_sha256 NOT GLOB '*[^0-9a-f]*'
      AND length(source_revision_sha256)=64 AND source_revision_sha256 NOT GLOB '*[^0-9a-f]*'
      AND length(candidate_sha256)=64 AND candidate_sha256 NOT GLOB '*[^0-9a-f]*'))
);
-- Only the typed creation batch can append its exact freshly committed draft
-- and receipt coordinates. No inference from a legacy stored subject/header.
CREATE TRIGGER draft_lineage_insert BEFORE INSERT ON workspace_draft_lineage
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=56)
    OR EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=NEW.draft_id OR l.operation_id=NEW.operation_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_drafts d JOIN workspace_draft_create_operations c ON c.draft_id=d.id
      WHERE (d.id=NEW.draft_id AND d.user_id=NEW.owner_user_id AND d.deleted_at IS NULL
        AND d.idempotency_key='flaremail:draft:'||d.id AND d.attachment_revision=0)
        AND (c.owner_user_id=d.user_id AND c.operation_id=NEW.operation_id AND c.request_sha256=NEW.request_sha256
          AND c.updated_at=NEW.created_at AND c.body_object_id IS d.body_object_id)
        AND (d.updated_at=NEW.created_at AND d.created_at=NEW.created_at AND d.message_id IS NULL)
        AND ((d.in_reply_to IS NULL AND d."references" IS NULL AND d.thread_key IS NULL)
          OR (NEW.kind IN ('reply','replyAll') AND d.in_reply_to IS NOT NULL AND d."references" IS NOT NULL
            AND d.thread_key IS d."references")))
  BEGIN SELECT RAISE(ABORT,'draft lineage conflict'); END;
CREATE TRIGGER draft_lineage_update BEFORE UPDATE ON workspace_draft_lineage
  BEGIN SELECT RAISE(ABORT,'draft lineage immutable'); END;
CREATE TRIGGER draft_lineage_delete BEFORE DELETE ON workspace_draft_lineage
  BEGIN SELECT RAISE(ABORT,'draft lineage immutable'); END;
-- Preserve editable fields, including explicit recipients, subject/body,
-- attachments, sender and user-selected Reply-To. Only origin/RFC pins and
-- draft identity cannot be changed or reused. Trash/purge/claim may remove
-- the draft; this tiny lineage tombstone remains read-only.
CREATE TRIGGER draft_lineage_no_recreate BEFORE INSERT ON workspace_drafts
  WHEN EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=NEW.id)
    OR (substr(NEW.idempotency_key,1,16)='flaremail:draft:' AND EXISTS(
      SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=substr(NEW.idempotency_key,17)))
  BEGIN SELECT RAISE(ABORT,'draft lineage consumed identity'); END;
CREATE TRIGGER draft_lineage_draft_identity BEFORE UPDATE OF id,user_id,created_at,message_id,in_reply_to,"references",thread_key,idempotency_key ON workspace_drafts
  WHEN (NEW.id IS NOT OLD.id AND EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=NEW.id))
    OR (NEW.idempotency_key IS NOT OLD.idempotency_key AND substr(NEW.idempotency_key,1,16)='flaremail:draft:'
      AND EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=substr(NEW.idempotency_key,17)))
    OR (EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=OLD.id)
      AND (NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
        OR NEW.message_id IS NOT OLD.message_id OR NEW.in_reply_to IS NOT OLD.in_reply_to
        OR NEW."references" IS NOT OLD."references" OR NEW.thread_key IS NOT OLD.thread_key
        OR NEW.idempotency_key IS NOT OLD.idempotency_key))
  BEGIN SELECT RAISE(ABORT,'draft lineage identity immutable'); END;
-- Expired historical receipts may be pruned, but neither their op nor a prior
-- lineage draft UUID becomes fresh create authority.
CREATE TRIGGER draft_lineage_no_receipt_replay BEFORE INSERT ON workspace_draft_create_operations
  WHEN EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.operation_id=NEW.operation_id OR l.draft_id=NEW.draft_id)
  BEGIN SELECT RAISE(ABORT,'draft lineage receipt permanent'); END;
CREATE TRIGGER draft_lineage_receipt_update BEFORE UPDATE ON workspace_draft_create_operations
  WHEN EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.operation_id IN (OLD.operation_id,NEW.operation_id)
    OR l.draft_id IN (OLD.draft_id,NEW.draft_id))
  BEGIN SELECT RAISE(ABORT,'draft lineage receipt immutable'); END;
UPDATE workspace_schema_metadata SET schema_version=56,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
