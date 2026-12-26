import type { MailUnsubscribe } from './unsubscribe';
import type { InboxCategoryFilter, MailInboxCategory } from './categories';
import type { MailAddress, MailAddressInput } from './addresses';

/**
 * Provider and framework independent mail contracts.
 *
 * The mock mailbox used by the first version of FlareMail has a similar shape,
 * but domain code must not import it. Optional RFC fields deliberately accept
 * null because old rows can predate threading metadata.
 */

export type MailFolder = 'inbox' | 'sent' | 'drafts';
/** Persisted folders plus cross-folder and archive views. */
export type MailboxSection = MailFolder | 'archive' | 'starred' | 'label';
export type MailboxIdentityFilter = { kind: 'domain' | 'address'; id: string };
export type MailboxMutationSection = Exclude<MailboxSection, 'drafts'>;
export type MailboxThreadScope = 'selected' | 'filtered' | 'owner';
export interface MailboxMutationScope {
  section: MailboxMutationSection;
  identityFilter: MailboxIdentityFilter | null;
  /** Inbox tab boundary, including selected and filtered thread operations. */
  category?: InboxCategoryFilter;
  /** Required for selected-only mutations in a user label view. */
  labelId?: string;
  /** Always explicit: selected IDs, matching messages in the filtered thread, or the whole Owner thread. */
  threadScope: MailboxThreadScope;
  /** Used only by `filtered` thread expansion. */
  query?: string;
  filter?: MailboxFilter;
  deliveryStatus?: DeliveryStatus | null;
}
export interface MailboxMetricsScope {
  /** `null` means the complete Owner workspace. */
  identityFilter: MailboxIdentityFilter | null;
}
export type MailboxEntityKind = 'message' | 'inbound' | 'draft';
export type MailSource = 'workspace' | 'inbound';
export interface MailUserLabel { id: string; name: string; }
export type MailLabelMessageKind = 'workspace' | 'draft' | 'inbound';
export type MailSearchHitField = 'all' | 'from' | 'to' | 'cc' | 'subject' | 'label' | 'state' | 'attachment' | 'date' | 'status';

export type MailboxMutationAction = 'archive' | 'unarchive' | 'read' | 'unread' | 'star' | 'unstar' | 'trash';

export interface MailboxMutationRequest {
  action: MailboxMutationAction;
  ids?: string[];
  threadKeys?: string[];
  /** Required by current clients. Older clients that omit this scope are rejected. */
  scope?: MailboxMutationScope;
}

export type DeliveryStatus =
  | 'draft'
  | 'queued'
  | 'submitting'
  | 'submitted'
  | 'sent'
  | 'delivered'
  | 'delayed'
  | 'bounced'
  | 'failed'
  | 'complained'
  | 'suppressed';

export type DeliveryResultKind =
  | 'accepted'
  | 'queued'
  | 'temporary_failure'
  | 'permanent_failure'
  | 'rate_limited';

/** Known provider events plus future provider event names. */
export type DeliveryEventType =
  | 'submission'
  | 'email.sent'
  | 'email.delivered'
  | 'email.delivery_delayed'
  | 'email.bounced'
  | 'email.complained'
  | 'email.failed'
  | 'email.suppressed'
  | 'email.opened'
  | 'email.clicked'
  | (string & {});

export type ComposeMode = 'new' | 'draft' | 'reply' | 'forward';

export const inboundMessagePrefix = 'email:';

export const isInboundMessageId = (value: string): boolean =>
  value.startsWith(inboundMessagePrefix);

export const toInboundMessageId = (value: string): string =>
  `${inboundMessagePrefix}${value}`;

export const fromInboundMessageId = (value: string): string =>
  isInboundMessageId(value) ? value.slice(inboundMessagePrefix.length) : value;

/** RFC 5322 threading fields, without tying the domain to a Headers API. */
export interface MailRfcHeaders {
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
}

export interface MailAttachmentSummary {
  id?: string;
  filename: string;
  contentType: string;
  size: number;
  inline: boolean;
  contentId?: string | null;
  downloadUrl?: string;
  disposition?: 'attachment' | 'inline';
  state?: 'uploading' | 'ready' | 'failed' | 'delete_pending';
  sha256?: string | null;
}

export interface MailTechnicalHeader {
  name: string;
  value: string;
}

export interface MailAuthenticationResult {
  method: 'spf' | 'dkim' | 'dmarc';
  result: 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror' | 'policy';
}

export interface InboundMessageDetail {
  body: string;
  attachments: MailAttachmentSummary[];
  rawSize: number;
  hasHtml?: boolean;
  envelopeRecipient: string;
  recipientAddressId?: string | null;
  toAddresses: MailAddress[];
  ccAddresses: MailAddress[];
  replyTo: MailAddress[];
  date: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  returnPath: string | null;
  deliveredTo: string | null;
  headers: MailTechnicalHeader[];
  authenticationResults: MailAuthenticationResult[];
  unsubscribe?: MailUnsubscribe | null;
}

export interface MailMessage extends MailRfcHeaders {
  /** Present on server mailbox rows. An ID alone need not be unique across sources. */
  entityKind?: MailboxEntityKind;
  ownerUserId?: string;
  id: string;
  folder: MailFolder;
  source: MailSource;
  fromName: string;
  fromEmail: string;
  /** Managed address selected for an outbound message, when known. */
  senderAddressId?: string | null;
  /** Managed address that received this delivery or was a direct recipient. */
  recipientAddressId?: string | null;
  /** Trusted Cloudflare envelope recipient, distinct from MIME To. */
  envelopeRecipient?: string;
  replyToAddresses?: MailAddress[];
  toName: string;
  toEmail: string;
  cc?: string;
  /** Canonical recipients; legacy display strings remain for old UI/readers. */
  toAddresses?: MailAddress[];
  ccAddresses?: MailAddress[];
  bccAddresses?: MailAddress[];
  bcc?: string;
  subject: string;
  preview: string;
  body: string;
  /** Sanitized HTML body when the message was composed with rich content. */
  html?: string;
  sentAt: string;
  labels: string[];
  /** Attachment presence in a mailbox summary, without loading attachment metadata. */
  hasAttachments?: boolean;
  /** Owner-managed labels; separate from legacy provider/system labels. */
  userLabels?: MailUserLabel[];
  read: boolean;
  starred: boolean;
  threadKey?: string | null;
  deliveryStatus?: DeliveryStatus | null;
  deliveryAttempts?: number;
  deliveryError?: string;
  deliveredAt?: string | null;
  deliveryProvider?: string | null;
  deliveryProviderMessageId?: string | null;
  deliveryResultKind?: DeliveryResultKind | null;
  deliveryRemoteStatus?: number | null;
  deliveryResponsePreview?: string;
  deliveryLastEvent?: DeliveryEventType | null;
  deliveryLastEventAt?: string | null;
  deliveryIdempotencyKey?: string | null;
  deliveryAttemptStartedAt?: string | null;
  /** Effective manual, AI or metadata category for an inbox message. */
  inboxCategory?: MailInboxCategory;
  /** null means automatic AI or metadata classification; non-null is the user override. */
  inboxCategoryOverride?: MailInboxCategory | null;
  /** Non-null only when an inbox message is in the archive section. */
  archivedAt?: string | null;
  /** Non-null while an inbound message is quarantined. */
  quarantinedAt?: string | null;
  /** Safe plain text with private-use highlight delimiters from FTS5. */
  searchSnippet?: string;
  searchHitFields?: MailSearchHitField[];
}

export interface MailboxState {
  inbox: MailMessage[];
  sent: MailMessage[];
  drafts: MailMessage[];
}

export interface MailThread {
  id: string;
  subject: string;
  counterpartLabel: string;
  counterpartEmail: string;
  counterpartyCount: number;
  latestMessage: MailMessage;
  sectionLatestMessage: MailMessage;
  messages: MailMessage[];
  messageCount: number;
  sectionMessageCount: number;
  unreadCount: number;
  preview: string;
  sentAt: string;
}

export interface WorkspaceMetrics {
  unreadCount: number;
  starredCount: number;
  inboxCount: number;
  archiveCount: number;
  sentCount: number;
  draftsCount: number;
  trashCount: number;
  queuedCount: number;
  delayedCount: number;
  failedCount: number;
  bouncedCount: number;
  complainedCount: number;
  staleDeliveryCount: number;
}

export type TrashItemKind = 'workspace' | 'draft' | 'inbound';

export interface TrashItem {
  id: string;
  kind: TrashItemKind;
  deletedAt: string;
  originalFolder: MailboxSection;
  message: MailMessage;
}

export interface TrashListResult {
  nextCursor: string | null;
  items: TrashItem[];
  hasMore: boolean;
  metrics: WorkspaceMetrics;
}

export interface UserProfile {
  name: string;
  role: string;
  email: string;
  company: string;
  location: string;
  timezone: string;
  forwardingEnabled: boolean;
  signature: string;
}

export interface WorkspacePayload {
  profile: UserProfile;
  mailbox: MailboxState;
  metrics: WorkspaceMetrics;
}

export type MailboxFilter = 'all' | 'unread' | 'starred' | 'attention';

export interface MailboxPage {
  section?: MailboxSection;
  category?: InboxCategoryFilter;
  folder: MailboxSection;
  messages: MailMessage[];
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
  query: string;
  filter: MailboxFilter;
  identityFilter?: MailboxIdentityFilter | null;
  deliveryStatus: DeliveryStatus | null;
  /** Required for the cross-folder label section. */
  labelId?: string | null;
  /** Exact match count for the first page of a search or user-label view. */
  searchTotal?: number;
  searchHitFields?: MailSearchHitField[];
  metrics?: WorkspaceMetrics;
}

/** The single workspace contract returned by SSR and session APIs. */
export interface WorkspaceSnapshot extends WorkspacePayload {
  activeFolder: MailboxSection;
  activePage: MailboxPage;
  mailboxPages: Partial<Record<MailboxSection, MailboxPage>>;
  mailIdentityOptions: {
    domains: Array<{ id: string; domainName: string }>;
    addresses: Array<{
      id: string;
      domainId: string;
      email: string;
      displayName: string;
      lifecycleStatus: 'active' | 'disabled' | 'deleted';
      sendEnabled: boolean;
      isDefaultSender: boolean;
      domainEnabled: boolean;
      resendStatus: 'unknown' | 'pending' | 'verified' | 'failed';
      resendSendingStatus: 'unknown' | 'enabled' | 'disabled';
      resendCheckedAt: string | null;
      resendCheckFailed: boolean;
      sendReady: boolean;
    }>;
  };
}

export type MailSenderSendBlockReason =
  | 'address_deleted'
  | 'address_disabled'
  | 'domain_disabled'
  | 'provider_unverified'
  | 'provider_sending_disabled'
  | 'provider_check_stale'
  | 'provider_check_failed';

export interface MailboxMessageSummary {
  id: string;
  folder: Exclude<MailFolder, 'drafts'>;
  source: MailSource;
  threadKey: string | null;
  read: boolean;
  starred: boolean;
  archivedAt: string | null;
}

export interface MailboxMovement {
  id: string;
  from: 'inbox' | 'archive';
  to: 'inbox' | 'archive';
}

export interface MailboxMutationResult {
  summaries: MailboxMessageSummary[];
  skippedCount?: number;
  metrics: WorkspaceMetrics;
  metricsScope: MailboxMetricsScope;
  scope: MailboxMutationScope;
  movement: MailboxMovement[];
}

export interface DeliveryEvent {
  id: string;
  type: DeliveryEventType;
  createdAt: string;
  summary: string;
  payloadPreview?: string;
  messageId?: string | null;
  providerMessageId?: string | null;
}

export interface DeliveryDetail {
  messageId: string;
  provider: string | null;
  resultKind: DeliveryResultKind | null;
  lastEvent: DeliveryEventType | null;
  lastEventAt: string | null;
  events: DeliveryEvent[];
  status?: DeliveryStatus | null;
  attention?: import('./delivery-attention').DeliveryAttentionItem | null;
}

export interface LoginInput {
  username: string;
  password: string;
  remember: boolean;
}

export interface ComposeInput extends MailRfcHeaders {
  draftId?: string;
  expectedUpdatedAt?: string;
  /** Opaque pointer proving that the editor loaded the canonical draft body. */
  bodyRevision?: string;
  overwrite?: boolean;
  saveAsCopy?: boolean;
  /** New payload shape. Strings are accepted only as a legacy compatibility input. */
  to?: MailAddressInput[] | string;
  cc?: MailAddressInput[] | string;
  bcc?: MailAddressInput[] | string;
  /** Legacy payload fields retained for old drafts and clients. */
  toEmail?: string;
  /** Metadata only. Attachment bytes are always uploaded directly to R2. */
  attachments?: MailAttachmentSummary[];
  /** Client-only source choices shown before original forward attachments are re-uploaded. */
  forwardAttachmentCandidates?: MailAttachmentSummary[];
  /** Optimistic concurrency token for the draft attachment relation. */
  attachmentRevision?: number;
  /** Client intent only; the server resolves and authorizes its From snapshot. */
  senderAddressId?: string | null;
  replyTo?: MailAddressInput[] | string;
  subject: string;
  body: string;
  /** Optional HTML body. The server sanitizes it before persistence or delivery. */
  html?: string;
}

export interface MessagePatch {
  read?: boolean;
  starred?: boolean;
}

export interface DraftMessageInput {
  id?: string;
  from: UserProfile;
  senderAddressId?: string | null;
  replyTo?: MailAddressInput[] | string;
  to?: MailAddressInput[] | string;
  cc?: MailAddressInput[] | string;
  bcc?: MailAddressInput[] | string;
  toEmail?: string;
  subject: string;
  body: string;
  html?: string;
  starred?: boolean;
  updatedAt?: string;
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
}

export interface SentMessageInput extends Omit<DraftMessageInput, 'updatedAt'> {
  deliveryStatus?: DeliveryStatus;
  deliveryAttempts?: number;
  deliveryError?: string;
  deliveredAt?: string | null;
  deliveryProvider?: string | null;
  deliveryResultKind?: DeliveryResultKind | null;
  deliveryRemoteStatus?: number | null;
  deliveryResponsePreview?: string;
  deliveryLastEvent?: DeliveryEventType | null;
  deliveryLastEventAt?: string | null;
  sentAt?: string;
}

export interface DeliveryState {
  status: DeliveryStatus;
  attempts?: number;
  error?: string | null;
  deliveredAt?: string | null;
  providerMessageId?: string | null;
  lastEvent?: DeliveryEventType | null;
  lastEventAt?: string | null;
}

export function cloneMessage(message: MailMessage): MailMessage {
  return {
    ...message,
    labels: [...message.labels],
    toAddresses: message.toAddresses?.map((address) => ({ ...address })),
    ccAddresses: message.ccAddresses?.map((address) => ({ ...address })),
    bccAddresses: message.bccAddresses?.map((address) => ({ ...address })),
    replyToAddresses: message.replyToAddresses?.map((address) => ({ ...address }))
  };
}

export function cloneMailbox(mailbox: MailboxState = { inbox: [], sent: [], drafts: [] }): MailboxState {
  return {
    inbox: mailbox.inbox.map(cloneMessage),
    sent: mailbox.sent.map(cloneMessage),
    drafts: mailbox.drafts.map(cloneMessage)
  };
}

export function cloneProfile(profile: UserProfile = {
  name: '',
  role: '',
  email: '',
  company: '',
  location: '',
  timezone: 'UTC',
  forwardingEnabled: false,
  signature: ''
}): UserProfile {
  return { ...profile };
}

export function getMailboxMetrics(mailbox: MailboxState): WorkspaceMetrics {
  return {
    unreadCount: mailbox.inbox.filter((message) => !message.read).length,
    starredCount:
      mailbox.inbox.filter((message) => message.starred).length +
      mailbox.sent.filter((message) => message.starred).length +
      mailbox.drafts.filter((message) => message.starred).length,
    inboxCount: mailbox.inbox.length,
    archiveCount: mailbox.inbox.filter((message) => Boolean(message.archivedAt)).length,
    sentCount: mailbox.sent.length,
    draftsCount: mailbox.drafts.length,
    trashCount: 0,
    queuedCount: mailbox.sent.filter((message) => message.deliveryStatus === 'queued' || message.deliveryStatus === 'submitting').length,
    delayedCount: mailbox.sent.filter((message) => message.deliveryStatus === 'delayed').length,
    failedCount: mailbox.sent.filter((message) => message.deliveryStatus === 'failed' || message.deliveryStatus === 'suppressed').length,
    bouncedCount: mailbox.sent.filter((message) => message.deliveryStatus === 'bounced').length,
    complainedCount: mailbox.sent.filter((message) => message.deliveryStatus === 'complained').length,
    staleDeliveryCount: 0
  };
}

export function createWorkspacePayload(
  profile: UserProfile,
  mailbox: MailboxState
): WorkspacePayload {
  return {
    profile: cloneProfile(profile),
    mailbox: cloneMailbox(mailbox),
    metrics: getMailboxMetrics(mailbox)
  };
}

export interface MailboxCategoryMutationScope {
  section: 'inbox';
  identityFilter: MailboxIdentityFilter | null;
  category?: InboxCategoryFilter;
}

export interface MailboxCategoryMutationRequest {
  /** Apply an AI suggestion only while no manual category has been stored. */
  onlyIfAutomatic?: boolean;
  ids: string[];
  /** null restores automatic classification. */
  category: MailInboxCategory | null;
  scope: MailboxCategoryMutationScope;
}

export interface MailboxCategoryMutationResult {
  summaries: Array<{ id: string; inboxCategory: MailInboxCategory; inboxCategoryOverride: MailInboxCategory | null }>;
  scope: MailboxCategoryMutationScope;
}

/** HTML modes stay sandboxed; unsafe explicitly enables remote HTTPS images. */
export type MessageBodyView = 'text' | 'html' | 'unsafe';
