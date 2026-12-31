<script lang="ts">
  import MailSearchRecovery from '$lib/components/mail/MailSearchRecovery.svelte';
  import DeliveryNotificationsMenu from '$lib/components/shell/DeliveryNotificationsMenu.svelte';
  import { DeliveryNotifications } from '$lib/client/delivery-notifications.svelte';
  import type { DeliveryAttentionAction } from '$lib/domain/mail';
  import { formatApiError, LocalizedError } from '$lib/client/api-error';
  import { navigationCounts } from '$lib/client/navigation-counts';
  import { afterNavigate, beforeNavigate, goto, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { onMount, tick, untrack } from 'svelte';
  import { MediaQuery, SvelteSet } from 'svelte/reactivity';
  import { Archive, Inbox, Mail, MailOpen, MoreHorizontal, Pencil, Star, Trash2, Tag, X } from '@lucide/svelte';
  import type { PageData } from './$types';
  import { isInboundMessageId, mailInboxCategories } from '$lib/domain/mail';
  import InboxCategoryTabs from '$lib/components/mail/InboxCategoryTabs.svelte';
  import FolderHeader from '$lib/components/mail/FolderHeader.svelte';
  import LoginView from '$lib/components/mail/LoginView.svelte';
  import MessageDetail from '$lib/components/mail/MessageDetail.svelte';
  import RuntimeUnavailableView from '$lib/components/mail/RuntimeUnavailableView.svelte';
  import MessageList from '$lib/components/mail/MessageList.svelte';
  import AppSidebar from '$lib/components/shell/AppSidebar.svelte';
  import AppTopbar from '$lib/components/shell/AppTopbar.svelte';
  import AboutDialog from '$lib/components/shell/AboutDialog.svelte';
  import MobileNavigation from '$lib/components/shell/MobileNavigation.svelte';
  import Dialog from '$lib/components/ui/Dialog.svelte';
  import ReaderDialog from '$lib/components/ui/ReaderDialog.svelte';
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
  import { dismissTooltip } from '$lib/components/ui/tooltip-coordinator';
  import { activeOverlay, dismissOverlayError, overlays, setOverlayFeedback, showOverlayError } from '$lib/components/ui/overlay';
  import ToastRegion from '$lib/components/ui/ToastRegion.svelte';
  import AuthExpiredNotice from '$lib/components/mail/AuthExpiredNotice.svelte';
  import { Banner, Button, Checkbox, DropdownMenu, IconButton, Select, Skeleton, TextField } from '$lib/components/ui';
  import { ClientApiError } from '$lib/client/api';
  import WebReplyDialog from '$lib/components/mail/WebReplyDialog.svelte';
  import { selectWebReply, previewWebReply, confirmWebReplyCreate, lookupWebReplyCreate, cancelWebReply, webReplyCreateStore, type WebReplyChoice, type WebReplyPreview, type ReplyCreateProof, type ReplyCreateResult, type WebVerifiedReply } from '$lib/client/web-authoritative-reply';
  import WebRealSendDialog from '$lib/components/mail/WebRealSendDialog.svelte';
  import WebForwardDialog from '$lib/components/mail/WebForwardDialog.svelte';
  import WebFailedFileRecoveryDialog from '$lib/components/mail/WebFailedFileRecoveryDialog.svelte';
  import { probeWebSendMode, requestWebTypedDraft, confirmWebRealReview, cancelWebRealReview, lookupWebRealSend, webLookupStore, type WebRealReview, type WebLookupProof, type WebSendResult, type WebSendMode } from '$lib/client/web-real-send';
  import { prepareWebComposerReview, WebRealComposeUnsupported } from '$lib/client/web-real-send-compose';
  import { readWebTypedDraft,lookupWebTypedDraft,webTypedDraftStore,withWebDraftMutationLock,selectWebForwardDraft,previewWebForwardDraft,prepareWebForwardCreate,cancelWebForwardPreview,selectWebForwardFile,prepareWebForwardCopy,prepareWebReadyFileChange,webReadyFileMime,webReadyFileName,selectWebFailedFileRecovery,refreshWebFailedFileRecovery,prepareWebFailedFileAbandon,commitWebFailedFileAbandon,lookupWebFailedFileAbandon,WebIncompleteDraftFiles,commitWebTypedDraft,type WebFailedFileRecovery,type WebReadyFileIntent,type WebReadyFileChange,type WebForwardBinding,type WebForwardFileChoice,type WebForwardPreview,type WebTypedDraft,type WebTypedDraftProof,type WebTypedDraftResult } from '$lib/client/web-typed-draft';
  import { routeWebComposeSave,pendingTypedProof,typedRecoveryAction,TypedDraftLookupRequired,TypedComposeUnavailable,type RoutedComposeSave,type ComposeSaveReason,type TypedEditorAttempt } from '$lib/client/web-compose-save-router';
  import {
    AUTH_EXPIRED_EVENT,
    clearClientAuthExpired,
    createAuthSessionChannel,
    isClientAuthExpired,
    markClientAuthExpired,
    openReauthenticationTab,
    type AuthExpirySource
  } from '$lib/client/auth-session';
  import {
    ComposeAutosaveController,
    composeInputFromSavedDraft,
    createEmptyComposeInput,
    formatComposeSavedAt,
    hasComposeContent,
    mergePreparedComposeInput,
    mergeSavedDraftMetadata,
    serializeComposeInput,
    withComposePersistence
  } from '$lib/client/compose-controller';
  import { DetailCacheController } from '$lib/client/detail-cache-controller';
  import { deriveRecipientSuggestions } from '$lib/client/recipient-suggestions';
  import {
    MailboxController,
    createEmptyWorkspaceViewState,
    mergeMailboxPage,
    patchMailboxFlags,
    mergeMessageDelta,
    moveSelection,
    removeMessage,
    selectNextMessage,
    selectionCandidates,
    threadDetailMessages,
    workspaceViewStateFromSnapshot,
    type MailFilter,
    type MessageDelta,
    type WorkspaceSection
  } from '$lib/client/mailbox-controller';
  import { LatestRequest } from '$lib/client/latest-request';
  import { MessageFlagsController, ReadActivationController, takeReaderReturn } from '$lib/client/message-flags-controller';
  import { projectMailboxSelection } from '$lib/client/mailbox-selection';
  import {
    createSession,
    deleteMessage,
    deleteSession,
    emptyTrash,
    fetchDeliveryDetail,
    fetchDraftDetail,
    fetchInboundDetail,
    fetchMailboxPage,
    fetchMailboxMetrics,
    fetchWorkspaceMessage,
    fetchMessageBody,
    fetchTrash,
    fetchWorkspaceSession,
    permanentlyDeleteTrashItem,
    refreshDeliveryAttentionSummary,
    restoreTrashItem,
    retryDelivery,
    submitMessage,
    updateMessageFlags,
    updateProfile,
    mutateMailbox,
    setInboxCategory,
    fetchMailLabels,
    createMailLabel,
    renameMailLabel,
    deleteMailLabel,
    setMailMessageLabel,
    setManyMailMessageLabels,
    type DraftAttachmentResponse
  } from '$lib/client/workspace-api';
  import { isEditableShortcutTarget, WorkspaceShortcutController, type WorkspaceShortcutAction } from '$lib/client/workspace-shortcuts';
  import { ToastController, type ToastMessage, type ToastTone } from '$lib/client/toast-controller';
  import { TrashController } from '$lib/client/trash-controller';
  import { limitWorkspaceSearchQuery, readWorkspaceUrl, updateWorkspaceUrl as buildWorkspaceUrl, workspaceSearchScope, type WorkspaceUrlState } from '$lib/client/workspace-url-controller';
  import { WorkspaceSnapshotController } from '$lib/client/workspace-snapshot-controller';
  import { createWorkspaceSync, WORKSPACE_SESSION_ENDED_EVENT, type WorkspaceSyncController } from '$lib/client/workspace-sync';
  import { LOCALE_CHANGE_EVENT } from '$lib/client/locale-preferences';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import { formatNumber, translateCount } from '$lib/i18n';
  import {
    DEFAULT_LAYOUT_PREFERENCES,
    clampListWidth,
    layoutPreferenceRange,
    listWidthFromKeyboard,
    readLayoutPreferences,
    writeLayoutPreferences,
    type ReadingLayout,
    type DisplayDensity
  } from '$lib/client/layout-preferences';
  import {
    buildMailThreads,
    cloneMailbox,
    cloneProfile,
    createForwardComposeInput,
    createReplyAllComposeInput,
    createReplyComposeInput,
    hasDistinctReplyAllRecipients,
    selectInitialComposeSenderAddressId,
    serializeAddressList,
    type DeliveryDetail,
    type ComposeInput,
    type ComposeMode,
    type InboundMessageDetail,
    type LoginInput,
    type MailboxSection,
    type InboxCategoryFilter,
    type MailInboxCategory,
    type MailboxIdentityFilter,
    type MailboxMutationScope,
    type MailMessage,
    type MailAttachmentSummary,
    type MailUserLabel,
    type MailLabelMessageKind,
    type MailboxState,
    type MailboxPage,
    type MailThread,
    type MessagePatch,
    type TrashItem,
    type UserProfile,
    type WorkspaceMetrics,
    type WorkspaceSnapshot
  } from '$lib/domain/mail';

  type AppSection = WorkspaceSection;
  type ManagementNavigationGuard = (proceed: () => void) => boolean;

  type ComposeAutosaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
  type DraftConflictInfo = Pick<MailMessage, 'id' | 'sentAt'>;
  type WorkspaceBodyDetail = { body: string; attachments: NonNullable<ComposeInput['attachments']> };

  let { data }: { data: PageData } = $props();
  let aboutOpen = $state(false);
  let aboutRestoreFocusElement = $state<HTMLElement | null>(null);

  function openAbout(trigger: HTMLElement | null) {
    shortcuts.reset();
    aboutRestoreFocusElement = trigger;
    aboutOpen = true;
  }

  const i18n = useLocale();
  const { t } = i18n;
  const displayError = (error: unknown, fallback: string) =>
    formatApiError(error, t, fallback);
  const sameIdentityScope = (left: MailboxIdentityFilter | null | undefined, right: MailboxIdentityFilter | null | undefined) =>
    (left?.kind ?? null) === (right?.kind ?? null) && (left?.id ?? null) === (right?.id ?? null);
  const serverWorkspace = $derived(data.workspace);

  const runtimeLabel = $derived(
    data.runtimeState.state === 'ready'
      ? data.dbBound && data.bucketBound
        ? t('runtime.ready')
        : t('runtime.development')
      : data.runtimeState.state === 'unauthenticated'
        ? t('runtime.loginRequired')
        : t('runtime.unavailable')
  );

  let authenticated = $state(false);
  let workspaceAnnouncement = $state('');
  let authExpired = $state(false);
  let workspaceAuthGeneration = 0;
  let authRecoveryPending = $state(false);
  let authRecoveryError = $state('');
  let authRecoverySaveRequired = $state(false);
  let profile = $state<UserProfile>(cloneProfile());
  let mailbox = $state.raw<MailboxState>(cloneMailbox());
  let metrics = $state<WorkspaceMetrics>({ inboxCount: 0, archiveCount: 0, sentCount: 0, draftsCount: 0, trashCount: 0, unreadCount: 0, starredCount: 0,
    queuedCount: 0, delayedCount: 0, failedCount: 0, bouncedCount: 0, complainedCount: 0, staleDeliveryCount: 0 });
  let metricsIdentity = $state<MailboxIdentityFilter | null>(null);
  let mailboxRefreshing = $state(false);
  const metricsCache = new Map<string, { value: WorkspaceMetrics; updatedAt: number }>();
  const metricsRequest = new LatestRequest();
  const ownerMetricsRequest = new LatestRequest();
  let ownerMetrics = $state<WorkspaceMetrics | null>(null);
  const notifications = new DeliveryNotifications(() => {
    const change = { type: 'mailbox-refresh', delivery: true } as const;
    handleWorkspaceSync(change, false);
    workspaceSync?.publish(change);
  });
  const readActivation = new ReadActivationController();
  let readActivationRevision = $state(0);
  let readDocumentVisible = $state(false);
  let mailboxPages = $state.raw<Partial<Record<MailboxSection, MailboxPage>> | null>(null);
  let mailboxPageNumber = $state(1);
  let trashPageNumber = $state(1);
  let turningPageScope: string | null = null;
  let suppressedSelectionScope = $state<string | null>(null);
  const suppressDefaultSelection = $derived(suppressedSelectionScope !== null);
  let trashItems = $state<TrashItem[]>([]);
  let trashHasMore = $state(false);
  let trashLoading = $state(false);
  let trashLoaded = $state(false);
  let trashRefreshing = $state(false);
  let trashError = $state<'load' | 'page' | null>(null);
  let emptyTrashConfirmOpen = $state(false);
  let emptyTrashTrigger = $state<HTMLButtonElement>();
  let activeSection = $state<AppSection>('inbox');
  let userLabels = $state<MailUserLabel[]>([]);
  let activeLabelId = $state<string | null>(null);
  const activeSectionTitle = $derived(({
    inbox: t('shell.inbox'),
    starred: t('shell.starred'),
    label: userLabels.find((label) => label.id === activeLabelId)?.name ?? t('shell.labels'),
    sent: t('shell.sent'),
    drafts: t('shell.drafts'),
    archive: t('shell.archive'),
    trash: t('shell.trash'),
    profile: t('common.settings')
  } satisfies Record<AppSection, string>)[activeSection]);
  let labelEditorMode = $state<'create' | 'rename' | null>(null);
  let labelEditorName = $state('');
  let labelCreateTarget = $state<MailMessage | null>(null);
  let labelActionPending = $state(false);
  let labelEditorInterrupted = $state(false);
  let labelTargetMessage = $state<MailMessage | null>(null);
  let bulkLabelDialogOpen = $state(false);
  let bulkLabelId = $state('');
  let bulkLabelPending = $state(false);
  let bulkLabelReview = $state<{ scope: string; total: number; processed: number | null; requestId?: string } | null>(null);
  let deleteLabelConfirmOpen = $state(false);
  let managementView = $state<WorkspaceUrlState['managementView']>('settings');
  let managementNavigationGuard = $state<ManagementNavigationGuard | null>(null);
  type ProfilePaneComponent = (typeof import('$lib/components/mail/ProfilePane.svelte'))['default'];
  type MailIdentityManagerComponent = (typeof import('$lib/components/mail/MailIdentityManager.svelte'))['default'];
  let ProfilePane = $state<ProfilePaneComponent | null>(null);
  let MailIdentityManager = $state<MailIdentityManagerComponent | null>(null);
  let profilePaneLoading = $state(false);
  let mailIdentityManagerLoading = $state(false);
  let profilePaneLoadFailed = $state(false);
  let mailIdentityManagerLoadFailed = $state(false);
  const managementTitle = $derived(managementView === 'settings'
    ? t('common.settings')
    : managementView === 'domains' ? t('shell.domains') : t('shell.addresses'));
  let selectedMessageId = $state<string | null>(null);
  let deepLinkedMessage = $state<MailMessage | null>(null);
  let focusDiagnostics = $state(false);
  let notificationMessageToFocus = $state<string | null>(null);
  let deepLinkedRefreshError = $state<string | null>(null);
  const deepLinkedFlagRevisions = new Map<string, { read: number; starred: number }>();
  let selectedMessageIds = $state<string[]>([]);
  let bulkThreadScope = $state<'selected' | 'filtered' | 'owner'>('selected');
  let expandedSelection = $state('');
  let bulkSelectInput = $state<HTMLInputElement>();
  let searchQuery = $state('');
  let mailFilter = $state<MailFilter>('all');
  let inboxCategory = $state<InboxCategoryFilter>('all');
  let compactCategories = $state(false);
  let categoryPending = $state(false);
  const inboxCategories = mailInboxCategories;
  let mailIdentityFilter = $state<MailboxIdentityFilter | null>(null);
  let mailIdentityOptions = $state<WorkspaceSnapshot['mailIdentityOptions']>({ domains: [], addresses: [] });
  let mobileDetailOpen = $state(false);
  let singleKeyShortcuts = $state(true);
  let shortcutReturnFocus = $state<HTMLElement | null>(null);
  let searchHistoryRevision = $state(0);
  let readerOpen = $state(false);
  let sidebarCollapsed = $state(false);
  let navigationOpen = $state(false);
  const desktopWorkspace = new MediaQuery('not all and (max-width: 900px)');
  const wideWorkspace = new MediaQuery('(min-width: 1200px)');
  const rail = $derived(desktopWorkspace.current && !wideWorkspace.current);
  const collapsed = $derived(rail || sidebarCollapsed);
  let listWidth = $state(DEFAULT_LAYOUT_PREFERENCES.listWidth);
  let workspaceElement = $state<HTMLElement>();
  let workspaceWidth = $state(Number.POSITIVE_INFINITY);
  const mobileTopbar = $derived(!desktopWorkspace.current);
  let density = $state<DisplayDensity>('comfortable');
  let readingLayout = $state<ReadingLayout>('list');
  const effectiveListWidthRange = $derived(layoutPreferenceRange(workspaceWidth, rail));
  const desktopSplitReader = $derived(readingLayout === 'split' && desktopWorkspace.current && effectiveListWidthRange.fits);
  const messageReaderVisible = $derived(readerOpen || mobileDetailOpen || desktopSplitReader);
  let retainedSplitMessageId = $state<string | null>(null);
  let bodyViewByMessage = $state<Record<string, 'text' | 'html'>>({});
  let unsafeHtmlMessageId = $state<string | null>(null);
  let shortcutHelpOpen = $state(false);
  let composeOpen = $state(false);
  type ComposeModalComponent = (typeof import('$lib/components/mail/ComposeModal.svelte'))['default'];
  let ComposeModal = $state<ComposeModalComponent | null>(null);
  let composeModuleLoading = $state(false);
  let handledComposeAction = $state<string | null>(null);
  let composeMode = $state<ComposeMode>('new');
  let composeInitialInput = $state<ComposeInput | null>(null);
  let composeDraftId = $state<string | undefined>(undefined);
  let composeSubmissionId = $state<string | undefined>(undefined);
  let composeLiveInput = $state<ComposeInput | null>(null);
  let composeTouched = $state(false);
  let composeAutosavePending = $state(false);
  let composeManualPending = $state(false);
  let draftResolution = 0;
  let composeAttachmentsBusy = $state(false);
  let composeClosePending = $state(false);
  let composeAutosaveStatus = $state<ComposeAutosaveStatus>('idle');
  let composeAutosaveMessage = $state(t('compose.autosaveIdle'));
  let composeLastSavedSignature = $state('');
  let composeWriteMode=$state.raw<WebSendMode|null>(null);
  // The editor's exact last saved typed readback. Local unsaved text is a
  // separate value; a file edit must never adopt a different client's draft.
  let composeTypedSnapshot=$state.raw<WebTypedDraft|null>(null);
  let typedDraftProofs=$state.raw<WebTypedDraftProof[]>([]);
  let typedDraftStorageUnavailable=$state(false);
  let typedDraftLookupBusy=$state(false);
  let typedInactive=$state.raw<Extract<WebTypedDraftResult,{kind:'committed-inactive'}>|null>(null);
  let typedEditorProof=$state.raw<TypedEditorAttempt|null>(null);
  let replyAuthority=$state.raw<WebVerifiedReply|undefined>(undefined);
  let replyChoice=$state.raw<WebReplyChoice|null>(null);
  let replyPreview=$state.raw<WebReplyPreview|null>(null);
  let replyRecovery=$state.raw<ReplyCreateProof|null>(null);
  let replyInactive=$state.raw<Extract<ReplyCreateResult,{kind:'committed-inactive'}>|null>(null);
  let replyProofs=$state.raw<ReplyCreateProof[]>([]);
  let replyStorageUnavailable=$state(false);
  let replyBusy=$state(false);
  let replyOriginUrl='';
  let replyError=$state('');
  let forwardPreview=$state.raw<WebForwardPreview|null>(null);
  let forwardBusy=$state(false);
  let forwardTask=0;
  let forwardOriginUrl='';
  let forwardPreviewFiles=$state.raw<MailAttachmentSummary[]>([]);
  // Directly observed create only. Never reconstructed from a Drafts row,
  // local proof or historical receipt. The URL and editor generation pin
  // ensure a reader change or authentication transition retires this grant.
  type ForwardFileSession=Readonly<{binding:WebForwardBinding;editorId:string;generation:number;url:string;files:MailAttachmentSummary[]}>;
  let forwardFileSession=$state.raw<ForwardFileSession|null>(null);
  let forwardFileChoice=$state.raw<WebForwardFileChoice|null>(null);
  let forwardCopyBusy=$state(false);
  let forwardCopiedIds=$state.raw<string[]>([]);
  let failedRecoverySelection=$state.raw<WebFailedFileRecovery|null>(null);
  let failedRecoveryPending=$state.raw<WebTypedDraftProof|null>(null);
  let failedRecoveryChoice=$state<string|null>(null);
  let failedRecoveryBusy=$state(false);
  let failedRecoveryError=$state('');
  let failedRecoveryTask=0,failedRecoveryGeneration=0,failedRecoveryUrl='';
  const failedPanelOpen=$derived(!!failedRecoverySelection||!!failedRecoveryPending);

  let realReview = $state.raw<WebRealReview|null>(null);
  let realResult = $state.raw<WebSendResult|null>(null);
  let realProofs = $state.raw<WebLookupProof[]>([]);
  let realOwner = $state<string|null>(null);
  let realReviewPending = $state(false);
  let realSaveUncertain = $state(false);
  let realStorageUnavailable = $state(false);
  const realDraftLocked = $derived(!!composeDraftId && realProofs.some(p=>p.draftId===composeDraftId));
  const typedEditorPending=$derived(composeOpen?typedDraftProofs.find(p=>p.draftId===null||p.draftId===composeDraftId):undefined);
  const typedDraftLocked=$derived(!!typedEditorPending);
  const realComposerLocked = $derived(realReviewPending || !!realReview || realDraftLocked || typedDraftLocked || realSaveUncertain || forwardCopyBusy);
  let draftConflict = $state<DraftConflictInfo | null>(null);
  let draftConflictLocalEditedAt = $state<string | null>(null);
  let inboundDetails = $state<Record<string, InboundMessageDetail>>({});
  let deliveryDetails = $state<Record<string, DeliveryDetail>>({});
  let inboundDetailErrors = $state<Record<string, string>>({});
  let deliveryDetailErrors = $state<Record<string, string>>({});
  let manualDeliveryRefreshPending = $state(false);
  const manualDeliveryRefreshRequest = new LatestRequest();
  let inboundDetailPendingId = $state<string | null>(null);
  let deliveryDetailPendingId = $state<string | null>(null);
  let workspaceBodies = $state<Record<string, WorkspaceBodyDetail>>({});
  let workspaceBodyErrors = $state<Record<string, string>>({});
  let workspaceBodyPendingId = $state<string | null>(null);
  let toastMessages = $state<ToastMessage[]>([]);
  let sendAnnouncement = $state('');
  let loginError = $state('');
  let profileStatus = $state('');
  let pending = $state(false);
  let archivingRow = $state(false);
  let mailboxLoading = $state(false);
  let mailboxError = $state<'load' | 'page' | 'search' | null>(null);
  let mailboxLoadingMore = $state(false);
  let mailboxRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let workspaceSync: WorkspaceSyncController | null = null;
  let authSessionSync: ReturnType<typeof createAuthSessionChannel> | null = null;
  let authRecoveryPromise: Promise<boolean> | null = null;
  let composeSavePromise: Promise<void> | null = null;
  const composeAutosave = new ComposeAutosaveController();
  const effectiveListWidth = $derived(clampListWidth(listWidth, effectiveListWidthRange));
  let stopListResize: (() => void) | null = null;
  const inboundDetailCache = new DetailCacheController<InboundMessageDetail>(t('mail.inboundDetailFailed'), (snapshot) => {
    inboundDetails = snapshot.values;
    inboundDetailErrors = snapshot.errors;
    inboundDetailPendingId = snapshot.pendingId;
  }, { formatError: displayError });
  const deliveryDetailCache = new DetailCacheController<DeliveryDetail>(t('mail.deliveryDetailFailed'), (snapshot) => {
    deliveryDetails = snapshot.values;
    deliveryDetailErrors = snapshot.errors;
    deliveryDetailPendingId = snapshot.pendingId;
  }, { formatError: displayError });
  const workspaceBodyCache = new DetailCacheController<WorkspaceBodyDetail>(t('mail.bodyLoadFailed'), (snapshot) => {
    workspaceBodies = snapshot.values;
    workspaceBodyErrors = snapshot.errors;
    workspaceBodyPendingId = snapshot.pendingId;
  }, { formatError: displayError });
  const shortcuts = new WorkspaceShortcutController();
  const labelRequest = new LatestRequest();
  const labelActionRequest = new LatestRequest();
  const bulkLabelRequest = new LatestRequest();

  // Cancel local requests and continuations; server writes may already be committed.
  function cancelLabelActions() {
    labelActionRequest.cancel();
    bulkLabelRequest.cancel();
    bulkLabelReview = null;
    labelActionPending = false;
    bulkLabelPending = false;
  }

  function cancelManualDeliveryRefresh() {
    manualDeliveryRefreshRequest.cancel();
    manualDeliveryRefreshPending = false;
  }

  function replySource(message: MailMessage): MailMessage {
    if (message.source === 'workspace') return message;
    const detail = inboundDetails[message.id];
    if (!detail) return message;
    return {
      ...message,
      recipientAddressId: detail.recipientAddressId ?? message.recipientAddressId,
      toAddresses: detail.toAddresses.length ? detail.toAddresses : message.toAddresses,
      ccAddresses: detail.ccAddresses.length ? detail.ccAddresses : message.ccAddresses
    };
  }
  const toastController = new ToastController((messages) => (toastMessages = messages));
  const workspaceSnapshotController = new WorkspaceSnapshotController();
  const targetMessageRequest = new LatestRequest();
  let targetMessageRevision = $state(0);
  const syncMessageRequest = new LatestRequest();
  const draftOpenRequest = new LatestRequest();
  const trashController = new TrashController(fetchTrash, {
    onResult: (result, pageNumber) => {
      if (activeSection === 'trash') reconcileSplitSelectionScope();
      trashPageNumber = pageNumber;
      trashItems = result.items;
      trashHasMore = result.hasMore;
      trashLoaded = true;
      trashError = null;
      acceptMetrics(result.metrics, null);
      if (activeSection === 'trash' && (!selectedMessageId || !result.items.some((item) => item.id === selectedMessageId))) {
        selectedMessageId = isTurningCurrentPage() ? null : result.items[0]?.id ?? null;
      }
    },
    onLoading: (loading) => {
      trashLoading = loading;
      // A refresh of a cached first page is pending without a blocking load.
      trashRefreshing = !loading && trashController.isPending;
      if (loading || trashRefreshing) trashError = null;
    },
    onError: () => {
      trashLoaded = true;
      trashError = isTurningCurrentPage() ? 'page' : 'load';
    }
  });

  const notify = (message: string, tone: ToastTone = 'info', options: {
    requestId?: string;
    persistent?: boolean;
    timeoutMs?: number;
    action?: { label: string; run: () => void | Promise<void> };
  } = {}) => {
    const push = () => toastController.push({ tone, message, ...options });
    if (tone !== 'error' || options.action || !untrack(() => $activeOverlay)) return push();

    // A confirmation may close as soon as its awaited callback settles.
    // Let that teardown finish before choosing a single live destination.
    const generation = workspaceAuthGeneration;
    setTimeout(() => {
      if (generation === workspaceAuthGeneration && !showOverlayError(message)) push();
    }, 0);
  };

  setOverlayFeedback(overlayFeedback);

  function revealFeedback(element: HTMLElement) {
    const panel = element.closest<HTMLElement>('[role="dialog"]');
    if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'nearest' });
  }

  const notifyError = (error: unknown, fallback: string) => {
    if (authExpired || isClientAuthExpired()) return;
    notify(
      displayError(error, fallback),
      'error',
      { requestId: error instanceof ClientApiError ? error.requestId : undefined }
    );
  };

  function enterAuthExpired(source: AuthExpirySource) {
    if (authExpired) return;
    authExpired = true;
    notifications.reset();
    cancelManualDeliveryRefresh();
    ownerMetricsRequest.cancel();
    workspaceAuthGeneration += 1;
    shortcuts.reset();
    if (labelEditorMode && labelActionPending) labelEditorInterrupted = true;
    authRecoveryError = '';
    const composeInput = composeLiveInput ? withCurrentComposePersistence(composeLiveInput) : null;
    const hasUnsavedCompose = Boolean(
      composeOpen && composeTouched && composeInput && hasComposeContent(composeInput) &&
      serializeComposeInput(composeInput) !== composeLastSavedSignature
    );
    if (hasUnsavedCompose) {
      authRecoverySaveRequired = true;
      composeAutosaveStatus = 'error';
      composeAutosaveMessage = t('compose.authExpiredDraftPreserved');
    }
    clearComposeAutosaveTimer();
    composeAutosave.reset();
    composeManualPending = false;
    composeAutosavePending = false;
    composeClosePending = false;
    clearMailboxRefreshTimer();
    mailboxController.reset();
    flagController.reset();
    readActivation.reset();
    metricsRequest.cancel();
    metricsCache.clear();
    labelRequest.cancel();
    cancelLabelActions();
    // Reopen server-backed choices after recovery; keep typed editor text intact.
    labelTargetMessage = null;
    bulkLabelDialogOpen = false;
    deleteLabelConfirmOpen = false;
    trashController.reset();
    targetMessageRequest.cancel();
    syncMessageRequest.cancel();
    readerCheckScope = null;
    deepLinkedRefreshError = null;
    draftOpenRequest.cancel();
    inboundDetailCache.cancel();
    deliveryDetailCache.cancel();
    workspaceBodyCache.cancel();
    if (source !== 'other-tab') authSessionSync?.publish({ type: 'expired' });
  }

  // SvelteKit shallow pushState changes history/page.state, not page.url.
  // Track the visible browser URL so list filters and Back/Forward share one source.
  let browserWorkspaceUrl = $state<string | null>(null);
  let recordWorkspaceHistory: (() => void) | null = null;
  let managementHistoryTransition: 'undo' | 'replay' | null = null;
  // Kit 3 stores both indices in its history metadata; shallow entries still
  // bypass beforeNavigate, so the dirty-form guard needs their exact delta.
  const readSvelteKitHistoryMetadata = (state: unknown) => {
    const value = state && typeof state === 'object'
      ? (state as Record<string, unknown>)['sveltekit:metadata'] : null;
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  };
  const readSvelteKitHistoryIndex = (state: unknown) => {
    const value = readSvelteKitHistoryMetadata(state)?.historyIndex;
    return typeof value === 'number' ? value : null;
  };
  const readSvelteKitNavigationIndex = (state: unknown) => {
    const value = readSvelteKitHistoryMetadata(state)?.navigationIndex;
    return typeof value === 'number' ? value : null;
  };
  const currentWorkspaceUrl = $derived(browserWorkspaceUrl ? new URL(browserWorkspaceUrl) : new URL(page.url.href));
  const urlState = $derived(readWorkspaceUrl(currentWorkspaceUrl));
  function managementUrlLeavesCurrentView(nextUrl: URL) {
    if (!managementNavigationGuard || activeSection !== 'profile' || managementView === 'settings') return false;
    const currentState = readWorkspaceUrl(currentWorkspaceUrl);
    const nextState = readWorkspaceUrl(nextUrl);
    return nextState.section !== 'profile' ||
      nextState.managementView !== managementView ||
      (managementView === 'addresses' && nextState.managementDomainId !== currentState.managementDomainId);
  }

  beforeNavigate((navigation) => {
    if (
      managementHistoryTransition !== null ||
      navigation.type !== 'popstate' ||
      !navigation.to ||
      !managementUrlLeavesCurrentView(navigation.to.url)
    ) return;

    const delta = navigation.delta;
    const replay = () => {
      if (!delta) return;
      managementHistoryTransition = 'replay';
      window.history.go(delta);
    };
    // A clean guard returns true and lets this popstate continue. A dirty or
    // busy guard returns false, cancels it, and may call replay after consent.
    if (managementNavigationGuard?.(replay) === false) navigation.cancel();
  });

  function acceptHistoryUrl() {
    shortcuts.reset();
    if (location.href !== currentWorkspaceUrl.href) draftOpenRequest.cancel();
    // An accepted history entry can change q without changing identity or
    // folder. Retire the native preedit before a late compositionend can
    // overwrite the restored entry. Ordinary typing never takes this path.
    if (searchComposing && location.href !== currentWorkspaceUrl.href) searchHistoryRevision++;
    browserWorkspaceUrl = location.href;
  }

  afterNavigate((navigation) => {
    managementHistoryTransition = null;
    if (navigation.type === 'popstate') acceptHistoryUrl();
    else browserWorkspaceUrl = window.location.href;
    recordWorkspaceHistory?.();
    const visibleUrl = new URL(window.location.href);
    const visibleState = readWorkspaceUrl(visibleUrl);
    // Only a user-followed full link is another explicit opening. Shallow
    // system URL reconciliation and browser history restoration are not.
    if (navigation.type === 'link' && authenticated && !authExpired) {
      const resuming = navigation.from?.route.id === '/messages/[id]' && navigation.from.params?.id === visibleState.messageId;
      armLinkedRead(visibleState, resuming);
    }
    if (visibleState.section === 'profile' && visibleState.managementView === 'settings' && (visibleUrl.hash.startsWith('#settings-') || visibleUrl.searchParams.has('tab') && visibleUrl.searchParams.get('tab') !== visibleState.settingsTab)) {
      queueMicrotask(() => {
        if (window.location.href !== visibleUrl.href) return;
        const normalized = buildWorkspaceUrl(visibleUrl, { settingsTab: visibleState.settingsTab });
        replaceState(normalized, page.state);
        browserWorkspaceUrl = normalized.href;
        recordWorkspaceHistory?.();
      });
    }
    if (visibleState.section === 'profile' && visibleState.managementView === 'addresses' && visibleUrl.searchParams.has('domain') && !visibleState.managementDomainId) {
      // Initial afterNavigate runs before Kit enables replaceState. Normalize
      // only this accepted URL after initialization, without adding history.
      queueMicrotask(() => {
        if (window.location.href !== visibleUrl.href) return;
        const normalized = buildWorkspaceUrl(visibleUrl, { managementDomainId: null });
        replaceState(normalized, page.state);
        browserWorkspaceUrl = normalized.href;
        recordWorkspaceHistory?.();
      });
    }
  });
  const urlSection = $derived(urlState.section);
  const urlManagementView = $derived(urlState.managementView);
  const urlManagementDomainId = $derived(urlState.managementDomainId);
  const urlQuery = $derived(urlState.query);
  const searchScope = $derived(workspaceSearchScope(urlQuery));
  const urlFilter = $derived(urlState.filter);
  const urlCategory = $derived(urlState.category);
  const urlIdentityFilter = $derived(urlState.identityFilter);
  const urlMessageId = $derived(urlState.messageId);
  const urlLabelId = $derived(urlState.labelId);
  const mailboxViewScope = $derived(JSON.stringify([activeSection, inboxCategory, urlQuery.trim(),
    mailFilter, identityKey(mailIdentityFilter), activeLabelId]));
  const readUrlScope = (state: WorkspaceUrlState) => JSON.stringify([state.section, state.category,
    state.query.trim(), state.filter, identityKey(state.identityFilter), state.labelId]);
  const readScope = (state: WorkspaceUrlState, number: number) => JSON.stringify([readUrlScope(state), number]);

  function armLinkedRead(state: WorkspaceUrlState, resume = false) {
    if (!state.messageId || state.section === 'profile' || state.section === 'trash' ||
        workspaceSearchScope(state.query) !== 'mail') return;
    readActivation.open({ id: state.messageId, generation: workspaceAuthGeneration, scope: readScope(state, 1), link: true });
    if (resume) readActivation.suppress(state.messageId);
    readActivationRevision++;
  }

  function armMessageRead(message: MailMessage) {
    if (!authenticated || authExpired || readingTrash || pagingDisabled || isTurningCurrentPage() || activeSection === 'profile') return;
    readActivation.open({ id: message.id, source: message.source, folder: message.folder,
      generation: workspaceAuthGeneration, scope: readScope(urlState, mailboxPageNumber) });
    readActivationRevision++;
  }
  const isTurningCurrentPage = () => turningPageScope === mailboxViewScope;
  const displayedMailboxPage = $derived(activeSection === 'profile' || activeSection === 'trash' ? undefined : mailboxPages?.[activeSection]);
  // Only the validated query on the displayed page determines the state of
  // search results. The search input can already contain the next query.
  const readingTrash = $derived(activeSection === 'trash' ||
    workspaceSearchScope(displayedMailboxPage?.query ?? '') === 'trash');
  // A cancelled or failed navigation can leave the last page in memory.
  // Only expose it to rows, keyboard navigation and bulk controls in its own scope.
  const pagingDisabled = $derived(activeSection !== 'trash' && (searchScope === 'invalid' || !matchesActiveMailboxScope(displayedMailboxPage)));
  const listRefreshing = $derived(activeSection === 'trash' ? trashRefreshing : mailboxRefreshing);
  const listLoading = $derived(activeSection === 'trash'
    ? trashLoading && (!trashLoaded || !trashItems.length)
    : mailboxLoading || (pagingDisabled && !mailboxError));
  // Trash and Settings do not accept q. Retire an unfinished native edit
  // when the search scope changes, without remounting on each keystroke.
  const mailSearch = $derived(activeSection === 'trash' || activeSection === 'profile' ? null : {
    scope: JSON.stringify([activeSection, identityKey(mailIdentityFilter), activeLabelId, inboxCategory, mailFilter, searchHistoryRevision]),
    shortcutsEnabled: singleKeyShortcuts,
    query: searchQuery,
    busy: Boolean(searchQuery.trim()) && (listLoading || listRefreshing),
    disabled: authExpired || (pending && !archivingRow),
    invalid: mailboxError === 'search' && searchScope === 'invalid',
    onQueryChange: handleSearchQueryChange,
    onCompositionChange: handleSearchComposition
  });
  // Summarize the accepted page, never a pending keystroke or a different
  // identity. A page length is not the total of a paginated mailbox.
  const scopedResults = $derived(Boolean(displayedMailboxPage?.query) ||
    mailFilter !== 'all' || (activeSection === 'inbox' && inboxCategory !== 'all'));
  const listCount = $derived.by(() => {
    if (activeSection === 'profile' || pagingDisabled) return null;
    if (activeSection === 'trash') {
      return trashLoaded && !trashError && mailFilter === 'all' && !metricsIdentity ? metrics.trashCount : null;
    }
    if (scopedResults || activeSection === 'label') return displayedMailboxPage?.searchTotal ?? null;
    if (!sameIdentityScope(metricsIdentity, mailIdentityFilter)) return null;
    return metrics[`${activeSection}Count`];
  });
  const listUnread = $derived(listCount !== null && activeSection === 'inbox' && !scopedResults
    ? metrics.unreadCount : 0);

  $effect(() => {
    activeSection = urlSection;
    activeLabelId = urlLabelId;
    managementView = urlManagementView;
    searchQuery = urlQuery;
    mailFilter = urlFilter;
    inboxCategory = urlCategory;
    mailIdentityFilter = urlIdentityFilter;
    selectedMessageId = urlMessageId;
    selectedMessageIds = [];
    mobileDetailOpen = Boolean(urlMessageId);
  });

  $effect(() => {
    const section = urlSection;
    const query = urlQuery;
    const invalid = searchScope === 'invalid';
    const filter = urlFilter;
    const identity = urlIdentityFilter;
    const label = urlLabelId;
    const category = urlCategory;
    if (!authenticated || authExpired) return;
    untrack(() => {
      clearMailboxRefreshTimer();
      dismissRefreshNotice();
      if (section === 'profile' || section === 'trash') { mailboxController.cancel(); return; }
      mailboxError = null;
      if (invalid) {
        mailboxController.cancel();
        // Use the normal IME-aware delay so a half-typed operator does not
        // produce a request or an announcement between keystrokes.
        debounceSearch(() => { mailboxError = 'search'; });
        return;
      }
      const navigate = () => { void mailboxController.navigate(section, query, filter, identity, label, category); };
      if (mailboxPages?.[section]?.query !== query && query.trim()) {
        mailboxController.cancel();
        debounceSearch(navigate);
      } else navigate();
    });
  });

  $effect(() => {
    const identity = mailIdentityFilter;
    if (authenticated && !authExpired) untrack(() => { void refreshMetrics(identity); });
  });

  $effect(() => {
    if (authenticated && !authExpired) untrack(() => notifications.start());
  });

  const viewingDiagnostics = $derived(activeSection === 'profile' &&
    managementView === 'settings' && urlState.settingsTab === 'diagnostics');

  $effect(() => {
    if (authenticated && !authExpired && viewingDiagnostics) {
      untrack(() => void refreshOwnerMetrics());
    }
  });

  $effect(() => {
    if (focusDiagnostics && ProfilePane && viewingDiagnostics) {
      focusDiagnostics = false;
      void tick().then(() => document.getElementById('settings-tab-diagnostics')?.focus({ preventScroll: true }));
    }
  });

  $effect(() => {
    if (!authenticated || activeSection !== 'profile') return;
    if (managementView === 'settings') void loadProfilePane();
    else void loadMailIdentityManager();
  });

  async function loadProfilePane() {
    if (ProfilePane || profilePaneLoading || profilePaneLoadFailed) return;
    profilePaneLoading = true;
    try {
      ProfilePane = (await import('$lib/components/mail/ProfilePane.svelte')).default;
    } catch {
      profilePaneLoadFailed = true;
    } finally {
      profilePaneLoading = false;
    }
  }

  async function loadMailIdentityManager() {
    if (MailIdentityManager || mailIdentityManagerLoading || mailIdentityManagerLoadFailed) return;
    mailIdentityManagerLoading = true;
    try {
      MailIdentityManager = (await import('$lib/components/mail/MailIdentityManager.svelte')).default;
    } catch {
      mailIdentityManagerLoadFailed = true;
    } finally {
      mailIdentityManagerLoading = false;
    }
  }

  $effect(() => {
    const workspace = serverWorkspace;
    if (workspace) {
      const decision = workspaceSnapshotController.accept(data.snapshotIdentity, workspace.profile.email);
      if (!decision.apply) return;
      untrack(() => {
        applyWorkspaceSnapshot(workspace, {
          section: urlSection,
          preferredMessageId: urlMessageId,
          resetUserScoped: decision.resetUserScoped
        });
        if (decision.announceRestore) {
          workspaceAnnouncement = t('notify.workspaceRestored');
        }
      });
    }
  });

  // The active endpoint determines the entity, not the current list filter.
  // Older links may open mail outside the displayed category or cursor.
  function matchesReaderTarget(message: MailMessage | null, id: string, draft: boolean) {
    if (!message || message.id !== id || typeof message.subject !== 'string' ||
        typeof message.read !== 'boolean' || typeof message.starred !== 'boolean' ||
        !sameIdentityScope(urlIdentityFilter, mailIdentityFilter) || !messageMatchesIdentity(message)) return false;
    const kind = draft ? 'draft' : isInboundMessageId(id) ? 'inbound' : 'message';
    if (message.entityKind !== undefined && message.entityKind !== kind) return false;
    if (kind === 'draft') return message.source === 'workspace' && message.folder === 'drafts';
    if (kind === 'inbound') return message.source === 'inbound' && message.folder === 'inbox';
    return message.source === 'workspace' && (message.folder === 'inbox' || message.folder === 'sent');
  }

  // Mixed lists can contain an explicitly selected draft. Only the current
  // scoped row can establish that exception, never a retained draft alone.
  function targetsDraft(id: string) {
    return activeSection === 'drafts' || ((activeSection === 'label' || activeSection === 'starred') &&
      !pagingDisabled && displayedMailboxPage?.messages.some(row => row.id === id && row.folder === 'drafts') === true);
  }

  $effect(() => {
    void targetMessageRevision;
    const targetId = urlMessageId;
    const scope = mailboxViewScope;
    const generation = workspaceAuthGeneration;
    const section = activeSection;
    if (
      !authenticated ||
      authExpired ||
      !targetId || section !== urlSection || !sameIdentityScope(urlIdentityFilter, mailIdentityFilter) ||
      searchScope !== 'mail' ||
      section === 'profile' ||
      section === 'trash' ||
      (section !== 'inbox' && section !== 'archive' && section !== 'sent' && section !== 'drafts' &&
        section !== 'starred' && section !== 'label')
    ) return;
    const currentMessages = section === 'archive'
      ? mailboxPages?.archive?.messages ?? []
      : section === 'inbox' ? mailbox.inbox
        : section === 'sent' ? mailbox.sent
        : section === 'drafts' ? mailbox.drafts
        : mailboxPages?.[section]?.messages ?? [];
    const draft = targetsDraft(targetId);
    const row = !pagingDisabled && currentMessages.find(message => message.id === targetId);
    const retained = deepLinkedMessage;
    if (retained?.id === targetId && (!matchesReaderTarget(retained, targetId, draft) ||
        (row && readerKey(row) !== readerKey(retained)))) {
      // Drop the previous opening and its typed content before resolving this URL again.
      untrack(() => {
        clearRetainedMessage(targetId);
        if (retained.source === 'inbound') inboundDetailCache.invalidate(targetId);
        else {
          workspaceBodyCache.invalidate(bodyCacheKey(retained, false));
          if (retained.folder === 'sent') deliveryDetailCache.invalidate(targetId);
        }
      });
      return;
    }
    if (row) {
      // A conflicting typed row is not permission to try a different endpoint.
      if (!matchesReaderTarget(row, targetId, draft)) untrack(() => notify(t('notify.targetMessageFailed'), 'error'));
      return;
    }
    if (retained?.id === targetId) return;

    const request = targetMessageRequest.begin();
    void (async () => {
      try {
        const result = draft
          ? await fetchDraftDetail(targetId, request.signal, { activeOnly: true })
          : await fetchWorkspaceMessage(targetId, request.signal);
        if (!request.isCurrent() || urlMessageId !== targetId || activeSection !== section ||
            scope !== mailboxViewScope || generation !== workspaceAuthGeneration || authExpired) return;
        if (!matchesReaderTarget(result.message, targetId, draft)) {
          notify(t('notify.targetMessageFailed'), 'error');
          return;
        }
        // An explicit older-message link is independent of the current page cursor.
        // Keep the category, search and identity scope rather than injecting a row.
        deepLinkedMessage = result.message;
        selectedMessageId = targetId;
        mobileDetailOpen = true;
      } catch (error) {
        if (request.signal.aborted || !request.isCurrent() || scope !== mailboxViewScope ||
            generation !== workspaceAuthGeneration || authExpired || urlMessageId !== targetId) return;
        if (error instanceof ClientApiError && error.status === 404 &&
            error.code === (draft ? 'DRAFT_NOT_FOUND' : 'MESSAGE_NOT_FOUND')) {
          suppressedSelectionScope = mailboxViewScope;
          selectedMessageId = null;
          mobileDetailOpen = false;
          updateWorkspaceUrl({ messageId: null }, true);
          notify(t('notify.messageUnavailable'), 'error');
          return;
        }
        notifyError(error, t('notify.targetMessageFailed'));
      }
    })();

    return () => targetMessageRequest.cancel();
  });

  const attentionCounts = $derived(navigationCounts(metrics, metricsIdentity, mailIdentityFilter));
  const recipientSuggestions = $derived(deriveRecipientSuggestions(
    [...mailbox.inbox, ...mailbox.sent],
    mailIdentityOptions.addresses.map((address) => address.email)
  ));
  const activeMessages = $derived(
    activeSection === 'trash'
      ? trashItems.map((item) => item.message)
      : activeSection === 'drafts'
      ? mailbox.drafts
      : activeSection === 'archive' || activeSection === 'starred' || activeSection === 'label'
        ? mailboxPages?.[activeSection]?.messages ?? []
        : []
  );
  const activeThreads = $derived(
    activeSection === 'inbox' || activeSection === 'sent'
      ? buildMailThreads(activeSection === 'inbox' ? { ...mailbox, sent: [] } : { ...mailbox, inbox: [] }, activeSection)
      : activeSection === 'archive'
        ? buildMailThreads({ ...mailbox, inbox: activeMessages, sent: [] }, 'inbox')
        : []
  );
  const activeAttentionPage = $derived(activeSection === 'sent' && mailFilter === 'attention' &&
    matchesActiveMailboxScope(mailboxPages?.sent));
  const visibleMessages = $derived.by(() =>
    pagingDisabled ? [] : activeMessages.filter((message) => {
      const matchesFilter =
        mailFilter === 'all' || activeAttentionPage ||
        (mailFilter === 'unread' && !message.read) ||
        (mailFilter === 'starred' && message.starred);
      return matchesFilter;
    })
  );
  const visibleThreads = $derived.by(() =>
    pagingDisabled ? [] : activeThreads.filter((thread) => {
      const matchesFilter =
        mailFilter === 'all' || activeAttentionPage ||
        (mailFilter === 'unread' && thread.unreadCount > 0) ||
        (mailFilter === 'starred' && thread.messages.some((message) => message.starred));
      return matchesFilter;
    })
  );
  const scopeName = $derived((mailIdentityFilter?.kind === 'domain'
    ? mailIdentityOptions.domains.find((item) => item.id === mailIdentityFilter?.id)?.domainName
    : mailIdentityOptions.addresses.find((item) => item.id === mailIdentityFilter?.id)?.email) ?? (mailIdentityFilter ? t('mail.identityFilter') : t('mail.allIdentities')));

  const selectedMessageIdSet = $derived(new Set(selectedMessageIds));
  const bulkSelection = $derived(activeSection === 'drafts' || activeSection === 'trash' || activeSection === 'profile'
    ? { ids: [], selected: [] }
    : projectMailboxSelection(visibleThreads, visibleMessages, selectedMessageIdSet));
  const bulkSelectableIds = $derived(bulkSelection.ids);
  const bulkSelectedMessages = $derived(bulkSelection.selected);
  const bulkLabelScope = $derived(JSON.stringify([mailboxViewScope, searchQuery, mailboxPageNumber]));
  const bulkBusy = $derived(pending || bulkLabelPending || categoryPending || isTurningCurrentPage());
  const bulkHasDraftSelection = $derived(bulkSelectedMessages.some((message) => message.folder === 'drafts'));
  const bulkCanMutateMessages = $derived(bulkSelectedMessages.length > 0 && !bulkHasDraftSelection);
  const bulkInboxOnly = $derived(bulkCanMutateMessages && bulkSelectedMessages.every((message) => message.folder === 'inbox'));
  const bulkHasUnarchivedInbox = $derived(bulkInboxOnly && bulkSelectedMessages.some((message) => !message.archivedAt));
  const bulkHasArchivedInbox = $derived(bulkInboxOnly && bulkSelectedMessages.some((message) => Boolean(message.archivedAt)));
  const bulkSelectedVisibleCount = $derived(bulkSelectedMessages.length);
  const bulkSelectedThreadCount = $derived(visibleThreads.filter((thread) =>
    Boolean(thread.sectionLatestMessage.threadKey) && selectedMessageIdSet.has(thread.sectionLatestMessage.id)
  ).length);
  const bulkAllSelected = $derived(bulkSelectableIds.length > 0 && bulkSelectedVisibleCount === bulkSelectableIds.length);
  const bulkSomeSelected = $derived(bulkSelectedVisibleCount > 0 && !bulkAllSelected);

  $effect(() => {
    if (bulkSelectInput) bulkSelectInput.indeterminate = bulkSomeSelected;
  });

  // Bind expansion to each checked row's thread, including unthreaded rows.
  // Sorting by ID permits a harmless reorder without changing the target set.
  function bulkActionKey(scope: MailboxMutationScope['threadScope']) {
    const targets = bulkSelectedMessages
      .map(({ id, threadKey }) => JSON.stringify([id, scope === 'selected' ? null : threadKey]))
      .sort();
    return JSON.stringify([mailboxViewScope, searchQuery, mailboxPageNumber, scope, targets]);
  }

  function chooseBulkScope(value: string) {
    bulkThreadScope = value === 'owner' || value === 'filtered' ? value : 'selected';
    expandedSelection = bulkThreadScope === 'selected' ? '' : bulkActionKey(bulkThreadScope);
  }

  // A refresh can regroup an archived message under another row. Forget the
  // hidden ID permanently and require a fresh opt-in to thread expansion.
  $effect(() => {
    if (selectedMessageIds.length !== bulkSelectedVisibleCount) {
      selectedMessageIds = bulkSelectedMessages.map(({ id }) => id);
      bulkThreadScope = 'selected';
    }
    if (bulkThreadScope !== 'selected' && (!bulkSelectedThreadCount || expandedSelection !== bulkActionKey(bulkThreadScope))) {
      bulkThreadScope = 'selected';
    }
    if (bulkThreadScope === 'selected') expandedSelection = '';
    // Closing a dialog or changing only part of the selection does not resolve a write.
    if (!bulkSelectedVisibleCount || (bulkLabelReview && bulkLabelReview.scope !== bulkLabelScope)) {
      bulkLabelReview = null;
      if (!bulkLabelPending) bulkLabelDialogOpen = false;
    }
  });

  function focusBulkGroup() {
    // Keep the keyboard in the toolbar when its submitting control is disabled.
    document.activeElement?.closest<HTMLElement>('.bulk-toolbar')?.focus();
  }

  function revealBulkMenuItem(event: FocusEvent) {
    // A short window can fit only part of the keyboard-navigable menu.
    if (event.target instanceof HTMLElement && event.target.matches('[role="menuitem"]')) {
      event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  const bulkExpanded = $derived(bulkSelectedVisibleCount > 0);
  $effect(() => {
    // The newly expanded tools can displace a focused checkbox below the list.
    if (!bulkExpanded) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLInputElement && focused.matches('.row-select input:checked')) {
      focused.closest('.row-select')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });

  const selectedThread = $derived.by(() => {
    if (activeSection === 'drafts' || activeSection === 'trash' || activeSection === 'profile' || activeSection === 'starred' || activeSection === 'label') {
      return null;
    }

    const threads = visibleThreads;

    if (!threads.length) {
      return null;
    }

    return threads.find((thread) => thread.messages.some((message) => message.id === selectedMessageId))
      ?? (selectedMessageId || readingLayout === 'list' || suppressDefaultSelection ? null : threads[0]);
  });
  const selectedThreadId = $derived(selectedThread?.id ?? null);
  const selectedRow = $derived.by(() => {
    if (activeSection === 'drafts' || activeSection === 'trash' || activeSection === 'starred' || activeSection === 'label') {
      const list = visibleMessages;

      if (!list.length) {
        return null;
      }

      return list.find((message) => message.id === selectedMessageId) ?? (selectedMessageId || readingLayout === 'list' || suppressDefaultSelection ? null : list[0]);
    }

    const thread = selectedThread;

    if (!thread) {
      return null;
    }

    return (
      thread.messages.find((message) => message.id === selectedMessageId) ??
      thread.sectionLatestMessage ??
      thread.latestMessage
    );
  });
  const selectedMessage = $derived.by(() => {
    if (searchScope === 'invalid' || activeSection !== urlSection || !sameIdentityScope(urlIdentityFilter, mailIdentityFilter)) return null;
    if (readingTrash) return selectedRow;
    if (searchScope === 'trash') return null;
    const id = selectedMessageId ?? selectedRow?.id;
    if (!id) return null;
    const draft = targetsDraft(id);
    if (selectedRow && !matchesReaderTarget(selectedRow, id, draft)) return null;
    if (selectedMessageId && deepLinkedMessage && (urlMessageId === id || readingLayout === 'split') &&
        matchesReaderTarget(deepLinkedMessage, id, draft) &&
        (!selectedRow || readerKey(selectedRow) === readerKey(deepLinkedMessage))) return deepLinkedMessage;
    return selectedRow;
  });
  // Keep the mounted split reader's scroll position when the viewport narrows.
  $effect(() => {
    const messageId = selectedMessage?.id ?? null;
    if (desktopSplitReader && !readerOpen) retainedSplitMessageId = messageId;
    else if (readerOpen || readingLayout !== 'split' || messageId !== retainedSplitMessageId) retainedSplitMessageId = null;
  });
  const keepSplitReader = $derived(readingLayout === 'split' &&
    retainedSplitMessageId !== null && retainedSplitMessageId === selectedMessage?.id);
  // A split layout can nominate its first row even on a device that has
  // never displayed a reader. Only a mounted reader or a link owns a target.
  const hasReaderTarget = $derived(messageReaderVisible || keepSplitReader ||
    Boolean(urlMessageId && urlMessageId === selectedMessage?.id));
  const selectedThreadMessages = $derived(selectedMessage && selectedThread && activeSection !== 'trash' && activeSection !== 'profile'
    ? threadDetailMessages(mailbox, activeSection, activeMessages, selectedMessage) : selectedMessage ? [selectedMessage] : []);
  const selectedReplyAllAvailable = $derived(Boolean(
    selectedMessage &&
      !readingTrash &&
      selectedMessage.folder !== 'drafts' &&
      hasDistinctReplyAllRecipients(replySource(selectedMessage), {
        selfEmail: profile.email,
        selfEmails: mailIdentityOptions.addresses.map((address) => address.email),
        replyTo: selectedMessage.source === 'inbound' ? inboundDetails[selectedMessage.id]?.replyTo : undefined
      })
  ));
  const selectedInboundDetail = $derived(
    selectedMessage && selectedMessage.source === 'inbound'
      ? inboundDetails[selectedMessage.id] ?? null
      : null
  );
  const selectedInboundDetailError = $derived(
    selectedMessage && selectedMessage.source === 'inbound'
      ? inboundDetailErrors[selectedMessage.id] ?? ''
      : ''
  );
  const selectedInboundDownloadHref = $derived(
    selectedMessage && selectedMessage.source === 'inbound'
      ? `/api/workspace/messages/${encodeURIComponent(selectedMessage.id)}/raw`
      : null
  );
  const selectedDeliveryDetail = $derived(
    !readingTrash && selectedMessage && selectedMessage.folder === 'sent' && selectedMessage.source === 'workspace'
      ? deliveryDetails[selectedMessage.id] ?? null
      : null
  );
  const selectedDeliveryDetailError = $derived(
    !readingTrash && selectedMessage && selectedMessage.folder === 'sent' && selectedMessage.source === 'workspace'
      ? deliveryDetailErrors[selectedMessage.id] ?? ''
      : ''
  );
  // The same ID can name a draft and a message. Trash reads must also stay
  // separate from active reads during navigation and asynchronous refreshes.
  function bodyCacheKey(message: Pick<MailMessage, 'id' | 'folder'>, trash = readingTrash) {
    return `${trash ? 'trash' : 'active'}:${message.folder}:${message.id}`;
  }

  // A sync invalidates this typed record even if navigation interrupts its check.
  // A later opening must not fall through to the legacy detail endpoint from a stale row.
  const unverifiedReaders = new SvelteSet<string>();
  const readerKey = (message: MailMessage) => JSON.stringify([message.source, message.folder, message.id]);
  const readerBlocked = $derived(Boolean(!readingTrash && selectedMessage && unverifiedReaders.has(readerKey(selectedMessage))));
  const readerScope = $derived(JSON.stringify([mailboxViewScope, mailboxPageNumber, readUrlScope(urlState),
    urlMessageId, selectedMessageId, selectedMessage && readerKey(selectedMessage), readingTrash]));
  let readerCheckScope: string | null = null;
  let readerRevision = 0;

  $effect.pre(() => {
    const scope = readerScope;
    const verify = authenticated && !authExpired && readerBlocked && hasReaderTarget;
    untrack(() => {
      if (readerCheckScope !== null && readerCheckScope !== scope) {
        // Retire this opening even across A → B → A. An already dispatched
        // GET may finish, but can no longer change the next reader.
        readerRevision++;
        readerCheckScope = null;
      }
      if (verify && selectedMessage && readerCheckScope === null) void verifyReader(selectedMessage, { opening: true });
    });
  });

  const selectedBodyKey = $derived(selectedMessage ? bodyCacheKey(selectedMessage) : '');
  const selectedWorkspaceBody = $derived(
    selectedMessage && selectedMessage.source === 'workspace'
      ? workspaceBodies[selectedBodyKey]?.body ?? null
      : null
  );
  const selectedWorkspaceBodyError = $derived(
    selectedMessage && selectedMessage.source === 'workspace'
      ? workspaceBodyErrors[selectedBodyKey] ?? ''
      : ''
  );
  const selectedBodyView = $derived(selectedMessage && unsafeHtmlMessageId === selectedMessage.id
    ? 'unsafe' : selectedMessage ? bodyViewByMessage[selectedMessage.id] ?? 'text' : 'text');
  $effect(() => {
    if (unsafeHtmlMessageId && unsafeHtmlMessageId !== selectedMessage?.id) unsafeHtmlMessageId = null;
  });
  function changeSelectedBodyView(view: 'text' | 'html' | 'unsafe') {
    if (!selectedMessage) return;
    unsafeHtmlMessageId = view === 'unsafe' ? selectedMessage.id : null;
    bodyViewByMessage[selectedMessage.id] = view === 'unsafe' ? 'text' : view;
  }

  $effect(() => {
    const action = currentWorkspaceUrl.searchParams.get('compose');
    const requestedMessageId = currentWorkspaceUrl.searchParams.get('message');
    if (action !== 'reply' && action !== 'forward') {
      handledComposeAction = null;
      return;
    }
    if (!authenticated || !selectedMessage || requestedMessageId !== selectedMessage.id) return;
    const actionKey = `${action}:${requestedMessageId}`;
    if (handledComposeAction === actionKey) return;
    handledComposeAction = actionKey;
    const nextUrl = new URL(currentWorkspaceUrl);
    nextUrl.searchParams.delete('compose');
    replaceState(nextUrl, page.state);
    browserWorkspaceUrl = nextUrl.href;
    if (action === 'reply') void handleReplyMessage(selectedMessage);
    else void handleForwardMessage(selectedMessage);
  });

  $effect(() => {
    if (!selectedMessage) readerOpen = false;
  });
  const composeBusy = $derived(pending || composeManualPending || composeAutosavePending || composeClosePending);

  $effect(() => {
    if (authenticated && activeSection === 'trash' && !trashLoaded && !trashLoading) {
      if (authExpired) return;
      void trashController.load();
    }
  });

  const clearComposeAutosaveTimer = () => {
    composeAutosave.clear();
  };

  const withCurrentComposePersistence = (input: ComposeInput) =>
    withComposePersistence(input, {
      draftId: input.draftId ?? composeDraftId,
      expectedUpdatedAt: input.expectedUpdatedAt ?? composeLiveInput?.expectedUpdatedAt
    });

  const resetComposeState = () => {
    clearForwardFiles();
    clearComposeAutosaveTimer();
    composeAutosave.reset();
    if(realReview)cancelWebRealReview(realReview);
    realReview=null; realSaveUncertain=false; replyAuthority=undefined;composeWriteMode=null;composeTypedSnapshot=null;typedEditorProof=null;
    composeManualPending = false;
    composeAttachmentsBusy = false;
    composeOpen = false;
    composeMode = 'new';
    composeInitialInput = null;
    composeDraftId = undefined;
    composeSubmissionId = undefined;
    composeLiveInput = null;
    composeTouched = false;
    composeAutosavePending = false;
    composeClosePending = false;
    composeSavePromise = null;
    authRecoverySaveRequired = false;
    composeAutosaveStatus = 'idle';
    composeAutosaveMessage = t('compose.autosaveIdle');
    composeLastSavedSignature = '';
    draftConflict = null;
    draftConflictLocalEditedAt = null;
  };

  const syncComposeDraftState = (
    message: MailMessage,
    statusMessage: string,
    bodyRevision?: string | null,
    attachments: ComposeInput['attachments'] = [],
    attachmentRevision = 0,
    exactDraft?:WebTypedDraft
  ) => {
    const nextInput = exactDraft?typedComposeInput(exactDraft):composeInputFromSavedDraft(message, bodyRevision, attachments, attachmentRevision);

    composeDraftId = message.id;
    composeTypedSnapshot=exactDraft??null;
    composeLiveInput = nextInput;
    composeTouched = false;
    composeAutosaveStatus = 'saved';
    composeAutosaveMessage = statusMessage;
    composeLastSavedSignature = serializeComposeInput(nextInput);
  };

  function applyMessageDelta(result: MessageDelta, options?: { section?: AppSection; preferredMessageId?: string | null; clearMailView?: boolean; removeDraftId?: string }) {
    const targetSection = options?.section ?? activeSection;
    const previous = targetSection === 'profile' || targetSection === 'trash'
      ? undefined : mailboxPages?.[targetSection]?.messages.find((message) => message.id === result.message.id);
    const pageMembershipChanged = result.message.folder === targetSection && (!previous || previous.sentAt !== result.message.sentAt);
    mailboxController.invalidate();
    metricsCache.clear();
    metricsRequest.cancel();
    if (deepLinkedMessage?.id === result.message.id) deepLinkedMessage = result.message;
    if (result.message.userLabels === undefined || result.message.hasAttachments === undefined) {
      const previous = [...mailbox.inbox, ...mailbox.sent, ...mailbox.drafts, ...Object.values(mailboxPages ?? {}).flatMap((page) => page?.messages ?? [])]
        .find((message) => message.id === result.message.id);
      if (previous) result = { ...result, message: {
        ...result.message,
        ...(result.message.userLabels === undefined && previous.userLabels ? { userLabels: previous.userLabels } : {}),
        ...(result.message.hasAttachments === undefined && previous.hasAttachments !== undefined ? { hasAttachments: previous.hasAttachments } : {})
      } };
    }
    const merged = mergeMessageDelta(
      { mailbox, mailboxPages, metrics },
      result,
      {
        currentSection: activeSection,
        currentSelectedMessageId: selectedMessageId,
        identityFilter: mailIdentityFilter,
        identityAddresses: mailIdentityOptions.addresses.map(({ id, domainId }) => ({ id, domainId })),
        query: searchQuery,
        filter: mailFilter,
        section: options?.section,
        preferredMessageId: options?.preferredMessageId,
        removeDraftId: options?.removeDraftId
      }
    );
    mailbox = merged.snapshot.mailbox;
    mailboxPages = merged.snapshot.mailboxPages;
    metrics = merged.snapshot.metrics;
    if (merged.metricsApplied) metricsIdentity = mailIdentityFilter;
    authenticated = true;
    if (options?.section) activeSection = options.section;
    if (options?.clearMailView) {
      searchQuery = '';
      mailFilter = 'all';
      mailIdentityFilter = null;
      mobileDetailOpen = false;
    }
    selectedMessageId = merged.selectedMessageId;
    if (options?.section) {
      mobileDetailOpen = options.section !== 'profile' && Boolean(selectedMessageId);
      updateWorkspaceUrl({ section: options.section, query: options.clearMailView ? '' : undefined, filter: options.clearMailView ? 'all' : undefined,
        identityFilter: options.clearMailView ? null : undefined, messageId: options.section === 'profile' ? null : selectedMessageId }, true);
    }
    if (pageMembershipChanged || options?.clearMailView || !merged.messageApplied || !merged.metricsApplied) {
      scheduleMailboxRefresh(activeSection, searchQuery, mailFilter, 0, mailIdentityFilter);
    }
  }

  const describeDeliveryState = (message: MailMessage) =>
    message.deliveryResultKind === 'accepted'
      ? t('notify.sentAccepted', { provider: message.deliveryProvider ?? t('notify.deliveryService') })
      : message.deliveryResultKind === 'queued'
        ? t('notify.sentQueued', { email: message.toEmail })
        : message.deliveryResultKind === 'temporary_failure'
          ? t('notify.sentRetryable', { error: message.deliveryError ?? t('notify.tryLater') })
          : message.deliveryResultKind === 'rate_limited'
            ? t('notify.sentRateLimited', { error: message.deliveryError ?? t('notify.tryLater') })
            : t('notify.sentFailed', { error: message.deliveryError ?? t('notify.tryLater') });

  $effect(() => {
    if (
      !authExpired &&
      messageReaderVisible && !readerBlocked &&
      selectedMessage &&
      selectedMessage.source === 'inbound' &&
      !inboundDetails[selectedMessage.id] &&
      inboundDetailPendingId !== selectedMessage.id &&
      !inboundDetailErrors[selectedMessage.id]
    ) {
      void loadInboundDetail(selectedMessage);
    }
  });

  $effect(() => {
    if (
      !authExpired &&
      messageReaderVisible && !readerBlocked &&
      selectedMessage &&
      selectedMessage.source === 'workspace' &&
      !workspaceBodies[selectedBodyKey] &&
      workspaceBodyPendingId !== selectedBodyKey &&
      !workspaceBodyErrors[selectedBodyKey]
    ) {
      void loadWorkspaceBody(selectedMessage);
    }
  });

  $effect(() => {
    clearComposeAutosaveTimer();

    const input = composeLiveInput;
    const signature = serializeComposeInput(input ? withCurrentComposePersistence(input) : null);

    if (
      !composeOpen ||
      composeWriteMode?.mode!=='legacy'||
      !composeTouched ||
      draftConflict ||
      composeAutosaveStatus === 'error' ||
      !input ||
      composeBusy ||
      realComposerLocked ||
      composeAttachmentsBusy ||
      authExpired ||
      authRecoverySaveRequired ||
      !hasComposeContent(input) ||
      signature === composeLastSavedSignature
    ) {
      return;
    }

    composeAutosave.schedule(() => {
      void autosaveDraft();
    });

    return () => {
      clearComposeAutosaveTimer();
    };
  });

  $effect(() => {
    if (
      !authExpired &&
      messageReaderVisible && !readerBlocked &&
      selectedMessage &&
      !readingTrash &&
      selectedMessage.folder === 'sent' &&
      selectedMessage.source === 'workspace' &&
      !deliveryDetails[selectedMessage.id] &&
      deliveryDetailPendingId !== selectedMessage.id &&
      !deliveryDetailErrors[selectedMessage.id]
    ) {
      void loadDeliveryDetail(selectedMessage);
    }
  });

  function applyWorkspaceSnapshot(
    workspace: import('$lib/domain/mail').WorkspaceSnapshot,
    options?: {
      section?: AppSection;
      preferredMessageId?: string | null;
      clearMailView?: boolean;
      resetUserScoped?: boolean;
      syncUrl?: boolean;
    }
  ) {
    mailboxPageNumber = 1;
    mailboxController.reset();
    flagController.reset();
    metricsRequest.cancel();
    metricsCache.clear();
    if (options?.resetUserScoped) {
      readActivation.reset();
      notifications.reset();
      cancelManualDeliveryRefresh();
      if (authenticated && !authExpired) notifications.start();
      ownerMetricsRequest.cancel();
      ownerMetrics = null;
      deepLinkedMessage = null;
      deepLinkedRefreshError = null;
      deepLinkedFlagRevisions.clear();
      unverifiedReaders.clear();
      cancelLabelActions();
      labelEditorInterrupted = false;
      resetComposeState();
      inboundDetailCache.reset();
      deliveryDetailCache.reset();
      workspaceBodyCache.reset();
      trashController.reset();
      trashItems = [];
      trashHasMore = false;
      trashLoaded = false;
      trashError = null;
    }
    const next = workspaceViewStateFromSnapshot(workspace, options);
    profile = next.profile;
    mailbox = next.mailbox;
    metrics = next.metrics;
    metricsIdentity = next.identityFilter;
    metricsCache.set(identityKey(next.identityFilter), { value: next.metrics, updatedAt: Date.now() });
    mailboxPages = next.mailboxPages;
    for (const cached of Object.values(next.mailboxPages ?? {})) if (cached) mailboxController.seed(cached);
    activeSection = next.activeSection;
    activeLabelId = next.activeSection === 'label' ? urlLabelId : null;
    selectedMessageId = desktopSplitReader || options?.preferredMessageId ? next.selectedMessageId : null;
    selectedMessageIds = next.selectedMessageIds;
    searchQuery = next.searchQuery;
    mailFilter = next.mailFilter;
    inboxCategory = next.activeSection === 'inbox' && !options?.clearMailView ? urlCategory : 'all';
    mailIdentityFilter = next.identityFilter;
    mailIdentityOptions = workspace.mailIdentityOptions;
    mobileDetailOpen = next.activeSection !== 'profile' &&
      Boolean(options?.preferredMessageId);
    authenticated = true;
    void reloadMailLabels();
    workspaceSnapshotController.noteUser(workspace.profile.email);

    if (!next.identityFilter) ownerMetrics = next.metrics;

    if (options?.syncUrl) {
      updateWorkspaceUrl(
        {
          section: next.activeSection,
          query: next.searchQuery,
          filter: next.mailFilter,
          identityFilter: next.identityFilter,
          category: inboxCategory,
          messageId: next.activeSection === 'profile' ? null : selectedMessageId
        },
        true
      );
    }
  }

  function resetWorkspace() {
    notifications.reset();
    cancelManualDeliveryRefresh();
    ownerMetricsRequest.cancel();
    ownerMetrics = null;
    workspaceAuthGeneration += 1;
    shortcuts.reset();
    suppressedSelectionScope = null;
    window.dispatchEvent(new Event(WORKSPACE_SESSION_ENDED_EVENT));
    syncMessageRequest.cancel();
    draftOpenRequest.cancel();
    const initial = createEmptyWorkspaceViewState();
    mailboxController.reset();
    flagController.reset();
    readActivation.reset();
    metricsRequest.cancel();
    metricsCache.clear();
    labelRequest.cancel();
    cancelLabelActions();
    trashController.reset();
    authenticated = false;
    realOwner=null; realProofs=[]; realResult=null; realStorageUnavailable=false;typedDraftProofs=[];typedDraftStorageUnavailable=false;typedInactive=null;replyInactive=null;
    deepLinkedMessage = null;
    deepLinkedRefreshError = null;
    deepLinkedFlagRevisions.clear();
    unverifiedReaders.clear();
    profile = initial.profile;
    mailbox = initial.mailbox;
    activeSection = initial.activeSection;
    activeLabelId = null;
    userLabels = [];
    labelEditorMode = null;
    labelEditorInterrupted = false;
    labelCreateTarget = null;
    labelTargetMessage = null;
    bulkLabelDialogOpen = false;
    bulkLabelId = '';
    bulkLabelPending = false;
    deleteLabelConfirmOpen = false;
    selectedMessageId = initial.selectedMessageId;
    selectedMessageIds = initial.selectedMessageIds;
    mailboxPages = initial.mailboxPages;
    metrics = initial.metrics;
    searchQuery = initial.searchQuery;
    mailFilter = initial.mailFilter;
    mailIdentityFilter = initial.identityFilter;
    mailIdentityOptions = { domains: [], addresses: [] };
    mobileDetailOpen = false;
    shortcutHelpOpen = false;
    aboutOpen = false;
    aboutRestoreFocusElement = null;
    mailboxLoading = false;
    mailboxLoadingMore = false;
    trashPageNumber = 1;
    trashItems = [];
    trashHasMore = false;
    trashLoading = false;
    trashLoaded = false;
    trashError = null;
    authExpired = false;
    authRecoveryPending = false;
    authRecoveryError = '';
    authRecoverySaveRequired = false;
    clearClientAuthExpired();
    emptyTrashConfirmOpen = false;
    resetComposeState();
    inboundDetailCache.reset();
    deliveryDetailCache.reset();
    workspaceBodyCache.reset();
    profileStatus = '';
    loginError = '';
    sendAnnouncement = '';
    workspaceSnapshotController.reset();
  }

  async function loadInboundDetail(message: MailMessage, force = false) {
    if (authExpired || (!readingTrash && unverifiedReaders.has(readerKey(message))) || message.source === 'workspace') {
      return false;
    }
    return inboundDetailCache.load(
      message.id,
      async (signal) => (await fetchInboundDetail(message.id, signal)).detail,
      force
    );
  }

  async function loadDeliveryDetail(message: MailMessage, force = false) {
    if (authExpired || readingTrash || unverifiedReaders.has(readerKey(message)) || message.folder !== 'sent' || message.source !== 'workspace') {
      return false;
    }
    return deliveryDetailCache.load(
      message.id,
      async (signal) => (await fetchDeliveryDetail(message.id, signal)).detail,
      force
    );
  }

  async function loadWorkspaceBody(message: MailMessage, force = false) {
    if (authExpired || (!readingTrash && unverifiedReaders.has(readerKey(message))) || message.source === 'inbound') return false;
    const trash = readingTrash;
    return workspaceBodyCache.load(
      bodyCacheKey(message, trash),
      (signal) => fetchMessageBody(message, signal, trash),
      force
    );
  }

  function draftConflictFromError(error: unknown, input: ComposeInput): DraftConflictInfo | null {
    if (!(error instanceof ClientApiError)) return null;
    if (error.code === 'DRAFT_SAVE_UNKNOWN' || error.status === 0 || error.status >= 500 || error.code === 'INVALID_RESPONSE') {
      // A lost create/copy response may have no recoverable ID. Keep the
      // editor paused until the user checks Drafts and chooses an action.
      const knownId = input.saveAsCopy ? '' : input.draftId ?? composeDraftId ?? '';
      return { id: typeof error.details?.draftId === 'string' ? error.details.draftId : knownId, sentAt: '' };
    }
    if (error.code !== 'DRAFT_CONFLICT') return null;
    const draftId = error.details?.draftId;
    const updatedAt = error.details?.updatedAt;
    return typeof draftId === 'string' && draftId.length > 0 && typeof updatedAt === 'string' && updatedAt.length > 0
      ? { id: draftId, sentAt: updatedAt }
      : null;
  }

  async function updateWorkspaceUrl(
    updates: {
      section?: AppSection;
      managementView?: WorkspaceUrlState['managementView'];
      settingsTab?: import('$lib/client/settings-tabs').SettingsTab;
      managementDomainId?: string | null;
      query?: string;
      filter?: MailFilter;
      category?: InboxCategoryFilter;
      identityFilter?: MailboxIdentityFilter | null;
      messageId?: string | null;
      labelId?: string | null;
      quarantineCursor?: string | null;
      quarantinePage?: number;
      quarantineDirection?: 'next' | 'previous';
    },
    replaceHistory = false
  ) {
    const next = buildWorkspaceUrl(currentWorkspaceUrl, updates);
    const nextState = readWorkspaceUrl(next);
    if (next.href !== currentWorkspaceUrl.href) draftOpenRequest.cancel();
    if (readUrlScope(nextState) !== readUrlScope(urlState) ||
        (urlMessageId && urlMessageId !== nextState.messageId)) readActivation.reset();
    browserWorkspaceUrl = next.href;
    await goto(next, { state: page.state, shallow: true, replace: replaceHistory });
    recordWorkspaceHistory?.();
  }

  function setQuarantineSectionOpen(open: boolean) {
    const next = new URL(currentWorkspaceUrl);
    next.hash = open ? 'quarantine' : '';
    if (next.href === currentWorkspaceUrl.href) return;
    replaceState(next, page.state);
    browserWorkspaceUrl = next.href;
    recordWorkspaceHistory?.();
  }

  function setSection(section: AppSection, syncUrl = true) {
    const navigate = () => setSectionNow(section, syncUrl);
    if (
      managementNavigationGuard &&
      activeSection === 'profile' &&
      managementView !== 'settings'
    ) {
      if (managementNavigationGuard(navigate) !== false) navigate();
      return;
    }
    navigate();
  }

  function setSectionNow(section: AppSection, syncUrl = true) {
    if (section === 'label') {
      if (activeLabelId) selectLabelNow(activeLabelId);
      return;
    }
    clearMailboxRefreshTimer();
    suppressedSelectionScope = null;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    activeSection = section;
    activeLabelId = null;
    managementView = 'settings';
    searchQuery = '';
    mailFilter = 'all';
    inboxCategory = 'all';
    mobileDetailOpen = false;

    if (section === 'trash') {
      mailIdentityFilter = null;
      selectedMessageId = trashItems.some((item) => item.id === selectedMessageId)
        ? selectedMessageId
        : trashItems[0]?.id ?? null;
      if (syncUrl) updateWorkspaceUrl({ section, query: '', filter: 'all', identityFilter: null, messageId: null });
      if (authenticated && !authExpired) void trashController.load();
      return;
    }

    if (!messageReaderVisible) {
      selectedMessageId = null;
    } else if (section === 'inbox' || section === 'sent' || section === 'archive') {
      const threads = section === 'archive'
        ? buildMailThreads({ ...mailbox, inbox: mailboxPages?.archive?.messages ?? [] }, 'inbox')
        : buildMailThreads(mailbox, section);
      const currentThread = selectedMessageId
        ? threads.find((thread) => thread.messages.some((message) => message.id === selectedMessageId))
        : null;
      selectedMessageId = currentThread?.sectionLatestMessage.id ?? threads[0]?.sectionLatestMessage.id ?? null;
    } else {
      selectedMessageId = section === 'starred'
        ? mailboxPages?.starred?.messages.find((message) => message.id === selectedMessageId)?.id ?? mailboxPages?.starred?.messages[0]?.id ?? null
        : selectNextMessage(mailbox, section, selectedMessageId);
    }
    if (syncUrl) {
      updateWorkspaceUrl({ section, query: '', filter: 'all', messageId: null });
    }
  }

  async function reloadMailLabels() {
    if (!authenticated || authExpired) return;
    const request = labelRequest.begin();
    try {
      const result = await fetchMailLabels(request.signal);
      if (!request.isCurrent() || !authenticated || authExpired) return;
      userLabels = result.labels;
      if (activeSection === 'label' && activeLabelId && !userLabels.some((label) => label.id === activeLabelId)) {
        setSection('inbox');
      }
    } catch (error) {
      if (request.signal.aborted) return;
      notifyError(error, t('label.loadFailed'));
    }
  }

  function selectLabel(id: string) {
    const navigate = () => selectLabelNow(id);
    if (managementNavigationGuard && activeSection === 'profile' && managementView !== 'settings') {
      if (managementNavigationGuard(navigate) !== false) navigate();
      return;
    }
    navigate();
  }

  function selectLabelNow(id: string) {
    if (!userLabels.some((label) => label.id === id)) return;
    clearMailboxRefreshTimer();
    activeLabelId = id;
    activeSection = 'label';
    selectedMessageId = null;
    selectedMessageIds = [];
    searchQuery = '';
    mailFilter = 'all';
    inboxCategory = 'all';
    mobileDetailOpen = false;
    updateWorkspaceUrl({ section: 'label', labelId: id, query: '', filter: 'all', messageId: null });
  }

  function editLabel(mode: 'create' | 'rename', target: MailMessage | null = null) {
    labelEditorInterrupted = false;
    labelEditorMode = mode;
    labelEditorName = mode === 'rename' ? userLabels.find((label) => label.id === activeLabelId)?.name ?? '' : '';
    labelCreateTarget = mode === 'create' ? target : null;
  }

  function closeLabelEditor() {
    if (labelActionPending) return;
    labelEditorMode = null;
    labelEditorInterrupted = false;
    labelCreateTarget = null;
  }

  async function applyMessageLabel(message: MailMessage, labelId: string, enabled: boolean, request: ReturnType<LatestRequest['begin']>) {
    const kind: MailLabelMessageKind = message.source === 'inbound' ? 'inbound' : message.folder === 'drafts' ? 'draft' : 'workspace';
    const id = message.source === 'inbound' ? message.id.slice('email:'.length) : message.id;
    const result = await setMailMessageLabel(labelId, kind, id, enabled, request.signal);
    if (!request.isCurrent()) return;
    const update = (items: MailMessage[]) => items.map((item) => item.id === message.id ? { ...item, userLabels: result.labels } : item);
    mailbox = { inbox: update(mailbox.inbox), sent: update(mailbox.sent), drafts: update(mailbox.drafts) };
    if (mailboxPages) mailboxPages = Object.fromEntries(Object.entries(mailboxPages).map(([section, page]) => [section, page ? { ...page, messages: update(page.messages) } : page])) as typeof mailboxPages;
    if (deepLinkedMessage?.id === message.id) {
      deepLinkedMessage = { ...deepLinkedMessage, userLabels: result.labels };
      void refreshDeepLinkedMessage(deepLinkedMessage);
    }
    if (labelTargetMessage?.id === message.id) labelTargetMessage = { ...message, userLabels: result.labels };
    if (activeSection === 'label') void refreshWorkspace(false);
  }

  async function saveLabel() {
    if (labelActionPending || !authenticated || authExpired) return;
    const request = labelActionRequest.begin();
    labelActionPending = true;
    try {
      const target = labelCreateTarget;
      const result = labelEditorMode === 'rename' && activeLabelId
        ? await renameMailLabel(activeLabelId, labelEditorName, request.signal)
        : await createMailLabel(labelEditorName, request.signal);
      if (!request.isCurrent()) return;
      labelEditorMode = null;
      labelCreateTarget = null;
      await reloadMailLabels();
      if (!request.isCurrent()) return;
      if (target) {
        try {
          await applyMessageLabel(target, result.label.id, true, request);
        } catch (error) {
          if (request.isCurrent()) notifyError(error, t('label.applyFailed'));
        }
      }
      if (!request.isCurrent()) return;
      if (activeSection === 'label' && activeLabelId === result.label.id) void refreshWorkspace(false);
    } catch (error) {
      if (request.isCurrent()) notifyError(error, t('label.saveFailed'));
    } finally {
      if (request.isCurrent()) labelActionPending = false;
    }
  }

  async function removeActiveLabel() {
    if (!activeLabelId || labelActionPending || !authenticated || authExpired) return;
    const request = labelActionRequest.begin();
    const removedLabelId = activeLabelId;
    labelActionPending = true;
    try {
      await deleteMailLabel(removedLabelId, request.signal);
      if (!request.isCurrent()) return;
      deleteLabelConfirmOpen = false;
      if (activeSection === 'label' && activeLabelId === removedLabelId) setSection('inbox');
      await reloadMailLabels();
    } catch (error) {
      if (request.isCurrent()) notifyError(error, t('label.deleteFailed'));
    } finally {
      if (request.isCurrent()) labelActionPending = false;
    }
  }

  async function toggleMessageLabel(message: MailMessage, labelId: string) {
    if (labelActionPending || !authenticated || authExpired) return;
    const request = labelActionRequest.begin();
    const enabled = !(message.userLabels ?? []).some((label) => label.id === labelId);
    labelActionPending = true;
    try {
      await applyMessageLabel(message, labelId, enabled, request);
    } catch (error) {
      if (request.isCurrent()) notifyError(error, t('label.applyFailed'));
    } finally {
      if (request.isCurrent()) labelActionPending = false;
    }
  }

  function openBulkLabelDialog() {
    if (bulkBusy || !bulkSelectedMessages.length) return;
    bulkLabelId = activeLabelId && userLabels.some((label) => label.id === activeLabelId)
      ? activeLabelId : userLabels[0]?.id ?? '';
    bulkLabelDialogOpen = true;
  }

  function isBulkLabelRejection(error: unknown) {
    return error instanceof ClientApiError && (
      (error.status === 400 && error.code === 'INVALID_LABEL_TARGETS') ||
      (error.status === 404 && (error.code === 'MAIL_LABEL_NOT_FOUND' || error.code === 'MAILBOX_MESSAGE_NOT_FOUND')) ||
      (error.status === 409 && error.code === 'MAIL_LABEL_CHANGED')
    );
  }

  async function changeBulkLabel(enabled: boolean) {
    if (bulkBusy || bulkLabelReview || !bulkLabelId || !bulkSelectedMessages.length || !authenticated || authExpired) return;
    const request = bulkLabelRequest.begin();
    const targets = bulkSelectedMessages.map((message) => ({
      kind: (message.source === 'inbound' ? 'inbound' : message.folder === 'drafts' ? 'draft' : 'workspace') as MailLabelMessageKind,
      id: message.source === 'inbound' ? message.id.slice('email:'.length) : message.id
    }));
    const total = targets.length;
    const scope = bulkLabelScope;
    bulkLabelPending = true;
    try {
      let receipt;
      try {
        receipt = await setManyMailMessageLabels(bulkLabelId, targets, enabled, request.signal);
      } catch (error) {
        if (!request.isCurrent() || scope !== bulkLabelScope) return;
        if (isBulkLabelRejection(error)) {
          notifyError(error, t('label.applyFailed'));
          return;
        }
        // A transport failure can follow a committed PATCH. Never offer a blind replay.
        const id = error instanceof ClientApiError ? error.requestId : undefined;
        bulkLabelReview = { scope, total, processed: null, requestId: id && /^[a-zA-Z0-9._:-]{1,128}$/u.test(id) ? id : undefined };
        return;
      }
      if (!request.isCurrent() || scope !== bulkLabelScope) return;
      // The server counts processed targets, not changes or per-message outcomes.
      const processed = receipt?.processed;
      if (processed !== total) {
        bulkLabelReview = { scope, total, processed: Number.isInteger(processed) && processed >= 0 && processed < total ? processed : null };
        return;
      }
      bulkLabelDialogOpen = false;
      selectedMessageIds = [];
      await refreshWorkspace(false);
      if (!request.isCurrent()) return;
      workspaceSync?.publish({ type: 'mailbox-refresh' });
      notify(t(enabled ? 'label.bulkAdded' : 'label.bulkRemoved', { count: total }), 'success');
    } finally {
      if (request.isCurrent()) bulkLabelPending = false;
    }
  }

  function setManagementView(view: 'domains' | 'addresses', domainId = '') {
    const navigate = () => {
      setSectionNow('profile', false);
      managementView = view;
      mailIdentityFilter = null;
      selectedMessageId = null;
      updateWorkspaceUrl({ section: 'profile', managementView: view, managementDomainId: domainId || null, query: '', filter: 'all', identityFilter: null, messageId: null });
    };
    if (
      managementNavigationGuard &&
      activeSection === 'profile' &&
      managementView !== 'settings' &&
      managementView !== view
    ) {
      if (managementNavigationGuard(navigate) !== false) navigate();
      return;
    }
    navigate();
  }

  let searchComposing = false;
  let pausedSearch: (() => void) | undefined;

  // A committed prefix can still be waiting when the IME opens. Defer only
  // that navigation. A new query or scope discards it through the usual cleanup.
  function debounceSearch(navigate: () => void) {
    mailboxRefreshTimer = setTimeout(() => {
      mailboxRefreshTimer = undefined;
      if (searchComposing) pausedSearch = navigate;
      else navigate();
    }, 250);
  }

  function handleSearchComposition(active: boolean) {
    searchComposing = active;
    if (!active && pausedSearch) {
      debounceSearch(pausedSearch);
      pausedSearch = undefined;
    }
  }

  function clearMailboxRefreshTimer() {
    pausedSearch = undefined;
    if (mailboxRefreshTimer !== undefined) {
      clearTimeout(mailboxRefreshTimer);
      mailboxRefreshTimer = undefined;
    }
  }

  function scheduleMailboxRefresh(
    folder: AppSection,
    query: string,
    filter: MailFilter,
    delayMs = 250,
    identityFilter: MailboxIdentityFilter | null = mailIdentityFilter,
    preservePage = false
  ) {
    if (workspaceSearchScope(query) === 'invalid') return;
    clearMailboxRefreshTimer();
    if (!authenticated || authExpired || folder === 'profile' || folder === 'trash') return;
    mailboxRefreshTimer = setTimeout(() => {
      mailboxRefreshTimer = undefined;
      if (authenticated && !authExpired && activeSection === folder) {
        void mailboxController.refresh(folder, query, filter, identityFilter, folder === 'label' ? activeLabelId : null, folder === 'inbox' ? inboxCategory : 'all', preservePage);
      }
    }, delayMs);
  }

  function handleSearchQueryChange(query: string) {
    const boundedQuery = limitWorkspaceSearchQuery(query);
    if (boundedQuery === searchQuery) return;
    searchQuery = boundedQuery;
    selectedMessageId = null;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    mobileDetailOpen = false;
    updateWorkspaceUrl({ query: boundedQuery, messageId: null }, true);
  }

  function handleCategoryChange(category: InboxCategoryFilter) {
    if (category === inboxCategory) return;
    inboxCategory = category;
    selectedMessageId = null;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    mobileDetailOpen = false;
    updateWorkspaceUrl({ category, messageId: null });
  }

  function retainCategoryChanges(summaries: readonly Pick<MailMessage, 'id' | 'inboxCategory' | 'inboxCategoryOverride'>[]) {
    const current = activeSection === 'inbox' && messageReaderVisible ? selectedMessage : null;
    const retained = deepLinkedMessage;
    if (retained && retained.id !== current?.id && summaries.some((item) => item.id === retained.id)) clearRetainedMessage(retained.id);
    const summary = current && summaries.find((item) => item.id === current.id);
    if (!current || !summary) return;
    if (deepLinkedMessage?.id !== summary.id && (inboxCategory === 'all' || inboxCategory === summary.inboxCategory)) return;
    deepLinkedMessage = { ...current, ...summary };
    selectedMessageId = summary.id;
    void refreshDeepLinkedMessage(deepLinkedMessage);
  }

  function updateRetainedArchive(summaries: readonly Pick<MailMessage, 'id' | 'archivedAt'>[]) {
    const retained = deepLinkedMessage;
    const updated = retained && summaries.find((item) => item.id === retained.id);
    if (!retained || !updated) return;
    deepLinkedMessage = { ...retained, archivedAt: updated.archivedAt };
    void refreshDeepLinkedMessage(deepLinkedMessage);
  }

  function clearRetainedMessage(id: string) {
    if (deepLinkedMessage?.id !== id) return;
    syncMessageRequest.cancel();
    deepLinkedMessage = null;
    if (deepLinkedRefreshError === id) deepLinkedRefreshError = null;
  }

  async function applyAiCategory(message: MailMessage, category: MailInboxCategory) {
    if (categoryPending || pending || activeSection !== 'inbox' || message.inboxCategoryOverride) throw new Error('Category unavailable');
    categoryPending = true;
    try {
      const changed = await setInboxCategory([message.id], category, { section: 'inbox', identityFilter: mailIdentityFilter, category: 'all' }, true);
      const summary = changed.summaries.find((item) => item.id === message.id);
      retainCategoryChanges(changed.summaries);
      await refreshWorkspace(false);
      if (!summary) await refreshDeepLinkedMessage(message);
      workspaceSync?.publish({ type: 'mailbox-refresh', id: message.id });
      if (summary?.inboxCategoryOverride !== category) throw new Error('Category changed');
    } finally { categoryPending = false; }
  }

  async function changeSelectedCategory(category: MailInboxCategory | null) {
    if (bulkBusy || !authenticated || authExpired || activeSection !== 'inbox' || !bulkSelectedMessages.length) return;
    focusBulkGroup();
    categoryPending = true;
    const ids = bulkSelectedMessages.map((message) => message.id);
    try {
      const changed = await setInboxCategory(ids, category, { section: 'inbox', identityFilter: mailIdentityFilter, category: inboxCategory });
      retainCategoryChanges(changed.summaries);
      selectedMessageIds = selectedMessageIds.filter((id) => !ids.includes(id));
      await refreshWorkspace(false);
      workspaceSync?.publish({ type: 'mailbox-refresh' });
      const complete = ids.every((id) => changed.summaries.some((summary) => summary.id === id && summary.inboxCategoryOverride === category));
      notify(complete ? t('mail.category.updated') : t('mail.category.changedElsewhere'), complete ? 'success' : 'warning');
    } catch (error) { notifyError(error, t('notify.bulkFailed')); }
    finally { categoryPending = false; }
  }

  function matchesActiveMailboxScope(page: MailboxPage | undefined) {
    const section = activeSection === 'profile' ? 'inbox' : activeSection;
    return Boolean(page && page.folder === section && page.query === urlQuery.trim() && page.filter === mailFilter &&
      (page.category ?? 'all') === (activeSection === 'inbox' ? inboxCategory : 'all') &&
      (page.labelId ?? null) === (activeSection === 'label' ? activeLabelId : null) &&
      sameIdentityScope(page.identityFilter, mailIdentityFilter));
  }

  async function refreshArchiveScope() {
    const sameScope = matchesActiveMailboxScope(displayedMailboxPage);
    const openMessage = authenticated && !authExpired && messageReaderVisible &&
      !isTurningCurrentPage() && sameScope ? selectedMessage : null;
    if (openMessage && openMessage.folder !== 'drafts') {
      selectedMessageId = openMessage.id;
      deepLinkedMessage = openMessage;
    }
    await refreshWorkspace(false, sameScope);
    const retained = deepLinkedMessage;
    if (retained && retained.id === selectedMessageId) void refreshDeepLinkedMessage(retained);
  }

  async function handleRowArchive(message: MailMessage) {
    if (pending || message.folder !== 'inbox') return;
    readActivation.suppress(message.id);
    const authGeneration = workspaceAuthGeneration;
    // One row has an immutable target. A new search can safely leave it
    // behind, while mutations and changes to a bulk scope remain locked.
    archivingRow = true;
    pending = true;
    try {
      let section = activeSection;
      if (section === 'inbox' || section === 'archive') section = message.archivedAt ? 'archive' : 'inbox';
      const category = inboxCategory !== 'all' && deepLinkedMessage?.id === message.id
        ? message.inboxCategory ?? inboxCategory : inboxCategory;
      const { result } = await mutateMailbox(message.archivedAt ? 'unarchive' : 'archive', [message.id], [], {
        section: section as MailboxMutationScope['section'], identityFilter: mailIdentityFilter,
        threadScope: 'selected', ...(section === 'inbox' ? { category } : {}),
        ...(section === 'label' && activeLabelId ? { labelId: activeLabelId } : {})
      });
      const currentSession = authGeneration === workspaceAuthGeneration;
      workspaceSync?.publish(currentSession ? { type: 'mailbox-refresh', id: message.id } : { type: 'mailbox-refresh' });
      if (!currentSession) {
        void refreshArchiveScope();
        return;
      }
      notify(message.archivedAt ? t('notify.bulkUnarchived') : t('notify.bulkArchived'), 'success');
      if (selectedMessageId === message.id && (readingLayout === 'list' || (activeSection === 'archive' && message.archivedAt))) {
        clearRetainedMessage(message.id);
        await closeMobileDetail();
      } else {
        updateRetainedArchive(result.summaries);
      }
      await refreshWorkspace(false);
    } catch (error) {
      if (authGeneration === workspaceAuthGeneration) notifyError(error, t('notify.bulkFailed'));
      if (error instanceof ClientApiError && error.code === 'MAILBOX_MESSAGE_NOT_FOUND') void refreshArchiveScope();
    } finally {
      archivingRow = false;
      pending = false;
    }
  }

  function handleFilterChange(filter: MailFilter) {
    mailFilter = filter;
    selectedMessageId = null;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    mobileDetailOpen = false;
    updateWorkspaceUrl({ filter, messageId: null });
  }

  function handleIdentityFilterChange(identityFilter: MailboxIdentityFilter | null) {
    mailIdentityFilter = identityFilter;
    selectedMessageId = null;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    mobileDetailOpen = false;
    updateWorkspaceUrl({ identityFilter, messageId: null });
  }

  function clearMailFilters() {
    searchQuery = '';
    mailFilter = 'all';
    selectedMessageId = null;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    mobileDetailOpen = false;
    inboxCategory = 'all';
    updateWorkspaceUrl({ query: '', filter: 'all', category: 'all', messageId: null }, true);
  }

  // A refresh can finish after navigation or after a newer refresh starts.
  // Only retire our own success notice, never another operation's error or undo.
  let refreshNotice: string | undefined;
  let refreshRevision = 0;
  function dismissRefreshNotice() {
    refreshRevision++;
    if (refreshNotice) toastController.dismiss(refreshNotice);
    refreshNotice = undefined;
  }

  async function refreshWorkspace(announce = true, preservePage = false, verifyLabels = false) {
    const review = announce || verifyLabels ? bulkLabelReview : null;
    dismissRefreshNotice();
    const revision = refreshRevision;
    mailboxController.invalidate();
    metricsCache.clear();
    metricsRequest.cancel();
    // A write may have settled during an incomplete search. Expire cached
    // pages and counts even when the current query cannot be requested.
    if (!authenticated || authExpired || searchScope === 'invalid') return;
    if (announce) {
      notifications.invalidate();
      void notifications.checkHealth(true);
    }
    if (activeSection === 'trash') {
      if (mailIdentityFilter) await refreshMetrics(mailIdentityFilter, true);
      const refreshed = await trashController.refresh();
      if (refreshed && announce && revision === refreshRevision) {
        refreshNotice = notify(t('notify.trashRefreshed'), 'success');
      }
      return;
    }
    const retainedId = deepLinkedMessage?.id;
    const refreshed = await mailboxController.refresh(
      activeSection === 'profile' ? 'inbox' : activeSection,
      searchQuery,
      mailFilter,
      mailIdentityFilter,
      activeSection === 'label' ? activeLabelId : null,
      activeSection === 'inbox' ? inboxCategory : 'all',
      preservePage
    );
    if (refreshed) {
      // Never unlock on an unrelated, failed, superseded or background refresh.
      if (review && review === bulkLabelReview && review.scope === bulkLabelScope && !pagingDisabled) {
        bulkLabelReview = null;
        bulkLabelDialogOpen = false;
      }
      if (announce) {
        const current = selectedMessage;
        if (current && current.id === retainedId) await refreshDeepLinkedMessage(current);
        if (current?.folder === 'sent' && current.id === selectedMessage?.id && deliveryDetailPendingId !== current.id) {
          void loadDeliveryDetail(current, true);
        }
        if (revision === refreshRevision) refreshNotice = notify(t('notify.mailboxRefreshed'), 'success');
      }
    }
  }

  async function recoverExpiredSession(): Promise<boolean> {
    if (!authExpired) return true;
    if (authRecoveryPromise) return authRecoveryPromise;

    authRecoveryPending = true;
    authRecoveryError = '';
    const operation = (async () => {
      try {
        const result = await fetchWorkspaceSession({ allowAfterAuthExpiry: true });
        if (!result.authenticated || !result.workspace) {
          authRecoveryError = t('auth.sessionNotRestored');
          return false;
        }

        authRecoverySaveRequired = authRecoverySaveRequired || Boolean(
          composeOpen && composeLiveInput && composeTouched && hasComposeContent(composeLiveInput) &&
          serializeComposeInput(withCurrentComposePersistence(composeLiveInput)) !== composeLastSavedSignature
        );
        profile = cloneProfile(result.workspace.profile);
        mailIdentityOptions = result.workspace.mailIdentityOptions;
        authenticated = true;
        clearClientAuthExpired();
        authExpired = false;
        if (composeOpen && authRecoverySaveRequired) {
          composeAutosaveStatus = 'dirty';
          composeAutosaveMessage = t('compose.authRecoveredDraftPaused');
        }
        authRecoveryError = '';
        authSessionSync?.publish({ type: 'authenticated' });

        void refreshWorkspace(false);
        void reloadMailLabels();
        const current = selectedMessage;
        if (current && !readingTrash) void verifyReader(current);
        else if (deepLinkedMessage) deepLinkedMessage = null;
        if (current && readingTrash) {
          if (current.source === 'inbound') void loadInboundDetail(current, true);
          else void loadWorkspaceBody(current, true);
          if (current.folder === 'sent' && current.source === 'workspace') void loadDeliveryDetail(current, true);
        }
        return true;
      } catch (error) {
        authRecoveryError = displayError(error, t('auth.recoveryFailed'));
        return false;
      } finally {
        authRecoveryPending = false;
      }
    })();
    authRecoveryPromise = operation;
    try {
      return await operation;
    } finally {
      if (authRecoveryPromise === operation) authRecoveryPromise = null;
    }
  }

  function invalidateWorkspaceBodies(id: string) {
    for (const folder of ['inbox', 'sent', 'drafts'] as const) {
      workspaceBodyCache.invalidate(bodyCacheKey({ id, folder }, false));
      workspaceBodyCache.invalidate(bodyCacheKey({ id, folder }, true));
    }
  }

  function invalidateMessageCaches(messageId: string) {
    inboundDetailCache.invalidate(messageId);
    deliveryDetailCache.invalidate(messageId);
    invalidateWorkspaceBodies(messageId);
  }

  function refreshDeepLinkedMessage(current: MailMessage) {
    if (!authenticated || authExpired || deepLinkedMessage?.id !== current.id || readingTrash ||
        selectedMessageId !== current.id || unverifiedReaders.has(readerKey(current))) return;
    return reconcileReader(current);
  }

  function verifyReader(current: MailMessage, options: {
    opening?: boolean;
    freshPage?: Promise<MailboxPage | undefined>;
  } = {}) {
    targetMessageRequest.cancel();
    // A sync retires any previous opening. When the user later opens a
    // deferred row, keep that new intent blocked until verification succeeds.
    if (!options.opening) readActivation.suppress(current.id);
    unverifiedReaders.add(readerKey(current));
    deepLinkedRefreshError = null;
    if (current.source === 'inbound') inboundDetailCache.invalidate(current.id);
    else {
      workspaceBodyCache.invalidate(bodyCacheKey(current, false));
      if (current.folder === 'sent') deliveryDetailCache.invalidate(current.id);
    }
    // Invalidate the cache even for an unopened row. Defer the detail
    // request until an actual opening, and let a refreshed list drop it.
    if (!hasReaderTarget) {
      clearRetainedMessage(current.id);
      return;
    }
    selectedMessageId = current.id;
    deepLinkedMessage = current;
    return reconcileReader(current, options.freshPage);
  }

  async function reconcileReader(current: MailMessage, freshPage?: Promise<MailboxPage | undefined>) {
    const key = readerKey(current);
    const scope = readerScope;
    readerCheckScope = scope;
    const revision = readerRevision;
    const generation = workspaceAuthGeneration;
    const flagRevision = deepLinkedFlagRevisions.get(current.id) ?? { read: 0, starred: 0 };
    const request = syncMessageRequest.begin();
    const ownsReader = () => request.isCurrent() && authenticated && !authExpired &&
      generation === workspaceAuthGeneration && revision === readerRevision && scope === readerScope && !readingTrash &&
      deepLinkedMessage && readerKey(deepLinkedMessage) === key;
    const draft = current.folder === 'drafts';
    // /messages/email:... always routes to inbound. A legacy workspace ID
    // in that namespace cannot be proven missing by that endpoint.
    const routable = matchesReaderTarget(current, current.id, draft);
    try {
      const page = freshPage && await freshPage;
      if (!ownsReader()) return;
      if (!routable) throw new Error('Ambiguous message source');
      let message = page?.messages.find(item => readerKey(item) === key);
      if (!message) {
        const result = draft
          ? await fetchDraftDetail(current.id, request.signal, { activeOnly: true })
          : await fetchWorkspaceMessage(current.id, request.signal);
        if (!ownsReader()) return;
        message = result.message;
      }
      if (!matchesReaderTarget(message, current.id, draft) || readerKey(message) !== key) {
        throw new Error('Unverified reader metadata');
      }
      const retained = deepLinkedMessage;
      if (!retained) return;
      const refreshed = flagController.overlay(message);
      const latestRevision = deepLinkedFlagRevisions.get(current.id);
      deepLinkedMessage = {
        ...refreshed,
        read: (latestRevision?.read ?? 0) === flagRevision.read ? refreshed.read : retained.read,
        starred: (latestRevision?.starred ?? 0) === flagRevision.starred ? refreshed.starred : retained.starred
      };
      deepLinkedRefreshError = null;
      unverifiedReaders.delete(key);
    } catch (error) {
      if (!ownsReader()) return;
      if (routable && error instanceof ClientApiError && error.status === 404 &&
          error.code === (draft ? 'DRAFT_NOT_FOUND' : 'MESSAGE_NOT_FOUND')) {
        targetMessageRequest.cancel();
        suppressedSelectionScope = mailboxViewScope;
        retainedSplitMessageId = null;
        clearRetainedMessage(current.id);
        void closeMobileDetail();
        notify(t('notify.messageUnavailable'), 'warning');
        return;
      }
      deepLinkedRefreshError = current.id;
    }
  }

  function retryReaderStatus() {
    if (selectedMessage && !authExpired && authenticated && !readingTrash) void verifyReader(selectedMessage);
  }

  function handleWorkspaceSync(event: import('$lib/client/workspace-sync').WorkspaceSyncEvent, refreshNotifications = true) {
    if (event.type === 'blocked-senders-changed') return;
    if (event.type === 'session-ended') {
      if (!authenticated) return;
      resetWorkspace();
      void goto(buildWorkspaceUrl(currentWorkspaceUrl, {
        section: 'inbox', query: '', filter: 'all', messageId: null
      }), { replaceState: true, reset: false });
      return;
    }

    if (event.type === 'mail-identity-options-changed') {
      if (!authenticated || authExpired) return;
      void fetchWorkspaceSession().then((result) => {
        if (!result.authenticated || !result.workspace) {
          markClientAuthExpired('worker-session');
          return;
        }
        profile = cloneProfile(result.workspace.profile);
        mailIdentityOptions = result.workspace.mailIdentityOptions;
      }).catch((error) => notifyError(error, t('settings.mailIdentityLoadFailed')));
      return;
    }

    if (!authenticated || authExpired) return;
    // A cross-tab message mutation invalidates a pending automatic read of
    // that record, including while its tab is still hidden.
    if (event.id) readActivation.suppress(event.id);
    if (event.type === 'delivery-attention-changed') {
      notifications.invalidate();
      refreshAttentionReader(event.id);
      return;
    }
    if (event.delivery) {
      if (refreshNotifications) void notifications.invalidate();
      const current = selectedMessage;
      if (current?.folder === 'sent' && messageReaderVisible && activeSection === 'sent' &&
          mailFilter === 'attention' && (!event.id || event.id === current.id)) {
        selectedMessageId = current.id;
        deepLinkedMessage = current;
      }
      if (!event.id) {
        deliveryDetailCache.reset();
      }
    }

    mailboxController.invalidate();
    metricsCache.clear();
    const current = selectedMessage && (!event.id || event.id === selectedMessage.id) ? selectedMessage : null;
    const active = current && (!urlMessageId || urlMessageId === current.id) && activeSection !== 'profile' && !readingTrash &&
      searchScope === 'mail' ? current : null;
    if (event.id && !active) invalidateMessageCaches(event.id);
    if (!active && urlMessageId && (!event.id || event.id === urlMessageId)) {
      targetMessageRequest.cancel();
      targetMessageRevision++;
    }
    if (deepLinkedMessage && (!event.id || event.id === deepLinkedMessage.id) &&
        deepLinkedMessage.id !== selectedMessage?.id) clearRetainedMessage(deepLinkedMessage.id);

    const previousPage = mailboxPublication;
    const refresh = refreshWorkspace(false, true);
    if (active) {
      // A broad signal may reuse a newly accepted page. A missing row
      // (pagination, category, archive, labels) is never proof of deletion.
      void verifyReader(active, {
        freshPage: event.id ? undefined : refresh.then(() =>
          !mailboxError && !pagingDisabled && mailboxPublication !== previousPage ? displayedMailboxPage : undefined)
      });
    }
    void refresh.then(() => {
      if (event.delivery && viewingDiagnostics) void refreshOwnerMetrics(true);
    });
  }

  function applyMailboxPage(page: MailboxPage, append: boolean) {
    const current = selectedMessage;
    for (const message of page.messages) {
      if (message.folder !== 'sent') continue;
      const receipt = deliveryDetails[message.id];
      const lastEvent = message.deliveryLastEvent ?? null;
      const lastEventAt = message.deliveryLastEventAt ?? null;
      if ((receipt && (receipt.status !== message.deliveryStatus ||
        receipt.lastEvent !== lastEvent || receipt.lastEventAt !== lastEventAt)) ||
        (deliveryDetailPendingId === message.id && current?.id === message.id &&
          (current.deliveryStatus !== message.deliveryStatus || (current.deliveryLastEvent ?? null) !== lastEvent ||
            (current.deliveryLastEventAt ?? null) !== lastEventAt))) {
        deliveryDetailCache.invalidate(message.id);
      }
    }
    const previousInbox = mailboxPages?.inbox;
    const sameInboxScope = previousInbox && previousInbox.query === page.query && previousInbox.filter === page.filter &&
      (previousInbox.category ?? 'all') === (page.category ?? 'all') && sameIdentityScope(previousInbox.identityFilter, page.identityFilter);
    const keepReader = messageReaderVisible && (readerOpen || (!isTurningCurrentPage() && sameInboxScope));
    const openMessage = keepReader && !pending && activeSection === 'inbox' && page.folder === 'inbox' ? selectedMessage : null;
    page = { ...page, messages: page.messages.map((message) => flagController.overlay(message)), ...(flagController.busy ? { metrics: undefined } : {}) };
    const merged = mergeMailboxPage({ mailbox, mailboxPages, metrics }, page, append);
    mailbox = merged.mailbox;
    mailboxPages = merged.mailboxPages;
    if (page.metrics) acceptMetrics(page.metrics, page.identityFilter ?? null);
    mailboxError = null;
    const currentMessages = merged.mailboxPages?.[page.folder]?.messages ?? [];
    if (activeSection === page.folder && !readerBlocked) {
      const selectable = (id: string) => page.folder === 'inbox' || page.folder === 'sent' || page.folder === 'archive'
        ? visibleThreads.some((thread) => thread.messages.some((message) => message.id === id))
        : visibleMessages.some((message) => message.id === id);
      const retained = deepLinkedMessage;
      if (retained && selectable(retained.id) && currentMessages.some(item => readerKey(item) === readerKey(retained))) clearRetainedMessage(retained.id);
      if (openMessage && deepLinkedMessage?.id !== openMessage.id && !selectable(openMessage.id)) {
        if (previousInbox?.messages.some(message => message.id === openMessage.id)) readActivation.suppress(openMessage.id);
        selectedMessageId = openMessage.id;
        deepLinkedMessage = openMessage;
        void refreshDeepLinkedMessage(openMessage);
      }
    }
    if (
      activeSection === page.folder &&
      (!selectedMessageId || !currentMessages.some((message) => message.id === selectedMessageId)) &&
      !(selectedMessageId && deepLinkedMessage?.id === selectedMessageId && (readerOpen || mobileDetailOpen || readingLayout === 'split'))
    ) {
      if (!isTurningCurrentPage() && readingLayout === 'split' && (!suppressDefaultSelection || selectedMessageId)) selectedMessageId = currentMessages[0]?.id ?? null;
      else if (selectedMessageId && !urlMessageId) selectedMessageId = null;
    }
  }

  function toggleBulkSelection(message: MailMessage) {
    if (bulkBusy || !bulkSelectableIds.includes(message.id)) return;
    selectedMessageIds = selectedMessageIds.includes(message.id)
      ? selectedMessageIds.filter((id) => id !== message.id)
      : [...selectedMessageIds, message.id];
    bulkThreadScope = 'selected';
  }

  function selectAllVisible() {
    if (bulkBusy) return;
    selectedMessageIds = bulkAllSelected ? [] : [...bulkSelectableIds];
    bulkThreadScope = 'selected';
  }

  function clearBulkSelection() {
    if (bulkBusy) return;
    selectedMessageIds = [];
    bulkThreadScope = 'selected';
    if (bulkSelectInput && !bulkSelectInput.disabled) bulkSelectInput.focus();
    else document.getElementById('fm-mail-list')?.focus();
  }

  async function handleBulkMutation(action: import('$lib/domain/mail').MailboxMutationAction) {
    if (bulkBusy || !authenticated || authExpired || !bulkSelectedMessages.length || !['inbox', 'sent', 'archive', 'starred', 'label'].includes(activeSection)) return;
    if (bulkHasDraftSelection) {
      notify(t('mail.bulkDraftRestriction'), 'info');
      return;
    }
    if (activeSection === 'label' && !activeLabelId) return;
    const archiveAction = action === 'archive' || action === 'unarchive';
    const authGeneration = workspaceAuthGeneration;
    focusBulkGroup();
    pending = true;
    try {
      const selected = bulkSelectedMessages;
      const validSelectedIds = selected.map((message) => message.id);
      if (!validSelectedIds.length) {
        selectedMessageIds = [];
        bulkThreadScope = 'selected';
        return;
      }
      if (action === 'archive' || action === 'unarchive' || action === 'trash' || action === 'unread') {
        if (selectedMessageId && validSelectedIds.includes(selectedMessageId)) readActivation.suppress(selectedMessageId);
      }
      const selectedThreadKeys = selected.map((message) => message.threadKey).filter((key): key is string => Boolean(key));
      const mixedView = activeSection === 'starred' || activeSection === 'label';
      const threadScope = !mixedView && bulkThreadScope !== 'selected' && selectedThreadKeys.length ? bulkThreadScope : 'selected';
      const threadKeys = threadScope === 'selected' ? [] : selectedThreadKeys;
      const scope: MailboxMutationScope = {
        section: activeSection as MailboxMutationScope['section'],
        identityFilter: mailIdentityFilter,
        threadScope,
        ...(activeSection === 'inbox' ? { category: inboxCategory } : {}),
        ...(activeSection === 'label' ? { labelId: activeLabelId! } : {}),
        ...(threadScope === 'filtered' ? { query: searchQuery, filter: mailFilter } : {})
      };
      if (action === 'read' || action === 'unread') {
        const intent = bulkActionKey(threadScope);
        await flagController.flush();
        // A reset can retire the queue while its old request is still settling.
        // Auth recovery owns feedback for an expired or replaced session.
        if (!authenticated || authExpired || authGeneration !== workspaceAuthGeneration) return;
        if (pagingDisabled || isTurningCurrentPage() || !bulkCanMutateMessages ||
            intent !== bulkActionKey(bulkThreadScope)) {
          bulkThreadScope = 'selected';
          notify(t('notify.bulkSelectionChanged'), 'warning');
          return;
        }
      }
      const perform=()=>mutateMailbox(action, validSelectedIds, threadKeys, scope);
      const result = action==='trash'?await protectBulkRemoval(validSelectedIds,threadScope!=='selected',perform):await perform();
      if (archiveAction && authGeneration !== workspaceAuthGeneration) {
        workspaceSync?.publish({ type: 'mailbox-refresh' });
        void refreshArchiveScope();
        return;
      }
      const metricsScope = result.result.metricsScope.identityFilter;
      if (sameIdentityScope(metricsScope, mailIdentityFilter)) {
        acceptMetrics(result.result.metrics, metricsScope);
      }
      const skippedCount = result.result.skippedCount ?? 0;
      const affectsAttention = skippedCount > 0 || (action === 'trash' && result.result.summaries.some((message) => message.folder === 'sent'));
      if (affectsAttention) notifications.invalidate();
      if (action === 'trash') {
        trashController.invalidate();
        trashLoaded = false;
        const removed = result.result.summaries;
        const retained = deepLinkedMessage;
        if (retained && removed.some((message) => message.id === retained.id)) clearRetainedMessage(retained.id);
        if (removed.some((message) => message.id === selectedMessageId)) await closeMobileDetail();
      } else if (archiveAction) {
        updateRetainedArchive(result.result.summaries);
      } else if (deepLinkedMessage && result.result.summaries.some(({ id }) => id === deepLinkedMessage?.id)) {
        await refreshDeepLinkedMessage(deepLinkedMessage);
      }
      selectedMessageIds = [];
      bulkThreadScope = 'selected';
      await refreshWorkspace(false);
      workspaceSync?.publish({ type: 'mailbox-refresh', ...(affectsAttention ? { delivery: true } : {}) });
      if (archiveAction && authGeneration !== workspaceAuthGeneration) return;
      toastController.dismissPassive();
      if (skippedCount > 0) {
        notify(t('notify.bulkAttentionChanged', { count: skippedCount }), 'warning');
        return;
      }
      notify(
        action === 'archive'
          ? t('notify.bulkArchived')
          : action === 'unarchive'
            ? t('notify.bulkUnarchived')
            : action === 'trash'
              ? t('notify.bulkTrashed')
            : t('notify.bulkUpdated'),
        'success'
      );
    } catch (error) {
      if (!archiveAction || authGeneration === workspaceAuthGeneration) notifyError(error, t('notify.bulkFailed'));
      if (archiveAction && error instanceof ClientApiError && error.code === 'MAILBOX_MESSAGE_NOT_FOUND') void refreshArchiveScope();
    } finally {
      pending = false;
    }
  }

  function reconcileSplitSelectionScope() {
    if (isTurningCurrentPage()) suppressedSelectionScope = mailboxViewScope;
    else if (suppressedSelectionScope !== mailboxViewScope) suppressedSelectionScope = null;
  }

  let mailboxPublication = 0;
  const mailboxController = new MailboxController(fetchMailboxPage, {
    onPage: (page, append, pageNumber) => {
      if (!matchesActiveMailboxScope(page)) return;
      mailboxPublication++;
      reconcileSplitSelectionScope();
      mailboxPageNumber = pageNumber ?? 1;
      applyMailboxPage(page, append);
    },
    onLoading: (loading, append) => {
      if (loading) mailboxError = null;
      mailboxLoading = loading && !append;
      mailboxLoadingMore = loading && append;
    },
    onError: () => { mailboxError = isTurningCurrentPage() ? 'page' : 'load'; },
    onRefreshing: (refreshing) => { mailboxRefreshing = refreshing; if (refreshing) mailboxError = null; }
  });

  async function loadMoreMailbox() {
    if (activeSection === 'trash') { await turnListPage(() => trashController.next()); return; }
    if (!authenticated || authExpired || mailboxLoading || mailboxLoadingMore || activeSection === 'profile') return;
    const section = activeSection;
    await turnListPage(() => mailboxController.loadMore(section, searchQuery, mailFilter, mailboxPages?.[section], mailIdentityFilter, section === 'label' ? activeLabelId : null, section === 'inbox' ? inboxCategory : 'all'));
  }

  async function previousListPage() {
    await turnListPage(() => activeSection === 'trash' ? trashController.previous() : mailboxController.previousPage());
  }

  async function turnListPage(load: () => Promise<boolean>) {
    if (pagingDisabled || turningPageScope !== null || !authenticated || authExpired || pending) return;
    const scope = mailboxViewScope;
    turningPageScope = scope;
    try {
      if (await load() && mailboxViewScope === scope) {
        selectedMessageIds = [];
        bulkThreadScope = 'selected';
        selectedMessageId = null;
        deepLinkedMessage = null;
        mobileDetailOpen = false;
        updateWorkspaceUrl({ messageId: null }, true);
      }
    } finally { turningPageScope = null; }
  }

  function restoreOpenComposer(mode: ComposeMode, draftId?: string | null) {
    if (!composeOpen) return false;
    // Release the reader's modal focus trap before the editor focuses its recipient.
    readerOpen = false;
    window.dispatchEvent(new Event('flaremail:restore-compose'));
    const sameDraft = mode === 'draft' && draftId != null && draftId === composeDraftId;
    if (mode !== 'new' && !sameDraft) {
      toastController.dismissPassive();
      notify(t('compose.existingDraftRestored'));
    }
    return true;
  }

  function openCompose(mode: ComposeMode = 'new', initialInput: ComposeInput | null = null, authority?:WebVerifiedReply,exactDraft?:WebTypedDraft) {
    if(forwardPreview||forwardBusy||failedPanelOpen||failedRecoveryBusy)return;
    draftOpenRequest.cancel();
    if (restoreOpenComposer(mode, initialInput?.draftId)) return;
    if (readerOpen) void closeReader();
    clearForwardFiles();
    toastController.dismissPassive();
    const senderAddressId = selectInitialComposeSenderAddressId(
      mailIdentityOptions.addresses,
      mode,
      mailIdentityFilter,
      initialInput?.senderAddressId
    );
    const nextInitialInput = { ...(initialInput ?? createEmptyComposeInput()), senderAddressId };
    clearComposeAutosaveTimer();
    composeAutosave.reset();
    composeManualPending = false;
    composeAttachmentsBusy = false;
    composeMode = mode;
    composeWriteMode=null;
    composeTypedSnapshot=exactDraft??null;
    replyAuthority=authority;
    composeInitialInput = nextInitialInput;
    composeDraftId = nextInitialInput.draftId;
    composeSubmissionId = crypto.randomUUID();
    composeLiveInput = { ...nextInitialInput };
    composeTouched = false;
    authRecoverySaveRequired = authExpired;
    composeAutosavePending = false;
    draftConflict = null;
    draftConflictLocalEditedAt = null;
    composeAutosaveStatus = nextInitialInput.draftId ? 'saved' : 'idle';
    composeAutosaveMessage = t('compose.typedModeChecking');
    composeLastSavedSignature = nextInitialInput.draftId ? serializeComposeInput(nextInitialInput) : '';
    composeOpen = true;
    void loadComposeModule();
    void detectComposeWriteMode();
  }

  function typedComposeMode(d:WebTypedDraft):ComposeMode{
    // This is a display/editor mode only. Actual send re-reads server lineage
    // at the current revision, including reopened source drafts.
    return d.lineage==='reply'?'reply':d.lineage==='forward'?'forward':'draft';
  }
  function typedComposeInput(d:WebTypedDraft):ComposeInput{
    // The legacy presentation converts the literal untitled label and trims
    // text. The typed selection is authoritative even for those exact values.
    return structuredClone({draftId:d.target.id,expectedUpdatedAt:d.updatedAt,bodyRevision:d.bodyRevision??undefined,attachmentRevision:d.attachmentRevision,
      senderAddressId:d.target.addressId,to:d.content.to,cc:d.content.cc,bcc:d.content.bcc,replyTo:d.content.replyTo,subject:d.content.subject,body:d.content.body,
      html:'',attachments:d.attachments,messageId:null,inReplyTo:d.content.inReplyTo,references:d.content.references});
  }
  async function detectComposeWriteMode(){
    const id=composeSubmissionId,gen=workspaceAuthGeneration;
    const current=()=>composeOpen&&composeSubmissionId===id&&workspaceAuthGeneration===gen&&authenticated&&!authExpired;
    try{
      const mode=await probeWebSendMode();if(!current())return;
      composeWriteMode=mode;readRealProofs(mode.ownerUserId);readTypedDraftProofs(mode.ownerUserId);
      if(composeTouched&&composeAutosaveStatus==='dirty')composeAutosaveMessage=t(mode.mode==='legacy'?'compose.autosavePending':'compose.typedManualSave');
      else if(!composeTouched&&composeAutosaveStatus==='saved')composeAutosaveMessage=t(mode.mode==='legacy'?'compose.draftLoaded':'compose.typedDraftLoaded');
      else if(!composeTouched&&composeAutosaveStatus==='idle')composeAutosaveMessage=t(mode.mode==='legacy'?'compose.autosaveIdle':'compose.typedManualIdle');
    }catch{
      if(current()&&composeAutosaveStatus!=='saving')composeAutosaveMessage=t('compose.typedModeUnavailable');
    }
  }
  type ComposePersisted={message:MailMessage;bodyRevision:string|null;attachments:NonNullable<ComposeInput['attachments']>;attachmentRevision:number;
    legacy?:Extract<RoutedComposeSave,{kind:'legacy'}>['result'];typed?:WebTypedDraft};
  class ComposeExplicitSaveRequired extends Error{}
  async function persistComposeDraft(input:ComposeInput,reason:ComposeSaveReason,current:()=>boolean,knownMode?:WebSendMode):Promise<ComposePersisted>{
    const gen=workspaceAuthGeneration,id=composeSubmissionId,submitted=composeAutosave.sequence.begin();
    const active=()=>current()&&composeOpen&&composeSubmissionId===id&&workspaceAuthGeneration===gen&&authenticated&&!authExpired;
    let mode:WebSendMode;try{mode=knownMode??await probeWebSendMode();}catch{throw new TypedComposeUnavailable();}
    if(!active())throw new LocalizedError(t('compose.typedModeUnavailable'));
    composeWriteMode=mode;
    const captured=$state.snapshot(input),scopeIds=new Set([captured.draftId,composeDraftId].filter((v):v is string=>!!v));
    const real=readRealProofs(mode.ownerUserId).find(p=>scopeIds.has(p.draftId));
    if(real){realResult={kind:'lookup-only',proof:real};throw new LocalizedError(t('compose.realUnknown'));}
    const prior=readTypedDraftProofs(mode.ownerUserId).find(p=>p.draftId===null||scopeIds.has(p.draftId));
    if(prior)throw new TypedDraftLookupRequired(prior);
    // The owner's lock serializes actual legacy/modern writes. Check real
    // send proofs again inside that lock, including a copy's original ID.
    // Modern commit writes its own typed proof, so only legacy needs this
    // additional typed-proof check in the current predicate.
    const writeCurrent=()=>active()&&!webReplyCreateStore(localStorage).list(mode.ownerUserId).length&&!webLookupStore(localStorage).list(mode.ownerUserId).some(p=>scopeIds.has(p.draftId))&&
      (mode.mode!=='legacy'||!webTypedDraftStore(localStorage).list(mode.ownerUserId).some(p=>p.draftId===null||scopeIds.has(p.draftId)));
    let result:RoutedComposeSave;
    try{result=await routeWebComposeSave(mode,composeMode,captured,reason,$state.snapshot(mailIdentityOptions.addresses),webTypedDraftStore(localStorage),writeCurrent);}
    catch(error){
      if(error instanceof TypedDraftLookupRequired&&error.createdHere&&id&&active())typedEditorProof={editorId:id,operationId:error.proof.operationId,isCurrent:submitted.isCurrent};
      throw error;
    }
    if(result.kind==='explicit-required')throw new ComposeExplicitSaveRequired();
    if(!active())throw new LocalizedError(t('compose.typedModeUnavailable'));
    if(result.kind==='legacy')return {legacy:result.result,message:result.result.message,bodyRevision:result.result.bodyRevision??null,attachments:result.result.attachments??[],attachmentRevision:result.result.attachmentRevision??0};
    readTypedDraftProofs(mode.ownerUserId);
    return {typed:result.draft,message:result.draft.message,bodyRevision:result.draft.bodyRevision,attachments:result.draft.attachments,attachmentRevision:result.draft.attachmentRevision};
  }
  function applyComposeSaved(result:ComposePersisted,options?:Parameters<typeof applyMessageDelta>[1]){
    if(result.legacy){applyMessageDelta(result.legacy,options);return;}
    // The typed receipts do not include mailbox metrics. Refresh the actual
    // mailbox rather than inventing counts or a legacy mutation response.
    try{
      if(options?.section)setSectionNow(options.section);
      const change={type:'mailbox-refresh',id:result.message.id} as const;handleWorkspaceSync(change);workspaceSync?.publish(change);
    }catch{notify(t('compose.realRefreshFailed'),'warning',{persistent:true});}
  }
  function announcePendingDraftSave(proof: WebTypedDraftProof) {
    // The matching editor already announces the outcome next to the lookup
    // action. A duplicate persistent warning can cover that action on phones
    // and outlive a successful lookup. Other operations still need a notice.
    if (!realDraftLocked && typedEditorPending?.operationId === proof.operationId) return;
    notify(t('compose.typedSaveUnknown'), 'warning', { persistent: true });
  }
  function typedSaveFailure(error:unknown){
    if(error instanceof TypedDraftLookupRequired){
      if(error.createdHere&&typedEditorProof?.editorId===composeSubmissionId&&typedEditorProof?.operationId===error.proof.operationId)realSaveUncertain=true;
      composeAutosaveStatus='error';composeAutosaveMessage=t('compose.typedSaveUnknown');
      try{readTypedDraftProofs(error.proof.ownerUserId);}catch{}
      announcePendingDraftSave(error.proof);return true;
    }
    if(error instanceof TypedComposeUnavailable||error instanceof ClientApiError&&error.code==='WEB_TYPED_DRAFT_REQUIRED'){
      composeAutosaveStatus='error';composeAutosaveMessage=t('compose.typedUnsupported');notify(composeAutosaveMessage,'warning',{persistent:true});return true;
    }
    return false;
  }

  async function loadComposeModule() {
    if (ComposeModal || composeModuleLoading) return;
    composeModuleLoading = true;
    try {
      ComposeModal = (await import('$lib/components/mail/ComposeModal.svelte')).default;
    } catch {
      if (composeOpen) {
        resetComposeState();
        notify(t('compose.loadEditorFailed'), 'error');
      }
    } finally {
      composeModuleLoading = false;
    }
  }

  async function closeCompose(latestInput?: ComposeInput) {
    if(realReview||realReviewPending||forwardCopyBusy)return;
    if(realDraftLocked||typedDraftLocked||realSaveUncertain){resetComposeState();return;}
    if (composeManualPending) return;
    clearComposeAutosaveTimer();
    if (latestInput) {
      composeLiveInput = withComposePersistence(latestInput, {
        draftId: composeLiveInput?.draftId ?? composeDraftId,
        expectedUpdatedAt: composeLiveInput?.expectedUpdatedAt,
        bodyRevision: composeLiveInput?.bodyRevision
      });
    }
    if (authExpired) {
      const input = composeLiveInput ? withCurrentComposePersistence(composeLiveInput) : null;
      const hasUnsavedContent = Boolean(
        input && hasComposeContent(input) && serializeComposeInput(input) !== composeLastSavedSignature
      );
      if (!hasUnsavedContent) {
        resetComposeState();
        notify(t('notify.composeClosed'), 'info');
        return;
      }
      composeClosePending = false;
      composeAutosaveStatus = 'error';
      composeAutosaveMessage = t('compose.authExpiredDraftPreserved');
      return;
    }
    composeClosePending = true;
    let savedBeforeClose = false;

    if (composeSavePromise) await composeSavePromise;
    if (!composeOpen) return;
    if (draftConflict) {
      composeClosePending = false;
      return;
    }

    while (composeOpen) {
      const input = composeLiveInput ? withCurrentComposePersistence(composeLiveInput) : null;
      const signature = serializeComposeInput(input);
      if (!input || !hasComposeContent(input) || signature === composeLastSavedSignature) break;

      composeAutosavePending = true;
      composeAutosaveStatus = 'saving';
      composeAutosaveMessage = t('compose.savingBeforeClose');
      const save = composeAutosave.sequence.begin();
      try {
        const result = await persistComposeDraft(input,'close',()=>save.isActive());
        if (!save.isActive()) return;
        applyComposeSaved(result);
        savedBeforeClose = true;
        if (save.isCurrent()) {
          syncComposeDraftState(
            result.message,
            t('compose.savedBeforeClose', { date: formatComposeSavedAt(result.message.sentAt, i18n.locale) }),
            result.bodyRevision,
            result.attachments,
            result.attachmentRevision,result.typed
          );
        } else if (composeLiveInput) {
          composeDraftId = result.message.id;
          composeTypedSnapshot=result.typed??null;
          composeLiveInput = mergeSavedDraftMetadata(
            composeLiveInput,
            result.message,
            result.bodyRevision,
            result.attachments,
            result.attachmentRevision
          );
          composeLastSavedSignature = serializeComposeInput(result.typed?typedComposeInput(result.typed):{ ...input, draftId: result.message.id, bodyRevision: result.bodyRevision ?? undefined });
          if(result.typed){
            // This explicit save captured a prior revision. Do not implicitly
            // issue another typed write for subsequent keystrokes on close.
            composeTouched=true;composeAutosaveStatus='dirty';composeAutosaveMessage=t('compose.typedManualSave');composeClosePending=false;return;
          }
        }
      } catch (error) {
        if(typedSaveFailure(error)){composeClosePending=false;return;}
        const conflict = draftConflictFromError(error, input);
        if (conflict) {
          draftConflict = conflict;
          draftConflictLocalEditedAt = new Date().toISOString();
        }
        composeAutosaveStatus = 'error';
        composeAutosaveMessage = authExpired
          ? t('compose.authExpiredDraftPreserved')
          : displayError(error, t('compose.saveBeforeCloseFailed'));
        if (!authExpired) notify(composeAutosaveMessage, 'error');
        composeClosePending = false;
        return;
      } finally {
        if (save.isActive()) composeAutosavePending = false;
      }
    }

    resetComposeState();
    notify(savedBeforeClose ? t('notify.composeSavedBeforeClose') : t('notify.composeClosed'), savedBeforeClose ? 'success' : 'info');
  }

  function discardCompose() {
    if(realComposerLocked)return;
    resetComposeState();
    notify(t('notify.composeDiscarded'), 'warning');
  }

  async function handleLogin(payload: LoginInput) {
    pending = true;
    loginError = '';

    try {
      const result = await createSession(payload);

      if (!result.workspace) {
        throw new LocalizedError(t('notify.loginMissingWorkspace'));
      }

      const draftTarget = urlSection === 'drafts' ? urlMessageId : null;
      applyWorkspaceSnapshot(result.workspace, {
        section: draftTarget ? 'drafts' : 'inbox',
        preferredMessageId: draftTarget ?? (desktopSplitReader ? result.workspace.activePage.messages[0]?.id ?? null : null),
        clearMailView: true,
        resetUserScoped: true,
        syncUrl: !draftTarget
      });
      clearClientAuthExpired();
      authExpired = false;
      authRecoveryError = '';
      authSessionSync?.publish({ type: 'authenticated' });
      workspaceAnnouncement = t('notify.loggedIn');
    } catch (error) {
      loginError = displayError(error, t('auth.loginFailed'));
      notifyError(error, t('auth.loginFailed'));
    } finally {
      pending = false;
    }
  }

  async function handleLogout() {
    pending = true;

    try {
      const result = await deleteSession();
      workspaceSync?.publish({ type: 'session-ended' });
      resetWorkspace();
      if (result.logoutUrl) {
        window.location.assign(result.logoutUrl);
        return;
      }
      await goto(buildWorkspaceUrl(currentWorkspaceUrl, {
        section: 'inbox', query: '', filter: 'all', messageId: null
      }), { replaceState: true, reset: false });
      notify(t('notify.loggedOut'), 'success');
    } catch (error) {
      notifyError(error, t('notify.logoutFailed'));
    } finally {
      pending = false;
    }
  }

  async function saveProfile(nextProfile: UserProfile) {
    pending = true;
    profileStatus = '';

    try {
      const result = await updateProfile(nextProfile);

      profile = result.profile ?? profile;
      if (result.metrics) await acceptMutationMetrics(result.metrics, null);
      profileStatus = t('notify.profileSaved');
      notify(t('notify.profileUpdated'), 'success');
      return profile;
    } catch (error) {
      profileStatus = displayError(error, t('notify.saveFailed'));
      notifyError(error, t('notify.profileSaveFailed'));
      return null;
    } finally {
      pending = false;
    }
  }

  async function saveDraft(input: ComposeInput, action: 'manual' | 'copy' | 'overwrite' = 'manual') {
    if(realComposerLocked)return;
    const conflict = draftConflict;
    if (!composeOpen || authExpired || composeAttachmentsBusy || composeBusy) return;
    if (action === 'manual' ? conflict : !conflict) return;
    // A new save supersedes an outstanding conflict-detail read, even
    // while we retain its conflict for recovery from a failed write.
    draftResolution += 1;
    clearComposeAutosaveTimer();
    const save = composeAutosave.sequence.begin();
    const editorId = composeSubmissionId;
    const active = () => save.isActive() && composeOpen && editorId === composeSubmissionId;
    // Freeze the command before the overwrite GET as well as the save POST.
    const submitted = $state.snapshot(withCurrentComposePersistence(input));
    let request: ComposeInput = submitted;
    composeManualPending = true;
    composeAutosaveStatus = 'saving';
    composeAutosaveMessage = t('compose.statusSaving');

    try {
      if (action === 'copy') {
        request = {
          ...submitted, draftId: undefined, expectedUpdatedAt: undefined, bodyRevision: undefined,
          attachments: [], attachmentRevision: 0, saveAsCopy: true
        };
      } else if (action === 'overwrite' && conflict) {
        const current = await fetchDraftDetail(conflict.id, undefined, { activeOnly: true });
        if (!active() || conflict !== draftConflict) return;
        if (current.message.id !== conflict.id || current.message.sentAt !== conflict.sentAt) {
          draftConflict = { id: conflict.id, sentAt: current.message.sentAt };
          composeAutosaveStatus = 'error';
          composeAutosaveMessage = t('compose.conflictAutosave');
          return;
        }
        request = {
          ...submitted, draftId: conflict.id, expectedUpdatedAt: conflict.sentAt, overwrite: true,
          bodyRevision: current.bodyRevision ?? undefined, attachmentRevision: current.attachmentRevision
        };
      }
      const result = await persistComposeDraft(request,'manual',active);
      if (!active() || conflict !== draftConflict || !composeLiveInput) return;
      if (!result.message?.id || (request.draftId && result.message.id !== request.draftId)
        || (request.saveAsCopy && result.message.id === submitted.draftId)) {
        throw new ClientApiError(200, 'INVALID_RESPONSE', t('compose.saveUnknown'));
      }
      draftConflict = null;
      draftConflictLocalEditedAt = null;
      if (!save.isCurrent()) {
        // Save the baseline that actually reached the server. Never promote
        // later keystrokes to saved or replay copy/overwrite on autosave.
        const withReceipt = (value: ComposeInput) => mergeSavedDraftMetadata(
          value, result.message, result.bodyRevision, result.attachments, result.attachmentRevision
        );
        composeDraftId = result.message.id;
        composeTypedSnapshot=result.typed??null;
        composeLastSavedSignature = serializeComposeInput(result.typed?typedComposeInput(result.typed):withReceipt(submitted));
        composeLiveInput = withReceipt(composeLiveInput);
        composeTouched = serializeComposeInput(composeLiveInput) !== composeLastSavedSignature;
        composeAutosaveStatus = composeTouched ? 'dirty' : 'saved';
        composeAutosaveMessage = composeTouched ? t(result.typed?'compose.typedManualSave':'compose.autosaveQueued') : t('compose.statusSaved');
        applyComposeSaved(result);
        return;
      }

      applyComposeSaved(result, {
        section: 'drafts',
        preferredMessageId: result.message.id,
        clearMailView: true
      });
      resetComposeState();
      notify(request.draftId ? t('notify.draftUpdated') : t('notify.draftSaved'), 'success');
    } catch (error) {
      if (!active()) return;
      if(typedSaveFailure(error))return;
      // A failed preflight GET has no uncertain write to reconcile.
      const preflight = action === 'overwrite' && !request.overwrite;
      const nextConflict = preflight ? null : draftConflictFromError(error, request);
      if (nextConflict) {
        draftConflict = nextConflict;
        draftConflictLocalEditedAt = new Date().toISOString();
      }
      const fallback = preflight ? t('notify.loadServerDraftFailed') : t('notify.draftSaveFailed');
      composeAutosaveStatus = 'error';
      composeAutosaveMessage = nextConflict
        ? t(nextConflict.sentAt ? 'compose.conflictAutosave' : 'compose.saveUnknown')
        : displayError(error, fallback);
      notifyError(error, fallback);
    } finally {
      if (active()) composeManualPending = false;
    }
  }

  async function performAutosaveDraft() {
    const liveInput = composeLiveInput;

    if (composeWriteMode?.mode!=='legacy'||authExpired || realComposerLocked || authRecoverySaveRequired || composeManualPending || composeAttachmentsBusy || !liveInput || !composeOpen || draftConflict) {
      return;
    }

    const input = withCurrentComposePersistence(liveInput);
    const signature = serializeComposeInput(input);

    if (!hasComposeContent(input) || signature === composeLastSavedSignature) {
      return;
    }

    composeAutosavePending = true;
    composeAutosaveStatus = 'saving';
    composeAutosaveMessage = t('compose.autosaving');
    const save = composeAutosave.sequence.begin();

    try {
      const result = await persistComposeDraft(input,'autosave',()=>save.isActive());

      if (!save.isActive()) return;
      applyComposeSaved(result);
      if (save.isCurrent()) {
        syncComposeDraftState(
          result.message,
          t('compose.autosavedAt', { date: formatComposeSavedAt(result.message.sentAt, i18n.locale) }),
          result.bodyRevision,
          result.attachments,
          result.attachmentRevision
        );
      } else {
        composeDraftId = result.message.id;
        if (composeLiveInput) {
          composeLiveInput = mergeSavedDraftMetadata(
            composeLiveInput,
            result.message,
            result.bodyRevision,
            result.attachments,
            result.attachmentRevision
          );
        }
        composeLastSavedSignature = serializeComposeInput({ ...input, draftId: result.message.id, bodyRevision: result.bodyRevision ?? undefined });
        composeTouched = true;
        composeAutosaveStatus = 'dirty';
        composeAutosaveMessage = t('compose.autosaveQueued');
      }
    } catch (error) {
      if (save.isActive()) {
        if(error instanceof ComposeExplicitSaveRequired){composeAutosaveStatus='dirty';composeAutosaveMessage=t('compose.typedManualSave');return;}
        if(typedSaveFailure(error))return;
        const conflict = draftConflictFromError(error, input);
        if (conflict) {
          draftConflict = conflict;
          draftConflictLocalEditedAt = new Date().toISOString();
        }
        composeAutosaveStatus = 'error';
        composeAutosaveMessage = displayError(error, t('compose.autosaveFailed'));
      }
    } finally {
      if (save.isActive()) composeAutosavePending = false;
    }
  }

  async function autosaveDraft() {
    if (composeSavePromise) return composeSavePromise;
    const operation = performAutosaveDraft();
    composeSavePromise = operation;
    try {
      await operation;
    } finally {
      if (composeSavePromise === operation) composeSavePromise = null;
    }
  }

  // The actual attachment mutation, not just its preceding draft save, must
  // share the owner's admission lock. A stale rendered composer is not proof
  // that another tab has no uncertain create, PATCH or send.
  function assertDraftMutationProofs(owner:string,draftId:string|undefined,potentialUnknownDraft=true){
    const typed=webTypedDraftStore(localStorage).list(owner).find(p=>p.draftId===draftId||(potentialUnknownDraft&&p.draftId===null));
    if(typed)throw new TypedDraftLookupRequired(typed);
    const real=readRealProofs(owner).find(p=>p.draftId===draftId);
    if(real){realResult={kind:'lookup-only',proof:real};throw new LocalizedError(t('compose.realUnknown'));}
    if(!potentialUnknownDraft)return;
    // A lost reply-create result has no known destination ID. Do not mutate
    // a draft while this owner's possible new source draft is unresolved.
    try{replyProofs=webReplyCreateStore(localStorage).list(owner);replyStorageUnavailable=false;}
    catch{replyStorageUnavailable=true;throw new LocalizedError(t('compose.replyStorageUnavailable'));}
    if(replyProofs.length)throw new LocalizedError(t('compose.replyVerificationFailed'));
  }
  async function mutateComposeAttachment(observed:ComposeInput,mutation:()=>Promise<DraftAttachmentResponse>,intent?:WebReadyFileIntent):Promise<DraftAttachmentResponse>{
    const gen=workspaceAuthGeneration,editor=composeSubmissionId,scope=observed.draftId,expectedMode=composeWriteMode;
    const current=()=>authenticated&&!authExpired&&workspaceAuthGeneration===gen&&composeOpen&&composeSubmissionId===editor&&
      !draftConflict&&!!scope&&composeDraftId===scope&&composeLiveInput?.draftId===scope&&
      (composeLiveInput.attachmentRevision??0)===(observed.attachmentRevision??0)&&
      composeLiveInput.expectedUpdatedAt===observed.expectedUpdatedAt;
    try{
      const mode=await probeWebSendMode();
      if(!current()||!expectedMode||expectedMode.mode!==mode.mode||expectedMode.ownerUserId!==mode.ownerUserId||expectedMode.schemaVersion!==mode.schemaVersion)
        throw new LocalizedError(t('compose.draftUnavailable'));
      if(mode.mode==='real-v2'){
        const snapshot=composeTypedSnapshot;
        const active=()=>current()&&composeTypedSnapshot===snapshot;
        if(!snapshot||!intent||!editor||snapshot.ownerUserId!==mode.ownerUserId||snapshot.target.id!==scope||
          snapshot.updatedAt!==observed.expectedUpdatedAt||snapshot.bodyRevision!==(observed.bodyRevision??null)||snapshot.attachmentRevision!==(observed.attachmentRevision??0))
          throw new TypedComposeUnavailable();
        assertDraftMutationProofs(mode.ownerUserId,scope);
        let change:WebReadyFileChange;
        if(intent.action==='add'){
          const file=intent.file;
          if(file.size>8*1024*1024||!webReadyFileName(file.name))throw new LocalizedError(t('compose.typedFileNameInvalid'));
          const bytes=new Uint8Array(await file.arrayBuffer());
          if(bytes.byteLength!==file.size||!active())throw new TypedComposeUnavailable();
          change={action:'add',filename:file.name,contentType:webReadyFileMime(file.type),bytes};
        }else change=intent;
        const addresses=$state.snapshot(mailIdentityOptions.addresses);
        const plan=await prepareWebReadyFileChange(mode,snapshot,change,addresses);
        if(!active())throw new TypedComposeUnavailable();
        const store=webTypedDraftStore(localStorage);
        // Keep the exact proof before the one binary frame. The typed store
        // checks its own pending operations under the shared owner lock,
        // and the other two lanes are checked here within that same lock.
        const writeCurrent=()=>active()&&!webReplyCreateStore(localStorage).list(mode.ownerUserId).length&&
          !webLookupStore(localStorage).list(mode.ownerUserId).some(p=>p.draftId===scope);
        const result=await commitWebTypedDraft(mode,plan,store,addresses,undefined,writeCurrent);
        const unclear=()=>{
          const error=new TypedDraftLookupRequired(result.proof,true);
          // Ready-file operations change only attachment metadata. Text
          // may already be dirty before admission (or during preparation
          // of an add), even if no keystroke follows the network request.
          if(active())typedEditorProof={editorId:editor,operationId:result.proof.operationId,isCurrent:()=>false};
          else if(authenticated&&!authExpired)void refreshRealProofs();
          return error;
        };
        if(result.kind!=='saved'||!active())throw unclear();
        // Readback moves only attachment metadata. The child's ordinary
        // merger keeps all local edits made after the saved snapshot.
        try{store.dismiss(result.proof);}catch{throw unclear();}
        const d=result.draft;
        composeTypedSnapshot=d;
        composeLastSavedSignature=serializeComposeInput(typedComposeInput(d));
        try{readTypedDraftProofs(mode.ownerUserId);}catch{notify(t('compose.typedStorageUnavailable'),'warning',{persistent:true});}
        applyComposeSaved({typed:d,message:d.message,bodyRevision:d.bodyRevision,attachments:d.attachments,attachmentRevision:d.attachmentRevision});
        return {attachments:d.attachments,attachmentRevision:d.attachmentRevision,draftUpdatedAt:d.updatedAt};
      }
      return await withWebDraftMutationLock(mode.ownerUserId,false,async()=>{
        if(!current())throw new LocalizedError(t('compose.draftUnavailable'));
        assertDraftMutationProofs(mode.ownerUserId,scope);
        const result=await mutation();
        if(!current()){
          // The server may already have applied this write. Only the same
          // surviving editor may surface its now-unverified revision; never
          // hand the old result to a newly opened composer or retry it.
          if(composeOpen&&composeSubmissionId===editor&&composeDraftId===scope){
            draftConflict??={id:scope!,sentAt:''};
            composeAutosaveStatus='error';composeAutosaveMessage=t('compose.saveUnknown');
          }
          throw new LocalizedError(t('compose.saveUnknown'));
        }
        return result;
      });
    }catch(error){
      if(error instanceof TypedDraftLookupRequired&&current())typedSaveFailure(error);
      throw error;
    }
  }

  async function prepareComposeAttachments(input: ComposeInput,lane:'legacy'|'modern') {
    if (authExpired) throw new ClientApiError(401, 'AUTH_SESSION_EXPIRED', t('auth.sessionExpiredTitle'));
    const expected=composeWriteMode,editor=composeSubmissionId,gen=workspaceAuthGeneration;
    const sameMode=(mode:WebSendMode|null)=>!!mode&&!!expected&&mode.mode===expected.mode&&mode.ownerUserId===expected.ownerUserId&&mode.schemaVersion===expected.schemaVersion;
    const current=()=>authenticated&&!authExpired&&composeOpen&&composeSubmissionId===editor&&workspaceAuthGeneration===gen&&sameMode(composeWriteMode);
    if(!expected||!editor||(expected.mode==='real-v2'?'modern':'legacy')!==lane)throw new LocalizedError(t('compose.typedFileLaneChanged'));
    clearComposeAutosaveTimer();
    const pendingSave = composeSavePromise;
    if (pendingSave) await pendingSave;
    if (draftConflict || !current() || composeBusy || realComposerLocked || (pendingSave && composeAutosaveStatus === 'error')) {
      throw new LocalizedError(t('compose.draftUnavailable'));
    }
    // An upload's explicit pre-save belongs to the exact rendered lane. A
    // fresh server mode change must stop BEFORE a legacy or modern save, not
    // after a draft has already been created or changed in the wrong lane.
    const mode=await probeWebSendMode();
    if(!current()||!sameMode(mode))throw new LocalizedError(t('compose.typedFileLaneChanged'));
    if (pendingSave && composeLiveInput) input = mergePreparedComposeInput(input, composeLiveInput);
    composeAutosavePending = true;
    composeAutosaveStatus = 'saving';
    composeAutosaveMessage = t('compose.preparingAttachments');
    try {
      const result = await persistComposeDraft(withCurrentComposePersistence(input),'attachment',current,mode);
      if(!current())throw new LocalizedError(t('compose.draftUnavailable'));
      applyComposeSaved(result);
      syncComposeDraftState(
        result.message,
        t('compose.attachmentsReady'),
        result.bodyRevision,
        result.attachments,
        result.attachmentRevision,result.typed
      );
      return composeLiveInput!;
    } catch (error) {
      if(!current())throw error;
      if(typedSaveFailure(error))throw error;
      const conflict = draftConflictFromError(error, input);
      if (conflict) {
        draftConflict = conflict;
        draftConflictLocalEditedAt = new Date().toISOString();
      }
      composeAutosaveStatus = 'error';
      composeAutosaveMessage = displayError(error, t('compose.prepareAttachmentsFailed'));
      throw error;
    } finally {
      if(composeSubmissionId===editor&&workspaceAuthGeneration===gen)composeAutosavePending = false;
    }
  }

  function readRealProofs(owner:string){
    // Read through storage, never rely on the rendered list or storage-event
    // delivery. Applies to every send lane, even a legacy schema rollback.
    if(realOwner!==owner){realOwner=owner;realProofs=[];typedDraftProofs=[];typedInactive=null;replyInactive=null;}
    try{realProofs=webLookupStore(localStorage).list(owner);realStorageUnavailable=false;return realProofs;}
    catch{realStorageUnavailable=true;throw new LocalizedError(t('compose.realStorageUnavailable'));}
  }
  function readTypedDraftProofs(owner:string){
    try{typedDraftProofs=webTypedDraftStore(localStorage).list(owner);typedDraftStorageUnavailable=false;return typedDraftProofs;}
    catch{typedDraftStorageUnavailable=true;throw new LocalizedError(t('compose.typedStorageUnavailable'));}
  }
  async function checkTypedDraftProof(proof:WebTypedDraftProof){
    if(proof.kind==='failed-abandon')return checkFailedRecoveryProof(proof);
    if(typedDraftLookupBusy||realReviewPending||replyBusy||authExpired)return;
    const gen=workspaceAuthGeneration,editor=composeSubmissionId,origin=currentWorkspaceUrl.href;
    const current=()=>authenticated&&!authExpired&&workspaceAuthGeneration===gen;
    typedDraftLookupBusy=true;
    try{
      const mode=await probeWebSendMode();if(!current()||mode.ownerUserId!==proof.ownerUserId)return;
      const store=webTypedDraftStore(localStorage);
      const pinned=store.list(mode.ownerUserId).find(p=>JSON.stringify(p)===JSON.stringify(proof));
      if(!pinned)throw new LocalizedError(t('compose.typedSaveUnknown'));
      const result=await lookupWebTypedDraft(mode,pinned,$state.snapshot(mailIdentityOptions.addresses),undefined,current);
      if(!current())return;
      if(result.kind==='lookup-only'){announcePendingDraftSave(proof);return;}
      if(result.kind==='committed-inactive'){typedInactive=result;return;}
      store.dismiss(result.proof);readTypedDraftProofs(mode.ownerUserId);
      const d=result.draft;
      const action=typedRecoveryAction(pinned,composeOpen&&editor===composeSubmissionId?editor:undefined,composeDraftId,composeMode,typedEditorProof);
      if(action!=='preserve'){
        realSaveUncertain=false;typedEditorProof=null;composeWriteMode=mode;
        if(action==='adopt'||!composeLiveInput)syncComposeDraftState(d.message,t('compose.statusSaved'),d.bodyRevision,d.attachments,d.attachmentRevision,d);
        else{
          composeDraftId=d.target.id;
          composeTypedSnapshot=d;
          composeLiveInput=mergeSavedDraftMetadata(composeLiveInput,d.message,d.bodyRevision,d.attachments,d.attachmentRevision);
          composeLastSavedSignature=serializeComposeInput(typedComposeInput(d));
          // Metadata-only file recovery must retain the actual saved
          // baseline and never classify preexisting local text as saved.
          // Pending recipient chips remain in the child and still require
          // explicit confirmation even if the parent's committed fields match.
          const clean=pinned.kind.startsWith('file-')&&serializeComposeInput(composeLiveInput)===composeLastSavedSignature;
          composeTouched=!clean;composeAutosaveStatus=clean?'saved':'dirty';
          composeAutosaveMessage=t(clean?'compose.statusSaved':'compose.typedManualSave');
        }
      }else if(!composeOpen&&editor===composeSubmissionId&&origin===currentWorkspaceUrl.href){
        openCompose(typedComposeMode(d),typedComposeInput(d),undefined,d);
      }else if(composeOpen&&editor===composeSubmissionId&&!realSaveUncertain&&!typedDraftLocked){
        // A different tab/editor's result must never overwrite these local
        // fields simply because both were new drafts without an assigned ID.
        composeAutosaveStatus='dirty';composeAutosaveMessage=t('compose.typedManualSave');
      }
      applyComposeSaved({typed:d,message:d.message,bodyRevision:d.bodyRevision,attachments:d.attachments,attachmentRevision:d.attachmentRevision});
      notify(t('compose.typedRecovered'),'success');
    }catch{if(current())announcePendingDraftSave(proof);}
    finally{typedDraftLookupBusy=false;}
  }
  function dismissTypedInactive(){
    const result=typedInactive;
    if(!result||result.proof.ownerUserId!==realOwner||authExpired)return;
    try{webTypedDraftStore(localStorage).dismiss(result.proof);typedInactive=null;readTypedDraftProofs(result.proof.ownerUserId);}
    catch{notify(t('compose.typedStorageUnavailable'),'warning',{persistent:true});}
  }
  async function refreshRealProofs(owner?:string) {
    const gen=workspaceAuthGeneration;
    try {
      const currentOwner=owner??(await probeWebSendMode()).ownerUserId;
      if(gen!==workspaceAuthGeneration||authExpired||!authenticated)return;
      readRealProofs(currentOwner);
      try{replyProofs=webReplyCreateStore(localStorage).list(currentOwner);replyStorageUnavailable=false;}catch{replyProofs=[];replyStorageUnavailable=true;}
      try{readTypedDraftProofs(currentOwner);}catch{}
    } catch { if(gen===workspaceAuthGeneration&&authenticated&&!authExpired)realStorageUnavailable=true; }
  }

  $effect(()=>{
    if(authenticated&&!authExpired){
      untrack(()=>void refreshRealProofs());
      const sync=(event:StorageEvent)=>{if(event.key===null||(event.key.startsWith('flaremail:real-send:v2:')||event.key.startsWith('flaremail:reply-create:v1:')||event.key.startsWith('flaremail:typed-draft:v1:')))void refreshRealProofs();};
      window.addEventListener('storage',sync);
      return ()=>window.removeEventListener('storage',sync);
    }
    untrack(()=>{if(realReview)cancelWebRealReview(realReview);realReview=null;realOwner=null;realProofs=[];realResult=null;realStorageUnavailable=false;closeReplyDialog();closeForwardDialog();closeFailedRecovery();replyProofs=[];replyInactive=null;replyStorageUnavailable=false;replyAuthority=undefined;typedDraftProofs=[];typedDraftStorageUnavailable=false;typedInactive=null;typedEditorProof=null;composeWriteMode=null;composeTypedSnapshot=null;});
  });

  function cancelRealReview(){
    if(realReviewPending||!realReview)return;
    cancelWebRealReview(realReview);realReview=null;
  }
  async function confirmRealReview(){
    const review=realReview;
    if(!review||realReviewPending||authExpired)return;
    realReviewPending=true;
    const gen=workspaceAuthGeneration;
    try{
      const mode=await probeWebSendMode();
      if(mode.mode!=='real-v2'||mode.ownerUserId!==review.preview.ownerUserId||gen!==workspaceAuthGeneration||authExpired||realReview!==review)throw new LocalizedError(t('compose.realVerificationFailed'));
      const result=await withWebDraftMutationLock(mode.ownerUserId,true,async()=>{
        if(gen!==workspaceAuthGeneration||authExpired||realReview!==review)throw new LocalizedError(t('compose.realVerificationFailed'));
        assertDraftMutationProofs(mode.ownerUserId,review.preview.id);
        return confirmWebRealReview(review,webLookupStore(localStorage));
      });
      if(gen!==workspaceAuthGeneration||authExpired)return;
      realReview=null;realResult=result;
      await refreshRealProofs(mode.ownerUserId);
      resetComposeState();
      // Receipt remains authoritative even if a secondary mailbox refresh fails.
      try{const change={type:'mailbox-refresh',delivery:true} as const;handleWorkspaceSync(change);workspaceSync?.publish(change);notifications.invalidate();}
      catch{notify(t('compose.realRefreshFailed'),'warning',{persistent:true});}
    }catch(error){
      if(gen===workspaceAuthGeneration&&!authExpired){
        cancelWebRealReview(review);realReview=null;
        await refreshRealProofs();
        if(typedSaveFailure(error))return;
        notify(t('compose.realVerificationFailed'),'warning',{persistent:true});
      }
    }finally{realReviewPending=false;}
  }
  async function checkRealProof(proof:WebLookupProof){
    if(realReviewPending||authExpired||realReview)return;
    realReviewPending=true;
    const gen=workspaceAuthGeneration;
    try{
      const mode=await probeWebSendMode();
      if(mode.ownerUserId!==proof.ownerUserId||gen!==workspaceAuthGeneration||authExpired)throw new LocalizedError(t('compose.realVerificationFailed'));
      const result=await lookupWebRealSend(proof);
      if(gen===workspaceAuthGeneration&&!authExpired){realResult=result;const change={type:'mailbox-refresh',delivery:true} as const;handleWorkspaceSync(change);workspaceSync?.publish(change);}
    }catch(error){if(gen===workspaceAuthGeneration&&!authExpired)notifyError(error,t('compose.realVerificationFailed'));}
    finally{realReviewPending=false;}
  }
  function closeRealResult(){
    if(realReviewPending||!realResult)return;
    const result=realResult;realResult=null;
    if(result.kind==='terminal'&&result.proof.ownerUserId===realOwner){
      try{
        if(composeDraftId===result.proof.draftId)resetComposeState();
        webLookupStore(localStorage).dismissTerminal(result.proof,result.receipt);void refreshRealProofs(realOwner);
      }
      catch{notify(t('compose.realStorageUnavailable'),'warning',{persistent:true});}
    }
  }

  async function sendMessage(input: ComposeInput) {
    if (authExpired||realComposerLocked) return;
    clearComposeAutosaveTimer();
    sendAnnouncement = '';
    pending = true;
    realReviewPending=true;
    const generation=workspaceAuthGeneration,composeId=composeSubmissionId;
    const current=()=>authenticated&&!authExpired&&generation===workspaceAuthGeneration&&composeOpen&&composeSubmissionId===composeId;

    try {
      const mode=await probeWebSendMode();
      if(!current())return;
      const saving=composeSavePromise;
      if(saving)await saving;
      if(!current()||draftConflict||(mode.mode==='real-v2'&&composeAutosaveStatus==='error'))throw new LocalizedError(t('compose.realVerificationFailed'));
      const candidate=saving&&composeLiveInput?mergePreparedComposeInput(input,composeLiveInput):withCurrentComposePersistence(input);
      const unresolved=pendingTypedProof(webTypedDraftStore(localStorage),mode.ownerUserId,candidate.draftId);if(unresolved)throw new TypedDraftLookupRequired(unresolved);
      const existing=readRealProofs(mode.ownerUserId).find(p=>p.draftId===candidate.draftId);
      if(existing){realResult={kind:'lookup-only',proof:existing};return;}
      if(mode.mode==='real-v2'){
        const review=await prepareWebComposerReview(mode,composeMode,$state.snapshot(candidate),$state.snapshot(mailIdentityOptions.addresses),current,d=>{
          syncComposeDraftState(d.message,t('compose.statusSaved'),d.bodyRevision,d.attachments,d.attachmentRevision,d);
          applyComposeSaved({typed:d,message:d.message,bodyRevision:d.bodyRevision,attachments:d.attachments,attachmentRevision:d.attachmentRevision});
        },async input=>{
          const saved=await persistComposeDraft(input,'review',current,mode);
          if(!saved.typed)throw new TypedComposeUnavailable();
          return saved.typed;
        },replyAuthority);
        if(!current()){cancelWebRealReview(review);return;}
        realReview=review;
        return;
      }
      const result = await withWebDraftMutationLock(mode.ownerUserId,false,async()=>{
        if(!current())throw new LocalizedError(t('compose.realVerificationFailed'));
        assertDraftMutationProofs(mode.ownerUserId,candidate.draftId);
        return submitMessage(candidate,composeSubmissionId);
      });

      deliveryDetailCache.invalidate(result.message.id);
      // A sent message may reuse its draft id. Drop the draft body snapshot so
      // the sent detail reloads transferred attachment metadata.
      invalidateWorkspaceBodies(result.message.id);

      applyMessageDelta(result, {
        section: 'sent',
        preferredMessageId: result.message.id,
        clearMailView: true,
        removeDraftId: input.draftId ?? composeDraftId
      });
      const deliveryMessage =
        result.message.deliveryResultKind === 'accepted' && (input.draftId ?? composeDraftId)
          ? t('notify.draftSubmitted', { provider: result.message.deliveryProvider ?? t('notify.deliveryService') })
          : result.message.deliveryResultKind === 'accepted'
            ? t('notify.deliverySubmitted', { provider: result.message.deliveryProvider ?? t('notify.deliveryService') })
            : describeDeliveryState(result.message);
      const deliveryTone: ToastTone = result.message.deliveryResultKind === 'accepted' ? 'success' : 'warning';
      resetComposeState();
      if (deliveryTone === 'success') sendAnnouncement = deliveryMessage;
      else notify(deliveryMessage, deliveryTone, { persistent: true });
      notifications.invalidate();
      workspaceSync?.publish({ type: 'message-updated', id: result.message.id, delivery: true });
    } catch (error) {
      if(!current())return;
      if(typedSaveFailure(error))return;
      if(error instanceof WebRealComposeUnsupported){notify(t('compose.realUnsupported'),'warning',{persistent:true});return;}
      if(error instanceof ClientApiError&&['WEB_REAL_SEND_REVIEW_REQUIRED','REAL_SEND_UNAVAILABLE','WEB_REAL_SEND_LOOKUP_REQUIRED'].includes(error.code??'')){notify(t('compose.realVerificationFailed'),'warning',{persistent:true});return;}
      if (error instanceof ClientApiError && ['IDEMPOTENCY_CONFLICT', 'OUTBOUND_UNAVAILABLE', 'DELIVERY_NOT_ACCEPTED'].includes(error.code ?? '')) {
        const change = { type: 'mailbox-refresh', delivery: true } as const;
        handleWorkspaceSync(change);
        workspaceSync?.publish(change);
      } else {
        notifications.invalidate();
      }
      notifyError(error, t('notify.sendFailed'));
    } finally {
      realReviewPending=false;
      pending = false;
    }
  }

  async function retryMessageDelivery(message: MailMessage) {
    const gen=workspaceAuthGeneration;
    pending = true;

    try {
      const mode=await probeWebSendMode();
      if(gen!==workspaceAuthGeneration||authExpired)return;
      if(readTypedDraftProofs(mode.ownerUserId).some(p=>p.draftId===message.id)){notify(t('compose.typedSaveUnknown'),'warning',{persistent:true});return;}
      const existing=readRealProofs(mode.ownerUserId).find(p=>p.draftId===message.id);
      if(existing){realResult={kind:'lookup-only',proof:existing};return;}
      if(mode.mode!=='legacy')throw new LocalizedError(t('compose.realNoRetry'));
      const result = await withWebDraftMutationLock(mode.ownerUserId,false,async()=>{
        if(gen!==workspaceAuthGeneration||authExpired)throw new LocalizedError(t('compose.realVerificationFailed'));
        if(readTypedDraftProofs(mode.ownerUserId).some(p=>p.draftId===message.id))throw new LocalizedError(t('compose.typedSaveUnknown'));
        const proof=readRealProofs(mode.ownerUserId).find(p=>p.draftId===message.id);if(proof){realResult={kind:'lookup-only',proof};throw new LocalizedError(t('compose.realUnknown'));}
        return retryDelivery(message.id);
      });

      deliveryDetailCache.invalidate(result.message.id);

      applyMessageDelta(result, {
        section: 'sent',
        preferredMessageId: result.message.id
      });
      const deliveryMessage =
        result.message.deliveryResultKind === 'accepted'
          ? t('notify.retryAccepted', { subject: result.message.subject, provider: result.message.deliveryProvider ?? t('notify.deliveryService') })
          : result.message.deliveryResultKind === 'queued'
            ? t('notify.retryQueued', { subject: result.message.subject })
            : result.message.deliveryResultKind === 'temporary_failure'
              ? t('notify.retryDelayed', { subject: result.message.subject, error: result.message.deliveryError ?? t('notify.tryLater') })
              : result.message.deliveryResultKind === 'rate_limited'
                ? t('notify.retryRateLimited', { subject: result.message.subject })
                : t('notify.retryFailed', { subject: result.message.subject, error: result.message.deliveryError ?? t('notify.tryLater') });
      const deliveryTone: ToastTone = result.message.deliveryResultKind === 'accepted' ? 'success' : 'warning';
      notify(deliveryMessage, deliveryTone, { persistent: deliveryTone === 'warning' });
      notifications.invalidate();
      workspaceSync?.publish({ type: 'message-updated', id: result.message.id, delivery: true });
    } catch (error) {
      notifications.invalidate();
      if (error instanceof ClientApiError && ['IDEMPOTENCY_CONFLICT', 'OUTBOUND_UNAVAILABLE', 'DELIVERY_NOT_RETRYABLE'].includes(error.code ?? '')) {
        const change = { type: 'message-updated' as const, id: message.id, delivery: true as const };
        handleWorkspaceSync(change);
        workspaceSync?.publish(change);
      }
      notifyError(error, t('notify.retryDeliveryFailed'));
    } finally {
      pending = false;
    }
  }

  function identityKey(identity: MailboxIdentityFilter | null) {
    return identity ? `${identity.kind}:${identity.id}` : 'owner';
  }

  function acceptMetrics(value: WorkspaceMetrics, identity: MailboxIdentityFilter | null) {
    metricsCache.set(identityKey(identity), { value, updatedAt: Date.now() });
    if (!identity) {
      ownerMetricsRequest.cancel();
      ownerMetrics = value;
    }
    if (sameIdentityScope(identity, mailIdentityFilter)) {
      metrics = value;
      metricsIdentity = identity;
    }
  }

  async function acceptMutationMetrics(value: WorkspaceMetrics, identity: MailboxIdentityFilter | null) {
    mailboxController.invalidate();
    metricsRequest.cancel();
    metricsCache.clear();
    acceptMetrics(value, identity);
    if (!sameIdentityScope(identity, mailIdentityFilter)) await refreshMetrics(mailIdentityFilter, true);
  }

  async function refreshMetrics(identity = mailIdentityFilter, force = false) {
    if (!authenticated || authExpired) return;
    const cached = metricsCache.get(identityKey(identity));
    if (cached && sameIdentityScope(identity, mailIdentityFilter)) { metrics = cached.value; metricsIdentity = identity; }
    if (!force && cached && Date.now() - cached.updatedAt < 30_000) return;
    const request = metricsRequest.begin();
    try {
      const result = await fetchMailboxMetrics(identity, request.signal);
      if (request.isCurrent()) acceptMetrics(result.metrics, result.metricsScope.identityFilter);
    } catch (error) {
      if (request.isCurrent()) notifyError(error, t('mail.listError'));
    }
  }

  async function refreshOwnerMetrics(force = false) {
    const cached = metricsCache.get('owner');
    if (!force && cached && Date.now() - cached.updatedAt < 30_000) {
      ownerMetrics = cached.value;
      return;
    }
    if (!authenticated || authExpired) return;
    const request = ownerMetricsRequest.begin();
    try {
      const result = await fetchMailboxMetrics(null, request.signal);
      if (request.isCurrent() && result.metricsScope.identityFilter === null) acceptMetrics(result.metrics, null);
    } catch (error) {
      if (request.isCurrent()) notifyError(error, t('mail.listError'));
    }
  }

  let flagsInterruptedPageRequest = false;

  function applyFlagPatch(id: string, patch: MessagePatch) {
    if (patch.read === undefined && patch.starred === undefined) return;
    const revision = deepLinkedFlagRevisions.get(id) ?? { read: 0, starred: 0 };
    deepLinkedFlagRevisions.set(id, {
      read: revision.read + (patch.read === undefined ? 0 : 1),
      starred: revision.starred + (patch.starred === undefined ? 0 : 1)
    });
    metricsRequest.cancel();
    metricsCache.clear();
    flagsInterruptedPageRequest = mailboxController.patchFlags(id, patch) || flagsInterruptedPageRequest;
    const existing = deepLinkedMessage?.id === id ? deepLinkedMessage : [...mailbox.inbox, ...mailbox.sent, ...mailbox.drafts,
      ...Object.values(mailboxPages ?? {}).flatMap((cached) => cached?.messages ?? [])].find((message) => message.id === id);
    if (existing && patch.read !== undefined && existing.read !== patch.read && existing.folder === 'inbox' && !existing.archivedAt && !existing.quarantinedAt &&
      sameIdentityScope(metricsIdentity, mailIdentityFilter) && messageMatchesIdentity(existing)) {
      metrics = { ...metrics, unreadCount: Math.max(0, metrics.unreadCount + (patch.read ? -1 : 1)) };
    }
    // Hold the visible reader independently when a flag removes its filtered row.
    if (existing && selectedMessageId === id) deepLinkedMessage = { ...existing, ...patch };
    else if (deepLinkedMessage?.id === id) deepLinkedMessage = { ...deepLinkedMessage, ...patch };
    const updated = patchMailboxFlags({ mailbox, mailboxPages, metrics }, id, patch);
    mailbox = updated.mailbox;
    mailboxPages = updated.mailboxPages;
  }

  function messageMatchesIdentity(message: MailMessage) {
    if (!mailIdentityFilter) return true;
    const address = message.folder === 'inbox' ? message.recipientAddressId : message.senderAddressId;
    return mailIdentityFilter.kind === 'address' ? address === mailIdentityFilter.id :
      mailIdentityOptions.addresses.some((item) => item.id === address && item.domainId === mailIdentityFilter?.id);
  }

  const flagController = new MessageFlagsController({
    onPatch: applyFlagPatch,
    onConfirmed: (result, current) => {
      if (current) acceptMetrics(result.metrics, result.metricsScope.identityFilter);
      workspaceSync?.publish({ type: 'message-updated', id: result.message.id });
    },
    onError: (error) => notifyError(error, t('notify.updateMessageFailed')),
    onSettled: () => {
      if (!flagController.busy && authenticated && !authExpired) {
        void refreshMetrics(mailIdentityFilter);
        const refreshPage = flagsInterruptedPageRequest || searchQuery.trim() || mailFilter !== 'all' || activeSection === 'starred';
        flagsInterruptedPageRequest = false;
        const preservePage = mailboxController.takeInterruptedPagePreservation();
        if (refreshPage) scheduleMailboxRefresh(activeSection, searchQuery, mailFilter, 0, mailIdentityFilter, preservePage);
      }
    }
  });

  async function patchMessage(message: MailMessage, patch: MessagePatch, nextBanner?: string, canSend?: () => boolean) {
    const identity = mailIdentityFilter;
    const updated = await flagController.update(message, patch, () => updateMessageFlags(message.id, patch, identity), canSend);
    if (updated && nextBanner) notify(nextBanner, 'success');
  }

  function currentReadContext() {
    const message = selectedMessage;
    const linked = Boolean(message && deepLinkedMessage === message && urlMessageId === message.id);
    return {
      generation: workspaceAuthGeneration,
      scope: readScope(urlState, mailboxPageNumber),
      selectedId: selectedMessageId,
      urlId: urlMessageId,
      message,
      eligible: Boolean(authenticated && !authExpired && !readerBlocked && !readingTrash && activeSection !== 'profile' &&
        searchScope === 'mail' && mailboxViewScope === readUrlScope(urlState) &&
        !isTurningCurrentPage() && (!pagingDisabled || linked) && message && messageMatchesIdentity(message) &&
        deepLinkedRefreshError !== message.id),
      foreground: readDocumentVisible && messageReaderVisible && !composeOpen && !navigationOpen && !aboutOpen &&
        !notifications.open && (!$activeOverlay || readerOpen && $activeOverlay.panel.hasAttribute('data-reader-dialog'))
    };
  }

  async function sendAutomaticRead(claim: NonNullable<ReturnType<typeof readActivation.observe>>) {
    // Do not optimistically mark a message while an unrelated flag write is
    // pending: the opening or its effective scope may change before it settles.
    while (flagController.busy) {
      await flagController.flush();
      if (!readActivation.isCurrent(claim, currentReadContext())) return;
    }
    const context = currentReadContext();
    if (!readActivation.isCurrent(claim, context) || !context.message || context.message.read) return;
    await patchMessage(context.message, { read: true }, undefined,
      () => readActivation.isCurrent(claim, currentReadContext()));
  }

  $effect(() => {
    void readActivationRevision;
    const context = currentReadContext();
    untrack(() => {
      const claim = readActivation.observe(context);
      if (claim) void sendAutomaticRead(claim);
    });
  });

  async function loadServerDraft() {
    if(realComposerLocked)return;
    if (composeBusy || !draftConflict?.id) return;
    const conflict = draftConflict;
    const resolution = ++draftResolution;
    const editor = composeAutosave.sequence.begin();
    const gen=workspaceAuthGeneration;
    const current=()=>resolution===draftResolution&&editor.isCurrent()&&conflict===draftConflict&&composeOpen&&workspaceAuthGeneration===gen&&authenticated&&!authExpired;
    try {
      const mode=await probeWebSendMode();if(!current())return;composeWriteMode=mode;
      if(mode.mode==='real-v2'){
        const d=await readWebTypedDraft(mode,conflict.id,$state.snapshot(mailIdentityOptions.addresses));if(!current())return;
        composeInitialInput=typedComposeInput(d);syncComposeDraftState(d.message,t('compose.serverDraftLoaded'),d.bodyRevision,d.attachments,d.attachmentRevision,d);
        draftConflict=null;draftConflictLocalEditedAt=null;return;
      }
      const { message, bodyRevision, attachments, attachmentRevision } = await fetchDraftDetail(conflict.id);
      if (!current()) return;
      composeInitialInput = composeInputFromSavedDraft(message, bodyRevision, attachments, attachmentRevision);
      syncComposeDraftState(message, t('compose.serverDraftLoaded'), bodyRevision, attachments, attachmentRevision);
      draftConflict = null;
      draftConflictLocalEditedAt = null;
    } catch (error) {
      if (current()) notifyError(error, t('notify.loadServerDraftFailed'));
    }
  }

  async function saveDraftCopy() {
    if(realComposerLocked)return;
    if (composeLiveInput && draftConflict) await saveDraft(composeLiveInput, 'copy');
  }

  async function overwriteServerDraft() {
    if(realComposerLocked)return;
    if (composeLiveInput && draftConflict?.sentAt) await saveDraft(composeLiveInput, 'overwrite');
  }

  async function handleSelectMessage(message: MailMessage) {
    if (!readingTrash && !matchesReaderTarget(message, message.id, targetsDraft(message.id))) {
      notify(t('notify.targetMessageFailed'), 'error');
      return;
    }
    if (message.folder === 'drafts' && !readingTrash && readingLayout === 'list') {
      await handleEditDraft(message);
      return;
    }
    selectedMessageId = message.id;
    mobileDetailOpen = true;
    updateWorkspaceUrl({ messageId: message.id });
    armMessageRead(message);

    if (message.source === 'inbound') {
      await loadInboundDetail(message);
    }
  }

  async function handleSelectThread(thread: MailThread) {
    await handleSelectMessage(thread.sectionLatestMessage);
  }

  async function closeMobileDetail() {
    readActivation.reset();
    readerOpen = false;
    mobileDetailOpen = false;
    selectedMessageId = null;
    updateWorkspaceUrl({ messageId: null }, true);
  }

  function standaloneMessageHref(message: MailMessage) {
    if (message.folder === 'drafts') return null;
    const params = new URLSearchParams();
    for (const key of ['folder', 'q', 'filter', 'category', 'identity', 'label']) {
      const value = currentWorkspaceUrl.searchParams.get(key);
      if (value) params.set(key, value);
    }
    params.set('message', message.id);
    const query = params.toString();
    return `/messages/${encodeURIComponent(message.id)}${query ? `?${query}` : ''}`;
  }

  function persistLayoutPreferences() {
    if (typeof localStorage === 'undefined') return;
    writeLayoutPreferences({ version: 1, sidebarCollapsed, listWidth, density, readingLayout, singleKeyShortcuts }, localStorage);
  }

  function toggleReadingLayout() {
    readingLayout = readingLayout === 'list' ? 'split' : 'list';
    mobileDetailOpen = false;
    updateWorkspaceUrl({ messageId: null }, true);
    persistLayoutPreferences();
  }

  function setDensity(next: DisplayDensity) {
    density = next;
    if (typeof document !== 'undefined') document.documentElement.dataset.density = next;
    persistLayoutPreferences();
  }

  function toggleDensity() {
    setDensity(density === 'comfortable' ? 'compact' : 'comfortable');
  }

  function toggleSidebar() {
    if (rail) {
      notifications.setOpen(false);
      navigationOpen = true;
      return;
    }
    sidebarCollapsed = !sidebarCollapsed;
    persistLayoutPreferences();
  }

  function chooseListWidth(next: number) {
    listWidth = clampListWidth(next, effectiveListWidthRange);
    persistLayoutPreferences();
  }

  function startListResize(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || stopListResize) return;
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    const original = listWidth;
    const start = effectiveListWidth;
    const range = effectiveListWidthRange;
    const { pointerId, clientX } = event;
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(pointerId);
    document.body.classList.add('fm-is-resizing');
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const width = clampListWidth(start + e.clientX - clientX, range);
      listWidth = width === start ? original : width;
    };
    const finish = (e?: Event) => {
      if (e instanceof PointerEvent && e.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      window.removeEventListener('resize', finish);
      handle.removeEventListener('lostpointercapture', finish);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      document.body.classList.remove('fm-is-resizing');
      stopListResize = null;
      if (e?.type !== 'pointerup') listWidth = original;
      else if (listWidth !== original) persistLayoutPreferences();
    };
    stopListResize = finish;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    window.addEventListener('resize', finish);
    handle.addEventListener('lostpointercapture', finish);
  }

  function adjustListWidth(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || stopListResize) return;
    const next = listWidthFromKeyboard(listWidth, event.key, effectiveListWidthRange);
    if (next === null) return;
    event.preventDefault();
    chooseListWidth(next);
  }

  function openReader() {
    if (!selectedMessage) return;
    const message = selectedMessage;
    selectedMessageId = message.id;
    toastController.dismissPassive();
    readerOpen = true;
    armMessageRead(message);
  }

  async function closeReader() {
    readerOpen = false;
    await tick();
    document.getElementById('fm-open-reader-trigger')?.focus();
  }

  async function handleToggleStar(message: MailMessage) {
    await patchMessage(
      message,
      { starred: !message.starred },
      message.starred ? t('notify.unstarred') : t('notify.starred')
    );
  }

  async function handleToggleRead(message: MailMessage) {
    if (message.folder !== 'inbox') {
      return;
    }

    readActivation.suppress(message.id);
    await patchMessage(
      message,
      { read: !message.read },
      message.read ? t('notify.markedUnread') : t('notify.markedRead')
    );
  }

  async function protectBulkRemoval<T>(ids:readonly string[],unbounded:boolean,mutation:()=>Promise<T>):Promise<T>{
    const gen=workspaceAuthGeneration;
    const mode=await probeWebSendMode();
    return withWebDraftMutationLock(mode.ownerUserId,mode.mode==='real-v2',async()=>{
      if(!authenticated||authExpired||gen!==workspaceAuthGeneration)throw new LocalizedError(t('compose.realVerificationFailed'));
      // Expanded thread/empty-trash targets are server-resolved, so no
      // finite client ID list can certify that none of the pending drafts
      // is included. Only exact selected IDs allow a narrower check.
      if(unbounded){
        if(readTypedDraftProofs(mode.ownerUserId).length||readRealProofs(mode.ownerUserId).length||webReplyCreateStore(localStorage).list(mode.ownerUserId).length)
          throw new LocalizedError(t('compose.typedSaveUnknown'));
      }else for(const id of ids)assertDraftMutationProofs(mode.ownerUserId,id,false);
      return mutation();
    });
  }

  async function mutateMailboxRemoval<T>(message:MailMessage,mutation:()=>Promise<T>):Promise<T>{
    // An inbound item is not a draft or its consumed Sent copy; don't block
    // unrelated inbox work on an uncertain composition.
    if(message.entityKind==='inbound')return mutation();
    const generation=workspaceAuthGeneration;
    const mode=await probeWebSendMode();
    return withWebDraftMutationLock(mode.ownerUserId,mode.mode==='real-v2',async()=>{
      if(!authenticated||authExpired||generation!==workspaceAuthGeneration)throw new LocalizedError(t('compose.realVerificationFailed'));
      try{assertDraftMutationProofs(mode.ownerUserId,message.id,message.entityKind==='draft'||message.folder==='drafts'||trashItems.some(i=>i.id===message.id&&i.kind==='draft'));}
      catch(error){if(error instanceof TypedDraftLookupRequired){readTypedDraftProofs(mode.ownerUserId);throw new LocalizedError(t('compose.typedSaveUnknown'));}throw error;}
      return mutation();
    });
  }

  async function handleDeleteMessage(message: MailMessage) {
    readActivation.suppress(message.id);
    pending = true;

    try {
      const result = await mutateMailboxRemoval(message,()=>deleteMessage(message.id));
      if (deepLinkedMessage?.id === result.removedId && selectedMessageId === result.removedId) {
        targetMessageRequest.cancel();
        await closeMobileDetail();
      }
      clearRetainedMessage(result.removedId);
      await acceptMutationMetrics(result.metrics, result.metricsScope.identityFilter);

      const removed = removeMessage(
        { mailbox, mailboxPages, metrics },
        result.removedId,
        result.folder,
        activeSection,
        selectedMessageId,
        sameIdentityScope(result.metricsScope.identityFilter, mailIdentityFilter) ? result.metrics : undefined
      );
      mailbox = removed.snapshot.mailbox;
      mailboxPages = removed.snapshot.mailboxPages;
      metrics = removed.snapshot.metrics;
      trashController.invalidate();
      trashLoaded = false;
      if (readingLayout === 'list' && selectedMessageId === message.id) closeMobileDetail();
      else selectedMessageId = readingLayout === 'list' && !mobileDetailOpen ? null : removed.selectedMessageId;
      if (!sameIdentityScope(result.metricsScope.identityFilter, mailIdentityFilter)) {
        scheduleMailboxRefresh(activeSection, searchQuery, mailFilter, 0, mailIdentityFilter);
      }
      if (activeSection !== 'profile' && activeSection !== 'trash') await refreshWorkspace(false);
      selectedMessageIds = selectedMessageIds.filter((id) => id !== result.removedId);
      if (composeInitialInput?.draftId === message.id) {
        resetComposeState();
      }
      if (result.folder === 'sent') notifications.invalidate();
      workspaceSync?.publish({ type: 'mailbox-refresh', id: result.removedId, ...(result.folder === 'sent' ? { delivery: true } : {}) });

      notify(
        t('notify.movedTrash'),
        'warning',
        {
          timeoutMs: 8_000,
          action: {
            label: t('common.undo'),
            run: async () => {
              const restored = await restoreTrashItem(result.removedId);
              await acceptMutationMetrics(restored.metrics, null);
              trashController.invalidate();
              trashLoaded = false;
              if (restored.originalFolder === 'sent') {
                deliveryDetailCache.invalidate(result.removedId);
                notifications.invalidate();
              }
              workspaceSync?.publish({ type: 'mailbox-refresh', id: result.removedId,
                ...(restored.originalFolder === 'sent' ? { delivery: true } : {}) });
              if (activeSection !== 'trash' && activeSection !== 'profile') await refreshWorkspace(false);
              notify(t('notify.trashUndone'), 'success');
            }
          }
        }
      );
    } catch (error) {
      notifyError(error, t('notify.deleteMessageFailed'));
    } finally {
      pending = false;
    }
  }

  function removeTrashItemFromView(messageId: string) {
    trashItems = trashItems.filter((item) => item.id !== messageId);
    selectedMessageId = trashItems.some((item) => item.id === selectedMessageId)
      ? selectedMessageId
      : trashItems[0]?.id ?? null;
    mobileDetailOpen = Boolean(selectedMessageId);
    updateWorkspaceUrl({ messageId: selectedMessageId }, true);
  }

  async function handleRestoreTrash(message: MailMessage) {
    pending = true;
    try {
      const result = await restoreTrashItem(message.id);
      await acceptMutationMetrics(result.metrics, null);
      removeTrashItemFromView(message.id);
      await trashController.refresh();
      if (result.originalFolder === 'sent') {
        deliveryDetailCache.invalidate(message.id);
        notifications.invalidate();
      }
      workspaceSync?.publish({ type: 'mailbox-refresh', id: message.id,
        ...(result.originalFolder === 'sent' ? { delivery: true } : {}) });
      notify(t('notify.restoredTo', { folder: result.originalFolder === 'archive' ? t('shell.archive') : result.originalFolder === 'sent' ? t('shell.sent') : result.originalFolder === 'drafts' ? t('shell.drafts') : t('shell.inbox') }), 'success');
    } catch (error) {
      notifyError(error, t('notify.restoreFailed'));
    } finally {
      pending = false;
    }
  }

  async function handlePermanentDelete(message: MailMessage) {
    pending = true;
    try {
      const result = await mutateMailboxRemoval(message,()=>permanentlyDeleteTrashItem(message.id));
      await acceptMutationMetrics(result.metrics, null);
      removeTrashItemFromView(message.id);
      await trashController.refresh();
      inboundDetailCache.invalidate(message.id);
      deliveryDetailCache.invalidate(message.id);
      invalidateWorkspaceBodies(message.id);
      workspaceSync?.publish({ type: 'mailbox-refresh', id: message.id });
      notify(
        result.cleanupPending ? t('notify.permanentDeleteCleanupPending') : t('notify.permanentDeleted'),
        'warning',
        { persistent: Boolean(result.cleanupPending) }
      );
    } catch (error) {
      notifyError(error, t('notify.permanentDeleteFailed'));
    } finally {
      pending = false;
    }
  }

  $effect(() => {
    if (activeSection !== 'trash' || authExpired || !trashItems.length) emptyTrashConfirmOpen = false;
  });

  async function handleEmptyTrash() {
    if (!emptyTrashConfirmOpen || activeSection !== 'trash' || pending || authExpired || !trashItems.length) return;
    pending = true;
    try {
      const result = await protectBulkRemoval([],true,()=>emptyTrash());
      await acceptMutationMetrics(result.metrics, null);
      for (const item of trashItems) {
        inboundDetailCache.invalidate(item.id);
        deliveryDetailCache.invalidate(item.id);
        invalidateWorkspaceBodies(item.id);
      }
      trashItems = [];
      trashHasMore = false;
      selectedMessageId = null;
      mobileDetailOpen = false;
      emptyTrashConfirmOpen = false;
      workspaceSync?.publish({ type: 'mailbox-refresh' });
      notify(translateCount(i18n.locale, 'notify.trashEmptied', result.deleted), 'warning');
    } catch (error) {
      notifyError(error, t('notify.emptyTrashFailed'));
    } finally {
      pending = false;
    }
  }

  function closeFailedRecovery(){
    failedRecoveryTask++;failedRecoverySelection=null;failedRecoveryPending=null;failedRecoveryChoice=null;
    failedRecoveryBusy=false;failedRecoveryError='';failedRecoveryUrl='';
  }
  function openFailedRecovery(selection:WebFailedFileRecovery|null,pending:WebTypedDraftProof|null=null){
    if(!authenticated||authExpired||composeOpen||replyChoice||replyPreview||forwardPreview||forwardBusy)return;
    closeFailedRecovery();
    failedRecoverySelection=selection;failedRecoveryPending=pending;failedRecoveryGeneration=workspaceAuthGeneration;failedRecoveryUrl=currentWorkspaceUrl.href;
  }
  function recoveryPanelCurrent(task:number){
    return failedPanelOpen&&task===failedRecoveryTask&&authenticated&&!authExpired&&!composeOpen&&
      workspaceAuthGeneration===failedRecoveryGeneration&&currentWorkspaceUrl.href===failedRecoveryUrl;
  }
  $effect(()=>{
    if(failedPanelOpen&&(!authenticated||authExpired||composeOpen||workspaceAuthGeneration!==failedRecoveryGeneration||currentWorkspaceUrl.href!==failedRecoveryUrl))
      untrack(closeFailedRecovery);
  });
  function cancelFailedRecovery(){if(!failedRecoveryBusy&&!typedDraftLookupBusy)closeFailedRecovery();}
  function selectFailedRecoveryFile(id:string){
    if(failedRecoveryBusy||failedRecoveryPending||failedRecoverySelection?.status!=='failed'||!failedRecoverySelection.failed.some(f=>f.id===id))return;
    failedRecoveryChoice=id;failedRecoveryError='';
  }
  async function refreshFailedRecovery(){
    const selection=failedRecoverySelection,task=failedRecoveryTask;
    const current=()=>recoveryPanelCurrent(task)&&failedRecoverySelection===selection&&!failedRecoveryPending;
    if(!selection||!current()||failedRecoveryBusy||failedRecoveryChoice)return;
    failedRecoveryBusy=true;failedRecoveryError='';
    try{
      const mode=await probeWebSendMode();if(!current())return;
      const refreshed=await refreshWebFailedFileRecovery(mode,selection);
      if(current())failedRecoverySelection=refreshed;
    }catch{if(current())failedRecoveryError=t('compose.failedRecoveryUnavailable');}
    finally{if(task===failedRecoveryTask)failedRecoveryBusy=false;}
  }
  function notifyFailedRecoveryChanged(draftId:string){
    try{const change={type:'mailbox-refresh',id:draftId} as const;handleWorkspaceSync(change);workspaceSync?.publish(change);}
    catch{notify(t('compose.realRefreshFailed'),'warning',{persistent:true});}
  }
  async function abandonSelectedFailedFile(){
    const selection=failedRecoverySelection,id=failedRecoveryChoice,task=failedRecoveryTask;
    const current=()=>recoveryPanelCurrent(task)&&failedRecoverySelection===selection&&!failedRecoveryPending;
    if(!selection||!id||!current()||failedRecoveryBusy)return;
    failedRecoveryBusy=true;failedRecoveryError='';
    try{
      const mode=await probeWebSendMode();if(!current())return;
      if(mode.mode!=='real-v2'||mode.ownerUserId!==selection.ownerUserId||mode.schemaVersion!==selection.schemaVersion)throw new TypedComposeUnavailable();
      assertDraftMutationProofs(mode.ownerUserId,selection.target.id);
      const plan=prepareWebFailedFileAbandon(mode,selection,id),store=webTypedDraftStore(localStorage);
      // The shared proof store handles typed admission in its owner lock.
      // Check the real and reply-create lanes again within that same lock.
      const writeCurrent=()=>current()&&!webReplyCreateStore(localStorage).list(mode.ownerUserId).length&&
        !webLookupStore(localStorage).list(mode.ownerUserId).some(p=>p.draftId===selection.target.id);
      const result=await commitWebFailedFileAbandon(mode,plan,store,undefined,writeCurrent);
      if(!current()){if(authenticated&&!authExpired)void refreshRealProofs();return;}
      failedRecoveryChoice=null;
      if(result.kind==='lookup-only'){failedRecoveryPending=result.proof;readTypedDraftProofs(mode.ownerUserId);return;}
      try{store.dismiss(result.proof);}catch{failedRecoveryPending=result.proof;failedRecoveryError=t('compose.typedStorageUnavailable');return;}
      failedRecoverySelection=result.selection;
      try{readTypedDraftProofs(mode.ownerUserId);}catch{notify(t('compose.typedStorageUnavailable'),'warning',{persistent:true});}
      notifyFailedRecoveryChanged(selection.target.id);
    }catch(error){
      if(current()){
        failedRecoveryChoice=null;
        failedRecoveryError=t(error instanceof TypedDraftLookupRequired?'compose.typedSaveUnknown':'compose.failedRecoveryUnavailable');
        void refreshRealProofs();
      }
    }finally{if(task===failedRecoveryTask)failedRecoveryBusy=false;}
  }
  async function checkFailedRecoveryProof(proof:WebTypedDraftProof){
    if(typedDraftLookupBusy||failedRecoveryBusy||realReviewPending||replyBusy||forwardBusy||authExpired||
      failedPanelOpen&&failedRecoveryPending?.operationId!==proof.operationId)return;
    const gen=workspaceAuthGeneration,origin=currentWorkspaceUrl.href,editor=composeSubmissionId,task=failedRecoveryTask;
    const current=()=>authenticated&&!authExpired&&workspaceAuthGeneration===gen;
    const canShow=()=>current()&&!composeOpen&&composeSubmissionId===editor&&currentWorkspaceUrl.href===origin&&task===failedRecoveryTask;
    typedDraftLookupBusy=true;if(failedPanelOpen)failedRecoveryBusy=true;
    try{
      const mode=await probeWebSendMode();if(!current()||mode.ownerUserId!==proof.ownerUserId)return;
      const store=webTypedDraftStore(localStorage),pinned=store.list(mode.ownerUserId).find(p=>JSON.stringify(p)===JSON.stringify(proof));
      if(!pinned||pinned.kind!=='failed-abandon')throw new TypedComposeUnavailable();
      const r=await lookupWebFailedFileAbandon(mode,pinned,undefined,current);
      if(!current())return;
      if(r.kind==='lookup-only'){
        if(canShow()){if(!failedPanelOpen)openFailedRecovery(null,pinned);failedRecoveryError=t('compose.failedRecoveryUnconfirmed');}
        else notify(t('compose.failedRecoveryUnconfirmed'),'warning',{persistent:true});
        return;
      }
      store.dismiss(r.proof);
      try{readTypedDraftProofs(mode.ownerUserId);}catch{notify(t('compose.typedStorageUnavailable'),'warning',{persistent:true});}
      // This receipt contains no canonical editable draft. Do not use the
      // ordinary save-result adopter, even if another editor is open.
      if(canShow())openFailedRecovery(r.selection);
      else notify(t('compose.failedRecoveryChecked'),'success');
      notifyFailedRecoveryChanged(r.selection.target.id);
    }catch{
      if(current()){
        if(canShow()&&failedPanelOpen)failedRecoveryError=t('compose.failedRecoveryUnconfirmed');
        else notify(t('compose.failedRecoveryUnconfirmed'),'warning',{persistent:true});
      }
    }finally{typedDraftLookupBusy=false;if(task===failedRecoveryTask)failedRecoveryBusy=false;}
  }
  async function openAfterFailedRecovery(){
    const selection=failedRecoverySelection,task=failedRecoveryTask;
    const current=()=>recoveryPanelCurrent(task)&&failedRecoverySelection===selection&&!failedRecoveryPending;
    if(!selection||selection.status!=='clear'||!current()||failedRecoveryBusy)return;
    failedRecoveryBusy=true;failedRecoveryError='';
    try{
      const mode=await probeWebSendMode();if(!current())return;
      if(mode.mode!=='real-v2'||mode.ownerUserId!==selection.ownerUserId||mode.schemaVersion!==selection.schemaVersion)throw new TypedComposeUnavailable();
      assertDraftMutationProofs(mode.ownerUserId,selection.target.id);
      const d=await readWebTypedDraft(mode,selection.target.id,$state.snapshot(mailIdentityOptions.addresses));
      if(!current())return;
      if(d.target.addressId!==selection.target.addressId||d.target.domainId!==selection.target.domainId||
        d.updatedAt!==selection.updatedAt||d.bodyRevision!==selection.bodyRevision||d.attachmentRevision!==selection.attachmentRevision||d.content.attachments.length!==selection.readyCount)
        throw new TypedComposeUnavailable();
      closeFailedRecovery();openCompose(typedComposeMode(d),typedComposeInput(d),undefined,d);
    }catch{if(current())failedRecoveryError=t('compose.failedRecoveryOpenBlocked');}
    finally{if(task===failedRecoveryTask)failedRecoveryBusy=false;}
  }

  async function handleEditDraft(message: MailMessage) {
    if (failedPanelOpen || failedRecoveryBusy || !authenticated || authExpired) return;
    if (restoreOpenComposer('draft', message.id)) return;
    const request = draftOpenRequest.begin();
    const context = currentWorkspaceUrl.href, generation=workspaceAuthGeneration;
    try {
      const mode=await probeWebSendMode();
      if(!request.isCurrent()||currentWorkspaceUrl.href!==context||workspaceAuthGeneration!==generation||!authenticated||authExpired)return;
      if(mode.mode==='real-v2'){
        const current=()=>request.isCurrent()&&currentWorkspaceUrl.href===context&&workspaceAuthGeneration===generation&&authenticated&&!authExpired&&!composeOpen;
        const pending=readTypedDraftProofs(mode.ownerUserId).find(p=>p.kind==='failed-abandon'&&p.draftId===message.id);
        if(pending){if(current())openFailedRecovery(null,pending);return;}
        // Opening a draft reads detail, selection and lineage in sequence.
        // Stop the whole read when its row or folder is no longer current.
        // The editor's writes and receipt lookup have independent lifetimes.
        const read: typeof requestWebTypedDraft = (path, init) =>
          requestWebTypedDraft(path, { ...init, signal: request.signal });
        try{
          const d=await readWebTypedDraft(mode,message.id,$state.snapshot(mailIdentityOptions.addresses),read);
          if(!current())return;
          openCompose(typedComposeMode(d),typedComposeInput(d),undefined,d);return;
        }catch(error){
          // Only the locally verified active detail's incomplete-file signal
          // may lead here. Auth, permissions, malformed detail and normal
          // ready-object selection failures do not enter recovery.
          if(!(error instanceof WebIncompleteDraftFiles)||!current())throw error;
          const selection=await selectWebFailedFileRecovery(mode,$state.snapshot(message),$state.snapshot(mailIdentityOptions.addresses),read);
          if(!current())return;
          if(selection.status==='clear')throw new TypedComposeUnavailable();
          openFailedRecovery(selection);return;
        }
      }
      const current = await fetchDraftDetail(message.id, request.signal);
      if (!request.isCurrent() || currentWorkspaceUrl.href !== context || !authenticated || authExpired) return;
      openCompose('draft', composeInputFromSavedDraft(
        current.message,
        current.bodyRevision,
        current.attachments,
        current.attachmentRevision
      ));
    } catch (error) {
      if (request.signal.aborted || !request.isCurrent()) return;
      if(error instanceof ClientApiError&&error.code==='WEB_TYPED_DRAFT_REQUIRED'){notify(t('compose.typedUnsupported'),'warning');return;}
      notifyError(error, t('notify.loadDraftFailed'));
    }
  }

  function closeReplyDialog(){
    if(replyPreview)cancelWebReply(replyPreview);
    replyChoice=null;replyPreview=null;replyRecovery=null;replyOriginUrl='';replyError='';
  }
  function cancelReplyDialog(){if(!replyBusy)closeReplyDialog();}
  async function chooseReplyQuote(includeText:boolean){
    const choice=replyChoice;if(!choice||replyBusy||authExpired)return;
    const generation=workspaceAuthGeneration;
    replyBusy=true;replyError='';
    try{
      const result=await previewWebReply(choice,includeText);
      if(generation!==workspaceAuthGeneration||authExpired||replyChoice!==choice||currentWorkspaceUrl.href!==replyOriginUrl){cancelWebReply(result);return;}
      replyPreview=result;
    }catch{if(generation===workspaceAuthGeneration&&!authExpired)replyError=t('compose.replyVerificationFailed');}
    finally{replyBusy=false;}
  }
  function backReplyChoice(){if(!replyBusy&&replyPreview){cancelWebReply(replyPreview);replyPreview=null;replyError='';}}
  function adoptReplyResult(result:ReplyCreateResult,mode:WebSendMode){
    if(result.kind==='committed-inactive'){
      closeReplyDialog();replyInactive=result;void refreshRealProofs(result.proof.ownerUserId);return;
    }
    if(result.kind==='lookup-only'){replyChoice=null;replyPreview=null;replyRecovery=result.proof;void refreshRealProofs(result.proof.ownerUserId);return;}
    if(composeOpen){replyRecovery=result.proof;replyChoice=null;replyPreview=null;void refreshRealProofs(result.proof.ownerUserId);return;}
    closeReplyDialog();
    const verified=result.kind==='created'?result.authority:undefined;
    openCompose('reply',result.input,verified);
    if(result.kind==='recovered')notify(t(mode.schemaVersion===56?'compose.replyRecoveredForReview':'compose.replyRecoveredUnverified'),'warning',{persistent:true});
    if(composeOpen&&composeDraftId===result.input.draftId&&replyAuthority===verified){
      try{webReplyCreateStore(localStorage).dismiss(result.proof);}catch{replyStorageUnavailable=true;}
      void refreshRealProofs(result.proof.ownerUserId);
      // Refresh the mailbox projection of the new saved draft, not the source.
      const change={type:'mailbox-refresh'} as const;handleWorkspaceSync(change);workspaceSync?.publish(change);
    }
  }
  async function createReplyDraft(){
    const preview=replyPreview;if(!preview||replyBusy||authExpired||composeOpen)return;
    const generation=workspaceAuthGeneration,origin=replyOriginUrl;
    replyBusy=true;
    try{
      const mode=await probeWebSendMode();
      if(mode.mode!=='real-v2'||mode.ownerUserId!==preview.choice.ownerUserId||generation!==workspaceAuthGeneration||authExpired||replyPreview!==preview||currentWorkspaceUrl.href!==origin||composeOpen)return;
      const current=()=>generation===workspaceAuthGeneration&&!authExpired&&replyPreview===preview&&currentWorkspaceUrl.href===origin&&!composeOpen;
      // This source can legitimately have several separately confirmed
      // drafts over time. Do not queue competing tabs behind an in-flight
      // create, and never overwrite an uncertain earlier lookup proof.
      if(!navigator.locks)throw new LocalizedError(t('compose.replyStorageUnavailable'));
      const result=await withWebDraftMutationLock(mode.ownerUserId,true,()=>navigator.locks.request('flaremail:reply-create:'+encodeURIComponent(mode.ownerUserId)+':'+encodeURIComponent(preview.choice.target.id),{mode:'exclusive',ifAvailable:true},lock=>{
        if(!lock||!current())throw new LocalizedError(t('compose.replyStorageUnavailable'));
        assertDraftMutationProofs(mode.ownerUserId,undefined);
        return confirmWebReplyCreate(mode,preview,webReplyCreateStore(localStorage),undefined,current);
      }));
      if(generation!==workspaceAuthGeneration||authExpired)return;
      if(currentWorkspaceUrl.href!==origin){closeReplyDialog();void refreshRealProofs(mode.ownerUserId);return;}
      adoptReplyResult(result,mode);
    }catch{if(generation===workspaceAuthGeneration&&!authExpired){closeReplyDialog();void refreshRealProofs();notify(t('compose.replyVerificationFailed'),'warning',{persistent:true});}}
    finally{replyBusy=false;}
  }
  async function checkReplyCreation(proof:ReplyCreateProof){
    if(replyBusy||authExpired||composeOpen||forwardBusy||forwardPreview){if(composeOpen)notify(t('compose.replyCloseCurrent'),'warning');return;}
    const generation=workspaceAuthGeneration,origin=currentWorkspaceUrl.href;
    replyBusy=true;
    try{
      const mode=await probeWebSendMode();
      if(mode.ownerUserId!==proof.ownerUserId||generation!==workspaceAuthGeneration||authExpired||composeOpen)return;
      readRealProofs(mode.ownerUserId);
      const store=webReplyCreateStore(localStorage);
      const pinned=store.list(mode.ownerUserId).find(p=>JSON.stringify(p)===JSON.stringify(proof));
      if(!pinned)return;
      const current=()=>authenticated&&!authExpired&&generation===workspaceAuthGeneration&&currentWorkspaceUrl.href===origin&&!composeOpen&&
        store.list(mode.ownerUserId).some(p=>JSON.stringify(p)===JSON.stringify(pinned));
      const result=await lookupWebReplyCreate(mode,pinned,$state.snapshot(mailIdentityOptions.addresses),undefined,current);
      if(!current())return;
      adoptReplyResult(result,mode);
    }catch{if(generation===workspaceAuthGeneration&&!authExpired)notify(t('compose.replyVerificationFailed'),'warning',{persistent:true});}
    finally{replyBusy=false;}
  }

  function dismissReplyInactive(){
    const result=replyInactive;
    if(!result||result.proof.ownerUserId!==realOwner||authExpired)return;
    try{webReplyCreateStore(localStorage).dismiss(result.proof);replyInactive=null;void refreshRealProofs(result.proof.ownerUserId);}
    catch{notify(t('compose.replyStorageUnavailable'),'warning',{persistent:true});}
  }

  async function handleReplyMessage(message: MailMessage) {
    if (message.quarantinedAt) { notify(t('blocked.releaseToReply'), 'error'); return; }
    if(authExpired||replyBusy||replyChoice||replyRecovery||forwardBusy||forwardPreview)return;
    if (restoreOpenComposer('reply')) return;
    const generation=workspaceAuthGeneration,origin=currentWorkspaceUrl.href;
    replyBusy=true;
    try{
      const mode=await probeWebSendMode();
      if(generation!==workspaceAuthGeneration||authExpired||currentWorkspaceUrl.href!==origin)return;
      const proof=webReplyCreateStore(localStorage).list(mode.ownerUserId).find(p=>p.sourceId===message.id);
      if(proof){
        if(replyInactive?.proof.operationId===proof.operationId&&replyInactive.proof.ownerUserId===proof.ownerUserId)notify(t('compose.typedInactive'),'warning');
        else replyRecovery=proof;return;
      }
      if(mode.mode==='real-v2'){
        if(composeOpen)return;
        const choice=await selectWebReply(mode,message,mailIdentityOptions.addresses);
        if(generation!==workspaceAuthGeneration||authExpired||currentWorkspaceUrl.href!==origin||composeOpen)return;
        replyOriginUrl=origin;replyChoice=choice;return;
      }
    }catch{if(generation===workspaceAuthGeneration&&!authExpired)notify(t('compose.replyVerificationFailed'),'warning',{persistent:true});return;}
    finally{replyBusy=false;}
    if (message.source === 'inbound' && !inboundDetails[message.id]) {
      if (!(await loadInboundDetail(message)) || !inboundDetails[message.id]) {
        notify(t('notify.bodyRequiredReply'), 'error');
        return;
      }
    }
    if (message.source === 'workspace' && !workspaceBodies[bodyCacheKey(message, false)]) {
      if (!(await loadWorkspaceBody(message)) || !workspaceBodies[bodyCacheKey(message, false)]) {
        notify(t('notify.bodyRequiredReply'), 'error');
        return;
      }
    }
    const quotedBody = message.source === 'inbound'
      ? inboundDetails[message.id]?.body ?? ''
      : workspaceBodies[bodyCacheKey(message, false)]?.body ?? message.body;

    openCompose('reply', createReplyComposeInput(replySource(message), quotedBody, {
      replyTo: message.source === 'inbound' ? inboundDetails[message.id]?.replyTo : undefined
    }));
  }

  async function handleReplyAllMessage(message: MailMessage) {
    if (message.quarantinedAt) { notify(t('blocked.releaseToReply'), 'error'); return; }
    const generation=workspaceAuthGeneration,origin=currentWorkspaceUrl.href;
    try{const mode=await probeWebSendMode();if(generation!==workspaceAuthGeneration||authExpired||currentWorkspaceUrl.href!==origin)return;if(mode.mode==='real-v2'){notify(t('compose.replyAllDeferred'),'warning');return;}}
    catch{if(generation===workspaceAuthGeneration&&!authExpired)notify(t('compose.replyVerificationFailed'),'warning');return;}
    if (message.source === 'inbound' && !inboundDetails[message.id]) {
      if (!(await loadInboundDetail(message)) || !inboundDetails[message.id]) {
        notify(t('notify.bodyRequiredReply'), 'error');
        return;
      }
    }
    if (message.source === 'workspace' && !workspaceBodies[bodyCacheKey(message, false)]) {
      if (!(await loadWorkspaceBody(message)) || !workspaceBodies[bodyCacheKey(message, false)]) {
        notify(t('notify.bodyRequiredReply'), 'error');
        return;
      }
    }
    const quotedBody = message.source === 'inbound'
      ? inboundDetails[message.id]?.body ?? ''
      : workspaceBodies[bodyCacheKey(message, false)]?.body ?? message.body;

    openCompose('reply', createReplyAllComposeInput(replySource(message), {
      selfEmail: profile.email,
      selfEmails: mailIdentityOptions.addresses.map((address) => address.email),
      replyTo: message.source === 'inbound' ? inboundDetails[message.id]?.replyTo : undefined
    }, quotedBody));
  }

  function clearForwardFiles(){
    forwardFileSession=null;forwardFileChoice=null;forwardCopyBusy=false;forwardCopiedIds=[];
  }
  function forwardFilesCurrent(session:ForwardFileSession){
    return forwardFileSession===session&&authenticated&&!authExpired&&workspaceAuthGeneration===session.generation&&
      composeOpen&&composeSubmissionId===session.editorId&&composeMode==='forward'&&composeDraftId===session.binding.draftId&&
      currentWorkspaceUrl.href===session.url&&!draftConflict;
  }
  $effect(()=>{
    const session=forwardFileSession;
    if(session&&!forwardFilesCurrent(session))untrack(clearForwardFiles);
  });
  async function reviewOriginalFile(id:string){
    const session=forwardFileSession,file=session?.files.find(file=>file.id===id);
    if(!session||!file||!forwardFilesCurrent(session)||realComposerLocked||composeBusy||composeAttachmentsBusy||forwardCopiedIds.includes(id))return;
    forwardCopyBusy=true;forwardFileChoice=null;
    try{
      const mode=await probeWebSendMode();
      if(!forwardFilesCurrent(session)||mode.mode!=='real-v2'||mode.schemaVersion!==56||mode.ownerUserId!==session.binding.ownerUserId)return;
      assertDraftMutationProofs(mode.ownerUserId,session.binding.draftId);
      const selected=await selectWebForwardFile(mode,session.binding,file);
      if(forwardFilesCurrent(session))forwardFileChoice=selected;
    }catch(error){
      if(forwardFilesCurrent(session)){
        if(!typedSaveFailure(error))notify(t('compose.originalFileVerifyFailed'),'warning',{persistent:true});
        void refreshRealProofs();
      }
    }finally{if(forwardFileSession===session)forwardCopyBusy=false;}
  }
  async function copyOriginalFile(input:ComposeInput){
    const session=forwardFileSession,choice=forwardFileChoice;
    if(!session||!choice||choice.binding!==session.binding||!forwardFilesCurrent(session)||realComposerLocked||composeBusy||composeAttachmentsBusy||
      input.draftId!==session.binding.draftId||forwardCopiedIds.includes(choice.attachment.id))return;
    // The button explicitly saves the submitted editor contents before
    // copying. Freeze all recipient fields, including pending chips.
    const captured=$state.snapshot(withCurrentComposePersistence(input)),editor=composeAutosave.sequence.begin();
    const current=()=>forwardFilesCurrent(session)&&editor.isCurrent();
    forwardCopyBusy=true;forwardFileChoice=null;
    clearComposeAutosaveTimer();
    composeLiveInput=captured;
    composeAutosaveStatus='saving';composeAutosaveMessage=t('compose.originalFileSaving');
    try{
      const mode=await probeWebSendMode();
      if(!current())return;
      if(mode.mode!=='real-v2'||mode.schemaVersion!==56||mode.ownerUserId!==session.binding.ownerUserId)throw new TypedComposeUnavailable();
      assertDraftMutationProofs(mode.ownerUserId,session.binding.draftId);
      const saved=await persistComposeDraft(captured,'attachment',current,mode);
      if(!current())return;
      if(!saved.typed||saved.typed.target.id!==session.binding.draftId||saved.typed.lineage!=='forward')throw new TypedComposeUnavailable();
      syncComposeDraftState(saved.message,t('compose.statusSaved'),saved.bodyRevision,saved.attachments,saved.attachmentRevision,saved.typed);
      applyComposeSaved(saved);
      const addresses=$state.snapshot(mailIdentityOptions.addresses);
      const plan=await prepareWebForwardCopy(mode,choice,saved.typed,addresses);
      if(!current())return;
      const store=webTypedDraftStore(localStorage);
      // The typed commit owns its lock and proof admission. The other two
      // proof lanes are freshly checked inside the same lock.
      const writeCurrent=()=>current()&&!webReplyCreateStore(localStorage).list(mode.ownerUserId).length&&
        !webLookupStore(localStorage).list(mode.ownerUserId).some(p=>p.draftId===session.binding.draftId);
      const result=await commitWebTypedDraft(mode,plan,store,addresses,undefined,writeCurrent);
      if(!current()){
        if(authenticated&&!authExpired)void refreshRealProofs();
        return;
      }
      forwardCopiedIds=[...forwardCopiedIds,choice.attachment.id];
      if(result.kind!=='saved'){
        typedEditorProof={editorId:session.editorId,operationId:result.proof.operationId,isCurrent:editor.isCurrent};
        typedSaveFailure(new TypedDraftLookupRequired(result.proof,true));return;
      }
      // Only a verified exact attachment readback moves this editor's
      // metadata. No local file/body or destination replacement is inferred.
      const d=result.draft;
      syncComposeDraftState(d.message,t('compose.statusSaved'),d.bodyRevision,d.attachments,d.attachmentRevision,d);
      store.dismiss(result.proof);readTypedDraftProofs(mode.ownerUserId);
      applyComposeSaved({typed:d,message:d.message,bodyRevision:d.bodyRevision,attachments:d.attachments,attachmentRevision:d.attachmentRevision});
      notify(t('compose.originalFileCopied'),'success');
    }catch(error){
      if(current()){
        if(!typedSaveFailure(error)){
          composeAutosaveStatus='error';composeAutosaveMessage=t('compose.originalFileCopyFailed');
          notify(composeAutosaveMessage,'warning',{persistent:true});
        }
        void refreshRealProofs();
      }
    }finally{if(forwardFileSession===session)forwardCopyBusy=false;}
  }
  function closeForwardDialog(){
    if(forwardPreview)cancelWebForwardPreview(forwardPreview);
    forwardPreview=null;forwardPreviewFiles=[];forwardBusy=false;forwardOriginUrl='';forwardTask++;
  }
  function cancelForwardDialog(){if(!forwardBusy)closeForwardDialog();}
  async function createForwardDraft(){
    const preview=forwardPreview;if(!preview||forwardBusy||authExpired||composeOpen)return;
    const gen=workspaceAuthGeneration,origin=forwardOriginUrl,task=++forwardTask;
    const editorCurrent=()=>task===forwardTask&&generationCurrent()&&forwardPreview===preview&&!composeOpen&&currentWorkspaceUrl.href===origin;
    const generationCurrent=()=>authenticated&&!authExpired&&workspaceAuthGeneration===gen;
    forwardBusy=true;
    try{
      const mode=await probeWebSendMode();
      if(!editorCurrent()){if(task===forwardTask)closeForwardDialog();return;}
      if(mode.mode!=='real-v2'||mode.schemaVersion!==56||mode.ownerUserId!==preview.choice.ownerUserId)throw new TypedComposeUnavailable();
      const store=webTypedDraftStore(localStorage);
      assertDraftMutationProofs(mode.ownerUserId,undefined);
      const plan=prepareWebForwardCreate(mode,preview);
      // commitWebTypedDraft owns the owner lock and remembers its exact proof
      // before POST. Do not nest its lock or treat a local preview as send
      // permission. A concurrent unknown reply create is a possible draft
      // with no ID, so check its proof again under the typed commit lock.
      const current=()=>editorCurrent()&&!webReplyCreateStore(localStorage).list(mode.ownerUserId).length;
      const result=await commitWebTypedDraft(mode,plan,store,$state.snapshot(mailIdentityOptions.addresses),undefined,current);
      if(!editorCurrent()){
        if(task===forwardTask)closeForwardDialog();
        if(generationCurrent())void refreshRealProofs(mode.ownerUserId);
        return;
      }
      const files=forwardPreviewFiles;
      closeForwardDialog();
      if(result.kind==='saved'){
        const d=result.draft;
        openCompose(typedComposeMode(d),typedComposeInput(d),undefined,d);
        if(result.forwardBinding&&files.length&&composeOpen&&composeSubmissionId&&composeDraftId===d.target.id){
          forwardFileSession={binding:result.forwardBinding,editorId:composeSubmissionId,generation:gen,url:currentWorkspaceUrl.href,files};
        }
        if(composeOpen&&composeDraftId===d.target.id){try{store.dismiss(result.proof);}catch{notify(t('compose.typedStorageUnavailable'),'warning',{persistent:true});}}
        applyComposeSaved({typed:d,message:d.message,bodyRevision:d.bodyRevision,attachments:d.attachments,attachmentRevision:d.attachmentRevision});
      }else notify(t('compose.typedSaveUnknown'),'warning',{persistent:true});
      void refreshRealProofs(mode.ownerUserId);
    }catch(error){
      if(generationCurrent()&&task===forwardTask){
        closeForwardDialog();void refreshRealProofs();
        notify(t(error instanceof TypedDraftLookupRequired?'compose.typedSaveUnknown':'compose.forwardVerificationFailed'),'warning',{persistent:true});
      }
    }finally{if(task===forwardTask){forwardBusy=false;}}
  }
  async function handleForwardMessage(message: MailMessage) {
    if (message.quarantinedAt) { notify(t('blocked.releaseToReply'), 'error'); return; }
    if(authExpired||forwardBusy||forwardPreview||replyBusy||replyChoice||replyRecovery||realReviewPending)return;
    if (restoreOpenComposer('forward')) return;
    const gen=workspaceAuthGeneration,origin=currentWorkspaceUrl.href,task=++forwardTask;
    const current=()=>task===forwardTask&&authenticated&&!authExpired&&gen===workspaceAuthGeneration&&origin===currentWorkspaceUrl.href&&!composeOpen;
    forwardBusy=true;
    try{
      const mode=await probeWebSendMode();if(!current())return;
      if(mode.mode==='real-v2'){
        if(mode.schemaVersion!==56){notify(t('compose.typedForwardDeferred'),'warning');return;}
        // An unresolved source create must not be mistaken for a new
        // Forward. Recovery remains the exact original operation GET.
        assertDraftMutationProofs(mode.ownerUserId,undefined);
        const selected=await selectWebForwardDraft(mode,$state.snapshot(message),$state.snapshot(mailIdentityOptions.addresses));
        if(!current())return;
        const preview=await previewWebForwardDraft(mode,selected);
        if(!current()){cancelWebForwardPreview(preview);return;}
        // Reader metadata is for explicit choice only. A separate typed
        // source selection later proves every chosen file before copy.
        let files:MailAttachmentSummary[]=[];
        if(message.hasAttachments){
          if(message.source==='inbound'){
            if(!inboundDetails[message.id])await loadInboundDetail(message);
            files=$state.snapshot(inboundDetails[message.id]?.attachments??[]);
          }else{
            if(!workspaceBodies[bodyCacheKey(message,false)])await loadWorkspaceBody(message);
            files=$state.snapshot(workspaceBodies[bodyCacheKey(message,false)]?.attachments??[]);
          }
        }
        if(!current()){cancelWebForwardPreview(preview);return;}
        forwardPreviewFiles=files.filter(file=>!!file.id&&files.filter(candidate=>candidate.id===file.id).length===1&&file.inline===false&&file.contentId==null&&file.disposition!=='inline'&&
          (file.state===undefined||file.state==='ready')&&Number.isSafeInteger(file.size)&&file.size>=0&&file.size<=8*1024*1024)
          .map(({downloadUrl:_,...file})=>file);
        forwardOriginUrl=origin;forwardPreview=preview;return;
      }
    }catch(error){
      if(current()){void refreshRealProofs();notify(t(error instanceof TypedDraftLookupRequired?'compose.typedSaveUnknown':'compose.forwardVerificationFailed'),'warning',{persistent:true});}
      return;
    }finally{if(task===forwardTask)forwardBusy=false;}
    if (message.source === 'inbound' && !inboundDetails[message.id]) {
      if (!(await loadInboundDetail(message)) || !inboundDetails[message.id]) {
        notify(t('notify.bodyRequiredForward'), 'error');
        return;
      }
    }
    if (message.source === 'workspace' && !workspaceBodies[bodyCacheKey(message, false)]) {
      if (!(await loadWorkspaceBody(message)) || !workspaceBodies[bodyCacheKey(message, false)]) {
        notify(t('notify.bodyRequiredForward'), 'error');
        return;
      }
    }
    const forwardedBody = message.source === 'inbound'
      ? inboundDetails[message.id]?.body ?? ''
      : workspaceBodies[bodyCacheKey(message, false)]?.body ?? message.body;

    const forwardAttachmentCandidates = message.source === 'inbound'
      ? inboundDetails[message.id]?.attachments ?? []
      : workspaceBodies[bodyCacheKey(message, false)]?.attachments ?? [];
    openCompose('forward', createForwardComposeInput(message, forwardedBody, forwardAttachmentCandidates));
  }

  function handleReportHtmlIssue() {
    notify(t('mail.reportDownloaded'), 'success');
  }

  async function handleReloadInboundDetail(message: MailMessage) {
    const ok = await loadInboundDetail(message, true);
    notify(
      ok ? t('notify.inboundReloaded', { subject: message.subject }) : t('notify.inboundReloadFailed'),
      ok ? 'success' : 'error'
    );
  }

  $effect(() => {
    const target = notificationMessageToFocus;
    if (!target) return;
    if (urlMessageId !== target) {
      notificationMessageToFocus = null;
    } else if (selectedMessage?.id === target && mobileDetailOpen) {
      notificationMessageToFocus = null;
      void tick().then(() => {
        if (selectedMessage?.id === target) workspaceElement?.querySelector<HTMLElement>('.fm-detail-shell h1')?.focus({ preventScroll: true });
      });
    }
  });

  function goFromNotifications(updates: Parameters<typeof updateWorkspaceUrl>[0]) {
    const navigate = () => {
      if (updates.messageId) deliveryDetailCache.invalidate(updates.messageId);
      focusDiagnostics = updates.settingsTab === 'diagnostics';
      void updateWorkspaceUrl(updates);
      notificationMessageToFocus = updates.messageId ?? null;
    };
    if (managementNavigationGuard && activeSection === 'profile' && managementView !== 'settings') {
      if (managementNavigationGuard(navigate) !== false) navigate();
      return;
    }
    navigate();
  }

  function refreshAttentionReader(id?: string) {
    const current = selectedMessage;
    if (id) deliveryDetailCache.invalidate(id);
    else deliveryDetailCache.reset();
    if (current?.folder === 'sent' && (!id || id === current.id)) void loadDeliveryDetail(current, true);
    refreshAttentionMailbox();
  }

  function refreshVisibleDelivery() {
    if (!authenticated || authExpired) return;
    const current = selectedMessage;
    if (current?.folder === 'sent' && messageReaderVisible && deliveryDetailPendingId !== current.id) {
      deliveryDetailCache.invalidate(current.id);
      void loadDeliveryDetail(current, true);
    }
    if (!refreshRegularSentMailbox(true)) refreshAttentionMailbox(true);
  }

  function refreshRegularSentMailbox(background = false) {
    if (activeSection !== 'sent' || mailFilter === 'attention') return false;
    if (mailboxLoading || mailboxLoadingMore || mailboxRefreshing || isTurningCurrentPage()) return true;
    if (background && (pagingDisabled || mailboxPageNumber > 2)) return true;

    const current = selectedMessage;
    if (current && messageReaderVisible) {
      selectedMessageId = current.id;
      deepLinkedMessage = current;
    }
    void refreshWorkspace(false, true);
    return true;
  }

  function refreshAfterNotifications() {
    refreshAttentionReader();
    refreshRegularSentMailbox();
  }

  function refreshAttentionMailbox(background = false) {
    const showingAttention = activeSection === 'sent' && mailFilter === 'attention';
    if (background && showingAttention && (pagingDisabled || isTurningCurrentPage())) return;

    mailboxController.invalidateAttention();
    // The pager only rebuilds through page two, so leave deeper pages visible on focus.
    if (!showingAttention || searchScope === 'invalid' || (background && mailboxPageNumber > 2)) return;

    const current = selectedMessage;
    if (current && messageReaderVisible) {
      selectedMessageId = current.id;
      deepLinkedMessage = current;
    }
    void mailboxController.refresh('sent', searchQuery, mailFilter, mailIdentityFilter, null, 'all', true);
  }

  async function handleAttentionAction(action: DeliveryAttentionAction, id?: string) {
    const succeeded = await notifications.act(action);
    if (succeeded) {
      refreshAttentionReader(id);
      workspaceSync?.publish({ type: 'delivery-attention-changed', ...(id ? { id } : {}) });
    } else if (notifications.actionError) {
      if (notifications.actionError === 'changed') refreshAttentionReader(id);
      if (!notifications.open) notify(t(notifications.actionError === 'changed' ? 'attention.changed' : 'attention.actionFailed'), 'error');
    }
    return succeeded;
  }

  async function handleReloadDeliveryDetail(message: MailMessage) {
    if (!authenticated || authExpired || manualDeliveryRefreshPending) return;
    const request = manualDeliveryRefreshRequest.begin();
    const sameSession = () => request.isCurrent() && authenticated && !authExpired;
    const isCurrent = () => sameSession() && selectedMessage?.id === message.id;
    manualDeliveryRefreshPending = true;
    try {
      const result = await refreshDeliveryAttentionSummary({ messageId: message.id, signal: request.signal }).catch(() => null);
      if (!sameSession()) return;
      if (result?.replayed) {
        workspaceSync?.publish({ type: 'mailbox-refresh', id: message.id, delivery: true });
        if (!refreshRegularSentMailbox()) refreshAttentionMailbox();
      }
      void notifications.invalidate('stored');
      if (!isCurrent()) return;

      const ok = await loadDeliveryDetail(message, true);
      const replayFailed = !result || result.replayFailed === true;
      if (!isCurrent() || (!ok && !deliveryDetailErrors[message.id] && !replayFailed)) return;
      if (ok && !result?.replayed && !refreshRegularSentMailbox()) refreshAttentionMailbox();
      notify(
        replayFailed ? t('notify.deliveryReplayFailed')
          : ok ? t('notify.deliveryReloaded', { subject: message.subject }) : t('notify.deliveryReloadFailed'),
        ok && !replayFailed ? 'success' : 'error'
      );
    } finally {
      if (request.isCurrent()) manualDeliveryRefreshPending = false;
    }
  }

  $effect(() => {
    void mailboxViewScope;
    void urlMessageId;
    void singleKeyShortcuts;
    shortcuts.reset();
  });

  // Match MessageList's single-record views as well as conversation rows.
  const keyboardRows = $derived(!visibleThreads.length && activeSection !== 'profile'
    ? visibleMessages
    : selectionCandidates(mailbox, activeSection, visibleMessages, visibleThreads));

  function openShortcutHelp(trigger: HTMLElement | null) {
    shortcutReturnFocus = trigger;
    shortcutHelpOpen = true;
  }

  // Follow explicit list/detail routes, including browser traversal. Do not
  // move focus on split-pane selection, async updates or a filter change.
  let lastRoute: { scope: string; id: string | null } | undefined;
  $effect(() => {
    const id = urlMessageId;
    const scope = mailboxViewScope;
    if (!authenticated || authExpired) {
      lastRoute = undefined;
      return;
    }
    const previous = lastRoute;
    if (id && selectedMessage?.id !== id) return;
    lastRoute = { scope, id };
    if (!previous || previous.id === id || scope !== previous.scope || desktopSplitReader ||
        composeOpen || $activeOverlay) return;
    // Shallow history updates the URL before panel visibility. Wait for
    // the DOM and recheck ownership in case another route took over.
    void tick().then(() => {
      if (!authenticated || authExpired || desktopSplitReader || composeOpen || $activeOverlay ||
          scope !== mailboxViewScope || id !== urlMessageId || mobileDetailOpen !== Boolean(id)) return;
      const element = document.activeElement;
      if (element !== document.body && !element?.closest('#fm-mail-list, #fm-mail-reader')) return;
      if (isEditableShortcutTarget(element)) return;
      if (id) {
        document.querySelector<HTMLElement>('#fm-mail-reader h1[tabindex]')?.focus();
      } else {
        const panel = document.getElementById('fm-mail-list');
        const index = keyboardRows.findIndex(message => message.id === previous.id);
        const row = panel?.querySelectorAll<HTMLElement>('.mail-list-item-button')[index];
        (row ?? panel)?.focus();
      }
    });
  });

  function moveMessageSelection(direction: -1 | 1) {
    const current = messageReaderVisible ? selectedMessage?.id ?? selectedMessageId : null;
    const next = moveSelection(keyboardRows, current, direction);
    if (!next || next.id === current) return;
    if (next.id !== selectedMessageId) {
      const displayControls = document.activeElement?.closest('.message-view-controls');
      displayControls?.closest('.fm-detail-shell')?.querySelector('h1')?.focus({ preventScroll: true });
    }
    void handleSelectMessage(next);
  }

  $effect(() => {
    const element = workspaceElement;
    if (!element || typeof window === 'undefined') return;

    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (Number.isFinite(width) && width > 0) workspaceWidth = width;
    };
    measure();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  });

  onMount(() => {
    let currentHistoryIndex = readSvelteKitHistoryIndex(history.state);
    let currentNavigationIndex = readSvelteKitNavigationIndex(history.state);
    recordWorkspaceHistory = () => {
      const historyIndex = readSvelteKitHistoryIndex(history.state);
      const navigationIndex = readSvelteKitNavigationIndex(history.state);
      if (historyIndex !== null) currentHistoryIndex = historyIndex;
      if (navigationIndex !== null) currentNavigationIndex = navigationIndex;
    };
    const syncBrowserWorkspaceUrl = (event?: PopStateEvent) => {
      const historyState = event?.state ?? history.state;
      const navigationIndex = readSvelteKitNavigationIndex(historyState);
      // Full navigations are handled by SvelteKit's beforeNavigate/afterNavigate
      // hooks. Updating the reactive URL here would expose the target view
      // before a dirty navigation has been accepted.
      if (navigationIndex !== null && currentNavigationIndex !== null && navigationIndex !== currentNavigationIndex) return;
      if (event) acceptHistoryUrl();
      else browserWorkspaceUrl = window.location.href;
      const historyIndex = readSvelteKitHistoryIndex(historyState);
      if (historyIndex !== null) currentHistoryIndex = historyIndex;
      if (navigationIndex !== null) currentNavigationIndex = navigationIndex;
    };
    syncBrowserWorkspaceUrl();
    // SvelteKit treats shallow pushState entries as state updates and skips
    // beforeNavigate for them. Capture those popstates before the router so a
    // dirty management dialog can cancel and replay the exact history delta.
    const captureShallowPopstate = (event: PopStateEvent) => {
      const targetHistoryIndex = readSvelteKitHistoryIndex(event.state);
      const targetNavigationIndex = readSvelteKitNavigationIndex(event.state);
      if (targetHistoryIndex === null || targetNavigationIndex === null || currentHistoryIndex === null || currentNavigationIndex === null) return;
      if (targetNavigationIndex !== currentNavigationIndex) return;
      const delta = targetHistoryIndex - currentHistoryIndex;
      if (managementHistoryTransition !== null) {
        managementHistoryTransition = null;
        return;
      }
      if (!delta) return;
      currentHistoryIndex = targetHistoryIndex;
      // A browser history transition while a resource manager is mounted is
      // an exit from its current editing context. The shallow URL can still
      // carry the previous SvelteKit page URL, so deriving the target from
      // the route's reactive URL state here can incorrectly skip the guard.
      // Let the manager decide whether the current context is dirty; clean
      // managers return true and the original transition continues.
      if (!managementNavigationGuard || activeSection !== 'profile' || managementView === 'settings') return;
      const replay = () => {
        managementHistoryTransition = 'replay';
        window.history.go(delta);
      };
      if (managementNavigationGuard?.(replay) !== false) return;
      event.stopImmediatePropagation();
      managementHistoryTransition = 'undo';
      currentHistoryIndex -= delta;
      window.history.go(-delta);
    };
    window.addEventListener('popstate', captureShallowPopstate, { capture: true });
    // Register the URL synchronizer after the capture guard. Popstate targets
    // window, so target listeners run in registration order even when one is
    // marked capture; syncing first would update managementView to the target
    // URL before the dirty-form guard can inspect the current view.
    window.addEventListener('popstate', syncBrowserWorkspaceUrl);
    const layout = readLayoutPreferences(localStorage);
    sidebarCollapsed = layout.sidebarCollapsed;
    listWidth = layout.listWidth;
    density = layout.density;
    singleKeyShortcuts = layout.singleKeyShortcuts !== false;
    readingLayout = layout.readingLayout ?? 'list';
    document.documentElement.dataset.density = density;
    workspaceSync = createWorkspaceSync(handleWorkspaceSync);
    authSessionSync = createAuthSessionChannel((message) => {
      if (message.type === 'expired') {
        markClientAuthExpired('other-tab');
      } else if (authExpired) {
        void recoverExpiredSession();
      }
    });
    const handleAuthExpired = (event: Event) => {
      const source = (event as CustomEvent<{ source?: AuthExpirySource }>).detail?.source;
      enterAuthExpired(source ?? 'worker-session');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
    if (isClientAuthExpired()) enterAuthExpired('worker-session');
    else {
      // An authenticated initial document load with an explicit message URL
      // is an opening, even when its detail is not on the current list page.
      if (serverWorkspace) {
        const visible = new URL(window.location.href);
        const state = readWorkspaceUrl(visible);
        const returning = takeReaderReturn(visible.href, serverWorkspace.profile.email, state.messageId);
        const visit = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        const resume = returning !== 'none' || visit?.type === 'reload' || visit?.type === 'back_forward';
        if (resume || !visit || visit.name === visible.href) armLinkedRead(state, resume);
      }
      if (authenticated) authSessionSync.publish({ type: 'authenticated' });
    }
    const syncReadVisibility = () => { readDocumentVisible = document.visibilityState === 'visible'; };
    syncReadVisibility();
    document.addEventListener('visibilitychange', syncReadVisibility);

    // A prefix belongs to its current keyboard context, even if the next
    // layer opens and closes entirely by pointer.
    let shortcutPanel: HTMLElement | undefined;
    const stopShortcutPanel = activeOverlay.subscribe((overlay) => {
      if (shortcutPanel !== overlay?.panel) shortcuts.reset();
      shortcutPanel = overlay?.panel;
    });

    const resetPrefix = () => shortcuts.reset();
    const handleShortcut = (event: KeyboardEvent) => {
      if (!authenticated || authExpired || composeOpen || pending || event.defaultPrevented ||
          isEditableShortcutTarget(event.target) || searchComposing || event.isComposing || event.keyCode === 229 || event.repeat) return resetPrefix();
      const target = event.target instanceof Element ? event.target : null;
      const dialog = target?.closest('[role="dialog"][aria-modal="true"]');
      // During initial focus or a disabled submit, key events can target BODY.
      // Only a focused foreground reader may use workspace actions.
      const readerFocused = shortcutPanel?.hasAttribute('data-reader-dialog') &&
        dialog === shortcutPanel && shortcutPanel.contains(document.activeElement);
      const popup = document.querySelector('.fm-menu-trigger[aria-expanded="true"]');
      if (aboutOpen || navigationOpen || notifications.open || popup ||
          target?.closest('[role="menu"], [role="dialog"]:not([aria-modal="true"])') ||
          ((shortcutPanel || dialog) && (!readerFocused || event.key === 'Escape'))) {
        shortcuts.reset();
        // Firefox's unmodified "/" quick-find would take focus from the dialog.
        if (shortcutPanel && mailSearch && singleKeyShortcuts && event.key === '/' &&
            !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) event.preventDefault();
        return;
      }
      // Focus restoration can show the trigger's own description. Only the
      // focused owner can dismiss it with a command. Hover elsewhere blocks
      // workspace actions and Escape always belongs to the tooltip first.
      const tooltip = document.querySelector('[role="tooltip"]:not([hidden])');
      if (tooltip && (event.key === 'Escape' || target !== document.activeElement ||
          target?.getAttribute('aria-describedby') !== tooltip.id)) return resetPrefix();
      const search = event.key === '/' && document.querySelector<HTMLInputElement>('.mail-search-root input:not(:disabled)');
      const canMove = !pagingDisabled && !listLoading && !isTurningCurrentPage() &&
        !(activeSection === 'trash' ? trashLoading : mailboxLoadingMore) &&
        keyboardRows.length > 0;
      const canRespond = !readerBlocked && messageReaderVisible && !pagingDisabled && !readingTrash && selectedMessage &&
        selectedMessage.folder !== 'drafts' && !selectedMessage.quarantinedAt &&
        (selectedMessage.source === 'inbound' ? Boolean(selectedInboundDetail) : selectedWorkspaceBody !== null);
      const action = shortcuts.handle(event, {
        enabled: singleKeyShortcuts,
        canSearch: Boolean(mailSearch && search && search.getClientRects().length && !search.closest('[inert]')),
        canMove,
        readerOnly: readerFocused,
        helpOpen: shortcutHelpOpen,
        mobileDetailOpen,
        canReply: Boolean(canRespond),
        canReplyAll: Boolean(canRespond && selectedReplyAllAvailable),
        canForward: Boolean(canRespond)
      });
      if (tooltip && event.defaultPrevented) dismissTooltip();
      const actions: Partial<Record<WorkspaceShortcutAction, () => void>> = {
        'close-help': () => (shortcutHelpOpen = false),
        'close-mobile-detail': closeMobileDetail,
        'folder-inbox': () => setSection('inbox'),
        'folder-sent': () => setSection('sent'),
        'folder-drafts': () => setSection('drafts'),
        'focus-search': () => window.dispatchEvent(new CustomEvent('flaremail:focus-search')),
        compose: () => openCompose('new'),
        'next-message': () => moveMessageSelection(1),
        'previous-message': () => moveMessageSelection(-1),
        reply: () => selectedMessage && handleReplyMessage(selectedMessage),
        'reply-all': () => selectedMessage && handleReplyAllMessage(selectedMessage),
        forward: () => selectedMessage && handleForwardMessage(selectedMessage),
        'open-help': () => openShortcutHelp(null)
      };
      if (action) {
        actions[action]?.();
      }
    };

    let lastAttentionFocusRefresh = 0;
    const refreshOnFocus = () => {
      void notifications.refresh();
      void notifications.checkHealth();
      if (!authenticated || authExpired || Date.now() - lastAttentionFocusRefresh < 30_000) return;
      lastAttentionFocusRefresh = Date.now();
      refreshVisibleDelivery();
    };
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('keydown', handleShortcut);
    document.addEventListener('focusin', resetPrefix);
    document.addEventListener('pointerdown', resetPrefix, true);
    document.addEventListener('compositionstart', resetPrefix);
    window.addEventListener('blur', resetPrefix);
    const handleLocaleChange = () => toastController.reset();
    window.addEventListener(LOCALE_CHANGE_EVENT, handleLocaleChange);
    return () => {
      recordWorkspaceHistory = null;
      readActivation.reset();
      document.removeEventListener('visibilitychange', syncReadVisibility);
      window.removeEventListener('focus', refreshOnFocus);
      notifications.reset();
      cancelManualDeliveryRefresh();
      document.removeEventListener('keydown', handleShortcut);
      document.removeEventListener('focusin', resetPrefix);
      document.removeEventListener('pointerdown', resetPrefix, true);
      document.removeEventListener('compositionstart', resetPrefix);
      window.removeEventListener('blur', resetPrefix);
      window.removeEventListener('popstate', syncBrowserWorkspaceUrl);
      window.removeEventListener('popstate', captureShallowPopstate, { capture: true });
      window.removeEventListener(LOCALE_CHANGE_EVENT, handleLocaleChange);
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
      workspaceSync?.close();
      workspaceSync = null;
      authSessionSync?.close();
      authSessionSync = null;
      stopListResize?.();
      document.body.classList.remove('fm-is-resizing');
      clearMailboxRefreshTimer();
      mailboxController.cancel();
      syncMessageRequest.cancel();
      draftOpenRequest.cancel();
      labelRequest.cancel();
      cancelLabelActions();
      stopShortcutPanel();
      shortcuts.dispose();
      toastController.reset();
    };
  });
</script>

{#snippet sessionNotice()}
  {#if authExpired}
    <AuthExpiredNotice
      busy={authRecoveryPending}
      error={authRecoveryError}
      onOpenSignIn={() => openReauthenticationTab()}
      onRetry={recoverExpiredSession}
    />
  {/if}
{/snippet}

{#snippet overlayFeedback(token: object)}
  {@const overlay = $overlays.find((entry) => entry.token === token)}
  {#if authExpired}
    {#if $activeOverlay?.token === token}
      <div use:revealFeedback class="max-h-[45dvh] shrink-0 overflow-y-auto pb-3">{@render sessionNotice()}</div>
    {/if}
  {:else if overlay?.errors.length}
    <!-- Keep parent alerts mounted in the inert panel through nested dialogs. -->
    <div class="grid max-h-[40dvh] shrink-0 grid-cols-1 gap-2 overflow-y-auto p-3 [overflow-wrap:anywhere]">
      {#if overlay.omitted}
        <p class="text-xs text-[var(--fm-text-secondary)]" role="status">{t('common.earlierErrors', { count: overlay.omitted })}</p>
      {/if}
      {#each overlay.errors as error (error)}
        <div use:revealFeedback>
          <Banner variant="danger" dismissible dismissLabel={t('common.closeNotification')} onDismiss={() => dismissOverlayError(token, error)}>{error.message}</Banner>
        </div>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet folderHeading()}
  <div class="folder-heading">
    <h1 class="truncate" title={activeSectionTitle}>{activeSectionTitle}</h1>
    {#if listCount !== null}
      <div class="folder-counts">
        <span>{translateCount(i18n.locale, scopedResults ? 'mail.resultCount' : 'mail.folderCount', listCount)}</span>
        {#if listUnread > 0}
          <span class="unread-count">{translateCount(i18n.locale, 'mail.unreadCount', listUnread)}</span>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<svelte:head>
  <title>FlareMail</title>
  <meta
    name="description"
    content={t('shell.metaDescription')}
  />
</svelte:head>

{#snippet notificationMenu(onOpenChange: (open: boolean) => void)}
  <DeliveryNotificationsMenu
    {notifications}
    onAct={handleAttentionAction}
    onRefresh={refreshAfterNotifications}
    onViewMessage={(messageId) => goFromNotifications({ section: 'sent', query: '', filter: 'all', identityFilter: null, messageId })}
    onOpenDiagnostics={() => goFromNotifications({ section: 'profile', managementView: 'settings', settingsTab: 'diagnostics' })}
    onOpenChange={(open) => { notifications.setOpen(open); onOpenChange(open); }}
  />
{/snippet}

<div class="fm-app-shell" data-density={density} style={`--fm-sidebar-width: ${collapsed ? '64px' : '224px'}`}>
  <span class="sr-only" aria-live="polite">{authenticated ? workspaceAnnouncement : ''}</span>
  {#if data.runtimeState.state === 'unavailable'}
    <RuntimeUnavailableView state={data.runtimeState} />
  {:else if 'invalidSearch' in data && data.invalidSearch}
    <MailSearchRecovery url={currentWorkspaceUrl} />
  {:else if !authenticated}
    <LoginView
      authConfigured={data.authConfigured}
      authMode={data.authMode}
      dbBound={data.dbBound}
      bucketBound={data.bucketBound}
      {loginError}
      {pending}
      {runtimeLabel}
      onLogin={handleLogin}
    />
  {:else}
    <div class="fm-app-shell">
      {#if !$activeOverlay}{@render sessionNotice()}{/if}
      {#if activeSection !== 'profile'}
        <div class="skip-links fixed top-1 left-1">
          {#if !mobileDetailOpen || desktopSplitReader}
            <button type="button" onclick={() => document.getElementById('fm-mail-list')?.focus()}>{t('shell.skipList')}</button>
          {/if}
          {#if mobileDetailOpen || desktopSplitReader}
            <button type="button" onclick={() => document.getElementById('fm-mail-reader')?.focus()}>{t('shell.skipReader')}</button>
          {/if}
        </div>
      {/if}
      <AppTopbar
        splitWidth={desktopSplitReader && activeSection !== 'profile' ? effectiveListWidth : undefined}
        maxWidth={effectiveListWidthRange.max}
        onChooseWidth={chooseListWidth}
        {profile}
        {pending}
        notificationMenu={mobileTopbar ? undefined : notificationMenu}
        onCloseNotifications={() => notifications.setOpen(false)}
        {mailSearch}
        onOpenShortcuts={openShortcutHelp}
        {density}
        onOpenAbout={openAbout}
        onLogout={handleLogout}
        onToggleDensity={toggleDensity}
      />

      <div class:mobile-detail-nav-hidden={mobileDetailOpen}>
        <MobileNavigation
          heading={mobileTopbar && activeSection !== 'profile' ? folderHeading : undefined}
          bind:open={navigationOpen}
          onOpenShortcuts={openShortcutHelp}
          {rail}
          notificationMenu={mobileTopbar ? notificationMenu : undefined}
          onCloseNotifications={() => notifications.setOpen(false)}
          {profile}
          activeSection={activeSection}
          {managementView}
          {userLabels}
          {activeLabelId}
          counts={attentionCounts}
          {pending}
          onCompose={() => {
            openCompose('new');
          }}
          onSelectSection={setSection}
          onSelectLabel={selectLabel}
          onCreateLabel={() => editLabel('create')}
          onSelectManagementView={setManagementView}
          onOpenAbout={openAbout}
          onLogout={handleLogout}
        />
      </div>

      <div class:mobile-detail-mode={mobileDetailOpen} class:real-pending-present={realProofs.length>0||realStorageUnavailable||replyProofs.length>0||replyStorageUnavailable||typedDraftProofs.length>0||typedDraftStorageUnavailable} class="fm-workspace-body">
        {#if realProofs.length||realStorageUnavailable||replyProofs.length||replyStorageUnavailable||typedDraftProofs.length||typedDraftStorageUnavailable}
          <div class="flex max-h-[25dvh] min-w-0 flex-wrap items-center gap-2 overflow-auto border-b border-[var(--fm-border)] bg-[var(--fm-surface)] px-3 py-1.5" role="region" aria-label={t('compose.realPendingTitle')}>
            {#if realStorageUnavailable}<p class="text-xs text-[var(--fm-warning)]">{t('compose.realStorageUnavailable')}</p>{/if}
            {#if realProofs.length}<p class="text-xs font-medium">{t('compose.realPendingTitle')}</p>{/if}
            {#each realProofs as proof (proof.operationId)}
              <Button variant="outline" size="sm" disabled={realReviewPending||!!realReview||authExpired} onclick={()=>void checkRealProof(proof)}>{t('compose.realCheckStatus')} · {proof.operationId.slice(-8)}</Button>
            {/each}
            {#if replyStorageUnavailable}<p class="text-xs text-[var(--fm-warning)]">{t('compose.replyStorageUnavailable')}</p>{/if}
            {#if replyProofs.length}<p class="text-xs font-medium">{t('compose.replyPendingTitle')}</p>{/if}
            {#each replyProofs as proof (proof.operationId)}
              {#if replyInactive?.proof.operationId===proof.operationId&&replyInactive.proof.ownerUserId===proof.ownerUserId}
                <span class="text-xs">{t('compose.typedInactive')}</span><Button variant="outline" size="sm" disabled={authExpired} onclick={dismissReplyInactive}>{t('compose.typedAcknowledge')}</Button>
              {:else}
                <Button variant="outline" size="sm" disabled={replyBusy||!!replyChoice||authExpired} onclick={()=>void checkReplyCreation(proof)}>{t('compose.replyCheckDraft')} · {proof.operationId.slice(-8)}</Button>
              {/if}
            {/each}
            {#if typedDraftStorageUnavailable}<p class="text-xs text-[var(--fm-warning)]">{t('compose.typedStorageUnavailable')}</p>{/if}
            {#if typedDraftProofs.length}<p class="text-xs font-medium">{t('compose.typedPendingTitle')}</p>{/if}
            {#each typedDraftProofs as proof (proof.operationId)}
              {#if typedInactive?.proof.operationId===proof.operationId}
                <span class="text-xs">{t('compose.typedInactive')}</span><Button variant="outline" size="sm" disabled={authExpired} onclick={dismissTypedInactive}>{t('compose.typedAcknowledge')}</Button>
              {:else}
                <Button variant="outline" size="sm" disabled={typedDraftLookupBusy||realReviewPending||replyBusy||failedRecoveryBusy||authExpired} onclick={()=>void checkTypedDraftProof(proof)}>{t(proof.kind==='failed-abandon'?'compose.failedRecoveryCheck':'compose.typedCheckDraft')} · {proof.operationId.slice(-8)}</Button>
              {/if}
            {/each}
          </div>
        {/if}
        <div class="fm-workspace-shell">
          <AppSidebar
            activeSection={activeSection}
            {managementView}
            labels={userLabels}
            {activeLabelId}
            {collapsed}
            {rail}
            {navigationOpen}
            counts={attentionCounts}
            {pending}
            onCompose={() => {
              openCompose('new');
            }}
            onSelectSection={setSection}
            onSelectLabel={selectLabel}
            onCreateLabel={() => editLabel('create')}
            onSelectManagementView={setManagementView}
            onToggleCollapsed={toggleSidebar}
          />

          <main class:settings-main={activeSection === 'profile'} class="fm-workspace-main" aria-label={t('shell.mailWorkspace')}>
            {#if activeSection === 'profile'}
              <div class="h-full overflow-y-auto bg-fm-surface p-4 sm:p-6 lg:p-8">
                {#if managementView === 'settings' && ProfilePane}
                  <ProfilePane
                    tab={urlState.settingsTab}
                    onTabChange={(settingsTab) => updateWorkspaceUrl({ settingsTab })}
                    metrics={ownerMetrics}
                    {pending}
                    {profile}
                    systemHealth={notifications.health}
                    pendingAttentionCount={notifications.summary?.pendingCount ?? null}
                    onRefreshHealth={() => {
                      notifications.invalidate();
                      void notifications.checkHealth(true);
                      void refreshOwnerMetrics(true);
                    }}
                    {authExpired}
                    diagnostics={data.runtimeDiagnostics ? {
                      ...data.runtimeDiagnostics,
                      senderConfigured: mailIdentityOptions.addresses.some((address) => address.sendReady)
                    } : null}
                    status={profileStatus}
                    onSave={saveProfile}
                    onOpenTrash={() => setSection('trash')}
                    onOpenDomains={() => setManagementView('domains')}
                    onOpenAddresses={() => setManagementView('addresses')}
                    onQuarantineRelease={(id) => {
                      if (!workspaceSync) return;
                      handleWorkspaceSync({ type: 'mailbox-refresh', id: `email:${id}` });
                    }}
                    onQuarantinePageChange={(cursor, number, direction) => updateWorkspaceUrl({ quarantineCursor: cursor, quarantinePage: number, quarantineDirection: direction }, true)}
                    onQuarantineOpenChange={setQuarantineSectionOpen}
                  />
                {:else if managementView !== 'settings' && MailIdentityManager}
                  <MailIdentityManager
                    view={managementView}
                    initialDomainId={urlManagementDomainId ?? ''}
                    onViewAddressesForDomain={(domainId) => setManagementView('addresses', domainId)}
                    onNavigationGuardChange={(guard) => { managementNavigationGuard = guard; }}
                    onSelectedDomainChange={(domainId) => {
                      updateWorkspaceUrl({ managementDomainId: domainId }, true);
                    }}
                    onOptionsChange={(options) => {
                      const changed = JSON.stringify(mailIdentityOptions) !== JSON.stringify(options);
                      mailIdentityOptions = options;
                      if (changed) workspaceSync?.publish({ type: 'mail-identity-options-changed' });
                    }}
                  />
                {:else if managementView === 'settings' ? profilePaneLoadFailed : mailIdentityManagerLoadFailed}
                  <p class="mx-auto max-w-lg rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] p-5 text-sm text-[var(--fm-text-secondary)]" role="alert">
                    {t('shell.managementLoadFailed', { section: managementTitle })}
                  </p>
                {:else}
                  <div
                    class={`grid gap-5 ${managementView === 'settings' ? '' : 'mx-auto max-w-[72rem]'}`}
                    role="status"
                    data-management-loading
                  >
                    <p class="sr-only">{t('shell.managementLoading', { section: managementTitle })}</p>
                    {#if managementView === 'settings'}
                      <div class="grid gap-2 py-1">
                        <Skeleton width="11rem" height="1.375rem" />
                        <Skeleton width="min(24rem, 75%)" height="0.75rem" />
                      </div>
                      <div class="flex flex-wrap gap-3 border-b border-[var(--fm-border)] pb-4" aria-hidden="true">
                        {#each Array(4) as _, index (index)}<Skeleton width={index === 0 ? '5rem' : '4rem'} height="1.25rem" />{/each}
                      </div>
                      <div class="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--fm-border)] bg-[var(--fm-surface)]">
                        <div class="grid gap-2 border-b border-[var(--fm-border)] px-4 py-3">
                          <Skeleton width="9rem" height="0.875rem" />
                          <Skeleton width="min(20rem, 75%)" height="0.75rem" />
                        </div>
                        <div class="grid gap-4 p-4">
                          <Skeleton height="2.5rem" />
                          <Skeleton height="2.5rem" />
                        </div>
                      </div>
                    {:else}
                      <div class="flex flex-wrap items-center justify-between gap-3 py-1" aria-hidden="true">
                        <div class="grid gap-2">
                          <Skeleton width="11rem" height="1.375rem" />
                          <Skeleton width="min(18rem, 70vw)" height="0.75rem" />
                        </div>
                        <Skeleton width="8rem" height="2.25rem" />
                      </div>
                      <div class="grid gap-3 border-b border-[var(--fm-border)] py-3 sm:grid-cols-[minmax(12rem,1fr)_9rem_7rem_auto]" aria-hidden="true">
                        <Skeleton height="2.25rem" />
                        <Skeleton height="2.25rem" />
                        <Skeleton height="2.25rem" />
                        <Skeleton width="5rem" height="2.25rem" />
                      </div>
                      <div class="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--fm-border)] bg-[var(--fm-surface)]" aria-hidden="true">
                        <div class="grid gap-0 divide-y divide-[var(--fm-border)]">
                          {#each Array(5) as _, index (index)}
                            <div class="grid min-h-16 gap-3 px-4 py-3 sm:grid-cols-[minmax(12rem,1fr)_9rem_7rem_auto] sm:items-center">
                              <Skeleton width="min(15rem, 80%)" height="1rem" />
                              <Skeleton width="6rem" height="0.875rem" />
                              <Skeleton width="5rem" height="0.875rem" />
                              <Skeleton width="4rem" height="2rem" />
                            </div>
                          {/each}
                        </div>
                      </div>
                    {/if}
                  </div>
                {/if}
              </div>
            {:else}
              <div
                bind:this={workspaceElement}
                class:detail-open={mobileDetailOpen}
                class:list-layout={readingLayout === 'list' || !effectiveListWidthRange.fits}
                data-reading-layout={readingLayout}
                class="mail-workspace"
                data-list-width-preference={listWidth}
                data-list-width-effective={effectiveListWidth}
                style={`--fm-list-width: ${effectiveListWidth}px`}
              >
                <section id="fm-mail-list" tabindex="-1" class="mail-list-panel" aria-label={t('mail.listLabel', { section: t('shell.mailNavigation') })}>
                  <FolderHeader
                    activeSection={activeSection}
                    heading={folderHeading}
                    mobile={mobileTopbar}
                    {readingLayout}
                    onToggleReadingLayout={toggleReadingLayout}
                    filter={mailFilter}
                    identityFilter={mailIdentityFilter}
                    {scopeName}
                    identityOptions={mailIdentityOptions}
                    loading={activeSection === 'trash' ? trashLoading || trashRefreshing : mailboxLoading || mailboxRefreshing || mailboxLoadingMore}
                    {mailSearch}
                    onFilterChange={handleFilterChange}
                    onIdentityFilterChange={handleIdentityFilterChange}
                    onRefresh={refreshWorkspace}
                  />
                  {#if activeSection === 'label'}
                    <div class="flex items-center gap-1 border-b border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-1" role="toolbar" aria-label={t('shell.labels')}>
                      <Tag class="size-3.5 text-[var(--fm-text-muted)]" aria-hidden="true" />
                      <IconButton ariaLabel={t('label.rename')} title={t('label.rename')} size="sm" onclick={() => editLabel('rename')}><Pencil class="size-4" aria-hidden="true" /></IconButton>
                      <IconButton ariaLabel={t('label.delete')} title={t('label.delete')} size="sm" class="text-[var(--fm-danger)]" onclick={() => (deleteLabelConfirmOpen = true)}><Trash2 class="size-4" aria-hidden="true" /></IconButton>
                    </div>
                  {/if}
                  {#if activeSection === 'trash'}
                    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-2">
                      <span class="text-xs text-[var(--fm-text-muted)]">{t('mail.trashRetention')}</span>
                      <button bind:this={emptyTrashTrigger} class="fm-touch-target min-h-9 rounded-[var(--radius-md)] border border-[var(--fm-danger)]/40 px-2.5 text-xs font-medium text-[var(--fm-danger)] hover:bg-[var(--fm-danger-soft)]" type="button" disabled={pending || trashItems.length === 0} onclick={() => (emptyTrashConfirmOpen = true)}>{t('mail.emptyTrash')}</button>
                    </div>
                  {/if}
                  {#if activeSection !== 'drafts' && activeSection !== 'trash'}
                    <div class="list-tools" class:combined={activeSection === 'inbox' && !bulkExpanded}>
                      <div class="bulk-toolbar" class:expanded={bulkExpanded} role="group" tabindex="-1" aria-busy={bulkBusy} aria-label={t('mail.bulkActions')}>
                        <label class="bulk-select-control fm-touch-target" title={bulkAllSelected ? t('mail.clearSelection') : t('mail.selectPage')}>
                          <input
                            id="fm-select-loaded"
                            class="fm-mail-check"
                            bind:this={bulkSelectInput}
                            type="checkbox"
                            checked={bulkAllSelected}
                            aria-label={bulkAllSelected ? t('mail.clearSelection')
                              : activeSection === 'inbox' && !bulkExpanded
                                ? `${t('mail.selectPage')} (${t('mail.selectPageShort')})`
                                : t('mail.selectPage')}
                            aria-checked={bulkSomeSelected ? 'mixed' : bulkAllSelected ? 'true' : 'false'}
                            disabled={bulkBusy || bulkSelectableIds.length === 0 || mailboxLoading || Boolean(mailboxError)}
                            onchange={selectAllVisible}
                          />
                        </label>
                        <div class="bulk-summary" role="status" aria-atomic="true">
                          {#if bulkExpanded}
                            <strong class="bulk-context block text-[var(--fm-text)]">{translateCount(i18n.locale, 'mail.selectedCount', bulkSelectedVisibleCount)}</strong>
                            <bdi class="block truncate" title={scopeName}>{scopeName}</bdi>
                          {:else}
                            <label for="fm-select-loaded" title={t('mail.selectPage')} class="select-page">
                              <span>{t('mail.selectPage')}</span>
                              <span>{t('mail.selectPageShort')}</span>
                            </label>
                          {/if}
                        </div>
                        {#if bulkExpanded}
                          {#if bulkSelectedThreadCount > 0 && activeSection !== 'starred' && activeSection !== 'label'}
                            <label class="thread-scope inline-flex min-w-0" title={t('mail.threadScopeDescription')}>
                              <span class="sr-only">{t('mail.threadScope')}</span>
                              <select
                                class="min-h-8 w-full min-w-0 rounded-[var(--radius-md)] border border-[var(--fm-border-strong)] bg-[var(--fm-surface)] px-1 text-xs text-[var(--fm-text)]"
                                aria-label={t('mail.threadScope')}
                                aria-describedby="bulk-scope-description"
                                disabled={bulkBusy}
                                value={bulkThreadScope}
                                onchange={(event) => chooseBulkScope(event.currentTarget.value)}
                              >
                                <option value="selected">{t('mail.threadScopeSelected')}</option>
                                <option value="filtered">{t('mail.threadScopeFiltered')}</option>
                                <option value="owner">{t('mail.threadScopeOwner')}</option>
                              </select>
                              <span id="bulk-scope-description" class="sr-only">{t('mail.threadScopeDescription')}</span>
                            </label>
                          {/if}
                          <div class="bulk-actions" onfocusin={revealBulkMenuItem}>
                            {#if activeSection === 'inbox'}
                              <DropdownMenu disabled={bulkBusy} id="inbox-category-actions" viewportAware showChevron={false} triggerAriaLabel={t('mail.category.move')} triggerTitle={t('mail.category.move')} class="bulk-action-menu">
                                {#snippet trigger()}<Inbox class="size-4" aria-hidden="true" />{/snippet}
                                {#snippet children()}
                                  {#each inboxCategories as category}
                                    <button class="menu-action" role="menuitem" type="button" disabled={bulkBusy} onclick={() => void changeSelectedCategory(category)}>{t(`mail.category.${category}`)}</button>
                                  {/each}
                                  <button class="menu-action" role="menuitem" type="button" disabled={bulkBusy} onclick={() => void changeSelectedCategory(null)}>{t('mail.category.automatic')}</button>
                                {/snippet}
                              </DropdownMenu>
                            {/if}
                            <IconButton ariaLabel={t('label.bulkManage')} title={t('label.bulkManage')} size="sm" disabled={bulkBusy} onclick={openBulkLabelDialog}><Tag class="size-4" aria-hidden="true" /></IconButton>
                            {#if activeSection === 'archive' || ((activeSection === 'starred' || activeSection === 'label') && bulkHasArchivedInbox)}
                              <IconButton ariaLabel={t('mail.moveToInbox')} title={t('mail.moveToInbox')} size="sm" disabled={bulkBusy} onclick={() => void handleBulkMutation('unarchive')}><Inbox class="size-4" aria-hidden="true" /></IconButton>
                            {/if}
                            {#if activeSection === 'inbox' || ((activeSection === 'starred' || activeSection === 'label') && bulkHasUnarchivedInbox)}
                              <IconButton ariaLabel={t('shell.archive')} title={t('shell.archive')} size="sm" disabled={bulkBusy} onclick={() => void handleBulkMutation('archive')}><Archive class="size-4" aria-hidden="true" /></IconButton>
                            {/if}
                            {#if bulkCanMutateMessages}
                              <IconButton ariaLabel={t('mail.markRead')} title={t('mail.markRead')} size="sm" disabled={bulkBusy} onclick={() => void handleBulkMutation('read')}><MailOpen class="size-4" aria-hidden="true" /></IconButton>
                              <IconButton ariaLabel={t('mail.moveTrash')} title={t('mail.moveTrash')} variant="ghost" size="sm" class="text-[var(--fm-danger)]" disabled={bulkBusy} onclick={() => void handleBulkMutation('trash')}><Trash2 class="size-4" aria-hidden="true" /></IconButton>
                              <DropdownMenu disabled={bulkBusy} id="bulk-more-actions" viewportAware align="end" showChevron={false} triggerAriaLabel={t('mail.moreActions')} triggerTitle={t('mail.moreActions')} class="bulk-action-menu">
                                {#snippet trigger()}
                                  <MoreHorizontal class="size-4" aria-hidden="true" />
                                {/snippet}
                                {#snippet children()}
                                  <button class="menu-action" role="menuitem" type="button" disabled={bulkBusy} onclick={() => void handleBulkMutation('unread')}><Mail class="size-4" aria-hidden="true" />{t('mail.markUnread')}</button>
                                  <button class="menu-action" role="menuitem" type="button" disabled={bulkBusy} onclick={() => void handleBulkMutation('star')}><Star class="size-4" aria-hidden="true" />{t('mail.star')}</button>
                                  <button class="menu-action" role="menuitem" type="button" disabled={bulkBusy} onclick={() => void handleBulkMutation('unstar')}><Star class="size-4" aria-hidden="true" />{t('mail.unstar')}</button>
                                {/snippet}
                              </DropdownMenu>
                            {/if}
                            <IconButton ariaLabel={t('mail.clearSelection')} size="sm" class="bulk-clear text-[var(--fm-primary)]" disabled={bulkBusy} onclick={clearBulkSelection}><X class="size-4" aria-hidden="true" /></IconButton>
                          </div>
                          {#if bulkSelectedThreadCount && bulkThreadScope !== 'selected'}
                            <p class="w-full px-2 py-1 text-xs text-[var(--fm-text)]" role="status">
                              {t(bulkThreadScope === 'owner' ? 'mail.ownerScopeNotice' : 'mail.filteredScopeNotice')}
                            </p>
                          {/if}
                        {/if}
                      </div>
                      {#if bulkHasDraftSelection}
                        <p class="border-b border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-1 text-xs text-[var(--fm-text-muted)]" role="status">{t('mail.bulkDraftRestriction')}</p>
                      {/if}
                      {#if activeSection === 'inbox'}
                        <InboxCategoryTabs bind:compact={compactCategories} category={inboxCategory} onChange={handleCategoryChange} />
                      {/if}
                    </div>
                  {/if}
                  <MessageList
                    {compactCategories}
                    category={activeSection === 'inbox' ? inboxCategory : undefined}
                    fullWidth={readingLayout === 'list' && desktopWorkspace.current}
                    pending={bulkBusy}
                    onArchive={activeSection !== 'trash' ? handleRowArchive : undefined}
                    onToggleRead={activeSection !== 'trash' ? handleToggleRead : undefined}
                    onRemove={activeSection !== 'trash' ? handleDeleteMessage : undefined}
                    activeSection={activeSection}
                    messages={visibleMessages}
                    selectedThreadId={readingLayout === 'list' && !mobileDetailOpen ? null : selectedThreadId}
                    threads={visibleThreads}
                    selectedMessageId={readingLayout === 'list' && !mobileDetailOpen ? null : selectedMessageId}
                    query={searchQuery}
                    filter={mailFilter}
                    viewKey={`${mailboxViewScope}:${activeSection === 'trash' ? trashPageNumber : mailboxPageNumber}`}
                    identityScoped={Boolean(mailIdentityFilter)}
                    refreshing={listRefreshing}
                    loading={listLoading}
                    loadingMore={activeSection === 'trash' ? trashLoading : mailboxLoadingMore}
                    {pagingDisabled}
                    error={activeSection === 'trash' ? trashError : mailboxError}
                    hasMore={activeSection === 'trash' ? trashHasMore : mailboxPages?.[activeSection]?.hasMore ?? false}
                    onSelect={handleSelectMessage}
                    onSelectThread={handleSelectThread}
                    onToggleStar={activeSection === 'trash' ? undefined : handleToggleStar}
                    onClearFilters={clearMailFilters}
                    onRefresh={refreshWorkspace}
                    pageNumber={activeSection === 'trash' ? trashPageNumber : mailboxPageNumber}
                    totalPages={activeSection !== 'trash' && mailboxPages?.[activeSection]?.searchTotal !== undefined ? Math.max(1, Math.ceil(mailboxPages[activeSection]!.searchTotal! / mailboxPages[activeSection]!.limit)) : undefined}
                    onPreviousPage={previousListPage}
                    onLoadMore={loadMoreMailbox}
                    selectable={activeSection !== 'drafts' && activeSection !== 'trash'}
                    selectedMessageIds={selectedMessageIdSet}
                    onToggleSelect={toggleBulkSelection}
                  />
                </section>
                <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                <div
                  class="mail-splitter"
                  role="separator"
                  tabindex="0"
                  aria-orientation="vertical"
                  aria-controls="fm-mail-list"
                  aria-valuemin={effectiveListWidthRange.min}
                  aria-valuemax={effectiveListWidthRange.max}
                  aria-valuenow={effectiveListWidth}
                  aria-keyshortcuts="ArrowLeft ArrowRight Home End Enter"
                  aria-label={t('mail.adjustList')}
                  title={t('mail.listWidthHint')}
                  onpointerdown={startListResize}
                  onkeydown={adjustListWidth}
                ></div>
                <section id="fm-mail-reader" tabindex="-1" class="mail-detail-panel" aria-label={t('mail.detail')}>
                  {#if (messageReaderVisible || keepSplitReader) && !readerOpen}
                    <MessageDetail
                    onApplyAiCategory={activeSection === 'inbox' ? applyAiCategory : undefined}
                    message={selectedMessage}
                    deliveryDetail={selectedDeliveryDetail}
                    deliveryDetailError={selectedDeliveryDetailError}
                    deliveryDetailPending={manualDeliveryRefreshPending || deliveryDetailPendingId === selectedMessage?.id}
                    inboundDetail={selectedInboundDetail}
                    inboundDetailError={selectedInboundDetailError}
                    inboundDetailPending={inboundDetailPendingId === selectedMessage?.id}
                    workspaceBody={selectedWorkspaceBody}
                    workspaceAttachments={selectedMessage ? workspaceBodies[selectedBodyKey]?.attachments ?? [] : []}
                    workspaceBodyError={selectedWorkspaceBodyError}
                    workspaceBodyPending={workspaceBodyPendingId === selectedBodyKey}
                    {pending}
                    statusRefreshError={deepLinkedRefreshError === selectedMessage?.id}
                    {readerBlocked} onReloadStatus={retryReaderStatus}
                    rawDownloadHref={selectedInboundDownloadHref}
                    showBack={true}
                    sectionTitle={activeSectionTitle}
                    threadMessages={selectedThreadMessages}
                    onBack={closeMobileDetail}
                    onEditDraft={handleEditDraft}
                    onForward={handleForwardMessage}
                    onReply={handleReplyMessage}
                    onReplyAll={selectedReplyAllAvailable ? handleReplyAllMessage : undefined}
                    trashMode={readingTrash}
                    onRestore={activeSection === 'trash' ? handleRestoreTrash : undefined}
                    onPermanentDelete={activeSection === 'trash' ? handlePermanentDelete : undefined}
                    onReportHtmlIssue={handleReportHtmlIssue}
                    onReloadDeliveryDetail={handleReloadDeliveryDetail}
                    onRetryDelivery={retryMessageDelivery}
                    attentionPending={Boolean(notifications.mutation)}
                    onAttentionAction={handleAttentionAction}
                    onReloadInboundDetail={handleReloadInboundDetail}
                    onArchive={activeSection !== 'trash' ? handleRowArchive : undefined}
                    onRemove={handleDeleteMessage}
                    onSelectThreadMessage={handleSelectMessage}
                    onToggleRead={handleToggleRead}
                    onToggleStar={handleToggleStar}
                    onManageLabels={(message) => (labelTargetMessage = message)}
                    onOpenReader={openReader}
                    standaloneHref={selectedMessage ? standaloneMessageHref(selectedMessage) : null}
                    bodyView={selectedBodyView}
                    onBodyViewChange={changeSelectedBodyView}
                    />
                  {:else if readerOpen}
                    <div class="grid h-full place-items-center p-6 text-center text-sm text-[var(--fm-text-muted)]">{t('mail.readerOpen')}</div>
                  {/if}
                </section>
              </div>
            {/if}
          </main>
        </div>

      </div>
    </div>

    {#if readerOpen && selectedMessage}
      <ReaderDialog id="reader-dialog" open showHeader={false} title={selectedMessage.subject || t('mail.noSubject')} onClose={() => void closeReader()}>
        <MessageDetail
                    onApplyAiCategory={activeSection === 'inbox' ? applyAiCategory : undefined}
          message={selectedMessage}
          deliveryDetail={selectedDeliveryDetail}
          deliveryDetailError={selectedDeliveryDetailError}
          deliveryDetailPending={manualDeliveryRefreshPending || deliveryDetailPendingId === selectedMessage.id}
          inboundDetail={selectedInboundDetail}
          inboundDetailError={selectedInboundDetailError}
          inboundDetailPending={inboundDetailPendingId === selectedMessage.id}
          workspaceBody={selectedWorkspaceBody}
          workspaceAttachments={workspaceBodies[selectedBodyKey]?.attachments ?? []}
          workspaceBodyError={selectedWorkspaceBodyError}
          workspaceBodyPending={workspaceBodyPendingId === selectedBodyKey}
          {pending}
          statusRefreshError={deepLinkedRefreshError === selectedMessage.id}
          {readerBlocked} onReloadStatus={retryReaderStatus}
          rawDownloadHref={selectedInboundDownloadHref}
          threadMessages={selectedThreadMessages}
          onEditDraft={handleEditDraft}
          onForward={handleForwardMessage}
          onReply={handleReplyMessage}
          onReplyAll={selectedReplyAllAvailable ? handleReplyAllMessage : undefined}
          trashMode={readingTrash}
          onRestore={activeSection === 'trash' ? handleRestoreTrash : undefined}
          onPermanentDelete={activeSection === 'trash' ? handlePermanentDelete : undefined}
          onReportHtmlIssue={handleReportHtmlIssue}
          onReloadDeliveryDetail={handleReloadDeliveryDetail}
          onRetryDelivery={retryMessageDelivery}
          attentionPending={Boolean(notifications.mutation)}
          onAttentionAction={handleAttentionAction}
          onReloadInboundDetail={handleReloadInboundDetail}
          onArchive={activeSection !== 'trash' ? handleRowArchive : undefined}
          onRemove={handleDeleteMessage}
          onSelectThreadMessage={handleSelectMessage}
          onToggleRead={handleToggleRead}
          onToggleStar={handleToggleStar}
          onManageLabels={(message) => (labelTargetMessage = message)}
          onCloseReader={() => void closeReader()}
          bodyView={selectedBodyView}
          readerMode
          onBodyViewChange={changeSelectedBodyView}
        />
      </ReaderDialog>
    {/if}

    {#if composeOpen}
      {#if ComposeModal}
        <ComposeModal
          autosaveMessage={realDraftLocked?t('compose.realUnknown'):typedDraftLocked?t('compose.typedSaveUnknown'):composeAutosaveMessage}
          autosaveStatus={composeAutosaveStatus}
          draftId={composeDraftId}
          expectedUpdatedAt={composeLiveInput?.expectedUpdatedAt}
          bodyRevision={composeLiveInput ? composeLiveInput.bodyRevision ?? null : undefined}
          initialInput={composeInitialInput}
          {recipientSuggestions}
          originalFiles={forwardFileSession?.files}
          originalFileChoiceId={forwardFileChoice?.attachment.id}
          originalCopiedIds={forwardCopiedIds}
          onReviewOriginalFile={reviewOriginalFile}
          onCopyOriginalFile={copyOriginalFile}
          onCancelOriginalFile={()=>{if(!forwardCopyBusy)forwardFileChoice=null;}}
          mode={composeMode}
          pending={composeBusy}
          backgroundAutosave={composeAutosavePending && !pending && !composeManualPending && !composeClosePending && !composeAttachmentsBusy}
          locked={realComposerLocked}
          lockedCloseAllowed={realDraftLocked||typedDraftLocked||realSaveUncertain}
          saveOutcomeUnknown={realSaveUncertain||typedDraftLocked}
          onCheckSave={typedEditorPending?()=>checkTypedDraftProof(typedEditorPending!):undefined}
          checkSavePending={typedDraftLookupBusy}
          verifiedSingleReply={!!replyAuthority}
          manualSaving={composeManualPending}
          savedAttachments={composeLiveInput?.attachments}
          savedAttachmentRevision={composeLiveInput?.attachmentRevision}
          fileMode={composeWriteMode?.mode==='real-v2'?'modern':composeWriteMode?.mode==='legacy'?'legacy':'checking'}
          {authExpired}
          {profile}
          senderAddresses={mailIdentityOptions.addresses}
          onClose={closeCompose}
          onDiscard={discardCompose}
          draftConflict={draftConflict}
          localEditedAt={draftConflictLocalEditedAt}
          onLoadServerDraft={loadServerDraft}
          onSaveDraftCopy={composeWriteMode?.mode==='legacy'?saveDraftCopy:undefined}
          onOverwriteServerDraft={composeWriteMode?.mode==='legacy'?overwriteServerDraft:undefined}
          onAttachmentUncertain={(id) => {
            if (!composeOpen || composeDraftId !== id) return;
            if (!draftConflict) draftConflict = { id, sentAt: '' };
            composeAutosaveStatus = 'error';
            composeAutosaveMessage = t('compose.saveUnknown');
          }}
          onAttachmentBusyChange={(busy) => { composeAttachmentsBusy = busy; }}
          onPrepareAttachments={prepareComposeAttachments}
          onMutateAttachment={mutateComposeAttachment}
          onRecipientEdit={() => composeAutosave.changed()}
          onInputChange={(input) => {
            if(realComposerLocked)return;
            composeAutosave.changed();
            const nextInput = withCurrentComposePersistence(input);
            const nextSignature = serializeComposeInput(nextInput);

            composeLiveInput = nextInput;
            composeTouched = true;

            if (authExpired) {
              authRecoverySaveRequired = true;
              composeAutosaveStatus = 'error';
              composeAutosaveMessage = t('compose.authExpiredDraftPreserved');
              return;
            }
            if (authRecoverySaveRequired) authRecoverySaveRequired = false;

            if (!hasComposeContent(nextInput)) {
              composeAutosaveStatus = 'idle';
              composeAutosaveMessage = t('compose.autosaveIdle');
              return;
            }

            if (nextSignature === composeLastSavedSignature) {
              composeAutosaveStatus = 'saved';
              return;
            }

            composeAutosaveStatus = 'dirty';
            composeAutosaveMessage = t(composeWriteMode?.mode==='legacy'?'compose.autosavePending':composeWriteMode?'compose.typedManualSave':'compose.typedModeUnavailable');
          }}
          onSaveDraft={saveDraft}
          onSend={sendMessage}
        />
      {:else}
        <div
          class="fixed bottom-4 right-4 z-50 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface)] px-4 py-3 text-sm text-[var(--fm-text)] shadow-[var(--fm-shadow-overlay)]"
          role="status"
          aria-live="polite"
        >{t('compose.loadingEditor')}</div>
      {/if}
    {/if}

    <WebReplyDialog choice={replyChoice} preview={replyPreview} recovery={replyRecovery} error={replyError} busy={replyBusy} onChoose={chooseReplyQuote} onBack={backReplyChoice} onCreate={createReplyDraft} onClose={cancelReplyDialog} onLookup={checkReplyCreation}/>
    <WebForwardDialog preview={forwardPreview} busy={forwardBusy} onCreate={createForwardDraft} onClose={cancelForwardDialog}/>
    <WebFailedFileRecoveryDialog selection={failedRecoverySelection} pending={failedRecoveryPending} selectedId={failedRecoveryChoice}
      busy={failedRecoveryBusy||typedDraftLookupBusy} error={failedRecoveryError} onSelect={selectFailedRecoveryFile}
      onCancelChoice={()=>{if(!failedRecoveryBusy)failedRecoveryChoice=null;}} onConfirm={abandonSelectedFailedFile} onRefresh={refreshFailedRecovery}
      onLookup={async()=>{if(failedRecoveryPending)await checkFailedRecoveryProof(failedRecoveryPending);}}
      onOpen={openAfterFailedRecovery} onClose={cancelFailedRecovery}/>
    <WebRealSendDialog review={realReview} result={realResult} busy={realReviewPending} onConfirm={confirmRealReview} onCancel={cancelRealReview} onCloseResult={closeRealResult} onLookup={checkRealProof}/>


    <AboutDialog open={aboutOpen} version={data.projectVersion} restoreFocusElement={aboutRestoreFocusElement} onClose={() => (aboutOpen = false)} />

    <Dialog id="label-editor" open={labelEditorMode !== null} title={labelEditorMode === 'rename' ? t('label.rename') : t('label.create')} restoreFocusElement={labelCreateTarget ? document.getElementById('fm-manage-message-labels') : null} dismissible={!labelActionPending} closeOnBackdrop={!labelActionPending} backdropClass={readerOpen ? 'z-[90]' : ''} onClose={closeLabelEditor}>
      <form onsubmit={(event) => { event.preventDefault(); void saveLabel(); }}>
        {#if labelEditorInterrupted}<Banner variant="warning" class="mb-3">{t('label.interrupted')}</Banner>{/if}
        <TextField id="mail-label-name" label={t('label.name')} bind:value={labelEditorName} maxlength={48} required disabled={labelActionPending} />
        <div class="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onclick={closeLabelEditor} disabled={labelActionPending}>{t('common.cancel')}</Button>
          <Button type="submit" loading={labelActionPending} disabled={authExpired}>{t('label.save')}</Button>
        </div>
      </form>
    </Dialog>

    <Dialog id="message-labels" open={labelTargetMessage !== null} title={t('label.apply')} backdropClass={readerOpen ? 'z-[90]' : ''} onClose={() => (labelTargetMessage = null)}>
      {#if labelTargetMessage}
        <p class="mb-3 truncate text-xs text-[var(--fm-text-muted)]">{labelTargetMessage.subject || t('mail.noSubject')}</p>
        {#if userLabels.length === 0}<p class="text-sm text-[var(--fm-text-muted)]">{t('label.empty')}</p>{/if}
        <div class="grid gap-1">
          {#each userLabels as userLabel (userLabel.id)}
            <Checkbox id={`message-label-${userLabel.id}`} label={userLabel.name} checked={(labelTargetMessage.userLabels ?? []).some((item) => item.id === userLabel.id)} disabled={labelActionPending || authExpired} class="rounded-[var(--radius-md)] px-2 hover:bg-[var(--fm-surface-hover)]" onchange={() => { if (labelTargetMessage) void toggleMessageLabel(labelTargetMessage, userLabel.id); }} />
          {/each}
        </div>
        <Button variant="ghost" size="sm" class="mt-3" onclick={() => { const target = labelTargetMessage; labelTargetMessage = null; editLabel('create', target); }}>{t('label.create')}</Button>
      {/if}
    </Dialog>

    <!-- A fast receipt can replace the form before Dialog runs its first focus frame. -->
    <Dialog id="bulk-message-labels" open={bulkLabelDialogOpen} title={t('label.bulkManage')}
      description={bulkLabelReview ? undefined : t('label.bulkDescription', { count: bulkSelectedMessages.length })}
      initialFocus={() => bulkLabelReview ? document.getElementById('bulk-message-labels') : null}
      fallbackFocus="#fm-mail-list .bulk-toolbar" dismissible={!bulkLabelPending}
      closeOnBackdrop={!bulkLabelPending} onClose={() => (bulkLabelDialogOpen = false)}>
      {#if bulkLabelReview}
        <div use:revealFeedback role="alert" class="space-y-1 text-sm text-[var(--fm-text)] [overflow-wrap:anywhere]">
          <p class="font-semibold">{bulkLabelReview.processed === null
            ? t('label.bulkUnknown')
            : t('label.bulkPartial', { count: bulkLabelReview.processed, total: bulkLabelReview.total })}</p>
          <p>{t('label.bulkCheck')}</p>
          {#if bulkLabelReview.requestId}
            <p class="text-xs text-[var(--fm-text-secondary)]">{t('errors.requestId', { requestId: bulkLabelReview.requestId })}</p>
          {/if}
        </div>
        <div class="mt-5 flex justify-end">
          <Button onclick={() => { bulkLabelDialogOpen = false; void refreshWorkspace(false, true, true); }}>{t('mail.refreshList')}</Button>
        </div>
      {:else}
        {#if userLabels.length}
          <Select id="bulk-label-target" label={t('label.name')} options={userLabels.map((label) => ({ value: label.id, label: label.name }))} value={bulkLabelId} disabled={bulkLabelPending} onchange={(value) => (bulkLabelId = value)} />
        {:else}
          <p class="text-sm text-[var(--fm-text-muted)]">{t('label.empty')}</p>
          <Button variant="ghost" size="sm" class="mt-3" onclick={() => { bulkLabelDialogOpen = false; editLabel('create'); }}>{t('label.create')}</Button>
        {/if}
        <div class="mt-5 grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:flex sm:flex-wrap sm:justify-end">
          <Button variant="secondary" class="w-full sm:w-auto" disabled={bulkLabelPending} onclick={() => (bulkLabelDialogOpen = false)}>{t('common.cancel')}</Button>
          <Button variant="outline" class="w-full sm:w-auto" loading={bulkLabelPending} disabled={bulkBusy || !bulkLabelId || !bulkSelectedVisibleCount || authExpired} onclick={() => void changeBulkLabel(false)}>{t('label.removeFromSelected')}</Button>
          <Button variant="primary" class="w-full min-[360px]:col-span-2 sm:w-auto" loading={bulkLabelPending} disabled={bulkBusy || !bulkLabelId || !bulkSelectedVisibleCount || authExpired} onclick={() => void changeBulkLabel(true)}>{t('label.addToSelected')}</Button>
        </div>
      {/if}
    </Dialog>

    <ConfirmDialog id="delete-label-confirm" open={deleteLabelConfirmOpen} title={t('label.delete')} description={t('label.deleteDescription')} confirmLabel={t('label.delete')} pending={labelActionPending} onCancel={() => (deleteLabelConfirmOpen = false)} onConfirm={removeActiveLabel} />

    <Dialog
      id="shortcut-dialog"
      class="!overflow-y-auto [&>div]:!flex-none [&>div]:!overflow-visible"
      restoreFocusElement={shortcutReturnFocus}
      fallbackFocus="#fm-mail-list"
      open={shortcutHelpOpen}
      title={t('shortcut.title')}
      description={t('shortcut.description')}
      onClose={() => (shortcutHelpOpen = false)}
    >
      <label class="flex min-h-11 cursor-pointer items-center gap-3 border-b border-[var(--fm-border)] pb-2 text-sm font-semibold">
        <input type="checkbox" class="size-5 shrink-0 accent-[var(--fm-primary)]" checked={singleKeyShortcuts}
          onchange={(event) => {
            singleKeyShortcuts = event.currentTarget.checked;
            persistLayoutPreferences();
          }} />
        {t('shortcut.enabled')}
      </label>
      <dl class="shortcut-grid">
        <div><dt><kbd>Enter</kbd></dt><dd>{t('shortcut.enter')}</dd></div>
        <div><dt><kbd>/</kbd></dt><dd>{t('shortcut.search')}</dd></div>
        <div><dt><kbd>C</kbd></dt><dd>{t('shortcut.compose')}</dd></div>
        <div><dt><kbd>G</kbd> <kbd>I</kbd></dt><dd>{t('shortcut.inbox')}</dd></div>
        <div><dt><kbd>G</kbd> <kbd>S</kbd></dt><dd>{t('shortcut.sent')}</dd></div>
        <div><dt><kbd>G</kbd> <kbd>D</kbd></dt><dd>{t('shortcut.drafts')}</dd></div>
        <div><dt><kbd>J</kbd> / <kbd>K</kbd></dt><dd>{t('shortcut.nextPrevious')}</dd></div>
        <div><dt><kbd>R</kbd></dt><dd>{t('shortcut.reply')}</dd></div>
        <div><dt><kbd>A</kbd></dt><dd>{t('shortcut.replyAll')}</dd></div>
        <div><dt><kbd>F</kbd></dt><dd>{t('shortcut.forward')}</dd></div>
        <div><dt><kbd>Esc</kbd></dt><dd>{t('shortcut.close')}</dd></div>
        <div><dt><kbd>?</kbd></dt><dd>{t('shortcut.help')}</dd></div>
      </dl>
    </Dialog>

    <ConfirmDialog
      id="empty-trash-confirm"
      open={emptyTrashConfirmOpen}
      anchorElement={emptyTrashTrigger}
      title={t('mail.emptyTrashConfirm')}
      description={t('mail.emptyTrashDescription')}
      confirmLabel={t('mail.emptyTrash')}
      {pending}
      onCancel={() => (emptyTrashConfirmOpen = false)}
      onConfirm={handleEmptyTrash}
    />
  {/if}

  <div id="send-status-announcement" class="sr-only" role="status" aria-live="polite">{sendAnnouncement}</div>
  <ToastRegion
    messages={toastMessages}
    aboveActions={composeOpen}
    onAction={(id) => void toastController.invoke(id)}
    onDismiss={(id) => toastController.dismiss(id)}
  />
</div>

<style>
  .shortcut-grid {
    display: grid;
    gap: 0;
    margin: 0;
  }

  .shortcut-grid div {
    display: grid;
    grid-template-columns: min(32%, 112px) minmax(0, 1fr);
    align-items: center;
    gap: var(--space-4);
    padding: var(--space-2) 0;
    border-bottom: 1px solid var(--fm-border);
  }

  .shortcut-grid div:last-child {
    border-bottom: 0;
  }

  .shortcut-grid dt,
  .shortcut-grid dd {
    margin: 0;
  }

  .shortcut-grid dd {
    color: var(--fm-text-secondary);
    font-size: 13px;
  }

  .shortcut-grid kbd {
    display: inline-flex;
    min-width: 26px;
    min-height: 24px;
    align-items: center;
    justify-content: center;
    padding: 0 6px;
    border: 1px solid var(--fm-border-strong);
    border-radius: var(--radius-sm);
    color: var(--fm-text-secondary);
    background: var(--fm-surface-subtle);
    font: 600 11px/1 var(--font-sans);
  }

  .skip-links {
    z-index: 70;
  }
  .skip-links button {
    position: absolute;
    width: max-content;
    min-height: 44px;
    padding: 10px 14px;
    border-radius: var(--radius-md);
    color: var(--fm-primary);
    background: var(--fm-surface);
    transform: translateY(-150%);
  }
  .skip-links button:focus { transform: none; }
  .mail-list-panel:focus-visible, .mail-detail-panel:focus-visible { outline-offset: -3px; }

  .folder-heading, .folder-counts {
    display: flex;
    min-width: 0;
    align-items: baseline;
    gap: var(--space-2);
  }
  .folder-heading { flex: 1; gap: var(--space-3); }
  .folder-heading h1 {
    min-width: 0;
    color: var(--fm-text);
    font-size: 1.3125rem;
    font-weight: 650;
    line-height: 1.35;
    letter-spacing: -0.02em;
  }
  .folder-counts {
    color: var(--fm-text-muted);
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .folder-counts span { overflow: hidden; text-overflow: ellipsis; }
  .unread-count { color: var(--fm-primary); font-weight: 550; }
  @media (max-width: 900px) {
    .folder-heading { display: block; padding-inline-start: 2px; }
    .folder-heading h1 { font-size: 1rem; }
    .folder-counts { font-size: 0.75rem; gap: 6px; line-height: 1.35; }
  }
  @media (max-width: 359px) {
    .folder-counts span:first-child:not(:only-child) { display: none; }
  }

  .mail-workspace {
    display: grid;
    grid-template-columns: minmax(320px, var(--fm-list-width)) 8px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    height: 100%;
    min-width: 0;
  }

  .mail-workspace.list-layout { grid-template-columns: minmax(0, 1fr); }
  .list-layout .mail-splitter, .list-layout .mail-detail-panel { display: none; }
  .list-layout.detail-open .mail-list-panel { display: none; }
  .list-layout.detail-open .mail-detail-panel { display: block; }
  @media not all and (max-width: 900px) {
    .mail-workspace:not(.list-layout) :global(.fm-detail-back) { display: none; }
  }

  .mail-list-panel {
    container-type: inline-size;
    display: flex;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    background: var(--fm-surface);
  }

  /* Short windows need a single scrollport. The list must not shrink to zero
     beneath the folder header, selection controls and categories. */
  @media (max-height: 480px) {
    .mail-list-panel {
      overflow-y: auto;
      scroll-padding-block: 4px;
    }

    .mail-list-panel > :global(*) { flex: none; }
    .mail-list-panel > :global(.fm-list-scroll) { overflow: visible; }
    .mail-list-panel:has(> :global(.fm-list-loading)) { overflow-anchor: none; }
  }

  .list-tools {
    container-type: inline-size;
    flex: none;
  }

  /* Only the idle toolbar shares a row with categories. Selection expands in
     place so scope always precedes the operations it affects in Tab order. */
  .combined {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
  }

  .combined .bulk-toolbar {
    padding: 0 4px 0 12px;
    flex-wrap: nowrap;
  }

  .select-page { cursor: pointer; }
  .select-page:hover { color: var(--fm-primary); }
  .select-page span + span { display: none; }
  @container (width < 410px) {
    .combined .select-page span:first-child { display: none; }
    .combined .select-page span + span { display: inline; }
  }

  .bulk-toolbar {
    display: flex;
    flex-wrap: wrap;
    min-width: 0;
    min-height: 42px;
    align-items: center;
    gap: 4px;
    border-bottom: 1px solid var(--fm-border);
    background: var(--fm-surface);
    padding: 4px 12px;
  }

  .bulk-select-control {
    display: grid;
    width: 32px;
    height: 32px;
    flex: 0 0 auto;
    place-items: center;
    border-radius: var(--radius-md);
    cursor: pointer;
  }

  .bulk-select-control:hover {
    background: var(--fm-surface-hover);
  }

  .bulk-summary {
    min-width: 0;
    color: var(--fm-text-muted);
    font-size: 0.75rem;
    line-height: 1.3334;
    overflow-wrap: anywhere;
  }

  .expanded { background: var(--fm-primary-soft); outline-offset: -2px; }
  .expanded .bulk-summary { max-width: min(31%, 14rem); }

  .thread-scope {
    flex: 1 1 9rem;
    max-width: min(20rem, 100%);
    margin-left: auto;
  }

  .bulk-actions {
    display: flex;
    flex-wrap: wrap;
    min-width: 0;
    align-items: center;
    gap: 2px;
    margin-left: auto;
  }

  @container (width < 360px) {
    .expanded { padding-inline: 4px; }
    .bulk-actions { gap: 0; }
    .thread-scope { flex-basis: 0; }
  }

  @container (width < 720px) {
    .bulk-actions {
      flex-basis: 100%;
      justify-content: space-between;
    }
  }

  :global(.bulk-action-menu .fm-menu-trigger) {
    width: var(--control-compact);
    height: var(--control-compact);
    padding: 0;
    color: var(--fm-text-secondary);
  }

  :global(.bulk-action-menu .fm-menu-trigger:disabled) { opacity: .5; }

  :global(.bulk-action-menu [role='menu']) {
    width: 13rem;
  }

  /* Keep keyboard focus visible inside Notifications while a transient
     success toast overlaps it. Errors and actionable notices stay above. */
  @media (max-height: 480px) {
    .fm-app-shell[data-density]:has(:global(#delivery-notifications-content))
      > :global(.toast-region:not(:focus-within):not(:has(.toast:not(.success), .interactive))) {
      z-index: 39;
    }
  }

  /* Reserve the actual notification height so a wrapped message never
     covers the reader actions or the list's update and retry controls. */
  .fm-app-shell[data-density]:has(.mail-detail-panel :global(.message-reply-actions), .mail-list-panel :global(.list-notice)):has(> :global(.toast-region:not(.above-actions, [inert]) .toast)) {
    display: flex;
    flex-direction: column;
    height: 100dvh;

    > .fm-app-shell {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
    }

    > .fm-app-shell > .fm-workspace-body { flex: 1; }

    > :global(.toast-region) {
      position: static;
      align-self: flex-end;
      z-index: auto;
      margin: 4px 16px env(safe-area-inset-bottom);
      max-height: min(46dvh, clamp(96px, 20dvh, 12rem));
      overflow-y: auto;
      pointer-events: auto;
    }
  }

  .mail-detail-panel {
    min-width: 0;
    min-height: 0;
    background: var(--fm-surface);
  }

  .mail-splitter {
    position: relative;
    z-index: 5;
    cursor: col-resize;
    touch-action: none;
    background: linear-gradient(var(--fm-border), var(--fm-border)) center / 1px 100% no-repeat;
    outline-offset: -2px;
  }

  .mail-splitter::after {
    position: absolute;
    top: 50%;
    left: 50%;
    width: 3px;
    height: 42px;
    border-radius: var(--radius-pill);
    background: var(--fm-border-strong);
    content: '';
    transform: translate(-50%, -50%);
    transition: background var(--motion-fast);
  }

  .mail-splitter:hover::after,
  .mail-splitter:focus-visible::after,
  .mail-splitter:active::after {
    background: var(--fm-primary);
  }

  @media (forced-colors: active) {
    .mail-splitter::after { background: ButtonText; forced-color-adjust: none; }
  }

  @media (max-width: 900px), (any-pointer: coarse) {
    .bulk-select-control,
    :global(.bulk-action-menu .fm-menu-trigger) {
      width: 44px;
      height: 44px;
    }

    .thread-scope select,
    .bulk-actions .menu-action { min-height: 44px; }
  }

  @media (max-width: 900px) {
    .settings-main {
      height: 100%;
    }

    .mail-workspace {
      grid-template-columns: minmax(0, 1fr);
    }

    .mail-splitter {
      display: none;
    }

    .mail-detail-panel,
    .mail-workspace.detail-open .mail-list-panel {
      display: none;
    }

    .mail-workspace.detail-open .mail-detail-panel {
      display: block;
    }
  }

  @media (max-width: 767px) {
    :global(.fm-workspace-body) {
      height: calc(100dvh - 52px - env(safe-area-inset-top));
    }

    .mail-workspace,
    .mail-detail-panel {
      width: 100%;
      max-width: 100vw;
    }

    .mail-detail-panel {
      flex: 0 0 100%;
      overflow-x: hidden;
    }

    .mobile-detail-nav-hidden {
      display: none;
    }

    :global(.fm-workspace-body.mobile-detail-mode) {
      grid-template-rows: minmax(0, 1fr);
      height: calc(100dvh - env(safe-area-inset-top));
    }

  }
  :global(.fm-workspace-body.real-pending-present) { grid-template-rows: auto minmax(0, 1fr); }
</style>
