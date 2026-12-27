<script lang="ts">
  import { ListFilter } from '@lucide/svelte';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  export type MailFilter = import('$lib/domain/mail').MailboxFilter;

  let {
    filter = 'all',
    disabled = false,
    showDeliveryAttention = false,
    onFilterChange
  }: {
    filter?: MailFilter;
    disabled?: boolean;
    showDeliveryAttention?: boolean;
    onFilterChange?: (filter: MailFilter) => void;
  } = $props();

  const { t } = useLocale();

  const options = $derived<Array<{ value: MailFilter; label: string }>>([
    { value: 'all', label: t('mail.all') },
    { value: 'unread', label: t('mail.unread') },
    { value: 'starred', label: t('mail.starred') },
    ...(showDeliveryAttention ? [{ value: 'attention' as const, label: t('attention.filter') }] : [])
  ]);
</script>

<div class="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={t('mail.filter')}>
  <span class="mr-1 hidden text-[var(--fm-text-muted)] sm:inline-flex" aria-hidden="true">
    <ListFilter class="size-4" />
  </span>
  {#each options as option (option.value)}
    <button
      type="button"
      class={`min-h-11 min-w-11 whitespace-nowrap rounded-lg border border-transparent px-2 text-xs transition-colors active:bg-[var(--fm-surface-selected)] min-[901px]:min-h-8 ${
        filter === option.value
          ? 'bg-[var(--fm-primary-soft)] text-[var(--fm-primary)] font-semibold'
          : 'bg-[var(--fm-surface)] font-medium text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)] hover:text-[var(--fm-text)]'
      }`}
      aria-pressed={filter === option.value}
      {disabled}
      onclick={() => onFilterChange?.(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>

<style>
  @media (any-pointer: coarse) {
    button { min-height: 44px; }
  }
  @media (forced-colors: active) {
    button[aria-pressed='true'] { border-color: Highlight; }
  }
</style>
