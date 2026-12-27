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
