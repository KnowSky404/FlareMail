<script lang="ts">
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import { tick, untrack } from 'svelte';
  import { AlertCircle, RefreshCw, X } from '@lucide/svelte';
  import { Button, IconButton, Skeleton } from '$lib/components/ui';
  import type { InboxCategoryFilter, MailboxSection, MailMessage, MailThread } from '$lib/domain/mail';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import EmptyMailbox from './EmptyMailbox.svelte';
  import MessageListItem from './MessageListItem.svelte';
  import type { MailFilter } from './MailFilterBar.svelte';

  type AppSection = MailboxSection | 'trash' | 'profile';
  type ListItem = { kind: 'thread'; value: MailThread } | { kind: 'message'; value: MailMessage };

  let {
    category,
    identityScoped = false,
    compactCategories = false,
    fullWidth = false,
    pending = false,
    onArchive,
    onToggleRead,
    onRemove,
    activeSection,
    messages = [],
    threads = [],
    selectedMessageId = null,
    selectedThreadId = null,
    query = '',
    filter = 'all',
    loading = false,
    refreshing = false,
    viewKey = '',
    loadingMore = false,
    pagingDisabled = false,
    error = null,
    pageNumber = 1,
    totalPages,
    onPreviousPage,
    hasMore = false,
    onSelect,
    onSelectThread,
    onToggleStar,
    onRefresh,
    onClearFilters,
    onLoadMore,
    selectable = false,
    selectedMessageIds = new Set<string>(),
    onToggleSelect
  }: {
    category?: InboxCategoryFilter;
    identityScoped?: boolean;
    compactCategories?: boolean;
    fullWidth?: boolean;
    pending?: boolean;
    onArchive?: (message: MailMessage) => void | Promise<void>;
    onToggleRead?: (message: MailMessage) => void | Promise<void>;
    onRemove?: (message: MailMessage) => void | Promise<void>;
    activeSection: AppSection;
    messages?: MailMessage[];
    threads?: MailThread[];
    selectedMessageId?: string | null;
    selectedThreadId?: string | null;
    query?: string;
    filter?: MailFilter;
    loading?: boolean;
    refreshing?: boolean;
    viewKey?: string;
    loadingMore?: boolean;
    pagingDisabled?: boolean;
    error?: 'load' | 'page' | 'search' | null;
    pageNumber?: number;
    totalPages?: number;
    onPreviousPage?: () => void | Promise<unknown>;
    hasMore?: boolean;
    onSelect?: (message: MailMessage) => void | Promise<void>;
    onSelectThread?: (thread: MailThread) => void | Promise<void>;
    onToggleStar?: (message: MailMessage, event?: MouseEvent) => void | Promise<void>;
    onRefresh: () => void | Promise<void>;
    onClearFilters: () => void;
    onLoadMore?: () => void | Promise<void>;
    selectable?: boolean;
    selectedMessageIds?: ReadonlySet<string>;
    onToggleSelect?: (message: MailMessage) => void;
  } = $props();

  let listElement = $state<HTMLElement | null>(null);
  const scrollPositions = new Map<string, number>();
  let previousViewKey: string | null = null;
  function scrollport(element: HTMLElement) {
    return getComputedStyle(element).overflowY === 'visible' ? element.parentElement ?? element : element;
  }

  let listNotice = $state<HTMLDivElement>();
  function keepFocusClear(target: Element | null) {
    if (!listNotice || !listElement?.contains(target) || !target?.matches(':focus-visible') ||
        target === listElement || listNotice.contains(target)) return;
    const bounds = target.getBoundingClientRect();
    const notice = listNotice.getBoundingClientRect();
    if (bounds.bottom > notice.top && bounds.top < notice.bottom) {
      scrollport(listElement).scrollTop += bounds.bottom - notice.top + 8;
    }
  }

  $effect(() => {
    if (listNotice) keepFocusClear(document.activeElement);
  });

  // Firefox can leave a partly visible row clipped on reverse Tab.
  // Only the short-window layout delegates scrolling to the outer panel.
  function revealFocusedRow(event: FocusEvent) {
    const target = event.target;
    if (target instanceof Element) keepFocusClear(target);
    if (listElement && target instanceof HTMLElement && target.matches('.mail-list-item-button:focus-visible') &&
        scrollport(listElement) !== listElement) {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  $effect.pre(() => {
    const key = viewKey;
    const element = listElement;
    untrack(() => {
      if (!element || key === previousViewKey) return;
      if (previousViewKey !== null) scrollPositions.set(previousViewKey, scrollport(element).scrollTop);
      previousViewKey = key;
      while (scrollPositions.size > 16) scrollPositions.delete(scrollPositions.keys().next().value!);
      void tick().then(() => { if (previousViewKey === key && listElement) scrollport(listElement).scrollTop = scrollPositions.get(key) ?? 0; });
    });
  });

  const { t } = useLocale();

  const sectionLabels = $derived<Record<AppSection, string>>({
    inbox: t('shell.inbox'),
    starred: t('shell.starred'),
    label: t('shell.labels'),
    sent: t('shell.sent'),
    drafts: t('shell.drafts'),
    archive: t('shell.archive'),
    trash: t('shell.trash'),
    profile: t('mail.detail')
  });

  const visibleItems = $derived.by<ListItem[]>(() => {
    if (activeSection === 'drafts' || activeSection === 'trash' || activeSection === 'starred' || activeSection === 'label' || threads.length === 0) {
      return messages.map((value) => ({ kind: 'message', value }));
    }
    return threads.map((value) => ({ kind: 'thread', value }));
  });

  const filtered = $derived(Boolean(query.trim()) || filter !== 'all');
  const categorized = $derived(Boolean(category && category !== 'all'));
  const canClear = $derived(filtered || categorized);
  const emptyTitle = $derived(filtered ? t('mail.noMatch')
    : categorized ? t('mail.categoryEmpty')
    : identityScoped ? t('mail.scopeEmpty')
    : t('mail.empty', { section: sectionLabels[activeSection] }));
  const emptyDescription = $derived(filtered ? t('mail.tryDifferentSearch')
    : categorized ? t('mail.categoryHint')
    : identityScoped ? t('mail.scopeHint')
    : activeSection === 'drafts' ? t('mail.savedDraftHint')
    : activeSection === 'trash' ? t('mail.trashHint')
    : t('mail.newMailHint'));
  const showSkeleton = $derived(loading || (refreshing && !visibleItems.length));
  const searchPending = $derived(showSkeleton && pagingDisabled && Boolean(query.trim()));
  let dismissedErrorScope = $state<string | null>(null);
  $effect(() => {
    if (!error || refreshing || loading) dismissedErrorScope = null;
  });

  // An explicit retry or reset removes its own button. Keep the Tab sequence
  // in the list without moving focus on background updates.
  function runListAction(action: () => unknown) {
    if (listElement?.contains(document.activeElement)) listElement.focus({ preventScroll: true });
    void action();
  }

  const itemKey = (item: ListItem) => (item.kind === 'thread' ? `thread:${item.value.id}` : `message:${item.value.id}`);
  const handleSelect = (item: ListItem) => {
    if (item.kind === 'thread') void onSelectThread?.(item.value);
    else void onSelect?.(item.value);
  };


</script>

<section id={category ? "inbox-category-panel" : undefined} role={category && !compactCategories ? "tabpanel" : undefined} aria-labelledby={category && !compactCategories ? `inbox-tab-${category}` : undefined} bind:this={listElement} tabindex="-1" class:wide={fullWidth} onfocusin={revealFocusedRow} class="fm-list-scroll min-h-0 flex-1 overflow-y-auto bg-[var(--fm-surface)]" class:fm-list-loading={loadingMore} aria-label={t('mail.listLabel', { section: sectionLabels[activeSection] })}>
  {#if showSkeleton}
    <div class="h-full overflow-clip" class:search-pending={searchPending} role="status" aria-label={t('mail.loadingList')}>
      <span class="sr-only">{t('mail.loadingList')}</span>
      {#each Array(fullWidth ? 15 : 8) as _, index (index)}
        <div class="skeleton-row" aria-hidden="true">
          <Skeleton width="2rem" height="2rem" class="shrink-0 rounded-full" />
          <div class="skeleton-copy">
            <Skeleton width={index % 2 ? '48%' : '35%'} height="0.75rem" />
            <Skeleton width={index % 3 ? '68%' : '52%'} height="0.75rem" />
            <Skeleton width={index % 2 ? '76%' : '60%'} height="0.625rem" />
          </div>
          <Skeleton class="shrink-0" width="2.5rem" height="0.625rem" />
        </div>
      {/each}
    </div>
  {:else if error === 'search'}
    <EmptyMailbox title={t('mail.invalidSearch')} description={t('mail.invalidSearchHelp')}
      onClear={() => runListAction(onClearFilters)} />
  {:else if error && visibleItems.length === 0}
    <EmptyMailbox failed title={t('mail.listError')} description={t('mail.listErrorHint')}
      onRefresh={() => runListAction(onRefresh)} />
  {:else if visibleItems.length === 0}
    <EmptyMailbox title={emptyTitle} description={emptyDescription}
      onClear={canClear ? () => runListAction(onClearFilters) : undefined}
      onRefresh={canClear ? undefined : () => runListAction(onRefresh)}
    />
  {:else}
    <div role="list" aria-label={t('mail.listLabel', { section: sectionLabels[activeSection] })}>
      {#each visibleItems as item (itemKey(item))}
        {#if item.kind === 'thread'}
          <MessageListItem
            {fullWidth} {pending} {onArchive} {onToggleRead} {onRemove}
            activeSection={activeSection}
            thread={item.value}
            selected={selectedThreadId === item.value.id}
            onSelect={(message) => handleSelect({ kind: 'thread', value: item.value })}
            onToggleStar={onToggleStar}
            {selectable}
            selectedForBulk={selectedMessageIds.has(item.value.sectionLatestMessage.id)}
            onToggleSelect={onToggleSelect}
          />
        {:else}
          <MessageListItem
            {fullWidth} {pending} {onArchive} {onToggleRead} {onRemove}
            {activeSection}
            message={item.value}
            selected={selectedMessageId === item.value.id}
            onSelect={(message) => handleSelect({ kind: 'message', value: message })}
            onToggleStar={onToggleStar}
            {selectable}
            selectedForBulk={selectedMessageIds.has(item.value.id)}
            onToggleSelect={onToggleSelect}
          />
        {/if}
      {/each}
    </div>
  {/if}
  {#if searchPending}
    <!-- Keep orientation during a pending search without showing the previous scope's page numbers. -->
    <Pagination page={null} pending />
  {:else if !showSkeleton && (visibleItems.length || (!pagingDisabled && (pageNumber > 1 || hasMore)))}
    {#if error === 'page' && visibleItems.length && !refreshing}
      <p class="px-4 pt-3 text-center text-sm text-[var(--fm-danger)]" role="alert">{t('mail.pageError')}</p>
    {/if}
    <Pagination page={pageNumber} {totalPages} hasPrevious={!pagingDisabled && pageNumber > 1} hasNext={!pagingDisabled && hasMore}
      pending={pending || loadingMore || refreshing} empty={visibleItems.length === 0}
      onPrevious={onPreviousPage} onNext={onLoadMore} />
  {/if}
  {#if !showSkeleton && refreshing}
    <div class="list-notice text-[var(--fm-text-secondary)]" role="status" bind:this={listNotice}>
      <RefreshCw class="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      {t('mail.refreshingList')}
    </div>
  {:else if !showSkeleton && error === 'load' && visibleItems.length && dismissedErrorScope !== viewKey}
    <div class="list-notice list-failure" bind:this={listNotice}>
      <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
      <span role="alert">{t('mail.cachedListError')}</span>
      <Button size="sm" class="shrink-0" variant="secondary" onclick={() => runListAction(onRefresh)}>{t('mail.retry')}</Button>
      <IconButton size="sm" ariaLabel={t('common.closeNotification')} onclick={() => runListAction(() => { dismissedErrorScope = viewKey; })}>
        <X size={16} aria-hidden="true" />
      </IconButton>
    </div>
  {/if}
</section>

<style>
  /* The placeholder and the actual row share the density contract. */
  .fm-list-scroll { --row-height: clamp(80px, 9vh, 88px); }
  .fm-list-scroll.wide { --row-height: 56px; }
  @media (min-width: 901px) and (not (any-pointer: coarse)) {
    :global([data-density='compact']) .fm-list-scroll { --row-height: 68px; }
    :global([data-density='compact']) .fm-list-scroll.wide { --row-height: 40px; }
  }
  @media (max-width: 900px), (any-pointer: coarse) {
    .fm-list-scroll:not(.wide) { --row-height: 84px; }
  }
  .fm-list-scroll:focus-visible { outline-offset: -3px; }
  .search-pending { height: calc(100% - 68px); min-height: var(--row-height); }
  /* Put the notice after pagination so the last controls scroll clear.
     Scroll padding on the list itself would also move the retry button. */
  .list-notice {
    position: sticky;
    z-index: 4;
    bottom: 0;
    overflow-anchor: none;
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 8px;
    padding: 10px 12px calc(10px + env(safe-area-inset-bottom));
    border-top: 1px solid var(--fm-border);
    background: var(--fm-surface);
    font-size: 0.875rem;
    line-height: 1.4;
  }
  .list-failure {
    padding: 4px 4px calc(4px + env(safe-area-inset-bottom)) 12px;
    color: var(--fm-danger);
    overflow-wrap: anywhere;
  }
  .skeleton-row {
    display: flex;
    align-items: center;
    gap: 12px;
    height: var(--row-height);
    padding: 0 16px;
    border-bottom: 1px solid var(--fm-hairline);
  }
  .skeleton-copy { display: grid; flex: 1; gap: 6px; }
  .wide .skeleton-copy { grid-template-columns: 24% 32% 1fr; gap: 12px; align-items: center; }
</style>
