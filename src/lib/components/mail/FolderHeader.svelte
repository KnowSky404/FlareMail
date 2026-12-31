<script lang="ts">
  import type { Snippet } from 'svelte';
  import { ChevronDown, RefreshCw, PanelRight, Rows3 } from '@lucide/svelte';
  import { IconButton } from '$lib/components/ui';
  import MailFilterBar, { type MailFilter } from './MailFilterBar.svelte';
  import MailSearchBar, { type MailSearch } from './MailSearchBar.svelte';
  import type { MailboxIdentityFilter, MailboxSection, WorkspaceSnapshot } from '$lib/domain/mail';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  type AppSection = MailboxSection | 'trash' | 'profile';

  let {
    activeSection,
    heading,
    mobile,
    filter = 'all',
    scopeName,
    identityFilter = null,
    identityOptions = { domains: [], addresses: [] },
    loading = false,
    mailSearch,
    onFilterChange,
    onIdentityFilterChange,
    onRefresh,
    readingLayout = 'split',
    onToggleReadingLayout
  }: {
    activeSection: AppSection;
    heading: Snippet;
    mobile: boolean;
    filter?: MailFilter;
    scopeName: string;
    identityFilter?: MailboxIdentityFilter | null;
    identityOptions?: WorkspaceSnapshot['mailIdentityOptions'];
    loading?: boolean;
    mailSearch: MailSearch | null;
    onFilterChange?: (filter: MailFilter) => void;
    onIdentityFilterChange?: (filter: MailboxIdentityFilter | null) => void;
    onRefresh?: () => void | Promise<void>;
    readingLayout?: 'list' | 'split';
    onToggleReadingLayout?: () => void;
  } = $props();

  const { t } = useLocale();
  const identityValue = $derived(identityFilter ? `${identityFilter.kind}:${identityFilter.id}` : '');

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

</script>

{#snippet refresh()}
  <IconButton ariaLabel={t('mail.refresh')} size="sm" tooltipSide={mobile ? 'left' : 'bottom'}
    {loading} disabled={mailSearch?.invalid} onclick={() => onRefresh?.()}>
    <RefreshCw size={17} aria-hidden="true" />
  </IconButton>
{/snippet}

<header class:wide-layout={readingLayout === 'list'} class="folder-header">
  {#if !mobile}
    <div class="folder-title">{@render heading()}</div>
  {:else if mailSearch}
    <div class="mobile-search">
      {#key mailSearch.scope}<MailSearchBar {mailSearch} />{/key}
      {@render refresh()}
    </div>
  {/if}

  {#if activeSection !== 'profile'}
    <div class="folder-search flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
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
  {#if !mobile}
    <div class="folder-header-actions">
      <span class="reading-layout-control">
        <IconButton ariaLabel={readingLayout === 'list' ? t('mail.layoutSplit') : t('mail.layoutList')} size="sm" onclick={() => onToggleReadingLayout?.()}>
          {#if readingLayout === 'list'}<PanelRight size={17} aria-hidden="true" />{:else}<Rows3 size={17} aria-hidden="true" />{/if}
        </IconButton>
      </span>
      {@render refresh()}
    </div>
  {:else if !mailSearch}
    {@render refresh()}
  {/if}
</header>

<style>
  .folder-header {
    display: grid;
    flex: none;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 4px 8px;
    padding: 8px 12px 10px 16px;
    border-bottom: 1px solid var(--fm-border);
    background: var(--fm-surface);
  }
  .folder-title, .folder-header-actions, .mobile-search { display: flex; min-width: 0; align-items: center; }
  .folder-header-actions { gap: 4px; grid-area: 1 / 2; }
  .folder-search, .mobile-search { grid-column: 1 / -1; }
  .scope { container-type: inline-size; flex: 1 0 94px; }
  .scope select, .summary {
    border-color: var(--fm-control-edge);
    transition: background var(--motion-fast), border-color var(--motion-fast);
  }
  .summary { display: none; }
  .scope select:hover, .scope select:focus-visible { border-color: var(--fm-primary); }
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
  .reading-layout-control { display: inline-flex; }
  @media not all and (max-width: 900px) {
    .folder-search select { min-height: 34px; }
    @container (width >= 760px) {
      .folder-header.wide-layout {
        grid-template-columns: minmax(9rem, 1fr) auto auto;
        min-height: 58px;
        gap: var(--space-4);
        padding: 8px 16px 8px 20px;
      }
      .wide-layout .folder-header-actions {
        grid-column: 3;
        padding-left: 12px;
        border-left: 1px solid var(--fm-border);
      }
      .wide-layout .folder-search { grid-area: 1 / 2; gap: 12px; }
      .wide-layout .scope { width: clamp(9rem, 17cqi, 16rem); flex: 1 1 auto; }
    }
  }
  @media (max-width: 900px) {
    .folder-header { padding: 3px 12px; }
    .folder-search:only-of-type { grid-column: 1; }
    .mobile-search { margin-right: -4px; }
  }
  @media (any-pointer: coarse) {
    .folder-search select { min-height: 44px; }
  }
</style>
