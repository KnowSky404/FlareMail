import { fromInboundMessageId, isInboundMessageId, type MailFolder } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { BODY_LIMITS, readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { ApiError } from '$lib/server/http/api';

type BodyTarget =
  | { entityKind: 'message'; folder: 'sent' | 'inbox' | null; trash: boolean }
  | { entityKind: 'draft'; folder: 'drafts'; trash: boolean }
  | { entityKind: 'inbound'; folder: 'inbox'; trash: false };

function invalidScope(): never {
  throw new ApiError(400, 'INVALID_MESSAGE_SCOPE', '邮件类型或文件夹无效。');
}

/** Only the exact, parameterless Web request may omit both discriminators. */
export function parseMailRead(id: string, params: URLSearchParams, route: 'body' | 'delivery'): BodyTarget {
  if (!/^[A-Za-z0-9:._-]{1,256}$/u.test(id)) invalidScope();
  const keys = [...params.keys()];
  if (!keys.length) {
    if (route === 'body' && isInboundMessageId(id)) invalidScope();
    return { entityKind: 'message', folder: route === 'delivery' ? 'sent' : null, trash: false };
  }
  const folder = params.get('folder');
  if (keys.length !== 2 || !folder) invalidScope();
  const kind = params.get('entityKind');
  if (kind === 'message' && folder === 'sent') return { entityKind: kind, folder, trash: false };
  if (route === 'delivery') invalidScope();
  if (kind === 'inbound' && folder === 'inbox' && isInboundMessageId(id) && fromInboundMessageId(id)) {
    return { entityKind: kind, folder, trash: false };
  }
  // The Web Trash reader supplies the original folder, never an active selector.
  const trash = params.get('trash') === '1';
  if ((kind === 'draft' || trash) && folder === 'drafts') return { entityKind: 'draft', folder, trash };
  if ((kind === 'message' || trash) && (folder === 'inbox' || folder === 'sent')) {
    return { entityKind: 'message', folder, trash };
  }
  return invalidScope();
}

type BodySnapshot = {
  folder: MailFolder;
  created_at: string;
  revision: string | null;
  deleted_at: string | null;
  archived_at: string | null;
  body_object_id: string | null;
  body: string | null;
  r2_key: string | null;
  size_bytes: number | null;
  sha256: string | null;
  object_revision: string | null;
};

// Each branch selects one table by declared kind. A stale pointer must never
// expose the inline projection or resolve an object belonging to another row.
function bodySnapshot(db: D1Database, owner: string, id: string, target: BodyTarget) {
  const state = target.trash ? 'IS NOT NULL' : 'IS NULL';
  const source = target.entityKind === 'inbound'
    ? `SELECT e.owner_user_id AS owner, e.id, 'inbox' AS folder, 'email_message' AS kind,
         e.created_at, s.updated_at AS revision, s.deleted_at, s.archived_at, e.body_object_id, e.text_body AS body
       FROM email_messages e LEFT JOIN workspace_email_states s
         ON s.email_message_id = e.id AND s.user_id = e.owner_user_id
       WHERE e.owner_user_id = ? AND e.id = ? AND e.direction = 'inbound'
         AND s.deleted_at IS NULL AND s.quarantined_at IS NULL`
    : target.entityKind === 'draft'
      ? `SELECT user_id AS owner, id, 'drafts' AS folder, 'draft' AS kind,
           created_at, updated_at AS revision, deleted_at, NULL AS archived_at, body_object_id, body
         FROM workspace_drafts WHERE user_id = ? AND id = ? AND deleted_at ${state}`
      : `SELECT user_id AS owner, id, folder, 'workspace_message' AS kind,
           created_at, updated_at AS revision, deleted_at, archived_at, body_object_id, body
         FROM workspace_messages WHERE user_id = ? AND id = ? AND deleted_at ${state}
           AND ${target.folder ? 'folder = ?' : "folder IN ('inbox', 'sent')"}`;
  return db.prepare(`WITH mail AS (${source})
    SELECT m.folder, m.created_at, m.revision, m.deleted_at, m.archived_at, m.body_object_id,
      CASE WHEN m.body_object_id IS NULL THEN m.body END AS body,
      o.r2_key, o.size_bytes, o.sha256, o.updated_at AS object_revision
    FROM mail m LEFT JOIN mail_body_objects o
      ON o.id = m.body_object_id AND o.entity_type = m.kind AND o.entity_id = m.id
        AND o.owner_user_id = m.owner AND o.state = 'active'`)
    .bind(owner, target.entityKind === 'inbound' ? fromInboundMessageId(id) : id,
      ...(target.entityKind === 'message' && target.folder ? [target.folder] : []))
    .first<BodySnapshot>();
}

function missing(): never {
  throw new ApiError(404, 'MESSAGE_NOT_FOUND', '邮件不存在。');
}

export async function readMailBody(env: CloudflareEnv, owner: string, id: string, target: BodyTarget) {
  const row = await bodySnapshot(env.DB, owner, id, target);
  if (!row) missing();
  let body = row.body;
  if (row.body_object_id !== null) {
    if (!row.r2_key || !row.sha256 || row.size_bytes === null) missing();
    if (!env.BUCKET) throw new ApiError(503, 'BODY_STORAGE_UNAVAILABLE', '正文存储服务暂不可用。');
    try {
      body = (await readBodyObject(env.BUCKET, row.r2_key, row.size_bytes, row.sha256)).textBody;
    } catch {
      throw new ApiError(409, 'BODY_OBJECT_INTEGRITY', '正文完整性校验失败。');
    }
    const current = await bodySnapshot(env.DB, owner, id, target);
    if (!current || (Object.keys(row) as (keyof BodySnapshot)[]).some((key) => row[key] !== current[key])) missing();
  }
  if (typeof body !== 'string') missing();
  // Inbound D1 text is bounded even when no canonical object was written.
  // A four-byte code point can leave three unused bytes at the cutoff.
  if (target.entityKind === 'inbound' && row.body_object_id === null &&
      utf8ByteLength(body) >= BODY_LIMITS.projectionTextBytes - 3) {
    throw new ApiError(409, 'BODY_INCOMPLETE', '无法确认正文完整性。');
  }
  return { id, entityKind: target.entityKind, folder: row.folder, ownerUserId: owner,
    body, bodyState: body.length === 0 ? 'empty' : 'text' };
}
