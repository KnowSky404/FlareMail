<script lang="ts">
  import { ChevronRight } from '@lucide/svelte';
  import type { Snippet } from 'svelte';

  let {
    title, description, open = $bindable(false), collapsible = true, children, actions, id, onOpenChange
  }: {
    title: string;
    description?: string;
    open?: boolean;
    collapsible?: boolean;
    children: Snippet;
    actions?: Snippet;
    id?: string;
    onOpenChange?: (open: boolean) => void;
  } = $props();
  const componentId = $props.id();
  const contentId = `settings-section-${componentId}`;

  function toggle() {
    open = !open;
    onOpenChange?.(open);
  }
</script>

<section {id} class="settings-topic" class:expanded={!collapsible || open}>
  <div class="section-heading">
    <h3>
      {#if collapsible}
        <button type="button" aria-expanded={open} aria-controls={contentId} onclick={toggle}>
          <ChevronRight size={16} aria-hidden="true" />
          <span>{title}</span>
        </button>
      {:else}
        <span class="section-title">{title}</span>
      {/if}
    </h3>
    {#if actions}<div class="actions">{@render actions()}</div>{/if}
  </div>
  <div id={contentId} class="section-content" hidden={collapsible && !open}>
    {#if description}<p>{description}</p>{/if}
    {@render children()}
  </div>
</section>

<style>
  .settings-topic {
    min-width: 0;
    border: 1px solid var(--fm-border);
    border-radius: var(--radius-lg);
    background: var(--fm-surface);
  }
  :global(.settings-topic) + .settings-topic { margin-top: var(--space-3); }
  .section-heading { display: flex; min-width: 0; align-items: center; gap: var(--space-2); }
  h3 { flex: 1; min-width: 0; margin: 0; color: var(--fm-text); font-size: 0.9375rem; font-weight: 600; }
  button, .section-title {
    display: flex;
    width: 100%;
    min-height: 48px;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-lg);
    text-align: start;
    overflow-wrap: anywhere;
  }
  button :global(svg) { flex: none; color: var(--fm-text-muted); transition: transform var(--motion-default) var(--motion-easing); }
  .expanded button :global(svg) { transform: rotate(90deg); }
  button:hover { background: var(--fm-surface-hover); }
  button:focus-visible { outline: 2px solid var(--fm-primary); outline-offset: -2px; }
  .actions {
    display: flex;
    flex: 0 1 auto;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding-inline-end: var(--space-4);
  }
  .section-content {
    min-width: 0;
    padding: var(--space-2) var(--space-4) var(--space-4);
  }
  @media (min-width: 768px) {
    button, .section-title { padding-inline: var(--space-5); }
    .section-content { padding: var(--space-3) var(--space-5) var(--space-5); }
  }
  .section-content > p {
    margin: 0 0 var(--space-3);
    color: var(--fm-text-muted);
    font-size: .8125rem;
    line-height: 1.5;
  }
</style>
