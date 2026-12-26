import { fromInboundMessageId, isInboundMessageId, type MailFolder } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { BODY_LIMITS, readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { mailReadSource, type MailReadTarget } from '$lib/server/db/mail-read';
import { ApiError } from '$lib/server/http/api';

function invalidScope(): never {
  throw new ApiError(400, 'INVALID_MESSAGE_SCOPE', '邮件类型或文件夹无效。');
}

/** Only the exact, parameterless Web request may omit both discriminators. */
export function parseMailRead(id: string, params: URLSearchParams, route: 'body' | 'delivery'): MailReadTarget {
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

function bodySnapshot(db: D1Database, owner: string, id: string, target: MailReadTarget) {
  const { source, values } = mailReadSource(owner, id, target, 'body');
  return db.prepare(`WITH mail AS (${source})
    SELECT m.folder, m.created_at, m.revision, m.deleted_at, m.archived_at, m.body_object_id,
      CASE WHEN m.body_object_id IS NULL THEN m.body END AS body,
      o.r2_key, o.size_bytes, o.sha256, o.updated_at AS object_revision
    FROM mail m LEFT JOIN mail_body_objects o
      ON o.id = m.body_object_id AND o.entity_type = m.kind AND o.entity_id = m.id
        AND o.owner_user_id = m.owner AND o.state = 'active'`)
    .bind(...values)
    .first<BodySnapshot>();
}

function missing(): never {
  throw new ApiError(404, 'MESSAGE_NOT_FOUND', '邮件不存在。');
}

export async function readMailBody(env: CloudflareEnv, owner: string, id: string, target: MailReadTarget) {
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
