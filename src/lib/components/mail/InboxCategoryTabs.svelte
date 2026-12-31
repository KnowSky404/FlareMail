<script lang="ts">
  import { Inbox, LayoutList, Megaphone, Receipt, Bell, ShieldCheck, Newspaper } from '@lucide/svelte';
  import { onMount, tick } from 'svelte';
  import type { InboxCategoryFilter } from '$lib/domain/mail';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { category = 'all', compact = $bindable(false), onChange }: {
    category?: InboxCategoryFilter;
    compact?: boolean;
    onChange: (category: InboxCategoryFilter) => void;
  } = $props();
  const { t } = useLocale();
  let container: HTMLDivElement;
  let strip: HTMLDivElement;
  const categories = [
    { id: 'all', icon: LayoutList }, { id: 'primary', icon: Inbox },
    { id: 'transactions', icon: Receipt }, { id: 'security', icon: ShieldCheck },
    { id: 'updates', icon: Bell }, { id: 'subscriptions', icon: Newspaper },
    { id: 'promotions', icon: Megaphone }
  ] as const;

  // Measure the actual localized strip, including the current font and zoom.
  // The inactive strip stays measurable, inert and outside the accessibility tree.
  onMount(() => {
    const fit = () => {
      const width = container.getBoundingClientRect().width;
      if (!width) return;
      const next = strip.getBoundingClientRect().width > width;
      if (next === compact) return;
      const restore = container.contains(document.activeElement);
      compact = next;
      if (restore) void tick().then(() => {
        container?.querySelector<HTMLElement>(compact ? 'select' : '[aria-selected="true"]')?.focus();
      });
    };
    // Selecting rows moves the categories to a wider line. Swapping the
    // picker and tabs resizes the observed strip, so write outside delivery.
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        fit();
      });
    });
    observer.observe(container);
    observer.observe(strip);
    fit();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  });

  function navigate(event: KeyboardEvent, index: number) {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const next = event.key === 'ArrowRight' ? (index + 1) % categories.length
      : event.key === 'ArrowLeft' ? (index - 1 + categories.length) % categories.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? categories.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const buttons = event.currentTarget instanceof HTMLElement ? event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') : null;
    buttons?.[next]?.focus();
    onChange(categories[next].id);
  }
</script>

<div bind:this={container} class="categories relative min-w-0 flex-none overflow-clip border-b border-[var(--fm-border)] bg-[var(--fm-surface)]">
  <div bind:this={strip} class="inbox-category-tabs flex min-w-max" class:invisible={compact} class:absolute={compact}
    inert={compact} role="tablist" aria-label={t('mail.categories')} title={t('mail.category.hint')}>
    {#each categories as item, index (item.id)}
      <button id={`inbox-tab-${item.id}`} type="button" role="tab" aria-selected={category === item.id} aria-controls="inbox-category-panel"
        tabindex={!compact && category === item.id ? 0 : -1} onclick={() => onChange(item.id)} onkeydown={(event) => navigate(event, index)}>
        <item.icon size={17} aria-hidden="true" />
        <span>{t(`mail.category.${item.id}`)}</span>
      </button>
    {/each}
  </div>
  {#if compact}
    <label class="flex min-h-12 flex-wrap items-center gap-x-3 px-4 py-0.5 text-sm text-[var(--fm-text-secondary)]">
      <span>{t('mail.categories')}</span>
      <select class="min-h-11 min-w-0 flex-auto rounded-md bg-[var(--fm-surface)] px-2 font-semibold text-[var(--fm-primary)]"
        aria-label={t('mail.categories')} aria-controls="inbox-category-panel" title={t('mail.category.hint')} value={category}
        onchange={(event) => onChange(event.currentTarget.value as InboxCategoryFilter)}>
        {#each categories as item (item.id)}
          <option value={item.id}>{t(`mail.category.${item.id}`)}</option>
        {/each}
      </select>
    </label>
  {/if}
</div>

<style>
  .categories { container-type: inline-size; }
  label { justify-content: flex-end; min-height: 44px; }
  select { flex: 0 1 auto; cursor: pointer; }
  /* Leave room for long translated option names in the native picker. */
  @container (width < 360px) {
    label { padding: 0 8px 0 0; gap: 4px; flex-wrap: nowrap; }
    label > span { font-size: 0.75rem; color: var(--fm-text-muted); white-space: nowrap; }
    select { padding-inline: 4px; }
  }
  @container (width < 330px) {
    label:lang(en) > span { display: none; }
  }
  @container (width < 210px) {
    label { padding-inline: 0 4px; }
    select { padding-inline: 0; }
  }
  @container (width < 175px) {
    label > span { display: none; }
  }

  button { position: relative; display: inline-flex; flex: auto; min-height: 44px; align-items: center; justify-content: center; gap: 8px; padding: 0 12px; color: var(--fm-text-secondary); font: 500 14px/1.4 var(--font-sans); cursor: pointer; white-space: nowrap; }
  button:hover, select:hover { background: var(--fm-surface-hover); }
  button:active, select:active { background: var(--fm-surface-selected); }
  button[aria-selected='true'] { color: var(--fm-primary); font-weight: 650; }
  button[aria-selected='true']::after { position: absolute; bottom: 0; right: 12px; left: 12px; height: 2px; border-radius: 3px 3px 0 0; background: currentColor; content: ''; }
  button:focus-visible, select:focus-visible { outline-offset: -3px; }
</style>
