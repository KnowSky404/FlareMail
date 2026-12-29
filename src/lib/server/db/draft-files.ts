import { candidateGuard, draftFileSource, type CompositionRow, type Edit } from './composition';
import { assertOneDraftChange as assertOne } from './drafts';
import { actor, auth, type Actor } from './organization';

export type FileEdit = Edit & {
  action: 'add'|'rename'|'remove'; id: string; key: string; filename: string;
  contentType: string; size: number; sha256: string;
};
type Confirmation = {
  operationId: string; requestSha256: string; action: FileEdit['action']; attachmentId: string;
  id: string; updatedAt: string|null; bodyRevision: string|null; attachmentRevision: number|null; expiresAt: number;
};
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const enabled = "EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (50,51,52,53,54,55,56))";

export function hasFileStorage(db: D1Database) {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_draft_file_operations'
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_draft_file_owner')
    AND ${enabled}`).first();
}

export function fileReceipt(db: D1Database,a: Actor,id: string,operation: string) {
  return db.prepare(`${actor} SELECT operation_id AS operationId,request_sha256 AS requestSha256,action,
    attachment_id AS attachmentId,draft_id AS id,updated_at AS updatedAt,body_object_id AS bodyRevision,
    attachment_revision AS attachmentRevision,expires_at AS expiresAt
    FROM workspace_draft_file_operations JOIN actor ON owner_user_id=actor.owner
    WHERE operation_id=? AND draft_id=? AND expires_at>${clock} AND ${enabled}`)
    .bind(...auth(a),operation,id).first<Confirmation>();
}

type FileOperation=Pick<FileEdit,'action'|'id'|'operationId'|'requestSha256'|'expiresAt'>;
function claim(db: D1Database,a: Actor,row: CompositionRow,e: FileOperation) {
  return [
    db.prepare(`DELETE FROM workspace_draft_file_operations WHERE operation_id IN (
      SELECT operation_id FROM workspace_draft_file_operations WHERE owner_user_id=? AND expires_at<=${clock}
      ORDER BY expires_at LIMIT 16)`).bind(a.userId),
    db.prepare(`INSERT INTO workspace_draft_file_operations
      (operation_id,owner_user_id,draft_id,request_sha256,action,attachment_id,expires_at)
      SELECT ?,?,?,?,?,?,? WHERE ?>${clock} AND NOT EXISTS (
        SELECT 1 FROM workspace_draft_file_operations WHERE operation_id=?)
      AND NOT EXISTS (SELECT 1 FROM workspace_draft_file_operations
        WHERE owner_user_id=? AND expires_at>${clock} LIMIT 1 OFFSET 1023)`)
      .bind(e.operationId,a.userId,row.id,e.requestSha256,e.action,e.id,e.expiresAt,e.expiresAt,e.operationId,a.userId),
    assertOne(db)
  ];
}

// Snapshot includes every live reference (including non-ready states), the
// draft generation, session and sender directory. Check limits inside D1 too.
function guard(a: Actor,row: CompositionRow,e: FileEdit,snapshot: string,original?: CompositionRow) {
  const source = draftFileSource(a,row);
  const extra = e.action==='add';
  const originalGuard = original ? candidateGuard(a,original) : { sql:'',values:[] };
  // A copy has two independently selected entities. The same transaction must
  // preserve the source and destination, including current storage capability.
  const copyStorage = original ? ` AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_draft_file_owner')
    AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_composition_operations')
    AND (SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN (
      'composition_draft_insert','composition_draft_update','composition_draft_delete',
      'composition_attachment_insert','composition_attachment_update','composition_attachment_delete'))=6` : '';
  return {
    sql: `${enabled} AND EXISTS (SELECT 1 FROM (${source.sql}) WHERE snapshot=? AND selection=?)
      AND NOT EXISTS (SELECT 1 FROM workspace_attachments
        WHERE relation_type='draft' AND message_id=? AND user_id<>?)
      AND (SELECT count(*)<=? AND coalesce(sum(size),0)<=? FROM workspace_attachments
        WHERE user_id=? AND message_id=? AND relation_type='draft' AND state<>'delete_pending')${copyStorage}${originalGuard.sql}`,
    values: [...source.values,snapshot,row.selection,row.id,a.userId,extra ? 9 : 10,12*1024*1024-(extra ? e.size : 0),a.userId,row.id,...originalGuard.values]
  };
}

export async function reserveFile(db: D1Database,a: Actor,row: CompositionRow,e: FileEdit,original?: CompositionRow) {
  const check = guard(a,row,e,row.snapshot,original);
  const source = draftFileSource(a,row);
  const result = await db.batch<{ snapshot: string }>([
    ...claim(db,a,row,e),
    db.prepare(`INSERT INTO workspace_attachments (id,user_id,message_id,filename,content_type,size,inline,
      r2_key,relation_type,state,sha256,disposition,created_at,updated_at,delete_after)
      SELECT ?,?,?,?,?,?,0,?,'draft','delete_pending',?,'attachment',?,?,? WHERE ${check.sql}
        AND NOT EXISTS (SELECT 1 FROM workspace_attachments WHERE r2_key=?)`)
      .bind(e.id,a.userId,row.id,e.filename,e.contentType,e.size,e.key,e.sha256,e.time,e.time,e.cleanup,...check.values,e.key),
    assertOne(db),
    db.prepare(source.sql).bind(...source.values)
  ]);
  return result.at(-1)?.results[0]?.snapshot;
}

function finishFileReceipt(db:D1Database,a:Actor,row:CompositionRow,e:FileOperation&{time:string}){
  return db.prepare(`${actor} UPDATE workspace_draft_file_operations SET updated_at=?,body_object_id=?,attachment_revision=?
      WHERE operation_id=? AND request_sha256=? AND owner_user_id=? AND draft_id=? AND attachment_id=?
        AND action=? AND expires_at=? AND expires_at>${clock} AND updated_at IS NULL
        AND EXISTS (SELECT 1 FROM workspace_drafts JOIN actor ON user_id=owner WHERE id=? AND deleted_at IS NULL
          AND updated_at=? AND body_object_id IS ? AND attachment_revision=?)`)
      .bind(...auth(a),e.time,row.bodyId,row.attachmentRevision!+1,e.operationId,e.requestSha256,a.userId,row.id,
        e.id,e.action,e.expiresAt,row.id,e.time,row.bodyId,row.attachmentRevision!+1);
}

export function commitFile(db: D1Database,a: Actor,row: CompositionRow,e: FileEdit,snapshot: string,original?: CompositionRow) {
  const check = guard(a,row,e,snapshot,original);
  const add = e.action==='add';
  const update = add ? "state='ready',delete_after=NULL" :
    e.action==='rename' ? 'filename=?,updated_at=?' : "state='delete_pending',delete_after=?,updated_at=?";
  const values = add ? [] : [e.action==='rename' ? e.filename : e.cleanup,e.time];
  const state = add ? `state='delete_pending' AND filename=? AND created_at=? AND updated_at=?
    AND delete_after=? AND datetime(delete_after)>datetime('now')` : "state='ready' AND delete_after IS NULL";
  return db.batch([
    ...(add ? [] : claim(db,a,row,e)),
    db.prepare(`UPDATE workspace_drafts SET updated_at=?,attachment_revision=attachment_revision+1
      WHERE id=? AND user_id=? AND deleted_at IS NULL AND updated_at=? AND body_object_id IS ?
        AND attachment_revision=? AND ${check.sql}`)
      .bind(e.time,row.id,a.userId,row.updatedAt,row.bodyId,row.attachmentRevision,...check.values),
    assertOne(db),
    db.prepare(`UPDATE workspace_attachments SET ${update}
      WHERE id=? AND user_id=? AND message_id=? AND relation_type='draft' AND inline=0
        AND disposition='attachment' AND content_id IS NULL AND r2_key=? AND size=? AND sha256=? AND content_type=?
        AND NOT EXISTS (SELECT 1 FROM workspace_attachments WHERE r2_key=? AND id<>?) AND ${state}`)
      .bind(...values,e.id,a.userId,row.id,e.key,e.size,e.sha256,e.contentType,e.key,e.id,
        ...(add ? [e.filename,e.time,e.time,e.cleanup] : [])),
    assertOne(db),
    finishFileReceipt(db,a,row,e),
    assertOne(db)
  ]);
}

export type FailedFileAbandon=Edit&{action:'remove';id:string;key:string;filename:string;contentType:string;size:number;sha256:string|null;created:string;updated:string;retiring:string|null};
/** Cancel a definitely failed historical attempt, not a ready attachment or
 * an in-flight upload. Only D1 metadata changes; its R2 object remains under
 * the existing deferred cleanup reference. Receipt and exact generation CAS
 * are atomic. The ordinary ready-file guard is not weakened. */
export function commitFailedFileAbandon(db:D1Database,a:Actor,row:CompositionRow,e:FailedFileAbandon,schemaVersion:number){
  const source=draftFileSource(a,row);
  return db.batch([
    ...claim(db,a,row,e),
    db.prepare(`UPDATE workspace_drafts SET updated_at=?,attachment_revision=attachment_revision+1
      WHERE id=? AND user_id=? AND deleted_at IS NULL AND updated_at=? AND body_object_id IS ?
        AND attachment_revision=?
        AND EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version=? AND schema_version IN (53,54,55,56))
        AND EXISTS (SELECT 1 FROM (${source.sql}) WHERE snapshot=? AND selection=?)
        AND NOT EXISTS (SELECT 1 FROM workspace_attachments WHERE relation_type='draft' AND message_id=?
          AND (user_id<>? OR state NOT IN ('ready','failed','delete_pending')))
        AND NOT EXISTS (SELECT 1 FROM workspace_real_send_intents WHERE owner_user_id=? AND draft_id=?)`)
      .bind(e.time,row.id,a.userId,row.updatedAt,row.bodyId,row.attachmentRevision,schemaVersion,...source.values,row.snapshot,row.selection,row.id,a.userId,a.userId,row.id),
    assertOne(db),
    db.prepare(`UPDATE workspace_attachments SET state='delete_pending',delete_after=?,updated_at=?
      WHERE id=? AND user_id=? AND message_id=? AND relation_type='draft' AND state='failed'
        AND inline=0 AND disposition='attachment' AND content_id IS NULL AND filename=? AND content_type=? AND size=?
        AND r2_key=? AND sha256 IS ? AND created_at IS ? AND updated_at IS ? AND delete_after IS ?
        AND NOT EXISTS (SELECT 1 FROM workspace_attachments WHERE r2_key=? AND id<>?)`)
      .bind(e.cleanup,e.time,e.id,a.userId,row.id,e.filename,e.contentType,e.size,e.key,e.sha256,e.created,e.updated,e.retiring,e.key,e.id),
    assertOne(db),
    finishFileReceipt(db,a,row,e),
    assertOne(db)
  ]);
}
