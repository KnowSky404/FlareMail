import { bulkTrashFence } from '$lib/server/db/trash-restore';
import { draftGuardFailed as changeGuardFailed } from '$lib/server/db/drafts';
import type { SqlWritePredicate } from '$lib/server/db/write-predicate';
import { inboxCategorySql } from '$lib/server/db/inbox-categories';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { ApiError } from '$lib/server/http/api';
import { hasWorkspaceCoreTables } from '$lib/server/db/capabilities';
import { attachMailLabels, requireMailLabel } from '$lib/server/db/labels';
import { listMailboxIdentityOptions, mailboxIdentityFilterExists } from '$lib/server/db/mail-identities';
import { buildFtsSearchPlan, buildLabelSearchPredicate } from '$lib/server/search/fts';
import {
  cursorOperator,
  getMailboxMetrics,
  listDraftPage,
  listWorkspaceMessagePage,
  mapPageDeliveryStatus
} from '$lib/server/db/mailbox';
import {
  buildMailboxMutationStatements,
  listOwnedMailboxMutationRows,
  resolveOwnedMailboxThreadMessageIds
} from '$lib/server/db/messages';
import { findSessionJoin, findSessionJoinByTokenHash, type SessionAuthContext } from '$lib/server/db/sessions';
import {
  mapDraftRow,
  mapInboundRow,
  mapUserRowToProfile,
  mapWorkspaceMessageRow,
  serializeWorkspace,
  type WorkspaceInboundRow,
  type WorkspaceContext,
  type WorkspaceSession
} from '$lib/server/workspace/shared';
import { mailboxPager, parseMailboxQuery, type MailboxQuery } from '$lib/server/workspace/mailbox-query';
import type {
  DeliveryStatus,
  InboxCategoryFilter,
  MailFolder,
  MailMessage,
  MailboxEntityKind,
  MailboxFilter,
  MailboxMessageSummary,
  MailboxMovement,
  MailboxMutationAction,
  MailboxMutationScope,
  MailboxMutationSection,
  MailboxMutationResult,
  MailboxPage,
  MailboxSection,
  MailboxState,
  MailSearchQuery,
  WorkspaceMetrics,
  WorkspaceSnapshot
} from '$lib/domain/mail';
import { getMailThreadGroups, isInboxCategoryFilter, isInboundMessageId, parseMailSearchQuery } from '$lib/domain/mail';

export function parseArchiveMailboxQuery(params: URLSearchParams): MailboxQuery {
  const normalized = new URLSearchParams(params);
  normalized.set('folder', 'inbox');
  normalized.set('section', 'archive');
  return parseMailboxQuery(normalized);
}

export { serializeWorkspace };

export interface WorkspaceSnapshotOptions {
  category?: InboxCategoryFilter;
  activeFolder?: MailboxSection;
  limit?: number;
  query?: string;
  filter?: MailboxFilter;
  identityFilter?: MailboxPage['identityFilter'];
  deliveryStatus?: DeliveryStatus | null;
  labelId?: string | null;
}

const maxMailboxMutationIds = 100;
const mailboxMutationFilters = new Set<MailboxFilter>(['all', 'unread', 'starred', 'attention']);
const mailboxMutationDeliveryStatuses = new Set<DeliveryStatus>([
  'draft', 'queued', 'submitting', 'submitted', 'sent', 'delivered', 'delayed',
  'bounced', 'failed', 'complained', 'suppressed'
]);

export interface WorkspaceMailboxMutationInput {
  action: MailboxMutationAction;
  messageIds: string[];
  threadKeys?: string[];
  scope: MailboxMutationScope;
}

const mailboxMutationSections = new Set<MailboxMutationSection>(['inbox', 'sent', 'archive', 'starred', 'label']);
const mailboxThreadScopes = new Set(['selected', 'filtered', 'owner']);

function isValidIdentityFilter(value: unknown): value is NonNullable<MailboxMutationScope['identityFilter']> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    ('kind' in value) && (value.kind === 'domain' || value.kind === 'address') &&
    ('id' in value) && typeof value.id === 'string' && /^[A-Za-z0-9:._-]{1,128}$/u.test(value.id);
}

async function resolveFilteredMailboxThreadIds(
  db: D1Database,
  userId: string,
  scope: MailboxMutationScope,
  threadKeys: string[],
  search: ReturnType<typeof parseMailSearchQuery> | null,
  unthreadedIds?: string[]
) {
  const repositoryQuery = {
    folder: scope.section === 'sent' ? 'sent' as const : 'inbox' as const,
    section: scope.section,
    category: scope.category,
    limit: maxMailboxMutationIds + 1,
    query: scope.query ?? '',
    search,
    filter: scope.filter ?? 'all',
    identityFilter: scope.identityFilter,
    deliveryStatus: scope.deliveryStatus ?? null,
    threadKeys,
    unthreadedIds
  };
  const workspacePage = await listWorkspaceMessagePage(db, userId, repositoryQuery);
  const workspaceIds = (workspacePage.results ?? []).map((row) => row.id);
  if (scope.section === 'sent') return workspaceIds;
  const inboundPage = await listInboundMessageSummaryPage(db, userId, repositoryQuery);
  return [...new Set([
    ...workspaceIds,
    ...(inboundPage.results ?? []).map((row) => `email:${row.email_id}`)
  ])];
}

export async function mutateWorkspaceMailbox(
  env: CloudflareEnv,
  workspace: WorkspaceContext,
  input: WorkspaceMailboxMutationInput
): Promise<MailboxMutationResult> {
  const result = await applyWorkspaceMailboxMutation(env, workspace, input);
  const { identityFilter } = result.scope;
  return {
    ...result, metrics: await getMailboxMetrics(env.DB, workspace.userId, identityFilter), metricsScope: { identityFilter }
  };
}

export async function applyWorkspaceMailboxMutation(
  env: CloudflareEnv,
  workspace: WorkspaceContext,
  input: WorkspaceMailboxMutationInput,
  options: { beforeWrite?: () => Promise<void>; expectedInboundVersion?: string | null; writeAuthorization?: SqlWritePredicate } = {}
): Promise<Omit<MailboxMutationResult, 'metrics' | 'metricsScope'>> {
  const suppliedScope = input.scope as MailboxMutationScope | undefined;
  if (!suppliedScope || typeof suppliedScope !== 'object' ||
    !mailboxMutationSections.has(suppliedScope.section) ||
    !Object.prototype.hasOwnProperty.call(suppliedScope, 'identityFilter')) {
    throw new ApiError(400, 'MAILBOX_SCOPE_REQUIRED', '批量操作必须声明当前邮件分区和地址筛选范围。');
  }
  if (!mailboxThreadScopes.has(suppliedScope.threadScope)) {
    throw new ApiError(400, 'MAILBOX_THREAD_SCOPE_REQUIRED', '批量操作必须明确选择已选邮件、当前筛选会话或整个 Owner 会话。');
  }
  if (suppliedScope.identityFilter !== null && !isValidIdentityFilter(suppliedScope.identityFilter)) {
    throw new ApiError(400, 'INVALID_MAILBOX_SCOPE', '批量操作的地址筛选范围无效。');
  }
  if (suppliedScope.category !== undefined && (!isInboxCategoryFilter(suppliedScope.category) ||
    (suppliedScope.category !== 'all' && suppliedScope.section !== 'inbox'))) {
    throw new ApiError(400, 'INVALID_INBOX_CATEGORY', '批量操作的收件箱分类范围无效。');
  }
  const directIds = [...new Set(input.messageIds.map((id) => id.trim()).filter(Boolean))];
  const threadKeys = [...new Set((input.threadKeys ?? []).map((key) => key.trim()).filter(Boolean))];
  if (directIds.length > maxMailboxMutationIds || threadKeys.length > maxMailboxMutationIds) {
    throw new ApiError(400, 'MAILBOX_SELECTION_TOO_LARGE', `一次最多操作 ${maxMailboxMutationIds} 封邮件。`);
  }
  if (suppliedScope.threadScope === 'selected' && threadKeys.length) {
    throw new ApiError(400, 'INVALID_MAILBOX_THREAD_SELECTION', '仅操作已选邮件时不能同时提交会话范围。');
  }
  if ((suppliedScope.threadScope === 'filtered' || suppliedScope.threadScope === 'owner') && !threadKeys.length) {
    throw new ApiError(400, 'MAILBOX_THREAD_SELECTION_REQUIRED', '会话操作必须提交当前范围内已选邮件对应的会话。');
  }
  if ((suppliedScope.section === 'starred' || suppliedScope.section === 'label') && suppliedScope.threadScope !== 'selected') {
    throw new ApiError(400, 'INVALID_MAILBOX_THREAD_SELECTION', '跨文件夹视图只支持明确选中的邮件。');
  }
  if (suppliedScope.section === 'label'
    ? typeof suppliedScope.labelId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/u.test(suppliedScope.labelId)
    : suppliedScope.labelId !== undefined) {
    throw new ApiError(400, 'INVALID_MAILBOX_LABEL_SCOPE', '批量操作的标签范围无效。');
  }
  if (suppliedScope.threadScope === 'filtered' && (
    typeof suppliedScope.query !== 'string' || suppliedScope.query.length > 200 ||
    !mailboxMutationFilters.has(suppliedScope.filter as MailboxFilter) ||
    (suppliedScope.filter === 'attention' && suppliedScope.section !== 'sent') ||
    (suppliedScope.deliveryStatus !== undefined && suppliedScope.deliveryStatus !== null &&
      (suppliedScope.section !== 'sent' || !mailboxMutationDeliveryStatuses.has(suppliedScope.deliveryStatus)))
  )) {
    throw new ApiError(400, 'INVALID_MAILBOX_FILTER_SCOPE', '当前筛选会话的搜索或筛选范围无效。');
  }

  const scope: MailboxMutationScope = {
    section: suppliedScope.section,
    identityFilter: suppliedScope.identityFilter,
    threadScope: suppliedScope.threadScope,
    ...(suppliedScope.category !== undefined ? { category: suppliedScope.category } : {}),
    ...(suppliedScope.section === 'label' ? { labelId: suppliedScope.labelId } : {}),
    ...(suppliedScope.threadScope === 'filtered' ? {
      query: suppliedScope.query,
      filter: suppliedScope.filter,
      deliveryStatus: suppliedScope.deliveryStatus ?? null
    } : {})
  };
  if (scope.identityFilter && !(await mailboxIdentityFilterExists(env.DB, workspace.userId, scope.identityFilter))) {
    throw new ApiError(404, 'MAIL_IDENTITY_NOT_FOUND', '所选邮件身份不存在或不属于当前工作区。');
  }
  if (scope.section === 'label') await requireMailLabel(env.DB, workspace.userId, scope.labelId!);

  const search = scope.query ? parseMailSearchQuery(scope.query) : null;
  let deliveryStatuses: readonly DeliveryStatus[] | null = search?.filters.status.length ? search.filters.status : null;
  if (scope.deliveryStatus) deliveryStatuses = deliveryStatuses?.filter((status) => status === scope.deliveryStatus) ?? [scope.deliveryStatus];
  const filteredDelivery = scope.threadScope === 'filtered' && scope.section === 'sent' &&
    (scope.filter === 'attention' || deliveryStatuses !== null);
  const anchorScope = filteredDelivery ? { ...scope, filter: 'all' as const } : scope;
  const fence = input.action === 'trash' ? await bulkTrashFence(env.DB) : null;
  const directRows = directIds.length
    ? await listOwnedMailboxMutationRows(env.DB, workspace.userId, directIds, anchorScope)
    : [];
  if (directRows.length !== directIds.length || directIds.some((id) => !directRows.some((row) => row.id === id))) {
    throw new ApiError(404, 'MAILBOX_MESSAGE_NOT_FOUND', '所选邮件不存在或不属于声明的邮件范围。');
  }
  if (threadKeys.length) {
    const selectedThreadKeys = new Set(directRows.map((row) => row.thread_key).filter((key): key is string => Boolean(key)));
    if (threadKeys.some((key) => !selectedThreadKeys.has(key))) {
      throw new ApiError(400, 'INVALID_MAILBOX_THREAD_SELECTION', '线程必须来自当前声明范围内已选的邮件。');
    }
  }

  const selectedWithoutThread = directRows.filter((row) => !row.thread_key).map((row) => row.id);
  const filterUnthreaded = scope.threadScope === 'filtered' && scope.section === 'sent';
  const resolvedIds = scope.threadScope === 'filtered'
    ? await resolveFilteredMailboxThreadIds(
      env.DB, workspace.userId, scope, threadKeys, search, filterUnthreaded ? selectedWithoutThread : undefined
    )
    : scope.threadScope === 'owner'
      ? await resolveOwnedMailboxThreadMessageIds(
      env.DB,
      workspace.userId,
      threadKeys,
      input.action,
      maxMailboxMutationIds
    )
      : [];
  const explicitIds = scope.threadScope === 'filtered' ? selectedWithoutThread : directIds;
  const expanded = new Set(filterUnthreaded ? resolvedIds : [...explicitIds, ...resolvedIds]);
  const skippedSelected = filteredDelivery ? directIds.filter((id) => !expanded.has(id)).length : 0;
  const messageIds = [...expanded];
  if (messageIds.length === 0 && !skippedSelected) throw new ApiError(400, 'MAILBOX_SELECTION_EMPTY', '请选择至少一封邮件。');
  if (messageIds.length > maxMailboxMutationIds) {
    throw new ApiError(400, 'MAILBOX_SELECTION_TOO_LARGE', `一次最多操作 ${maxMailboxMutationIds} 封邮件。`);
  }

  const writeScope = scope.threadScope === 'owner' ? null : {
    ...scope, deliveryStatuses, ...(filteredDelivery ? { search } : {})
  };
  const rows = await listOwnedMailboxMutationRows(env.DB, workspace.userId, messageIds, writeScope);
  const owned = new Map(rows.map((row) => [row.id, row]));
  if (!filteredDelivery && (rows.length !== messageIds.length || messageIds.some((id) => !owned.has(id)))) {
    throw new ApiError(404, 'MAILBOX_MESSAGE_NOT_FOUND', '所选邮件不存在或不属于声明的邮件范围。');
  }
  if (threadKeys.length) {
    const members = [...new Map([...directRows, ...rows].map((row) => [row.id, row.thread_message])).values()];
    const groups = getMailThreadGroups(members);
    const selectedGroups = new Set(directRows.map((row) => groups.get(row.id)));
    if (rows.some((row) => !directIds.includes(row.id) && (row.thread_ambiguous || !selectedGroups.has(groups.get(row.id))))) {
      throw new ApiError(409, 'AMBIGUOUS_MAILBOX_THREAD', '该线程包含无法可靠归组的邮件，请仅操作所选邮件。');
    }
  }
  if ((input.action === 'archive' || input.action === 'unarchive') && rows.some((row) => row.folder !== 'inbox')) {
    throw new ApiError(400, 'MAILBOX_ACTION_INVALID', '只有收件箱邮件支持归档操作。');
  }

  const timestamp = new Date().toISOString();
  const writeIds = filteredDelivery ? rows.map(({ id }) => id) : messageIds;
  if (options.writeAuthorization && (writeIds.length !== 1 || !isInboundMessageId(writeIds[0]))) {
    throw new ApiError(400, 'MAILBOX_ACTION_INVALID', 'This operation requires one inbound email.');
  }
  const statements = buildMailboxMutationStatements(env.DB, workspace.userId, writeIds, input.action, timestamp, writeScope, options);
  if (statements.length) await options.beforeWrite?.();
  let writes: D1Result[];
  try {
    writes = statements.length ? await env.DB.batch(fence ? [fence, ...statements] : statements) : [];
  } catch (error) {
    if (fence && changeGuardFailed(error)) throw new ApiError(409, 'MAILBOX_STATE_CHANGED', '恢复操作已改变邮件范围，请重新选择。');
    throw error;
  }
  const firstWrite = writes[fence ? 1 : 0];
  if ((options.expectedInboundVersion !== undefined || options.writeAuthorization) && !firstWrite?.meta.changes) {
    throw new ApiError(409, 'MAILBOX_STATE_CHANGED', 'The mail state changed. Open the current controls and try again.');
  }
  if (messageIds.length === 1 && (input.action === 'archive' || input.action === 'unarchive') && !firstWrite?.meta.changes) {
    throw new ApiError(404, 'MAILBOX_MESSAGE_NOT_FOUND', '所选邮件不存在或不属于声明的邮件范围。');
  }
  const writtenIds = filteredDelivery
    ? new Set((firstWrite?.results as { id: string }[] | undefined)?.map(({ id }) => id)) : null;
  const writtenRows = writtenIds ? rows.filter(({ id }) => writtenIds.has(id)) : rows;
  const summaries: MailboxMessageSummary[] = writtenRows.map((row) => ({
    id: row.id,
    folder: row.folder,
    source: row.source,
    threadKey: row.thread_key,
    read: input.action === 'read' ? true : input.action === 'unread' ? false : Boolean(row.is_read),
    starred: input.action === 'star' ? true : input.action === 'unstar' ? false : Boolean(row.is_starred),
    archivedAt: input.action === 'archive' ? row.archived_at ?? timestamp : input.action === 'unarchive' ? null : row.archived_at
  }));
  const movement: MailboxMovement[] = [];
  for (const row of writtenRows) {
    if (input.action === 'archive' && !row.archived_at) movement.push({ id: row.id, from: 'inbox', to: 'archive' });
    if (input.action === 'unarchive' && row.archived_at) movement.push({ id: row.id, from: 'archive', to: 'inbox' });
  }
  return {
    summaries,
    ...(writtenIds ? { skippedCount: skippedSelected + messageIds.length - writtenRows.length } : {}),
    scope,
    movement
  };
}

async function loadSessionRow(
  env: CloudflareEnv,
  sessionRow: NonNullable<Awaited<ReturnType<typeof findSessionJoin>>>
): Promise<WorkspaceSession> {
  const context = mapSessionRow(sessionRow);
  const snapshot = await loadWorkspaceSnapshot(env, context);
  return {
    ...context,
    mailbox: snapshot.workspace.mailbox
  };
}

function mapSessionRow(
  sessionRow: NonNullable<Awaited<ReturnType<typeof findSessionJoin>>>
): WorkspaceContext {
  return {
    id: sessionRow.session_id,
    userId: sessionRow.id,
    authMethod: sessionRow.auth_method,
    principalId: sessionRow.principal_id,
    profile: mapUserRowToProfile(sessionRow),
    incomingSequence: sessionRow.incoming_sequence,
    createdAt: sessionRow.created_at,
    updatedAt: sessionRow.updated_at,
    storage: 'd1'
  };
}

export async function loadD1WorkspaceContext(env: CloudflareEnv, sessionId: string): Promise<WorkspaceContext | null> {
  const sessionRow = await findSessionJoin(env.DB, sessionId);
  return sessionRow ? mapSessionRow(sessionRow) : null;
}

export async function loadD1WorkspaceContextByTokenHash(
  env: CloudflareEnv,
  tokenHash: string,
  authContext: SessionAuthContext = { authMethod: 'local' }
) {
  const sessionRow = await findSessionJoinByTokenHash(env.DB, tokenHash, undefined, authContext);
  return sessionRow ? { session: mapSessionRow(sessionRow), needsTouch: Boolean(sessionRow.needs_touch) } : null;
}

export async function loadD1Session(env: CloudflareEnv, sessionId: string, _capabilities?: unknown): Promise<WorkspaceSession | null> {
  const sessionRow = await findSessionJoin(env.DB, sessionId);
  if (!sessionRow) return null;
  return loadSessionRow(env, sessionRow);
}

export async function loadD1SessionByTokenHash(env: CloudflareEnv, tokenHash: string, _capabilities?: unknown): Promise<WorkspaceSession | null> {
  const sessionRow = await findSessionJoinByTokenHash(env.DB, tokenHash);
  if (!sessionRow) return null;
  return loadSessionRow(env, sessionRow);
}

export async function refreshD1Session(env: CloudflareEnv | undefined, sessionId: string) {
  if (!(await hasWorkspaceCoreTables(env))) return null;
  return loadD1Session(env!, sessionId);
}

function entityKind(message: MailMessage): MailboxEntityKind {
  if (message.source === 'inbound') return 'inbound';
  return message.folder === 'drafts' ? 'draft' : 'message';
}

// Match D1 BINARY ordering for the ISO timestamps and ASCII public IDs.
// Locale-sensitive comparison can skip rows even without an exact tie.
function descending(a: string, b: string) {
  return a === b ? 0 : a > b ? -1 : 1;
}

function sortMailboxRows(messages: MailMessage[]) {
  return messages.sort((a, b) =>
    descending(a.sentAt, b.sentAt) || descending(a.id, b.id) || descending(entityKind(a), entityKind(b)));
}

export async function loadMailboxPage(
  env: CloudflareEnv,
  workspace: WorkspaceContext,
  query: MailboxQuery,
  knownMetrics?: WorkspaceMetrics | Promise<WorkspaceMetrics>,
  timing?: (phase: string, duration: number) => void
): Promise<MailboxPage> {
  const section = query.section ?? query.folder;
  const nextCursor = await mailboxPager(env.DB, workspace, query);
  async function finishPage(messages: MailMessage[]) {
    const hasMore = messages.length > query.limit;
    const visible = messages.slice(0, query.limit).map((message) => ({
      ...message, entityKind: entityKind(message), ownerUserId: workspace.userId
    }));
    const labelsStarted = performance.now();
    await attachMailLabels(env.DB, workspace.userId, visible);
    timing?.('labels', performance.now() - labelsStarted);
    const last = visible.at(-1);
    return {
      folder: section, section, messages: visible, hasMore,
      nextCursor: hasMore && last
        ? await nextCursor({ timestamp: last.sentAt, id: last.id, entityKind: last.entityKind }) : null,
      limit: query.limit, query: query.query, filter: query.filter,
      category: query.category ?? 'all', identityFilter: query.identityFilter ?? null,
      deliveryStatus: query.deliveryStatus, labelId: query.labelId ?? null
    };
  }
  if (query.identityFilter && !(await mailboxIdentityFilterExists(env.DB, workspace.userId, query.identityFilter))) {
    throw new ApiError(404, 'MAIL_IDENTITY_NOT_FOUND', '所选邮件身份不存在或不属于当前工作区。');
  }
  if (section === 'starred' || section === 'label') {
    if (section === 'label') await requireMailLabel(env.DB, workspace.userId, query.labelId!);
    return loadCrossFolderMailboxPage(env, workspace, query, finishPage, knownMetrics);
  }
  const persistedFolder: MailFolder = query.folder as MailFolder;
  const repositoryQuery = {
    folder: persistedFolder,
    section,
    category: query.category ?? 'all',
    timestamp: query.cursor?.timestamp,
    cursorId: query.cursor?.id,
    cursorKind: query.cursor?.entityKind,
    limit: query.limit + 1,
    query: query.query,
    search: query.search,
    filter: query.filter,
    identityFilter: query.identityFilter,
    deliveryStatus: query.deliveryStatus
  };
  const metricsStarted = performance.now();
  const metricsPromise = (query.cursor
    ? Promise.resolve<WorkspaceMetrics | undefined>(undefined)
    : knownMetrics
      ? Promise.resolve(knownMetrics)
      : getMailboxMetrics(env.DB, workspace.userId, query.identityFilter)).then((metrics) => {
        if (metrics) timing?.('metrics', performance.now() - metricsStarted);
        return metrics;
      });
  const listStarted = performance.now();
  let messages;
  const searchHitFields = query.search ? buildFtsSearchPlan(query.search).hitFields : [];
  let searchTotal = 0;
  if (section === 'drafts') {
    const page = await listDraftPage(env.DB, workspace.userId, repositoryQuery);
    messages = (page.results ?? []).map((row) => mapDraftRow(row, workspace.profile, searchHitFields));
    searchTotal = Number(page.results?.[0]?.search_total ?? 0);
  } else if (section === 'sent') {
    const page = await listWorkspaceMessagePage(env.DB, workspace.userId, repositoryQuery);
    messages = (page.results ?? []).map((row) => mapWorkspaceMessageRow(row, mapPageDeliveryStatus(row), searchHitFields));
    searchTotal = Number(page.results?.[0]?.search_total ?? 0);
  } else {
    const [workspacePage, inboundPage] = await Promise.all([
      listWorkspaceMessagePage(env.DB, workspace.userId, repositoryQuery),
      listInboundMessageSummaryPage(env.DB, workspace.userId, repositoryQuery)
    ]);
    messages = sortMailboxRows([
      ...(workspacePage.results ?? []).map((row) => mapWorkspaceMessageRow(row, undefined, searchHitFields)),
      ...(inboundPage.results ?? []).map((row) => ({ ...mapInboundRow(row, workspace.profile, searchHitFields), body: '' }))
    ]);
    searchTotal = Number(workspacePage.results?.[0]?.search_total ?? 0) + Number(inboundPage.results?.[0]?.search_total ?? 0);
  }

  timing?.('list', performance.now() - listStarted);
  const [page, metrics] = await Promise.all([finishPage(messages), metricsPromise]);
  return {
    ...page,
    ...((query.search || query.filter === 'attention' || (query.category && query.category !== 'all')) && !query.cursor ? { searchTotal, searchHitFields } : {}),
    ...(metrics ? { metrics } : {})
  };
}

/** Merge bounded, owner-scoped folder pages into one stable global Starred or label page. */
async function loadCrossFolderMailboxPage(
  env: CloudflareEnv,
  workspace: WorkspaceContext,
  query: MailboxQuery,
  finishPage: (messages: MailMessage[]) => Promise<MailboxPage>,
  knownMetrics?: WorkspaceMetrics | Promise<WorkspaceMetrics>
): Promise<MailboxPage> {
  const searchHitFields = query.search ? buildFtsSearchPlan(query.search).hitFields : [];
  const metricsPromise = query.cursor
    ? Promise.resolve<WorkspaceMetrics | undefined>(undefined)
    : knownMetrics ? Promise.resolve(knownMetrics) : getMailboxMetrics(env.DB, workspace.userId, query.identityFilter);
  const empty = query.search?.filters.is.includes('trash') ?? false;
  const archivedOnly = query.search?.filters.is.includes('archived') ?? false;
  const common = {
    timestamp: query.cursor?.timestamp,
    cursorId: query.cursor?.id,
    cursorKind: query.cursor?.entityKind,
    limit: query.limit + 1,
    query: query.query,
    search: query.search,
    filter: query.filter,
    starredOnly: query.section === 'starred',
    labelId: query.labelId,
    identityFilter: query.identityFilter,
    deliveryStatus: null
  };
  const [inbox, archive, sent, drafts, inbound, inboundArchive] = empty
    ? [[], [], [], [], [], []] as const
    : await Promise.all([
      archivedOnly ? Promise.resolve([]) : listWorkspaceMessagePage(env.DB, workspace.userId, { ...common, folder: 'inbox', section: 'inbox' }).then((page) => page.results ?? []),
      listWorkspaceMessagePage(env.DB, workspace.userId, { ...common, folder: 'inbox', section: 'archive' }).then((page) => page.results ?? []),
      listWorkspaceMessagePage(env.DB, workspace.userId, { ...common, folder: 'sent', section: 'sent' }).then((page) => page.results ?? []),
      listDraftPage(env.DB, workspace.userId, { ...common, folder: 'drafts', section: 'drafts' }).then((page) => page.results ?? []),
      archivedOnly ? Promise.resolve([]) : listInboundMessageSummaryPage(env.DB, workspace.userId, { ...common, section: 'inbox' }).then((page) => page.results ?? []),
      listInboundMessageSummaryPage(env.DB, workspace.userId, { ...common, section: 'archive' }).then((page) => page.results ?? [])
    ]);
  const messages = sortMailboxRows([
    ...inbox.map((row) => mapWorkspaceMessageRow(row, undefined, searchHitFields)),
    ...archive.map((row) => mapWorkspaceMessageRow(row, undefined, searchHitFields)),
    ...sent.map((row) => mapWorkspaceMessageRow(row, mapPageDeliveryStatus(row), searchHitFields)),
    ...drafts.map((row) => mapDraftRow(row, workspace.profile, searchHitFields)),
    ...inbound.map((row) => ({ ...mapInboundRow(row, workspace.profile, searchHitFields), body: '' })),
    ...inboundArchive.map((row) => ({ ...mapInboundRow(row, workspace.profile, searchHitFields), body: '' }))
  ]);
  const [page, metrics] = await Promise.all([finishPage(messages), metricsPromise]);
  const searchTotal = [inbox, archive, sent, drafts, inbound, inboundArchive]
    .reduce((total, rows) => total + Number(rows[0]?.search_total ?? 0), 0);
  return {
    ...page,
    ...((query.search || query.section === 'label') && !query.cursor ? { searchTotal, searchHitFields } : {}),
    ...(metrics ? { metrics } : {})
  };
}

interface MailboxSummaryQuery {
  category?: InboxCategoryFilter;
  section?: MailboxSection;
  timestamp?: string;
  cursorId?: string;
  cursorKind?: MailboxEntityKind;
  limit: number;
  includeSearchTotal?: boolean;
  envelopeRecipient?: string;
  includeMimeRecipients?: boolean;
  query: string;
  search: MailSearchQuery | null;
  filter: MailboxFilter;
  starredOnly?: boolean;
  labelId?: string | null;
  identityFilter: MailboxPage['identityFilter'];
  deliveryStatus?: DeliveryStatus | null;
  threadKeys?: string[];
}

export async function listInboundMessageSummaryPage(
  db: D1Database,
  userId: string,
  input: MailboxSummaryQuery
) {
  const searchPlan = input.search ? buildFtsSearchPlan(input.search) : null;
  const labelSearch = input.search ? buildLabelSearchPredicate(input.search, searchPlan?.labelExpression ?? null, 'inbound') : null;
  const wantsTrash = input.search?.filters.is.includes('trash') ?? false;
  const wantsArchive = input.search?.filters.is.includes('archived') ?? false;
  const conditions = [
    'e.owner_user_id = ?',
    wantsTrash ? 's.deleted_at IS NOT NULL' : 's.quarantined_at IS NULL AND s.deleted_at IS NULL',
    wantsArchive ? 's.archived_at IS NOT NULL' :
      wantsTrash ? '1 = 1' :
      input.section === 'archive' ? 's.archived_at IS NOT NULL' : 'COALESCE(s.archived_at, NULL) IS NULL',
    input.filter === 'unread'
      ? 'COALESCE(s.is_read, 0) = 0'
      : input.filter === 'starred'
        ? 'COALESCE(s.is_starred, 0) = 1'
        : '1 = 1'
  ];
  if (input.starredOnly) conditions.push('COALESCE(s.is_starred, 0) = 1');
  const bindings: unknown[] = [userId];
  if (input.category && input.category !== 'all') {
    conditions.push(`${inboxCategorySql('e."from"', 'e.subject', 'e.inbox_category_v2', 'e.ai_inbox_category')} = ?`);
    bindings.push(input.category);
  }
  if (input.identityFilter?.kind === 'address') {
    conditions.push('e.mail_address_id = ?');
    bindings.push(input.identityFilter.id);
  } else if (input.identityFilter?.kind === 'domain') {
    conditions.push('e.mail_domain_id = ?');
    bindings.push(input.identityFilter.id);
  }
  if (searchPlan?.expression) {
    conditions.push('workspace_search_fts MATCH ?');
    bindings.push(searchPlan.expression);
  }
  if (labelSearch) {
    conditions.push(labelSearch.sql);
    bindings.push(...labelSearch.bindings);
  }
  if (input.envelopeRecipient) {
    conditions.push('e."to" = ? COLLATE NOCASE');
    bindings.push(input.envelopeRecipient);
  }
  if (input.deliveryStatus) conditions.push('1 = 0');
  if (input.search) {
    for (const value of input.search.filters.is) {
      if (value === 'unread') conditions.push('COALESCE(s.is_read, 0) = 0');
      if (value === 'starred') conditions.push('COALESCE(s.is_starred, 0) = 1');
    }
    if (input.search.filters.hasAttachment !== null) {
      conditions.push(`${input.search.filters.hasAttachment ? '' : 'NOT '}EXISTS (SELECT 1 FROM workspace_attachments AS search_attachment WHERE search_attachment.user_id = e.owner_user_id AND search_attachment.message_id = e.id AND search_attachment.relation_type = 'inbound')`);
    }
    for (const value of input.search.filters.after) {
      conditions.push('e."timestamp" >= ?');
      bindings.push(`${value}T00:00:00.000Z`);
    }
    for (const value of input.search.filters.before) {
      conditions.push('e."timestamp" < ?');
      bindings.push(`${value}T00:00:00.000Z`);
    }
    if (input.search.filters.status.length) conditions.push('1 = 0');
  }
  if (input.timestamp && input.cursorId) {
    conditions.push(`(e."timestamp" < ? OR (e."timestamp" = ? AND ('email:' || e.id) ${cursorOperator('inbound', input.cursorKind)} ?))`);
    bindings.push(input.timestamp, input.timestamp, input.cursorId);
  }
  if (input.threadKeys?.length) {
    conditions.push(`e.thread_key IN (SELECT value FROM json_each(?))`);
    bindings.push(JSON.stringify(input.threadKeys));
  }
  if (input.labelId) {
    conditions.push(`EXISTS (SELECT 1 FROM mail_message_labels AS labeled
      WHERE labeled.owner_user_id = e.owner_user_id AND labeled.label_id = ?
        AND labeled.message_kind = 'inbound' AND labeled.message_id = e.id)`);
    bindings.push(input.labelId);
  }
  bindings.push(input.limit);

  const searchJoins = input.search ? `
    JOIN workspace_search_documents AS search_document
      ON search_document.user_id = e.owner_user_id AND search_document.entity_kind = 'inbound' AND search_document.entity_id = e.id
    ${searchPlan?.expression ? 'JOIN workspace_search_fts ON workspace_search_fts.rowid = search_document.id' : ''}` : '';
  const searchSnippet = input.search
    ? searchPlan?.expression
      ? `snippet(workspace_search_fts, -1, char(57344), char(57345), ' … ', 16)`
      : `substr(search_document.subject_text, 1, 160)`
    : `NULL`;

  const pageSelect = `
    SELECT e.id AS email_id, e."from", e."to", e.mail_address_id, e.mail_domain_id, e.recipient_status,
      e.subject, e."timestamp", e.snippet, e.inbox_category_v2, e.ai_inbox_category,
      ${input.includeMimeRecipients ? 'e.to_json, e.cc_json, e.cc,' : ''}
      e.message_id, e.in_reply_to, e."references", e.thread_key, s.archived_at,
      COALESCE(s.is_read, 0) AS is_read, COALESCE(s.is_starred, 0) AS is_starred,
      EXISTS (SELECT 1 FROM workspace_attachments AS attachment WHERE attachment.user_id = e.owner_user_id AND attachment.message_id = e.id AND attachment.relation_type = 'inbound') AS has_attachments,
      ${searchSnippet} AS search_snippet
    FROM email_messages AS e
    ${searchJoins}
    LEFT JOIN workspace_email_states AS s
      ON s.user_id = ? AND s.email_message_id = e.id
    WHERE ${conditions.join(' AND ')}`;
  const pageSql = input.includeSearchTotal !== false && !input.timestamp && (input.search || input.labelId || (input.category && input.category !== 'all'))
    ? `SELECT search_rows.*, COUNT(*) OVER() AS search_total FROM (${pageSelect}) AS search_rows
       ORDER BY search_rows."timestamp" DESC, ('email:' || search_rows.email_id) DESC LIMIT ?`
    : `${pageSelect} ORDER BY e."timestamp" DESC, ('email:' || e.id) DESC LIMIT ?`;
  return db.prepare(pageSql).bind(userId, ...bindings).all<WorkspaceInboundRow>();
}

export async function loadWorkspaceSnapshot(
  env: CloudflareEnv,
  workspace: WorkspaceContext,
  options: WorkspaceSnapshotOptions | number = {}
): Promise<{ workspace: WorkspaceSnapshot }> {
  const normalized = typeof options === 'number' ? { limit: options } : options;
  const activeFolder = normalized.activeFolder ?? 'inbox';
  const persistedFolder = activeFolder === 'archive' ? 'inbox' : activeFolder;
  const identityFilter = normalized.identityFilter ?? null;
  const metricsPromise = getMailboxMetrics(env.DB, workspace.userId, identityFilter);
  const identityOptionsPromise = listMailboxIdentityOptions(env.DB, workspace.userId);
  const pagePromise = loadMailboxPage(env, workspace, {
    folder: persistedFolder,
    section: activeFolder,
    cursor: null,
    limit: normalized.limit ?? 40,
    query: normalized.query ?? '',
    search: normalized.query ? parseMailSearchQuery(normalized.query) : null,
    filter: normalized.filter ?? 'all',
    identityFilter,
    deliveryStatus: normalized.deliveryStatus ?? null,
    labelId: normalized.labelId ?? null,
    category: normalized.category ?? 'all'
  }, metricsPromise);
  const [metrics, mailIdentityOptions, page] = await Promise.all([metricsPromise, identityOptionsPromise, pagePromise]);
  const mailbox: MailboxState = { inbox: [], sent: [], drafts: [] };
  if (persistedFolder !== 'starred' && persistedFolder !== 'label') mailbox[persistedFolder] = page.messages;
  const mailboxPages: Partial<Record<MailboxSection, MailboxPage>> = { [activeFolder]: page };
  const snapshot: WorkspaceSnapshot = {
    profile: workspace.profile,
    metrics,
    activeFolder,
    activePage: page,
    mailbox,
    mailboxPages,
    mailIdentityOptions
  };
  return { workspace: snapshot };
}
