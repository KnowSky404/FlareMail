import { ApiError } from '$lib/server/http/api';
import type { ComposeInput } from '$lib/domain/mail';
import type { WorkspaceDraftRow } from './shared';

export type DraftVersion = { expectedUpdatedAt: string; bodyRevision: string | null };

function invalid(): never {
  throw new ApiError(400, 'DRAFT_VERSION_INVALID', '草稿范围或版本无效。');
}

function token(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

export function typedDraftScope(url: URL, operation: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH') {
  const query = new URLSearchParams(url.search);
  if (operation === 'GET' && query.size === 1 && query.get('active') === '1') return false;
  const attachment = operation !== 'GET' && operation !== 'POST';
  for (const key of query.keys()) if (query.getAll(key).length !== 1) invalid();
  if (operation === 'PUT') {
    query.delete('filename');
    query.delete('size');
  }
  if (operation === 'PUT' || operation === 'DELETE') query.delete('attachmentRevision');
  if (!query.size) return false;
  if (query.get('entityKind') !== 'draft' || query.get('folder') !== 'drafts'
    || query.size !== (attachment ? 4 : 2)) invalid();
  if (attachment && (!token(query.get('expectedUpdatedAt')) || !token(query.get('bodyRevision')))) invalid();
  return true;
}

export function attachmentVersion(url: URL, operation: 'PUT' | 'DELETE' | 'PATCH'): DraftVersion | undefined {
  if (!typedDraftScope(url, operation)) return undefined;
  const body = url.searchParams.get('bodyRevision')!;
  return { expectedUpdatedAt: url.searchParams.get('expectedUpdatedAt')!, bodyRevision: body === 'null' ? null : body };
}

export function validateDraftVersion(input: ComposeInput, typed: boolean) {
  const { draftId, bodyRevision, expectedUpdatedAt, attachmentRevision, overwrite, saveAsCopy } = input;
  if ((draftId !== undefined && !token(draftId))
    || (bodyRevision !== undefined && bodyRevision !== null && !token(bodyRevision))
    || (expectedUpdatedAt !== undefined && !token(expectedUpdatedAt))
    || (attachmentRevision !== undefined && (!Number.isSafeInteger(attachmentRevision) || attachmentRevision < 0))
    || (overwrite !== undefined && typeof overwrite !== 'boolean')
    || (saveAsCopy !== undefined && typeof saveAsCopy !== 'boolean')
    || (overwrite && (!draftId || saveAsCopy))
    || (!draftId && !saveAsCopy && (expectedUpdatedAt || bodyRevision || attachmentRevision))
    || ['ownerUserId', 'userId', 'entityKind', 'folder', 'status', 'id'].some((key) => key in input)
    || (typed && (!draftId || !expectedUpdatedAt || bodyRevision === undefined || attachmentRevision === undefined
      || overwrite !== undefined || saveAsCopy !== undefined))) invalid();
}

export function nextDraftTime(previous?: string) {
  return new Date(previous ? Math.max(Date.now(), Date.parse(previous) + 1) : Date.now()).toISOString();
}

export function draftReceipt(ownerUserId: string, row: Pick<WorkspaceDraftRow, 'id' | 'updated_at' | 'body_object_id' | 'attachment_revision'>) {
  return {
    version: 1, ownerUserId, entityKind: 'draft', folder: 'drafts', id: row.id, status: 'active',
    updatedAt: row.updated_at, bodyRevision: row.body_object_id ?? null, attachmentRevision: row.attachment_revision ?? 0
  } as const;
}

export function draftOutcomeUnknown(draftId: string) {
  return new ApiError(503, 'DRAFT_SAVE_UNKNOWN', '无法确认保存结果，请先重新载入草稿。', undefined, { draftId }, false);
}
