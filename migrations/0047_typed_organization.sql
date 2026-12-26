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
