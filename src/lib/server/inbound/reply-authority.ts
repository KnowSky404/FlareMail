import { MAX_DISPLAY_NAME_LENGTH, isValidMailboxEmail, normalizeMailboxEmail, normalizeMessageId, parseAddressList, type MailAddress } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';

export type ReplyThread = { parent: string | null; inReplyTo: string | null; references: string | null };
export type InboundSender = { name:string; address:string };
export type RawReplyAuthority = { fromEmail: string; replyToEmail: string | null; thread: ReplyThread };
export type StoredReplyAuthority = {
  kind: 'flaremail-reply-authority-v1';
  sender: InboundSender;
  replyTo: MailAddress | null;
  thread: ReplyThread;
};

// This proof is not a technical header. MIME can only create {name,value}
// entries, and both current and historical header readers ignore this object.
export const REPLY_AUTHORITY_KIND = 'flaremail-reply-authority-v1';
export const REPLY_HEADER_LIMIT = 32 * 1024;
export const REPLY_AUTHORITY_LIMIT = 4096;
const asciiTrim = (value:string) => value.replace(/^[ \t]+|[ \t]+$/gu,'');
const addressEmail = (value: string) => {
  const email = asciiTrim(value);
  return /^[\x21-\x7e]+$/u.test(email) && isValidMailboxEmail(email) ? normalizeMailboxEmail(email) : null;
};

// Intentionally accept a conservative, unambiguous mailbox subset rather
// than the permissive address-list grammar used for display. In particular,
// unquoted colon/group syntax, empty separators, comments and mixed quoting
// never become an eligible recipient. Quoted display punctuation is legal.
function mailbox(value: string): string | null {
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return null;
  const trimmed = asciiTrim(value);
  const angle = /^(.*?)<([^<>]+)>$/u.exec(trimmed);
  if (angle) {
    const name = asciiTrim(angle[1]);
    if (name && !/^"(?:[^"\\]|\\["\\])*"$/u.test(name)
      && (/[:;,@\[\]()<>\\"]/u.test(name) || !/^[\p{L}\p{N}\p{M}\p{S} !#$%&'*+\-\/=?^_`{|}~.]+$/u.test(name))) return null;
    return addressEmail(angle[2]);
  }
  return addressEmail(trimmed);
}

// Read only a bounded, complete top-level header block from the exact input
// buffer before the lossy MIME technical-header projection. Never scan the
// MIME body. Refuse malformed line syntax or a missing separator; no proof
// means normal ingestion can continue but authoritative Reply is unavailable.
export function rawReplyAuthority(raw: ArrayBuffer): RawReplyAuthority | null {
  const bytes = new Uint8Array(raw,0,Math.min(raw.byteLength,REPLY_HEADER_LIMIT+4));
  let end = -1;
  for (let i=0; i<bytes.length && i<=REPLY_HEADER_LIMIT; i++) {
    if (bytes[i]===13 && bytes[i+1]===10 && bytes[i+2]===13 && bytes[i+3]===10) { end=i; break; }
  }
  if (end<0 || (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf)) return null;
  let header: string;
  try { header = new TextDecoder('utf-8',{ fatal:true,ignoreBOM:true }).decode(bytes.subarray(0,end)); }
  catch { return null; }
  // Reject bare/mixed line endings and every C0 control other than HTAB.
  const lines = header.split('\r\n');
  if (lines.some(line=>/[\x00-\x08\x0a-\x1f\x7f]/u.test(line) || utf8ByteLength(line)>998)) return null;
  const fields: Array<{ name:string; value:string }> = [];
  for (const line of lines) {
    if (/^[ \t]/u.test(line)) {
      if (!fields.length) return null;
      fields[fields.length-1].value += ' '+asciiTrim(line);
    } else {
      // Field-name grammar: printable ASCII except colon. Reject obstructing
      // malformed header lines rather than assuming Reply-To is absent.
      const match = /^([!-9;-~]+):(.*)$/u.exec(line);
      if (!match) return null;
      fields.push({ name:match[1].toLowerCase(),value:match[2] });
    }
  }
  const from = fields.filter(h=>h.name==='from'), reply = fields.filter(h=>h.name==='reply-to');
  if (from.length!==1 || reply.length>1) return null;
  const fromEmail = mailbox(from[0].value.replaceAll('\t',' '));
  const replyToEmail = reply.length ? mailbox(reply[0].value.replaceAll('\t',' ')) : null;
  if (!fromEmail || (reply.length && !replyToEmail)) return null;
  const threadValues: Array<string|null> = [];
  for (const key of ['message-id','in-reply-to','references']) {
    const values=fields.filter(h=>h.name===key);
    if (values.length>1) return null;
    if (!values.length) { threadValues.push(null); continue; }
    const value=asciiTrim(values[0].value).replace(/[ \t]+/gu,' ');
    if (!value || utf8ByteLength(value)>4096 || /[^\x20-\x7e]/u.test(value)) return null;
    const ids=value.split(/ +/u), bracketed=value.startsWith('<');
    if (key==='message-id' && ids.length!==1) return null;
    for (const id of ids) {
      const canonical=normalizeMessageId(id);
      if (!canonical || id.toLowerCase()!==(bracketed?'<'+canonical+'>':canonical) ||
        !/^[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(canonical)) return null;
    }
    threadValues.push(value);
  }
  const [parent,inReplyTo,references]=threadValues;
  if (!parent && (inReplyTo || references)) return null;
  return { fromEmail,replyToEmail,thread:{ parent,inReplyTo,references } };
}

// Match the raw proof to the transport-neutral MIME parser output. Keeping
// this a separate ingest-only observation leaves every legacy parser field
// and downstream reader unchanged, even for malformed or unproven mail.
export function proveReplyAuthority(raw: ArrayBuffer, parsed: {
  from: InboundSender | null; replyTo: InboundSender[];
  messageId: string | null; inReplyTo: string | null; references: string | null;
}): RawReplyAuthority | null {
  try {
    const proof=rawReplyAuthority(raw);
    if (proof && parsed.from?.address.toLowerCase()===proof.fromEmail &&
      parsed.replyTo.length===(proof.replyToEmail===null ? 0 : 1) &&
      (!parsed.replyTo.length || parsed.replyTo[0].address.toLowerCase()===proof.replyToEmail) &&
      parsed.messageId===proof.thread.parent && parsed.inReplyTo===proof.thread.inReplyTo &&
      parsed.references===proof.thread.references) return proof;
  } catch { /* Omit proof, never reject ordinary inbound mail. */ }
  return null;
}

const validCanonical = (value: MailAddress) => value.name.trim()===value.name && value.name.length<=MAX_DISPLAY_NAME_LENGTH &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.name) && value.email===normalizeMailboxEmail(value.email) &&
  isValidMailboxEmail(value.email);

/** The historical persisted sender label; keep ingestion and readers unchanged. */
export const inboundAddressLabel = (address: InboundSender | null,fallback:string) => {
  if (!address?.address) return fallback;
  if (!address.name) return address.address;
  const name = /[<>"]/u.test(address.name)
    ? `"${address.name.replace(/[\\"]/gu,character=>`\\${character}`)}"` : address.name;
  return `${name} <${address.address}>`;
};

export function canonicalSender(sender: InboundSender): MailAddress | null {
  if (typeof sender.name!=='string' || typeof sender.address!=='string' ||
    sender.name.trim()!==sender.name || sender.address.trim()!==sender.address ||
    sender.name.length>MAX_DISPLAY_NAME_LENGTH || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(sender.name) || !addressEmail(sender.address)) return null;
  const parsed = parseAddressList([{ name:sender.name,email:sender.address }]);
  return parsed.length===1 && validCanonical(parsed[0]) ? parsed[0] : null;
}

/** Only the actual ingest writer combines raw authority and persisted values. */
export function storedReplyAuthority(proof: RawReplyAuthority | null, sender: InboundSender | null,
  replyTo: MailAddress[], thread: ReplyThread): StoredReplyAuthority | null {
  if (!proof || !sender) return null;
  try {
    const from=canonicalSender(sender);
    if (!from || from.email!==proof.fromEmail ||
      replyTo.length!==(proof.replyToEmail===null?0:1) || (replyTo.length &&
        (!validCanonical(replyTo[0]) || replyTo[0].email!==proof.replyToEmail)) ||
      thread.parent!==proof.thread.parent || thread.inReplyTo!==proof.thread.inReplyTo ||
      thread.references!==proof.thread.references) return null;
    const marker={ kind:REPLY_AUTHORITY_KIND,sender,replyTo:replyTo[0]??null,thread } as const;
    return utf8ByteLength(JSON.stringify(marker))<=REPLY_AUTHORITY_LIMIT ? marker : null;
  } catch { return null; }
}

/** Preserve legacy header output and cap; append proof only if it fits. */
export function appendReplyAuthority(headers: { name:string; value:string }[], marker: StoredReplyAuthority | null): string {
  const legacy = JSON.stringify(headers);
  if (!marker) return legacy;
  try {
    const combined = JSON.stringify([...headers,marker]);
    return utf8ByteLength(combined)<=65536 ? combined : legacy;
  } catch { return legacy; }
}
