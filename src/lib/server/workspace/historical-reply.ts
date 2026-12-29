import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { normalizeMessageId,parseAddressList } from '$lib/domain/mail';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { compositionRow,historicalReplyRow,type CompositionRow } from '$lib/server/db/composition';
import type { Actor } from '$lib/server/db/organization';
import { isLegacyTechnicalHeaderName,parseInboundMime } from '$lib/server/inbound/parser';
import { proveReplyAuthority,rawReplyAuthority,REPLY_HEADER_LIMIT,storedReplyAuthority } from '$lib/server/inbound/reply-authority';
import { conflict,decode,exact,verifyThread } from './composition-fields';

const MAX_RAW = 25*1024*1024;
const HEADER_CAP = REPLY_HEADER_LIMIT+4;

function iso(value: string) {
  try { return new Date(value).toISOString()===value; } catch { return false; }
}

// A malformed, unknown or partial marker must never be treated as absence.
// Historical ingest wrote only {name,value} records, including the verified
// unsubscribe marker. Do not derive any authority from those lossy values.
export async function historicalEligibility(env: CloudflareEnv,a: Actor,row: CompositionRow) {
  if (row.entityKind!=='inbound' || row.folder!=='inbox' || row.archivedAt!==null || row.replyAuthority!=='[]' ||
    !/^[a-f0-9]{32}$/u.test(row.entityId)) conflict();
  verifyThread(row);
  const observed=await historicalReplyRow(env.DB,a,row).catch(conflict);
  if (!observed || !iso(observed.date) || observed.date!==row.sentAt ||
    observed.key!==`inbound/${observed.date.slice(0,10)}/${row.entityId}/message.eml` ||
    observed.recipient!==row.addressEmail || !Number.isSafeInteger(observed.size) || observed.size<1 || observed.size>MAX_RAW) conflict();
  const suffix=':to:'+observed.recipient;
  const parent=row.parent && normalizeMessageId(row.parent);
  if (parent ? observed.dedupe!=='rfc:'+parent+suffix :
    (!observed.dedupe.endsWith(suffix) || !/^sha256:[A-Za-z0-9_-]{43}$/u.test(observed.dedupe.slice(0,-suffix.length)))) conflict();
  try {
    // decode also rejects ambiguous duplicate JSON member names.
    const headers=decode(observed.headers);
    if (!Array.isArray(headers) || headers.length>65 || headers.some(h=>!exact(h,['name','value']) ||
      typeof h.name!=='string' || !isLegacyTechnicalHeaderName(h.name) ||
      typeof h.value!=='string' || !h.value || /[\r\n\0]/u.test(h.value))) conflict();
  } catch { conflict(); }
  return observed;
}

function hex(value: ArrayBuffer | undefined) {
  if (!(value instanceof ArrayBuffer) || value.byteLength!==32) conflict();
  return [...new Uint8Array(value)].map(b=>b.toString(16).padStart(2,'0')).join('');
}

function coordinates(o: R2Object | null,row: CompositionRow,source: Awaited<ReturnType<typeof historicalEligibility>>) {
  if (!o || o.key!==source.key || o.size!==source.size ||
    typeof o.version!=='string' || !/^[\x21-\x7e]{1,256}$/u.test(o.version) ||
    o.httpMetadata?.contentType!=='message/rfc822' || o.customMetadata?.messageId!==row.entityId) conflict();
  return { version:o.version,checksum:hex(o.checksums?.sha256) };
}

// Hash the COMPLETE stream, not a Range or a header hash. Only retain a
// fixed-size top-level header buffer, never assemble the message body.
async function streamHeader(o: R2ObjectBody,size: number,checksum: string) {
  if (!(o.body instanceof ReadableStream)) conflict();
  const reader=(()=>{try{return o.body.getReader();}catch{conflict();}})(), hash=createHash('sha256');
  const prefix=new Uint8Array(HEADER_CAP);
  let total=0,copied=0,end=-1;
  try {
    while (true) {
      const { value,done }=await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || !value.byteLength || (total+=value.byteLength)>size || total>MAX_RAW) conflict();
      hash.update(value);
      if (end<0 && copied<HEADER_CAP) {
        const count=Math.min(value.byteLength,HEADER_CAP-copied);
        prefix.set(value.subarray(0,count),copied);
        for (let i=Math.max(0,copied-3);i+3<copied+count;i++) {
          if (prefix[i]===13 && prefix[i+1]===10 && prefix[i+2]===13 && prefix[i+3]===10) {
            end=i+4; prefix.fill(0,end); break;
          }
        }
        copied+=count;
      }
      if (end<0 && copied===HEADER_CAP) conflict();
    }
    if (total!==size || hash.digest('hex')!==checksum || end<0) conflict();
    return prefix.slice(0,end).buffer;
  } catch {
    try { await reader.cancel(); } catch { /* no body or errors in logs */ }
    conflict();
  } finally {
    prefix.fill(0);
    reader.releaseLock();
  }
}

/** Only explicit historical preview or confirmed save calls this function. */
export async function verifyHistoricalReply(env: CloudflareEnv,a: Actor,row: CompositionRow,revision: string) {
  const checkSource=async()=>{
    const current=await compositionRow(env.DB,a,row).catch(conflict);
    if (!current || JSON.stringify(current)!==JSON.stringify(row)) conflict();
  };
  const historical=await historicalEligibility(env,a,row);
  await checkSource();
  const bucket=env.BUCKET;
  if (!bucket) conflict();
  const o=await bucket.get(historical.key).catch(conflict);
  if (!o) conflict();
  let observed: ReturnType<typeof coordinates>;
  try { observed=coordinates(o,row,historical); }
  catch {
    try { await o.body.cancel(); } catch { /* no object bytes in logs */ }
    conflict();
  }
  const header=await streamHeader(o,historical.size,observed.checksum);
  // For messages without an RFC Message-ID, the ingest dedupe key also pins
  // the complete raw SHA-256, independently of the R2 native checksum.
  if (!row.parent) {
    const digest64=Buffer.from(observed.checksum,'hex').toString('base64url');
    if (historical.dedupe!==`sha256:${digest64}:to:${historical.recipient}`) conflict();
  }
  if (!rawReplyAuthority(header)) conflict();
  const parsed=await parseInboundMime(header,{ cloudflareReceivingMx:true }).catch(conflict);
  const marker=storedReplyAuthority(proveReplyAuthority(header,parsed),parsed.from,
    parseAddressList(parsed.replyTo.map(({name,address})=>({name,email:address}))),
    {parent:row.parent,inReplyTo:row.inReplyTo,references:row.refs});
  if (!marker) conflict();
  // The existing direct Reply implementation compares the transient marker
  // with the exact stored sender, reply list and thread; no row is changed.
  const verifiedRow={...row,replyAuthority:JSON.stringify([marker])};
  const checkVersion=async () => {
    const head=coordinates(await bucket.head(historical.key).catch(conflict),row,historical);
    if (head.version!==observed.version || head.checksum!==observed.checksum) conflict();
    const current=await historicalEligibility(env,a,row);
    if (current.snapshot!==historical.snapshot) conflict();
    await checkSource();
  };
  await checkVersion();
  const proof=createHash('sha256').update(JSON.stringify(['flaremail-historical-reply-proof-v1',a.userId,revision,
    historical.snapshot,observed.version,observed.checksum,marker])).digest('hex');
  return { verifiedRow,proof,historical,checkVersion };
}
