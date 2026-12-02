import { normalizeMessageId, parseMessageIds } from './thread';
import {
  MAX_RECIPIENTS,
  dedupeAddresses,
  normalizeMailboxEmail,
  parseAddressList,
  serializeAddressList,
  type MailAddress
} from './addresses';
import type {
  ComposeInput,
  ComposeMode,
  DraftMessageInput,
  MailAttachmentSummary,
  MailboxIdentityFilter,
  MailMessage,
  SentMessageInput,
  UserProfile
} from './types';

const normalizePreview = (value: string) => value.trim().replace(/\s+/g, ' ').slice(0, 96);
const deriveToName = (email: string) => email.split('@')[0].replace(/[._-]/g, ' ').trim() || email.trim();

function prefixedSubject(prefix: 'Re' | 'Fwd', subject: string): string {
  const trimmed = subject.trim() || '(no subject)';
  const normalizedPrefix = `${prefix.toLowerCase()}:`;
  return trimmed.toLowerCase().startsWith(normalizedPrefix) ? trimmed : `${prefix}: ${trimmed}`;
}

function quoteBody(value: string): string {
  return value
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function canonicalMessageId(value: string | null | undefined): string | undefined {
  const normalized = value ? normalizeMessageId(value) : null;
  return normalized ? `<${normalized}>` : undefined;
}

function composeAddresses(input: { to?: DraftMessageInput['to']; toEmail?: string; cc?: DraftMessageInput['cc']; bcc?: DraftMessageInput['bcc'] }) {
  const to = dedupeAddresses(parseAddressList(input.to ?? input.toEmail ?? ''));
  const used = new Set(to.map((address) => address.email));
  const uniqueField = (value: DraftMessageInput['cc'] | DraftMessageInput['bcc']) => dedupeAddresses(parseAddressList(value)).filter((address) => {
    if (used.has(address.email)) return false;
    used.add(address.email);
    return true;
  });
  return {
    to,
    cc: uniqueField(input.cc),
    bcc: uniqueField(input.bcc)
  };
}

function composeReferences(message: Pick<MailMessage, 'references' | 'inReplyTo' | 'messageId'>): string | undefined {
  const ids = [...parseMessageIds(message.references), ...parseMessageIds(message.inReplyTo), ...parseMessageIds(message.messageId)];
  const unique = ids.filter((id, index) => ids.indexOf(id) === index);
  return unique.length ? unique.map((id) => `<${id}>`).join(' ') : undefined;
}

function createId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function sharedRfcFields(input: { messageId?: string | null; inReplyTo?: string | null; references?: string | null }) {
  const references = parseMessageIds(input.references)
    .map((id) => `<${id}>`)
    .join(' ') || undefined;
  return {
    messageId: canonicalMessageId(input.messageId),
    inReplyTo: canonicalMessageId(input.inReplyTo),
    references
  };
}

/** Keep explicit draft/reply identities stable; an address filter only guides new/forward defaults. */
export function selectInitialComposeSenderAddressId(
  addresses: ReadonlyArray<{ id: string; isDefaultSender: boolean; sendReady: boolean }>,
  mode: ComposeMode,
  identityFilter: MailboxIdentityFilter | null,
  explicitSenderAddressId: string | null | undefined
): string | null {
  if (explicitSenderAddressId !== undefined) return explicitSenderAddressId;
  if (mode !== 'new' && mode !== 'forward') return null;

  if (identityFilter?.kind === 'address') {
    const filteredAddress = addresses.find((address) => address.id === identityFilter.id);
    if (filteredAddress?.sendReady) return filteredAddress.id;
  }

  return addresses.find((address) => address.isDefaultSender && address.sendReady)?.id ?? null;
}

/** Build a new draft without any provider or framework dependencies. */
export function createDraftMessage(input: DraftMessageInput): MailMessage {
  const recipients = composeAddresses(input);
  const replyToAddresses = dedupeAddresses(parseAddressList(input.replyTo ?? []));
  const toEmail = recipients.to[0]?.email ?? (input.to === undefined ? input.toEmail?.trim() ?? '' : '');
  const body = input.body.trim();
  const html = input.html?.trim() ?? '';
  const rfc = sharedRfcFields(input);

  return {
    id: input.id ?? createId('draft-live'),
    folder: 'drafts',
    source: 'workspace',
    fromName: input.from.name,
    fromEmail: input.from.email,
    senderAddressId: input.senderAddressId ?? null,
    replyToAddresses,
    toName: recipients.to[0]?.name || (toEmail ? deriveToName(toEmail) : '待填写'),
    toEmail,
    cc: serializeAddressList(recipients.cc),
    bcc: serializeAddressList(recipients.bcc),
    toAddresses: recipients.to,
    ccAddresses: recipients.cc,
    bccAddresses: recipients.bcc,
    subject: input.subject.trim() || '未命名草稿',
    preview: normalizePreview(body || '继续补充内容…'),
    body,
    html,
    sentAt: input.updatedAt ?? new Date().toISOString(),
    labels: ['Draft'],
    read: true,
    starred: input.starred ?? false,
    deliveryStatus: 'draft',
    ...rfc
  };
}

/** Build a sent message in the submitted/queued state, never delivered by implication. */
export function createSentMessage(input: SentMessageInput): MailMessage {
  const recipients = composeAddresses(input);
  const replyToAddresses = dedupeAddresses(parseAddressList(input.replyTo ?? []));
  const toEmail = recipients.to[0]?.email ?? (input.to === undefined ? input.toEmail?.trim() ?? '' : '');
  const cc = serializeAddressList(recipients.cc);
  const body = input.body.trim();
  const html = input.html?.trim() ?? '';
  const rfc = sharedRfcFields(input);

  return {
    id: input.id ?? createId('sent-live'),
    folder: 'sent',
    source: 'workspace',
    fromName: input.from.name,
    fromEmail: input.from.email,
    senderAddressId: input.senderAddressId ?? null,
    replyToAddresses,
    toName: recipients.to[0]?.name || deriveToName(toEmail),
    toEmail,
    cc,
    bcc: serializeAddressList(recipients.bcc),
    toAddresses: recipients.to,
    ccAddresses: recipients.cc,
    bccAddresses: recipients.bcc,
    subject: input.subject.trim(),
    preview: normalizePreview(body),
    body: appendComposeSignature(body, input.from.signature),
    html,
    sentAt: input.sentAt ?? new Date().toISOString(),
    labels: ['Sent'],
    read: true,
    starred: input.starred ?? false,
    deliveryStatus: input.deliveryStatus ?? 'queued',
    deliveryAttempts: input.deliveryAttempts ?? 0,
    deliveryError: input.deliveryError ?? '',
    deliveredAt: input.deliveredAt ?? null,
    deliveryProvider: input.deliveryProvider ?? null,
    deliveryResultKind: input.deliveryResultKind ?? null,
    deliveryRemoteStatus: input.deliveryRemoteStatus ?? null,
    deliveryResponsePreview: input.deliveryResponsePreview ?? '',
    deliveryLastEvent: input.deliveryLastEvent ?? null,
    deliveryLastEventAt: input.deliveryLastEventAt ?? null,
    ...rfc
  };
}

/** Format the plain-text body exactly as it will be stored and sent. */
export function appendComposeSignature(body: string, signature: string): string {
  const footer = signature.trim();
  return footer ? `${body.trim()}\n\n${footer}` : body.trim();
}

export function createComposeInputFromDraft(message: MailMessage): ComposeInput {
  return {
    draftId: message.folder === 'drafts' ? message.id : undefined,
    expectedUpdatedAt: message.folder === 'drafts' ? message.sentAt : undefined,
    to: message.toAddresses ?? parseAddressList(message.toEmail),
    cc: message.ccAddresses ?? parseAddressList(message.cc ?? ''),
    bcc: message.bccAddresses ?? parseAddressList(message.bcc ?? ''),
    toEmail: message.toEmail,
    senderAddressId: message.senderAddressId,
    replyTo: message.replyToAddresses,
    subject: message.subject === '未命名草稿' ? '' : message.subject,
    body: message.body,
    html: message.html ?? '',
    messageId: message.messageId,
    inReplyTo: message.inReplyTo,
    references: message.references
  };
}

export function createReplyComposeInput(
  message: MailMessage,
  quotedBody = message.body,
  options: { replyTo?: readonly MailAddress[] } = {}
): ComposeInput {
  const sentRecipient = parseAddressList(message.toAddresses ?? message.toEmail)[0];
  const replyTo = parseAddressList(options.replyTo ?? [])[0];
  const target = message.folder === 'sent'
    ? sentRecipient
    : replyTo ?? { name: message.fromName, email: message.fromEmail };
  const inReplyTo = canonicalMessageId(message.messageId);
  const references = composeReferences(message);

  return {
    senderAddressId: message.folder === 'sent' ? message.senderAddressId : message.recipientAddressId ?? null,
    to: target ? [target] : [],
    cc: [],
    bcc: [],
    toEmail: target?.email ?? '',
    subject: prefixedSubject('Re', message.subject),
    body: `Hi ${target?.name || target?.email || ''},\n\n\n\n在 ${message.sentAt}，${message.fromName} <${message.fromEmail}> 写道：\n${quoteBody(quotedBody)}`,
    inReplyTo,
    references
  };
}

export interface ReplyAllOptions {
  selfEmail: string;
  selfEmails?: readonly string[];
  /** Parsed RFC Reply-To mailboxes. These take precedence over From for inbound mail. */
  replyTo?: readonly MailAddress[];
}

/** Build Reply All recipients without ever carrying over BCC or the current account. */
export function createReplyAllComposeInput(
  message: MailMessage,
  options: ReplyAllOptions,
  quotedBody = message.body
): ComposeInput {
  const selfEmails = new Set([options.selfEmail, ...(options.selfEmails ?? [])].map(normalizeMailboxEmail));
  const withoutSelf = (addresses: readonly MailAddress[]) =>
    parseAddressList(addresses).filter(({ email }) => !selfEmails.has(email));
  const originalTo = withoutSelf(message.toAddresses ?? parseAddressList(message.toEmail));
  const originalCc = withoutSelf(message.ccAddresses ?? parseAddressList(message.cc ?? ''));
  const from = withoutSelf([{ name: message.fromName, email: message.fromEmail }]);
  const replyTo = withoutSelf(options.replyTo ?? []);
  const primary = message.folder === 'sent'
    ? originalTo
    : replyTo.length
      ? replyTo
      : from;
  const to = dedupeAddresses(primary).slice(0, MAX_RECIPIENTS);
  const used = new Set(to.map(({ email }) => email));
  const cc = dedupeAddresses([
    ...(message.folder === 'sent' ? originalCc : [...originalTo, ...originalCc])
  ]).filter(({ email }) => {
    if (used.has(email)) return false;
    used.add(email);
    return true;
  }).slice(0, Math.max(0, MAX_RECIPIENTS - to.length));
  const first = to[0] ?? cc[0];
  const inReplyTo = canonicalMessageId(message.messageId);
  const references = composeReferences(message);

  return {
    senderAddressId: message.folder === 'sent' ? message.senderAddressId : message.recipientAddressId ?? null,
    to,
    cc,
    bcc: [],
    toEmail: first?.email ?? '',
    subject: prefixedSubject('Re', message.subject),
    body: `Hi ${first?.name || first?.email || ''},\n\n\n\n在 ${message.sentAt}，${message.fromName} <${message.fromEmail}> 写道：\n${quoteBody(quotedBody)}`,
    inReplyTo,
    references
  };
}

export function hasDistinctReplyAllRecipients(message: MailMessage, options: ReplyAllOptions): boolean {
  const reply = createReplyComposeInput(message, '', { replyTo: options.replyTo });
  const replyAll = createReplyAllComposeInput(message, options, '');
  return serializeAddressList(parseAddressList(reply.to)) !== serializeAddressList(parseAddressList(replyAll.to)) ||
    serializeAddressList(parseAddressList(reply.cc)) !== serializeAddressList(parseAddressList(replyAll.cc));
}

export function createForwardComposeInput(
  message: MailMessage,
  forwardedBody = message.body,
  forwardAttachmentCandidates: MailAttachmentSummary[] = []
): ComposeInput {
  return {
    to: [],
    cc: [],
    bcc: [],
    toEmail: '',
    subject: prefixedSubject('Fwd', message.subject),
    body: `Hi,\n\n转发给你参考。\n\n---------- 转发邮件 ----------\n发件人: ${message.fromName} <${message.fromEmail}>\n收件人: ${message.toName} <${message.toEmail}>\n时间: ${message.sentAt}\n主题: ${message.subject}\n\n${forwardedBody}`,
    forwardAttachmentCandidates
  };
}

// Short names make the domain API convenient for services while the verbose
// names preserve compatibility with the existing mock mailbox API.
export const createDraft = createDraftMessage;
export const createSent = createSentMessage;
export const createReply = createReplyComposeInput;
export const createReplyAll = createReplyAllComposeInput;
export const createForward = createForwardComposeInput;
