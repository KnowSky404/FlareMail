import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { findActiveSessionCapability } from '$lib/server/db/sessions';
import type { WorkspaceContext } from './shared';
import type {
  DeliveryStatus,
  InboxCategoryFilter,
  MailFolder,
  MailboxEntityKind,
  MailboxFilter,
  MailboxIdentityFilter,
  MailboxSection,
  MailSearchQuery
} from '$lib/domain/mail';
import { normalizeInboxCategory, isInboxCategoryFilter, parseMailSearchQuery, SearchQueryParseError } from '$lib/domain/mail';
import { boundedUtf8 } from '$lib/domain/utf8';
import { ApiError } from '$lib/server/http/api';

export const defaultMailboxPageSize = 40;
export const maxMailboxPageSize = 100;
/** D1's maximum LIKE/GLOB pattern size, including both wildcard markers. */
export const maxD1LikePatternBytes = 50;

const folders = new Set<MailFolder>(['inbox', 'sent', 'drafts']);
const filters = new Set<MailboxFilter>(['all', 'unread', 'starred', 'attention']);
const deliveryStatuses = new Set<DeliveryStatus>([
  'draft', 'queued', 'submitting', 'submitted', 'sent', 'delivered', 'delayed',
  'bounced', 'failed', 'complained', 'suppressed'
]);

/** Build the only LIKE pattern accepted by the pre-FTS fallback. */
export function buildD1LikeSearchPattern(query: string): string {
  const pattern = `%${query.toLocaleLowerCase()}%`;
  if (!boundedUtf8(pattern, maxD1LikePatternBytes).ok) {
    throw new ApiError(
      400,
      'QUERY_PATTERN_TOO_LARGE',
      '搜索内容的 UTF-8 字节数超过当前搜索限制。',
      { query: [`当前搜索最多支持 ${maxD1LikePatternBytes - 2} 个 UTF-8 字节。`] }
    );
  }
  return pattern;
}

interface MailboxPosition {
  timestamp: string;
  id: string;
  entityKind: MailboxEntityKind;
}

export interface MailboxCursor extends MailboxPosition, MailboxCursorContext {
  version: 3;
  folder: MailboxQuery['folder'];
  section: MailboxSection;
  mac: string;
}

export interface MailboxCursorContext {
  category?: InboxCategoryFilter;
  query: string;
  filter: MailboxFilter;
  identityFilter?: MailboxIdentityFilter | null;
  deliveryStatus: DeliveryStatus | null;
  labelId?: string | null;
}

export interface MailboxQuery extends MailboxCursorContext {
  folder: MailFolder | 'starred' | 'label';
  section?: MailboxSection;
  cursor: MailboxCursor | null;
  limit: number;
  search: MailSearchQuery | null;
}

export function parseIdentityFilter(value: string | null): MailboxIdentityFilter | null {
  if (value === null || value === '') return null;
  const separator = value.indexOf(':');
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (
    separator <= 0 ||
    (kind !== 'domain' && kind !== 'address') ||
    !/^[A-Za-z0-9:._-]{1,128}$/u.test(id)
  ) {
    throw new ApiError(400, 'INVALID_IDENTITY_FILTER', '邮件地址筛选无效。', {
      identity: ['请从已配置的域名或邮件地址中选择。']
    });
  }
  return { kind, id };
}

const maxCursorLength = 4096;

function invalidCursor() {
  return new ApiError(400, 'INVALID_CURSOR', '分页游标无效或与当前查询不匹配。', {
    cursor: ['请刷新列表并使用最新响应的 nextCursor。']
  });
}

// D1 compares the stored text. Only expand whole seconds for calendar validation.
export function cursorTimestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length > 27) throw invalidCursor();
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value)
    ? value.slice(0, -1) + '.000Z'
    : value;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) throw invalidCursor();
  return value;
}

/** One canonical representation for all views, including legacy category aliases. */
function cursorPayload(scope: MailboxCursorContext & Pick<MailboxQuery, 'folder' | 'section'>, position: MailboxPosition) {
  return {
    version: 3 as const, folder: scope.folder, section: scope.section ?? scope.folder,
    query: scope.query, filter: scope.filter, category: scope.category ?? 'all',
    identityFilter: scope.identityFilter ? { kind: scope.identityFilter.kind, id: scope.identityFilter.id } : null,
    deliveryStatus: scope.deliveryStatus, labelId: scope.labelId ?? null,
    timestamp: cursorTimestamp(position.timestamp), id: position.id, entityKind: position.entityKind
  };
}

type CursorBinding = { userId: string; sessionId: string; tokenHash: string };

function cursorMac(binding: CursorBinding, payload: ReturnType<typeof cursorPayload>) {
  return createHmac('sha256', binding.tokenHash)
    .update(JSON.stringify(['flaremail-mailbox-v3', binding.userId, binding.sessionId, payload]))
    .digest('base64url');
}

function serializeCursor(cursor: MailboxCursor) {
  const encoded = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  if (encoded.length > maxCursorLength) throw invalidCursor();
  return encoded;
}

type CursorInput = MailboxPosition & MailboxCursorContext & Pick<MailboxQuery, 'folder' | 'section'>;

export function encodeMailboxCursor(cursor: CursorInput, binding: CursorBinding) {
  const payload = cursorPayload(cursor, cursor);
  return serializeCursor({ ...payload, mac: cursorMac(binding, payload) });
}

/** Structural and scope checks only. Verify the MAC before using any seek key. */
export function decodeMailboxCursor(
  value: string,
  folder: MailboxQuery['folder'],
  section: MailboxSection,
  expected: MailboxCursorContext
): MailboxCursor {
  if (!value || value.length > maxCursorLength || !/^[A-Za-z0-9_-]+$/u.test(value)) throw invalidCursor();
  try {
    const bytes = Buffer.from(value, 'base64url');
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as MailboxCursor;
    if (typeof parsed.id !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/u.test(parsed.id) ||
      !['message', 'draft', 'inbound'].includes(parsed.entityKind) ||
      typeof parsed.mac !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(parsed.mac)) throw invalidCursor();
    // Rebuild from validated request fields. This also rejects missing/extra keys,
    // duplicate JSON keys, noncanonical base64url and pre-v3 cursors.
    const cursor = { ...cursorPayload({ ...expected, folder, section }, parsed), mac: parsed.mac };
    if (serializeCursor(cursor) !== value) throw invalidCursor();
    return cursor;
  } catch {
    throw invalidCursor();
  }
}

export function verifyMailboxCursor(query: MailboxQuery, binding: CursorBinding) {
  if (!query.cursor) return;
  const expected = cursorMac(binding, cursorPayload(query, query.cursor));
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(query.cursor.mac))) throw invalidCursor();
}

/** Use the existing active-session capability, only when consuming or issuing a cursor. */
export async function mailboxPager(db: D1Database, workspace: WorkspaceContext, query: MailboxQuery) {
  async function getBinding() {
    const session = await findActiveSessionCapability(db, workspace.id);
    if (!session?.token_hash || session.user_id !== workspace.userId) throw invalidCursor();
    return { userId: workspace.userId, sessionId: workspace.id, tokenHash: session.token_hash };
  }
  const binding = query.cursor ? await getBinding() : null;
  if (binding) verifyMailboxCursor(query, binding);
  return async (position: MailboxPosition) =>
    encodeMailboxCursor({ ...query, ...position }, binding ?? await getBinding());
}

export function parseMailboxQuery(params: URLSearchParams): MailboxQuery {
  if (params.getAll('cursor').length > 1) throw invalidCursor();
  if (['folder', 'section', 'label', 'category', 'filter', 'query', 'q', 'identity', 'status', 'limit']
    .some((key) => params.getAll(key).length > 1) || (params.has('q') && params.has('query'))) {
    throw new ApiError(400, 'INVALID_MAILBOX_QUERY', '邮件查询参数不能重复。');
  }
  const folderValue = params.get('folder') ?? 'inbox';
  const sectionValue = params.get('section') ?? folderValue;
  if (folderValue !== 'archive' && folderValue !== 'starred' && folderValue !== 'label' && !folders.has(folderValue as MailFolder)) {
    throw new ApiError(400, 'INVALID_FOLDER', '邮件文件夹无效。', {
      folder: ['仅支持 inbox、sent、drafts、archive、starred 或 label。']
    });
  }
  const section = sectionValue as MailboxSection;
  if (!['inbox', 'sent', 'drafts', 'archive', 'starred', 'label'].includes(section)) {
    throw new ApiError(400, 'INVALID_SECTION', '邮件分区无效。');
  }
  const folder = section === 'archive' ? 'inbox' : folderValue as MailFolder | 'starred' | 'label';
  if (folderValue !== section && !(section === 'archive' && folderValue === 'inbox')) {
    throw new ApiError(400, 'INVALID_SECTION', '邮件分区与文件夹不匹配。');
  }
  const labelId = params.get('label');
  if (section === 'label' && (!labelId || !/^[A-Za-z0-9:._-]{1,128}$/u.test(labelId))) {
    throw new ApiError(400, 'INVALID_LABEL_ID', '请选择有效标签。');
  }
  if (section !== 'label' && labelId !== null) {
    throw new ApiError(400, 'INVALID_LABEL_ID', '仅标签分区支持标签筛选。');
  }

  const category = normalizeInboxCategory(params.get('category') ?? 'all');
  if (!isInboxCategoryFilter(category) || (category !== 'all' && section !== 'inbox')) {
    throw new ApiError(400, 'INVALID_INBOX_CATEGORY', '收件箱分类无效或不适用于当前分区。');
  }

  const filterValue = params.get('filter') ?? 'all';
  if (!filters.has(filterValue as MailboxFilter) || (filterValue === 'attention' && (section !== 'sent' || folder !== 'sent'))) {
    throw new ApiError(400, 'INVALID_FILTER', '邮件筛选条件无效。', {
      filter: ['仅支持 all、unread、starred，或已发送邮件的 attention。']
    });
  }

  const query = (params.get('query') ?? params.get('q') ?? '').trim();
  if (query.length > 200) {
    throw new ApiError(400, 'QUERY_TOO_LONG', '搜索内容不能超过 200 个字符。', {
      query: ['最多输入 200 个字符。']
    });
  }
  let search: MailSearchQuery | null = null;
  if (query) {
    try {
      search = parseMailSearchQuery(query);
    } catch (error) {
      if (!(error instanceof SearchQueryParseError)) throw error;
      const messages: Record<SearchQueryParseError['code'], string> = {
        input_too_large: '搜索表达式过长。',
        too_many_tokens: '搜索条件过多。',
        malformed_quotes: '搜索表达式中的引号不完整。',
        unknown_operator: '搜索表达式包含不支持的操作符。',
        missing_value: '搜索操作符缺少值。',
        invalid_value: '搜索操作符的值无效。',
        invalid_date: '日期必须使用 YYYY-MM-DD 格式。',
        invalid_status: '投递状态无效。'
      };
      throw new ApiError(400, 'INVALID_SEARCH_QUERY', messages[error.code], {
        query: [messages[error.code]]
      });
    }
  }

  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? defaultMailboxPageSize : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxMailboxPageSize) {
    throw new ApiError(400, 'INVALID_LIMIT', `分页大小必须是 1 到 ${maxMailboxPageSize} 的整数。`, {
      limit: [`请输入 1 到 ${maxMailboxPageSize}。`]
    });
  }

  const statusValue = params.get('status');
  if (statusValue && (section !== 'sent' || !deliveryStatuses.has(statusValue as DeliveryStatus))) {
    throw new ApiError(400, 'INVALID_DELIVERY_STATUS', '投递状态筛选无效。', {
      status: ['投递状态仅适用于已发送邮件。']
    });
  }

  const deliveryStatus = statusValue ? statusValue as DeliveryStatus : null;
  const identityFilter = parseIdentityFilter(params.get('identity'));
  const cursorValue = params.get('cursor');
  const scope = { folder, section, query, filter: filterValue as MailboxFilter, identityFilter, deliveryStatus, labelId, category };
  return {
    ...scope, limit, search,
    cursor: cursorValue === null ? null : decodeMailboxCursor(cursorValue, folder, section, scope)
  };
}
