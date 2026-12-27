<script lang="ts">
  import { onMount } from 'svelte';
  import { ChevronDown, RefreshCw, PanelRight, Rows3 } from '@lucide/svelte';
  import { IconButton } from '$lib/components/ui';
  import MailFilterBar, { type MailFilter } from './MailFilterBar.svelte';
  import MailSearchBar, { type MailSearch } from './MailSearchBar.svelte';
  import type { MailboxIdentityFilter, MailboxSection, WorkspaceSnapshot } from '$lib/domain/mail';
  import { translateCount } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  type AppSection = MailboxSection | 'trash' | 'profile';

  let {
    activeSection,
    count = 0,
    unreadCount = 0,
    query = '',
    filter = 'all',
    identityFilter = null,
    identityOptions = { domains: [], addresses: [] },
    loading = false,
    mailSearch,
    onFilterChange,
    onIdentityFilterChange,
    onRefresh,
    readingLayout = 'split',
    onToggleReadingLayout,
    title
  }: {
    activeSection: AppSection;
    count?: number | null;
    unreadCount?: number;
    query?: string;
    filter?: MailFilter;
    identityFilter?: MailboxIdentityFilter | null;
    identityOptions?: WorkspaceSnapshot['mailIdentityOptions'];
    loading?: boolean;
    mailSearch: MailSearch | null;
    onFilterChange?: (filter: MailFilter) => void;
    onIdentityFilterChange?: (filter: MailboxIdentityFilter | null) => void;
    onRefresh?: () => void | Promise<void>;
    readingLayout?: 'list' | 'split';
    onToggleReadingLayout?: () => void;
    title?: string;
  } = $props();

  const i18n = useLocale();
  const { t } = i18n;

  const sectionLabels = $derived<Record<AppSection, string>>({
    inbox: t('shell.inbox'),
    starred: t('shell.starred'),
    label: t('shell.labels'),
    sent: t('shell.sent'),
    drafts: t('shell.drafts'),
    archive: t('shell.archive'),
    trash: t('shell.trash'),
    profile: t('common.settings')
  });

  const heading = $derived(title || sectionLabels[activeSection]);
  const countLabel = $derived(count === null ? null : query.trim() || filter === 'attention'
    ? translateCount(i18n.locale, 'mail.resultCount', count)
    : translateCount(i18n.locale, 'mail.folderCount', count));
  const identityValue = $derived(identityFilter ? `${identityFilter.kind}:${identityFilter.id}` : '');

  const scopeName = $derived((identityFilter?.kind === 'domain'
    ? identityOptions.domains.find((item) => item.id === identityFilter?.id)?.domainName
    : identityOptions.addresses.find((item) => item.id === identityFilter?.id)?.email) ?? (identityFilter ? t('mail.identityFilter') : t('mail.allIdentities')));

  function changeIdentity(value: string) {
    if (!value) {
      onIdentityFilterChange?.(null);
      return;
    }
    const separator = value.indexOf(':');
    const kind = value.slice(0, separator);
    const id = value.slice(separator + 1);
    if (kind === 'domain' && identityOptions.domains.some((item) => item.id === id)) {
      onIdentityFilterChange?.({ kind, id });
    } else if (kind === 'address' && identityOptions.addresses.some((item) => item.id === id)) {
      onIdentityFilterChange?.({ kind, id });
    }
  }

  let showMobileSearch = $state(false);

  onMount(() => {
    const media = matchMedia('(max-width: 900px)');
    const syncMobileSearch = () => {
      showMobileSearch = media.matches;
    };
    syncMobileSearch();
    media.addEventListener('change', syncMobileSearch);
    return () => media.removeEventListener('change', syncMobileSearch);
  });
</script>

<header class:wide-layout={readingLayout === 'list'} class="folder-header border-b border-[var(--fm-border)] bg-[var(--fm-surface)] px-4 py-1 sm:px-5">
  <div class="flex min-h-8 items-center justify-between gap-3">
    <div class="flex min-w-0 items-baseline gap-2">
      <h1 class="truncate text-lg font-semibold tracking-tight text-[var(--fm-text)]">{heading}</h1>
      {#if countLabel}<span class="shrink-0 text-xs tabular-nums text-[var(--fm-text-muted)]">{countLabel}</span>{/if}
      {#if unreadCount > 0 && activeSection !== 'drafts'}
        <span class="shrink-0 text-xs text-[var(--fm-primary)]">{translateCount(i18n.locale, 'mail.unreadCount', unreadCount)}</span>
      {/if}
    </div>
    <div class="folder-header-actions flex items-center gap-1">
    <span class="reading-layout-control"><IconButton ariaLabel={readingLayout === 'list' ? t('mail.layoutSplit') : t('mail.layoutList')} title={readingLayout === 'list' ? t('mail.layoutSplit') : t('mail.layoutList')} size="sm" onclick={() => onToggleReadingLayout?.()}>
      {#if readingLayout === 'list'}<PanelRight class="size-4" aria-hidden="true" />{:else}<Rows3 class="size-4" aria-hidden="true" />{/if}
    </IconButton></span>
    <IconButton
      ariaLabel={t('mail.refresh')}
      title={t('mail.refresh')}
      variant="ghost"
      size="sm"
      loading={loading}
      onclick={() => onRefresh?.()}
    >
      <RefreshCw class="size-4" aria-hidden="true" />
    </IconButton>
    </div>
  </div>

  {#if activeSection !== 'profile'}
    <div class="folder-search flex flex-wrap items-center gap-x-2 gap-y-1">
      {#if showMobileSearch && mailSearch}
        <div class="min-w-0 basis-full">
          {#key mailSearch.scope}<MailSearchBar {mailSearch} />{/key}
        </div>
      {/if}
      {#if activeSection !== 'trash' && identityOptions.domains.length > 0}
        <div class="scope relative min-w-0" class:scoped={identityFilter !== null}>
          <label class="sr-only" for="mail-identity-filter">{t('mail.identityFilter')}</label>
          <select
            id="mail-identity-filter"
            class="min-h-11 w-full min-w-0 text-ellipsis rounded-lg border border-[var(--fm-border-strong)] bg-[var(--fm-surface)] px-2 text-sm"
            title={scopeName}
            value={identityValue}
            onchange={(event) => changeIdentity(event.currentTarget.value)}
          >
            <option value="">{t('mail.allIdentities')}</option>
            {#each identityOptions.domains as domain (domain.id)}
              <option value={`domain:${domain.id}`}>{t('mail.domainIdentityOption', { domain: domain.domainName })}</option>
            {/each}
            {#each identityOptions.addresses as address (address.id)}
              <option value={`address:${address.id}`}>{t('mail.addressIdentityOption', { email: address.email })}</option>
            {/each}
          </select>
          <span class="summary pointer-events-none items-center gap-1 rounded-lg border border-[var(--fm-border-strong)] px-2 text-sm" aria-hidden="true">
            <span class="min-w-0 flex-1 leading-tight" class:truncate={identityFilter !== null}>{scopeName}</span>
            <ChevronDown class="size-4 shrink-0" />
          </span>
        </div>
      {/if}
      <MailFilterBar showDeliveryAttention={activeSection === 'sent'} {filter} onFilterChange={onFilterChange} />
    </div>
  {/if}
</header>

<style>
  .folder-search { margin-top: 4px; }
  .scope { container-type: inline-size; flex: 1 0 94px; }
  .summary { display: none; }
  .scoped :is(select, .summary) {
    color: var(--fm-primary);
    border-color: currentColor;
    background: var(--fm-primary-soft);
    font-weight: 600;
  }
  /* The native control keeps its focus, full option labels and touch picker. */
  @container (width < 144px) {
    .scope select { opacity: 0; }
    .summary { position: absolute; inset: 0; display: flex; }
    select:focus-visible + .summary { outline: 2px solid var(--fm-focus); outline-offset: 2px; }
    select:hover + .summary { border-color: var(--fm-primary); }
    select:active + .summary { background: var(--fm-surface-selected); }
  }
  .reading-layout-control { display: none; }
  @media not all and (max-width: 900px) {
    .reading-layout-control { display: inline-flex; }
    .folder-search select { min-height: 32px; }
    .folder-header.wide-layout { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 24px; }
    .wide-layout > div:first-child { flex: 1 1 220px; }
    .wide-layout .folder-search { margin-top: 0; max-width: 100%; }
    .wide-layout .scope { flex: 0 1 260px; width: 260px; }
  }
  @media (any-pointer: coarse) {
    .folder-search select { min-height: 44px; }
  }
</style>
