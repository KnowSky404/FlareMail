import { fromInboundMessageId } from '$lib/domain/mail';

export type MailReadTarget =
  | { entityKind: 'message'; folder: 'sent' | 'inbox' | null; trash: boolean }
  | { entityKind: 'draft'; folder: 'drafts'; trash: boolean }
  | { entityKind: 'inbound'; folder: 'inbox'; trash: false };

// Each branch selects one table by declared kind. A stale pointer must never
// expose the inline projection or resolve an object belonging to another row.
export function mailReadSource(owner: string, id: string, target: MailReadTarget, projection: 'body' | 'attachment' | 'raw') {
  const state = target.trash ? 'IS NOT NULL' : 'IS NULL';
  const source = target.entityKind === 'inbound'
    ? `SELECT e.owner_user_id AS owner, e.id, 'inbox' AS folder, 'email_message' AS kind,
         e.created_at, s.updated_at AS revision, s.deleted_at, s.archived_at, e.body_object_id
         ${projection === 'body' ? ', e.text_body AS body' : ''}
         ${projection === 'raw' ? ', e.raw_key, e.raw_size, e.dedupe_key' : ''}
       FROM email_messages e LEFT JOIN workspace_email_states s
         ON s.email_message_id = e.id AND s.user_id = e.owner_user_id
       WHERE e.owner_user_id = ? AND e.id = ? AND e.direction = 'inbound'
         AND s.deleted_at IS NULL AND s.quarantined_at IS NULL`
    : target.entityKind === 'draft'
      ? `SELECT user_id AS owner, id, 'drafts' AS folder, 'draft' AS kind,
           created_at, updated_at AS revision, deleted_at, NULL AS archived_at, body_object_id, body
         FROM workspace_drafts WHERE user_id = ? AND id = ? AND deleted_at ${state}`
      : `SELECT user_id AS owner, id, folder, 'workspace_message' AS kind,
           created_at, updated_at AS revision, deleted_at, archived_at, body_object_id${projection === 'body' ? ', body' : ''}
         FROM workspace_messages WHERE user_id = ? AND id = ? AND deleted_at ${state}
           AND ${target.folder ? 'folder = ?' : "folder IN ('inbox', 'sent')"}`;

  const entityId = target.entityKind === 'inbound' ? fromInboundMessageId(id) : id;
  const values = [owner, entityId];
  if (target.entityKind === 'message' && target.folder) values.push(target.folder);
  return { source, values };
}
