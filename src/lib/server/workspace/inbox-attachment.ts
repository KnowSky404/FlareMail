import { createHash } from 'node:crypto';
import { isValidMailboxEmail } from '$lib/domain/mail/addresses';
import { findInboxParent, type InboxParent, type StoredAttachmentRow } from '$lib/server/db/attachments';
import { ApiError } from '$lib/server/http/api';
import { cursorTimestamp } from './mailbox-query';
import { parseMailRead } from './mail-read';
import type { WorkspaceContext } from './shared';

const identifier = /^[A-Za-z0-9:._-]{1,128}$/u;
type SelectionRow = Omit<StoredAttachmentRow, 'user_id' | 'delete_after'>;

export function inboxScope(owner: string, id: string, parent: Partial<InboxParent> | null) {
  const { recipientAddressId, domainId, envelopeRecipient, sentAt, inboxVersion } = parent ?? {};
  if (!recipientAddressId || !identifier.test(recipientAddressId) || !domainId || !identifier.test(domainId) ||
      !envelopeRecipient || envelopeRecipient !== envelopeRecipient.trim() || !isValidMailboxEmail(envelopeRecipient) ||
      !sentAt || !inboxVersion) throw new ApiError(404, 'EXPORT_NOT_FOUND', '找不到对应的收件箱邮件。');
  const messageRevision = createHash('sha256').update(JSON.stringify(['inbox-message-v3', owner, id,
    recipientAddressId, domainId, envelopeRecipient, sentAt, inboxVersion])).digest('hex');
  return { version: 3, ownerUserId: owner, id, entityKind: 'inbound', folder: 'inbox', status: 'active',
    recipientAddressId, domainId, envelopeRecipient, sentAt: cursorTimestamp(sentAt), messageRevision };
}

// A change detector for a selected detail file. It grants no access.
export function inboxRevision(scope: ReturnType<typeof inboxScope>, row: SelectionRow) {
  if (row.relation_type !== 'inbound' || row.state !== 'ready' || row.inline !== 0 || row.content_id !== null ||
      row.disposition !== 'attachment' || row.content_type !== 'text/plain' || !/\.txt$/iu.test(row.filename) ||
      !Number.isSafeInteger(row.size) || row.size < 0 || row.size > 256 * 1024 ||
      !row.sha256 || !/^[a-f0-9]{64}$/u.test(row.sha256)) return null;
  return 'i3.' + createHash('sha256').update(JSON.stringify(['inbox-file-v3', scope.messageRevision,
    row.message_id, row.id, row.created_at, row.updated_at, row.filename, row.size, row.sha256, row.r2_key])).digest('hex');
}

export async function detailInboxScope(db: D1Database, session: WorkspaceContext, id: string, params: URLSearchParams) {
  if (!params.has('attachmentScope')) return null;
  if (params.size !== 1 || params.get('attachmentScope') !== 'inbox-v3' || !session.id || session.storage !== 'd1') {
    throw new ApiError(400, 'INVALID_ATTACHMENT_SCOPE', '附件范围无效。');
  }
  parseMailRead(id, new URLSearchParams('entityKind=inbound&folder=inbox'), 'body');
  return inboxScope(session.userId, id, await findInboxParent(db, session.userId, id, session.id));
}
