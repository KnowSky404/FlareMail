<script lang="ts">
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

<div class="filter-options" role="group" aria-label={t('mail.filter')}>
  {#each options as option (option.value)}
    <button
      type="button"
      aria-pressed={filter === option.value}
      {disabled}
      onclick={() => onFilterChange?.(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>

<style>
  .filter-options {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    align-items: center;
    border-radius: var(--radius-lg);
    background: var(--fm-surface-subtle);
  }
  button {
    min-width: 44px;
    min-height: 34px;
    padding: 0 10px;
    border: 1px solid transparent;
    border-radius: inherit;
    color: var(--fm-text-secondary);
    font-size: 0.8125rem;
    font-weight: 500;
    white-space: nowrap;
    transition: color var(--motion-fast), background var(--motion-fast);
  }
  button:hover { background: var(--fm-surface-hover); color: var(--fm-text); }
  button[aria-pressed='true'] {
    color: var(--fm-primary);
    background: var(--fm-primary-soft);
    font-weight: 650;
  }
  button:active { background: var(--fm-surface-pressed); }
  @container (width < 450px) {
    button { padding-inline: 7px; font-size: 0.75rem; }
  }
  @media (max-width: 900px), (any-pointer: coarse) {
    button { min-height: 44px; }
  }
  @media (forced-colors: active) {
    button[aria-pressed='true'] { border-color: Highlight; }
  }
</style>
