-- Append-only Workerd/D1 expression-depth correction. 0054's exact BEFORE
-- INSERT predicate is semantically preserved; only its 15 line groups are
-- arranged as a balanced Boolean tree, and the version guard moves to 55.
-- A distinct insert trigger name makes a marker-only upgrade insufficient.
-- Existing evidence rows and both immutable update/delete guards remain.
INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
  SELECT '__real_delivery_depth_guard__',0,'' WHERE NOT EXISTS (
    SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=54);
DROP TRIGGER real_delivery_evidence_insert;
CREATE TRIGGER real_delivery_evidence_insert_v55 BEFORE INSERT ON workspace_real_send_delivery_evidence
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=55)
    OR EXISTS(SELECT 1 FROM workspace_real_send_delivery_evidence e WHERE e.operation_id=NEW.operation_id
      OR e.draft_id=NEW.draft_id OR e.provider_message_id=NEW.provider_message_id OR e.svix_id=NEW.svix_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_real_send_results o JOIN workspace_real_send_intents r ON r.operation_id=o.operation_id
      JOIN workspace_delivery_statuses s ON s.message_id=r.draft_id
      JOIN workspace_delivery_attempts x ON x.message_id=r.draft_id
      WHERE (
              (
                (
                  (o.operation_id=NEW.operation_id AND o.draft_id=NEW.draft_id AND o.owner_user_id=NEW.owner_user_id)
                  AND (
                    (o.provider_message_id=NEW.provider_message_id AND o.executor_sha256=NEW.executor_sha256)
                    AND (o.payload_sha256=NEW.payload_sha256 AND o.handoff_at=NEW.handoff_at AND o.observed_at=NEW.accepted_at)
                  )
                )
                AND (
                  (
                    (o.outcome='accepted' AND o.reason IS NULL AND o.remote_status IN (200,201,202))
                    AND (r.draft_id=o.draft_id AND r.owner_user_id=o.owner_user_id AND r.executor_sha256=o.executor_sha256)
                  )
                  AND (
                    (r.payload_sha256=o.payload_sha256 AND r.claimed_at=r.reserved_at AND r.handoff_at=o.handoff_at AND r.outcome='unknown')
                    AND (s.user_id=r.owner_user_id AND s.idempotency_key='flaremail:confirmed:'||r.operation_id)
                  )
                )
              )
              AND (
                (
                  (
                    (s.provider='resend' AND s.status='submitted' AND s.attempts=1 AND s.provider_message_id=o.provider_message_id)
                    AND (s.submitted_at=o.observed_at AND s.sent_at IS NULL AND s.delivered_at IS NULL AND s.last_error='')
                  )
                  AND (
                    (s.last_event='real_send_observation' AND s.last_event_at=o.observed_at AND s.created_at=r.claimed_at AND s.updated_at=o.observed_at)
                    AND (x.user_id=r.owner_user_id AND x.idempotency_key=s.idempotency_key AND x.provider='resend')
                  )
                )
                AND (
                  (
                    (x.attempt_number=1 AND x.status='submitted' AND x.provider_message_id=o.provider_message_id)
                    AND (x.completed_at=o.observed_at AND x.error IS NULL AND x.started_at=r.claimed_at AND x.created_at=r.claimed_at)
                  )
                  AND (
                    ((SELECT count(*) FROM workspace_delivery_attempts WHERE message_id=r.draft_id)=1)
                    AND (NOT EXISTS(SELECT 1 FROM workspace_outbound_receipts WHERE message_id=r.draft_id))
                  )
                )
              )
            ))
  BEGIN SELECT RAISE(ABORT,'real delivery evidence conflict'); END;
UPDATE workspace_schema_metadata SET schema_version=55,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
