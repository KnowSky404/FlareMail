<script lang="ts">
  import type { Snippet } from 'svelte';

  let { title, description, actions }: { title: string; description?: string; actions?: Snippet } = $props();
</script>

<header class="tab-heading">
  <div>
    <h2>{title}</h2>
    {#if description}<p>{description}</p>{/if}
  </div>
  {#if actions}<div class="tab-actions">{@render actions()}</div>{/if}
</header>

<style>
  .tab-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-2) var(--space-4);
    margin-bottom: var(--space-4);
  }
  .tab-heading > div:first-child { flex: 1 1 10rem; min-width: 0; }
  h2 {
    margin: 0;
    color: var(--fm-text);
    font-size: 1.1875rem;
    font-weight: 650;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  p {
    margin: var(--space-1) 0 0;
    color: var(--fm-text-muted);
    font-size: .8125rem;
    line-height: 1.5;
  }
  .tab-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-inline-start: auto;
  }
</style>
