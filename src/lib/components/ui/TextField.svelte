<script lang="ts">
  import { controlBase, cn } from './styles';

  const fallbackId = $props.id();
  let {
    value = $bindable(''),
    label,
    hint,
    error,
    id = fallbackId,
    name,
    type = 'text',
    placeholder = '',
    maxlength,
    required = false,
    disabled = false,
    readonly = false,
    autocomplete = undefined,
    class: className = '',
    oninput
  }: {
    value?: string;
    label?: string;
    hint?: string;
    error?: string;
    id?: string;
    name?: string;
    type?: string;
    placeholder?: string;
    maxlength?: number;
    required?: boolean;
    disabled?: boolean;
    readonly?: boolean;
    autocomplete?: string;
    class?: string;
    oninput?: (event: Event & { currentTarget: HTMLInputElement }) => void;
  } = $props();

  const describedBy = $derived(error ? `${id}-error` : hint ? `${id}-hint` : undefined);

  function handleInput(event: Event & { currentTarget: HTMLInputElement }) {
    value = event.currentTarget.value;
    oninput?.(event);
  }
</script>

<div class="fm-text-field grid gap-1.5">
  {#if label}<label for={id} class="text-xs font-medium text-[var(--fm-text)]">{label}{#if required}<span class="ml-1 text-[var(--fm-brand-orange-strong)]" aria-hidden="true">*</span>{/if}</label>{/if}
  <input
    {id}
    {name}
    {type}
    {placeholder}
    {maxlength}
    {required}
    {disabled}
    {readonly}
    autocomplete={autocomplete as 'on' | 'off' | undefined}
    {value}
    aria-invalid={error ? 'true' : undefined}
    aria-describedby={describedBy}
    class={cn(controlBase, 'fm-touch-target w-full px-3 py-2', className)}
    oninput={handleInput}
  />
  {#if error}<span id={`${id}-error`} class="text-xs text-[var(--fm-danger)]" role="alert">{error}</span>{:else if hint}<span id={`${id}-hint`} class="text-xs text-[var(--fm-text-muted)]">{hint}</span>{/if}
</div>
