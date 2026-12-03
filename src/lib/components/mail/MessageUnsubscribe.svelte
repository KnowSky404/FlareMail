<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { Button, Dialog } from '$lib/components/ui';
  import { buttonClass } from '$lib/components/ui/styles';
  import { isClientAuthExpired } from '$lib/client/auth-session';
  import type { MailUnsubscribe } from '$lib/domain/mail/unsubscribe';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { messageId, unsubscribe }: { messageId: string; unsubscribe: MailUnsubscribe } = $props();
  const { t } = useLocale();
  const runtimeId = $props.id();
  const cancelId = `unsubscribe-cancel-${runtimeId}`;
  const destination = $derived(new URL(unsubscribe.url));
  let trigger = $state<HTMLElement | null>(null);
  let feedback = $state<HTMLParagraphElement>();
  let open = $state(false);
  let status = $state<'idle' | 'pending' | 'accepted' | 'rejected' | 'unconfirmed'>('idle');
  const pending = $derived(status === 'pending');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let reply: MessagePort | undefined;

  function stopWaiting() {
    clearTimeout(timeout);
    reply?.close();
    reply = undefined;
  }

  onDestroy(stopWaiting);

  function show(event: MouseEvent) {
    if (isClientAuthExpired() || destination.origin === window.location.origin) return;
    trigger = event.currentTarget as HTMLElement;
    open = true;
  }

  async function finish(result: 'accepted' | 'rejected' | 'unconfirmed') {
    stopWaiting();
    status = result;
    await tick();
    feedback?.focus();
  }

  function submit() {
    if (status !== 'idle' || !unsubscribe.oneClick || isClientAuthExpired() || destination.origin === window.location.origin) return;
    status = 'pending';
    timeout = setTimeout(() => void finish('unconfirmed'), 8000);
  }

  function dispatch(event: Event) {
    const frame = event.currentTarget as HTMLIFrameElement;
    if (!pending || reply || !frame.contentWindow || isClientAuthExpired()) return;
    const channel = new MessageChannel();
    reply = channel.port1;
    reply.onmessage = ({ data }) => {
      if (data === 'accepted' || data === 'rejected' || data === 'unconfirmed') void finish(data);
    };
    // A fully sandboxed child has an opaque origin and needs a transferable
    // port. The frame checks the app origin before sending to the stored target.
    frame.contentWindow.postMessage('unsubscribe', '*', [channel.port2]);
  }
</script>

<Button variant="ghost" size="sm" class="!px-2" onclick={show}>{t('mail.unsubscribe')}</Button>
{#if pending}
  <iframe hidden sandbox="allow-scripts" title={t('mail.unsubscribe')}
    src={`/api/workspace/messages/${encodeURIComponent(messageId)}/unsubscribe-frame?target=${encodeURIComponent(destination.origin)}`} onload={dispatch}></iframe>
{/if}

<Dialog {open} size="sm" title={t('mail.unsubscribe')}
  description={t(unsubscribe.oneClick ? 'mail.unsubscribeConfirm' : 'mail.unsubscribeManual', { host: destination.hostname })}
  restoreFocusElement={trigger} initialFocus={`#${cancelId}`}
  dismissible={!pending} closeOnBackdrop={!pending} onClose={() => (open = false)}>
  {#if status === 'accepted' || status === 'rejected' || status === 'unconfirmed'}
    <p bind:this={feedback} tabindex="-1" class="text-sm text-[var(--fm-text)]" role="status">
      {t(status === 'accepted' ? 'mail.unsubscribeAccepted' : status === 'rejected' ? 'mail.unsubscribeRejected' : 'mail.unsubscribeUnconfirmed')}
    </p>
  {/if}
  {#snippet footer()}
    <Button id={cancelId} variant="ghost" disabled={pending} onclick={() => (open = false)}>
      {t(status === 'idle' || pending ? 'common.cancel' : 'common.close')}
    </Button>
    {#if unsubscribe.oneClick && (status === 'idle' || pending)}
      <Button loading={pending} onclick={submit}>{t('mail.unsubscribeSubmit')}</Button>
    {:else if status !== 'accepted'}
      <a class={buttonClass('secondary', 'md')} href={destination.href} target="_blank" rel="noopener noreferrer"
        data-sveltekit-preload-data="off" onclick={() => (open = false)}>{t('mail.unsubscribeWebsite')}</a>
    {/if}
  {/snippet}
</Dialog>
