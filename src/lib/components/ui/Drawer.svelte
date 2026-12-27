<script lang="ts">
  import type { Snippet } from 'svelte';
  import { X } from '@lucide/svelte';
  import { cn, focusRing } from './styles';
  import { getOverlayFeedback, isTopOverlay, registerOverlay, renderedFocusables } from './overlay';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    open = false,
    title,
    description,
    id,
    children,
    footer,
    onClose,
    side = 'right',
    dismissible = true,
    closeOnBackdrop = true,
    width = 'md',
    class: className = ''
  }: {
    open?: boolean;
    title: string;
    description?: string;
    id?: string;
    children?: Snippet;
    footer?: Snippet;
    onClose?: () => void;
    side?: 'left' | 'right';
    dismissible?: boolean;
    closeOnBackdrop?: boolean;
    width?: 'sm' | 'md' | 'lg';
    class?: string;
  } = $props();
  const { t } = useLocale();

  let drawerElement = $state<HTMLDivElement>();
  let restoreElement: HTMLElement | null = null;
  const overlayToken = {};
  const feedback = getOverlayFeedback();
  const stableId = (value: string) => {
    let hash = 0;
    for (const character of value) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    return hash.toString(36);
  };
  const drawerId = $derived(id ?? `drawer-${stableId(title)}`);
  const widths = { sm: 'w-full max-w-sm', md: 'w-full max-w-md', lg: 'w-full max-w-2xl' };
  const positions = { left: 'left-0', right: 'right-0' };

  function focusables() { return renderedFocusables(drawerElement); }
  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !isTopOverlay(overlayToken)) return;
    if (event.key === 'Escape' && dismissible) { event.preventDefault(); onClose?.(); return; }
    if (event.key !== 'Tab') return;
    const elements = focusables();
    if (!elements.length) {
      event.preventDefault();
      drawerElement?.focus();
      return;
    }
    const first = elements[0]; const last = elements[elements.length - 1];
    if (document.activeElement === drawerElement || !drawerElement?.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  $effect(() => {
    if (!open || typeof document === 'undefined' || !drawerElement) return;
    restoreElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      focusTimer = setTimeout(() => {
        if (isTopOverlay(overlayToken)) (focusables()[0] ?? drawerElement)?.focus({ preventScroll: true });
      }, 0);
    });
    const releaseOverlay = registerOverlay(overlayToken, drawerElement);
    document.addEventListener('keydown', handleKeydown);
    return () => {
      cancelAnimationFrame(frame);
      if (focusTimer !== undefined) clearTimeout(focusTimer);
      releaseOverlay();
      document.removeEventListener('keydown', handleKeydown);
      restoreElement?.focus();
      restoreElement = null;
    };
  });
</script>

{#if open}
  <div class="fixed inset-0 z-50 bg-[var(--fm-overlay)]" role="presentation" onclick={(event) => { if (isTopOverlay(overlayToken) && closeOnBackdrop && event.target === event.currentTarget) onClose?.(); }}>
    <div id={drawerId} bind:this={drawerElement} tabindex="-1" class={cn('fm-modal-panel absolute inset-y-0 flex max-h-full flex-col border-[var(--fm-border)] bg-[var(--fm-surface)] shadow-[var(--fm-shadow-overlay)]', positions[side], widths[width], side === 'left' ? 'border-r' : 'border-l', className)} role="dialog" aria-modal="true" aria-labelledby={`${drawerId}-title`} aria-describedby={description ? `${drawerId}-description` : undefined}>
      <header class="flex items-start justify-between gap-4 border-b border-[var(--fm-border)] px-5 py-4"><div><h2 id={`${drawerId}-title`} class="text-base font-semibold">{title}</h2>{#if description}<p id={`${drawerId}-description`} class="mt-1 text-sm text-[var(--fm-text-muted)]">{description}</p>{/if}</div>{#if dismissible}<button class={cn('fm-touch-target grid size-8 place-items-center rounded text-[var(--fm-text-muted)] hover:bg-[var(--fm-surface-hover)]', focusRing)} type="button" aria-label={t('common.close')} onclick={() => onClose?.()}><X class="size-4" aria-hidden="true" /></button>{/if}</header>
      {@render feedback?.(overlayToken)}
      {#if children}<div class="min-h-0 flex-1 overflow-y-auto p-5">{@render children()}</div>{/if}
      {#if footer}<footer class="flex items-center justify-end gap-2 border-t border-[var(--fm-border)] px-5 py-3">{@render footer()}</footer>{/if}
    </div>
  </div>
{/if}
