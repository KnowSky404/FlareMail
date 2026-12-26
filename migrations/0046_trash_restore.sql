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
