import { draftLineageStorage } from './draft-lineage';
// Real observations and historic receipts share the exact prior immutable ledger.
export const realStorage=`EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (53,54,55,56))
  AND (SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN
    ('workspace_real_send_intents','workspace_send_clock','workspace_confirmed_sends',
    'workspace_composition_operations','workspace_draft_generations','workspace_real_send_results'))=6
  AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN
    ('real_send_no_recreate','real_send_no_rename_to_consumed','real_send_no_replace','real_send_no_delete',
    'real_send_one_handoff','real_send_single_attempt','real_send_attempt_identity','real_send_single_attempt_delete',
    'real_send_single_status_insert','real_send_single_status','real_send_single_status_delete',
    'real_send_reserved_draft_update','real_send_reserved_draft_delete','real_send_reserved_file_insert','real_send_reserved_file_update',
    'real_send_reserved_file_delete','real_send_reserved_body_insert','real_send_reserved_body_update','real_send_reserved_body_delete',
    'confirmed_no_recreate','confirmed_addresses_insert','confirmed_addresses_update','confirmed_addresses_delete',
    'confirmed_domains_insert','confirmed_domains_update','confirmed_domains_delete',
    'composition_draft_insert','composition_draft_update','composition_draft_delete',
    'composition_attachment_insert','composition_attachment_update','composition_attachment_delete',
    'real_send_result_insert','real_send_result_update','real_send_result_delete','real_send_result_project',
    'real_send_legacy_receipt_insert','real_send_legacy_receipt_update','real_send_legacy_receipt_delete'))=39
  AND EXISTS(SELECT 1 FROM workspace_send_clock WHERE singleton=1)`;

// Both old and corrected ledger schemas retain the same immutability guards.
// Exactly one insert trigger must exist, never both old and corrected.
const evidenceLedger=`${realStorage}
  AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_real_send_delivery_evidence')
  AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN
    ('real_delivery_evidence_insert','real_delivery_evidence_insert_v55','real_delivery_evidence_insert_v56'))=1
  AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN
    ('real_delivery_evidence_update','real_delivery_evidence_delete'))=2`;

// Safe typed/readiness paths recognize historical 54 and corrected 55/56, with
// the marker-specific insert trigger. No old schema authorizes new submission.
export const historicalRealDeliveryStorage=`${evidenceLedger} AND EXISTS(SELECT 1 FROM workspace_schema_metadata m
    WHERE m.schema_name='flaremail' AND m.schema_version IN (54,55,56)
    AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=CASE m.schema_version
      WHEN 54 THEN 'real_delivery_evidence_insert' WHEN 55 THEN 'real_delivery_evidence_insert_v55'
      ELSE 'real_delivery_evidence_insert_v56' END))`;

// Delivery notifications and scoped lookup remain available for historical
// accepted operations on 55, and the corrected marker-specific 56 ledger.
// The distinct new-submission lane requires 56 plus its immutable lineage.
export const realDeliveryStorage=`${evidenceLedger}
  AND EXISTS(SELECT 1 FROM workspace_schema_metadata m WHERE m.schema_name='flaremail' AND m.schema_version IN (55,56)
    AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=CASE m.schema_version
      WHEN 55 THEN 'real_delivery_evidence_insert_v55' ELSE 'real_delivery_evidence_insert_v56' END))`;
export const realSubmissionStorage=`(${evidenceLedger})
  AND EXISTS(SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=56)
  AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='real_delivery_evidence_insert_v56')
  AND (${draftLineageStorage})`;
