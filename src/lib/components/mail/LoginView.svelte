<script lang="ts">
  import LockKeyhole from '@lucide/svelte/icons/lock-keyhole';
  import BrandMark from '$lib/components/shell/BrandMark.svelte';
  import Banner from '$lib/components/ui/Banner.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import TextField from '$lib/components/ui/TextField.svelte';
  import type { LoginInput } from '$lib/domain/mail';
  import LanguageSwitcher from '$lib/components/shell/LanguageSwitcher.svelte';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    loginError = '',
    authConfigured = false,
    authMode = 'local',
    pending = false,
    onLogin
  }: {
    runtimeLabel: string;
    dbBound: boolean;
    bucketBound: boolean;
    loginError?: string;
    authConfigured?: boolean;
    authMode?: 'local' | 'cloudflare-access';
    pending?: boolean;
    onLogin: (payload: LoginInput) => void | Promise<void>;
  } = $props();

  let username = $state('');
  let password = $state('');
  const { t } = useLocale();

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    await onLogin({ username, password, remember: true });
  }
</script>

<main class="login-canvas">
  <section class="login-panel" aria-labelledby="login-title">
    <div class="brand-row"><BrandMark /><LanguageSwitcher /></div>
    <div class="intro">
      <h1 id="login-title">{t('auth.loginTitle')}</h1>
      <p>{t('auth.loginIntro')}</p>
    </div>

    {#if !authConfigured && authMode === 'local'}
      <div class="px-6 pt-5">
        <Banner variant="warning" title={t('auth.setupRequired')}>{t('auth.setupRequiredDescription')}</Banner>
      </div>
    {/if}

    <form onsubmit={submit}>
      <TextField
        id="login-username"
        name="username"
        type="text"
        label={t('auth.username')}
        bind:value={username}
        autocomplete="username"
        placeholder={t('auth.usernamePlaceholder')}
        required
        maxlength={128}
        disabled={pending}
      />
      <TextField
        id="login-password"
        name="password"
        type="password"
        label={t('auth.password')}
        bind:value={password}
        autocomplete="current-password"
        placeholder={t('auth.passwordPlaceholder')}
        required
        disabled={pending}
      />

      {#if loginError}
        <Banner variant="danger" title={t('auth.loginFailed')}>{loginError}</Banner>
      {/if}

      <Button type="submit" loading={pending} class="w-full">
        {pending ? t('auth.verifying') : t('auth.login')}
      </Button>
    </form>

    <footer>
      <LockKeyhole size={15} strokeWidth={1.8} aria-hidden="true" />
      <span>{t('auth.cookieSecurity')}</span>
    </footer>
  </section>
</main>

<style>
  .login-canvas {
    display: grid;
    min-height: 100dvh;
    place-items: center;
    padding: var(--space-6);
    background: var(--fm-canvas);
  }

  .login-panel {
    width: min(100%, 424px);
    overflow: hidden;
    border: 1px solid var(--fm-border);
    border-radius: var(--radius-xl);
    box-shadow: 0 12px 36px color-mix(in srgb, var(--fm-shadow-color) 40%, transparent);
    background: var(--fm-surface);
  }

  .brand-row {
    --brand-wordmark-size: 19px;
    gap: var(--space-2);
    flex-wrap: wrap;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-6) var(--space-6) 0;
  }

  .intro {
    padding: var(--space-6) var(--space-6) 0;
  }

  h1 {
    margin: 0;
    color: var(--fm-text);
    font-size: 24px;
    font-weight: 650;
    letter-spacing: -0.025em;
  }

  .intro p {
    margin: var(--space-2) 0 0;
    color: var(--fm-text-muted);
    font-size: 0.875rem;
  }

  form {
    display: grid;
    gap: var(--space-5);
    padding: var(--space-6);
  }

  form :global(.fm-control), form :global(button[type="submit"]) { min-height: 44px; }
  form :global(button[type="submit"]) { font-weight: 600; }
  form :global(label) { font-size: 0.8125rem; font-weight: 550; }
  footer {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-6);
    justify-content: center;
    text-wrap: pretty;
    color: var(--fm-text-muted);
    background: var(--fm-canvas);
    font-size: 12px;
  }

  @media (max-width: 359px) {
    .brand-row, .intro, form, footer { padding-inline: var(--space-4); }
    .brand-row { --brand-wordmark-size: 16px; }
    .brand-row :global(select) { padding-right: 6px; }
  }
  @media (max-width: 480px) {
    .login-canvas {
      align-items: stretch;
      padding: 0;
      background: var(--fm-surface);
    }

    .login-panel {
      width: 100%;
      border: 0;
      padding-top: env(safe-area-inset-top);
      border-radius: 0;
      box-shadow: none;
    }
  }
</style>
