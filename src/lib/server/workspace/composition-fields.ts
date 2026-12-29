import { inspectAddressList, isValidMailboxEmail, MAIL_LIMITS, normalizeMessageId, parseMessageIds,
  serializeAddressJson, serializeAddressList, type MailAddress } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CompositionRow, DraftChanges } from '$lib/server/db/composition';
import { parseInboundRecipient } from '$lib/server/inbound/recipient';
import { ApiError } from '$lib/server/http/api';

export function invalid(): never {
  throw new ApiError(400,'COMPOSITION_INVALID','草稿字段或选择参数无效。');
}
export function conflict(): never {
  throw new ApiError(409,'COMPOSITION_CONFLICT','邮件、身份、附件或草稿版本不可用，请重新核对。');
}
export const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9:._-]{1,128}$/u.test(v);
export const digest = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);
export function exact(value: unknown, keys: string[]): value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k));
}

// Compare JSON member separators with the parsed member count. Also rejects
// duplicate escaped keys in nested address records and legacy stored lists.
export function decode(text: string) {
  let quoted = false, count = 0, depth = 0;
  for (const ch of text.replace(/\\[\s\S]/gu,'_')) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ':' && ++count > 512) invalid();
    else if (!quoted && (ch === '[' || ch === '{') && ++depth > 6) invalid();
    else if (!quoted && (ch === ']' || ch === '}')) depth--;
  }
  let result;
  try {
    result = JSON.parse(text,(_,value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) count -= Object.keys(value).length;
      return value;
    });
  } catch { invalid(); }
  if (count !== 0) invalid();
  return result;
}

export function address(value: unknown): MailAddress {
  if (!exact(value,['name','email']) || typeof value.name !== 'string' || typeof value.email !== 'string'
    || value.email.trim() !== value.email || !isValidMailboxEmail(value.email)
    || value.name.trim() !== value.name || value.name.length > MAIL_LIMITS.name || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.name)) invalid();
  return { name: value.name,email: value.email.toLowerCase() };
}

export function addresses(input: unknown) {
  if (!Array.isArray(input) || input.length > MAIL_LIMITS.recipients) invalid();
  const result = input.map(address);
  if (utf8ByteLength(serializeAddressList(result)) > MAIL_LIMITS.to) invalid();
  return result;
}

// Never silently drop an invalid token or synthesize a visible recipient
// from the transport envelope. Legacy flat fields are private draft fallback.
function stored(json: string, fallback = ''): MailAddress[] | null {
  try {
    const list = addresses(decode(json));
    if (list.length || !fallback) return list;
    const parsed = inspectAddressList(fallback);
    if (!parsed.length || parsed.some(p => !p.address)) return null;
    return addresses(parsed.map(p => p.address));
  } catch { return null; }
}
export function validRecipients(to: MailAddress[], cc: MailAddress[], bcc: MailAddress[]) {
  const all = [...to,...cc,...bcc];
  if (all.length > MAIL_LIMITS.recipients || new Set(all.map(a => a.email)).size !== all.length) invalid();
}

type Alias = MailAddress & { id: string; domainId: string; canSend: number; canReceive: number };
export function identities(row: CompositionRow) {
  const directory: Alias[] = JSON.parse(row.directory);
  const self = new Set<string>();
  const options = directory.map(alias => {
    if (!identifier(alias.id) || !identifier(alias.domainId)) conflict();
    const entry = address({ name: alias.name,email: alias.email });
    if (self.has(entry.email)) conflict();
    self.add(entry.email);
    return { ...entry,addressId: alias.id,domainId: alias.domainId,canSend: !!alias.canSend,canReceive: !!alias.canReceive };
  });
  for (const email of [row.profileEmail,row.loginEmail]) if (email) self.add(email.trim().toLowerCase());
  const from = options.find(item => item.addressId === row.addressId && item.domainId === row.domainId);
  if (!from?.canSend || from.email !== row.addressEmail ||
    (row.entityKind === 'draft' && from.name !== row.senderName)) conflict();
  const collected = new Set<string>(JSON.parse(row.catchAll).map((s: string) => s.toLowerCase()));
  const own = (email: string) => {
    const parsed = parseInboundRecipient(email);
    return !parsed || self.has(email) || self.has(parsed.base) || collected.has(parsed.domain);
  };
  return { from,own,options: options.filter(o => o.canSend || o.canReceive) };
}

export function editable(row: CompositionRow) {
  const { from,options } = identities(row);
  const to = stored(row.toJson,row.recipient);
  const cc = stored(row.ccJson,row.cc);
  const replyTo = stored(row.replyJson);
  return { from,options,to,cc,replyTo,hasBcc: stored(row.bcc!)?.length !== 0 };
}

export function changedFields(row: CompositionRow, patch: Record<string,unknown>) {
  const fields: DraftChanges = {};
  const keys = ['subject','body','to','cc','bcc','senderAddressId','replyToAddressId'];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !keys.includes(key))) invalid();
  if ('subject' in patch) {
    if (typeof patch.subject !== 'string' || /[\p{Cc}\p{Cs}]/u.test(patch.subject) ||
      utf8ByteLength(patch.subject) > MAIL_LIMITS.subject) invalid();
    if (patch.subject !== row.subject) fields.subject = patch.subject;
  }
  const current = editable(row);
  if ('to' in patch || 'cc' in patch || 'bcc' in patch) {
    const to = 'to' in patch ? addresses(patch.to) : current.to;
    const cc = 'cc' in patch ? addresses(patch.cc) : current.cc;
    const bcc = 'bcc' in patch ? addresses(patch.bcc) : stored(row.bcc!);
    if (!to || !cc || !bcc) conflict();
    validRecipients(to,cc,bcc);
    if ('to' in patch && (serializeAddressJson(to) !== row.toJson || (to[0]?.email ?? '') !== row.recipient)) {
      fields.to_json = serializeAddressJson(to);
      fields.to_email = to[0]?.email ?? '';
    }
    if ('cc' in patch && (serializeAddressJson(cc) !== row.ccJson || serializeAddressList(cc) !== row.cc)) {
      fields.cc_json = serializeAddressJson(cc);
      fields.cc = serializeAddressList(cc);
    }
    if ('bcc' in patch && serializeAddressJson(bcc) !== row.bcc) fields.bcc_json = serializeAddressJson(bcc);
  }
  if ('senderAddressId' in patch) {
    const choice = current.options.find(o => o.addressId === patch.senderAddressId && o.canSend);
    if (!choice) invalid();
    if (choice.addressId !== row.addressId) {
      fields.sender_address_id = choice.addressId;
      fields.from_name = choice.name;
      fields.from_email = choice.email;
    }
  }
  if ('replyToAddressId' in patch) {
    const choice = current.options.find(o => o.addressId === patch.replyToAddressId && o.canReceive);
    if (!choice && patch.replyToAddressId !== null) invalid();
    const json = serializeAddressJson(choice ? [choice] : []);
    if (json !== row.replyJson) fields.reply_to_json = json;
  }
  return fields;
}

export type SourceMode = 'reply' | 'replyAll' | 'forward';

export function sourceMode(value: unknown): value is SourceMode {
  return value === 'reply' || value === 'replyAll' || value === 'forward';
}

// The general address-list parser intentionally tolerates separators and
// empty tokens. For authoritative single Reply, reject those ambiguities
// before parsing the one mailbox, including unbalanced quoting or brackets.
function singleMailbox(value: string): MailAddress {
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) conflict();
  let quoted = false, escaped = false, angled = false, closed = false;
  for (const char of value) {
    if (escaped) {
      if (char !== '"' && char !== '\\') conflict();
      escaped = false;
    } else if (quoted) {
      if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      if (angled || closed) conflict();
      quoted = true;
    } else if (char === '<') {
      if (angled || closed) conflict();
      angled = true;
    } else if (char === '>') {
      if (!angled || closed) conflict();
      angled = false;
      closed = true;
    } else if (/[,;，；()\\]/u.test(char) || (closed && char !== ' ')) conflict();
  }
  if (quoted || escaped || angled) conflict();
  const trimmed = value.trim();
  if (closed) {
    const name = trimmed.slice(0,trimmed.indexOf('<')).trim();
    if (name.includes('"') && !/^"(?:[^"\\]|\\["\\])*"$/u.test(name)) conflict();
  } else if (trimmed.includes('"')) conflict();
  const parsed = inspectAddressList(value);
  if (parsed.length !== 1 || !parsed[0].address) conflict();
  try { return address(parsed[0].address); } catch { conflict(); }
}

// A single Reply must never be synthesized by taking the first recipient
// from Reply All: the authoritative header itself must identify one person.
function singleReplyRecipient(row: CompositionRow): MailAddress {
  if (row.entityKind !== 'inbound' || row.folder !== 'inbox' || row.archivedAt !== null) conflict();
  const replyTo = stored(row.replyJson);
  if (!replyTo || replyTo.length > 1) conflict();
  let headers: unknown;
  try { headers = JSON.parse(row.evidence); } catch { conflict(); }
  if (!Array.isArray(headers) || headers.some(h => !h || typeof h.name !== 'string' ||
    typeof h.value !== 'string' || /[\r\n\0]/u.test(h.value))) conflict();
  const matching = (name: string) => headers.filter(h => h.name.toLowerCase() === name);
  const from = matching('from');
  // A valid visible From must exist even with Reply-To. Never treat the
  // SMTP envelope fallback, duplicated header or lossy stored list as authority.
  if (from.length !== 1) conflict();
  const storedFrom = singleMailbox(row.sender);
  if (singleMailbox(from[0].value).email !== storedFrom.email) conflict();
  const declared = matching('reply-to');
  // A malformed, empty or duplicated explicit Reply-To must not silently
  // fall back to From, even when ingest stored an empty canonical list.
  if (declared.length !== Number(replyTo.length > 0)) conflict();
  if (!replyTo.length) return storedFrom;
  if (singleMailbox(declared[0].value).email !== replyTo[0].email) conflict();
  return replyTo[0];
}

// Retain the historical Reply All/Forward semantics; only direct Reply uses
// the newly strict single-recipient authority check.
export function composeLocal(row: CompositionRow, mode: SourceMode, quote: string | null) {
  const reply = mode !== 'forward';
  const { from,own } = identities(row);
  const seen = new Set<string>();
  const to: MailAddress[] = [], cc: MailAddress[] = [];
  let inReplyTo: string | null = null, references: string | null = null;
  if (reply) {
    if (mode === 'reply') {
      const recipient = singleReplyRecipient(row);
      if (own(recipient.email)) conflict();
      to.push(recipient);
    } else {
      const visible = stored(row.toJson,row.entityKind === 'message' ? row.recipient : '');
      const copies = stored(row.ccJson);
      const replyTo = stored(row.replyJson);
      if (!visible || !copies || !replyTo || (!copies.length && row.cc.trim())) conflict();
      if (row.entityKind === 'inbound') {
        // Ingest can fall back to SMTP MAIL FROM when the visible From header
        // is missing. Never turn that transport fallback into a recipient.
        const headers: { name: string; value: string }[] | null = JSON.parse(row.evidence);
        if (!headers || headers.some(h => typeof h.value !== 'string' || /[\r\n\0]/u.test(h.value))) conflict();
        const matching = (name: string) => headers.filter(h => h.name.toLowerCase() === name);
        const declared = matching('reply-to');
        if (declared.length !== Number(replyTo.length>0)) conflict();
        const source = replyTo.length ? declared : matching('from');
        if (source.length !== 1) conflict();
        const parsed = inspectAddressList(source[0].value);
        const expected = replyTo.length ? replyTo : inspectAddressList(row.sender).map(v => v.address);
        if (!expected.length || parsed.length !== expected.length ||
          parsed.some((v,i) => !v.address || v.address.email !== expected[i]?.email)) conflict();
      }
      const add = (list: MailAddress[], values: MailAddress[]) => {
        for (const value of values) {
          if (own(value.email) || seen.has(value.email)) continue;
          seen.add(value.email);
          list.push(value);
        }
      };
      if (row.folder === 'sent') add(to,visible);
      else {
        if (replyTo.length) add(to,replyTo);
        else if (row.senderName !== null) add(to,[address({ name: row.senderName,email: row.sender })]);
        else {
          const parsed = inspectAddressList(row.sender);
          if (parsed.length !== 1 || !parsed[0].address || /[\r\n\0]/u.test(row.sender)) conflict();
          add(to,[address(parsed[0].address)]);
        }
        add(cc,visible);
      }
      add(cc,copies);
    }
    if (!to.length) conflict();
    validRecipients(addresses(to),addresses(cc),[]);
    const parent = row.parent && normalizeMessageId(row.parent);
    if (row.parent && !parent) conflict();
    if (parent) {
      inReplyTo = '<'+parent+'>';
      references = [...new Set([...parseMessageIds(row.refs),...parseMessageIds(row.inReplyTo),parent])]
        .map(id => '<'+id+'>').join(' ');
    }
  }
  const prefix = reply ? 'Re:' : 'Fwd:';
  const subject = row.subject.toLowerCase().startsWith(prefix.toLowerCase()) ? row.subject : prefix+' '+row.subject;
  if (/[\p{Cc}\p{Cs}]/u.test(subject) || utf8ByteLength(subject)>MAIL_LIMITS.subject) conflict();
  const body = quote === null ? '' : reply ? '\n\n> '+quote.replaceAll('\n','\n> ') : '\n\n---------- Forwarded message ----------\n'+quote;
  if (mode === 'reply' && (utf8ByteLength(body)>1024*1024 || /[\0\p{Cs}]/u.test(body) ||
    utf8ByteLength((inReplyTo ?? '')+(references ?? ''))>8192)) conflict();
  return { from,to,cc,subject,body,inReplyTo,references };
}

// Legacy Reply All preview tolerates malformed chains by dropping invalid
// tokens. Durable replies and single Reply preview require the complete chain.
export function verifyThread(row: CompositionRow) {
  if (!row.parent && (row.refs || row.inReplyTo)) conflict();
  for (const [i,raw] of [row.parent,row.inReplyTo,row.refs].entries()) {
    if (raw === null || raw === '') continue;
    // The preview parser ignores bare IDs whenever a bracketed ID is
    // present. Reject mixed fields and check ASCII before case folding.
    if (/[^\x20-\x7e]/u.test(raw)) conflict();
    const ids = raw.split(/ +/u);
    if (i===0 && ids.length!==1) conflict();
    const bracketed = raw.startsWith('<');
    for (const token of ids) {
      const normalized = normalizeMessageId(token);
      if (!normalized || token.toLowerCase()!==(bracketed ? '<'+normalized+'>' : normalized)
        || !/^[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(normalized)) conflict();
    }
  }
}
