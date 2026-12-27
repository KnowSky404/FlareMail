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

<aside id="fm-main-sidebar" class:collapsed class="sidebar" aria-label={t('shell.mailNavigation')}>
  <Tooltip content={t('shell.compose')} side="right" floating disabled={!collapsed} class="w-full">
    {#snippet trigger(tooltipId)}
      <button class="compose" type="button" aria-label={t('shell.compose')} aria-describedby={collapsed ? tooltipId : undefined} disabled={pending} onclick={onCompose}>
        <PenLine size={18} strokeWidth={2} aria-hidden="true" />
        <span>{t('shell.compose')}</span>
      </button>
    {/snippet}
  </Tooltip>

  <div class="sidebar-navigation">
  <nav aria-label={t('shell.mainNavigation')}>
    {#each navigation as item}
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
            class="fm-touch-target"
            onclick={() => item.id === 'domains' || item.id === 'addresses' ? onSelectManagementView?.(item.id) : onSelectSection(item.id)}
          >
            <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
            <span class="label">{item.label}</span>
            {#if item.count && item.count > 0}
              <span id={`sidebar-${item.id}-count`} class="count" aria-label={countDescription} title={countDescription}>{formatNavigationCount(i18n.locale, item.count)}</span>
            {/if}
          </button>
        {/snippet}
      </Tooltip>
    {/each}
  </nav>

  <div class="label-navigation" aria-label={t('shell.labels')}>
    <div class="label-navigation-heading">
      <span class="label">{t('shell.labels')}</span>
      <Tooltip content={t('label.create')} side="right" floating>
        {#snippet trigger(tooltipId)}
          <button type="button" class="collapse-toggle fm-touch-target" aria-label={t('label.create')} aria-describedby={tooltipId} onclick={() => onCreateLabel?.()}><Plus size={16} aria-hidden="true" /></button>
        {/snippet}
      </Tooltip>
    </div>
    {#each labels as userLabel (userLabel.id)}
      <Tooltip content={userLabel.name} side="right" floating disabled={!collapsed} class="w-full">
        {#snippet trigger(tooltipId)}
          <button type="button" class:active={activeSection === 'label' && activeLabelId === userLabel.id} aria-current={activeSection === 'label' && activeLabelId === userLabel.id ? 'page' : undefined} aria-label={userLabel.name} aria-describedby={collapsed ? tooltipId : undefined} class="fm-touch-target label-item" onclick={() => onSelectLabel?.(userLabel.id)}>
            <Tag size={17} strokeWidth={1.8} aria-hidden="true" /><span class="label">{userLabel.name}</span>
          </button>
        {/snippet}
      </Tooltip>
    {/each}
  </div>
  </div>

  <footer class="sidebar-footer">
    <p class="powered">{t('shell.powered')}</p>
    <Tooltip content={collapsed ? t('shell.expand') : t('shell.collapse')} side="right" floating disabled={!collapsed} class="w-full">
      {#snippet trigger(tooltipId)}
        <button class="sidebar-collapse fm-touch-target" type="button" aria-expanded={!collapsed} aria-controls="fm-main-sidebar" aria-label={collapsed ? t('shell.expand') : t('shell.collapse')} aria-describedby={collapsed ? tooltipId : undefined} onclick={() => onToggleCollapsed?.()}>
          {#if collapsed}<PanelLeftOpen size={18} aria-hidden="true" />{:else}<PanelLeftClose size={18} aria-hidden="true" />{/if}
          <span class="label">{collapsed ? t('shell.expand') : t('shell.collapse')}</span>
        </button>
      {/snippet}
    </Tooltip>
  </footer>
</aside>

<style>
  .sidebar {
    display: flex;
    min-height: 0;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-2);
    overflow: hidden;
    background: var(--fm-canvas);
  }

  .sidebar-navigation { flex: 1; min-height: 0; width: 100%; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
  .sidebar-footer { flex: none; width: 100%; padding-top: var(--space-2); }
  .sidebar-collapse { display: flex; width: 100%; min-height: 40px; align-items: center; gap: var(--space-3); padding: 0 var(--space-3); border: 0; border-radius: var(--radius-pill); color: var(--fm-text-secondary); background: transparent; font: 400 13px/1.4 var(--font-sans); cursor: pointer; }
  .sidebar-collapse:hover { background: var(--fm-surface-hover); }
  .collapsed .sidebar-collapse { justify-content: center; padding: 0; }
  .collapsed .label-navigation-heading { justify-content: center; padding-left: 0; }
  .collapsed .label-item { justify-content: center; padding-inline: 0; }
  nav :global(.management-start) { margin-top: var(--space-3); padding-top: var(--space-3); border-top: 1px solid var(--fm-border); }

  .collapse-toggle {
    display: inline-grid;
    width: 36px;
    height: 32px;
    place-items: center;
    border: 0;
    border-radius: var(--radius-md);
    color: var(--fm-text-muted);
    background: transparent;
    cursor: pointer;
  }

  .collapse-toggle:hover { color: var(--fm-text); background: var(--fm-surface-hover); }

  .label-navigation { min-height: 0; max-height: 35dvh; overflow-y: auto; margin-top: var(--space-4); scrollbar-width: thin; }
  .label-navigation-heading { display: flex; align-items: center; justify-content: space-between; padding-left: var(--space-3); color: var(--fm-text-muted); font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
  .label-item { display: flex; width: 100%; min-width: 0; min-height: 32px; align-items: center; gap: var(--space-3); padding: 0 var(--space-3); border: 0; border-radius: var(--radius-pill); color: var(--fm-text-secondary); background: transparent; text-align: left; cursor: pointer; font-size: 14px; }
  .label-item:hover { background: var(--fm-surface-hover); }
  .label-item.active { color: var(--fm-primary); background: var(--fm-primary-soft); }
  .label-item .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .compose {
    display: flex;
    width: fit-content;
    min-width: 144px;
    min-height: 56px;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: 0 var(--space-4);
    border: 0;
    border-radius: 16px;
    color: var(--fm-compose-text);
    background: var(--fm-compose-surface);
    cursor: pointer;
    font-size: 14px;
    font-weight: 600;
    transition: background var(--motion-fast), border-color var(--motion-fast);
  }

  .collapsed {
    align-items: center;
  }

  .collapsed .compose {
    width: 44px;
    min-width: 44px;
    padding: 0;
  }

  .collapsed .compose span,
  .collapsed .label,
  .collapsed .powered {
    display: none;
  }

  .collapsed nav {
    width: 100%;
  }

  .collapsed nav button {
    grid-template-columns: 20px;
    justify-content: center;
    padding-inline: 0;
  }

  .collapsed nav .count {
    position: absolute;
    top: 1px;
    right: 1px;
    min-width: 17px;
    padding: 0 4px;
    border: 2px solid var(--fm-canvas);
    font-size: 9px;
    line-height: 14px;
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
    flex-direction: column;
    gap: 2px;
  }

  nav button {
    position: relative;
    display: grid;
    width: 100%;
    grid-template-columns: 20px minmax(0, 1fr) auto;
    min-height: 32px;
    align-items: center;
    gap: var(--space-3);
    padding: 0 var(--space-3);
    border: 0;
    border-radius: var(--radius-pill);
    color: var(--fm-text-secondary);
    background: transparent;
    cursor: pointer;
    font-size: 14px;
    text-align: left;
  }

  nav button:hover {
    color: var(--fm-text);
    background: var(--fm-surface-hover);
  }

  nav button.active {
    color: var(--fm-text);
    background: var(--fm-surface-selected);
    font-weight: 600;
  }

  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .count {
    min-width: 22px;
    padding: 0;
    border-radius: var(--radius-pill);
    color: var(--fm-text-secondary);
    background: transparent;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  .active .count {
    color: var(--fm-text);
    background: transparent;
  }

  .powered {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    color: var(--fm-text-muted);
    font-size: 11px;
    line-height: 1.5;
  }

  @media (max-width: 1279px) {
    .sidebar { padding-inline: var(--space-2); }
  }

  @media (max-width: 900px) {
    .sidebar {
      display: none;
    }
  }
  nav button:focus-visible, .label-item:focus-visible { outline-offset: -3px; }

  @media (any-pointer: coarse) {
    nav button, .sidebar-collapse, .label-item { min-height: 44px; }
    nav { gap: 4px; }
  }

  @media (max-height: 480px) {
    .sidebar { overflow-y: auto; }
    .sidebar-navigation, .label-navigation { flex: none; max-height: none; overflow: visible; }
  }
</style>
