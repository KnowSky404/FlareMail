import { isInboxCategoryFilter, normalizeInboxCategory, parseMailSearchQuery, SearchQueryParseError } from '$lib/domain/mail';
import { readSettingsTab, type SettingsTab } from './settings-tabs';
import type { MailboxIdentityFilter, MailboxSection, InboxCategoryFilter } from '$lib/domain/mail';
import type { MailFilter, WorkspaceSection } from './mailbox-controller';

export type WorkspaceUrlState = {
  section: WorkspaceSection;
  managementView: 'settings' | 'domains' | 'addresses';
  managementDomainId: string | null;
  settingsTab: SettingsTab;
  query: string;
  filter: MailFilter;
  category: InboxCategoryFilter;
  identityFilter: MailboxIdentityFilter | null;
  messageId: string | null;
  labelId: string | null;
};

export type WorkspaceUrlUpdates = {
  section?: WorkspaceSection;
  managementView?: WorkspaceUrlState['managementView'];
  managementDomainId?: string | null;
  settingsTab?: SettingsTab;
  query?: string;
  filter?: MailFilter;
  category?: InboxCategoryFilter;
  identityFilter?: MailboxIdentityFilter | null;
  messageId?: string | null;
  labelId?: string | null;
  quarantineCursor?: string | null;
  quarantinePage?: number;
  quarantineDirection?: 'next' | 'previous';
};

const WORKSPACE_SEARCH_MAX_LENGTH = 200;

// The shallow URL follows typing and can contain an unfinished operator.
// Without a valid scope, neither a linked message nor an automatic read is safe.
export function workspaceSearchScope(query: string): 'mail' | 'trash' | 'invalid' {
  if (!query) return 'mail';
  try {
    return parseMailSearchQuery(query).filters.is.includes('trash') ? 'trash' : 'mail';
  } catch (error) {
    if (error instanceof SearchQueryParseError) return 'invalid';
    throw error;
  }
}

export function limitWorkspaceSearchQuery(query: string) {
  return query.trimStart().slice(0, WORKSPACE_SEARCH_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, '');
}

const MANAGEMENT_RESOURCE_ID_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/u;

function validManagementResourceId(value: string | null): value is string {
  return Boolean(value && MANAGEMENT_RESOURCE_ID_PATTERN.test(value));
}

export function readWorkspaceUrl(url: URL): WorkspaceUrlState {
  const folder = url.searchParams.get('folder');
  const section = folder === 'sent' || folder === 'drafts' || folder === 'archive' || folder === 'starred' || folder === 'label' || folder === 'trash' ? folder : folder === 'settings' ? 'profile' : 'inbox';
  const filter = url.searchParams.get('filter');
  const category = normalizeInboxCategory(url.searchParams.get('category'));
  const view = url.searchParams.get('view');
  const managementDomainId = url.searchParams.get('domain');
  const identity = url.searchParams.get('identity');
  const identityMatch = identity?.match(/^(domain|address):([A-Za-z0-9:._-]{1,128})$/u);
  return {
    section,
    settingsTab: section === 'profile' && view !== 'domains' && view !== 'addresses' ? readSettingsTab(url) : 'profile',
    managementView: section === 'profile' && (view === 'domains' || view === 'addresses') ? view : 'settings',
    managementDomainId: section === 'profile' && view === 'addresses' && validManagementResourceId(managementDomainId)
      ? managementDomainId : null,
    query: section === 'trash' || section === 'profile' ? '' : limitWorkspaceSearchQuery(url.searchParams.get('q') ?? '').trimEnd(),
    filter: section !== 'trash' && section !== 'profile' && (filter === 'unread' || filter === 'starred' || (section === 'sent' && filter === 'attention')) ? filter : 'all',
    category: section === 'inbox' && isInboxCategoryFilter(category) ? category : 'all',
    identityFilter: section !== 'trash' && section !== 'profile' && identityMatch ? { kind: identityMatch[1] as 'domain' | 'address', id: identityMatch[2] } : null,
    messageId: section === 'profile' ? null : url.searchParams.get('message'),
    labelId: section === 'label' && /^[A-Za-z0-9:._-]{1,128}$/u.test(url.searchParams.get('label') ?? '') ? url.searchParams.get('label') : null
  };
}

export function updateWorkspaceUrl(url: URL, updates: WorkspaceUrlUpdates) {
  const next = new URL(url);
  if (updates.section !== undefined || updates.managementView !== undefined) next.hash = '';
  if (updates.section) next.searchParams.set('folder', updates.section === 'profile' ? 'settings' : updates.section);
  if (updates.labelId !== undefined || updates.section !== undefined) {
    const labelId = updates.labelId ?? (updates.section === 'label' ? readWorkspaceUrl(url).labelId : null);
    if ((updates.section ?? readWorkspaceUrl(url).section) === 'label' && labelId) next.searchParams.set('label', labelId);
    else next.searchParams.delete('label');
  }
  if (updates.managementView !== undefined || updates.section !== undefined) {
    const targetSection = updates.section ?? readWorkspaceUrl(url).section;
    if (targetSection === 'profile' && updates.managementView && updates.managementView !== 'settings') {
      next.searchParams.set('view', updates.managementView);
    } else {
      next.searchParams.delete('view');
    }
  }
  const settingsState = readWorkspaceUrl(next);
  if (settingsState.section !== 'profile' || settingsState.managementView !== 'settings') next.searchParams.delete('tab');
  else if (updates.settingsTab !== undefined) {
    next.hash = '';
    if (updates.settingsTab === 'profile') next.searchParams.delete('tab');
    else next.searchParams.set('tab', updates.settingsTab);
  }
  const targetSettings = readWorkspaceUrl(next);
  if (targetSettings.section !== 'profile' || targetSettings.managementView !== 'settings' || targetSettings.settingsTab !== 'blocked') {
    next.searchParams.delete('quarantineCursor');
    next.searchParams.delete('quarantinePage');
    next.searchParams.delete('quarantineDirection');
  } else if (updates.quarantineCursor !== undefined) {
    const cursor = updates.quarantineCursor;
    const page = updates.quarantinePage;
    if (cursor && /^[A-Za-z0-9_-]{1,4096}$/u.test(cursor) && Number.isSafeInteger(page) && page! >= 2 && page! <= 1_000_000) {
      next.searchParams.set('quarantineCursor', cursor);
      next.searchParams.set('quarantinePage', String(page));
      if (updates.quarantineDirection === 'previous') next.searchParams.set('quarantineDirection', 'previous');
      else next.searchParams.delete('quarantineDirection');
    } else {
      next.searchParams.delete('quarantineCursor');
      next.searchParams.delete('quarantinePage');
      next.searchParams.delete('quarantineDirection');
    }
  }
  const currentState = readWorkspaceUrl(url);
  const targetSection = updates.section ?? currentState.section;
  const targetManagementView = updates.managementView ?? currentState.managementView;
  if (updates.managementDomainId !== undefined || updates.managementView !== undefined || updates.section !== undefined || targetSection === 'profile') {
    const domainId = updates.managementDomainId !== undefined ? updates.managementDomainId : currentState.managementDomainId;
    if (targetSection === 'profile' && targetManagementView === 'addresses' && validManagementResourceId(domainId)) {
      next.searchParams.set('domain', domainId);
    } else {
      next.searchParams.delete('domain');
    }
  }
  if (updates.category !== undefined || updates.section !== undefined) {
    const category = updates.category ?? 'all';
    if ((updates.section ?? readWorkspaceUrl(url).section) === 'inbox' && category !== 'all') next.searchParams.set('category', category);
    else next.searchParams.delete('category');
  }
  if (updates.query !== undefined) {
    const query = limitWorkspaceSearchQuery(updates.query).trimEnd();
    if (query) next.searchParams.set('q', query);
    else next.searchParams.delete('q');
  }
  const nextFilter = updates.filter ?? next.searchParams.get('filter');
  if (nextFilter === 'all' || (nextFilter === 'attention' && targetSection !== 'sent')) next.searchParams.delete('filter');
  else if (updates.filter) next.searchParams.set('filter', updates.filter);
  if (updates.identityFilter !== undefined) {
    if (updates.identityFilter) next.searchParams.set('identity', `${updates.identityFilter.kind}:${updates.identityFilter.id}`);
    else next.searchParams.delete('identity');
  }
  if (updates.messageId !== undefined) {
    if (updates.messageId) next.searchParams.set('message', updates.messageId);
    else next.searchParams.delete('message');
  }
  return next;
}

export function folderFromSection(section: WorkspaceSection): MailboxSection | null {
  return section === 'profile' || section === 'trash' ? null : section;
}
