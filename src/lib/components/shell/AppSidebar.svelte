<script lang="ts">
  import FileText from '@lucide/svelte/icons/file-text';
  import Archive from '@lucide/svelte/icons/archive';
  import Inbox from '@lucide/svelte/icons/inbox';
  import Star from '@lucide/svelte/icons/star';
  import PenLine from '@lucide/svelte/icons/pen-line';
  import Send from '@lucide/svelte/icons/send';
  import Settings from '@lucide/svelte/icons/settings';
  import Globe2 from '@lucide/svelte/icons/globe-2';
  import AtSign from '@lucide/svelte/icons/at-sign';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Tag from '@lucide/svelte/icons/tag';
  import Plus from '@lucide/svelte/icons/plus';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import type { LucideIcon } from '@lucide/svelte';
  import type { MailboxSection, MailUserLabel } from '$lib/domain/mail';
  import Tooltip from '$lib/components/ui/Tooltip.svelte';
  import { describeNavigationCount, formatNavigationCount, type NavigationCounts, type AttentionSection } from '$lib/client/navigation-counts';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  type AppSection = MailboxSection | 'trash' | 'profile';
  type NavigationId = AppSection | 'domains' | 'addresses';
  type NavigationItem = {
    id: NavigationId;
    label: string;
    count?: number | null;
    icon: LucideIcon;
  };

  let {
    activeSection,
    counts,
    managementView = 'settings',
    collapsed = false,
    rail = false,
    navigationOpen = false,
    pending = false,
    labels = [],
    activeLabelId = null,
    onCompose,
    onSelectLabel,
    onCreateLabel,
    onSelectSection,
    onSelectManagementView,
    onToggleCollapsed
  }: {
    activeSection: AppSection;
    counts: NavigationCounts;
    managementView?: 'settings' | 'domains' | 'addresses';
    collapsed?: boolean;
    rail?: boolean;
    navigationOpen?: boolean;
    pending?: boolean;
    labels?: MailUserLabel[];
    activeLabelId?: string | null;
    onCompose: () => void;
    onSelectLabel?: (id: string) => void;
    onCreateLabel?: () => void;
    onSelectSection: (section: AppSection) => void;
    onSelectManagementView?: (view: 'domains' | 'addresses') => void;
    onToggleCollapsed?: () => void;
  } = $props();

  const i18n = useLocale();
  const { t } = i18n;

  const toggleLabel = $derived(rail ? t('shell.expandNavigation') : collapsed ? t('shell.expand') : t('shell.collapse'));

  const navigation = $derived<NavigationItem[]>([
    { id: 'inbox', label: t('shell.inbox'), count: counts.inbox, icon: Inbox },
    { id: 'starred', label: t('shell.starred'), icon: Star },
    { id: 'drafts', label: t('shell.drafts'), count: counts.drafts, icon: FileText },
    { id: 'sent', label: t('shell.sent'), icon: Send },
    { id: 'archive', label: t('shell.archive'), icon: Archive },
    { id: 'trash', label: t('shell.trash'), icon: Trash2 },
    { id: 'domains', label: t('shell.domains'), icon: Globe2 },
    { id: 'addresses', label: t('shell.addresses'), icon: AtSign },
    { id: 'profile', label: t('common.settings'), icon: Settings }
  ]);

  function isActive(id: NavigationId) {
    return id === 'domains' || id === 'addresses'
      ? activeSection === 'profile' && managementView === id
      : activeSection === id && (id !== 'profile' || managementView === 'settings');
  }
</script>

{#snippet labelNavigation()}
  <div class="label-navigation" aria-label={t('shell.labels')}>
    <div class="label-navigation-heading flex items-center justify-between pl-3 text-xs font-bold uppercase tracking-wide text-[var(--fm-text-muted)]">
      <span class="label min-w-0 truncate">{t('shell.labels')}</span>
      <Tooltip content={t('label.create')} side="right" floating>
        {#snippet trigger(tooltipId)}
          <button type="button" class="collapse-toggle fm-touch-target" aria-label={t('label.create')} aria-describedby={tooltipId} onclick={() => onCreateLabel?.()}><Plus size={16} aria-hidden="true" /></button>
        {/snippet}
      </Tooltip>
    </div>
    {#each labels as userLabel (userLabel.id)}
      <Tooltip content={userLabel.name} side="right" floating disabled={!collapsed} class="w-full">
        {#snippet trigger(tooltipId)}
          <button type="button" class:active={activeSection === 'label' && activeLabelId === userLabel.id} aria-current={activeSection === 'label' && activeLabelId === userLabel.id ? 'page' : undefined} aria-label={userLabel.name} aria-describedby={collapsed ? tooltipId : undefined} class="nav-item fm-touch-target" onclick={() => onSelectLabel?.(userLabel.id)}>
            <Tag size={17} strokeWidth={1.8} aria-hidden="true" /><span class="label min-w-0 truncate">{userLabel.name}</span>
          </button>
        {/snippet}
      </Tooltip>
    {/each}
  </div>
{/snippet}

<aside id="fm-main-sidebar" class:collapsed class="sidebar flex min-h-0 flex-col overflow-hidden bg-[var(--fm-canvas)]" aria-label={t('shell.mailNavigation')}>
  <Tooltip content={t('shell.compose')} side="right" floating disabled={!collapsed} class="w-full">
    {#snippet trigger(tooltipId)}
      <button class="compose" type="button" aria-label={t('shell.compose')} aria-describedby={collapsed ? tooltipId : undefined} disabled={pending} onclick={onCompose}>
        <PenLine size={18} strokeWidth={2} aria-hidden="true" />
        <span>{t('shell.compose')}</span>
      </button>
    {/snippet}
  </Tooltip>

  <div class="sidebar-navigation flex min-h-0 w-full flex-1 flex-col overflow-y-auto">
  <nav aria-label={t('shell.mainNavigation')}>
    {#each navigation as item}
      {#if item.id === 'domains'}{@render labelNavigation()}{/if}
      {@const Icon = item.icon}
      {@const countDescription = item.count && item.count > 0 ? describeNavigationCount(i18n.locale, item.id as AttentionSection, item.count) : ''}
      <Tooltip content={countDescription ? `${item.label} · ${countDescription}` : item.label} side="right" floating disabled={!collapsed} class={item.id === 'domains' ? 'w-full management-start' : 'w-full'}>
        {#snippet trigger(tooltipId)}
          <button
            type="button"
            class:active={isActive(item.id)}
            aria-current={isActive(item.id) ? 'page' : undefined}
            aria-label={item.count && item.count > 0 ? `${item.label} ${formatNavigationCount(i18n.locale, item.count)}` : item.label}
            aria-describedby={collapsed ? tooltipId : countDescription ? `sidebar-${item.id}-count` : undefined}
            class="nav-item fm-touch-target"
            onclick={() => item.id === 'domains' || item.id === 'addresses' ? onSelectManagementView?.(item.id) : onSelectSection(item.id)}
          >
            <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
            <span class="label min-w-0 truncate">{item.label}</span>
            {#if item.count && item.count > 0}
              <span id={`sidebar-${item.id}-count`} class="count" aria-label={countDescription} title={countDescription}>{formatNavigationCount(i18n.locale, item.count)}</span>
            {/if}
          </button>
        {/snippet}
      </Tooltip>
    {/each}
  </nav>
  </div>

  <footer class="sidebar-footer w-full flex-none pt-2">
    <Tooltip content={toggleLabel} side="right" floating disabled={!collapsed} class="w-full">
      {#snippet trigger(tooltipId)}
        <button id="fm-nav-toggle" class="nav-item sidebar-collapse fm-touch-target" type="button" aria-expanded={rail ? navigationOpen : !collapsed} aria-haspopup={rail ? 'dialog' : undefined} aria-controls={rail ? (navigationOpen ? 'mobile-navigation-drawer' : undefined) : 'fm-main-sidebar'} aria-label={toggleLabel} aria-describedby={collapsed ? tooltipId : undefined} onclick={() => onToggleCollapsed?.()}>
          {#if collapsed}<PanelLeftOpen size={18} aria-hidden="true" />{:else}<PanelLeftClose size={18} aria-hidden="true" />{/if}
          <span class="label min-w-0 truncate">{toggleLabel}</span>
        </button>
      {/snippet}
    </Tooltip>
  </footer>
</aside>

<style>
  .sidebar {
    --nav-height: 38px;
    gap: var(--space-4);
    padding: 0 var(--space-3) var(--space-3);
  }

  :global([data-density='compact']) .sidebar:not(.collapsed) { --nav-height: 32px; }
  .sidebar-navigation { overscroll-behavior: contain; scrollbar-width: thin; }
  .collapsed .label-navigation-heading { justify-content: center; padding-left: 0; }
  .sidebar-footer { border-top: 1px solid var(--fm-border); }
  nav :global(.management-start) { margin-top: auto; padding-top: var(--space-3); border-top: 1px solid var(--fm-border); }

  .collapse-toggle {
    display: inline-grid;
    width: 36px;
    height: 32px;
    place-items: center;
    border-radius: var(--radius-md);
    color: var(--fm-text-muted);
    cursor: pointer;
  }

  /* Shrink the label scroller first. Scrolling the whole rail on label focus
     can move another folder under a stationary pointer and steal its tooltip. */
  .label-navigation { min-height: 44px; margin-bottom: var(--space-2); max-height: 35dvh; overflow-y: auto; margin-top: var(--space-4); scrollbar-width: thin; }
  .label-navigation:has(.nav-item) { min-height: 96px; }

  .compose {
    display: flex;
    width: 100%;
    min-height: 44px;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: 0 var(--space-4);
    border-radius: var(--radius-lg);
    color: var(--fm-compose-text);
    background: var(--fm-compose-surface);
    cursor: pointer;
    font-size: 0.875rem;
    font-weight: 600;
    transition: background var(--motion-fast);
  }

  .collapsed {
    --nav-height: 44px;
    padding-inline: 6px;
    align-items: center;
  }

  .collapsed .compose {
    width: 44px;
    min-width: 44px;
    margin-inline: auto;
    padding: 0;
  }

  .collapsed .compose span,
  .collapsed .label {
    display: none;
  }

  .collapsed .nav-item {
    grid-template-columns: 20px;
    justify-content: center;
    padding-inline: 0;
  }

  .collapsed nav .count {
    position: absolute;
    top: 0;
    right: 0;
    min-width: 17px;
    padding: 0 4px;
    border: 2px solid var(--fm-canvas);
    font-size: 0.6875rem;
    line-height: 14px;
    border-radius: var(--radius-pill);
    background: var(--fm-surface);
    font-weight: 600;
  }

  .compose:hover:not(:disabled) {
    background: var(--fm-compose-hover);
  }

  .compose:active:not(:disabled) {
    transition: none;
    background: var(--fm-primary-pressed);
  }

  .compose:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }

  nav {
    display: flex;
    min-height: 100%;
    flex: none;
    flex-direction: column;
    gap: 2px;
  }

  .nav-item {
    position: relative;
    display: grid;
    width: 100%;
    grid-template-columns: 20px minmax(0, 1fr) auto;
    min-height: var(--nav-height);
    align-items: center;
    gap: var(--space-3);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    color: var(--fm-text-secondary);
    cursor: pointer;
    font-size: 0.875rem;
    text-align: left;
  }

  .nav-item:hover, .collapse-toggle:hover {
    color: var(--fm-text);
    background: var(--fm-surface-hover);
  }

  .nav-item.active {
    color: var(--fm-primary);
    background: var(--fm-surface-selected);
    font-weight: 600;
  }

  .count {
    min-width: 22px;
    padding: 0;
    border-radius: var(--radius-md);
    color: var(--fm-text-secondary);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  .active .count {
    color: var(--fm-primary);
  }

  .collapsed .active .count {
    color: var(--fm-text-inverse);
    background: var(--fm-primary);
  }

  .sidebar button:active:not(:disabled, .compose) { background: var(--fm-surface-selected); }
  .collapsed .sidebar-collapse, .collapsed .collapse-toggle { min-height: 44px; min-width: 44px; }
  .sidebar button:focus-visible { outline-offset: -3px; }

  @media (max-width: 900px) {
    .sidebar {
      display: none;
    }
  }
  .sidebar-collapse { min-height: 40px; }

  @media (any-pointer: coarse) {
    .nav-item { min-height: 44px; }
    nav { gap: 4px; }
  }

  @media (max-height: 480px) {
    .sidebar { gap: 6px; }
  }

  @media (max-height: 280px) {
    .sidebar { overflow-y: auto; }
    nav { min-height: auto; }
    .sidebar-navigation, .label-navigation { flex: none; max-height: none; overflow: visible; }
  }
</style>
