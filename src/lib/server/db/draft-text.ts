import { assertOneDraftChange } from './drafts';
import type { PreparedBodyObject } from '$lib/server/body';

export type TextSnapshot = {
  id: string; user_id: string; updated_at: string; created_at: string;
  subject: string; body: string; body_object_id: string | null; attachment_revision: number;
  sender_address_id: string | null; from_name: string; from_email: string;
  domain_id: string | null; domain_name: string | null; address_time: string | null;
  display_name: string | null; local_part: string | null; email: string | null;
  r2_key: string | null; size_bytes: number | null; sha256: string | null; object_time: string | null;
};

export type TextReceipt = {
  operation_id: string; owner_user_id: string; draft_id: string; request_sha256: string;
  updated_at: string; body_object_id: string | null; attachment_revision: number; expires_at: number;
};

// Keep the read and final CAS on the same projection. No recipient, thread,
// signature, delivery key or other hidden field needs to cross this boundary.
const snapshot = `SELECT d.id, d.user_id, d.updated_at, d.created_at,
    d.subject, d.body, d.body_object_id, d.attachment_revision,
    d.sender_address_id, d.from_name, d.from_email,
    a.domain_id, m.domain_name, a.updated_at AS address_time, a.display_name, a.local_part, a.email,
    b.r2_key, b.size_bytes, b.sha256, b.updated_at AS object_time
  FROM workspace_drafts d
  JOIN workspace_owner o ON o.singleton = 1 AND o.user_id = d.user_id
  LEFT JOIN mail_addresses a ON a.id = d.sender_address_id AND a.owner_user_id = d.user_id
  LEFT JOIN mail_domains m ON m.id = a.domain_id AND m.owner_user_id = d.user_id
  LEFT JOIN mail_body_objects b ON b.id = d.body_object_id AND b.owner_user_id = d.user_id
    AND b.entity_type = 'draft' AND b.entity_id = d.id AND b.state = 'active'
  WHERE d.user_id = ? AND d.id = ? AND d.deleted_at IS NULL
    AND (d.body_object_id IS NULL OR (b.id IS NOT NULL AND b.html_bytes = 0))
    AND (d.sender_address_id IS NULL OR (a.lifecycle_status = 'active' AND a.deleted_at IS NULL
      AND m.enabled = 1 AND a.email COLLATE BINARY = d.from_email
      AND coalesce(nullif(a.display_name, ''), a.local_part) = d.from_name))`;

export function textSnapshot(db: D1Database, owner: string, id: string) {
  return db.prepare(snapshot).bind(owner, id).first<TextSnapshot>();
}

// Fixed identifiers, never request input. Avoid NOCASE inherited from email/domain columns.
const fields = ['id', 'user_id', 'updated_at', 'created_at', 'subject', 'body', 'body_object_id',
  'attachment_revision', 'sender_address_id', 'from_name', 'from_email', 'domain_id', 'domain_name',
  'address_time', 'display_name', 'local_part', 'email', 'r2_key', 'size_bytes', 'sha256', 'object_time'] as const;
export function snapshotValues(row: TextSnapshot) {
  return fields.map((key) => row[key]);
}

const matches = `EXISTS (SELECT 1 FROM (${snapshot}) observed WHERE
  ${fields.map(key => `observed.${key} COLLATE BINARY IS ?`).join(' AND ')})`;
const clock = "CAST(strftime('%s', 'now') AS INTEGER)";
const eligible = `? > ${clock}
  AND NOT EXISTS (SELECT 1 FROM workspace_draft_text_operations WHERE operation_id = ?)
  AND NOT EXISTS (SELECT 1 FROM workspace_draft_text_operations
    WHERE owner_user_id = ? AND expires_at > ${clock} LIMIT 1 OFFSET 1023)`;
const currentOwner = 'EXISTS (SELECT 1 FROM workspace_owner WHERE singleton = 1 AND user_id = d.user_id)';

export function textOperation(db: D1Database, owner: string, id: string, operation: string) {
  return db.prepare(`SELECT r.* FROM workspace_draft_text_operations r JOIN workspace_drafts d
    ON d.id = r.draft_id AND d.user_id = r.owner_user_id
    WHERE r.operation_id = ? AND r.owner_user_id = ? AND r.draft_id = ?
      AND d.deleted_at IS NULL AND ${currentOwner} AND r.expires_at > ${clock}`).bind(operation, owner, id);
}

// Reserve a unique, initially unreachable object before uploading. A crash or
// ambiguous write leaves it eligible for normal maintenance after the grace period.
export function reserveTextBody(db: D1Database, row: TextSnapshot, object: PreparedBodyObject, time: string, cleanup: string, expiry: number, operation: string) {
  return db.prepare(`INSERT INTO mail_body_objects
    (id, owner_user_id, entity_type, entity_id, r2_key, size_bytes, sha256, text_bytes, html_bytes,
     state, created_at, updated_at, delete_after)
    SELECT ?, ?, 'draft', ?, ?, ?, ?, ?, 0, 'delete_pending', ?, ?, ? WHERE ${matches} AND ${eligible}`)
    .bind(object.id, row.user_id, row.id, object.key, object.sizeBytes, object.sha256, object.textBytes,
      time, time, cleanup, row.user_id, row.id, ...snapshotValues(row), expiry, operation, row.user_id).run();
}

export function textCommit(db: D1Database, row: TextSnapshot, receipt: TextReceipt,
  subject: string, body: string, staged: PreparedBodyObject | null, cleanup: string) {
  const { user_id: owner, id } = row;
  const { operation_id: operation, updated_at: time, expires_at: expiry } = receipt;
  const batch = [
    db.prepare(`DELETE FROM workspace_draft_text_operations WHERE operation_id IN (
      SELECT operation_id FROM workspace_draft_text_operations WHERE expires_at <= ${clock}
      ORDER BY expires_at LIMIT 16)`),
    db.prepare(`UPDATE workspace_drafts SET subject = ?, body = ?, body_object_id = ?, updated_at = ?
      WHERE user_id = ? AND id = ? AND ${matches}
        AND ${eligible}`)
      .bind(subject, body, receipt.body_object_id, time, owner, id, owner, id, ...snapshotValues(row), expiry, operation, owner),
    assertOneDraftChange(db)
  ];
  if (staged) batch.push(
    db.prepare(`UPDATE mail_body_objects SET state = 'active', delete_after = NULL, updated_at = ?
      WHERE owner_user_id = ? AND entity_type = 'draft' AND entity_id = ? AND id = ?
        AND state = 'delete_pending' AND r2_key = ? AND sha256 = ? AND size_bytes = ?
        AND text_bytes = ? AND html_bytes = 0 AND delete_after = ? AND datetime(delete_after) > datetime('now')`)
      .bind(time, owner, id, staged.id, staged.key, staged.sha256, staged.sizeBytes, staged.textBytes, cleanup),
    assertOneDraftChange(db)
  );
  if (row.body_object_id && row.body_object_id !== receipt.body_object_id) batch.push(
    db.prepare(`UPDATE mail_body_objects SET state = 'delete_pending', delete_after = ?, updated_at = ?
      WHERE owner_user_id = ? AND entity_type = 'draft' AND entity_id = ? AND id = ?
        AND state = 'active' AND r2_key = ? AND sha256 = ? AND updated_at = ?`)
      .bind(cleanup, time, owner, id, row.body_object_id, row.r2_key, row.sha256, row.object_time),
    assertOneDraftChange(db)
  );
  batch.push(
    db.prepare(`INSERT INTO workspace_draft_text_operations
      (operation_id, owner_user_id, draft_id, request_sha256, updated_at, body_object_id, attachment_revision, expires_at)
      SELECT ?, user_id, id, ?, updated_at, body_object_id, attachment_revision, ?
      FROM workspace_drafts WHERE user_id = ? AND id = ? AND deleted_at IS NULL
        AND updated_at = ? AND body_object_id IS ? AND attachment_revision = ? AND subject = ? AND body = ?`)
      .bind(operation, receipt.request_sha256, expiry, owner, id, time, receipt.body_object_id,
        receipt.attachment_revision, subject, body),
    assertOneDraftChange(db),
    textOperation(db, owner, id, operation)
  );
  return batch;
}
