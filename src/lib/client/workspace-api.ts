import {
  ClientApiError,
  isAccessLoginUrl,
  isJsonContentType,
  isHtmlContentType,
  requestJson,
  requestNetworkError,
  type RequestJsonPolicy
} from './api';
import { isClientAuthExpired, markClientAuthExpired } from './auth-session';
import type {
  ComposeInput,
  DeliveryAttentionAction,
  DeliveryAttentionSummary,
  DeliveryDetail,
  InboundMessageDetail,
  LoginInput,
  MailFolder,
  MailboxMutationAction,
  MailboxMutationScope,
  MailboxMutationResult,
  MailboxMetricsScope,
  MailboxIdentityFilter,
  MailMessage,
  MailUserLabel,
  MailLabelMessageKind,
  MailboxPage,
  MessagePatch,
  TrashListResult,
  UserProfile,
  WorkspacePayload,
  WorkspaceSnapshot
} from '$lib/domain/mail';

export type SessionResponse = {
  ok: boolean;
  authenticated: boolean;
  authMode?: 'local' | 'cloudflare-access';
  authConfigured?: boolean;
  logoutUrl?: string;
  workspace: WorkspaceSnapshot | null;
  error?: string;
};

export type WorkspaceResponse = { ok: boolean; workspace?: WorkspacePayload; error?: string; profile?: UserProfile; metrics?: WorkspacePayload['metrics'] };

export type MessageResponse = {
  ok: boolean;
  message: MailMessage;
  metrics: WorkspacePayload['metrics'];
  metricsScope: MailboxMetricsScope;
  bodyRevision?: string | null;
  html?: string;
  attachments?: NonNullable<ComposeInput['attachments']>;
  attachmentRevision?: number;
  error?: string;
};
export type DeleteResponse = {
  removedId: string;
  folder: MailFolder;
  metrics: WorkspacePayload['metrics'];
  metricsScope: MailboxMetricsScope;
};
export type RestoreTrashResponse = { restoredId: string; originalFolder: import('$lib/domain/mail').MailboxSection; idempotent: boolean; metrics: WorkspacePayload['metrics'] };
export type PermanentDeleteResponse = { deletedId: string; idempotent: boolean; cleanupPending?: boolean; metrics: WorkspacePayload['metrics'] };
export type DraftAttachmentResponse = {
  attachments: NonNullable<ComposeInput['attachments']>;
  attachmentRevision: number;
  draftUpdatedAt: string;
};

function serverComposeInput(input: ComposeInput) {
  const { forwardAttachmentCandidates: _clientOnly, ...payload } = input;
  return payload;
}

async function sha256Hex(file: File) {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

type AttachmentUploadErrorPayload = {
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
  requestId?: string;
};

function uploadError(xhr: XMLHttpRequest) {
  const contentType = (() => {
    try { return xhr.getResponseHeader('content-type'); } catch { return null; }
  })();
  const accessLoginRedirect = isAccessLoginUrl(xhr.responseURL) && isHtmlContentType(contentType);
  if (accessLoginRedirect || (xhr.status === 401 && !isJsonContentType(contentType))) {
    markClientAuthExpired(accessLoginRedirect ? 'access-login-redirect' : 'access-edge');
    return new ClientApiError(401, 'AUTH_SESSION_EXPIRED', '登录状态已失效。当前编辑内容仍保留；请重新认证后手动继续。');
  }

  let payload: AttachmentUploadErrorPayload | null = null;
  try {
    if (xhr.response && typeof xhr.response === 'object') payload = xhr.response as AttachmentUploadErrorPayload;
  } catch {
    payload = null;
  }

  if (xhr.status === 401 && ['ACCESS_REQUIRED', 'AUTHENTICATION_REQUIRED'].includes(payload?.error?.code ?? '')) {
    markClientAuthExpired('worker-session');
    return new ClientApiError(401, 'AUTH_SESSION_EXPIRED', '登录状态已失效。当前编辑内容仍保留；请重新认证后手动继续。');
  }

  return new ClientApiError(
    xhr.status,
    payload?.error?.code ?? (xhr.status >= 400 && xhr.status < 500 ? 'ATTACHMENT_UPLOAD_FAILED' : 'DRAFT_SAVE_UNKNOWN'),
    payload?.error?.message ?? '附件上传失败。',
    payload?.requestId,
    undefined,
    payload?.error?.details
  );
}

/** XHR is used only because fetch does not expose browser upload progress. */
type DraftObservation = Pick<ComposeInput, 'expectedUpdatedAt' | 'bodyRevision'>;

function attachmentScope(observed?: DraftObservation) {
  const params = new URLSearchParams();
  if (observed) {
    params.set('entityKind', 'draft');
    params.set('folder', 'drafts');
    params.set('expectedUpdatedAt', observed.expectedUpdatedAt ?? '');
    params.set('bodyRevision', observed.bodyRevision ?? 'null');
  }
  return params;
}

export function uploadDraftAttachment(
  draftId: string,
  attachmentId: string,
  file: File,
  attachmentRevision: number,
  onProgress: (percent: number) => void,
  observed?: DraftObservation
) {
  let xhr: XMLHttpRequest | null = null;
  let cancelled = false;
  const promise = (async () => {
    if (isClientAuthExpired()) {
      throw new ClientApiError(401, 'AUTH_SESSION_EXPIRED', '登录状态已失效。当前编辑内容仍保留；请重新认证后手动继续。');
    }
    const checksum = await sha256Hex(file);
    if (cancelled) throw new ClientApiError(499, 'ATTACHMENT_UPLOAD_CANCELLED', '附件上传已取消。');
    const params = new URLSearchParams({
      ...Object.fromEntries(attachmentScope(observed)),
      filename: file.name,
      size: String(file.size),
      attachmentRevision: String(attachmentRevision)
    });
    return await new Promise<DraftAttachmentResponse>((resolve, reject) => {
      xhr = new XMLHttpRequest();
      xhr.open('PUT', `/api/workspace/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}?${params}`);
      xhr.responseType = 'json';
      xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
      xhr.setRequestHeader('x-requested-with', 'XMLHttpRequest');
      xhr.setRequestHeader('x-flaremail-sha256', checksum);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(Math.min(99, Math.round(event.loaded / event.total * 100)));
      };
      xhr.onload = () => {
        const payload = xhr?.response as { ok?: boolean; data?: DraftAttachmentResponse } | null;
        if (xhr && xhr.status >= 200 && xhr.status < 300 && payload?.data) {
          onProgress(100);
          resolve(payload.data);
        } else if (xhr) reject(uploadError(xhr));
      };
      xhr.onerror = () => reject(requestNetworkError());
      xhr.onabort = () => reject(new ClientApiError(499, 'ATTACHMENT_UPLOAD_CANCELLED', '附件上传已取消。'));
      xhr.send(file);
    });
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      xhr?.abort();
    }
  };
}

export function renameDraftAttachment(
  draftId: string,
  attachmentId: string,
  filename: string,
  attachmentRevision: number,
  observed?: DraftObservation
) {
  const params = attachmentScope(observed);
  return requestJson<DraftAttachmentResponse>(
    `/api/workspace/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}${params.size ? '?' + params : ''}`,
    { method: 'PATCH', body: JSON.stringify({ filename, attachmentRevision }) }
  );
}

export function deleteDraftAttachment(draftId: string, attachmentId: string, attachmentRevision: number, observed?: DraftObservation) {
  const params = attachmentScope(observed);
  params.set('attachmentRevision', String(attachmentRevision));
  return requestJson<DraftAttachmentResponse>(
    `/api/workspace/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}?${params}`,
    { method: 'DELETE' }
  );
}

export function fetchInboundDetail(messageId: string, signal?: AbortSignal) {
  return requestJson<{ ok: boolean; detail: InboundMessageDetail; error?: string }>(
    `/api/workspace/messages/${encodeURIComponent(messageId)}/detail`,
    { signal }
  );
}

export function fetchWorkspaceMessage(messageId: string, signal?: AbortSignal) {
  return requestJson<MessageResponse>(
    `/api/workspace/messages/${encodeURIComponent(messageId)}`,
    { signal }
  );
}

export function fetchDeliveryDetail(messageId: string, signal?: AbortSignal) {
  return requestJson<{ ok: boolean; detail: DeliveryDetail; error?: string }>(
    `/api/workspace/messages/${encodeURIComponent(messageId)}/delivery`,
    { signal }
  );
}

export type DeliveryAttentionRefresh = DeliveryAttentionSummary & { replayed: number; replayFailed?: true };

export function refreshDeliveryAttentionSummary({ signal, messageId }: { signal?: AbortSignal; messageId?: string } = {}) {
  const query = messageId ? '?' + new URLSearchParams({ messageId }) : '';
  return requestJson<DeliveryAttentionRefresh>('/api/workspace/attention/summary' + query, { method: 'POST', signal });
}

export function mutateDeliveryAttention(action: DeliveryAttentionAction, signal?: AbortSignal) {
  return requestJson<{ changed: number; summary: DeliveryAttentionSummary }>('/api/workspace/attention', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action), signal
  });
}

export function fetchMessageBody(message: Pick<MailMessage, 'id' | 'folder'>, signal?: AbortSignal, trash = false) {
  const { id, folder } = message;
  const params = new URLSearchParams({ folder });
  if (trash) params.set('trash', '1');
  else params.set('entityKind', folder === 'drafts' ? 'draft' : 'message');
  return requestJson<{ body: string; attachments: NonNullable<ComposeInput['attachments']> }>(
    `/api/workspace/messages/${encodeURIComponent(id)}/body?${params}`,
    { signal }
  );
}

export function fetchDraftDetail(draftId: string, signal?: AbortSignal, { activeOnly = false } = {}) {
  return requestJson<{
    message: MailMessage;
    html?: string;
    bodyRevision: string | null;
    attachments: NonNullable<ComposeInput['attachments']>;
    attachmentRevision: number;
  }>(
    `/api/workspace/drafts/${encodeURIComponent(draftId)}${activeOnly ? '?active=1' : ''}`,
    { signal }
  );
}

export function fetchMailboxPage(params: URLSearchParams, signal?: AbortSignal) {
  return requestJson<{ page: MailboxPage }>(`/api/workspace/mailbox?${params}`, { signal });
}

export function fetchMailboxMetrics(identityFilter: MailboxIdentityFilter | null = null, signal?: AbortSignal) {
  const params = new URLSearchParams();
  if (identityFilter) params.set('identity', `${identityFilter.kind}:${identityFilter.id}`);
  return requestJson<{ metrics: WorkspacePayload['metrics']; metricsScope: MailboxMetricsScope }>(
    `/api/workspace/mailbox/metrics?${params}`, { signal }
  );
}

export function fetchMailLabels(signal?: AbortSignal) {
  return requestJson<{ labels: MailUserLabel[] }>('/api/workspace/labels', { signal });
}

export function createMailLabel(name: string, signal?: AbortSignal) {
  return requestJson<{ label: MailUserLabel }>('/api/workspace/labels', { method: 'POST', body: JSON.stringify({ name }), signal });
}

export function renameMailLabel(id: string, name: string, signal?: AbortSignal) {
  return requestJson<{ label: MailUserLabel }>(`/api/workspace/labels/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }), signal });
}

export function deleteMailLabel(id: string, signal?: AbortSignal) {
  return requestJson<{ deleted: boolean }>(`/api/workspace/labels/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

export function setMailMessageLabel(labelId: string, kind: MailLabelMessageKind, id: string, enabled: boolean, signal?: AbortSignal) {
  return requestJson<{ labels: MailUserLabel[] }>(`/api/workspace/labels/${encodeURIComponent(labelId)}/messages`, {
    method: enabled ? 'PUT' : 'DELETE', body: JSON.stringify({ kind, id }), signal
  });
}

export function setManyMailMessageLabels(
  labelId: string, targets: Array<{ kind: MailLabelMessageKind; id: string }>, enabled: boolean, signal?: AbortSignal
) {
  return requestJson<{ processed: number }>(`/api/workspace/labels/${encodeURIComponent(labelId)}/messages`, {
    method: 'PATCH', body: JSON.stringify({ targets, enabled }), signal
  });
}

export function createSession(input: LoginInput) {
  return requestJson<SessionResponse>('/api/workspace/session', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}

export function fetchWorkspaceSession(policy: RequestJsonPolicy = {}) {
  return requestJson<SessionResponse>('/api/workspace/session', {}, policy);
}

export function deleteSession() {
  return requestJson<SessionResponse>('/api/workspace/session', { method: 'DELETE' });
}

export function updateProfile(profile: UserProfile) {
  return requestJson<WorkspaceResponse>('/api/workspace/profile', {
    method: 'PUT',
    body: JSON.stringify(profile)
  });
}

export function persistDraft(input: ComposeInput) {
  return requestJson<MessageResponse>('/api/workspace/drafts', {
    method: 'POST',
    body: JSON.stringify(serverComposeInput(input))
  });
}

export function submitMessage(input: ComposeInput, idempotencyKey?: string) {
  return requestJson<MessageResponse>('/api/send', {
    method: 'POST',
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    body: JSON.stringify(serverComposeInput(input))
  });
}

export function retryDelivery(messageId: string) {
  return requestJson<MessageResponse>(
    `/api/workspace/messages/${encodeURIComponent(messageId)}/retry`,
    { method: 'POST' }
  );
}

export function updateMessageFlags(messageId: string, patch: MessagePatch, identityFilter: MailboxIdentityFilter | null = null) {
  const params = new URLSearchParams();
  if (identityFilter) params.set('identity', `${identityFilter.kind}:${identityFilter.id}`);
  return requestJson<MessageResponse>(
    `/api/workspace/messages/${encodeURIComponent(messageId)}/flags${params.size ? `?${params}` : ''}`,
    { method: 'PATCH', body: JSON.stringify(patch) }
  );
}

export function mutateMailbox(
  action: MailboxMutationAction,
  messageIds: string[],
  threadKeys: string[],
  scope: MailboxMutationScope
) {
  return requestJson<{ result: MailboxMutationResult }>('/api/workspace/mailbox/mutate', {
    method: 'POST',
    body: JSON.stringify({ action, ids: messageIds, threadKeys, scope })
  });
}

export function deleteMessage(messageId: string) {
  return requestJson<DeleteResponse>(
    `/api/workspace/messages/${encodeURIComponent(messageId)}`,
    { method: 'DELETE' }
  );
}

export function fetchTrash(signal?: AbortSignal, cursor: string | null = null) {
  const params = new URLSearchParams({ limit: '40' });
  if (cursor) params.set('cursor', cursor);
  return requestJson<TrashListResult>(`/api/workspace/trash?${params}`, { signal });
}

export function restoreTrashItem(messageId: string) {
  return requestJson<RestoreTrashResponse>(
    `/api/workspace/trash/${encodeURIComponent(messageId)}`,
    { method: 'POST' }
  );
}

export function permanentlyDeleteTrashItem(messageId: string) {
  return requestJson<PermanentDeleteResponse>(
    `/api/workspace/trash/${encodeURIComponent(messageId)}`,
    { method: 'DELETE' }
  );
}

export function emptyTrash() {
  return requestJson<{ deleted: number; metrics: WorkspacePayload['metrics'] }>('/api/workspace/trash', {
    method: 'POST',
    body: JSON.stringify({ action: 'empty' })
  });
}

export function setInboxCategory(ids: string[], category: import('$lib/domain/mail').MailInboxCategory | null, scope: { section: 'inbox'; identityFilter: import('$lib/domain/mail').MailboxIdentityFilter | null; category: import('$lib/domain/mail').InboxCategoryFilter }, onlyIfAutomatic = false) {
  return requestJson<{ summaries: Array<Pick<MailMessage, 'id' | 'inboxCategory' | 'inboxCategoryOverride'>> }>('/api/workspace/mailbox/categories', {
    method: 'PATCH', body: JSON.stringify({ ids, category, scope, onlyIfAutomatic })
  });
}
