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
