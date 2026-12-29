-- Append-only durable, typed draft origin. Existing draft/receipt data is not
-- backfilled or reclassified. Marker 56 is source-only; the real submission
-- and evidence routes remain closed until the independently reviewed gate.
INSERT INTO workspace_schema_metadata(schema_name,schema_version,updated_at)
  SELECT '__draft_lineage_schema_guard__',0,'' WHERE NOT EXISTS (
    SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=55);
-- Carry the exact Workerd-compatible evidence insert guard to marker 56.
-- Its route is not enabled by this migration or this source tranche.
DROP TRIGGER real_delivery_evidence_insert_v55;
CREATE TRIGGER real_delivery_evidence_insert_v56 BEFORE INSERT ON workspace_real_send_delivery_evidence
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=56)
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
-- This small permanent correlation row survives draft consumption and the
-- original 24h creation receipt. No source coordinates, content, recipients,
-- or RFC headers are stored: only three verified source digests when derived.
CREATE TABLE workspace_draft_lineage (
  draft_id TEXT PRIMARY KEY NOT NULL CHECK(length(draft_id)=36),
  owner_user_id TEXT NOT NULL CHECK(length(owner_user_id) BETWEEN 1 AND 256),
  operation_id TEXT NOT NULL UNIQUE CHECK(length(operation_id)=47 AND substr(operation_id,11,1)='.'
    AND substr(operation_id,1,10) NOT GLOB '*[^0-9]*'),
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK(kind IN ('manual','reply','replyAll','forward')),
  source_target_sha256 TEXT,
  source_revision_sha256 TEXT,
  candidate_sha256 TEXT,
  created_at TEXT NOT NULL CHECK(COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',created_at)=created_at,0)),
  CHECK((kind='manual' AND source_target_sha256 IS NULL AND source_revision_sha256 IS NULL AND candidate_sha256 IS NULL)
    OR (kind IN ('reply','replyAll','forward') AND source_target_sha256 IS NOT NULL AND source_revision_sha256 IS NOT NULL
      AND candidate_sha256 IS NOT NULL
      AND length(source_target_sha256)=64 AND source_target_sha256 NOT GLOB '*[^0-9a-f]*'
      AND length(source_revision_sha256)=64 AND source_revision_sha256 NOT GLOB '*[^0-9a-f]*'
      AND length(candidate_sha256)=64 AND candidate_sha256 NOT GLOB '*[^0-9a-f]*'))
);
-- Only the typed creation batch can append its exact freshly committed draft
-- and receipt coordinates. No inference from a legacy stored subject/header.
CREATE TRIGGER draft_lineage_insert BEFORE INSERT ON workspace_draft_lineage
  WHEN NOT EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=56)
    OR EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=NEW.draft_id OR l.operation_id=NEW.operation_id)
    OR NOT EXISTS(SELECT 1 FROM workspace_drafts d JOIN workspace_draft_create_operations c ON c.draft_id=d.id
      WHERE (d.id=NEW.draft_id AND d.user_id=NEW.owner_user_id AND d.deleted_at IS NULL
        AND d.idempotency_key='flaremail:draft:'||d.id AND d.attachment_revision=0)
        AND (c.owner_user_id=d.user_id AND c.operation_id=NEW.operation_id AND c.request_sha256=NEW.request_sha256
          AND c.updated_at=NEW.created_at AND c.body_object_id IS d.body_object_id)
        AND (d.updated_at=NEW.created_at AND d.created_at=NEW.created_at AND d.message_id IS NULL)
        AND ((d.in_reply_to IS NULL AND d."references" IS NULL AND d.thread_key IS NULL)
          OR (NEW.kind IN ('reply','replyAll') AND d.in_reply_to IS NOT NULL AND d."references" IS NOT NULL
            AND d.thread_key IS d."references")))
  BEGIN SELECT RAISE(ABORT,'draft lineage conflict'); END;
CREATE TRIGGER draft_lineage_update BEFORE UPDATE ON workspace_draft_lineage
  BEGIN SELECT RAISE(ABORT,'draft lineage immutable'); END;
CREATE TRIGGER draft_lineage_delete BEFORE DELETE ON workspace_draft_lineage
  BEGIN SELECT RAISE(ABORT,'draft lineage immutable'); END;
-- Preserve editable fields, including explicit recipients, subject/body,
-- attachments, sender and user-selected Reply-To. Only origin/RFC pins and
-- draft identity cannot be changed or reused. Trash/purge/claim may remove
-- the draft; this tiny lineage tombstone remains read-only.
CREATE TRIGGER draft_lineage_no_recreate BEFORE INSERT ON workspace_drafts
  WHEN EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=NEW.id)
    OR (substr(NEW.idempotency_key,1,16)='flaremail:draft:' AND EXISTS(
      SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=substr(NEW.idempotency_key,17)))
  BEGIN SELECT RAISE(ABORT,'draft lineage consumed identity'); END;
CREATE TRIGGER draft_lineage_draft_identity BEFORE UPDATE OF id,user_id,created_at,message_id,in_reply_to,"references",thread_key,idempotency_key ON workspace_drafts
  WHEN (NEW.id IS NOT OLD.id AND EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=NEW.id))
    OR (NEW.idempotency_key IS NOT OLD.idempotency_key AND substr(NEW.idempotency_key,1,16)='flaremail:draft:'
      AND EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=substr(NEW.idempotency_key,17)))
    OR (EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.draft_id=OLD.id)
      AND (NEW.id IS NOT OLD.id OR NEW.user_id IS NOT OLD.user_id OR NEW.created_at IS NOT OLD.created_at
        OR NEW.message_id IS NOT OLD.message_id OR NEW.in_reply_to IS NOT OLD.in_reply_to
        OR NEW."references" IS NOT OLD."references" OR NEW.thread_key IS NOT OLD.thread_key
        OR NEW.idempotency_key IS NOT OLD.idempotency_key))
  BEGIN SELECT RAISE(ABORT,'draft lineage identity immutable'); END;
-- Expired historical receipts may be pruned, but neither their op nor a prior
-- lineage draft UUID becomes fresh create authority.
CREATE TRIGGER draft_lineage_no_receipt_replay BEFORE INSERT ON workspace_draft_create_operations
  WHEN EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.operation_id=NEW.operation_id OR l.draft_id=NEW.draft_id)
  BEGIN SELECT RAISE(ABORT,'draft lineage receipt permanent'); END;
CREATE TRIGGER draft_lineage_receipt_update BEFORE UPDATE ON workspace_draft_create_operations
  WHEN EXISTS(SELECT 1 FROM workspace_draft_lineage l WHERE l.operation_id IN (OLD.operation_id,NEW.operation_id)
    OR l.draft_id IN (OLD.draft_id,NEW.draft_id))
  BEGIN SELECT RAISE(ABORT,'draft lineage receipt immutable'); END;
UPDATE workspace_schema_metadata SET schema_version=56,
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE schema_name='flaremail';
