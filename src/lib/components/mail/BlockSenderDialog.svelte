<script lang="ts">
  import { onMount } from 'svelte';
  import { ClientApiError, requestJson } from '$lib/client/api';
  import { AUTH_EXPIRED_EVENT } from '$lib/client/auth-session';
  import { createWorkspaceSync, WORKSPACE_SESSION_ENDED_EVENT } from '$lib/client/workspace-sync';
  import { Button, Dialog } from '$lib/components/ui';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { email, restoreFocusElement, onBlocked, onClose }: {
    email: string;
    restoreFocusElement: HTMLElement | null;
    onBlocked: () => void;
    onClose: () => void;
  } = $props();
  const { t } = useLocale();
  const runtimeId = $props.id();
  const cancelId = `block-sender-cancel-${runtimeId}`;
  const controller = new AbortController();
  let sync: ReturnType<typeof createWorkspaceSync> | null = null;
  let pending = $state(false);
  let failed = $state(false);

  onMount(() => {
    const endSession = () => {
      controller.abort();
      onClose();
    };
    sync = createWorkspaceSync((event) => { if (event.type === 'session-ended') endSession(); });
    window.addEventListener(AUTH_EXPIRED_EVENT, endSession);
    window.addEventListener(WORKSPACE_SESSION_ENDED_EVENT, endSession);
    return () => {
      controller.abort();
      sync?.close();
      window.removeEventListener(AUTH_EXPIRED_EVENT, endSession);
      window.removeEventListener(WORKSPACE_SESSION_ENDED_EVENT, endSession);
    };
  });

  async function blockSender() {
    if (pending || controller.signal.aborted) return;
    pending = true;
    failed = false;
    try {
      await requestJson('/api/workspace/blocked-senders', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({ email })
      });
      sync?.publish({ type: 'blocked-senders-changed' });
      onBlocked();
    } catch (error) {
      if (controller.signal.aborted) return;
      // A failed connection can hide a successful write from the caller.
      if (!(error instanceof ClientApiError) || error.status < 400 || error.status >= 500) {
        sync?.publish({ type: 'blocked-senders-changed' });
      }
      failed = true;
    } finally {
      pending = false;
    }
  }
</script>

{#snippet failureMessage()}
  <p role="alert" class="text-sm text-[var(--fm-danger)]">{t('blocked.saveFailed')}</p>
{/snippet}

<Dialog open size="sm" title={t('blocked.readerConfirm')} description={t('blocked.readerExplanation', { email })}
  children={failed ? failureMessage : undefined}
  {restoreFocusElement} initialFocus={`#${cancelId}`} dismissible={!pending} closeOnBackdrop={!pending} {onClose}>
  {#snippet footer()}
    <Button id={cancelId} variant="ghost" disabled={pending} onclick={onClose}>{t('common.cancel')}</Button>
    <Button variant="danger" loading={pending} onclick={blockSender}>{t('blocked.readerConfirm')}</Button>
  {/snippet}
</Dialog>
