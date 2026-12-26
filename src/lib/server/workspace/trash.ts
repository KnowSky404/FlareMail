import { advanceDraftTime, assertOneDraftChange as assertOneChange, draftGuardFailed as changeGuardFailed } from '$lib/server/db/drafts';
import type { SqlWritePredicate } from '$lib/server/db/write-predicate';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { decodeListCursor, encodeListCursor } from './list-cursor';
import { ApiError } from '$lib/server/http/api';
import { mapDraftRow, mapInboundRow, mapWorkspaceMessageRow, type WorkspaceContext, type WorkspaceDraftRow, type WorkspaceInboundRow, type WorkspaceMessageRow } from '$lib/server/workspace/shared';
import type { MailMessage } from '$lib/domain/mail';
import { getMailboxMetrics } from '$lib/server/db/mailbox';
import { createCleanupEnqueueStatement, drainCleanupQueue } from '$lib/server/workspace/r2-cleanup';

type TrashKind = 'workspace' | 'draft' | 'inbound';
type Generation = { trash_revision: string | null };
type TrashRow = {
  generation: string | null;
  id: string;
  kind: TrashKind;
  deletedAt: string;
  message: MailMessage;
  r2Keys: Array<{ key: string; sourceId: string }>;
};

const inboundId = (id: string) => id.startsWith('email:') ? id.slice(6) : null;
const placeholders = (values: string[]) => values.map(() => '?').join(', ');

function requireD1(env: CloudflareEnv | undefined, session: WorkspaceContext) {
  if (!env?.DB || session.storage !== 'd1') throw new ApiError(503, 'WORKSPACE_UNAVAILABLE', '工作区存储暂不可用。');
  return env.DB;
}

// Schemas 42–45 have no generation. Keep the old reads available during rollout.
async function generationColumn(db: D1Database) {
  return await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_trash_restore_operations'").first()
    ? 'trash_revision' : null;
}

function changed(): never {
  throw new ApiError(409, 'TRASH_ITEM_NOT_TRASHED', '邮件已移出本次确认的回收站状态。', undefined, undefined, false);
}

async function findTrashRow(db: D1Database, userId: string, id: string, includeActive = false): Promise<TrashRow | null> {
  const generation = await generationColumn(db);
  const emailId = inboundId(id);
  if (emailId !== null) {
    if (!emailId || inboundId(emailId) !== null || await db.prepare(
      'SELECT 1 FROM workspace_messages WHERE user_id=? AND id=? UNION ALL SELECT 1 FROM workspace_drafts WHERE user_id=? AND id=?'
    ).bind(userId,id,userId,id).first()) changed();
    const row = await db.prepare(`
      SELECT ${generation ? "coalesce(s.trash_revision,'')" : 'NULL'} AS trash_revision, e.id AS email_id, e."from", e."to", e.subject, e."timestamp", e.snippet,
        e.inbox_category_v2, e.ai_inbox_category, e.message_id, e.in_reply_to, e."references", e.thread_key, '' AS text_body, s.archived_at,
        s.deleted_at, COALESCE(s.is_read, 0) AS is_read, COALESCE(s.is_starred, 0) AS is_starred,
        e.raw_key, e.body_object_id
      FROM email_messages AS e
      LEFT JOIN workspace_email_states AS s ON s.user_id = ? AND s.email_message_id = e.id
      WHERE e.id = ? AND e.owner_user_id = ? ${includeActive ? '' : 'AND s.deleted_at IS NOT NULL'}
    `).bind(userId, emailId, userId).first<Generation & WorkspaceInboundRow & { deleted_at: string | null; raw_key: string; body_object_id: string | null }>();
    if (!row || (!includeActive && !row.deleted_at)) return null;
    const message = mapInboundRow(row, { name: '', role: '', email: row.to, company: '', location: '', timezone: '', forwardingEnabled: false, signature: '' });
    return { generation: row.trash_revision, id, kind: 'inbound', deletedAt: row.deleted_at ?? '', message, r2Keys: row.raw_key ? [{ key: row.raw_key, sourceId: emailId }] : [] };
  }

  if (await db.prepare(`SELECT 1 FROM workspace_messages m JOIN workspace_drafts d ON d.user_id=m.user_id AND d.id=m.id
    WHERE m.user_id=? AND m.id=?`).bind(userId,id).first()) changed();
  const workspace = await db.prepare(`
    SELECT ${generation ?? 'NULL'} AS trash_revision, id, folder, from_name, from_email, to_name, to_email, to_json, subject, preview, '' AS body,
      sent_at, labels_json, is_read, is_starred, message_id, in_reply_to, "references", thread_key,
      cc, cc_json, bcc_json, idempotency_key, archived_at, body_object_id, deleted_at, inbox_category_v2, ai_inbox_category
    FROM workspace_messages WHERE user_id = ? AND id = ? ${includeActive ? '' : 'AND deleted_at IS NOT NULL'}
  `).bind(userId, id).first<Generation & WorkspaceMessageRow>();
  if (workspace) {
    if (!workspace.deleted_at && !includeActive) return null;
    return { generation: workspace.trash_revision, id, kind: 'workspace', deletedAt: workspace.deleted_at ?? '', message: mapWorkspaceMessageRow(workspace), r2Keys: [] };
  }

  const draft = await db.prepare(`
    SELECT ${generation ?? 'NULL'} AS trash_revision, id, to_email, cc, to_json, cc_json, bcc_json, subject, '' AS body, is_starred,
      created_at, updated_at, message_id, in_reply_to, "references", thread_key, idempotency_key,
      body_object_id, deleted_at
    FROM workspace_drafts WHERE user_id = ? AND id = ? ${includeActive ? '' : 'AND deleted_at IS NOT NULL'}
  `).bind(userId, id).first<Generation & WorkspaceDraftRow>();
  if (draft) {
    if (!draft.deleted_at && !includeActive) return null;
    return { generation: draft.trash_revision, id, kind: 'draft', deletedAt: draft.deleted_at ?? '', message: mapDraftRow(draft, { name: '', role: '', email: draft.to_email, company: '', location: '', timezone: '', forwardingEnabled: false, signature: '' }), r2Keys: [] };
  }
  return null;
}

const attachmentKind = { inbound: 'inbound', workspace: 'message', draft: 'draft' };
const bodyKind = { inbound: 'email_message', workspace: 'workspace_message', draft: 'draft' };

async function resourceKeys(db: D1Database, userId: string, row: TrashRow) {
  const keys = [...row.r2Keys];
  const attachments = await db.prepare('SELECT id, r2_key FROM workspace_attachments WHERE user_id = ? AND message_id = ? AND relation_type = ?')
    .bind(userId, row.kind === 'inbound' ? row.id.slice(6) : row.id, attachmentKind[row.kind]).all<{ id: string; r2_key: string }>();
  keys.push(...(attachments.results ?? []).map((item) => ({ key: item.r2_key, sourceId: item.id })));
  const body = await db.prepare('SELECT id, r2_key FROM mail_body_objects WHERE owner_user_id = ? AND entity_id = ? AND entity_type = ?')
    .bind(userId, row.kind === 'inbound' ? row.id.slice(6) : row.id, bodyKind[row.kind]).all<{ id: string; r2_key: string }>();
  keys.push(...(body.results ?? []).map((item) => ({ key: item.r2_key, sourceId: item.id })));
  return [...new Map(keys.filter((item) => item.key).map((item) => [item.key, item])).values()];
}

function enqueueR2Cleanup(
  db: D1Database, userId: string, entityId: string, resource: { key: string; sourceId: string }, condition?: SqlWritePredicate
) {
  return createCleanupEnqueueStatement(db, {
    id: crypto.randomUUID(), ownerUserId: userId, entityId, sourceId: resource.sourceId,
    sourceOwnerUserId: userId, sourceEntityId: entityId, r2Key: resource.key
  }, condition);
}

async function pendingR2CleanupKeys(db: D1Database, userId: string, entityId: string) {
  const result = await db.prepare(`
    SELECT r2_key FROM workspace_r2_cleanup_queue
    WHERE owner_user_id = ? AND entity_id = ? AND reason = 'trash_delete' AND status <> 'completed'
    ORDER BY created_at ASC, id ASC
  `).bind(userId, entityId).all<{ r2_key: string }>();
  return (result.results ?? []).map((row) => row.r2_key);
}

async function cleanQueuedR2Keys(
  env: CloudflareEnv | undefined,
  db: D1Database,
  userId: string,
  entityId: string,
  keys: string[]
) {
  if (!keys.length) return false;
  const result = await drainCleanupQueue(env, db, {
    ownerUserId: userId,
    entityId,
    keys: new Set(keys),
    limit: keys.length,
    apply: true
  });
  return result.completed !== keys.length;
}

function prepareTrashDelete(db: D1Database, sql: string, userId: string, entityId: string, condition?: SqlWritePredicate) {
  return db.prepare(`${sql}${condition ? ` AND (${condition.sql})` : ''}`).bind(userId, entityId, ...(condition?.bindings ?? []));
}

async function optionalOwnedCleanupStatements(db: D1Database, userId: string, entityId: string, condition?: SqlWritePredicate) {
  const names = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace_fts', 'workspace_labels', 'workspace_outbox')`).all<{ name: string }>();
  const statements: D1PreparedStatement[] = [];
  for (const { name } of names.results ?? []) {
    const columns = await db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all<{ name: string }>();
    const columnNames = new Set((columns.results ?? []).map((column) => column.name));
    if (columnNames.has('user_id') && columnNames.has('message_id')) {
      statements.push(prepareTrashDelete(db, `DELETE FROM "${name.replaceAll('"', '""')}" WHERE user_id = ? AND message_id = ?`,
        userId, entityId, condition));
    }
  }
  return statements;
}

async function trashRows(db: D1Database, session: WorkspaceContext, limit: number, cursorValue: string | null) {
  const generation = await generationColumn(db);
  const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
  const cursor = decodeListCursor(cursorValue, 'trash', session.userId);
  const boundary = (time: string, id: string, kind: string) => cursor
    ? ` AND (${time} < ? OR (${time} = ? AND ${id} < ?) OR (${time} = ? AND ${id} = ? AND '${kind}' < ?))` : '';
  const values = cursor ? [cursor.timestamp, cursor.timestamp, cursor.id, cursor.timestamp, cursor.id, cursor.kind] : [];
  const queryLimit = bounded + 1;
  const rows: TrashRow[] = [];
  const [messages, drafts, inbound] = await Promise.all([
    db.prepare(`SELECT ${generation ?? 'NULL'} AS trash_revision, id, folder, from_name, from_email, to_name, to_email, to_json, subject, '' AS body, sent_at, labels_json, is_read, is_starred, message_id, in_reply_to, "references", thread_key, cc, cc_json, bcc_json, idempotency_key, archived_at, body_object_id, deleted_at, inbox_category_v2, ai_inbox_category FROM workspace_messages WHERE user_id = ? AND deleted_at IS NOT NULL${boundary('deleted_at', 'id', 'workspace')} ORDER BY deleted_at DESC, id DESC LIMIT ?`).bind(session.userId, ...values, queryLimit).all<Generation & WorkspaceMessageRow>(),
    db.prepare(`SELECT ${generation ?? 'NULL'} AS trash_revision, id, to_email, cc, to_json, cc_json, bcc_json, subject, '' AS body, is_starred, created_at, updated_at, message_id, in_reply_to, "references", thread_key, idempotency_key, body_object_id, deleted_at FROM workspace_drafts WHERE user_id = ? AND deleted_at IS NOT NULL${boundary('deleted_at', 'id', 'draft')} ORDER BY deleted_at DESC, id DESC LIMIT ?`).bind(session.userId, ...values, queryLimit).all<Generation & WorkspaceDraftRow>(),
    db.prepare(`SELECT ${generation ? 's.trash_revision' : 'NULL'} AS trash_revision, e.id AS email_id, e."from", e."to", e.subject, e."timestamp", e.snippet, e.inbox_category_v2, e.ai_inbox_category, e.message_id, e.in_reply_to, e."references", e.thread_key, e.text_body, s.archived_at, s.deleted_at, COALESCE(s.is_read, 0) AS is_read, COALESCE(s.is_starred, 0) AS is_starred FROM email_messages AS e JOIN workspace_email_states AS s ON s.user_id = ? AND s.email_message_id = e.id WHERE e.owner_user_id = ? AND s.deleted_at IS NOT NULL${boundary('s.deleted_at', "('email:' || e.id)", 'inbound')} ORDER BY s.deleted_at DESC, e.id DESC LIMIT ?`).bind(session.userId, session.userId, ...values, queryLimit).all<Generation & WorkspaceInboundRow & { deleted_at: string }>()
  ]);
  for (const row of messages.results ?? []) rows.push({ generation: row.trash_revision, id: row.id, kind: 'workspace', deletedAt: row.deleted_at!, message: mapWorkspaceMessageRow(row), r2Keys: [] });
  for (const row of drafts.results ?? []) rows.push({ generation: row.trash_revision, id: row.id, kind: 'draft', deletedAt: row.deleted_at!, message: mapDraftRow(row, session.profile), r2Keys: [] });
  for (const row of inbound.results ?? []) rows.push({ generation: row.trash_revision, id: `email:${row.email_id}`, kind: 'inbound', deletedAt: row.deleted_at, message: mapInboundRow(row, session.profile), r2Keys: [] });
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? 1 : -1;
  rows.sort((a, b) => compare(a.deletedAt, b.deletedAt) || compare(a.id, b.id) || compare(a.kind, b.kind));
  return { rows, bounded };
}

export async function listWorkspaceTrash(env: CloudflareEnv | undefined, session: WorkspaceContext, limit = 100, cursorValue: string | null = null) {
  const db = requireD1(env, session);
  const { rows, bounded } = await trashRows(db, session, limit, cursorValue);
  const last = rows.slice(0, bounded).at(-1);
  return {
    items: rows.slice(0, bounded).map(({ id, kind, deletedAt, message }) => ({ id, kind, deletedAt, originalFolder: message.archivedAt ? 'archive' : message.folder, message })),
    hasMore: rows.length > bounded,
    nextCursor: rows.length > bounded && last ? encodeListCursor({ scope: 'trash', owner: session.userId, timestamp: last.deletedAt, id: last.id, kind: last.kind }) : null,
    metrics: await getMailboxMetrics(db, session.userId)
  };
}

function generationGuard(row: TrashRow) {
  return row.generation === null ? { sql: '', values: [] } : { sql: ' AND trash_revision=?', values: [row.generation] };
}

export async function moveWorkspaceMessageToTrash(env: CloudflareEnv | undefined, session: WorkspaceContext, id: string) {
  const db = requireD1(env, session);
  const current = await findTrashRow(db, session.userId, id, true);
  if (!current) return null;
  if (current.deletedAt) return { trashedId: id, deletedAt: current.deletedAt, folder: current.message.folder, idempotent: true };
  const timestamp = new Date().toISOString();
  const fence = generationGuard(current);
  if (current.kind === 'inbound') {
    const write = await db.prepare(`
      INSERT INTO workspace_email_states (id, user_id, email_message_id, is_read, is_starred, archived_at, deleted_at, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? FROM email_messages WHERE id=? AND owner_user_id=?
        AND NOT EXISTS (SELECT 1 FROM workspace_email_states WHERE user_id=? AND email_message_id=?
          AND (deleted_at IS NOT NULL ${current.generation === null ? '' : 'OR trash_revision<>?'}))
      ON CONFLICT(user_id, email_message_id) DO UPDATE SET deleted_at = excluded.deleted_at, quarantined_at = NULL, updated_at = excluded.updated_at
    `).bind(crypto.randomUUID(), session.userId, id.slice(6), current.message.read ? 1 : 0, current.message.starred ? 1 : 0, current.message.archivedAt ?? null, timestamp, timestamp, timestamp,
      id.slice(6), session.userId, session.userId, id.slice(6), ...fence.values).run();
    if (!write.meta.changes) changed();
  } else {
    const table = current.kind === 'draft' ? 'workspace_drafts' : 'workspace_messages';
    const version = current.kind === 'draft' ? `${advanceDraftTime}, attachment_revision = attachment_revision + 1` : '?';
    const write = await db.prepare(`UPDATE ${table} SET deleted_at = ?, updated_at = ${version} WHERE user_id = ? AND id = ? AND deleted_at IS NULL${fence.sql}`)
      .bind(timestamp, timestamp, session.userId, id, ...fence.values).run();
    if (!write.meta.changes) changed();
  }
  return { trashedId: id, deletedAt: timestamp, folder: current.message.folder, idempotent: false };
}

export async function restoreWorkspaceTrash(env: CloudflareEnv | undefined, session: WorkspaceContext, id: string) {
  const result = await applyWorkspaceTrashRestore(env, session, id);
  if (!result) return null;
  return { ...result, metrics: await getMailboxMetrics(requireD1(env, session), session.userId) };
}

export async function applyWorkspaceTrashRestore(
  env: CloudflareEnv | undefined, session: WorkspaceContext, id: string,
  options: {
    beforeWrite?: () => Promise<void>;
    expectedInboundDeletion?: { deletedAt: string; version: string | null };
    writeAuthorization?: SqlWritePredicate;
  } = {}
) {
  const db = requireD1(env, session);
  const current = await findTrashRow(db, session.userId, id);
  const { expectedInboundDeletion: expected, writeAuthorization } = options;
  if (!current) {
    if (expected || writeAuthorization) throw new ApiError(409, 'MAILBOX_STATE_CHANGED', 'The mail state changed. Open the current controls and try again.');
    const active = await findTrashRow(db, session.userId, id, true);
    if (!active) return null;
    return {
      restoredId: id,
      originalFolder: active.message.archivedAt ? 'archive' : active.message.folder,
      idempotent: true
    };
  }
  if (writeAuthorization && current.kind !== 'inbound') {
    throw new ApiError(400, 'MAILBOX_ACTION_INVALID', 'This operation requires one inbound email.');
  }
  await options.beforeWrite?.();
  const fence = generationGuard(current);
  if (current.kind === 'inbound') {
    const result = await db.prepare(`UPDATE workspace_email_states
      SET deleted_at = NULL, quarantined_at = NULL, updated_at = ?
      WHERE user_id = ? AND email_message_id = ? AND deleted_at = ?${fence.sql}
      ${expected ? 'AND deleted_at = ? AND updated_at IS ? AND quarantined_at IS NULL' : ''}
      ${writeAuthorization ? `AND (${writeAuthorization.sql})` : ''}`)
      .bind(new Date().toISOString(), session.userId, id.slice(6), current.deletedAt, ...fence.values,
        ...(expected ? [expected.deletedAt, expected.version] : []), ...(writeAuthorization?.bindings ?? []))
      .run();
    if (!result.meta.changes) {
      throw new ApiError(409, 'MAILBOX_STATE_CHANGED', 'The mail state changed. Open the current controls and try again.');
    }
  } else {
    const table = current.kind === 'draft' ? 'workspace_drafts' : 'workspace_messages';
    const version = current.kind === 'draft' ? `${advanceDraftTime}, attachment_revision = attachment_revision + 1` : '?';
    const write = await db.prepare(`UPDATE ${table} SET deleted_at = NULL, updated_at = ${version} WHERE user_id = ? AND id = ? AND deleted_at = ?${fence.sql}`)
      .bind(new Date().toISOString(), session.userId, id, current.deletedAt, ...fence.values).run();
    if (!write.meta.changes) changed();
  }
  return { restoredId: id, originalFolder: current.message.archivedAt ? 'archive' : current.message.folder, idempotent: false };
}

type PermanentDeleteResult = { deletedId: string; idempotent: boolean; cleanupPending?: boolean; metrics: Awaited<ReturnType<typeof getMailboxMetrics>> };
type PermanentDeleteResultWithoutMetrics = Omit<PermanentDeleteResult, 'metrics'>;

export async function permanentlyDeleteWorkspaceTrash(env: CloudflareEnv | undefined, session: WorkspaceContext, id: string): Promise<PermanentDeleteResult>;
export async function permanentlyDeleteWorkspaceTrash(env: CloudflareEnv | undefined, session: WorkspaceContext, id: string, includeMetrics: false, expected?: TrashRow): Promise<PermanentDeleteResultWithoutMetrics>;
export async function permanentlyDeleteWorkspaceTrash(env: CloudflareEnv | undefined, session: WorkspaceContext, id: string, includeMetrics = true, expected?: TrashRow): Promise<PermanentDeleteResult | PermanentDeleteResultWithoutMetrics> {
  const db = requireD1(env, session);
  const entityId = inboundId(id) ?? id;
  const result = async (value: PermanentDeleteResultWithoutMetrics) => includeMetrics
    ? { ...value, metrics: await getMailboxMetrics(db, session.userId) }
    : value;
  const resumeCleanup = async () => {
    const cleanupKeys = await pendingR2CleanupKeys(db, session.userId, entityId);
    const cleanupPending = await cleanQueuedR2Keys(env, db, session.userId, entityId, cleanupKeys);
    return result({ deletedId: id, idempotent: true, ...(cleanupPending ? { cleanupPending: true } : {}) });
  };
  const current = await findTrashRow(db, session.userId, id);
  if (!current) {
    const active = await findTrashRow(db, session.userId, id, true);
    if (active) throw new ApiError(409, 'TRASH_ITEM_NOT_TRASHED', '只能永久删除已移入回收站的项目。', undefined, undefined, false);
    return resumeCleanup();
  }
  if (expected && (expected.kind !== current.kind || expected.deletedAt !== current.deletedAt ||
    expected.generation !== current.generation)) changed();
  const resources = await resourceKeys(db, session.userId, current);
  const keys = resources.map((resource) => resource.key);
  if (keys.length && !env?.BUCKET) throw new ApiError(503, 'R2_UNAVAILABLE', '文件存储服务暂不可用。');
  // A restore may commit after this purge discovers its resources. In that case
  // the same D1 batch must skip every delete and cleanup enqueue for the item.
  const fence = generationGuard(current);
  const table = current.kind === 'draft' ? 'workspace_drafts' : 'workspace_messages';
  const condition: SqlWritePredicate = {
    sql: current.kind === 'inbound' ? `EXISTS (
      SELECT 1 FROM email_messages AS message JOIN workspace_email_states AS state
        ON state.user_id = message.owner_user_id AND state.email_message_id = message.id
      WHERE message.owner_user_id = ? AND message.id = ? AND state.deleted_at = ?${fence.sql}
    )` : `EXISTS (SELECT 1 FROM ${table} WHERE user_id=? AND id=? AND deleted_at=?${fence.sql})`,
    bindings: [session.userId, entityId, current.deletedAt, ...fence.values]
  };
  const deleteRelated = (sql: string) => prepareTrashDelete(db, sql, session.userId, entityId, condition);
  const statements = [
    ...resources.map((resource) => enqueueR2Cleanup(db, session.userId, entityId, resource, condition)),
    deleteRelated(`DELETE FROM workspace_attachments WHERE user_id = ? AND message_id = ? AND relation_type='${attachmentKind[current.kind]}'`),
    deleteRelated(`DELETE FROM mail_body_objects WHERE owner_user_id = ? AND entity_id = ? AND entity_type='${bodyKind[current.kind]}'`)
  ];
  if (current.kind === 'workspace') {
    statements.push(
      deleteRelated('DELETE FROM workspace_delivery_attempts WHERE user_id = ? AND message_id = ?'),
      deleteRelated('DELETE FROM workspace_delivery_statuses WHERE user_id = ? AND message_id = ?'),
      deleteRelated('DELETE FROM workspace_outbound_statuses WHERE user_id = ? AND message_id = ?'),
      deleteRelated('DELETE FROM workspace_outbound_receipts WHERE user_id = ? AND message_id = ?'),
      deleteRelated('DELETE FROM workspace_outbound_events WHERE user_id = ? AND message_id = ?'),
      ...await optionalOwnedCleanupStatements(db, session.userId, entityId, condition)
    );
  }
  if (current.kind === 'inbound') {
    statements.push(deleteRelated('DELETE FROM email_messages WHERE owner_user_id = ? AND id = ?'), assertOneChange(db));
    statements.push(db.prepare(`DELETE FROM workspace_email_states
      WHERE user_id = ? AND email_message_id = ? AND deleted_at = ?${fence.sql}
        AND NOT EXISTS (SELECT 1 FROM email_messages WHERE id = ?)`)
      .bind(session.userId, entityId, current.deletedAt, ...fence.values, entityId));
  } else statements.push(deleteRelated(`DELETE FROM ${table} WHERE user_id = ? AND id = ?`));
  statements.push(assertOneChange(db));
  try {
    await db.batch(statements);
  } catch (error) {
    if (!changeGuardFailed(error)) throw error;
    if (await findTrashRow(db, session.userId, id, true)) {
      throw new ApiError(409, 'TRASH_ITEM_NOT_TRASHED', '邮件已移出本次确认的回收站状态。', undefined, undefined, false);
    }
    return resumeCleanup();
  }
  const cleanupPending = await cleanQueuedR2Keys(env, db, session.userId, entityId, keys);
  return result({
    deletedId: id,
    idempotent: false,
    ...(cleanupPending ? { cleanupPending: true } : {})
  });
}

export async function emptyWorkspaceTrash(env: CloudflareEnv | undefined, session: WorkspaceContext) {
  const db = requireD1(env, session);
  const { rows } = await trashRows(db, session, 500, null);
  if (rows.length > 500) throw new ApiError(413, 'TRASH_TOO_LARGE', '回收站项目过多，请分批清空。', undefined, undefined, false);
  let deleted = 0;
  for (const item of rows) {
    await permanentlyDeleteWorkspaceTrash(env, session, item.id, false, item);
    deleted += 1;
  }
  return { deleted, metrics: await getMailboxMetrics(db, session.userId) };
}
