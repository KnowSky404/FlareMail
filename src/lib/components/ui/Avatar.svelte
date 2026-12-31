<script lang="ts">
  import type { Snippet } from 'svelte';
  import { cn } from './styles';

  type AvatarSize = 'xs' | 'sm' | 'md' | 'lg';
  type AvatarTone = 'primary' | 'neutral' | 'sender';

  let {
    name = '',
    initials,
    size = 'md',
    tone = 'primary',
    children,
    class: className = ''
  }: {
    name?: string;
    initials?: string;
    size?: AvatarSize;
    tone?: AvatarTone;
    children?: Snippet;
    class?: string;
  } = $props();

  const sizeClasses: Record<AvatarSize, string> = {
    xs: 'size-7 text-[11px] font-extrabold',
    sm: 'size-8 text-xs font-semibold',
    md: 'size-9 text-xs font-semibold',
    lg: 'size-10 text-sm font-semibold'
  };
  const toneClasses: Record<AvatarTone, string> = {
    primary: 'bg-[var(--fm-primary-soft)] text-[var(--fm-primary)]',
    neutral: 'bg-[var(--fm-surface-subtle)] text-[var(--fm-text-secondary)]',
    sender: 'sender'
  };
  // Decorative only. The same local display name has the same tint in the
  // list and reader, regardless of unread state. Never fetch remote avatars.
  const tints = ['blue', 'sage', 'slate', 'sand', 'violet'];
  const tint = $derived.by(() => {
    if (tone !== 'sender') return undefined;
    let index = 0;
    for (const character of name.trim()) index = (index * 31 + character.codePointAt(0)!) % tints.length;
    return tints[index];
  });
  const avatarText = $derived(initials ?? (Array.from(name.trim())[0]?.toUpperCase() || '?'));
</script>

<span data-tint={tint} class={cn('fm-avatar grid shrink-0 place-items-center rounded-full', sizeClasses[size], toneClasses[tone], className)} aria-hidden="true">
  {#if children}{@render children()}{:else}{avatarText}{/if}
</span>

<style>
  .sender {
    --tint: var(--fm-primary);
    color: color-mix(in srgb, var(--tint) 35%, var(--fm-text));
    background: color-mix(in srgb, var(--tint) 12%, var(--fm-surface));
    font-weight: 600;
  }
  .sender[data-tint='sage'] { --tint: var(--fm-success); }
  .sender[data-tint='slate'] { --tint: var(--fm-text-secondary); }
  .sender[data-tint='sand'] { --tint: var(--fm-warning); }
  .sender[data-tint='violet'] { --tint: color-mix(in srgb, var(--fm-primary), var(--fm-danger)); }
  @media (forced-colors: active) {
    .sender { border: 1px solid CanvasText; }
  }
</style>
