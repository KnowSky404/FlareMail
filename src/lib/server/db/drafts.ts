import type { BodyObjectRow } from './body';
import type { WorkspaceDraftRow } from '$lib/server/workspace/shared';

export async function listDrafts(db: D1Database, userId: string) {
  return db.prepare(`
    SELECT id, to_email, cc, to_json, cc_json, bcc_json, subject, body, is_starred, created_at, updated_at,
      message_id, in_reply_to, "references", thread_key, idempotency_key, body_object_id, attachment_revision,
      sender_address_id, from_name, from_email, reply_to_json
    FROM workspace_drafts WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, created_at DESC
  `).bind(userId).all<WorkspaceDraftRow>();
}

export async function findOwnedDraft(db: D1Database, userId: string, draftId: string, options: { activeOnly?: boolean } = {}) {
  return db.prepare(`
    SELECT id, to_email, cc, to_json, cc_json, bcc_json, subject, body, is_starred, created_at, updated_at,
      message_id, in_reply_to, "references", thread_key, idempotency_key, body_object_id, attachment_revision,
      sender_address_id, from_name, from_email, reply_to_json
    FROM workspace_drafts WHERE user_id = ? AND id = ?${options.activeOnly ? ' AND deleted_at IS NULL' : ''}
  `).bind(userId, draftId).first<WorkspaceDraftRow>();
}

export function insertDraft(db: D1Database, payload: {
  id: string; userId: string; toEmail: string; cc: string; toJson: string; ccJson: string; bccJson: string; subject: string; body: string; bodyObjectId?: string | null; isStarred: number;
  messageId: string | null; inReplyTo: string | null; references: string | null; threadKey: string | null;
  idempotencyKey: string; senderAddressId: string | null; fromName: string; fromEmail: string; replyToJson: string;
  createdAt: string; updatedAt: string;
}) {
  return db.prepare(`
    INSERT INTO workspace_drafts (id, user_id, to_email, cc, to_json, cc_json, bcc_json, subject, body, body_object_id, is_starred, message_id, in_reply_to, "references", thread_key, idempotency_key, sender_address_id, from_name, from_email, reply_to_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(payload.id, payload.userId, payload.toEmail, payload.cc, payload.toJson, payload.ccJson, payload.bccJson, payload.subject, payload.body, payload.bodyObjectId ?? null, payload.isStarred,
    payload.messageId, payload.inReplyTo, payload.references, payload.threadKey, payload.idempotencyKey, payload.senderAddressId, payload.fromName, payload.fromEmail,
    payload.replyToJson, payload.createdAt, payload.updatedAt);
}

// Like the send guard below, a failed predicate aborts the entire D1 batch.
// The CHECK can never create a metadata row. Keep this next to the guarded DML.
export function assertOneDraftChange(db: D1Database) {
  return db.prepare(`
    INSERT INTO workspace_schema_metadata (schema_name, schema_version, updated_at)
    SELECT '__draft_change_guard__', 0, '' WHERE changes() <> 1
  `);
}

export function draftGuardFailed(error: unknown) {
  return error instanceof Error && /CHECK constraint failed: schema_version >= 1/iu.test(error.message);
}

const activeVersion = `user_id = ? AND id = ? AND deleted_at IS NULL
  AND updated_at = ? AND body_object_id IS ? AND attachment_revision = ?
  AND (body_object_id IS NULL OR EXISTS (
    SELECT 1 FROM mail_body_objects b WHERE b.id = workspace_drafts.body_object_id
      AND b.entity_type = 'draft' AND b.entity_id = workspace_drafts.id
      AND b.owner_user_id = workspace_drafts.user_id AND b.state = 'active'
  ))`;

export function assertActiveDraft(db: D1Database, userId: string, draft: WorkspaceDraftRow) {
  return db.prepare(`
    INSERT INTO workspace_schema_metadata (schema_name, schema_version, updated_at)
    SELECT '__draft_version_guard__', 0, ''
    WHERE NOT EXISTS (SELECT 1 FROM workspace_drafts WHERE ${activeVersion})
  `).bind(userId, draft.id, draft.updated_at, draft.body_object_id ?? null, draft.attachment_revision);
}

const exactBody = ` AND (body_object_id IS NULL OR EXISTS (
  SELECT 1 FROM mail_body_objects b WHERE b.id = workspace_drafts.body_object_id
    AND b.r2_key = ? AND b.size_bytes = ? AND b.sha256 = ? AND b.updated_at = ?
))`;

function objectValues(object: BodyObjectRow | null) {
  return [object?.r2_key ?? null, object?.size_bytes ?? null, object?.sha256 ?? null, object?.updated_at ?? null];
}

export function currentDraftMatches(db: D1Database, userId: string, row: WorkspaceDraftRow, object: BodyObjectRow | null) {
  return db.prepare(`SELECT 1 FROM workspace_drafts WHERE ${activeVersion}${exactBody}`)
    .bind(userId, row.id, row.updated_at, row.body_object_id ?? null, row.attachment_revision, ...objectValues(object)).first();
}

export function updateDraftIfVersion(db: D1Database, payload: {
  id: string; userId: string; previous: WorkspaceDraftRow; object: BodyObjectRow | null; toEmail: string; cc: string; toJson: string; ccJson: string; bccJson: string; subject: string; body: string; bodyObjectId?: string | null;
  isStarred: number; messageId: string | null; inReplyTo: string | null; references: string | null; threadKey: string | null;
  idempotencyKey: string; senderAddressId: string | null; fromName: string; fromEmail: string; replyToJson: string; updatedAt: string;
}) {
  return db.prepare(`
    UPDATE workspace_drafts SET to_email = ?, cc = ?, to_json = ?, cc_json = ?, bcc_json = ?, subject = ?, body = ?, body_object_id = ?, is_starred = ?, message_id = ?,
      in_reply_to = ?, "references" = ?, thread_key = ?, idempotency_key = ?, sender_address_id = ?, from_name = ?, from_email = ?, reply_to_json = ?, updated_at = ?
    WHERE ${activeVersion}${exactBody}
  `).bind(payload.toEmail, payload.cc, payload.toJson, payload.ccJson, payload.bccJson, payload.subject, payload.body, payload.bodyObjectId ?? null, payload.isStarred, payload.messageId,
    payload.inReplyTo, payload.references, payload.threadKey, payload.idempotencyKey, payload.senderAddressId, payload.fromName, payload.fromEmail, payload.replyToJson, payload.updatedAt,
    payload.userId, payload.id, payload.previous.updated_at, payload.previous.body_object_id ?? null, payload.previous.attachment_revision,
    ...objectValues(payload.object));
}

// Keep server versions strictly increasing even when edits share a millisecond.
export const advanceDraftTime = `max(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))`;

export function updateDraftStarred(db: D1Database, userId: string, draftId: string, starred: boolean, timestamp: string) {
  return db.prepare(`UPDATE workspace_drafts SET is_starred = ?, updated_at = ${advanceDraftTime} WHERE user_id = ? AND id = ? AND deleted_at IS NULL`)
    .bind(starred ? 1 : 0, timestamp, userId, draftId);
}

export function deleteDraft(db: D1Database, userId: string, draftId: string) {
  return db.prepare(`DELETE FROM workspace_drafts WHERE user_id = ? AND id = ?`).bind(userId, draftId);
}

/**
 * Turn a stale attachment revision into a CHECK failure so a D1 batch rolls
 * back instead of committing a sent message without its attachments. Version
 * zero is intentionally invalid (`schema_version >= 1`) and the INSERT is a
 * no-op when the owned draft still has the expected revision.
 */
export function assertDraftAttachmentRevision(db: D1Database, userId: string, draftId: string, expectedRevision: number) {
  return db.prepare(`
    INSERT INTO workspace_schema_metadata (schema_name, schema_version, updated_at)
    SELECT '__draft_attachment_revision_guard__', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE NOT EXISTS (
      SELECT 1 FROM workspace_drafts
      WHERE id = ? AND user_id = ? AND attachment_revision = ?
    )
  `).bind(draftId, userId, expectedRevision);
}

export async function findDraftAttachmentRevision(db: D1Database, userId: string, draftId: string) {
  return db.prepare(`
    SELECT attachment_revision FROM workspace_drafts WHERE user_id = ? AND id = ?
  `).bind(userId, draftId).first<{ attachment_revision: number }>();
}
