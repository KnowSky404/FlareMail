import type { RequestHandler } from './$types';
import { fromInboundMessageId, isInboundMessageId, parseAddressJson, parseAddressList } from '$lib/domain/mail';
import type { MailAuthenticationResult } from '$lib/domain/mail';
import { readInboundHeaders } from '$lib/server/inbound/headers';
import { detailInboxScope, inboxRevision } from '$lib/server/workspace/inbox-attachment';
import { listAttachmentsForEntity } from '$lib/server/db/attachments';
import { findBodyObject } from '$lib/server/db/body';
import { readBodyObject } from '$lib/server/body';
import { findOwnedInboundMessage } from '$lib/server/db/inbound';
import { ApiError, apiSuccess, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceSession } from '$lib/server/workspace-api';

function parseAuthenticationResults(value: string): MailAuthenticationResult[] {
  const methods = new Set(['spf', 'dkim', 'dmarc']);
  const results = new Set(['pass', 'fail', 'softfail', 'neutral', 'none', 'temperror', 'permerror', 'policy']);
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const { method, result } = entry as Record<string, unknown>;
      return typeof method === 'string' && typeof result === 'string' && methods.has(method) && results.has(result)
        ? [{ method, result } as MailAuthenticationResult]
        : [];
    }).slice(0, 12);
  } catch {
    return [];
  }
}

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = requireWorkspaceSession(event);
  const env = getRequestEnv(event);
  const routeMessageId = requirePathParam(event, 'id');
  if (!isInboundMessageId(routeMessageId)) throw new ApiError(404, 'INBOUND_DETAIL_NOT_FOUND', '当前邮件不支持加载入站详情。');
  if (!env?.DB) throw new ApiError(503, 'INBOUND_STORAGE_UNAVAILABLE', '入站存储服务暂不可用。');
  const scope = await detailInboxScope(env.DB, session, routeMessageId, event.url.searchParams);
  const messageId = fromInboundMessageId(routeMessageId);
  const record = await findOwnedInboundMessage(env.DB, session.userId, messageId);
  if (!record) throw new ApiError(404, 'INBOUND_MESSAGE_NOT_FOUND', '找不到对应的入站邮件。');
  let body = record.text_body.trim() || record.snippet;
  let hasHtml = Boolean(record.html_body.trim());
  if (record.body_object_id) {
    if (!env.BUCKET) throw new ApiError(503, 'INBOUND_STORAGE_UNAVAILABLE', '入站正文存储服务暂不可用。');
    const object = await findBodyObject(env.DB, record.body_object_id, session.userId, 'email_message', messageId);
    if (!object) throw new ApiError(404, 'BODY_OBJECT_NOT_FOUND', '入站正文对象不存在。');
    try {
      const canonical = await readBodyObject(env.BUCKET, object.r2_key, object.size_bytes, object.sha256);
      body = canonical.textBody;
      hasHtml = Boolean(canonical.htmlBody.trim());
    } catch (error) {
      throw new ApiError(409, 'BODY_OBJECT_INTEGRITY', '入站正文完整性校验失败。', undefined, { reason: error instanceof Error ? error.message : 'unknown' });
    }
  }
  const attachments = await listAttachmentsForEntity(env.DB, session.userId, 'inbound', messageId);
  if (scope && (record.mail_address_id !== scope.recipientAddressId || record.mail_domain_id !== scope.domainId ||
      record.to !== scope.envelopeRecipient || record.timestamp !== scope.sentAt || record.recipient_status !== 'managed' ||
      (await detailInboxScope(env.DB, session, routeMessageId, event.url.searchParams))?.messageRevision !== scope.messageRevision)) {
    throw new ApiError(409, 'ATTACHMENT_EXPORT_CONFLICT', '收件箱邮件已更改，请重新选择。');
  }
  const storedToAddresses = parseAddressJson(record.to_json);
  const storedCcAddresses = parseAddressJson(record.cc_json);
  const { headers, unsubscribe } = readInboundHeaders(record.headers_json, event.url.origin);
  return apiSuccess(event, {
    detail: {
      ...(scope ? { inboxScope: scope } : {}),
      body,
      rawSize: record.raw_size,
      hasHtml,
      envelopeRecipient: record.to,
      recipientAddressId: record.mail_address_id,
      toAddresses: storedToAddresses.length ? storedToAddresses : parseAddressList(record.to),
      ccAddresses: storedCcAddresses.length ? storedCcAddresses : parseAddressList(record.cc),
      replyTo: parseAddressJson(record.reply_to_json),
      date: record.timestamp,
      messageId: record.message_id,
      inReplyTo: record.in_reply_to,
      references: record.references,
      returnPath: record.return_path,
      deliveredTo: record.delivered_to,
      headers,
      unsubscribe,
      authenticationResults: parseAuthenticationResults(record.authentication_results_json),
      attachments: attachments.map((attachment) => ({
        id: attachment.id,
        ...(scope ? { inboxRevision: attachment.delete_after === null ? inboxRevision(scope, attachment) : null } : {}),
        filename: attachment.filename,
        contentType: attachment.content_type,
        size: attachment.size,
        inline: Boolean(attachment.inline),
        contentId: attachment.content_id,
        downloadUrl: `/api/workspace/messages/${encodeURIComponent(routeMessageId)}/attachments/${encodeURIComponent(attachment.id)}`
      }))
    }
  });
});
