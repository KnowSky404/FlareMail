<script lang="ts">
  import { DEFAULT_LAYOUT_PREFERENCES, layoutPreferenceRange } from '$lib/client/layout-preferences';
  import { onMount, type Snippet } from 'svelte';
  import Monitor from '@lucide/svelte/icons/monitor';
  import Moon from '@lucide/svelte/icons/moon';
  import Rows3 from '@lucide/svelte/icons/rows-3';
  import Settings2 from '@lucide/svelte/icons/settings-2';
  import Sun from '@lucide/svelte/icons/sun';
  import type { UserProfile } from '$lib/domain/mail';
  import { applyTheme, readThemePreference, type ThemePreference } from '$lib/theme';
  import { DropdownMenu } from '$lib/components/ui';
  import { nextRadioIndex } from '$lib/components/ui/radio-navigation';
  import BrandMark from './BrandMark.svelte';
  import AccountMenu from './AccountMenu.svelte';
  import LanguageSwitcher from './LanguageSwitcher.svelte';
  import MailSearchBar from '$lib/components/mail/MailSearchBar.svelte';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    profile,
    notificationMenu,
    onCloseNotifications,
    searchQuery = '',
    density = 'comfortable',
    pending = false,
    onOpenAbout,
    onLogout,
    onSearchQueryChange,
    onToggleDensity,
    splitWidth,
    maxWidth,
    onChooseWidth
  }: {
    profile: UserProfile;
    notificationMenu?: Snippet<[onOpenChange: (open: boolean) => void]>;
    onCloseNotifications: () => void;
    searchQuery?: string;
    density?: 'comfortable' | 'compact';
    pending?: boolean;
    onOpenAbout: (trigger: HTMLElement | null) => void;
    onLogout: () => void | Promise<void>;
    onSearchQueryChange?: (query: string) => void;
    onToggleDensity?: () => void;
    splitWidth?: number;
    maxWidth: number;
    onChooseWidth: (width: number) => void;
  } = $props();

  let themePreference = $state<ThemePreference>('system');
  let preferencesOpen = $state(false);
  let accountOpen = $state(false);
  let showDesktopSearch = $state(false);
  const { t } = useLocale();
  const themeChoices = ['system', 'light', 'dark'] as const;
  const densityChoices = ['comfortable', 'compact'] as const;

  const widthChoices = $derived([
    { label: t('shell.narrow'), width: layoutPreferenceRange().min },
    { label: t('shell.standard'), width: DEFAULT_LAYOUT_PREFERENCES.listWidth },
    { label: t('shell.wide'), width: maxWidth }
  ]);

  onMount(() => {
    themePreference = readThemePreference();
    applyTheme(themePreference);

    const layoutMedia = matchMedia('not all and (max-width: 900px)');
    const syncDesktopSearch = () => {
      showDesktopSearch = layoutMedia.matches;
      if (!showDesktopSearch) preferencesOpen = accountOpen = false;
    };
    syncDesktopSearch();
    layoutMedia.addEventListener('change', syncDesktopSearch);

    const syncThemePreference = (event: Event) => {
      const detail = (event as CustomEvent<{ preference?: ThemePreference }>).detail;
      if (detail?.preference) themePreference = detail.preference;
    };
    window.addEventListener('flaremail:theme-change', syncThemePreference);
    return () => {
      layoutMedia.removeEventListener('change', syncDesktopSearch);
      window.removeEventListener('flaremail:theme-change', syncThemePreference);
    };
  });

  function setTheme(next: ThemePreference) {
    themePreference = next;
    applyTheme(next);
  }

  function setDensity(next: 'comfortable' | 'compact') {
    if (next !== density) onToggleDensity?.();
  }

  function handlePreferenceRadioKeydown<T extends string>(
    event: KeyboardEvent,
    values: readonly T[],
    select: (value: T) => void
  ) {
    const currentButton = event.currentTarget as HTMLButtonElement;
    const group = currentButton.parentElement;
    if (!group) return;
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const nextIndex = nextRadioIndex(event.key, buttons.indexOf(currentButton), buttons.length);
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    select(values[nextIndex]);
    buttons[nextIndex]?.focus({ preventScroll: true });
  }
</script>

<header class="topbar">
  <div class="identity flex min-w-0 items-center gap-3">
    <BrandMark />
  </div>

  <div class="topbar-search relative flex w-full min-w-0 items-center justify-center">
    {#if showDesktopSearch}
      <MailSearchBar id="mail-search-desktop" query={searchQuery} disabled={pending} onQueryChange={onSearchQueryChange} />
      {#if !searchQuery}
        <kbd aria-hidden="true">/</kbd>
      {/if}
    {/if}
  </div>

  <div class="actions flex min-w-0 items-center justify-end gap-2" role="group" aria-label={t('shell.topbarActions')}>
    {@render notificationMenu?.((open) => {
      if (open) preferencesOpen = accountOpen = false;
    })}

    <DropdownMenu
      id="display-preferences"
      viewportAware
      open={preferencesOpen}
      align="end"
      contentRole="dialog"
      showChevron={false}
      triggerAriaLabel={t('shell.displayPreferences')}
      triggerTitle={t('shell.displayPreferences')}
      triggerClass="topbar-icon-trigger"
      initialFocusSelector='[role="radiogroup"] [role="radio"][aria-checked="true"]'
      onOpenChange={(open) => {
        preferencesOpen = open;
        if (open) {
          accountOpen = false;
          onCloseNotifications();
        }
      }}
    >
      {#snippet trigger()}
        <Settings2 class="size-[18px]" aria-hidden="true" />
      {/snippet}
      {#snippet children()}
        <div class="preference-panel grid p-3">
          <section aria-labelledby="display-preferences-theme">
            <h2 id="display-preferences-theme">{t('settings.theme')}</h2>
            <div class="preference-options" role="radiogroup" aria-label={t('settings.theme')}>
              <button class:active={themePreference === 'system'} type="button" role="radio" aria-checked={themePreference === 'system'} tabindex={themePreference === 'system' ? 0 : -1} onclick={() => setTheme('system')} onkeydown={(event) => handlePreferenceRadioKeydown(event, themeChoices, setTheme)}>
                <Monitor class="size-4" aria-hidden="true" />
                <span>{t('settings.themeSystem')}</span>
              </button>
              <button class:active={themePreference === 'light'} type="button" role="radio" aria-checked={themePreference === 'light'} tabindex={themePreference === 'light' ? 0 : -1} onclick={() => setTheme('light')} onkeydown={(event) => handlePreferenceRadioKeydown(event, themeChoices, setTheme)}>
                <Sun class="size-4" aria-hidden="true" />
                <span>{t('settings.themeLight')}</span>
              </button>
              <button class:active={themePreference === 'dark'} type="button" role="radio" aria-checked={themePreference === 'dark'} tabindex={themePreference === 'dark' ? 0 : -1} onclick={() => setTheme('dark')} onkeydown={(event) => handlePreferenceRadioKeydown(event, themeChoices, setTheme)}>
                <Moon class="size-4" aria-hidden="true" />
                <span>{t('settings.themeDark')}</span>
              </button>
            </div>
          </section>
          <section aria-labelledby="display-preferences-density">
            <h2 id="display-preferences-density">{t('settings.density')}</h2>
            <div class="preference-options" role="radiogroup" aria-label={t('settings.density')}>
              <button class:active={density === 'comfortable'} type="button" role="radio" aria-checked={density === 'comfortable'} tabindex={density === 'comfortable' ? 0 : -1} onclick={() => setDensity('comfortable')} onkeydown={(event) => handlePreferenceRadioKeydown(event, densityChoices, setDensity)}>
                <Rows3 class="size-4" aria-hidden="true" />
                <span>{t('shell.standardDensity')}</span>
              </button>
              <button class:active={density === 'compact'} type="button" role="radio" aria-checked={density === 'compact'} tabindex={density === 'compact' ? 0 : -1} onclick={() => setDensity('compact')} onkeydown={(event) => handlePreferenceRadioKeydown(event, densityChoices, setDensity)}>
                <Rows3 class="size-4" aria-hidden="true" />
                <span>{t('shell.compactDensity')}</span>
              </button>
            </div>
          </section>
          <section aria-labelledby="display-preferences-language">
            <h2 id="display-preferences-language">{t('settings.language')}</h2>
            <LanguageSwitcher variant="segmented" class="preference-options" />
          </section>
          {#if splitWidth !== undefined}
            <section aria-labelledby="display-preferences-width">
              <h2 id="display-preferences-width">{t('shell.width')} · {splitWidth} px</h2>
              <div class="preference-options width-options" role="group" aria-label={t('shell.width')}>
                {#each widthChoices as choice}
                  <button
                    type="button"
                    class:active={splitWidth === choice.width}
                    aria-pressed={splitWidth === choice.width}
                    onclick={() => onChooseWidth(choice.width)}
                  >{choice.label}</button>
                {/each}
              </div>
            </section>
          {/if}
        </div>
      {/snippet}
    </DropdownMenu>

    <AccountMenu {profile} {pending} open={accountOpen} {onOpenAbout} {onLogout} onOpenChange={(open) => {
      accountOpen = open;
      if (open) {
        preferencesOpen = false;
        onCloseNotifications();
      }
    }} />
  </div>
</header>

<style>
  .topbar {
    position: relative;
    z-index: 40;
    display: grid;
    grid-template-columns: 208px minmax(240px, 720px) minmax(172px, 1fr);
    align-items: center;
    height: var(--fm-desktop-topbar-height);
    gap: var(--space-4);
    padding: 0 var(--space-4);
    background: var(--fm-canvas);
  }

  .identity {
    --brand-mark-size: 32px;
    --brand-wordmark-size: 18px;
  }

  .topbar-search :global(.mail-search-root) {
    width: 100%;
  }

  .topbar-search kbd {
    position: absolute;
    right: 0.5rem;
    display: inline-flex;
    width: 22px;
    height: 22px;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--fm-border);
    border-radius: var(--radius-sm);
    color: var(--fm-text-muted);
    background: transparent;
    font: 12px/1 var(--font-sans);
    pointer-events: none;
  }

  .topbar-search :global(input) {
    height: 36px;
    padding-right: 2.75rem;
    border: 1px solid transparent;
    border-radius: var(--radius-lg);
    background: var(--fm-search-surface);
  }

  .topbar-search :global(input:focus) { background: var(--fm-surface); }
  .topbar :global(.fm-menu-trigger[aria-expanded="true"]) { background: var(--fm-primary-soft); color: var(--fm-primary); }

  :global(.topbar-icon-trigger) {
    height: 40px;
    border: 0;
    border-radius: var(--radius-pill);
    color: var(--fm-text-secondary);
    width: 40px;
  }

  :global(.topbar-icon-trigger:hover) {
    background: var(--fm-surface-hover);
  }

  :global(.menu-action) {
    display: flex;
    min-height: 36px;
    width: 100%;
    align-items: center;
    gap: 0.625rem;
    border-radius: var(--radius-md);
    padding: 0.5rem 0.625rem;
    color: var(--fm-text-secondary);
    text-align: start;
  }

  :global(.menu-action:hover) {
    background: var(--fm-surface-hover);
    color: var(--fm-text);
  }

  .preference-panel {
    width: min(20rem, calc(100vw - 2rem));
    gap: 0.875rem;
  }

  .preference-panel section {
    display: grid;
    gap: 0.375rem;
  }

  .preference-panel h2 {
    color: var(--fm-text-muted);
    font-size: 0.75rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .preference-panel :global(.preference-options) {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.25rem;
  }

  .preference-panel :global(.preference-options button) {
    display: grid;
    min-height: 56px;
    min-width: 0;
    place-items: center;
    gap: 0.25rem;
    border: 1px solid transparent;
    border-radius: var(--radius-md);
    padding: 0.375rem;
    color: var(--fm-text-secondary);
    font-size: 0.75rem;
    text-align: center;
  }

  .preference-panel :global(.preference-options button:hover),
  .preference-panel :global(.preference-options button.active) {
    border-color: var(--fm-primary);
    color: var(--fm-primary);
    background: var(--fm-primary-soft);
  }

  .preference-panel :global(.preference-options button:focus-visible) {
    outline: 2px solid var(--fm-focus);
    outline-offset: 2px;
  }

  .preference-panel :global(.width-options button) { min-height: 44px; font-size: 0.8125rem; }
  .preference-panel :global(.preference-options button.active) { font-weight: 650; }
  .preference-panel :global(.preference-options button:active) { background: var(--fm-surface-selected); }
  @media (any-pointer: coarse) {
    .topbar :global(button), .topbar-search :global(input) { min-height: 44px; min-width: 44px; }
  }

  @media (width < 1200px) {
    .topbar {
      grid-template-columns: 168px minmax(200px, 1fr) minmax(164px, auto);
      gap: var(--space-3);
    }
  }

  @media (max-width: 900px) {
    .topbar {
      display: none;
    }
  }
</style>
