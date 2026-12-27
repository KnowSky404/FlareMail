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
