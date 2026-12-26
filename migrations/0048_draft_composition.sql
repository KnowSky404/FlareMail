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
