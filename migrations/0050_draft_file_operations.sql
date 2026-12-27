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
