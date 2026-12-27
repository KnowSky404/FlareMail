<script lang="ts">
  import type { Snippet } from 'svelte';
  import { X } from '@lucide/svelte';
  import { cn, focusRing } from './styles';
  import { getOverlayFeedback, isTopOverlay, registerOverlay, renderedFocusables } from './overlay';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    open = false,
    title,
    id,
    children,
    onClose,
    showHeader = true,
    class: className = ''
  }: {
    open?: boolean;
    title: string;
    id?: string;
    children?: Snippet;
    onClose?: () => void;
    showHeader?: boolean;
    class?: string;
  } = $props();
  const { t } = useLocale();

  let readerElement = $state<HTMLElement>();
  let restoreElement: HTMLElement | null = null;
  const overlayToken = {};
  const feedback = getOverlayFeedback();
  const stableId = (value: string) => {
    let hash = 0;
    for (const character of value) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    return hash.toString(36);
  };
  const readerId = $derived(id ?? `reader-${stableId(title)}`);

  function focusables() {
    return renderedFocusables(readerElement);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !isTopOverlay(overlayToken)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose?.();
      return;
    }
    if (event.key !== 'Tab') return;
    const elements = focusables();
    if (!elements.length) return;
    const first = elements[0];
    const last = elements[elements.length - 1];
    if (document.activeElement === readerElement) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  $effect(() => {
    if (!open || typeof document === 'undefined' || !readerElement) return;
    restoreElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => { if (isTopOverlay(overlayToken)) readerElement?.focus(); });
    const releaseOverlay = registerOverlay(overlayToken, readerElement);
    document.addEventListener('keydown', handleKeydown);
    return () => {
      cancelAnimationFrame(frame);
      releaseOverlay();
      document.removeEventListener('keydown', handleKeydown);
      restoreElement?.focus();
      restoreElement = null;
    };
  });
</script>

{#if open}
  <div class="fixed inset-0 z-[80] bg-[var(--fm-overlay)] p-0 sm:p-3" role="presentation" onclick={(event) => { if (isTopOverlay(overlayToken) && event.target === event.currentTarget) onClose?.(); }}>
    <div
      bind:this={readerElement}
      data-reader-dialog
      class={cn('flex h-full max-h-full w-full flex-col overflow-hidden bg-[var(--fm-surface)] shadow-[var(--fm-shadow-overlay)] sm:rounded-[var(--radius-xl)] sm:border sm:border-[var(--fm-border)]', className)}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${readerId}-title`}
      tabindex="-1"
    >
      {#if showHeader}
        <header class="flex min-h-12 shrink-0 items-center gap-3 border-b border-[var(--fm-border)] px-3 sm:px-5">
          <h2 id={`${readerId}-title`} class="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--fm-text)]">{title}</h2>
          <button class={cn('grid size-11 shrink-0 place-items-center rounded-[var(--radius-md)] text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)] hover:text-[var(--fm-text)]', focusRing)} type="button" aria-label={t('reader.close')} title={t('reader.close')} onclick={() => onClose?.()}>
            <X class="size-5" aria-hidden="true" />
          </button>
        </header>
      {:else}
        <h2 id={`${readerId}-title`} class="sr-only">{title}</h2>
      {/if}
      {@render feedback?.(overlayToken)}
      {#if children}<div class="min-h-0 flex-1">{@render children()}</div>{/if}
    </div>
  </div>
{/if}
