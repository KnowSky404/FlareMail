<script lang="ts">
  import type { Snippet } from 'svelte';
  import { LoaderCircle } from '@lucide/svelte';
  import { buttonClass, type ButtonVariant, type ControlSize, cn } from './styles';

  let {
    children,
    type = 'button',
    variant = 'primary',
    size = 'md',
    disabled = false,
    loading = false,
    id,
    form,
    ariaExpanded,
    ariaControls,
    class: className = '',
    ariaLabel,
    onclick
  }: {
    children?: Snippet;
    type?: 'button' | 'submit' | 'reset';
    variant?: ButtonVariant;
    size?: ControlSize;
    disabled?: boolean;
    loading?: boolean;
    id?: string;
    form?: string;
    ariaExpanded?: boolean;
    ariaControls?: string;
    class?: string;
    ariaLabel?: string;
    onclick?: (event: MouseEvent) => void;
  } = $props();
</script>

<button
  {id}
  {form}
  {type}
  class={buttonClass(variant, size, cn(loading && 'relative', className))}
  disabled={disabled || loading}
  aria-label={ariaLabel}
  aria-expanded={ariaExpanded}
  aria-controls={ariaControls}
  aria-busy={loading}
  {onclick}
>
  {#if loading}
    <LoaderCircle class="absolute size-4 animate-spin motion-reduce:hidden" aria-hidden="true" />
    {#if children}<span class="inline-flex items-center gap-2 opacity-0 motion-reduce:opacity-100">{@render children()}</span>{/if}
  {:else if children}
    {@render children()}
  {/if}
</button>
