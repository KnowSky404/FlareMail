import {
  fromInboundMessageId, isInboundMessageId, isValidMailboxEmail, normalizeMailboxEmail,
  type MailInboxCategory, type MailMessage
} from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { BODY_LIMITS } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { addBlockedSender, findBlockedSender, removeBlockedSender } from '$lib/server/db/blocked-senders';
import { findAccessibleInboundBody, findOwnedInboundState } from '$lib/server/db/inbound';
import { listMailLabelsForTarget, setMailMessageLabel } from '$lib/server/db/labels';
import type { SqlWritePredicate } from '$lib/server/db/write-predicate';
import { ApiError } from '$lib/server/http/api';
import { SafeHtmlError } from '$lib/server/mail/html-sanitize';
import { changeMailboxCategories } from '$lib/server/workspace/categories';
import { applyWorkspaceMailboxMutation } from '$lib/server/workspace/mailbox';
import { readBoundedWorkspaceMailText } from '$lib/server/workspace/reader-body';
import { mapInboundRow, type WorkspaceContext } from '$lib/server/workspace/shared';
import { applyWorkspaceTrashRestore } from '$lib/server/workspace/trash';

export type TelegramMailState =
  | { message: MailMessage; trashed: false; version: string | null }
  | { message: null; trashed: true; deletedAt: string; version: string | null };

export type TelegramMailMutation =
  | { kind: 'read' | 'star' | 'archive'; enabled: boolean }
  | { kind: 'category'; category: MailInboxCategory | null; fromCategory: MailInboxCategory; fromOverride: MailInboxCategory | null }
  | { kind: 'label'; labelId: string; enabled: boolean; linkedAt?: string | null }
  | { kind: 'block'; address: string; enabled: boolean; blockedAt?: string | null }
  | { kind: 'trash' }
  | { kind: 'restore'; deletedAt: string };

const maxBodyPageLength = 3500;
const maxBodyPages = 8;
const labelsPerPage = 8;

function unavailable() {
  return new ApiError(404, 'MAILBOX_MESSAGE_NOT_FOUND', 'Mail message is unavailable.');
}

function stateChanged() {
  return new ApiError(409, 'MAILBOX_STATE_CHANGED', 'The mail state changed. Open the current controls and try again.');
}

function requirePage(page: number, totalPages: number) {
  if (!Number.isSafeInteger(page) || page < 0 || page >= totalPages) {
    throw new ApiError(400, 'TELEGRAM_PAGE_INVALID', 'This page is unavailable.');
  }
}

/** Telegram notifications address inbound deliveries through their canonical mail IDs. */
export async function readTelegramMail(env: CloudflareEnv, workspace: WorkspaceContext, id: string): Promise<TelegramMailState | null> {
  if (workspace.storage !== 'd1' || !isInboundMessageId(id)) return null;
  const row = await findOwnedInboundState(env.DB, workspace.userId, fromInboundMessageId(id), {
    includeBody: false, includeTrash: true
  });
  if (!row || row.quarantined_at) return null;
  if (row.deleted_at) return { message: null, trashed: true, deletedAt: row.deleted_at, version: row.state_version };
  return { message: { ...mapInboundRow(row, workspace.profile), body: '' }, trashed: false, version: row.state_version };
}

function paginateBody(body: string) {
  const pages: string[] = [];
  let offset = 0;
  while (offset < body.length && pages.length < maxBodyPages) {
    let end = Math.min(offset + maxBodyPageLength, body.length);
    if (end < body.length && body.charCodeAt(end - 1) >= 0xd800 && body.charCodeAt(end - 1) <= 0xdbff) end--;
    pages.push(body.slice(offset, end));
    offset = end;
  }
  return { pages: pages.length ? pages : [''], truncated: offset < body.length };
}

export async function readTelegramBodyPage(env: CloudflareEnv, workspace: WorkspaceContext, id: string, page: number, signal?: AbortSignal) {
  requirePage(page, maxBodyPages);
  if (workspace.storage !== 'd1' || !isInboundMessageId(id)) throw unavailable();
  const entityId = fromInboundMessageId(id);
  const row = await findAccessibleInboundBody(env.DB, workspace.userId, entityId, BODY_LIMITS.projectionHtmlBytes);
  if (!row) throw unavailable();
  let mailText: Awaited<ReturnType<typeof readBoundedWorkspaceMailText>>;
  try {
    mailText = await readBoundedWorkspaceMailText(env, {
      ownerId: workspace.userId, entityType: 'email_message', entityId, pointer: row.body_object_id,
      text: row.text_body, html: row.html_body
    }, signal);
  } catch (error) {
    // Complex HTML has no safe text fallback. Keep the authenticated Web reader available.
    if (!(error instanceof SafeHtmlError)) throw error;
    mailText = { body: '', truncated: true };
  }
  if (row.body_object_id) {
    const current = await findOwnedInboundState(env.DB, workspace.userId, entityId, { includeBody: false });
    if (!current || current.quarantined_at) throw unavailable();
  }
  const safeText = mailText.body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '');
  const { pages, truncated } = paginateBody(safeText);
  requirePage(page, pages.length);
  const possibleInlineProjection = !row.body_object_id && !row.text_body.trim() &&
    utf8ByteLength(row.html_body) >= BODY_LIMITS.projectionHtmlBytes;
  return { text: pages[page], page, totalPages: pages.length, truncated: mailText.truncated || truncated || possibleInlineProjection };
}

export async function getTelegramSenderStatus(env: CloudflareEnv, workspace: WorkspaceContext, id: string) {
  const mail = await readTelegramMail(env, workspace, id);
  if (!mail?.message || !isValidMailboxEmail(mail.message.fromEmail)) return null;
  // Inbound stores the MIME From when present and the envelope sender only when absent.
  const address = normalizeMailboxEmail(mail.message.fromEmail);
  const rule = await findBlockedSender(env.DB, workspace.userId, address);
  return { address, blocked: Boolean(rule), blockedAt: rule?.createdAt ?? null };
}

export async function listTelegramMailLabels(env: CloudflareEnv, workspace: WorkspaceContext, id: string, page: number) {
  const mail = await readTelegramMail(env, workspace, id);
  if (!mail?.message) throw unavailable();
  const labels = await listMailLabelsForTarget(env.DB, workspace.userId, { kind: 'inbound', id: fromInboundMessageId(id) });
  const totalPages = Math.max(1, Math.ceil(labels.length / labelsPerPage));
  requirePage(page, totalPages);
  const items = labels.slice(page * labelsPerPage, (page + 1) * labelsPerPage);
  return { items: items.map((label) => ({ ...label, enabled: label.linkedAt !== null })), page, totalPages };
}

export async function mutateTelegramMail(
  env: CloudflareEnv, workspace: WorkspaceContext, id: string, action: TelegramMailMutation,
  assertAuthorized?: () => Promise<void>, expectedVersion?: string | null, writeAuthorization?: SqlWritePredicate
): Promise<TelegramMailState | null> {
  const current = await readTelegramMail(env, workspace, id);
  if (!current) throw unavailable();
  if (expectedVersion !== undefined && current.version !== expectedVersion) throw stateChanged();
  if (action.kind === 'restore') {
    if (!current.trashed || current.deletedAt !== action.deletedAt) throw stateChanged();
    await applyWorkspaceTrashRestore(env, workspace, id, {
      beforeWrite: assertAuthorized, expectedInboundDeletion: { deletedAt: action.deletedAt, version: current.version }, writeAuthorization
    });
    return readTelegramMail(env, workspace, id);
  }
  if (current.trashed) throw unavailable();
  const message = current.message;
  const identityFilter = message.recipientAddressId ? { kind: 'address' as const, id: message.recipientAddressId } : null;
  switch (action.kind) {
    case 'category':
      if (message.archivedAt || message.inboxCategory !== action.fromCategory ||
        message.inboxCategoryOverride !== action.fromOverride) throw stateChanged();
      await changeMailboxCategories(env, workspace, {
        ids: [id], category: action.category, scope: { section: 'inbox', category: action.fromCategory, identityFilter }
      }, { beforeWrite: assertAuthorized, expectedInboundState: { version: current.version, override: action.fromOverride }, writeAuthorization });
      break;
    case 'block': {
      if (!isValidMailboxEmail(message.fromEmail) || normalizeMailboxEmail(message.fromEmail) !== action.address) throw stateChanged();
      await assertAuthorized?.();
      const target = { inboundId: fromInboundMessageId(id), version: current.version, writeAuthorization };
      if (action.enabled) await addBlockedSender(env.DB, workspace.userId, action.address, target);
      else await removeBlockedSender(env.DB, workspace.userId, action.address, { ...target, expectedBlockedAt: action.blockedAt });
      break;
    }
    case 'label':
      await setMailMessageLabel(env.DB, workspace.userId, action.labelId, { kind: 'inbound', id: fromInboundMessageId(id) }, action.enabled, {
        beforeWrite: assertAuthorized, expectedInboundVersion: current.version, expectedLinkedAt: action.linkedAt, writeAuthorization
      });
      break;
    case 'read':
    case 'star':
    case 'archive':
    case 'trash': {
      if ((action.kind === 'read' && message.read === action.enabled) ||
        (action.kind === 'star' && message.starred === action.enabled) ||
        (action.kind === 'archive' && Boolean(message.archivedAt) === action.enabled)) throw stateChanged();
      const command = action.kind === 'trash' || action.enabled ? action.kind :
        ({ read: 'unread', star: 'unstar', archive: 'unarchive' } as const)[action.kind];
      await applyWorkspaceMailboxMutation(env, workspace, {
        action: command, messageIds: [id],
        scope: { section: message.archivedAt ? 'archive' : 'inbox', identityFilter, threadScope: 'selected' }
      }, { beforeWrite: assertAuthorized, expectedInboundVersion: current.version, writeAuthorization });
      break;
    }
  }
  return readTelegramMail(env, workspace, id);
}
