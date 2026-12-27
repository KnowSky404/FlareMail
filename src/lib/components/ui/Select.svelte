<script lang="ts">
  import { ChevronDown } from '@lucide/svelte';
  import { controlBase, cn } from './styles';

  export type SelectOption = { value: string; label: string; disabled?: boolean };

  const fallbackId = $props.id();
  let {
    options = [],
    value = '',
    label,
    hint,
    error,
    id = fallbackId,
    name,
    required = false,
    disabled = false,
    class: className = '',
    onchange
  }: {
    options?: SelectOption[];
    value?: string;
    label?: string;
    hint?: string;
    error?: string;
    id?: string;
    name?: string;
    required?: boolean;
    disabled?: boolean;
    class?: string;
    onchange?: (value: string, event: Event) => void;
  } = $props();

  const describedBy = $derived(error ? `${id}-error` : hint ? `${id}-hint` : undefined);
</script>

<div class="grid gap-1.5">
  {#if label}<label for={id} class="text-xs font-medium text-[var(--fm-text)]">{label}{#if required}<span class="ml-1 text-[var(--fm-brand-orange-strong)]" aria-hidden="true">*</span>{/if}</label>{/if}
  <span class="relative">
    <select
      {id}
      {name}
      {required}
      {disabled}
      {value}
      aria-describedby={describedBy}
      aria-invalid={error ? 'true' : undefined}
      class={cn(controlBase, 'fm-touch-target w-full appearance-none px-3 py-2 pr-9', className)}
      onchange={(event) => onchange?.(event.currentTarget.value, event)}
    >
      {#each options as option (option.value)}
        <option value={option.value} disabled={option.disabled}>{option.label}</option>
      {/each}
    </select>
    <ChevronDown class="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-[var(--fm-text-muted)]" aria-hidden="true" />
  </span>
  {#if error}<span id={`${id}-error`} class="text-xs text-[var(--fm-danger)]" role="alert">{error}</span>{:else if hint}<span id={`${id}-hint`} class="text-xs text-[var(--fm-text-muted)]">{hint}</span>{/if}
</div>
