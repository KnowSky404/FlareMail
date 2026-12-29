import { requireUnreservedDraft } from './draft-reservation';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { sanitizeFilename } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { commitFile, fileReceipt, hasFileStorage, reserveFile, type FileEdit } from '$lib/server/db/draft-files';
import { draftGuardFailed } from '$lib/server/db/drafts';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { MAX_OUTBOUND_ATTACHMENT_BYTES as fileLimit, MAX_OUTBOUND_ATTACHMENT_COUNT as countLimit,
  MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES as totalLimit } from '$lib/server/outbound/gateway';
import { attachmentKey } from './attachment';
import { compositionHead, compositionScope, expiry, loadComposition, parseComposition, unknown } from './composition';
import { conflict, digest, exact, identifier, invalid } from './composition-fields';
import { nextDraftTime } from './draft-version';

const metaLimit = 16 * 1024;
const frameLimit = 4 + metaLimit + fileLimit;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const draftFileMime = (v: unknown): v is string => typeof v==='string' && v.length<=127
  && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(v);
export const draftFileName = (v: unknown): v is string => typeof v==='string' && v===sanitizeFilename(v)
  && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v) && utf8ByteLength(v)<=255;

export async function fileScope(event: RequestEvent) {
  const scope = await compositionScope(event);
  if (!await hasFileStorage(scope.env.DB)) {
    throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持草稿附件操作。',undefined,undefined,false);
  }
  return scope;
}

function tooLarge(): never {
  throw new ApiError(413,'ATTACHMENT_TOO_LARGE','附件请求超过大小限制。');
}

export async function fileFrame(request: Request) {
  if (request.headers.get('content-type') !== 'application/octet-stream' || request.headers.has('content-encoding')) {
    throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','附件操作仅支持未压缩的二进制请求。');
  }
  const length = request.headers.get('content-length');
  if (length !== null && !/^\d+$/u.test(length)) invalid();
  if (length !== null && Number(length)>frameLimit) tooLarge();
  if (!request.body) invalid();
  const reader = request.body.getReader();
  const frame = new Uint8Array(length===null ? frameLimit : Number(length));
  let n = 0;
  try {
    while (true) {
      const { value,done } = await reader.read();
      if (done) break;
      if (n+value.length>frameLimit) tooLarge();
      if (n+value.length>frame.length) invalid();
      frame.set(value,n);
      n += value.length;
    }
    if (length!==null && n!==frame.length) invalid();
    return frame.subarray(0,n);
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof ApiError) throw error;
    invalid();
  } finally { reader.releaseLock(); }
}

function decodeFrame(a: Actor,frame: Uint8Array) {
  if (frame.length<4) invalid();
  const offset = 4+new DataView(frame.buffer,frame.byteOffset,4).getUint32(0);
  if (offset>metaLimit+4 || frame.length-offset>fileLimit) tooLarge();
  if (offset>frame.length) invalid();
  const { t,input } = parseComposition(a,frame.subarray(4,offset),['operationId','revision','expectedUpdatedAt',
    'bodyRevision','attachmentRevision','attachments','change']);
  const { operationId,revision,expectedUpdatedAt,bodyRevision,attachmentRevision,attachments,change } = input;
  if (t.entityKind!=='draft' || typeof operationId!=='string' || !digest(revision) || typeof expectedUpdatedAt!=='string'
    || (bodyRevision!==null && !identifier(bodyRevision)) || !Number.isSafeInteger(attachmentRevision)
    || !Array.isArray(attachments) || attachments.length>countLimit) invalid();
  const payload = frame.subarray(offset);
  const edit = { operationId,requestSha256: sha(frame),expiresAt: expiry(operationId) };
  const action = (change as { action?: unknown }|null)?.action;
  if (action==='add') {
    if (!exact(change,['action','filename','contentType','size','sha256']) || !draftFileName(change.filename)
      || !draftFileMime(change.contentType) || change.size!==payload.length || !digest(change.sha256) || change.sha256!==sha(payload)) invalid();
    return { input,t,edit,payload,attachments,change: { action,filename: change.filename,contentType: change.contentType,
      size: payload.length,sha256: change.sha256 } as const };
  }
  if (payload.length || (action!=='rename' && action!=='remove') ||
    !exact(change,action==='rename' ? ['action','attachmentId','filename'] : ['action','attachmentId']) ||
    !identifier(change.attachmentId) || (action==='rename' && !draftFileName(change.filename))) invalid();
  return { input,t,edit,payload,attachments,change: { action,attachmentId: change.attachmentId,
    filename: action==='rename' ? change.filename as string : undefined } as const };
}

export async function fileOperationProof(db: D1Database,a: Actor,id: string,op: string,sum: string,posting = false) {
  let record: Awaited<ReturnType<typeof fileReceipt>>;
  try { record = await fileReceipt(db,a,id,op); }
  catch { unknown(); }
  if (!record) return null;
  if (record.requestSha256!==sum) conflict();
  if (!record.updatedAt) {
    if (posting) unknown();
    return null;
  }
  return { version: 1,outcome: 'committed',ownerUserId: a.userId,entityKind: 'draft',folder: 'drafts',...record };
}

export async function lookupFile(db: D1Database,a: Actor,q: URLSearchParams,h: Headers) {
  const id = q.get('id'),op = h.get('x-composition-operation-id'),sum = h.get('x-composition-request-sha256');
  if (q.size!==3 || q.get('entityKind')!=='draft' || q.get('folder')!=='drafts' || !id ||
    !/^[a-zA-Z0-9:._-]{1,256}$/u.test(id) || /^email:/iu.test(id) || !op || !digest(sum)) invalid();
  expiry(op);
  const result = await fileOperationProof(db,a,id,op,sum);
  if (!result) throw new ApiError(404,'COMPOSITION_UNCONFIRMED','没有可确认的草稿附件回执。');
  return result;
}

export async function uploadDraftFileBytes(bucket: R2Bucket,e: FileEdit,bytes: Uint8Array,checkRead?: (object:R2Object,version:string)=>void) {
  const put = await bucket.put(e.key,bytes,{ onlyIf: { etagDoesNotMatch: '*' },sha256: e.sha256,
    httpMetadata: { contentType: e.contentType },customMetadata: { attachmentId: e.id,lifecycle: 'draft' } });
  if (!put || put.key!==e.key || !put.version || put.size!==e.size) unknown();
  const read = await bucket.get(e.key);
  if (!read?.body) unknown();
  const reader = read.body.getReader();
  const hash = createHash('sha256');
  let n = 0;
  try {
    if (read.key!==e.key || read.version!==put.version || read.size!==e.size) conflict();
    checkRead?.(read,put.version);
    while (true) {
      const { value,done } = await reader.read();
      if (done) break;
      if ((n+=value.length)>e.size) conflict();
      hash.update(value);
    }
    if (n!==e.size || hash.digest('hex')!==e.sha256) conflict();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return put.version;
}

export async function changeFile(env: CloudflareEnv,a: Actor,frame: Uint8Array) {
  const { input,t,edit,payload,attachments,change } = decodeFrame(a,frame);
  const lookup = () => fileOperationProof(env.DB,a,t.id,edit.operationId,edit.requestSha256,true);
  let reservedHere = false;
  const prior = await lookup();
  if (prior) return prior;
  try {
    await requireUnreservedDraft(env.DB,a.userId,t.id);
    const { row,files,revision,recheckObjects } = await loadComposition(env,a,t);
    if (revision!==input.revision || row.updatedAt!==input.expectedUpdatedAt || row.bodyId!==input.bodyRevision
      || row.attachmentRevision!==input.attachmentRevision || row.attachmentRevision===null ||
      row.attachmentRevision<0 || row.attachmentRevision>=Number.MAX_SAFE_INTEGER || attachments.length!==files.length) conflict();
    for (const [i,f] of files.entries()) {
      const pin = attachments[i];
      if (!exact(pin,['id','filename','contentType','size','sha256']) || !draftFileMime(f.mime) || !draftFileName(f.filename)
        || pin.id!==f.id || pin.filename!==f.filename || pin.contentType!==f.mime || pin.size!==f.size ||
        pin.sha256!==f.sha256) conflict();
    }
    const last = files.at(-1)?.created;
    if (last && !Number.isFinite(Date.parse(last))) conflict();
    const time = nextDraftTime(last && Date.parse(last)>Date.parse(row.updatedAt) ? last : row.updatedAt);
    const common = { ...edit,time,cleanup: new Date(Date.now()+86400000).toISOString() };
    let e: FileEdit;
    let snapshot = row.snapshot;
    if (change.action==='add') {
      if (files.length>=countLimit || files.reduce((sum,f) => sum+f.size,change.size)>totalLimit ||
        (last && last>=time)) conflict();
      if (!env.BUCKET) unknown();
      const id = crypto.randomUUID();
      e = { ...common,...change,id,key: attachmentKey(id) };
      const reserved = await reserveFile(env.DB,a,row,e);
      if (!reserved || reserved===snapshot) unknown();
      reservedHere = true;
      snapshot = reserved;
      const version = await uploadDraftFileBytes(env.BUCKET,e,payload);
      await recheckObjects();
      const head = await compositionHead(env,e.key,e.size,e.sha256);
      if (head.version!==version || !head.checksums?.sha256 ||
        Buffer.from(head.checksums.sha256).toString('hex')!==e.sha256 || head.customMetadata?.attachmentId!==id ||
        head.customMetadata?.lifecycle!=='draft' || head.httpMetadata?.contentType!==e.contentType) conflict();
    } else {
      const f = files.find(file => file.id===change.attachmentId);
      if (!f || f.filename===change.filename) conflict();
      e = { ...common,action: change.action,id: f.id,key: f.key,filename: change.filename ?? f.filename,
        size: f.size,sha256: f.sha256,contentType: f.mime };
      await recheckObjects();
    }
    await commitFile(env.DB,a,row,e,snapshot);
  } catch (error) {
    const winner = await fileOperationProof(env.DB,a,t.id,edit.operationId,edit.requestSha256,
      draftGuardFailed(error) && !reservedHere);
    if (winner) return winner;
    if (error instanceof ApiError) throw error;
    if (draftGuardFailed(error)) conflict();
    unknown();
  }
  return await lookup() ?? unknown();
}
