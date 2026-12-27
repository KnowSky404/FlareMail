import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { isValidMailboxEmail } from '$lib/domain/mail/addresses';
import { utf8ByteLength } from '$lib/domain/utf8';
import { hashSessionToken } from '$lib/server/auth/token';
import { inlineSource, type InlineSource, type InlineTarget } from '$lib/server/db/inline';
import { apiSuccess, ApiError, requirePathParam } from '$lib/server/http/api';
import { SafeHtmlError, sanitizeHtml } from '$lib/server/mail/html-sanitize';
import { inlineDimensions } from '$lib/server/mail/inline-image';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { checkRow, objectVersion, readVerified, type FileRow } from './attachment-export';
import { cleanupKeyHasEntityScope } from './r2-cleanup';
import { cursorTimestamp } from './mailbox-query';

type File = FileRow & { delete_after: string|null };
const identifier = /^[A-Za-z0-9:._-]{1,128}$/u;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const now = () => Math.floor(Date.now()/1000);
const limit = 2*1024*1024;

function invalid(): never { throw new ApiError(400,'INLINE_INVALID','内嵌图片参数无效。'); }
function stale(): never { throw new ApiError(409,'INLINE_STALE','文档或图片已失效，请重新检查。'); }
function unavailable(): never { throw new ApiError(503,'INLINE_UNAVAILABLE','内嵌图片暂不可用。',undefined,undefined,false); }
function unsupported(): never { throw new ApiError(422,'INLINE_UNSUPPORTED','此邮件不支持内嵌图片视图。'); }

function selection(event: RequestEvent,owner: string) {
  const id = requirePathParam(event,'id'), q = event.url.searchParams, h = event.request.headers;
  const mode = q.get('mode'), folder = q.get('folder'), addressId = q.get('addressId'), domainId = q.get('domainId');
  const envelopeRecipient = h.get('x-inline-recipient'), slot = h.get('x-inline-slot');
  if (event.request.method!=='GET' || q.size!==6 || !q.has('ownerUserId') || q.get('entityKind')!=='inbound'
    || !/^email:[A-Za-z0-9_-]{1,128}$/u.test(id) || (folder!=='inbox' && folder!=='archive')
    || !addressId || !identifier.test(addressId) || !domainId || !identifier.test(domainId)
    || !envelopeRecipient || !isValidMailboxEmail(envelopeRecipient) || envelopeRecipient.length>254
    || ['range','if-range','if-match','if-none-match','if-modified-since','if-unmodified-since',
      'x-attachment-revision','x-attachment-sha256','x-inbox-revision','x-search-proof','x-trash-revision'].some(k=>h.has(k))
    || (h.has('origin') && h.get('origin')!==event.url.origin)
    || (h.has('sec-fetch-site') && h.get('sec-fetch-site')!=='same-origin')) invalid();
  if (q.get('ownerUserId')!==owner) stale();
  const parts = slot?.match(/^ci1\.(\d{10})\.([0-7])\.([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/u);
  if (mode==='document' ? slot!==null : mode!=='image' || !parts) invalid();
  const target: InlineTarget = { id,entityKind:'inbound',folder:'inbox',addressId,domainId,
    envelopeRecipient,archive:folder==='archive' };
  return { target,folder,pin: parts ? { token: parts[0],expires:Number(parts[1]),index:Number(parts[2]),revision:parts[3] } : null };
}

const storageVersion = (o: R2Object) => {
  if (!o.version?.trim() || !o.etag?.trim() || o.httpMetadata?.contentEncoding) stale();
  return hash([o.version,o.etag]);
};

async function verified(bucket: R2Bucket,key: string,size: number,digest: string,version: (o:R2Object)=>string,expected: string) {
  const object = await bucket.get(key).catch(unavailable);
  if (!object) stale();
  try {
    if (version(object)!==expected) stale();
  } catch (error) {
    await object.body.cancel().catch(()=>{});
    throw error;
  }
  return readVerified(object,size,digest);
}

async function documentBody(bucket: R2Bucket,row: InlineSource,recheck: ()=>Promise<void>) {
  const { bodyId,objectKey,objectSize,objectDigest } = row;
  if (bodyId===null) return { html:row.html!,version:null,check:async ()=>{} };
  if (!bodyId || !objectKey || !objectDigest || !/^[a-f0-9]{64}$/u.test(objectDigest)
    || !objectSize || !Number.isSafeInteger(objectSize) || objectSize<1 || objectSize>limit
    || !row.htmlBytes || row.htmlBytes>256*1024) unsupported();
  const inspect = (o:R2Object) => {
    const m = o.customMetadata;
    if (o.key!==objectKey || o.size!==objectSize || m?.bodyId!==bodyId || m.bodyVersion!=='1' ||
      m.sha256!==objectDigest || m.sizeBytes!==String(objectSize) || o.httpMetadata?.contentType!=='application/json; charset=utf-8'
      || (o.checksums?.sha256 && Buffer.from(o.checksums.sha256).toString('hex')!==objectDigest)) stale();
    return storageVersion(o);
  };
  const head = async () => inspect(await bucket.head(objectKey).catch(unavailable) ?? stale());
  const version = await head();
  await recheck();
  const bytes = await verified(bucket,objectKey,objectSize,objectDigest,inspect,version);
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); } catch { stale(); }
  if (parsed?.version!==1 || typeof parsed.htmlBody!=='string' || typeof parsed.textBody!=='string'
    || utf8ByteLength(parsed.htmlBody)!==row.htmlBytes || utf8ByteLength(parsed.textBody)!==row.textBytes) stale();
  const check = async () => { if (await head()!==version) stale(); };
  await check();
  await recheck();
  return { html:parsed.htmlBody as string,version,check };
}

function contentId(value: string|null) {
  if (!value) unsupported();
  const id = value.startsWith('<') && value.endsWith('>') ? value.slice(1,-1) : value;
  if (!/^[A-Za-z0-9._+@-]{1,254}$/u.test(id)) unsupported();
  return id.toLowerCase();
}

function render(html: string,files: File[],maxSize: number) {
  const ids = new Map<string,File>();
  for (const file of files) {
    const key = contentId(file.content_id);
    if (ids.has(key)) unsupported();
    ids.set(key,file);
  }
  const slots: File[] = [];
  let total=0;
  try {
    const result = sanitizeHtml(html,{ maxNodes:2048, maxDepth:48,inlineSlot(cid) {
      const file = ids.get(contentId(cid));
      if (!file || slots.includes(file) || slots.length>=8 || !identifier.test(file.id)
        || file.inline!==1 || file.disposition!=='inline' || file.state!=='ready' || file.delete_after!==null
        || (file.content_type!=='image/png' && file.content_type!=='image/jpeg')
        || file.size<=0 || file.size>maxSize || (total+=file.size)>4*limit) unsupported();
      checkRow(file);
      if (!file.r2_key.endsWith('/'+encodeURIComponent(file.filename))) stale();
      return slots.push(file)-1;
    }});
    if (!slots.length) unsupported();
    return { html:result.html,slots };
  } catch (error) {
    if (error instanceof SafeHtmlError) unsupported();
    throw error;
  }
}

function fileVersion(file: File,o: R2Object) {
  objectVersion(file,o);
  const m=o.customMetadata;
  if (!o.checksums?.sha256 || o.httpMetadata?.contentType!==file.content_type || m?.attachmentId!==file.id
    || m.messageId!==file.message_id || m.sha256!==file.sha256 || m.lifecycle!==undefined) stale();
  return storageVersion(o);
}

export async function readInline(event: RequestEvent) {
  const session = await requireWorkspaceMailboxSession(event);
  const { target,folder,pin } = selection(event,session.userId);
  const token = event.locals.workspaceSessionToken;
  if (!token || !session.id) throw new ApiError(401,'AUTHENTICATION_REQUIRED','请先登录工作台。');
  const { DB,BUCKET,SEARCH_PROOF_SIGNING_KEY: secret,INBOUND_MAX_ATTACHMENT_BYTES } = getRequestEnv(event)!;
  if (!BUCKET || typeof secret!=='string' || !/^[0-9a-f]{64}$/u.test(secret) || /^(..)(?:\1){31}$/u.test(secret)) unavailable();
  const actor = { ...session,tokenHash:await hashSessionToken(token) };
  const observe = async () => await inlineSource(DB,actor,target).catch(unavailable) ?? stale();
  const row = await observe(), source = hash([target,row]);
  const until = Math.floor(Date.parse(row.expires)/1000);
  const expiresAt = pin?.expires ?? Math.min(now()+300,until);
  if (!Number.isSafeInteger(until) || expiresAt<=now() || expiresAt>until || expiresAt>now()+300) stale();
  try {
    cursorTimestamp(row.sentAt);
    if (row.archivedAt!==null) cursorTimestamp(row.archivedAt);
  } catch { stale(); }

  // Independent of search and collection proofs. Authenticate the current
  // D1 observation before any storage access, even for an R2-backed body.
  const key = createHmac('sha256',Buffer.from(secret,'hex')).update(JSON.stringify([
    'flaremail-inline-session-v1',actor.userId,actor.id,actor.tokenHash,row.expires
  ])).digest();
  const slotId = (index:number,revision:string) => {
    const prefix = `ci1.${expiresAt}.${index}.${revision}`;
    return prefix+'.'+createHmac('sha256',key).update(prefix+source).digest('base64url');
  };
  if (pin && !timingSafeEqual(Buffer.from(pin.token),Buffer.from(slotId(pin.index,pin.revision)))) stale();
  const recheck = async () => {
    if (hash([target,await observe()])!==source || expiresAt<=now()) stale();
  };
  if (row.bodyId!==null && (!row.objectKey || !cleanupKeyHasEntityScope(row.objectKey,target.id.slice(6),row.bodyId)
    || row.objectKey!==`body/v1/email_message/${target.id.slice(6)}/${row.bodyId}-${row.objectDigest}.json`)) stale();
  const body = await documentBody(BUCKET,row,recheck);
  const cap = Number(INBOUND_MAX_ATTACHMENT_BYTES);
  const { html,slots } = render(body.html,JSON.parse(row.files),Number.isSafeInteger(cap) && cap>0 ? Math.min(limit,cap) : limit);
  const heads = () => Promise.all(slots.map(async f => fileVersion(f,await BUCKET.head(f.r2_key).catch(unavailable) ?? stale())));
  const versions = await heads();
  const revision = hash(['inline-v1',source,body.version,html,slots.map(f=>f.id),versions]);
  if (pin && pin.revision!==revision) stale();
  await body.check();
  await recheck();
  const headers = {
    'cache-control':'private, no-store','content-security-policy':"default-src 'none'; sandbox",
    'cross-origin-resource-policy':'same-origin','referrer-policy':'no-referrer','x-content-type-options':'nosniff'
  };
  if (!pin) {
    return apiSuccess(event,{
      version:1,ownerUserId:session.userId,entityKind:target.entityKind,id:target.id,folder,status:'active',
      addressId:target.addressId,domainId:target.domainId,envelopeRecipient:target.envelopeRecipient,
      archivedAt:row.archivedAt,sentAt:row.sentAt,revision,expiresAt,html,
      slots:slots.map((f,index)=>({ index,slotId:slotId(index,revision),attachmentId:f.id,
        contentType:f.content_type,size:f.size,sha256:f.sha256 }))
    },{headers});
  }
  const file=slots[pin.index];
  if (!file) stale();
  const bytes=await verified(BUCKET,file.r2_key,file.size,file.sha256!,o=>fileVersion(file,o),versions[pin.index]);
  const { width,height }=inlineDimensions(file.content_type,bytes);
  if ((await heads()).some((v,i)=>v!==versions[i])) stale();
  await body.check();
  await recheck();
  return new Response(bytes,{headers:{ ...headers,'content-type':file.content_type,'content-length':String(file.size),
    'content-digest':`sha-256=:${Buffer.from(file.sha256!,'hex').toString('base64')}:`,etag:`"${file.sha256}"`,
    'x-inline-revision':revision,'x-inline-index':String(pin.index),
    'x-inline-width':String(width),'x-inline-height':String(height)
  }});
}
