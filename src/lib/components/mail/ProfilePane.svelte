<script lang="ts">
  import { systemHealthLabel } from '$lib/client/delivery-attention-labels';
  import type { SystemHealth } from '$lib/domain/runtime-state';
  import { onMount, tick, untrack } from 'svelte';
  import { ChevronLeft, ChevronRight } from '@lucide/svelte';
  import { nextRadioIndex } from '$lib/components/ui/radio-navigation';
  import Button from '$lib/components/ui/Button.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import SettingsHeader from './settings/SettingsHeader.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';
  import CloudflareUsagePanel from './settings/CloudflareUsagePanel.svelte';
  import Switch from '$lib/components/ui/Switch.svelte';
  import TextArea from '$lib/components/ui/TextArea.svelte';
  import TextField from '$lib/components/ui/TextField.svelte';
  import McpIntegrationPanel from '$lib/components/mail/McpIntegrationPanel.svelte';
  import MailAiSettingsPanel from '$lib/components/mail/MailAiSettingsPanel.svelte';
  import BlockedSendersPanel from '$lib/components/mail/BlockedSendersPanel.svelte';
  import TelegramNotificationPanel from '$lib/components/mail/TelegramNotificationPanel.svelte';
  import type { UserProfile, WorkspaceMetrics } from '$lib/domain/mail';
  import { settingsTabs, profileSubmission, acceptProfileSave, type SettingsTab, type EditableSettingsTab } from '$lib/client/settings-tabs';
  import { formatNumber } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import { mergeProfileDraft } from '$lib/client/profile-draft';

  const createProfileDraft = (profile: UserProfile): UserProfile => ({ ...profile });

  type RuntimeDiagnostics = {
    environment: string;
    d1Configured: boolean;
    r2Configured: boolean;
    outboundConfigured: boolean;
    outboundMode: string;
    webhookConfigured: boolean;
    senderConfigured: boolean;
    autoReplyEnabled: boolean;
    notificationEnabled: boolean;
    telegramEnabled: boolean;
    telegramConfigured: boolean;
  };

  let {
    profile,
    tab = 'profile',
    onTabChange,
    diagnostics = null,
    metrics,
    systemHealth,
    pendingAttentionCount,
    onRefreshHealth,
    status = '',
    pending = false,
    onSave,
    onOpenTrash,
    onOpenDomains,
    onOpenAddresses,
    onQuarantineRelease,
    onQuarantinePageChange,
    onQuarantineOpenChange,
    authExpired = false
  }: {
    profile: UserProfile;
    tab?: SettingsTab;
    onTabChange?: (tab: SettingsTab) => void;
    diagnostics?: RuntimeDiagnostics | null;
    metrics: WorkspaceMetrics | null;
    systemHealth: SystemHealth;
    pendingAttentionCount: number | null;
    onRefreshHealth: () => void;
    status?: string;
    pending?: boolean;
    onSave: (next: UserProfile) => Promise<UserProfile | null>;
    onOpenTrash: () => void;
    onOpenDomains?: () => void;
    onOpenAddresses?: () => void;
    onQuarantineRelease?: (id: string) => void;
    onQuarantinePageChange?: (cursor: string | null, page: number, direction: 'next' | 'previous') => void | Promise<void>;
    onQuarantineOpenChange?: (open: boolean) => void;
    authExpired?: boolean;
  } = $props();

  let nextProfile = $state<UserProfile>(
    createProfileDraft({
      name: '',
      role: '',
      email: '',
      company: '',
      location: '',
      timezone: '',
      forwardingEnabled: false,
      signature: ''
    })
  );
  const i18n = useLocale();
  const { t } = i18n;
  let telegramVisited = $state(false);
  let blockedVisited = $state(false);
  let aiVisited = $state(false);
  let integrationsVisited = $state(false);
  let identityOpen = $state(true);
  let tabList: HTMLDivElement;
  let tabBar: HTMLDivElement;
  let overflow = $state(false);
  let atStart = $state(true);
  let atEnd = $state(false);
  let focusedTab = $state<SettingsTab>('profile');
  let feedback = $state<Partial<Record<EditableSettingsTab, { message: string; error: boolean }>>>({});
  $effect(() => {
    const current = tab;
    focusedTab = current;
    if (current === 'telegram') telegramVisited = true;
    if (current === 'blocked') blockedVisited = true;
    if (current === 'ai') aiVisited = true;
    if (current === 'integrations') integrationsVisited = true;
    if (current === 'profile') identityOpen = true;
    void tick().then(() => {
      if (tab === current) revealTab(current);
    });
  });
  const tabLabels = $derived<Record<SettingsTab, string>>({ profile: t('settings.profile'), notifications: t('settings.notifications'), diagnostics: t('settings.diagnostics'), telegram: t('telegram.title'), blocked: t('blocked.title'), ai: t('aiSettings.title'), integrations: t('mcp.title') });

  function updateEdges() {
    atStart = tabList.scrollLeft <= 1;
    atEnd = tabList.scrollLeft + tabList.clientWidth >= tabList.scrollWidth - 1;
  }

  // Measure against the entire strip so the paging arrows never keep
  // themselves mounted. Include font and language changes in the measurement.
  onMount(() => {
    const observer = new ResizeObserver(async () => {
      const needsArrows = tabList.scrollWidth > tabBar.clientWidth + 1;
      if (overflow && !needsArrows && tabBar.contains(document.activeElement) && !tabList.contains(document.activeElement)) {
        tabList.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
      }
      overflow = needsArrows;
      await tick();
      if (!tabList?.isConnected) return;
      revealTab(tabList.contains(document.activeElement) ? focusedTab : tab);
      updateEdges();
    });
    observer.observe(tabBar);
    for (const button of tabList.children) observer.observe(button);
    return () => observer.disconnect();
  });

  function scrollTabs(direction: -1 | 1) {
    if (direction < 0 ? atStart : atEnd) return;
    tabList.scrollLeft += direction * Math.max(44, tabList.clientWidth - 48);
    updateEdges();
  }

  function moveTab(event: KeyboardEvent, index: number) {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') return;
    const next = nextRadioIndex(event.key, index, settingsTabs.length);
    if (next === null) return;
    event.preventDefault();
    focusedTab = settingsTabs[next];
    const element = document.getElementById(`settings-tab-${focusedTab}`);
    element?.focus({ preventScroll: true });
    revealTab(focusedTab);
  }

  function revealTab(tab: SettingsTab) {
    const element = document.getElementById(`settings-tab-${tab}`);
    if (!element || !tabList) return;
    const bounds = element.getBoundingClientRect();
    const visible = tabList.getBoundingClientRect();
    if (bounds.left < visible.left) tabList.scrollLeft += bounds.left - visible.left;
    if (bounds.right > visible.right) tabList.scrollLeft += bounds.right - visible.right;
  }
  let lastServerProfile: UserProfile | null = null;

  $effect(() => {
    const incoming = profile;
    untrack(() => {
      nextProfile = lastServerProfile
        ? mergeProfileDraft(lastServerProfile, incoming, nextProfile)
        : createProfileDraft(incoming);
      lastServerProfile = createProfileDraft(incoming);
    });
  });

  function revealInvalidProfileField(event: Event) {
    const field = event.target;
    if (tab !== 'profile' || !(field instanceof HTMLInputElement) || !field.closest('[hidden]')) return;
    event.preventDefault();
    if (!identityOpen) {
      identityOpen = true;
      void tick().then(() => {
        if (!field.isConnected) return;
        field.focus();
        field.reportValidity();
      });
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (pending || (tab !== 'profile' && tab !== 'notifications')) return;
    const submittedTab = tab;
    const previous = createProfileDraft(profile);
    feedback[submittedTab] = { message: '', error: false };
    const saved = await onSave(profileSubmission(profile, nextProfile, submittedTab));
    if (saved) {
      nextProfile = acceptProfileSave(previous, saved, nextProfile, submittedTab);
      lastServerProfile = createProfileDraft(saved);
    }
    feedback[submittedTab] = { message: saved ? t('notify.profileSaved') : status || t('notify.saveFailed'), error: !saved };
  }
</script>

{#snippet save()}
  <Button type="submit" loading={pending}>{pending ? t('settings.saving') : t('settings.save')}</Button>
{/snippet}

<div class="settings-layout">
  <header class="settings-header max-[900px]:sr-only">
    <h1>{t('settings.title')}</h1>
  </header>

  <div class="tab-bar" bind:this={tabBar}>
    {#if overflow}
      <button type="button" class="scroll-tabs" aria-label={t('settings.showPreviousSections')}
        aria-controls="settings-tabs" aria-disabled={atStart} onclick={() => scrollTabs(-1)}>
        <ChevronLeft size={18} aria-hidden="true" />
      </button>
    {/if}
    <div id="settings-tabs" bind:this={tabList} onscroll={updateEdges} class="settings-section-nav"
      class:more-before={overflow && !atStart} class:more-after={overflow && !atEnd}
      role="tablist" aria-label={t('settings.sectionNavigation')} aria-orientation="horizontal">
      {#each settingsTabs as value, index (value)}
        <button type="button" id={`settings-tab-${value}`} role="tab" aria-selected={tab === value}
          aria-controls={tab === value ? `settings-panel-${value}` : undefined} tabindex={focusedTab === value ? 0 : -1}
          onfocus={() => focusedTab = value} onkeydown={(event) => moveTab(event, index)}
          onclick={() => { if (tab !== value) onTabChange?.(value); }}>
          {tabLabels[value]}
        </button>
      {/each}
    </div>
    {#if overflow}
      <button type="button" class="scroll-tabs" aria-label={t('settings.showNextSections')}
        aria-controls="settings-tabs" aria-disabled={atEnd} onclick={() => scrollTabs(1)}>
        <ChevronRight size={18} aria-hidden="true" />
      </button>
    {/if}
  </div>

  {#if tab === 'profile' || tab === 'notifications'}
  <div id={`settings-panel-${tab}`} role="tabpanel" aria-labelledby={`settings-tab-${tab}`}>
  <form onsubmit={submit} oninvalidcapture={revealInvalidProfileField}>
    <SettingsHeader title={tabLabels[tab]} description={t(tab === 'profile' ? 'settings.profileDescription' : 'settings.notificationsDescription')} actions={save} />
    {#if feedback[tab]?.message}
      <p role={feedback[tab]?.error ? 'alert' : 'status'} class="save-feedback" class:error={feedback[tab]?.error}>{feedback[tab]?.message}</p>
    {/if}
    {#if tab === 'profile'}
    <SettingsSection id="settings-profile" title={t('settings.workspaceIdentity')} bind:open={identityOpen}>
      <div class="profile-fields">
        <div class="field-grid">
          <TextField
            id="profile-name"
            label={t('settings.displayName')}
            value={nextProfile.name}
            required
            disabled={pending}
            oninput={(event) => (nextProfile.name = event.currentTarget.value)}
          />
          <TextField
            id="profile-email"
            label={t('settings.displayEmail')}
            type="email"
            value={nextProfile.email}
            required
            disabled={pending}
            oninput={(event) => (nextProfile.email = event.currentTarget.value)}
          />
        </div>
        <TextArea
          id="profile-signature"
          label={t('settings.signature')}
          hint={t('settings.signatureHint')}
          value={nextProfile.signature}
          rows={4}
          disabled={pending}
          placeholder={t('settings.signaturePlaceholder')}
          oninput={(event) => (nextProfile.signature = event.currentTarget.value)}
        />
      </div>
    </SettingsSection>
    <SettingsSection id="settings-profile-details" title={t('settings.additionalDetails')}>
      <div class="field-grid">
        <TextField
          id="profile-role"
          label={t('settings.role')}
          value={nextProfile.role}
          disabled={pending}
          oninput={(event) => (nextProfile.role = event.currentTarget.value)}
        />
        <TextField
          id="profile-company"
          label={t('settings.company')}
          value={nextProfile.company}
          disabled={pending}
          oninput={(event) => (nextProfile.company = event.currentTarget.value)}
        />
        <TextField
          id="profile-timezone"
          label={t('settings.timezone')}
          value={nextProfile.timezone}
          disabled={pending}
          oninput={(event) => (nextProfile.timezone = event.currentTarget.value)}
        />
        <TextField
          id="profile-location"
          label={t('settings.location')}
          value={nextProfile.location}
          disabled={pending}
          oninput={(event) => (nextProfile.location = event.currentTarget.value)}
        />
      </div>
    </SettingsSection>
    {:else}
    <SettingsSection id="settings-notifications" collapsible={false} title={t('settings.systemNotifications')}>
      <Switch
        id="profile-forwarding"
        checked={nextProfile.forwardingEnabled}
        label={t('settings.inboundNotifications')}
        description={t('settings.inboundNotificationsDescription')}
        disabled={pending}
        onchange={(checked) => (nextProfile.forwardingEnabled = checked)}
      />
      <p class="section-note">{diagnostics?.notificationEnabled ? t('settings.runtimeEnabled') : t('settings.runtimeDisabled')} · {t('settings.notificationAddressHidden')}</p>
    </SettingsSection>
    {/if}
  </form>
  </div>
  {:else if tab === 'diagnostics'}
  <div id="settings-panel-diagnostics" role="tabpanel" aria-labelledby="settings-tab-diagnostics">
    <SettingsHeader title={t('settings.diagnostics')} description={t('settings.diagnosticsDescription')} />
    <SettingsSection id="settings-diagnostics" title={t('settings.globalDelivery')} open>
      {#if diagnostics}
        <dl class="diagnostic-grid">
          <div><dt>{t('settings.runtime')}</dt><dd><Badge>{t(systemHealthLabel[systemHealth])}</Badge></dd></div>
          <div><dt>{t('attention.filter')}</dt><dd>{pendingAttentionCount === null ? '—' : formatNumber(pendingAttentionCount, i18n.locale)}</dd></div>
          <div><dt>{t('settings.queuedDelayed')}</dt><dd>{metrics ? `${formatNumber(metrics.queuedCount, i18n.locale)} / ${formatNumber(metrics.delayedCount, i18n.locale)}` : '—'}</dd></div>
          <div><dt>{t('settings.failedBouncedComplained')}</dt><dd>{metrics ? `${formatNumber(metrics.failedCount, i18n.locale)} / ${formatNumber(metrics.bouncedCount, i18n.locale)} / ${formatNumber(metrics.complainedCount, i18n.locale)}` : '—'}</dd></div>
          <div><dt>{t('settings.staleSubmitting')}</dt><dd>{metrics ? formatNumber(metrics.staleDeliveryCount, i18n.locale) : '—'}</dd></div>
        </dl>
        <Button variant="ghost" size="sm" disabled={authExpired} onclick={onRefreshHealth}>{t('attention.refresh')}</Button>
      {:else}
        <p class="section-note">{t('settings.diagnosticsUnavailable')}</p>
      {/if}
    </SettingsSection>
    <CloudflareUsagePanel disabled={authExpired} {onOpenTrash} />
    <SettingsSection title={t('settings.runtime')}>
      {#if diagnostics}
        <dl class="diagnostic-grid">
          <div><dt>{t('settings.runtime')}</dt><dd><Badge>{diagnostics.environment}</Badge></dd></div>
          <div><dt>D1</dt><dd>{diagnostics.d1Configured ? t('settings.configured') : t('settings.missing')}</dd></div>
          <div><dt>R2</dt><dd>{diagnostics.r2Configured ? t('settings.configured') : t('settings.missing')}</dd></div>
          <div><dt>{t('settings.outboundGateway')}</dt><dd>{diagnostics.outboundConfigured ? t('settings.configured') : t('settings.missing')}</dd></div>
          <div><dt>Webhook {t('settings.signatureVerification')}</dt><dd>{diagnostics.webhookConfigured ? t('settings.configured') : t('settings.missing')}</dd></div>
          <div><dt>Telegram {t('settings.notifications')}</dt><dd>{diagnostics.telegramEnabled ? (diagnostics.telegramConfigured ? t('settings.configured') : t('settings.needsConfiguration')) : t('settings.disabled')}</dd></div>
          <div><dt>{t('settings.currentChannel')}</dt><dd>{diagnostics.outboundMode}</dd></div>
          <div><dt>{t('settings.senderAddress')}</dt><dd>{diagnostics.senderConfigured ? t('settings.configured') : t('settings.missing')}</dd></div>
          <div><dt>{t('settings.inboundAutoReply')}</dt><dd>{diagnostics.autoReplyEnabled ? t('settings.enabled') : t('settings.disabled')}</dd></div>
        </dl>
      {:else}
        <p class="section-note">{t('settings.diagnosticsUnavailable')}</p>
      {/if}
    </SettingsSection>

    <SettingsSection title={t('settings.mailIdentities')} description={t('settings.mailIdentitiesDescription')}>
      <div class="flex flex-wrap gap-2">
        <Button variant="secondary" onclick={onOpenDomains}>{t('shell.domains')}</Button>
        <Button variant="secondary" onclick={onOpenAddresses}>{t('shell.addresses')}</Button>
      </div>
    </SettingsSection>
  </div>
  {/if}
  {#if integrationsVisited && !authExpired}
    <div id="settings-panel-integrations" role="tabpanel" aria-labelledby="settings-tab-integrations" hidden={tab !== 'integrations'}><McpIntegrationPanel active={tab === 'integrations'} /></div>
  {/if}
  {#if aiVisited && !authExpired}
    <div id="settings-panel-ai" role="tabpanel" aria-labelledby="settings-tab-ai" hidden={tab !== 'ai'}><MailAiSettingsPanel active={tab === 'ai'} /></div>
  {/if}
  {#if blockedVisited}
    <div id="settings-panel-blocked" role="tabpanel" aria-labelledby="settings-tab-blocked" hidden={tab !== 'blocked'}><BlockedSendersPanel active={tab === 'blocked' && !authExpired} onRelease={onQuarantineRelease} onPageChange={onQuarantinePageChange} onQuarantineOpenChange={onQuarantineOpenChange} /></div>
  {/if}
  {#if telegramVisited}
    <div id="settings-panel-telegram" role="tabpanel" aria-labelledby="settings-tab-telegram" hidden={tab !== 'telegram'}><TelegramNotificationPanel active={tab === 'telegram'} /></div>
  {/if}
</div>

<style>
  .settings-layout { width: 100%; max-width: 60rem; margin-inline: auto; }
  .settings-header { margin-bottom: var(--space-3); }
  h1 { margin: 0; font-size: 24px; font-weight: 650; letter-spacing: -0.025em; }
  .tab-bar {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-bottom: var(--space-6);
    border-bottom: 1px solid var(--fm-border);
  }
  .scroll-tabs {
    display: grid;
    flex: none;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: var(--radius-md);
    color: var(--fm-text-secondary);
  }
  .scroll-tabs[aria-disabled='true'] { opacity: 0.38; cursor: default; }
  .scroll-tabs:focus-visible { opacity: 1; }
  .scroll-tabs:hover:not([aria-disabled='true']) { background: var(--fm-surface-hover); }
  .settings-section-nav {
    display: flex;
    min-width: 0;
    flex: 1;
    gap: var(--space-1);
    overflow-x: auto;
    overscroll-behavior-inline: contain;
    scrollbar-width: none;
  }
  @media (forced-colors: none) and (prefers-contrast: no-preference) {
    .settings-section-nav:not(:focus-within) {
      mask-image: linear-gradient(to right, var(--left-edge, black), black 12px, black calc(100% - 12px), var(--right-edge, black));
    }
    .more-before { --left-edge: transparent; }
    .more-after { --right-edge: transparent; }
  }
  .settings-section-nav button {
    flex: 0 0 auto;
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    padding: 0 var(--space-3);
    border-bottom: 2px solid transparent;
    color: var(--fm-text-secondary);
    border-radius: var(--radius-md) var(--radius-md) 0 0;
    font-size: 0.875rem;
    font-weight: 550;
    white-space: nowrap;
  }
  .settings-section-nav button:hover { background: var(--fm-surface-hover); color: var(--fm-text); }
  .settings-section-nav button:focus-visible { outline: 2px solid var(--fm-primary); outline-offset: -2px; }
  .settings-section-nav button[aria-selected='true'] { border-bottom-color: var(--fm-primary); color: var(--fm-primary); font-weight: 650; }
  .field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
  .profile-fields { display: grid; gap: var(--space-4); }
  .section-note { margin: var(--space-2) 0 0; color: var(--fm-text-muted); font-size: 13px; }
  .diagnostic-grid { display: grid; margin: 0; }
  .diagnostic-grid > div {
    display: flex;
    min-height: 40px;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
  }
  .diagnostic-grid > div + div { border-top: 1px solid var(--fm-border); }
  .diagnostic-grid dt { min-width: 0; color: var(--fm-text); font-size: 14px; }
  .diagnostic-grid dd {
    min-width: 0;
    margin: 0;
    color: var(--fm-text-secondary);
    font-size: 13px;
    overflow-wrap: anywhere;
    text-align: end;
  }
  .save-feedback { margin: 0 0 var(--space-3); color: var(--fm-success); font-size: 13px; overflow-wrap: anywhere; }
  .save-feedback.error { color: var(--fm-danger); }
  .settings-layout :global(.fm-control:not([aria-invalid='true']):not(:focus, :hover)) {
    background: color-mix(in srgb, var(--fm-canvas) 55%, var(--fm-surface));
  }
  .profile-fields :global(label) { font-size: 0.8125rem; font-weight: 550; }
  @media (max-width: 720px) {
    .tab-bar { margin: 0 -8px var(--space-4); }
    .settings-section-nav button { padding-inline: 8px; }
    .field-grid { grid-template-columns: 1fr; }
  }
</style>
