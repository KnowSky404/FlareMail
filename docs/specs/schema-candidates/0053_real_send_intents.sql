-- STAGED DESIGN ONLY. Not a normal migration or production deployment input.
-- Run only in an isolated schema-52 fixture until all runtime/schema gates
-- and real-send integration are separately implemented and approved.
INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
  SELECT '__real_schema_guard__',0,'' WHERE NOT EXISTS (
    SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=52);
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
-- The staged outcome can only be unknown. Initial claim may insert exactly
-- one submitting status and attempt. Freeze all later writes (including
-- implicit REPLACE via every PK/unique index) until reviewed terminal handling.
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
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id IN (OLD.message_id,NEW.message_id)
    OR NEW.idempotency_key='flaremail:confirmed:'||r.operation_id)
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
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_attempt_identity BEFORE UPDATE ON workspace_delivery_attempts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id IN (OLD.message_id,NEW.message_id)
    OR NEW.idempotency_key='flaremail:confirmed:'||r.operation_id)
    OR EXISTS(SELECT 1 FROM workspace_delivery_attempts x JOIN workspace_real_send_intents r ON r.draft_id=x.message_id
      WHERE x.id IS NOT OLD.id AND (x.id=NEW.id OR x.message_id=NEW.message_id))
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
CREATE TRIGGER real_send_single_attempt_delete BEFORE DELETE ON workspace_delivery_attempts
  WHEN EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id=OLD.message_id)
  BEGIN SELECT RAISE(ABORT,'real send lookup-only'); END;
UPDATE workspace_schema_metadata SET schema_version=53,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
