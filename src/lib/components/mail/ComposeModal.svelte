<script lang="ts">
  import { formatApiError, LocalizedError } from '$lib/client/api-error';
  import {
    inspectAddressList,
    parseAddressList,
    validateComposeInput,
    type MailAddress,
    type MailAddressInput
  } from '$lib/domain/mail';
  import { ChevronDown, Code2, Paperclip, RefreshCw, Trash2, Upload, X } from '@lucide/svelte';
  import { Button, Dialog, IconButton, TextArea, TextField } from '$lib/components/ui';
  import ComposeWindow from './ComposeWindow.svelte';
  import RecipientChip from './RecipientChip.svelte';
  import type { ComposeInput, ComposeMode, MailMessage, MailAttachmentSummary, UserProfile, WorkspaceSnapshot } from '$lib/domain/mail';
  import { mailSenderSendBlockReason } from '$lib/domain/mail/sender-readiness';
  import { MAIL_HEALTH_MAX_AGE_MS } from '$lib/domain/mail/health';
  import { mergePreparedComposeInput, withComposePersistence } from '$lib/client/compose-controller';
  import { isComposeSendShortcut, isRecipientCommitKey, shouldHandleRecipientKey } from '$lib/client/compose-shortcuts';
  import { matchRecipientSuggestions } from '$lib/client/recipient-suggestions';
  import {
    deleteDraftAttachment,
    renameDraftAttachment,
    uploadDraftAttachment,
    type DraftAttachmentResponse
  } from '$lib/client/workspace-api';
  import { ClientApiError, fetchApiResponse } from '$lib/client/api';
  import { webReadyFileName,type WebReadyFileIntent } from '$lib/client/web-typed-draft';
  import { TypedDraftLookupRequired } from '$lib/client/web-compose-save-router';
  import { onMount, tick } from 'svelte';
  import { formatNumber, translateCount } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  const createComposeState = (value: ComposeInput | null, fallbackDraftId?: string): ComposeInput => ({
    ...(value ?? {}),
    draftId: value?.draftId ?? fallbackDraftId,
    to: parseAddressList(value?.to ?? value?.toEmail ?? ''),
    cc: parseAddressList(value?.cc ?? ''),
    bcc: parseAddressList(value?.bcc ?? ''),
    toEmail: value?.toEmail ?? '',
    subject: value?.subject ?? '',
    body: value?.body ?? '',
    html: value?.html ?? '',
    attachments: value?.attachments ?? [],
    attachmentRevision: value?.attachmentRevision ?? 0
  });

  const serializeComposeInput = (value: ComposeInput) =>
    JSON.stringify({
      draftId: value.draftId ?? null,
      bodyRevision: value.bodyRevision ?? null,
      to: parseAddressList(value.to ?? value.toEmail ?? ''),
      cc: parseAddressList(value.cc ?? ''),
      bcc: parseAddressList(value.bcc ?? ''),
      toEmail: value.toEmail ?? '',
      subject: value.subject,
      body: value.body,
      html: value.html ?? '',
      attachmentIds: (value.attachments ?? []).map((attachment) => attachment.id).filter(Boolean),
      attachmentRevision: value.attachmentRevision ?? 0,
      messageId: value.messageId ?? null,
      inReplyTo: value.inReplyTo ?? null,
      references: value.references ?? null,
      senderAddressId: value.senderAddressId ?? null,
      replyTo: parseAddressList(value.replyTo ?? [])
    });

  let {
    initialInput = null,
    draftId = undefined,
    expectedUpdatedAt = undefined,
    bodyRevision = undefined,
    mode = 'new',
    profile,
    senderAddresses = [],
    recipientSuggestions = [],
    authExpired = false,
    pending = false,
    locked = false,
    lockedCloseAllowed = false,
    saveOutcomeUnknown = false,
    onCheckSave,
    checkSavePending = false,
    verifiedSingleReply = false,
    manualSaving = false,
    savedAttachments,
    savedAttachmentRevision,
    fileMode='checking',
    originalFiles = [],
    originalFileChoiceId,
    originalCopiedIds = [],
    onReviewOriginalFile,
    onCopyOriginalFile,
    onCancelOriginalFile,
    autosaveStatus = 'idle',
    autosaveMessage = '',
    onClose,
    onDiscard,
    onInputChange,
    onRecipientEdit,
    onPrepareAttachments,
    onMutateAttachment,
    onAttachmentBusyChange,
    onAttachmentUncertain,
    onSaveDraft,
    onSend,
    draftConflict = null,
    localEditedAt = null,
    onLoadServerDraft,
    onSaveDraftCopy,
    onOverwriteServerDraft
  }: {
    initialInput?: ComposeInput | null;
    draftId?: string | undefined;
    mode?: ComposeMode;
    profile: UserProfile;
    senderAddresses?: WorkspaceSnapshot['mailIdentityOptions']['addresses'];
    recipientSuggestions?: MailAddress[];
    authExpired?: boolean;
    pending?: boolean;
    locked?: boolean;
    lockedCloseAllowed?: boolean;
    saveOutcomeUnknown?: boolean;
    onCheckSave?:()=>void|Promise<void>;
    checkSavePending?:boolean;
    verifiedSingleReply?: boolean;
    manualSaving?: boolean;
    savedAttachments?: ComposeInput['attachments'];
    savedAttachmentRevision?: number;
    fileMode?: 'checking'|'legacy'|'modern';
    originalFiles?: MailAttachmentSummary[];
    originalFileChoiceId?: string;
    originalCopiedIds?: string[];
    onReviewOriginalFile?: (id:string)=>Promise<void>;
    onCopyOriginalFile?: (input:ComposeInput)=>Promise<void>;
    onCancelOriginalFile?: ()=>void;
    autosaveStatus?: 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
    autosaveMessage?: string;
    expectedUpdatedAt?: string | undefined;
    bodyRevision?: string | null | undefined;
    onClose: (input: ComposeInput) => void | Promise<void>;
    /** Optional discard path; the parent can clear the live compose state without autosaving. */
    onDiscard?: () => void;
    onInputChange?: (input: ComposeInput) => void;
    onRecipientEdit?: () => void;
    onAttachmentUncertain?: (draftId: string) => void;
    onAttachmentBusyChange?: (busy: boolean) => void;
    onPrepareAttachments?: (input: ComposeInput,lane:'legacy'|'modern') => Promise<ComposeInput>;
    onMutateAttachment: (observed: ComposeInput, mutation: () => Promise<DraftAttachmentResponse>,intent?:WebReadyFileIntent) => Promise<DraftAttachmentResponse>;
    onSaveDraft: (input: ComposeInput) => void | Promise<void>;
    onSend: (input: ComposeInput) => void | Promise<void>;
    draftConflict?: Pick<MailMessage, 'id' | 'sentAt'> | null;
    localEditedAt?: string | null;
    onLoadServerDraft?: () => void | Promise<void>;
    onSaveDraftCopy?: () => void | Promise<void>;
    onOverwriteServerDraft?: () => void | Promise<void>;
  } = $props();

  const i18n = useLocale();
  const { t } = i18n;
  const displayError = (error: unknown, fallback: string) =>
    formatApiError(error, t, fallback);

  const formatAttachmentSize = (size: number) => {
    if (size < 1024) return `${formatNumber(size, i18n.locale)} B`;
    if (size < 1024 * 1024) return `${formatNumber(size / 1024, i18n.locale, { maximumFractionDigits: 1 })} KB`;
    return `${formatNumber(size / (1024 * 1024), i18n.locale, { maximumFractionDigits: 1 })} MB`;
  };
  const formatConflictDate = (value: string | null | undefined, fallback: string) => value ? new Intl.DateTimeFormat(i18n.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : fallback;

  let input = $state<ComposeInput>(createComposeState(null));
  let baseline = $state('');
  let touched = $state<Record<string, boolean>>({});
  let attempted = $state(false);
  let sending = $state(false);
  let recoveryCopyStatus = $state<'idle'|'copied'|'failed'>('idle');
  let showCc = $state(false);
  let showBcc = $state(false);
  let showHtml = $state(false);
  let htmlOptions = $state<HTMLDetailsElement>();
  let desktopHtmlTool = $state<HTMLDivElement>();
  let recipientDraft = $state({ to: '', cc: '', bcc: '' });
  let toInput = $state<HTMLInputElement>();
  let ccInput = $state<HTMLInputElement>();
  let bccInput = $state<HTMLInputElement>();
  let toSuggestionsOpen = $state(false);
  let activeToSuggestion = $state(0);
  let recipientCommitTimers: Partial<Record<'to' | 'cc' | 'bcc', ReturnType<typeof setTimeout>>> = {};
  let showCloseConfirm = $state(false);
  let fileInput = $state<HTMLInputElement>();
  let retryFileInput = $state<HTMLInputElement>();
  let retryAttachmentId = $state<string | null>(null);
  let dragActive = $state(false);
  let attachmentMutationError = $state('');
  let forwardAttachmentImporting = $state(false);
  let activeAttachmentOperations = $state(0);
  let cancellingAttachmentIds = $state<string[]>([]);
  type AttachmentUploadSession = { cancelled: boolean; finished: Promise<void>; cancel?: () => void };
  const attachmentUploadSessions = new Map<string, AttachmentUploadSession>();
  let senderFreshnessNow = $state(Date.now());
  let attachmentTasks = $state<Array<{
    id: string;
    file: File;
    progress: number;
    state: 'queued' | 'uploading' | 'failed';
    error: string;
    cancel?: () => void;
    typed?: boolean;
  }>>([]);
  let renameValues = $state<Record<string, string>>({});
  const readyAttachmentCount = $derived((input.attachments ?? []).filter((attachment) => !attachment.state || attachment.state === 'ready').length);

  $effect(() => {
    const next = createComposeState(initialInput, initialInput?.draftId);
    input = next;
    baseline = serializeComposeInput(next);
    touched = {};
    attempted = false;
    showCc = Array.isArray(next.cc) && next.cc.length > 0;
    showBcc = Array.isArray(next.bcc) && next.bcc.length > 0;
    showHtml = Boolean(next.html?.trim());
    recipientDraft = { to: '', cc: '', bcc: '' };
    toSuggestionsOpen = false;
    activeToSuggestion = 0;
    attachmentTasks = [];
    attachmentMutationError = '';
    renameValues = Object.fromEntries((next.attachments ?? []).flatMap((attachment) => attachment.id ? [[attachment.id, attachment.filename]] : []));
  });

  $effect(() => {
    if (
      (draftId && input.draftId !== draftId) ||
      (expectedUpdatedAt && input.expectedUpdatedAt !== expectedUpdatedAt) ||
      (bodyRevision !== undefined && input.bodyRevision !== (bodyRevision ?? undefined)) ||
      (savedAttachmentRevision !== undefined && input.attachmentRevision !== savedAttachmentRevision)
    ) {
      input = withComposePersistence(input, {
        draftId,
        expectedUpdatedAt,
        ...(bodyRevision !== undefined ? { bodyRevision } : {})
      });
      // A copy or confirmed overwrite may have a different attachment set.
      if (savedAttachments && savedAttachmentRevision !== undefined) {
        input = { ...input, attachments: savedAttachments, attachmentRevision: savedAttachmentRevision };
        renameValues = Object.fromEntries(savedAttachments.flatMap((attachment) => attachment.id ? [[attachment.id, attachment.filename]] : []));
      }
    }
  });

  $effect(() => {
    if (autosaveStatus === 'saved') {
      baseline = serializeComposeInput(input);
    }
  });

  const title = $derived(
    mode === 'new' ? t('compose.new') : mode === 'reply' ? t('compose.reply') : mode === 'forward' ? t('compose.forward') : t('compose.editDraft')
  );
  const selectedSender = $derived(senderAddresses.find((address) => address.id === input.senderAddressId) ?? null);
  const selectedSenderBlockReason = $derived(selectedSender
    ? mailSenderSendBlockReason(selectedSender, senderFreshnessNow)
    : input.senderAddressId ? 'address_deleted' : null);
  const hasReadySender = $derived(senderAddresses.some((address) => mailSenderSendBlockReason(address, senderFreshnessNow) === null));
  const senderStatusMessage = $derived.by(() => {
    if (!input.senderAddressId) return hasReadySender ? t('compose.senderNotSelected') : t('compose.noSenderAvailable');
    if (!selectedSender) return t('compose.senderUnavailable');
    if (selectedSenderBlockReason === 'address_deleted') return t('compose.senderDeleted');
    if (selectedSenderBlockReason === 'address_disabled') return t('compose.senderAddressDisabled');
    if (selectedSenderBlockReason === 'domain_disabled') return t('compose.senderDomainDisabled');
    if (selectedSenderBlockReason === 'provider_unverified') return t('compose.senderProviderUnverified');
    if (selectedSenderBlockReason === 'provider_sending_disabled') return t('compose.senderProviderSendingDisabled');
    if (selectedSenderBlockReason === 'provider_check_stale') return t('compose.senderProviderCheckStale');
    if (selectedSenderBlockReason === 'provider_check_failed') return t('compose.senderProviderCheckFailed');
    if (selectedSender.resendCheckFailed) return t('compose.senderProviderCheckFailedFresh');
    return `${t('compose.actualDelivery')}：${selectedSender.email}`;
  });
  const inputWithRecipientDrafts = $derived.by(() => {
    const next = { ...input };
    for (const field of ['to', 'cc', 'bcc'] as const) {
      const current = Array.isArray(input[field])
        ? [...input[field] as MailAddressInput[]]
        : [input[field] ?? (field === 'to' ? input.toEmail ?? '' : '')].filter(Boolean) as MailAddressInput[];
      const pendingRecipient = recipientDraft[field].trim();
      next[field] = pendingRecipient ? [...current, pendingRecipient] : current;
    }
    return next;
  });
  const toSuggestions = $derived(matchRecipientSuggestions(
    recipientSuggestions,
    recipientDraft.to,
    parseAddressList(input.to ?? input.toEmail ?? '')
  ));
  const validation = $derived(validateComposeInput(inputWithRecipientDrafts));
  const hasPendingRecipient = $derived(Object.values(recipientDraft).some((value) => value.trim().length > 0));
  const isEmpty = $derived(!(Array.isArray(inputWithRecipientDrafts.to) ? inputWithRecipientDrafts.to.length : parseAddressList(inputWithRecipientDrafts.to ?? inputWithRecipientDrafts.toEmail ?? '').length) && !(Array.isArray(inputWithRecipientDrafts.cc) ? inputWithRecipientDrafts.cc.length : parseAddressList(inputWithRecipientDrafts.cc ?? '').length) && !(Array.isArray(inputWithRecipientDrafts.bcc) ? inputWithRecipientDrafts.bcc.length : parseAddressList(inputWithRecipientDrafts.bcc ?? '').length) && !inputWithRecipientDrafts.subject.trim() && !inputWithRecipientDrafts.body.trim() && !inputWithRecipientDrafts.html?.trim() && !(inputWithRecipientDrafts.attachments?.length) && attachmentTasks.length === 0);
  const isDirty = $derived(
    !isEmpty &&
      (hasPendingRecipient ||
        serializeComposeInput(inputWithRecipientDrafts) !== baseline ||
        autosaveStatus === 'dirty' ||
        autosaveStatus === 'saving' ||
        autosaveStatus === 'error')
  );
  const attachmentBusy = $derived(activeAttachmentOperations > 0 || attachmentTasks.some((task) => task.state !== 'failed'));
  $effect(() => { onAttachmentBusyChange?.(attachmentBusy || forwardAttachmentImporting); });
  const attachmentDisabled = $derived(authExpired || pending || locked || fileMode==='checking' || Boolean(draftConflict) || attachmentBusy);
  const closeDisabled = $derived(sending || forwardAttachmentImporting || attachmentBusy || (locked && !lockedCloseAllowed));
  const saveDisabled = $derived(authExpired || pending || locked || closeDisabled);
  const attachmentFailed = $derived(attachmentTasks.some((task) => task.state === 'failed'));
  const persistedAttachmentBlocked = $derived((input.attachments ?? []).some((attachment) => attachment.state && attachment.state !== 'ready'));
  const sendDisabled = $derived(authExpired || pending || locked || sending || showCloseConfirm || Boolean(draftConflict) || forwardAttachmentImporting || attachmentBusy || attachmentFailed || persistedAttachmentBlocked || !validation.ok || !selectedSender || selectedSenderBlockReason !== null);
  const unsavedRecipient = $derived(hasPendingRecipient && autosaveStatus === 'saved');
  const autosaveTone = $derived(
    autosaveStatus === 'error'
      ? 'text-[var(--fm-danger)]'
      : autosaveStatus === 'saved' && !unsavedRecipient
        ? 'text-[var(--fm-success)]'
        : autosaveStatus === 'saving'
          ? 'text-[var(--fm-warning)]'
          : 'text-[var(--fm-text-muted)]'
  );
  const mobileAutosaveStatus = $derived(
    unsavedRecipient ? t('compose.statusUnsaved')
      : autosaveStatus === 'saved' ? t('compose.statusSaved')
      : autosaveStatus === 'saving' ? t('compose.statusSaving')
        : autosaveStatus === 'error' ? t('compose.statusError')
          : autosaveStatus === 'dirty' ? t('compose.statusUnsaved') : ''
  );

  $effect(() => {
    const now = senderFreshnessNow;
    const nextExpiry = senderAddresses
      .map((address) => Date.parse(address.resendCheckedAt ?? '') + MAIL_HEALTH_MAX_AGE_MS + 1)
      .filter((expiry) => Number.isFinite(expiry) && expiry > now)
      .sort((left, right) => left - right)[0];
    if (nextExpiry === undefined) return;
    const delay = nextExpiry - now;
    const timer = setTimeout(() => (senderFreshnessNow = Date.now()), delay);
    return () => clearTimeout(timer);
  });

  function fieldError(field: string): string | undefined {
    if (!attempted && !touched[field]) return undefined;
    return validation.issues.find((issue) => issue.field === field)?.message;
  }

  function updateInput<K extends keyof ComposeInput>(key: K, value: ComposeInput[K]) {
    const next = { ...input, [key]: value };
    input = next;
    touched = { ...touched, [String(key)]: true };
    onInputChange?.(next);
  }

  function checkAttachmentOutcome(error: unknown) {
    if (!input.draftId || !(error instanceof ClientApiError)) return;
    if (error.code === 'DRAFT_SAVE_UNKNOWN' || error.status === 0 || error.code === 'INVALID_RESPONSE'
      || (error.status >= 500 && !['ATTACHMENT_STORAGE_UNAVAILABLE', 'ATTACHMENT_UPLOAD_FAILED'].includes(error.code))) {
      onAttachmentUncertain?.(input.draftId);
    }
  }

  function applyAttachmentResult(result: DraftAttachmentResponse) {
    attachmentMutationError = '';
    const next = {
      ...input,
      attachments: result.attachments,
      attachmentRevision: result.attachmentRevision,
      expectedUpdatedAt: result.draftUpdatedAt
    };
    input = next;
    renameValues = Object.fromEntries(result.attachments.flatMap((attachment) => attachment.id ? [[attachment.id, attachment.filename]] : []));
    onInputChange?.(next);
  }

  function updateAttachmentTask(id: string, patch: Partial<(typeof attachmentTasks)[number]>) {
    attachmentTasks = attachmentTasks.map((task) => task.id === id ? { ...task, ...patch } : task);
  }

  async function preparedAttachmentInput(lane:'legacy'|'modern') {
    if (!onPrepareAttachments) throw new LocalizedError(t('compose.attachmentServiceUnavailable'));
    const prepared = await onPrepareAttachments(inputWithRecipientDrafts,lane);
    // Keep edits made while the preparation request was in flight. Pending
    // recipient text stays in its input, rather than becoming a duplicate chip.
    input = mergePreparedComposeInput(input, prepared);
    onInputChange?.(inputWithRecipientDrafts);
    return inputWithRecipientDrafts;
  }

  let lastUploadUnresolved=false;
  async function startAttachmentUpload(id: string, file: File) {
    lastUploadUnresolved=false;
    if (draftConflict || locked || fileMode==='checking' || attachmentUploadSessions.has(id) || cancellingAttachmentIds.includes(id)) return false;
    const lane=fileMode,typed=lane==='modern',existing=attachmentTasks.find(task=>task.id===id);
    if(existing?.typed!==undefined&&existing.typed!==typed){
      updateAttachmentTask(id,{state:'failed',error:t('compose.typedFileLaneChanged')});return false;
    }
    if (!existing) {
      attachmentTasks = [...attachmentTasks, { id, file, progress: 0, state: 'queued', error: '',typed }];
    }else updateAttachmentTask(id,{typed});
    // The filename the user chose is the name that will be persisted.
    // Reject path-like/noncanonical names; never silently rename a local
    // modern file after consent.
    if(typed&&!webReadyFileName(file.name)){
      updateAttachmentTask(id,{state:'failed',error:t('compose.typedFileNameInvalid')});return false;
    }
    if(typed){
      for(const field of ['to','cc','bcc'] as const)commitRecipient(field);
      if(Object.values(recipientDraft).some(value=>value.trim())){
        updateAttachmentTask(id,{state:'failed',error:t('compose.originalFileInvalidRecipients')});return false;
      }
    }
    if (authExpired) {
      updateAttachmentTask(id, { state: 'failed', cancel: undefined, error: t('compose.authExpiredDraftPreserved') });
      return false;
    }
    let finishSession!: () => void;
    const session: AttachmentUploadSession = {
      cancelled: false,
      finished: new Promise<void>((resolve) => (finishSession = resolve))
    };
    attachmentUploadSessions.set(id, session);
    activeAttachmentOperations += 1;
    updateAttachmentTask(id, { state: 'uploading', progress: 0, error: '' });
    try {
      const prepared = await preparedAttachmentInput(lane);
      if (session.cancelled) return false;
      if (!prepared.draftId||fileMode!==lane) throw new LocalizedError(t('compose.typedFileLaneChanged'));
      const result = await onMutateAttachment(prepared, async () => {
        if (session.cancelled) throw new LocalizedError(t('compose.cancelAttachmentRetry'));
        const operation = uploadDraftAttachment(
          prepared.draftId!,
          id,
          file,
          prepared.attachmentRevision ?? 0,
          (progress) => updateAttachmentTask(id, { progress }),
          prepared
        );
        session.cancel = operation.cancel;
        updateAttachmentTask(id, { cancel: operation.cancel });
        return operation.promise;
      },{action:'add',file});
      if (session.cancelled) return false;
      applyAttachmentResult(result);
      attachmentTasks = attachmentTasks.filter((task) => task.id !== id);
      return true;
    } catch (error) {
      if (!session.cancelled) {
        if(error instanceof TypedDraftLookupRequired){
          lastUploadUnresolved=true;
          if(error.createdHere&&error.proof.kind==='file-add'){
            // A typed add was admitted. Its server-generated ID is unknown
            // until GET confirms the result; never retain a Retry button or
            // run a legacy cleanup for this local queue entry.
            attachmentTasks=attachmentTasks.filter(task=>task.id!==id);return false;
          }
        }
        checkAttachmentOutcome(error);
        updateAttachmentTask(id, {
          state: 'failed',
          cancel: undefined,
          error: displayError(error, t('compose.uploadFailed'))
        });
      }
      return false;
    } finally {
      attachmentUploadSessions.delete(id);
      activeAttachmentOperations -= 1;
      finishSession();
    }
  }

  async function confirmOriginalCopy(){
    if(attachmentDisabled||attachmentFailed||persistedAttachmentBlocked||!originalFileChoiceId||!onCopyOriginalFile)return;
    // Commit pending address chips exactly as the rest of compose does;
    // invalid text stays in the editor and cannot enter a save/copy.
    for(const field of ['to','cc','bcc'] as const)commitRecipient(field);
    if(Object.values(recipientDraft).some(value=>value.trim())){
      attachmentMutationError=t('compose.originalFileInvalidRecipients');return;
    }
    attachmentMutationError='';
    await onCopyOriginalFile($state.snapshot(inputWithRecipientDrafts));
  }
  function excludeForwardAttachments() {
    updateInput('forwardAttachmentCandidates', undefined);
  }

  async function includeForwardAttachments() {
    const candidates = [...input.forwardAttachmentCandidates ?? []];
    if (draftConflict || authExpired || !candidates.length || forwardAttachmentImporting) return;
    forwardAttachmentImporting = true;
    attachmentMutationError = '';
    try {
      for (const candidate of candidates) {
        const activeAttachments = (input.attachments ?? []).filter((attachment) => !attachment.state || attachment.state === 'ready');
        const activeBytes = activeAttachments.reduce((sum, attachment) => sum + attachment.size, 0);
        if (activeAttachments.length >= 10 || candidate.size > 8 * 1024 * 1024 || activeBytes + candidate.size > 12 * 1024 * 1024) {
          throw new LocalizedError(t('compose.forwardAttachmentLimit', { filename: candidate.filename }));
        }
        if (!candidate.downloadUrl?.startsWith('/api/workspace/messages/')) {
          throw new LocalizedError(t('compose.forwardAttachmentUnavailable', { filename: candidate.filename }));
        }
        const response = await fetchApiResponse(candidate.downloadUrl, { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) throw new LocalizedError(t('compose.forwardAttachmentReadFailed', { filename: candidate.filename }));
        const blob = await response.blob();
        if (blob.size !== candidate.size) throw new LocalizedError(t('compose.forwardAttachmentSizeMismatch', { filename: candidate.filename }));
        const file = new File([blob], candidate.filename, { type: candidate.contentType || blob.type || 'application/octet-stream' });
        const id = crypto.randomUUID();
        attachmentTasks = [...attachmentTasks, { id, file, progress: 0, state: 'queued', error: '',typed:fileMode==='modern' }];
        if (!(await startAttachmentUpload(id, file))) {
          throw new LocalizedError(t('compose.forwardAttachmentUploadFailed', { filename: candidate.filename }));
        }
        const remaining = (input.forwardAttachmentCandidates ?? []).filter(
          (item) => item.id !== candidate.id || item.downloadUrl !== candidate.downloadUrl
        );
        updateInput('forwardAttachmentCandidates', remaining.length ? remaining : undefined);
      }
    } catch (error) {
      attachmentMutationError = displayError(error, t('compose.includeAttachmentsFailed'));
    } finally {
      forwardAttachmentImporting = false;
    }
  }

  async function addFiles(files: File[]) {
    if (draftConflict || pending || locked || attachmentBusy || fileMode==='checking') return;
    if (authExpired) {
      for (const file of files) {
        const id = crypto.randomUUID();
        attachmentTasks = [...attachmentTasks, { id, file, progress: 0, state: 'failed', error: t('compose.authExpiredDraftPreserved'),typed:fileMode==='modern' }];
      }
      if (fileInput) fileInput.value = '';
      return;
    }
    const existing = input.attachments?.length ?? 0;
    const queued = attachmentTasks.length;
    const currentBytes = (input.attachments ?? []).reduce((sum, attachment) => sum + attachment.size, 0);
    let acceptedBytes = 0;
    let acceptedCount = 0;
    for (const file of files) {
      if (existing + queued + acceptedCount >= 10 || file.size > 8 * 1024 * 1024 || currentBytes + acceptedBytes + file.size > 12 * 1024 * 1024) {
        const id = crypto.randomUUID();
        attachmentTasks = [...attachmentTasks, { id, file, progress: 0, state: 'failed', error: t('compose.attachmentLimit'),typed:fileMode==='modern' }];
        continue;
      }
      acceptedBytes += file.size;
      acceptedCount += 1;
      const id = crypto.randomUUID();
      attachmentTasks = [...attachmentTasks, { id, file, progress: 0, state: 'queued', error: '',typed:fileMode==='modern' }];
      if (!await startAttachmentUpload(id, file) && (draftConflict||locked||lastUploadUnresolved)) break;
    }
    if (fileInput) fileInput.value = '';
  }

  async function cancelAttachmentTask(task: (typeof attachmentTasks)[number]) {
    if (draftConflict || authExpired || cancellingAttachmentIds.includes(task.id)) return;
    if(task.typed){
      // Only an unadmitted, local queue item may be discarded. The in-flight
      // typed binary request has one durable operation proof; no abort/delete
      // compensation is offered.
      if(attachmentUploadSessions.has(task.id))return;
      attachmentTasks=attachmentTasks.filter(candidate=>candidate.id!==task.id);return;
    }
    if(fileMode!=='legacy')return;
    cancellingAttachmentIds = [...cancellingAttachmentIds, task.id];
    activeAttachmentOperations += 1;
    const session = attachmentUploadSessions.get(task.id);
    if (session) {
      session.cancelled = true;
      session.cancel?.();
    }
    try {
      // Let preparation settle before cleanup so its late response cannot
      // overwrite the cancellation's revision or restart the upload.
      await session?.finished;
      const draftId = input.draftId;
      if (draftId && !draftConflict) {
        const observed = $state.snapshot(input);
        applyAttachmentResult(await onMutateAttachment(observed, () => deleteDraftAttachment(draftId, task.id, observed.attachmentRevision ?? 0, observed)));
      }
      attachmentTasks = attachmentTasks.filter((candidate) => candidate.id !== task.id);
    } catch (error) {
      checkAttachmentOutcome(error);
      const message = error instanceof Error
        ? t('compose.cancelAttachmentUnconfirmed', { error: displayError(error, t('compose.cancelAttachmentRetry')) })
        : t('compose.cancelAttachmentRetry');
      updateAttachmentTask(task.id, { state: 'failed', cancel: undefined, error: message });
      attachmentMutationError = message;
    } finally {
      cancellingAttachmentIds = cancellingAttachmentIds.filter((id) => id !== task.id);
      activeAttachmentOperations -= 1;
    }
  }

  function choosePersistedRetry(attachmentId: string) {
    if (authExpired||fileMode!=='legacy') return;
    retryAttachmentId = attachmentId;
    retryFileInput?.click();
  }

  function retryPersistedAttachment(file: File | undefined) {
    const attachmentId = retryAttachmentId;
    retryAttachmentId = null;
    if (retryFileInput) retryFileInput.value = '';
    if (attachmentId && file) void startAttachmentUpload(attachmentId, file);
  }

  async function removeAttachment(attachmentId: string) {
    if (attachmentDisabled || !input.draftId) return;
    activeAttachmentOperations += 1;
    try {
      const observed = $state.snapshot(input);
      applyAttachmentResult(await onMutateAttachment(observed, () => deleteDraftAttachment(observed.draftId!, attachmentId, observed.attachmentRevision ?? 0, observed),{action:'remove',attachmentId}));
    } catch (error) {
      checkAttachmentOutcome(error);
      attachmentMutationError = displayError(error, t('compose.deleteAttachmentFailed'));
    } finally {
      activeAttachmentOperations -= 1;
    }
  }

  async function renameAttachment(attachmentId: string) {
    if (attachmentDisabled || !input.draftId) return;
    activeAttachmentOperations += 1;
    const filename = fileMode==='modern'?(renameValues[attachmentId]??''):(renameValues[attachmentId]?.trim()??'');
    try {
      if(fileMode==='modern'&&!webReadyFileName(filename))throw new LocalizedError(t('compose.typedFileNameInvalid'));
      const observed = $state.snapshot(input);
      applyAttachmentResult(await onMutateAttachment(observed, () => renameDraftAttachment(observed.draftId!, attachmentId, filename, observed.attachmentRevision ?? 0, observed),{action:'rename',attachmentId,filename}));
    } catch (error) {
      checkAttachmentOutcome(error);
      attachmentMutationError = displayError(error, t('compose.renameAttachmentFailed'));
    } finally {
      activeAttachmentOperations -= 1;
    }
  }

  function pastedFiles(event: ClipboardEvent) {
    const files = [...event.clipboardData?.files ?? []];
    if (!files.length) return;
    event.preventDefault();
    void addFiles(files);
  }

  async function revealCopyRecipients(field: 'cc' | 'bcc' | 'both') {
    if (field !== 'bcc') showCc = true;
    if (field !== 'cc') showBcc = true;
    // The disclosure is removed. Only an explicit reveal should move focus.
    await tick();
    (field === 'bcc' ? bccInput : ccInput)?.focus();
  }

  function clearRecipientCommitTimer(field: 'to' | 'cc' | 'bcc') {
    const timer = recipientCommitTimers[field];
    if (timer) clearTimeout(timer);
    delete recipientCommitTimers[field];
  }

  function updateRecipientDraft(field: 'to' | 'cc' | 'bcc', value: string) {
    recipientDraft = { ...recipientDraft, [field]: value };
    // Keep unfinished addresses local until commitRecipient accepts them.
    if (manualSaving || draftConflict) onRecipientEdit?.();
    if (field === 'to') {
      toSuggestionsOpen = true;
      activeToSuggestion = 0;
    }
    clearRecipientCommitTimer(field);
    const entries = inspectAddressList(value);
    if (!value.trim() || entries.length === 0 || entries.some((entry) => !entry.address)) return;
    recipientCommitTimers[field] = setTimeout(() => {
      if (recipientDraft[field] === value) commitRecipient(field);
    }, 1_000);
  }

  function commitRecipient(field: 'to' | 'cc' | 'bcc') {
    clearRecipientCommitTimer(field);
    if (field === 'to') toSuggestionsOpen = false;
    const value = recipientDraft[field].trim();
    if (!value) return;
    const entries = inspectAddressList(value);
    if (entries.some((entry) => !entry.address)) {
      touched = { ...touched, [field]: true };
      return;
    }
    const nextAddresses = entries.flatMap((entry) => entry.address ? [entry.address] : []);
    const current = Array.isArray(input[field]) ? input[field] as MailAddress[] : parseAddressList(input[field] as string | undefined);
    updateInput(field, [...current, ...nextAddresses]);
    recipientDraft = { ...recipientDraft, [field]: '' };
  }

  function chooseToSuggestion(address: MailAddress) {
    clearRecipientCommitTimer('to');
    const current = parseAddressList(input.to ?? input.toEmail ?? '');
    if (!current.some((entry) => entry.email === address.email)) updateInput('to', [...current, address]);
    recipientDraft = { ...recipientDraft, to: '' };
    toSuggestionsOpen = false;
    toInput?.focus();
  }

  function handleToKeydown(event: KeyboardEvent) {
    if (!shouldHandleRecipientKey(event)) return;
    if (toSuggestionsOpen && toSuggestions.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        activeToSuggestion = (activeToSuggestion + (event.key === 'ArrowDown' ? 1 : -1) + toSuggestions.length) % toSuggestions.length;
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        chooseToSuggestion(toSuggestions[activeToSuggestion] ?? toSuggestions[0]);
        return;
      }
    }
    if (event.key === 'Escape' && toSuggestionsOpen) {
      event.preventDefault();
      event.stopPropagation();
      toSuggestionsOpen = false;
      return;
    }
    if (isRecipientCommitKey(event)) {
      event.preventDefault();
      commitRecipient('to');
    }
  }

  function pasteRecipients(field: 'to' | 'cc' | 'bcc', event: ClipboardEvent) {
    clearRecipientCommitTimer(field);
    const pasted = event.clipboardData?.getData('text/plain') ?? '';
    if (!pasted || !/[,;，；\r\n]/u.test(pasted)) return;
    event.preventDefault();
    const combined = [recipientDraft[field].trim(), pasted.trim()].filter(Boolean).join(', ');
    const current = Array.isArray(input[field]) ? input[field] as MailAddress[] : parseAddressList(input[field] as string | undefined);
    const entries = inspectAddressList(combined);
    if (entries.some((entry) => !entry.address)) {
      recipientDraft = { ...recipientDraft, [field]: combined };
      if (manualSaving || draftConflict) onRecipientEdit?.();
      touched = { ...touched, [field]: true };
      return;
    }
    updateInput(field, [...current, ...entries.flatMap((entry) => entry.address ? [entry.address] : [])]);
    recipientDraft = { ...recipientDraft, [field]: '' };
  }

  function removeRecipient(field: 'to' | 'cc' | 'bcc', email: string) {
    const current = Array.isArray(input[field]) ? input[field] as MailAddress[] : parseAddressList(input[field] as string | undefined);
    updateInput(field, current.filter((address) => address.email !== email));
  }

  function requestClose() {
    if (showCloseConfirm || closeDisabled) return;
    if(locked && lockedCloseAllowed){
      if(saveOutcomeUnknown){recoveryCopyStatus='idle';showCloseConfirm=true;return;}
      void onClose(inputWithRecipientDrafts);return;
    }
    if (isDirty) {
      showCloseConfirm = true;
      return;
    }
    void onClose(inputWithRecipientDrafts);
  }

  async function toggleHtmlOptions() {
    showHtml = !showHtml;
    if (!showHtml) return;
    await tick();
    const source = htmlOptions?.querySelector('textarea');
    if (!source) return;
    source.focus({ preventScroll: true });
    source.scrollIntoView({ block: 'nearest' });
    // WebKit can also scroll the clipped frame. Short windows scroll the frame intentionally.
    const frame = source.closest('.compose-window');
    if (frame?.scrollTop && getComputedStyle(frame).overflowY === 'hidden') frame.scrollTop = 0;
  }

  function handleHtmlSummaryClick(event: MouseEvent) {
    // The collapsed summary disappears on desktop, but remains available on mobile.
    if (htmlOptions?.open && event.currentTarget === document.activeElement && desktopHtmlTool?.getClientRects().length) {
      desktopHtmlTool.querySelector('button')?.focus();
    }
  }

  function saveAndClose() {
    if (authExpired || closeDisabled || manualSaving) return;
    showCloseConfirm = false;
    void onClose(inputWithRecipientDrafts);
  }

  function discardAndClose() {
    if (closeDisabled) return;
    showCloseConfirm = false;
    if (onDiscard) {
      onDiscard();
      return;
    }
    // Kept as a compatibility fallback. Parents that autosave in onClose should provide onDiscard.
    void onClose(inputWithRecipientDrafts);
  }

  function handleShortcut(event: KeyboardEvent) {
    const dialog = document.querySelector<HTMLElement>('.compose-dialog');
    if (isComposeSendShortcut(event) && dialog?.dataset.minimized !== 'true' && dialog?.contains(event.target as Node)) {
      event.preventDefault();
      void sendCompose();
    }
  }

  async function sendCompose() {
    attempted = true;
    if (sendDisabled) return;
    // Lock synchronously: another click or shortcut may arrive before the parent's
    // pending prop has propagated back to this component.
    sending = true;
    try {
      await onSend(validation.value);
    } finally {
      sending = false;
    }
  }

  onMount(() => {
    window.addEventListener('keydown', handleShortcut);
    return () => {
      window.removeEventListener('keydown', handleShortcut);
      for (const field of ['to', 'cc', 'bcc'] as const) clearRecipientCommitTimer(field);
    };
  });
</script>

<ComposeWindow
  id="compose-dialog"
  {title}
  description={profile.name || t('compose.workspaceIdentity')}
  mobileStatus={mobileAutosaveStatus}
  mobileStatusTone={autosaveTone}
  {closeDisabled}
  onClose={requestClose}
>
  <form inert={locked} class="compose-form flex min-h-[34rem] flex-col gap-3 max-[641px]:min-h-0" onsubmit={(event) => event.preventDefault()} onpaste={pastedFiles}>

    <div class="compose-fields grid gap-3">
      <div class="compose-from grid gap-2">
        <label class="text-sm font-medium text-[var(--fm-text)]" for="compose-from">{t('compose.senderAddress')}</label>
        <select
          id="compose-from"
          class="min-h-11 w-full rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] px-3 text-sm text-[var(--fm-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fm-focus)]"
          value={input.senderAddressId ?? ''}
          disabled={verifiedSingleReply}
          aria-describedby="compose-from-status"
          onchange={(event) => updateInput('senderAddressId', event.currentTarget.value || null)}
        >
          <option value="">{t('compose.chooseSender')}</option>
          {#each senderAddresses as address (address.id)}
            <option value={address.id} disabled={mailSenderSendBlockReason(address, senderFreshnessNow) !== null && address.id !== input.senderAddressId}>
              {address.email}{address.isDefaultSender ? ` · ${t('settings.defaultSender')}` : ''}
            </option>
          {/each}
        </select>
        <p id="compose-from-status" class={`text-xs ${selectedSenderBlockReason !== null ? 'text-[var(--fm-danger)]' : 'text-[var(--fm-text-muted)]'} ${selectedSenderBlockReason === null && input.senderAddressId ? 'sr-only' : ''}`} role="status">
          {senderStatusMessage}
        </p>
      </div>

      {#if verifiedSingleReply}
        <div class="compose-row compose-to grid gap-2">
          <span class="text-sm font-medium text-[var(--fm-text)]">{t('mail.to')}</span>
          <div class="rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] px-3 py-2 text-sm [overflow-wrap:anywhere]" aria-label={t('compose.verifiedReplyRecipient')}>
            {#each parseAddressList(input.to??[]) as a (a.email)}{a.name?`${a.name} <${a.email}>`:a.email}{/each}
          </div>
          <p class="text-xs text-[var(--fm-text-muted)]">{t('compose.verifiedReplyRecipient')}</p>
        </div>
      {:else}
      <div class="compose-row compose-to grid gap-2">
        <label class="text-sm font-medium text-[var(--fm-text)]" for="compose-to">{t('mail.to')}</label>
        <div class="relative">
          <div class="recipient-field flex min-h-11 flex-wrap items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] px-2 py-1.5 focus-within:border-[var(--fm-focus)]">
            {#each parseAddressList(input.to ?? input.toEmail ?? '') as address (address.email)}
              <RecipientChip {address} field="to" onRemove={() => removeRecipient('to', address.email)} />
            {/each}
            <input bind:this={toInput} id="compose-to" class="min-h-11 min-w-0 flex-[1_1_8rem] border-0 bg-transparent px-1 py-1 text-sm outline-none max-[641px]:flex-[1_1_2rem] min-[641px]:min-h-0" role="combobox" aria-autocomplete="list" aria-expanded={toSuggestionsOpen && toSuggestions.length > 0} aria-controls="compose-to-suggestions" aria-activedescendant={toSuggestionsOpen && toSuggestions.length > 0 ? `compose-to-suggestion-${activeToSuggestion}` : undefined} placeholder={parseAddressList(input.to ?? input.toEmail ?? '').length ? '' : t('compose.recipientPlaceholder')} value={recipientDraft.to} oninput={(event) => updateRecipientDraft('to', event.currentTarget.value)} onfocus={() => (toSuggestionsOpen = true)} onpaste={(event) => pasteRecipients('to', event)} onkeydown={handleToKeydown} onblur={() => commitRecipient('to')} />
          </div>
          {#if toSuggestionsOpen && toSuggestions.length > 0}
            <ul id="compose-to-suggestions" role="listbox" aria-label={t('compose.recipientSuggestions')} class="absolute left-0 right-0 top-full z-20 mt-1 max-h-52 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] p-1 shadow-[var(--fm-shadow-overlay)]">
              {#each toSuggestions as address, index (address.email)}
                <li role="presentation"><button id={`compose-to-suggestion-${index}`} role="option" aria-selected={activeToSuggestion === index} tabindex="-1" class:active={activeToSuggestion === index} class="recipient-suggestion" type="button" onpointerdown={(event) => event.preventDefault()} onclick={() => chooseToSuggestion(address)}><span class="truncate">{address.name || address.email}</span>{#if address.name}<small class="truncate">{address.email}</small>{/if}</button></li>
              {/each}
            </ul>
          {/if}
        </div>
        {#if fieldError('to') || fieldError('toEmail')}<p class="text-xs text-[var(--fm-danger)]">{fieldError('to') ?? fieldError('toEmail')}</p>{/if}
      </div>

      {#if !showCc || !showBcc}
        <div class="compose-ccbcc flex flex-wrap items-center gap-x-3">
          {#if !showCc && !showBcc}
            <button class="fm-touch-target hidden min-h-11 w-full items-center justify-between text-sm text-[var(--fm-text-secondary)] max-[641px]:inline-flex" type="button" aria-expanded="false" onclick={() => revealCopyRecipients('both')}>{t('compose.addCcBcc')}<ChevronDown class="size-4" aria-hidden="true" /></button>
          {/if}
          {#if !showCc}
            <button
              class={`fm-touch-target w-fit rounded-[var(--radius-md)] px-1 py-1 text-xs font-medium text-[var(--fm-primary)] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fm-focus)] ${!showBcc ? 'max-[641px]:hidden' : ''}`}
              type="button"
              aria-expanded="false"
              onclick={() => revealCopyRecipients('cc')}
            >
              {t('compose.addCc')}
            </button>
          {/if}
          {#if !showBcc}
            <button
              class={`fm-touch-target w-fit rounded-[var(--radius-md)] px-1 py-1 text-xs font-medium text-[var(--fm-primary)] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fm-focus)] ${!showCc ? 'max-[641px]:hidden' : ''}`}
              type="button"
              aria-expanded="false"
              onclick={() => revealCopyRecipients('bcc')}
            >
              {t('compose.addBcc')}
            </button>
          {/if}
        </div>
      {/if}

      {#if showCc}
        <div class="compose-row compose-cc grid gap-2">
          <label class="text-sm font-medium text-[var(--fm-text)]" for="compose-cc">{t('mail.cc')}</label>
          <div class="recipient-field flex min-h-11 flex-wrap items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] px-2 py-1.5 focus-within:border-[var(--fm-focus)]">
            {#each parseAddressList(input.cc ?? '') as address (address.email)}
              <RecipientChip {address} field="cc" onRemove={() => removeRecipient('cc', address.email)} />
            {/each}
            <input bind:this={ccInput} id="compose-cc" class="min-h-11 min-w-0 flex-[1_1_8rem] border-0 bg-transparent px-1 py-1 text-sm outline-none min-[641px]:min-h-0" placeholder={t('compose.recipientListPlaceholder')} value={recipientDraft.cc} oninput={(event) => updateRecipientDraft('cc', event.currentTarget.value)} onpaste={(event) => pasteRecipients('cc', event)} onkeydown={(event) => { if (isRecipientCommitKey(event)) { event.preventDefault(); commitRecipient('cc'); } }} onblur={() => commitRecipient('cc')} />
          </div>
          {#if fieldError('cc')}<p class="text-xs text-[var(--fm-danger)]">{fieldError('cc')}</p>{/if}
        </div>
      {/if}

      {#if showBcc}
        <div class="compose-row compose-bcc grid gap-2">
          <label class="text-sm font-medium text-[var(--fm-text)]" for="compose-bcc">{t('mail.bcc')}</label>
          <div class="recipient-field flex min-h-11 flex-wrap items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] px-2 py-1.5 focus-within:border-[var(--fm-focus)]">
            {#each parseAddressList(input.bcc ?? '') as address (address.email)}
              <RecipientChip {address} field="bcc" onRemove={() => removeRecipient('bcc', address.email)} />
            {/each}
            <input bind:this={bccInput} id="compose-bcc" class="min-h-11 min-w-0 flex-[1_1_8rem] border-0 bg-transparent px-1 py-1 text-sm outline-none min-[641px]:min-h-0" placeholder={t('compose.recipientListPlaceholder')} value={recipientDraft.bcc} oninput={(event) => updateRecipientDraft('bcc', event.currentTarget.value)} onpaste={(event) => pasteRecipients('bcc', event)} onkeydown={(event) => { if (isRecipientCommitKey(event)) { event.preventDefault(); commitRecipient('bcc'); } }} onblur={() => commitRecipient('bcc')} />
          </div>
          {#if fieldError('bcc')}<p class="text-xs text-[var(--fm-danger)]">{fieldError('bcc')}</p>{/if}
        </div>
      {/if}

      {/if}
      <div class="compose-subject"><TextField
        id="compose-subject"
        label={t('mail.subject')}
        required
        placeholder={t('compose.subjectPlaceholder')}
        value={input.subject}
        error={fieldError('subject')}
        oninput={(event) => updateInput('subject', event.currentTarget.value)}
      /></div>
    </div>

    <div class="compose-body"><TextArea
      id="compose-body"
      label={t('compose.body')}
      required
      rows={12}
      placeholder={t('compose.bodyPlaceholder')}
      value={input.body}
      error={fieldError('body')}
      class="min-h-[18rem] flex-1 max-[641px]:min-h-[12rem]"
      oninput={(event) => updateInput('body', event.currentTarget.value)}
    /></div>

    <details bind:this={htmlOptions} id="compose-html-options" class="compose-advanced" bind:open={showHtml}>
      <summary onclick={handleHtmlSummaryClick} class="fm-touch-target flex cursor-pointer list-none items-center justify-between gap-3 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-2 text-xs font-medium text-[var(--fm-text-secondary)]">
        <span>{t('compose.htmlLabel')}</span>
        <span class="text-[11px] text-[var(--fm-text-muted)]">{t('compose.htmlHint')}</span>
      </summary>
      <div class="pt-2">
        <TextArea
          id="compose-html"
          label={t('compose.htmlLabel')}
          hint={t('compose.htmlHint')}
          rows={8}
          placeholder={t('compose.htmlPlaceholder')}
          value={input.html ?? ''}
          error={fieldError('html')}
          class="min-h-[10rem] max-w-full scroll-mt-8 font-mono text-xs"
          oninput={(event) => updateInput('html', event.currentTarget.value)}
        />
      </div>
    </details>

    <section class="compose-attachments grid gap-3" aria-labelledby="compose-attachments-title">
      <div class="flex items-center justify-between gap-3">
        <h2 id="compose-attachments-title" class="text-sm font-medium text-[var(--fm-text)]">{t('mail.attachments')} <span class="font-normal text-[var(--fm-text-muted)]">({input.attachments?.length ?? 0}/10)</span></h2>
        <button class="fm-touch-target inline-flex min-h-9 items-center gap-1.5 rounded-[var(--radius-md)] px-2.5 text-xs font-medium text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" type="button" disabled={attachmentDisabled} onclick={() => fileInput?.click()}><Paperclip class="size-4" aria-hidden="true" />{t('compose.chooseFile')}</button>
        <input bind:this={fileInput} disabled={attachmentDisabled} class="sr-only" type="file" multiple aria-label={t('compose.chooseAttachment')} onchange={(event) => void addFiles([...event.currentTarget.files ?? []])} />
        <input bind:this={retryFileInput} disabled={attachmentDisabled} class="sr-only" type="file" aria-label={t('compose.retryChooseAttachment')} onchange={(event) => retryPersistedAttachment(event.currentTarget.files?.[0])} />
      </div>
      <div
        class="compose-dropzone fm-touch-target grid min-h-20 place-items-center rounded-[var(--radius-md)] border border-dashed px-4 py-3 text-center text-xs text-[var(--fm-text-muted)]"
        class:border-[var(--fm-primary)]={dragActive}
        class:bg-[var(--fm-primary-soft)]={dragActive}
        role="button"
        tabindex="0"
        aria-label={`${t('compose.dropAttachment')}: ${t('compose.attachmentLimits')}`}
        ondragenter={(event) => { event.preventDefault(); dragActive = true; }}
        ondragover={(event) => event.preventDefault()}
        ondragleave={() => (dragActive = false)}
        ondrop={(event) => { event.preventDefault(); dragActive = false; void addFiles([...event.dataTransfer?.files ?? []]); }}
        onkeydown={(event) => { if (shouldHandleRecipientKey(event) && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); fileInput?.click(); } }}
      >
        <span><Upload class="mx-auto mb-1 size-4" aria-hidden="true" />{t('compose.attachmentLimits')}</span>
      </div>
      {#if attachmentMutationError}
        <p class="rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{attachmentMutationError}</p>
      {/if}
      {#if fileMode==='modern'}
        <p class="text-xs text-[var(--fm-text-muted)]">{t('compose.typedFileSaveInfo')}</p>
      {/if}
      {#if mode === 'forward' && originalFiles.length}
        <section class="grid gap-2 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-2" aria-label={t('compose.originalFiles')}>
          <h3 class="text-sm font-medium text-[var(--fm-text)]">{t('compose.originalFiles')}</h3>
          <p class="text-xs text-[var(--fm-text-muted)]">{t('compose.originalFileInfo')}</p>
          <ul class="grid gap-1">
            {#each originalFiles as file (file.id)}
              <li class="grid gap-1 border-t border-[var(--fm-border)] py-2">
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <Paperclip class="size-4 shrink-0 text-[var(--fm-text-muted)]" aria-hidden="true" />
                  <span class="min-w-0 flex-1 text-xs [overflow-wrap:anywhere]">{file.filename}</span>
                  <span class="text-xs text-[var(--fm-text-muted)]">{formatAttachmentSize(file.size)}</span>
                  {#if file.id && originalCopiedIds.includes(file.id)}
                    <span class="text-xs text-[var(--fm-text-muted)]">{t('compose.originalFileHandled')}</span>
                  {:else if originalFileChoiceId!==file.id}
                    <button class="fm-touch-target min-h-8 rounded px-2 text-xs font-medium text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" type="button"
                      aria-label={t('compose.originalFileReviewName',{filename:file.filename})}
                      disabled={attachmentDisabled||attachmentFailed||persistedAttachmentBlocked||!!originalFileChoiceId} onclick={()=>file.id&&void onReviewOriginalFile?.(file.id)}>{t('compose.originalFileReview')}</button>
                  {/if}
                </div>
                {#if originalFileChoiceId===file.id}
                  <p class="text-xs text-[var(--fm-text-secondary)]">{t('compose.originalFileConfirm')}</p>
                  <div class="flex flex-wrap justify-end gap-1">
                    <button class="fm-touch-target min-h-8 rounded px-2 text-xs text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)]" type="button" disabled={attachmentDisabled} onclick={onCancelOriginalFile}>{t('common.cancel')}</button>
                    <button class="fm-touch-target min-h-8 rounded px-2 text-xs font-medium text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" type="button" disabled={attachmentDisabled||attachmentFailed||persistedAttachmentBlocked} onclick={()=>void confirmOriginalCopy()}>{t('compose.originalFileSaveCopy')}</button>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      {#if mode === 'forward' && input.forwardAttachmentCandidates?.length}
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-2 text-xs">
          <span class="text-[var(--fm-text-secondary)]">{translateCount(i18n.locale, 'compose.forwardAttachmentMessage', input.forwardAttachmentCandidates.length)}</span>
          <div class="flex gap-2">
            <button class="min-h-8 rounded px-2 text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)]" type="button" disabled={authExpired || forwardAttachmentImporting} onclick={excludeForwardAttachments}>{t('compose.excludeAttachments')}</button>
            <button class="min-h-8 rounded px-2 font-medium text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" type="button" disabled={attachmentDisabled || forwardAttachmentImporting} onclick={() => void includeForwardAttachments()}>{forwardAttachmentImporting ? t('compose.includingAttachments') : t('compose.includeAttachments')}</button>
          </div>
        </div>
      {/if}
      {#if input.attachments?.length}
        <ul class="grid gap-2" aria-label={t('compose.pendingAttachments')}>
          {#each input.attachments as attachment (attachment.id)}
            <li class="compose-attachment-item flex min-w-0 flex-wrap items-center gap-2 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-2">
              <Paperclip class="size-4 shrink-0 text-[var(--fm-primary)]" aria-hidden="true" />
              <input class="compose-attachment-name fm-field min-w-0 flex-[1_1_10rem] px-2 py-1 text-xs" aria-label={t('compose.attachmentName', { filename: attachment.filename })} disabled={attachment.state !== undefined && attachment.state !== 'ready'} value={attachment.id ? renameValues[attachment.id] ?? attachment.filename : attachment.filename} oninput={(event) => { if (attachment.id) renameValues = { ...renameValues, [attachment.id]: event.currentTarget.value }; }} />
              <span class="compose-attachment-size shrink-0 text-[11px] text-[var(--fm-text-muted)]">{formatAttachmentSize(attachment.size)}</span>
              {#if attachment.state && attachment.state !== 'ready'}<span class="compose-attachment-state text-[11px] text-[var(--fm-danger)]">{attachment.state === 'failed' ? t('compose.uploadFailed') : t('compose.uploadIncomplete')}</span>{/if}
              <div class="compose-attachment-actions ml-auto flex items-center gap-1">
                {#if attachment.id && attachment.state === 'failed'&&fileMode==='legacy'}<IconButton ariaLabel={t('compose.retryUpload', { filename: attachment.filename })} title={t('compose.retryUpload', { filename: attachment.filename })} size="sm" class="compose-attachment-retry" disabled={attachmentDisabled} onclick={() => choosePersistedRetry(attachment.id!)}><RefreshCw class="size-4" aria-hidden="true" /></IconButton>{/if}
                {#if attachment.id && (!attachment.state || attachment.state === 'ready')}<button class="fm-touch-target min-h-8 rounded px-2 text-xs text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" type="button" disabled={attachmentDisabled} onclick={() => void renameAttachment(attachment.id!)}>{t('compose.rename')}</button>{/if}
                {#if attachment.id}<IconButton ariaLabel={t('compose.deleteAttachment', { filename: attachment.filename })} title={t('compose.deleteAttachment', { filename: attachment.filename })} size="sm" class="compose-attachment-delete" disabled={attachmentDisabled||fileMode==='modern'&&attachment.state!==undefined&&attachment.state!=='ready'} onclick={() => void removeAttachment(attachment.id!)}><Trash2 class="size-4" aria-hidden="true" /></IconButton>{/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
      {#if attachmentTasks.length}
        <ul class="grid gap-2" aria-label={t('compose.uploadStatus')}>
          {#each attachmentTasks as task (task.id)}
            <li class="grid gap-1 rounded-[var(--radius-md)] border border-[var(--fm-border)] px-3 py-2 text-xs">
                <div class="flex min-w-0 items-center gap-2"><span class="min-w-0 flex-1 truncate" title={task.file.name}>{task.file.name}</span><span class="shrink-0">{task.state === 'failed' ? t('compose.failed') : task.typed?t('compose.typedFileWorking'):`${task.progress}%`}</span>{#if task.state === 'failed'&&(!task.typed||webReadyFileName(task.file.name))}<button class="fm-touch-target grid size-8 place-items-center rounded text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" type="button" disabled={attachmentDisabled} aria-label={t('compose.retryUpload', { filename: task.file.name })} onclick={() => void startAttachmentUpload(task.id, task.file)}><RefreshCw class="size-4" aria-hidden="true" /></button>{/if}<button class="fm-touch-target grid size-8 place-items-center rounded text-[var(--fm-danger)] hover:bg-[var(--fm-danger-soft)]" type="button" disabled={authExpired || Boolean(draftConflict) || cancellingAttachmentIds.includes(task.id)||!!task.typed&&task.state==='uploading'} aria-label={t('compose.cancelUpload', { filename: task.file.name })} onclick={() => void cancelAttachmentTask(task)}><X class="size-4" aria-hidden="true" /></button></div>
              {#if task.state === 'failed'}<p class="text-[var(--fm-danger)]" role="alert">{task.error}</p>{:else if task.typed}<progress class="h-1.5 w-full" max="100" aria-label={t('compose.typedFileWorking')}></progress>{:else}<progress class="h-1.5 w-full" max="100" value={task.progress}>{task.progress}%</progress>{/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if attempted && !validation.ok}
      <p class="rounded-[var(--radius-md)] border border-[var(--fm-danger)]/30 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">
        {t('compose.fixFields')}
      </p>
    {/if}
    {#if draftConflict}
      <div class="grid gap-2 rounded-[var(--radius-md)] border border-[var(--fm-warning)]/40 bg-[var(--fm-warning-soft)] px-3 py-3 text-sm text-[var(--fm-text)]" role="alert">
        {#if draftConflict.sentAt}
          <strong>{t('compose.conflictTitle')}</strong>
          <span class="text-xs text-[var(--fm-text-secondary)]">{t('compose.conflictDescription', { local: formatConflictDate(localEditedAt, t('time.justNow')), server: formatConflictDate(draftConflict.sentAt, t('compose.unknown')) })}</span>
        {:else}
          <strong>{t('compose.saveUnknown')}</strong>
        {/if}
        <div class="flex flex-wrap gap-2">
          {#if draftConflict.id}
            <Button variant="outline" size="sm" disabled={saveDisabled} onclick={() => onLoadServerDraft?.()}>{t('compose.loadServerDraft')}</Button>
          {/if}
          {#if onSaveDraftCopy}<Button variant="outline" size="sm" disabled={saveDisabled} onclick={() => onSaveDraftCopy?.()}>{t('compose.saveDraftCopy')}</Button>{/if}
          {#if draftConflict.sentAt&&onOverwriteServerDraft}
            <Button variant="primary" size="sm" disabled={saveDisabled} onclick={() => onOverwriteServerDraft?.()}>{t('compose.overwriteDraft')}</Button>
          {/if}
        </div>
      </div>
    {/if}
  </form>

  {#snippet footer()}
    <div class="compose-footer-layout flex w-full flex-col gap-3 min-[641px]:flex-row min-[641px]:items-center min-[641px]:justify-between">
      <div class="compose-footer-meta flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {#if onCheckSave}<Button variant="outline" size="sm" disabled={authExpired||checkSavePending} loading={checkSavePending} onclick={()=>void onCheckSave?.()}>{t('compose.typedCheckDraft')}</Button>{/if}
        <div class="compose-meta-tools hidden shrink-0 items-center max-[641px]:flex">
          <div class="relative">
            <IconButton ariaLabel={t('compose.attachFile')} ariaDescribedBy={readyAttachmentCount ? 'compose-mobile-attachment-count' : undefined} title={t('compose.attachFile')} tooltipSide="top" disabled={attachmentDisabled} onclick={() => fileInput?.click()}><Paperclip class="size-4" aria-hidden="true" /></IconButton>
            {#if readyAttachmentCount}
              <span class="compose-attachment-count pointer-events-none absolute -right-1 -top-1 grid size-5 place-items-center rounded-full bg-[var(--fm-primary)] text-[10px] font-semibold text-[var(--fm-text-inverse)]" aria-hidden="true">{readyAttachmentCount}</span>
            {/if}
            <span id="compose-mobile-attachment-count" class="sr-only" role="status" aria-live="polite">{readyAttachmentCount ? t('compose.addedAttachmentCount', { count: readyAttachmentCount }) : ''}</span>
          </div>
          <IconButton ariaLabel={t('compose.htmlOptions')} title={t('compose.htmlOptions')} tooltipSide="top" ariaPressed={showHtml} ariaControls="compose-html-options" disabled={locked||verifiedSingleReply} onclick={toggleHtmlOptions}><Code2 class="size-4" aria-hidden="true" /></IconButton>
        </div>
        <div class="compose-save max-[641px]:hidden"><Button variant="ghost" size="sm" disabled={saveDisabled || Boolean(draftConflict)} onclick={() => { if (!saveDisabled && !draftConflict) void onSaveDraft(inputWithRecipientDrafts); }}>{t('compose.saveDraft')}</Button></div>
        <span class={`min-w-0 truncate text-xs ${autosaveTone}`} role="status" aria-live="polite">{unsavedRecipient ? t('compose.statusUnsaved') : autosaveMessage}</span>
        <span class="compose-shortcut hidden text-[11px] text-[var(--fm-text-muted)] md:inline"><kbd class="rounded border border-[var(--fm-border)] px-1 py-0.5 font-mono">⌘/Ctrl + Enter</kbd> {t('compose.send')}</span>
      </div>
      <div class="compose-footer-actions flex shrink-0 items-center justify-end gap-2 pb-[env(safe-area-inset-bottom)] min-[641px]:pb-0">
        <div class="relative shrink-0 max-[641px]:hidden">
          <IconButton ariaLabel={t('compose.attachFile')} ariaDescribedBy={readyAttachmentCount ? 'compose-footer-attachment-count' : undefined} title={t('compose.attachFile')} tooltipSide="top" disabled={attachmentDisabled} onclick={() => fileInput?.click()}><Paperclip class="size-4" aria-hidden="true" /></IconButton>
          {#if readyAttachmentCount}
            <span class="compose-attachment-count pointer-events-none absolute -right-1 -top-1 grid size-5 place-items-center rounded-full bg-[var(--fm-primary)] text-[10px] font-semibold text-[var(--fm-text-inverse)]" aria-hidden="true">{readyAttachmentCount}</span>
          {/if}
          <span id="compose-footer-attachment-count" class="sr-only" role="status" aria-live="polite">{readyAttachmentCount ? t('compose.addedAttachmentCount', { count: readyAttachmentCount }) : ''}</span>
        </div>
        <div bind:this={desktopHtmlTool} class="max-[641px]:hidden"><IconButton ariaLabel={t('compose.htmlOptions')} title={t('compose.htmlOptions')} tooltipSide="top" ariaPressed={showHtml} ariaControls="compose-html-options" disabled={locked||verifiedSingleReply} onclick={toggleHtmlOptions}><Code2 class="size-4" aria-hidden="true" /></IconButton></div>
        <Button variant="outline" disabled={(pending&&!lockedCloseAllowed) || closeDisabled} onclick={requestClose}>{t(lockedCloseAllowed?'common.close':'common.cancel')}</Button>
        <div class="hidden max-[641px]:block"><Button variant="outline" disabled={saveDisabled || Boolean(draftConflict)} onclick={() => { if (!saveDisabled && !draftConflict) void onSaveDraft(inputWithRecipientDrafts); }}>{t('compose.saveDraft')}</Button></div>
        <Button variant="primary" class="compose-send" loading={pending || sending} disabled={sendDisabled} onclick={sendCompose}>{t('compose.sendMail')}</Button>
      </div>
    </div>
  {/snippet}
</ComposeWindow>

{#if showCloseConfirm}
  <Dialog
    id="compose-close-dialog"
    open
    title={t(saveOutcomeUnknown?'compose.realSaveUnknownCloseTitle':'compose.unsavedTitle')}
    description={t(saveOutcomeUnknown?'compose.realSaveUnknownCloseDescription':'compose.unsavedDescription')}
    size="sm"
    onClose={() => (showCloseConfirm = false)}
  >
    {#if saveOutcomeUnknown}
      <p class="text-sm leading-6 text-[var(--fm-text-secondary)]">{t('compose.realSaveUnknown')}</p>
      <Button variant="outline" class="mt-3" onclick={async()=>{try{await navigator.clipboard.writeText(inputWithRecipientDrafts.subject+'\n\n'+inputWithRecipientDrafts.body);recoveryCopyStatus='copied';}catch{recoveryCopyStatus='failed';}}}>{t('compose.realCopyText')}</Button>
      {#if recoveryCopyStatus!=='idle'}<p class="mt-2 text-xs" role="status">{t(recoveryCopyStatus==='copied'?'compose.realTextCopied':'compose.realCopyFailed')}</p>{/if}
    {:else}<p class="text-sm leading-6 text-[var(--fm-text-secondary)]">{t('compose.unsavedBody')}</p>{/if}
    {#snippet footer()}
      <div class="flex w-full flex-wrap justify-end gap-2">
        <Button variant="ghost" onclick={() => (showCloseConfirm = false)}>{t('compose.continueEditing')}</Button>
        {#if saveOutcomeUnknown}
          <Button variant="outline" disabled={closeDisabled} onclick={()=>{showCloseConfirm=false;void onClose(inputWithRecipientDrafts);}}>{t('compose.realCloseWithoutSave')}</Button>
        {:else}
          <Button variant="outline" disabled={authExpired || closeDisabled || manualSaving} onclick={saveAndClose}>{t('compose.saveAndClose')}</Button>
          <Button variant="danger" disabled={closeDisabled} onclick={discardAndClose}>{t('compose.discardChanges')}</Button>
        {/if}
      </div>
    {/snippet}
  </Dialog>
{/if}

<style>
  .compose-attachment-actions :global(.compose-attachment-retry) { color: var(--fm-primary); }
  .compose-attachment-actions :global(.compose-attachment-retry:hover) { background: var(--fm-primary-soft); }
  .compose-attachment-actions :global(.compose-attachment-delete) { color: var(--fm-danger); }
  .compose-attachment-actions :global(.compose-attachment-delete:hover) { background: var(--fm-danger-soft); }

  .compose-footer-layout :global(button[aria-controls="compose-html-options"][aria-pressed="true"]:not(:hover):not(:active)) {
    color: var(--fm-primary);
    background: var(--fm-primary-soft);
  }

  .compose-advanced > summary {
    list-style: none;
  }

  .compose-advanced > summary::-webkit-details-marker {
    display: none;
  }

  .compose-advanced > summary span:last-child {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .recipient-suggestion {
    display: flex;
    width: 100%;
    min-height: 40px;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 0 var(--space-2);
    border: 0;
    border-radius: var(--radius-sm);
    color: var(--fm-text);
    background: transparent;
    text-align: left;
  }

  .recipient-suggestion small { color: var(--fm-text-secondary); }
  .recipient-suggestion:hover, .recipient-suggestion.active { background: var(--fm-surface-selected); }

  @media (min-width: 641px) {
    .compose-form { gap: 12px; min-height: 100%; }
    .compose-fields { gap: 0; }
    .compose-from, .compose-row { display: grid; grid-template-columns: 4.5rem minmax(0, 1fr); align-items: center; gap: 0; min-height: 40px; border-bottom: 1px solid var(--fm-border); }
    .compose-from > label, .compose-row > label { color: var(--fm-text-secondary); font-size: 13px; font-weight: 400; }
    .compose-from > select { min-width: 0; min-height: 36px; border: 0; padding: 0; background: transparent; font-size: 13px; }
    .compose-from > p, .compose-row > p { grid-column: 1 / -1; }
    .recipient-field { min-width: 0; min-height: 36px; border: 0; padding: 4px 0; }
    .compose-ccbcc { justify-content: flex-end; min-height: 28px; }
    .compose-subject :global(.fm-text-field) { display: grid; grid-template-columns: 4.5rem minmax(0, 1fr); align-items: center; min-height: 40px; border-bottom: 1px solid var(--fm-border); }
    .compose-subject :global(input) { min-width: 0; border: 0; border-radius: 0; padding-inline: 4px; }
    .compose-subject :global(label) { color: var(--fm-text-secondary); font-size: 13px; font-weight: 400; }
    .compose-subject :global(.fm-text-field > span) { grid-column: 2; }
    .compose-body { flex: 1; min-height: 160px; }
    .compose-body :global(label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .compose-body :global(textarea) { min-height: 180px; border: 0; padding: 8px 0; resize: vertical; font-size: 14px; line-height: 1.6; }
    .compose-body :global(textarea:focus-visible) { box-shadow: none; }
    .compose-advanced:not([open]) { display: none; }
    .compose-dropzone { min-height: 36px; padding: 8px; border: 0; background: var(--fm-surface-subtle); }
    .compose-dropzone :global(svg) { display: none; }
    .compose-attachments { gap: 6px; }
    .compose-footer-layout { flex-wrap: wrap; gap: 8px; }
    .compose-footer-actions { order: -1; flex: 1; justify-content: flex-start; }
    .compose-footer-actions :global(.compose-send) { order: -1; min-height: 40px; padding-inline: 24px; border-radius: var(--radius-pill); }
    .compose-footer-meta { width: 100%; justify-content: flex-end; }
    .compose-shortcut { display: none; }
  }

  @media (max-width: 900px) {
    .recipient-suggestion { min-height: 44px; }
  }

  @media (max-width: 420px) {
    .compose-advanced > summary span:last-child { white-space: normal; overflow-wrap: anywhere; }
    .compose-advanced > summary {
      align-items: flex-start;
      flex-direction: column;
      gap: 0.125rem;
    }
  }

  @media (width < 641px) {
    .compose-form, .compose-fields { gap: 0; }
    .compose-form > :global(section), .compose-advanced, .compose-form > :global(div[role="alert"]) { margin: var(--space-3); }
    .compose-from, .compose-row {
      display: grid;
      grid-template-columns: 5.6rem minmax(0, 1fr);
      align-items: center;
      gap: 0;
      min-height: 56px;
      padding: 0 var(--space-3);
      border-bottom: 1px solid var(--fm-border);
    }
    .compose-from > label, .compose-row > label { color: var(--fm-text-secondary); font-weight: 400; }
    .compose-from > select { min-width: 0; border: 0; padding: 0 var(--space-1); background: transparent; font-size: 0.8125rem; }
    .compose-from > p { grid-column: 1 / -1; padding-bottom: var(--space-2); }
    .compose-from > p:global(.sr-only) { padding: 0; }
    .compose-row > p { grid-column: 2; }
    .recipient-field { min-width: 0; border: 0; padding: var(--space-1) 0; }
    .recipient-field input:focus-visible { border-radius: var(--radius-sm); outline-offset: -2px; }
    .recipient-field :global(.recipient-chip) { max-width: calc(100% - 48px); }
    .compose-form :global(.recipient-chip) { min-height: 44px; border: 1px solid var(--fm-border); border-radius: var(--radius-md); background: var(--fm-surface-subtle); color: var(--fm-text); }
    .compose-form :global(.recipient-chip button) { color: var(--fm-text-secondary); }
    .compose-ccbcc { min-height: 52px; padding: 0 var(--space-3); border-bottom: 1px solid var(--fm-border); }
    .compose-subject { padding: 0 var(--space-3); border-bottom: 1px solid var(--fm-border); }
    .compose-subject :global(.fm-text-field) { display: grid; grid-template-columns: 5.6rem minmax(0, 1fr); align-items: center; gap: 0; min-height: 56px; }
    .compose-subject :global(label) { color: var(--fm-text-secondary); font-size: 0.875rem; font-weight: 400; }
    .compose-subject :global(input) { min-width: 0; border: 0; padding: 0 var(--space-1); background: transparent; }
    .compose-subject :global(.fm-text-field > span) { grid-column: 2; }
    .compose-body { flex: 1; min-height: max(18rem, calc(100dvh - 26rem)); padding: var(--space-3); }
    .compose-body :global(textarea) { min-height: max(15rem, calc(100dvh - 30rem)); border: 0; padding: var(--space-2); resize: none; }
    .compose-body :global(textarea:not([aria-invalid="true"]):focus-visible) { box-shadow: inset 2px 0 var(--fm-focus); }
    .compose-body :global(label) { color: var(--fm-text-secondary); font-size: 0.875rem; font-weight: 400; }
    .compose-attachment-item { display: grid; grid-template-columns: 1rem minmax(0, 1fr) auto auto; align-items: center; gap: var(--space-2); }
    .compose-attachment-name { grid-column: 2; width: 100%; }
    .compose-attachment-size { grid-column: 3; white-space: nowrap; }
    .compose-attachment-state { grid-column: 2 / -1; }
    .compose-attachment-actions { grid-column: 4; justify-self: end; margin-left: 0; }
    .compose-footer-layout { gap: var(--space-2); padding-bottom: var(--space-2); }
    .compose-footer-meta { justify-content: space-between; flex-wrap: nowrap; }
    .compose-footer-meta > span[role="status"] { flex: 1; text-align: right; }
    .compose-footer-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-2); }
    .compose-footer-actions > :global(button), .compose-footer-actions > div, .compose-footer-actions > div :global(button) { width: 100%; min-width: 0; min-height: 44px; padding-right: var(--space-1); padding-left: var(--space-1); }
  }

  @media (any-pointer: coarse) {
    .compose-from > select, .recipient-field input { min-height: 44px; font-size: max(1rem, 16px); }
  }

  @media (max-width: 359px) {
    .compose-attachment-item { grid-template-columns: 1rem minmax(0, 1fr) auto; }
    .compose-attachment-actions { grid-column: 2 / -1; }
  }
</style>
