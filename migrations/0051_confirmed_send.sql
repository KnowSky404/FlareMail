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
