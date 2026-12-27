import { fromInboundMessageId, isInboundMessageId, type MailAttachmentSummary, type MailMessage } from '../domain/mail/types';

type ReaderMessage = Pick<MailMessage, 'id' | 'source' | 'folder' | 'entityKind'>;

// Match parseMailRead and the download route. Dot segments change the path
// even when passed through encodeURIComponent.
function validSegment(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && /^[A-Za-z0-9:._-]{1,256}$/u.test(value);
}

/** Accept only the exact Web link supplied by detail/body for this reader.
 * Never infer a missing link, normalize a foreign URL or add a CID capability. */
export function attachmentHref(message: ReaderMessage, attachment: Pick<MailAttachmentSummary, 'id' | 'downloadUrl' | 'state'>) {
  const { id, source, folder, entityKind } = message;
  if (!validSegment(id) || !validSegment(attachment.id) ||
      (attachment.state !== undefined && attachment.state !== 'ready')) return null;

  let scope = '';
  if (source === 'inbound') {
    if (folder !== 'inbox' || (entityKind !== undefined && entityKind !== 'inbound') ||
        !isInboundMessageId(id) || !fromInboundMessageId(id)) return null;
  } else if (source === 'workspace') {
    if ((folder !== 'inbox' && folder !== 'sent') || (entityKind !== undefined && entityKind !== 'message')) return null;
    if (isInboundMessageId(id)) scope = `?entityKind=message&folder=${folder}`;
  } else return null;

  const expected = `/api/workspace/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachment.id)}${scope}`;
  return attachment.downloadUrl === expected ? expected : null;
}
