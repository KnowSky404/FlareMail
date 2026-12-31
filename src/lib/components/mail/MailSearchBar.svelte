<script module lang="ts">
  export type MailSearch = {
    scope: string;
    query: string;
    busy: boolean;
    disabled: boolean;
    invalid: boolean;
    shortcutsEnabled: boolean;
    onQueryChange: (query: string) => void;
    onCompositionChange: (active: boolean) => void;
  };
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { CircleHelp, LoaderCircle, Search, X } from '@lucide/svelte';
  import { Dialog, IconButton } from '$lib/components/ui';
  import { buttonClass } from '$lib/components/ui/styles';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import { limitWorkspaceSearchQuery } from '$lib/client/workspace-url-controller';

  let { mailSearch, id = 'mail-search' }: {
    mailSearch: MailSearch;
    id?: string;
  } = $props();

  const { t } = useLocale();
  const query = $derived(mailSearch.query);
  const disabled = $derived(mailSearch.disabled);
  let searchInput = $state<HTMLInputElement>();
  let helpButton = $state<HTMLButtonElement>();
  let helpOpen = $state(false);
  let composing = $state(false);

  // A parent update for the committed prefix can arrive in the same turn as
  // compositionstart. The native editor owns both text and caret until commit.
  $effect(() => {
    if (!composing && searchInput && searchInput.value !== query) searchInput.value = query;
  });

  function setComposing(active: boolean) {
    if (composing === active) return;
    composing = active;
    mailSearch.onCompositionChange(active);
  }

  onMount(() => {
    const { onCompositionChange } = mailSearch;
    const focusSearch = () => searchInput?.focus();
    window.addEventListener('flaremail:focus-search', focusSearch);
    return () => {
      window.removeEventListener('flaremail:focus-search', focusSearch);
      if (composing) onCompositionChange(false);
    };
  });

  function changeSearch(input: HTMLInputElement) {
    if (disabled || !input.isConnected) return;
    const raw = input.value;
    const normalized = limitWorkspaceSearchQuery(raw);
    if (normalized !== raw) {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const leadingWhitespace = raw.length - raw.trimStart().length;
      input.value = normalized;
      if (start !== null && end !== null) {
        input.setSelectionRange(Math.max(0, start - leadingWhitespace), Math.max(0, end - leadingWhitespace));
      }
    }
    mailSearch.onQueryChange(normalized);
  }

  function clearSearch() {
    if (disabled || composing) return;
    searchInput?.focus({ preventScroll: true });
    mailSearch.onQueryChange('');
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (composing || event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (!query || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    clearSearch();
  }
</script>

<div class="mail-search-root flex min-w-0 flex-1 items-center gap-1">
  <div class="relative min-w-0 flex-1">
    <label class="sr-only" for={id}>{t('mail.search')}</label>
    <span class="leading-icon pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--fm-text-muted)]" aria-hidden="true">
      {#if mailSearch.busy}
        <LoaderCircle class="size-4 animate-spin motion-reduce:animate-none" />
      {:else}
        <Search class="size-[17px]" />
      {/if}
    </span>
    <input
      bind:this={searchInput}
      {id}
      type="text"
      role="searchbox"
      inputmode="search"
      placeholder={t('mail.search')}
      {disabled}
      autocomplete="off"
      enterkeyhint="search"
      spellcheck="false"
      class="fm-field w-full pl-9 text-sm"
      aria-describedby={`${id}-hint`}
      aria-invalid={mailSearch.invalid || undefined}
      aria-keyshortcuts={mailSearch.shortcutsEnabled && !disabled ? '/' : undefined}
      aria-busy={mailSearch.busy}
      onkeydown={handleKeydown}
      oncompositionstart={() => setComposing(true)}
      oninput={(event) => {
        // Some IMEs emit an unflagged input before compositionend.
        if (!composing && !(event instanceof InputEvent && event.isComposing)) changeSearch(event.currentTarget);
      }}
      oncompositionend={(event) => {
        setComposing(false);
        changeSearch(event.currentTarget);
      }}
    />
    {#if query}
      <IconButton
        ariaLabel={t('mail.clearSearch')}
        {disabled}
        size="sm"
        containerClass="!absolute right-0 top-1/2 -translate-y-1/2"
        class="fm-search-clear size-8"
        onclick={clearSearch}
      >
        <X class="size-4" aria-hidden="true" />
      </IconButton>
    {:else if mailSearch.shortcutsEnabled && id === 'mail-search-desktop'}
      <kbd aria-hidden="true" class="pointer-events-none absolute right-2 top-1/2 inline-grid size-5 -translate-y-1/2 place-items-center rounded border border-[var(--fm-border-strong)] text-xs text-[var(--fm-text-muted)]">/</kbd>
    {/if}
    <span class="sr-only" id={`${id}-hint`}>{mailSearch.invalid ? t('mail.invalidSearchHelp') : t('mail.searchHint')}</span>
  </div>
  <button
    bind:this={helpButton}
    type="button"
    class={buttonClass('ghost', 'sm', 'search-help size-8 shrink-0 !px-0')}
    aria-label={t('mail.searchHelp')}
    aria-haspopup="dialog"
    title={t('mail.searchHelp')}
    onclick={() => helpOpen = true}
  >
    <CircleHelp class="size-[17px]" aria-hidden="true" />
  </button>
</div>

<Dialog class="!overflow-y-auto [&>div]:!flex-none [&>div]:!overflow-visible" open={helpOpen} title={t('mail.searchHelp')} size="sm" restoreFocusElement={helpButton} onClose={() => helpOpen = false}>
  <div class="text-sm">
    <p class="mb-3 text-[var(--fm-text-secondary)]">{t('mail.searchExamples')}</p>
    <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 [overflow-wrap:anywhere]">
      {#each [
        [t('mail.from'), 'from:alex'],
        [t('mail.to'), 'to:team'],
        [t('mail.subject'), 'subject:"Q2 plan"'],
        [t('shell.labels'), 'label:work'],
        [t('mail.date'), 'date:2026-05-01'],
        [t('mail.unread'), 'is:unread'],
        [t('mail.attachments'), 'attachment:yes']
      ] as [label, example]}
        <dt>{label}</dt>
        <dd><code>{example}</code></dd>
      {/each}
    </dl>
  </div>
</Dialog>

<style>
  input.fm-field {
    height: 40px;
    border-color: var(--fm-control-edge);
    padding-right: 36px;
    border-radius: var(--radius-lg);
    background: var(--fm-search-surface);
  }
  input.fm-field:hover { border-color: var(--fm-border-strong); }
  kbd { border-color: var(--fm-control-edge); background: var(--fm-surface); }
  input.fm-field:focus { border-color: var(--fm-focus); background: var(--fm-surface); }
  .leading-icon:has(+ input:focus) { color: var(--fm-primary); }
  input:focus ~ kbd { visibility: hidden; }
  @media (max-width: 900px), (any-pointer: coarse) {
    input.fm-field { min-height: 44px; padding-right: 48px; }
  }
</style>
