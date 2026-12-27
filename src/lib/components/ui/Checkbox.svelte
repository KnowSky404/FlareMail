<script lang="ts">
  import { Check, Minus } from '@lucide/svelte';

  const fallbackId = $props.id();
  let {
    checked = false,
    indeterminate = false,
    label,
    description,
    id = fallbackId,
    name,
    value,
    disabled = false,
    required = false,
    class: className = '',
    onchange
  }: {
    checked?: boolean;
    indeterminate?: boolean;
    label?: string;
    description?: string;
    id?: string;
    name?: string;
    value?: string;
    disabled?: boolean;
    required?: boolean;
    class?: string;
    onchange?: (checked: boolean, event: Event) => void;
  } = $props();
</script>

<label class={`fm-touch-target flex min-h-6 min-w-6 items-start gap-2.5 text-sm ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'} ${className}`} for={id}>
  <span class="relative mt-0.5 grid size-4 shrink-0 place-items-center">
    <input
      class="fm-check peer absolute inset-0 z-10 cursor-pointer opacity-0 disabled:cursor-not-allowed"
      type="checkbox"
      {id}
      {name}
      {value}
      {required}
      {disabled}
      {checked}
      {indeterminate}
      aria-describedby={description ? `${id}-description` : undefined}
      onchange={(event) => onchange?.(event.currentTarget.checked, event)}
    />
    <span class="pointer-events-none absolute inset-0 rounded-[3px] border border-[var(--fm-border-strong)] bg-[var(--fm-surface)] transition-colors peer-checked:border-[var(--fm-primary)] peer-checked:bg-[var(--fm-primary)] text-[var(--fm-text-inverse)] peer-indeterminate:bg-[var(--fm-primary)]">
      {#if indeterminate}<Minus class="size-3" strokeWidth={3} aria-hidden="true" />{:else if checked}<Check class="size-3" strokeWidth={3} aria-hidden="true" />{/if}
    </span>
  </span>
  {#if label || description}<span class="grid gap-0.5"><span class="font-medium text-[var(--fm-text)]">{label}</span>{#if description}<span id={`${id}-description`} class="text-xs text-[var(--fm-text-muted)]">{description}</span>{/if}</span>{/if}
</label>
