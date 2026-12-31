<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import FileText from '@lucide/svelte/icons/file-text';
  import Archive from '@lucide/svelte/icons/archive';
  import Inbox from '@lucide/svelte/icons/inbox';
  import Star from '@lucide/svelte/icons/star';
  import Menu from '@lucide/svelte/icons/menu';
  import PenLine from '@lucide/svelte/icons/pen-line';
  import Send from '@lucide/svelte/icons/send';
  import Settings from '@lucide/svelte/icons/settings';
  import Globe2 from '@lucide/svelte/icons/globe-2';
  import AtSign from '@lucide/svelte/icons/at-sign';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Tag from '@lucide/svelte/icons/tag';
  import Plus from '@lucide/svelte/icons/plus';
  import { Drawer } from '$lib/components/ui';
  import Select from '$lib/components/ui/Select.svelte';
  import type { MailboxSection, MailUserLabel, UserProfile } from '$lib/domain/mail';
  import { describeNavigationCount, formatNavigationCount, type NavigationCounts, type AttentionSection } from '$lib/client/navigation-counts';
  import BrandMark from './BrandMark.svelte';
  import LanguageSwitcher from './LanguageSwitcher.svelte';
  import AccountMenu from './AccountMenu.svelte';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import { applyTheme, readThemePreference, type ThemePreference } from '$lib/theme';

  type AppSection = MailboxSection | 'trash' | 'profile';

  let {
    profile,
    activeSection,
    heading,
    open = $bindable(false),
    rail = false,
    counts,
    notificationMenu,
    onCloseNotifications,
    managementView = 'settings',
    pending = false,
    userLabels = [],
    activeLabelId = null,
    onCompose,
    onSelectLabel,
    onCreateLabel,
    onSelectSection,
    onSelectManagementView,
    onOpenShortcuts,
    onOpenAbout,
    onLogout
  }: {
    profile: UserProfile;
    activeSection: AppSection;
    heading?: Snippet;
    open?: boolean;
    rail?: boolean;
    counts: NavigationCounts;
    notificationMenu?: Snippet<[onOpenChange: (open: boolean) => void]>;
    onCloseNotifications: () => void;
    managementView?: 'settings' | 'domains' | 'addresses';
    pending?: boolean;
    userLabels?: MailUserLabel[];
    activeLabelId?: string | null;
    onCompose: () => void;
    onSelectLabel?: (id: string) => void;
    onCreateLabel?: () => void;
    onSelectSection: (section: AppSection) => void;
    onSelectManagementView?: (view: 'domains' | 'addresses') => void;
    onOpenShortcuts: (trigger: HTMLElement | null) => void;
    onOpenAbout: (trigger: HTMLElement | null) => void;
    onLogout: () => void | Promise<void>;
  } = $props();

  let accountOpen = $state(false);
  let themePreference = $state<ThemePreference>('system');
  const i18n = useLocale();
  const { t } = i18n;

  onMount(() => {
    themePreference = readThemePreference();
    const mobile = matchMedia('(max-width: 900px)');
    const wide = matchMedia('(min-width: 1200px)');
    const syncNavigation = async () => {
      accountOpen = false;
      if (!open) return;
      open = false;
      await tick();
      const id = mobile.matches ? 'fm-mobile-toggle' : 'fm-nav-toggle';
      const toggle = document.getElementById(id);
      const target = toggle?.getClientRects().length ? toggle : document.querySelector<HTMLElement>('.fm-detail-back button');
      target?.focus({ preventScroll: true });
    };
    mobile.addEventListener('change', syncNavigation);
    wide.addEventListener('change', syncNavigation);
    const syncTheme = (event: Event) => {
      const detail = (event as CustomEvent<{ preference?: ThemePreference }>).detail;
      if (detail?.preference) themePreference = detail.preference;
    };
    window.addEventListener('flaremail:theme-change', syncTheme);
    return () => {
      mobile.removeEventListener('change', syncNavigation);
      wide.removeEventListener('change', syncNavigation);
      window.removeEventListener('flaremail:theme-change', syncTheme);
    };
  });

  const navTitle = $derived(rail ? t('shell.mailNavigation') : t('shell.mobileNavigation'));
  // Resource tables already have a page heading, count and primary action.
  const resourceView = $derived(activeSection === 'profile' && managementView !== 'settings');

  function countId(section: AttentionSection) {
    return counts[section] ? `mobile-${section}-count` : undefined;
  }

  function select(section: AppSection) {
    onSelectSection(section);
    open = false;
  }

  function selectManagement(view: 'domains' | 'addresses') {
    onSelectManagementView?.(view);
    open = false;
  }
  function selectLabel(id: string) {
    onSelectLabel?.(id);
    open = false;
  }
</script>

{#snippet badge(section: AttentionSection)}
  {@const count = counts[section]}
  {#if count && count > 0}
    {@const description = describeNavigationCount(i18n.locale, section, count)}
    <small id={countId(section)} aria-label={description} title={description}>{formatNavigationCount(i18n.locale, count)}</small>
  {/if}
{/snippet}

<header class="mobile-bar" class:resourceView>
  <button id="fm-mobile-toggle" class="icon" type="button" aria-haspopup="dialog" aria-controls={open ? 'mobile-navigation-drawer' : undefined} aria-label={t('shell.openNavigation')} aria-expanded={open} onclick={() => { accountOpen = false; onCloseNotifications(); open = true; }}>
    <Menu size={21} aria-hidden="true" />
  </button>
  <BrandMark compact={!resourceView} />
  {#if heading}
    {@render heading()}
  {:else if activeSection === 'profile' && !resourceView}
    <strong class="min-w-0 flex-1 truncate text-base font-semibold">
      {t('common.settings')}
    </strong>
  {/if}
  <button class="compose" type="button" aria-label={t('shell.compose')} title={t('shell.compose')} disabled={pending} onclick={onCompose}>
    <PenLine size={18} aria-hidden="true" /><span>{t('shell.compose')}</span>
  </button>
  {@render notificationMenu?.((next) => {
    if (next) open = accountOpen = false;
  })}
  <AccountMenu id="mobile-account-menu" {profile} {pending} open={accountOpen} onOpenChange={(next) => {
    accountOpen = next;
    if (next) {
      open = false;
      onCloseNotifications();
    }
  }} {onOpenAbout} {onLogout} />
</header>

<Drawer id="mobile-navigation-drawer" {open} title={navTitle} description={t('shell.mobileNavigationDescription')} side="left" width="sm" class="navigation-drawer" onClose={() => (open = false)}>
    <nav class="mobile-nav-list flex flex-col gap-1 pt-3" aria-label={navTitle}>
      <button aria-current={activeSection === 'inbox' ? 'page' : undefined} type="button" aria-label={counts.inbox ? `${t('shell.inbox')} ${formatNavigationCount(i18n.locale, counts.inbox!)}` : t('shell.inbox')} aria-describedby={countId('inbox')} onclick={() => select('inbox')}>
        <Inbox size={19} aria-hidden="true" /><span>{t('shell.inbox')}</span>{@render badge('inbox')}
      </button>
      <button aria-current={activeSection === 'starred' ? 'page' : undefined} type="button" onclick={() => select('starred')}>
        <Star size={19} aria-hidden="true" /><span>{t('shell.starred')}</span>
      </button>
      <button aria-current={activeSection === 'drafts' ? 'page' : undefined} type="button" aria-label={counts.drafts ? `${t('shell.drafts')} ${formatNavigationCount(i18n.locale, counts.drafts!)}` : t('shell.drafts')} aria-describedby={countId('drafts')} onclick={() => select('drafts')}>
        <FileText size={19} aria-hidden="true" /><span>{t('shell.drafts')}</span>{@render badge('drafts')}
      </button>
      <button aria-current={activeSection === 'sent' ? 'page' : undefined} type="button" onclick={() => select('sent')}>
        <Send size={19} aria-hidden="true" /><span>{t('shell.sent')}</span>
      </button>
      <button aria-current={activeSection === 'archive' ? 'page' : undefined} type="button" onclick={() => select('archive')}>
        <Archive size={19} aria-hidden="true" /><span>{t('shell.archive')}</span>
      </button>
      <button aria-current={activeSection === 'trash' ? 'page' : undefined} type="button" onclick={() => select('trash')}>
        <Trash2 size={19} aria-hidden="true" /><span>{t('shell.trash')}</span>
      </button>
      <div class="flex items-center justify-between px-3 pt-2 text-xs font-semibold text-[var(--fm-text-muted)]">
        <span>{t('shell.labels')}</span>
        <button type="button" class="grid size-11 place-items-center rounded-md hover:bg-[var(--fm-surface-hover)]" aria-label={t('label.create')} onclick={() => { onCreateLabel?.(); open = false; }}><Plus size={18} aria-hidden="true" /></button>
      </div>
      {#each userLabels as userLabel (userLabel.id)}
        <button aria-current={activeSection === 'label' && activeLabelId === userLabel.id ? 'page' : undefined} type="button" onclick={() => selectLabel(userLabel.id)}>
          <Tag size={19} aria-hidden="true" /><span>{userLabel.name}</span>
        </button>
      {/each}
      <button aria-current={activeSection === 'profile' && managementView === 'domains' ? 'page' : undefined} type="button" onclick={() => selectManagement('domains')}>
        <Globe2 size={19} aria-hidden="true" /><span>{t('shell.domains')}</span>
      </button>
      <button aria-current={activeSection === 'profile' && managementView === 'addresses' ? 'page' : undefined} type="button" onclick={() => selectManagement('addresses')}>
        <AtSign size={19} aria-hidden="true" /><span>{t('shell.addresses')}</span>
      </button>
      <button aria-current={activeSection === 'profile' && managementView === 'settings' ? 'page' : undefined} type="button" onclick={() => select('profile')}>
        <Settings size={19} aria-hidden="true" /><span>{t('common.settings')}</span>
      </button>
      <div class="mt-3 grid gap-3 border-t border-[var(--fm-border)] px-3 pt-3">
        <button type="button" class="flex min-h-11 items-center justify-between rounded-md px-2 text-sm text-[var(--fm-primary)]" aria-haspopup="dialog" onclick={() => {
          open = false;
          onOpenShortcuts(document.getElementById(rail ? 'fm-nav-toggle' : 'fm-mobile-toggle'));
        }}>{t('shortcut.title')}<span aria-hidden="true">…</span></button>
        <LanguageSwitcher />
        <Select
          id="mobile-theme"
          label={t('settings.theme')}
          value={themePreference}
          options={[
            { value: 'system', label: t('settings.themeSystem') },
            { value: 'light', label: t('settings.themeLight') },
            { value: 'dark', label: t('settings.themeDark') }
          ]}
          onchange={(value) => applyTheme(value as ThemePreference)}
        />
      </div>
    </nav>
</Drawer>

<style>
  .mobile-bar {
    position: relative;
    z-index: 40;
    display: none;
    height: calc(52px + env(safe-area-inset-top));
    align-items: center;
    gap: var(--space-2);
    padding: env(safe-area-inset-top) var(--space-2) 0;
    border-bottom: 1px solid var(--fm-border);
    background: var(--fm-surface);
  }

  .mobile-bar :global(.notification-trigger) {
    min-width: 44px;
    min-height: 44px;
  }

  .resourceView :global(.brand) {
    --brand-mark-size: 28px;
    flex: 1;
  }

  .icon,
  .compose {
    display: inline-flex;
    min-width: 44px;
    min-height: 44px;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-md);
    color: var(--fm-text-secondary);
  }

  .compose {
    gap: 6px;
    padding-inline: var(--space-3);
    background: var(--fm-primary);
    color: var(--fm-text-inverse);
    border-radius: var(--radius-lg);
    font-weight: 600;
  }

  .mobile-nav-list { --control-default: 44px; }

  .mobile-nav-list > button {
    display: grid;
    grid-template-columns: 22px minmax(0, 1fr) auto;
    min-height: 48px;
    align-items: center;
    gap: var(--space-3);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    color: var(--fm-text-secondary);
    text-align: left;
  }

  :global(.navigation-drawer) {
    width: min(336px, calc(100vw - 48px));
    padding-block: env(safe-area-inset-top) env(safe-area-inset-bottom);
  }

  .mobile-nav-list button span { overflow-wrap: anywhere; }
  .mobile-nav-list button:hover, .icon:hover { background: var(--fm-surface-hover); }
  .mobile-nav-list button:active, .icon:active { background: var(--fm-primary-soft); }
  .mobile-nav-list button[aria-current="page"] {
    color: var(--fm-primary);
    background: var(--fm-surface-selected);
    font-weight: 600;
  }

  .mobile-nav-list small {
    font-size: 0.75rem;
  }

  @media (max-width: 900px) {
    .mobile-bar {
      display: flex;
    }
  }

  .compose:hover:not(:disabled) { background: var(--fm-primary-hover); }
  .compose:active:not(:disabled) { background: var(--fm-primary-pressed); }
  .compose:disabled { opacity: .6; }
  @media (max-width: 359px) {
    .mobile-bar:not(.resourceView) :global(.brand),
    .resourceView :global(.mark) { display: none; }
  }
  @media (max-width: 640px) {
    .mobile-bar { gap: var(--space-1); }

    .compose span {
      display: none;
    }

    .compose {
      padding: 0;
    }
  }
</style>
