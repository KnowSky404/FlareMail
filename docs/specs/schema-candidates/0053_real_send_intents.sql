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
