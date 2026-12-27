import { activeTargetSql, type CollectionTarget } from './collection-detail';
import { actor, auth, type Actor } from './organization';
import type { findOwnedAttachment } from './attachments';

type CurrentFile = NonNullable<Awaited<ReturnType<typeof findOwnedAttachment>>> & {
  addressEmail: string; sentAt: string; observation: string;
};

// One D1 observation for both the active parent and its unique ready file.
// Restrict the projection to version evidence. No body or distribution list.
export function binaryExportRow(db: D1Database, a: Actor, t: CollectionTarget, fileId: string) {
  const inbound = t.entityKind === 'inbound';
  return db.prepare(`${actor}, target AS (${activeTargetSql(t, false)})
    SELECT f.id,f.message_id,f.filename,f.content_type,f.size,f.inline,f.content_id,f.r2_key,
      f.relation_type,f.state,f.sha256,f.disposition,f.created_at,f.updated_at,
      t.folder,t.addressEmail,t.sentAt,t.archivedAt AS archived_at,t.bodyId AS body_object_id,
      m.created_at AS mail_created,${inbound ? 's' : 'm'}.updated_at AS revision,
      json_array(actor.session,actor.selection,t.entityVersion,t.identityVersion,t.addressEmail,t.sentAt,
        t.bodyId,t.objectTime,t.objectDigest,t.isRead,t.starred,m.message_id,
        ${inbound ? 'm.dedupe_key,s.created_at' : 'm.from_name,m.updated_at'}) AS observation
    FROM target t CROSS JOIN actor
    JOIN ${inbound ? 'email_messages' : 'workspace_messages'} m ON m.id=t.entityId
    ${inbound ? 'LEFT JOIN workspace_email_states s ON s.user_id=actor.owner AND s.email_message_id=t.entityId' : ''}
    JOIN workspace_attachments f ON f.message_id=t.entityId AND f.user_id=actor.owner AND f.relation_type=t.entityKind
    WHERE t.archivedAt IS NULL AND f.id=? AND f.state='ready' AND f.delete_after IS NULL
      AND f.inline=0 AND f.content_id IS NULL AND f.disposition='attachment'
      AND NOT EXISTS (SELECT 1 FROM workspace_attachments x WHERE x.r2_key=f.r2_key AND x.id IS NOT f.id)`)
    .bind(...auth(a),inbound ? t.id.slice(6) : t.id,t.folder,t.addressId,t.domainId,fileId).first<CurrentFile>();
}
