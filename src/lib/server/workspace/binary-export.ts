import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { isValidMailboxEmail } from '$lib/domain/mail/addresses';
import { hashSessionToken } from '$lib/server/auth/token';
import { binaryExportRow } from '$lib/server/db/binary-export';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { ApiError, requirePathParam } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { checkRow, objectVersion, readVerified, verifiedDownload, type FileRow } from './attachment-export';
import { cursorTimestamp } from './mailbox-query';

const idPattern = /^[A-Za-z0-9:._-]{1,256}$/u;
const identity = /^[A-Za-z0-9:._-]{1,128}$/u;
const fingerprint = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

function invalid(): never {
  throw new ApiError(400,'INVALID_ATTACHMENT_SCOPE','附件导出范围或版本参数无效。');
}
function missing(): never {
  throw new ApiError(404,'EXPORT_NOT_FOUND','找不到对应的文件。');
}
function conflict(): never {
  throw new ApiError(409,'ATTACHMENT_EXPORT_CONFLICT','附件版本已更改或无法验证，请重新检查。');
}
function unavailable(): never {
  throw new ApiError(503,'EXPORT_STORAGE_UNAVAILABLE','文件存储服务暂不可用。',undefined,undefined,false);
}
function unsupported(): never {
  throw new ApiError(415,'UNSUPPORTED_ATTACHMENT','此附件不支持导出。');
}

function selection(event: RequestEvent,owner: string) {
  const id = requirePathParam(event,'id'), fileId = requirePathParam(event,'attachmentId');
  const q = event.url.searchParams, h = event.request.headers;
  const kind = q.get('entityKind'), folder = q.get('folder'), mode = q.get('mode');
  const addressId = q.get('addressId'), domainId = q.get('domainId');
  if (event.request.method!=='GET' || q.size!==6 || !idPattern.test(id) || !idPattern.test(fileId)
    || !addressId || !identity.test(addressId) || !domainId || !identity.test(domainId)
    || ['range','if-range','if-match','if-none-match','if-modified-since','if-unmodified-since',
      'x-inbox-revision','x-search-proof','x-flaremail-sha256','x-trash-revision','x-draft-request-sha256',
      'x-composition-operation-id','x-composition-request-sha256'].some(k => h.has(k))) invalid();
  if (!q.has('ownerUserId')) invalid();
  if (q.get('ownerUserId')!==owner) missing();
  let target: CollectionTarget;
  if (kind==='inbound' && folder==='inbox' && id.startsWith('email:') && id.length>6 && !/^email:/iu.test(id.slice(6))) {
    target = { entityKind: kind,folder,id,addressId,domainId };
  } else if (kind==='message' && folder==='sent' && !/^email:/iu.test(id)) {
    target = { entityKind: kind,folder,id,addressId,domainId };
  } else invalid();
  const pin = h.get('x-attachment-revision'), digest = h.get('x-attachment-sha256');
  if (mode==='metadata') {
    if (pin!==null || digest!==null) invalid();
  } else if (mode!=='download' || !pin || !/^v4\.[0-9a-f]{64}$/u.test(pin) ||
    !digest || !/^[0-9a-f]{64}$/u.test(digest)) invalid();
  return { target,fileId,pin,digest };
}

const types = new Map([
  ['pdf','application/pdf'],['jpg','image/jpeg'],['jpeg','image/jpeg'],
  ['png','image/png'],['gif','image/gif'],['webp','image/webp']
]);

export function ordinaryFileType(filename: string, contentType: string) {
  const parts = filename.split('.');
  return !(parts.length!==2 || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _()-]*$/u.test(parts[0]!)
    || parts[0]!.endsWith(' ') || /^(?:con|prn|aux|nul|com\d|lpt\d)$/iu.test(parts[0]!)
    || !/^[a-zA-Z]+$/u.test(parts[1]!) || types.get(parts[1]!.toLowerCase())!==contentType);
}

function ordinary(row: FileRow) {
  const sha256 = checkRow(row);
  if (!ordinaryFileType(row.filename,row.content_type)) unsupported();
  if (row.relation_type==='inbound' && !row.r2_key.endsWith('/'+encodeURIComponent(row.filename))) conflict();
  return sha256;
}

// Reject obvious type substitutions. These checks do not establish that the
// file is safe to render. A zero-byte attachment has no signature to inspect.
export function checkSignature(mime: string,bytes: Uint8Array) {
  if (!bytes.length) return;
  const starts = (...prefix: number[]) => prefix.every((n,i) => bytes[i]===n);
  if (mime==='image/png' && starts(137,80,78,71,13,10,26,10)) return;
  if (mime==='image/jpeg' && starts(255,216,255)) return;
  const prefix = String.fromCharCode(...bytes.subarray(0,12));
  if (mime==='application/pdf' && prefix.startsWith('%PDF-')) return;
  if (mime==='image/gif' && /^GIF8[79]a/u.test(prefix)) return;
  if (mime==='image/webp' && prefix.startsWith('RIFF') && prefix.slice(8)==='WEBP') return;
  unsupported();
}

function checkedVersion(row: FileRow,object: R2Object) {
  const version = objectVersion(row,object);
  const meta = object.customMetadata;
  if (!object.checksums?.sha256 || object.httpMetadata?.contentType!==row.content_type
    || object.httpMetadata.contentEncoding || meta?.attachmentId!==row.id) conflict();
  if (row.relation_type==='inbound') {
    if (meta.messageId!==row.message_id || meta.sha256!==row.sha256 || meta.lifecycle!==undefined) conflict();
  } else if (meta.lifecycle!=='draft') conflict();
  return version;
}

export async function binaryExport(event: RequestEvent) {
  const session = await requireWorkspaceMailboxSession(event);
  const { target,fileId,pin,digest } = selection(event,session.userId);
  const token = event.locals.workspaceSessionToken;
  if (!token || !session.id) throw new ApiError(401,'AUTHENTICATION_REQUIRED','请先登录工作台。');
  const actor = { ...session,tokenHash: await hashSessionToken(token) };
  const { DB,BUCKET,INBOUND_MAX_ATTACHMENT_BYTES } = getRequestEnv(event)!;
  if (!BUCKET) unavailable();

  const observe = async () => {
    const row = await binaryExportRow(DB,actor,target,fileId).catch(unavailable);
    if (!row) missing();
    if (!isValidMailboxEmail(row.addressEmail) || row.addressEmail.trim()!==row.addressEmail) conflict();
    try { cursorTimestamp(row.sentAt); } catch { conflict(); }
    const sha256 = ordinary(row);
    const cap = Number(INBOUND_MAX_ATTACHMENT_BYTES);
    if (row.relation_type==='inbound' && Number.isSafeInteger(cap) && cap>0 && row.size>cap) {
      throw new ApiError(413,'EXPORT_TOO_LARGE','文件超过可安全校验的大小限制。');
    }
    const scopeRevision = fingerprint(['scope-v4',session.userId,target,row.addressEmail,row.sentAt,
      row.mail_created,row.revision,row.body_object_id,row.observation]);
    const fileRevision = fingerprint(['file-v4',scopeRevision,row.id,row.message_id,row.relation_type,
      row.created_at,row.updated_at,row.filename,row.content_type,row.size,sha256,row.r2_key]);
    return { row,scopeRevision,fileRevision,sha256 };
  };
  const { row,scopeRevision,fileRevision,sha256 } = await observe();
  if (digest!==null && digest!==sha256) conflict();
  const head = async () => {
    const object = await BUCKET.head(row.r2_key).catch(unavailable);
    if (!object) missing();
    return checkedVersion(row,object);
  };
  const version = await head();
  const exportRevision = 'v4.'+fingerprint(['export-v4',fileRevision,version]);
  if (pin!==null && pin!==exportRevision) conflict();
  if ((await observe()).fileRevision!==fileRevision) conflict();
  if (pin===null) {
    return { version: 4,ownerUserId: session.userId,...target,status: 'active',addressEmail: row.addressEmail,
      sentAt: row.sentAt,scopeRevision,attachmentId: fileId,filename: row.filename,contentType: row.content_type,
      size: row.size,sha256,inline: false,contentId: null,disposition: 'attachment',state: 'ready',exportRevision };
  }
  const object = await BUCKET.get(row.r2_key).catch(unavailable);
  if (!object) missing();
  try {
    if (checkedVersion(row,object)!==version) conflict();
  } catch (error) {
    await object.body.cancel().catch(() => {});
    throw error;
  }
  const bytes = await readVerified(object,row.size,sha256);
  checkSignature(row.content_type,bytes);
  if (await head()!==version || (await observe()).fileRevision!==fileRevision) conflict();
  return verifiedDownload(bytes,row.filename,sha256,exportRevision);
}
