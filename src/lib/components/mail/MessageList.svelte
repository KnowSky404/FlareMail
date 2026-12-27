<script lang="ts">
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import { tick, untrack } from 'svelte';
  import { AlertCircle, RefreshCw } from '@lucide/svelte';
  import { Button, Skeleton } from '$lib/components/ui';
  import type { InboxCategoryFilter, MailboxSection, MailMessage, MailThread } from '$lib/domain/mail';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import EmptyMailbox from './EmptyMailbox.svelte';
  import MessageListItem from './MessageListItem.svelte';
  import type { MailFilter } from './MailFilterBar.svelte';

  type AppSection = MailboxSection | 'trash' | 'profile';
  type ListItem = { kind: 'thread'; value: MailThread } | { kind: 'message'; value: MailMessage };

  let {
    category,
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
    error = '',
    pageNumber = 1,
    totalPages,
    onPreviousPage,
    hasMore = false,
    onSelect,
    onSelectThread,
    onToggleStar,
    onQueryChange,
    onFilterChange,
    onRefresh,
    onClearFilters,
    onLoadMore,
    selectable = false,
    selectedMessageIds = new Set<string>(),
    onToggleSelect
  }: {
    category?: InboxCategoryFilter;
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
    error?: string;
    pageNumber?: number;
    totalPages?: number;
    onPreviousPage?: () => void | Promise<unknown>;
    hasMore?: boolean;
    onSelect?: (message: MailMessage) => void | Promise<void>;
    onSelectThread?: (thread: MailThread) => void | Promise<void>;
    onToggleStar?: (message: MailMessage, event?: MouseEvent) => void | Promise<void>;
    onQueryChange?: (query: string) => void;
    onFilterChange?: (filter: MailFilter) => void;
    onRefresh?: () => void | Promise<void>;
    onClearFilters?: () => void;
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

  // Firefox can leave a partly visible row clipped on reverse Tab.
  // Only the short-window layout delegates scrolling to the outer panel.
  function revealFocusedRow(event: FocusEvent) {
    const target = event.target;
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

  const isFiltered = $derived(Boolean(query.trim()) || filter !== 'all');
  const emptyTitle = $derived(isFiltered ? t('mail.noMatch') : t('mail.empty', { section: sectionLabels[activeSection] }));
  const emptyDescription = $derived(
    isFiltered
      ? t('mail.tryDifferentSearch')
      : activeSection === 'drafts'
        ? t('mail.savedDraftHint')
        : activeSection === 'trash'
          ? t('mail.trashHint')
          : t('mail.newMailHint')
  );

  const itemKey = (item: ListItem) => (item.kind === 'thread' ? `thread:${item.value.id}` : `message:${item.value.id}`);
  const handleSelect = (item: ListItem) => {
    if (item.kind === 'thread') void onSelectThread?.(item.value);
    else void onSelect?.(item.value);
  };


</script>

<section id={category ? "inbox-category-panel" : undefined} role={category && !compactCategories ? "tabpanel" : undefined} aria-labelledby={category && !compactCategories ? `inbox-tab-${category}` : undefined} bind:this={listElement} onfocusin={revealFocusedRow} class="fm-list-scroll min-h-0 flex-1 overflow-y-auto bg-[var(--fm-surface)]" class:fm-list-loading={loadingMore} aria-label={t('mail.listLabel', { section: sectionLabels[activeSection] })}>
  {#if refreshing}
    <div class="flex items-center gap-2 px-4 py-2 text-xs text-[var(--fm-text-muted)]" role="status"><RefreshCw class="size-3 animate-spin" aria-hidden="true" />{t('mail.refreshingList')}</div>
  {:else if error && !loading && visibleItems.length > 0}
    <div class="flex items-center justify-between gap-2 px-4 py-2 text-xs text-[var(--fm-danger)]" role="alert">
      <span>{t('mail.cachedListError')}</span>
      <Button size="sm" variant="secondary" onclick={() => onRefresh?.()}>{t('mail.retry')}</Button>
    </div>
  {/if}
  {#if loading}
    <div class="divide-y divide-[var(--fm-border)]" role="status" aria-label={t('mail.loadingList')} aria-busy="true">
      {#each Array(7) as _, index (index)}
        <div class="flex min-h-[76px] items-center gap-3 px-3 py-2 min-[901px]:min-h-[88px]" aria-hidden="true">
          <Skeleton class="size-2 shrink-0 rounded-full" />
          <Skeleton class="size-8 shrink-0 rounded-full" />
          <div class="min-w-0 flex-1 space-y-2">
            <Skeleton width={index % 2 ? '48%' : '35%'} height="0.75rem" />
            <Skeleton width={index % 3 ? '68%' : '52%'} height="0.8rem" />
            <Skeleton width={index % 2 ? '76%' : '60%'} height="0.625rem" />
          </div>
          <Skeleton width="2.5rem" height="0.625rem" />
        </div>
      {/each}
    </div>
  {:else if error && visibleItems.length === 0}
    <div class="grid min-h-56 place-items-center px-6 py-10 text-center" role="alert">
      <div class="grid max-w-sm justify-items-center">
        <div class="mb-3 grid size-11 place-items-center rounded-full bg-[var(--fm-danger-soft)] text-[var(--fm-danger)]">
          <AlertCircle class="size-5" aria-hidden="true" />
        </div>
        <h2 class="text-sm font-semibold text-[var(--fm-text)]">{t('mail.listError')}</h2>
        <p class="mt-1 text-xs leading-5 text-[var(--fm-text-muted)]">{error}</p>
        {#if onRefresh}
          <Button variant="secondary" size="sm" class="mt-4" onclick={() => onRefresh?.()}>
            <RefreshCw class="size-3.5" aria-hidden="true" />
            {t('mail.retry')}
          </Button>
        {/if}
      </div>
    </div>
  {:else if visibleItems.length === 0}
    <EmptyMailbox
      title={emptyTitle}
      description={emptyDescription}
      searchActive={Boolean(query.trim())}
      filterActive={filter !== 'all'}
      onClear={onClearFilters || (() => { onQueryChange?.(''); onFilterChange?.('all'); })}
      onRefresh={isFiltered ? undefined : onRefresh}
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
  {#if !loading}
    <Pagination page={pageNumber} {totalPages} hasPrevious={!pagingDisabled && pageNumber > 1} hasNext={!pagingDisabled && hasMore}
      pending={pending || loadingMore || refreshing} empty={visibleItems.length === 0}
      onPrevious={onPreviousPage} onNext={onLoadMore} />
  {/if}
</section>
