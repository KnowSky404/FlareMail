-- Append-only schema 54. The submission outcome and one-attempt guards in
-- 0053 remain byte-for-byte unchanged. A delivery notification is separate
-- evidence, never authority to update submission status or send another mail.
INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
  SELECT '__real_delivery_schema_guard__',0,'' WHERE NOT EXISTS (
    SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=53);
CREATE TABLE workspace_real_send_delivery_evidence (
  operation_id TEXT PRIMARY KEY NOT NULL,
  draft_id TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL UNIQUE,
  executor_sha256 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  handoff_at TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  svix_id TEXT NOT NULL UNIQUE CHECK(length(svix_id) BETWEEN 5 AND 128
    AND substr(svix_id,1,4)='msg_' AND substr(svix_id,5) NOT GLOB '*[^A-Za-z0-9_-]*'),
  event_type TEXT NOT NULL CHECK(event_type='email.delivered'),
  event_created_at TEXT NOT NULL CHECK(COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',event_created_at)=event_created_at,0)),
  event_body_sha256 TEXT NOT NULL CHECK(length(event_body_sha256)=64 AND event_body_sha256 NOT GLOB '*[^0-9a-f]*'),
  observed_at TEXT NOT NULL CHECK(COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',observed_at)=observed_at,0)
    AND julianday(observed_at)>=julianday(accepted_at)
    AND julianday(event_created_at)>=julianday(handoff_at)-5.0/1440
    AND julianday(event_created_at)<=julianday(observed_at)+5.0/1440)
);
-- The first observed delivery event can correspond to one recipient, not
-- every recipient. Each exact accepted provider operation receives at most
-- one immutable evidence row; no recipient, body, headers or payload stored.
CREATE TRIGGER real_delivery_evidence_insert BEFORE INSERT ON workspace_real_send_delivery_evidence
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=54)
    OR EXISTS(SELECT 1 FROM workspace_real_send_delivery_evidence e WHERE e.operation_id=NEW.operation_id
      OR e.draft_id=NEW.draft_id OR e.provider_message_id=NEW.provider_message_id OR e.svix_id=NEW.svix_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      JOIN workspace_delivery_statuses s ON s.message_id=r.draft_id
      JOIN workspace_delivery_attempts x ON x.message_id=r.draft_id
      WHERE o.operation_id=NEW.operation_id AND o.draft_id=NEW.draft_id AND o.owner_user_id=NEW.owner_user_id
        AND o.provider_message_id=NEW.provider_message_id AND o.executor_sha256=NEW.executor_sha256
        AND o.payload_sha256=NEW.payload_sha256 AND o.handoff_at=NEW.handoff_at AND o.observed_at=NEW.accepted_at
        AND o.outcome='accepted' AND o.reason IS NULL AND o.remote_status IN (200,201,202)
        AND r.draft_id=o.draft_id AND r.owner_user_id=o.owner_user_id AND r.executor_sha256=o.executor_sha256
        AND r.payload_sha256=o.payload_sha256 AND r.claimed_at=r.reserved_at AND r.handoff_at=o.handoff_at AND r.outcome='unknown'
        AND s.user_id=r.owner_user_id AND s.idempotency_key='flaremail:confirmed:'||r.operation_id
        AND s.provider='resend' AND s.status='submitted' AND s.attempts=1 AND s.provider_message_id=o.provider_message_id
        AND s.submitted_at=o.observed_at AND s.sent_at IS NULL AND s.delivered_at IS NULL AND s.last_error=''
        AND s.last_event='real_send_observation' AND s.last_event_at=o.observed_at AND s.created_at=r.claimed_at AND s.updated_at=o.observed_at
        AND x.user_id=r.owner_user_id AND x.idempotency_key=s.idempotency_key AND x.provider='resend'
        AND x.attempt_number=1 AND x.status='submitted' AND x.provider_message_id=o.provider_message_id
        AND x.completed_at=o.observed_at AND x.error IS NULL AND x.started_at=r.claimed_at AND x.created_at=r.claimed_at
        AND (SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=r.draft_id)=1
        AND NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=r.draft_id))
  BEGIN SELECT RAISE(ABORT,'real delivery evidence conflict'); END;
CREATE TRIGGER real_delivery_evidence_update BEFORE UPDATE ON workspace_real_send_delivery_evidence
  BEGIN SELECT RAISE(ABORT,'real delivery evidence immutable'); END;
CREATE TRIGGER real_delivery_evidence_delete BEFORE DELETE ON workspace_real_send_delivery_evidence
  BEGIN SELECT RAISE(ABORT,'real delivery evidence immutable'); END;
UPDATE workspace_schema_metadata SET schema_version=54,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
