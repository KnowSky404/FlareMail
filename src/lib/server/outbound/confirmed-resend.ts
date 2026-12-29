import { createHash } from 'node:crypto';
import { parseAddressList, serializeAddress } from '$lib/domain/mail/addresses';
import { MAIL_LIMITS, sanitizeFilename } from '$lib/domain/mail/validation';
import { utf8ByteLength } from '$lib/domain/utf8';
import {
  MAX_OUTBOUND_ATTACHMENT_COUNT, MAX_OUTBOUND_ATTACHMENT_BYTES, MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES,
  MAX_OUTBOUND_ATTACHMENT_JSON_BYTES, MAX_RESEND_RESPONSE_BYTES,
  serializeResendRequest, validateInput, type OutboundFetch, type OutboundMailInput
} from './gateway';

// Not wired to a route, configuration or the legacy/fake transport. A future
// caller must obtain a new durable, immutable, single-use D1 claim before
// dispatch. Matching these bytes and using this object once is NOT a claim.
const endpoint = 'https://api.resend.com/emails';
const maxTimeoutMs = 15_000;
const keyPattern = /^flaremail:confirmed:real-v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const providerId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const messageId = /^<[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*>$/u;
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const completeMatch = (pattern: RegExp, value: string) => pattern.exec(value)?.[0] === value;
const jsonType = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu;
const mimeType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u;

export type ConfirmedResendClaim = Readonly<{
  provider: 'resend'; idempotencyKey: string; payloadSha256: string;
}>;
type Rejection = 'invalid_attachment' | 'missing_required_field' | 'invalid_parameter' | 'missing_required_parameter';
type UnknownReason = 'already_attempted' | 'timeout' | 'interrupted' | 'transport' | 'provider_response';
export type ConfirmedResendResult =
  | { outcome: 'accepted'; providerMessageId: string; remoteStatus: number; retryAllowed: false }
  | { outcome: 'rejected'; reason: Rejection; remoteStatus: 422; retryAllowed: false }
  | { outcome: 'unknown'; reason: UnknownReason; remoteStatus: number | null; retryAllowed: false }
  | { outcome: 'stopped'; reason: 'claim_mismatch' | 'configuration' | 'cancelled' | 'already_used'; retryAllowed: false };

type Submission = Readonly<{
  apiKey: string;
  // Required: deployment wiring supplies only the trusted platform transport,
  // after its independent rollout gate. Tests supply an isolated synthetic one.
  fetch: OutboundFetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;
export type PreparedConfirmedResend = ConfirmedResendClaim & {
  submitOnce(claim: ConfirmedResendClaim, submission: Submission): Promise<ConfirmedResendResult>;
};

export class ConfirmedResendInputError extends Error {
  constructor() { super('Confirmed Resend payload could not be validated.'); this.name = 'ConfirmedResendInputError'; }
}
function invalid(): never { throw new ConfirmedResendInputError(); }
const stopped = (reason: Extract<ConfirmedResendResult, { outcome: 'stopped' }>['reason']): ConfirmedResendResult =>
  ({ outcome: 'stopped',reason,retryAllowed: false });
const unknown = (reason: UnknownReason, remoteStatus: number | null = null): ConfirmedResendResult =>
  ({ outcome: 'unknown',reason,remoteStatus,retryAllowed: false });

function mailbox(value: unknown) {
  if (typeof value !== 'string' || utf8ByteLength(value) > MAIL_LIMITS.email || unsafe.test(value)) invalid();
  const parsed = parseAddressList(value);
  // Require the server's canonical serialization, not a parser that can
  // silently drop malformed tokens or normalize them differently from review.
  if (parsed.length !== 1 || serializeAddress(parsed[0]!) !== value) invalid();
  return parsed[0]!.email;
}

function recipients(value: string[] | undefined) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAIL_LIMITS.recipients ||
      value.some(v => typeof v !== 'string') || utf8ByteLength(value.join(', ')) > MAIL_LIMITS.to) invalid();
  return Array.from(value,mailbox);
}

// Only the initial plain-text confirmed contract is supported. Scope,
// signatures, draft/attachment integrity and permissions belong to its caller.
function validateConfirmed(input: OutboundMailInput) {
  validateInput(input);
  if (!completeMatch(keyPattern,input.idempotencyKey) || !input.subject.trim() || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(input.subject) ||
      typeof input.text !== 'string' || !input.text.trim() || /[\0\p{Cs}]/u.test(input.text) ||
      utf8ByteLength(input.text) > 1024*1024 || input.html !== undefined) invalid();
  mailbox(input.from);
  const all = [...recipients(input.to),...recipients(input.cc),...recipients(input.bcc)];
  if (!input.to.length || all.length > MAIL_LIMITS.recipients || new Set(all).size !== all.length ||
      recipients(input.replyTo).length > 1) invalid();

  const headers = input.headers;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers) ||
      !Object.hasOwn(headers,'Message-ID') ||
      Object.keys(headers).some(k => !['Message-ID','In-Reply-To','References'].includes(k)) ||
      typeof headers['Message-ID'] !== 'string' || headers['Message-ID'].length > 998 ||
      !completeMatch(messageId,headers['Message-ID'])) invalid();
  const current = headers['Message-ID'], parent = headers['In-Reply-To'], chain = headers.References;
  // Canonical, unique references ending in the actual parent. Never seal a
  // partial thread or a cycle containing the newly assigned message ID.
  if ((parent === undefined) !== (chain === undefined) ||
      Object.values(headers).some(value => typeof value !== 'string' || value.length > 8192) ||
      utf8ByteLength(Object.entries(headers).map(([name,value]) => name+': '+value+'\r\n').join('')) > 8192) invalid();
  if (parent !== undefined) {
    if (typeof parent !== 'string' || parent === current || typeof chain !== 'string' ||
        !completeMatch(messageId,parent)) invalid();
    const ids = chain.split(' ');
    if (ids.at(-1) !== parent || ids.includes(current) || new Set(ids).size !== ids.length ||
        !ids.every(id => id.length <= 998 && completeMatch(messageId,id))) invalid();
  }

  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length !== 1 ||
      input.tags[0]?.name !== 'flaremail_kind' || input.tags[0]?.value !== 'workspace')) invalid();
  for (const f of input.attachments ?? []) {
    if (f.filename !== sanitizeFilename(f.filename) || unsafe.test(f.filename) ||
        typeof f.contentType !== 'string' || f.contentType.length > 127 || !completeMatch(mimeType,f.contentType) ||
        f.contentId !== undefined || (f.disposition !== undefined && f.disposition !== 'attachment')) invalid();
  }
}

function cancelBody(body: ReadableStream<Uint8Array> | null | undefined) {
  if (body && !body.locked) void body.cancel().catch(() => undefined);
}

// Only bounded, complete fatal-UTF-8 JSON. Count lexical members and compare
// with the parsed keys so duplicate keys (even escaped ones) are not accepted.
function flatJson(bytes: Uint8Array): Record<string,unknown> | null {
  try {
    const raw = new TextDecoder('utf-8',{ fatal: true,ignoreBOM: true }).decode(bytes);
    let quoted = false,escaped = false,members = 0;
    for (const ch of raw) {
      if (escaped) escaped = false;
      else if (quoted && ch === '\\') escaped = true;
      else if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === ':' && ++members > 3) return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const data = parsed as Record<string,unknown>;
    if (Object.keys(data).length !== members ||
        Object.values(data).some(v => typeof v !== 'string' && typeof v !== 'number')) return null;
    return data;
  } catch { return null; }
}

function classify(bytes: Uint8Array, status: number): ConfirmedResendResult {
  const body = flatJson(bytes);
  if (body && [200,201,202].includes(status) && Object.keys(body).length === 1 &&
      Object.hasOwn(body,'id') && typeof body.id === 'string' && completeMatch(providerId,body.id)) {
    return { outcome: 'accepted',providerMessageId: body.id,remoteStatus: status,retryAllowed: false };
  }
  // Only a narrow, documented request-validation rejection with complete
  // matching shape is definitive. All other attempted outcomes stay unknown.
  if (body && status === 422 && Object.keys(body).length === 3 &&
      Object.hasOwn(body,'name') && Object.hasOwn(body,'statusCode') && Object.hasOwn(body,'message') &&
      body.statusCode === status && typeof body.message === 'string' && body.message.trim() &&
      (body.name === 'invalid_attachment' || body.name === 'missing_required_field' ||
       body.name === 'invalid_parameter' || body.name === 'missing_required_parameter')) {
    return { outcome: 'rejected',reason: body.name,remoteStatus: 422,retryAllowed: false };
  }
  return unknown('provider_response',status);
}

async function dispatch(body: string, key: string, options: Submission, timeoutMs: number): Promise<ConfirmedResendResult> {
  const controller = new AbortController();
  const deadline = performance.now()+timeoutMs;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let interrupted: UnknownReason | undefined;
  let status: number | null = null;
  let finishInterrupt!: (value: ConfirmedResendResult) => void;
  const interruption = new Promise<ConfirmedResendResult>(resolve => { finishInterrupt = resolve; });
  const interrupt = (reason: UnknownReason) => {
    if (interrupted) return;
    interrupted = reason;
    controller.abort();
    if (reader) void reader.cancel().catch(() => undefined);
    finishInterrupt(unknown(reason,status));
  };
  const abort = () => interrupt('interrupted');
  const timer = setTimeout(() => interrupt('timeout'),timeoutMs);
  options.signal?.addEventListener('abort',abort,{ once: true });
  if (options.signal?.aborted) abort();
  const remaining = () => {
    if (performance.now() >= deadline) interrupt('timeout');
    return !interrupted;
  };
  const request = async (): Promise<ConfirmedResendResult> => {
    try {
      if (!remaining()) return unknown(interrupted!,status);
      const response = await options.fetch(endpoint,{
        // Existing Worker compatibility dates precede fetch_redirect_error.
        // Manual never follows; the strict status check below rejects 3xx,
        // so Authorization cannot be propagated to a redirect target.
        method: 'POST',redirect: 'manual',credentials: 'omit',signal: controller.signal,
        headers: { Authorization: 'Bearer '+options.apiKey,'Content-Type': 'application/json',
          'Accept-Encoding': 'identity','Idempotency-Key': key },
        body
      });
      if (!Number.isSafeInteger(response.status) || response.status < 100 || response.status > 599) {
        cancelBody(response.body); return unknown('provider_response');
      }
      status = response.status;
      if (!remaining() || response.redirected || (response.url && response.url !== endpoint) ||
          ![200,201,202,422].includes(status) ||
          !jsonType.test(response.headers.get('content-type') ?? '') || response.headers.has('content-range') ||
          !response.body || (response.headers.has('content-encoding') &&
            response.headers.get('content-encoding') !== 'identity')) {
        cancelBody(response.body);
        return unknown(interrupted ?? 'provider_response',status);
      }
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^(0|[1-9][0-9]*)$/u.test(declared) ||
          Number(declared) > MAX_RESEND_RESPONSE_BYTES)) {
        cancelBody(response.body); return unknown('provider_response',status);
      }

      const bytes = new Uint8Array(MAX_RESEND_RESPONSE_BYTES);
      let length = 0;
      const active = response.body.getReader();
      reader = active;
      try {
        while (remaining()) {
          const { value,done } = await active.read();
          if (!remaining()) return unknown(interrupted!,status);
          if (done) {
            if (declared !== null && length !== Number(declared)) return unknown('provider_response',status);
            const result = classify(bytes.subarray(0,length),status);
            return remaining() ? result : unknown(interrupted!,status);
          }
          if (!value.length || length+value.length > bytes.length) return unknown('provider_response',status);
          bytes.set(value,length);
          length += value.length;
        }
        return unknown(interrupted!,status);
      } finally {
        reader = undefined;
        void active.cancel().catch(() => undefined);
        active.releaseLock();
      }
    } catch { return unknown(interrupted ?? 'transport',status); }
  };
  try {
    // Race the entire response, including a transport/reader that ignores
    // cancellation. The losing continuation never grants permission to send.
    return await Promise.race([request(),interruption]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort',abort);
  }
}

// Use the typed-array and buffer intrinsic accessors, not caller methods or
// shadowable byteLength/buffer properties. Validate native size before copying;
// reject shared and resizable backing stores, and detached views (copy throws).
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const intrinsicBytes = Object.getOwnPropertyDescriptor(typedArray,'byteLength')!.get!;
const intrinsicBuffer = Object.getOwnPropertyDescriptor(typedArray,'buffer')!.get!;
const intrinsicTag = Object.getOwnPropertyDescriptor(typedArray,Symbol.toStringTag)!.get!;
const arrayBufferBytes = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype,'byteLength')!.get!;
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype,'resizable')?.get;
function snapshotArray<T,U>(values: T[], max: number, copy: (item: T) => U): U[] {
  if (!Array.isArray(values)) invalid();
  const length = values.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > max) invalid();
  const result: U[] = [];
  for (let i=0;i<length;i++) result.push(copy(values[i]!));
  return result;
}
function snapshotAttachments(values: NonNullable<OutboundMailInput['attachments']>) {
  let total = 0;
  return snapshotArray(values,MAX_OUTBOUND_ATTACHMENT_COUNT,f => {
    const original = f.bytes;
    if (intrinsicTag.call(original) !== 'Uint8Array') invalid();
    const buffer = intrinsicBuffer.call(original);
    // The native ArrayBuffer getter throws for SharedArrayBuffer, including
    // subclasses or a caller that shadows its JS properties.
    arrayBufferBytes.call(buffer);
    if (resizable?.call(buffer)) invalid();
    const length = intrinsicBytes.call(original) as number;
    if (length > MAX_OUTBOUND_ATTACHMENT_BYTES || (total+=length)>MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES) invalid();
    const bytes = new Uint8Array(original);
    if (bytes.byteLength !== length) invalid();
    return { filename: f.filename,bytes,contentType: f.contentType,
      disposition: f.disposition,contentId: f.contentId };
  });
}

/** Serialize exact bytes before claiming. No network, credentials or D1 I/O. */
export function prepareConfirmedResend(input: OutboundMailInput): PreparedConfirmedResend {
  let body: string | undefined;
  let key: string;
  try {
    // This is an internal, typed input. Snapshot into plain objects and
    // arrays so the outgoing serializer cannot use caller-owned toJSON hooks
    // or properties outside the confirmed contract.
    const mailboxes = (values: string[]) => snapshotArray(values,MAIL_LIMITS.recipients,value => value);
    const payload: OutboundMailInput = {
      idempotencyKey: input.idempotencyKey,from: input.from,
      to: mailboxes(input.to),cc: input.cc && mailboxes(input.cc),
      bcc: input.bcc && mailboxes(input.bcc),replyTo: input.replyTo && mailboxes(input.replyTo),
      subject: input.subject,text: input.text,html: input.html,
      headers: input.headers && Object.fromEntries(Object.entries(input.headers)),
      tags: input.tags && snapshotArray(input.tags,1,t => ({ name: t.name,value: t.value })),
      attachments: input.attachments && snapshotAttachments(input.attachments)
    };
    validateConfirmed(payload);
    key = payload.idempotencyKey;
    body = serializeResendRequest(payload);
    if (utf8ByteLength(body)>MAX_OUTBOUND_ATTACHMENT_JSON_BYTES) invalid();
  } catch { invalid(); }
  const payloadSha256 = createHash('sha256').update(body).digest('hex');
  let used = false, attempted = false;
  return Object.freeze({
    provider: 'resend' as const,idempotencyKey: key,payloadSha256,
    async submitOnce(claim: ConfirmedResendClaim,options: Submission) {
      if (used) return attempted ? unknown('already_attempted') : stopped('already_used');
      used = true;
      const frozenBody = body!;
      body = undefined;
      if (!claim || claim.provider !== 'resend' || claim.idempotencyKey !== key ||
          claim.payloadSha256 !== payloadSha256) return stopped('claim_mismatch');
      if (!options) return stopped('configuration');
      const { fetch,apiKey,signal } = options;
      if (typeof fetch !== 'function' || typeof apiKey !== 'string' ||
          !completeMatch(/^[A-Za-z0-9_-]{1,512}$/u,apiKey)) return stopped('configuration');
      const timeoutMs = options.timeoutMs ?? maxTimeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeoutMs) return stopped('configuration');
      if (signal?.aborted) return stopped('cancelled');
      attempted = true;
      return dispatch(frozenBody,key,{ fetch,apiKey,signal },timeoutMs);
    }
  });
}
