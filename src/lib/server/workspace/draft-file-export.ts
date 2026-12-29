import { Buffer } from 'node:buffer';
import { sanitizeFilename } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { hasCompositionStorage } from '$lib/server/db/composition';
import { hasFileStorage } from '$lib/server/db/draft-files';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { MAX_OUTBOUND_ATTACHMENT_BYTES as fileLimit, MAX_OUTBOUND_ATTACHMENT_COUNT as countLimit } from '$lib/server/outbound/gateway';
import { readVerified, verifiedDownload } from './attachment-export';
import { loadComposition, parseComposition } from './composition';
import { conflict, digest, exact, identifier, invalid } from './composition-fields';

const fileId = /^[A-Za-z0-9:._-]{1,256}$/u;
const pinFields = ['id','filename','contentType','size','sha256'];
function safeName(value: string) {
  return value===sanitizeFilename(value) && utf8ByteLength(value)<=255
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}
function safeMime(value: string) {
  return value.length<=127 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(value);
}

// Full UTF-8 name (at most 255 bytes) rather than truncating a percent escape.
// Generic ASCII fallback and RFC 8187 attr-char-safe extended filename.
function disposition(filename: string) {
  const ascii = filename.replace(/[^\x20-\x7e]/gu,'_');
  const encoded = encodeURIComponent(filename).replace(/['()*]/gu,c => '%'+c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function exportDraftFile(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  // TextDecoder normally strips a leading BOM; this exact JSON command does not.
  if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
  const { t,input } = parseComposition(a,bytes,['revision','expectedUpdatedAt','bodyRevision','attachmentRevision',
    'attachments','attachmentId']);
  const { revision,expectedUpdatedAt,bodyRevision,attachmentRevision,attachments,attachmentId } = input;
  if (t.entityKind!=='draft' || !digest(revision) || typeof expectedUpdatedAt!=='string'
    || (bodyRevision!==null && !identifier(bodyRevision)) || typeof attachmentRevision!=='number'
    || !Number.isSafeInteger(attachmentRevision) || attachmentRevision<0
    || typeof attachmentId!=='string' || !fileId.test(attachmentId)
    || !Array.isArray(attachments) || attachments.length>countLimit) invalid();
  for (const pin of attachments) {
    if (!exact(pin,pinFields) || typeof pin.id!=='string' || !fileId.test(pin.id)
      || typeof pin.filename!=='string' || !safeName(pin.filename) || typeof pin.contentType!=='string' || !safeMime(pin.contentType)
      || typeof pin.size!=='number' || !Number.isSafeInteger(pin.size) || pin.size<0 || pin.size>fileLimit || !digest(pin.sha256)) invalid();
  }
  if (new Set(attachments.map(pin => pin.id)).size!==attachments.length) invalid();
  if (!env.BUCKET) throw new ApiError(503,'EXPORT_STORAGE_UNAVAILABLE','文件存储服务暂不可用。');
  const source = await loadComposition(env,a,t);
  const { row,files,observed } = source;
  if (revision!==source.revision || row.updatedAt!==expectedUpdatedAt || row.bodyId!==bodyRevision
    || row.attachmentRevision!==attachmentRevision || files.length!==attachments.length) conflict();
  for (const [i,f] of files.entries()) {
    const pin = attachments[i];
    if (pin.id!==f.id || pin.filename!==f.filename || pin.contentType!==f.mime || pin.size!==f.size || pin.sha256!==f.sha256) conflict();
  }
  const index = files.findIndex(f => f.id===attachmentId);
  const file = files[index];
  if (!file) conflict();
  const version = observed[index+(row.bodyId ? 1 : 0)];
  if (!version) conflict();
  const bucket = env.BUCKET;
  const requireStorage = async () => {
    if (!await hasFileStorage(env.DB) || !await hasCompositionStorage(env.DB)) {
      throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持草稿附件导出。',undefined,undefined,false);
    }
  };
  const check = (object: R2Object) => {
    const meta = object.customMetadata;
    if (object.key!==file.key || object.version!==version || object.size!==file.size
      || !object.checksums?.sha256 || Buffer.from(object.checksums.sha256).toString('hex')!==file.sha256
      || meta?.attachmentId!==file.id || meta.lifecycle!=='draft' || (meta.messageId!==undefined && meta.messageId!==row.id)
      || (meta.sha256!==undefined && meta.sha256!==file.sha256)
      || object.httpMetadata?.contentType!==file.mime || object.httpMetadata.contentEncoding!==undefined) conflict();
  };
  // The row revision already pins the draft, its session, current managed sender,
  // generation, ordered references and R2 versions (including the body).
  // Recheck before and after bounded byte verification. No distributed lock.
  await source.recheck();
  const head = async () => {
    const object = await bucket.head(file.key).catch(conflict);
    if (!object) conflict();
    check(object);
  };
  await head();
  await requireStorage();
  const object = await bucket.get(file.key).catch(conflict);
  if (!object) conflict();
  try { check(object); }
  catch (error) {
    await object.body.cancel().catch(() => {});
    throw error;
  }
  const payload = await readVerified(object,file.size,file.sha256);
  await head();
  await requireStorage();
  await source.recheck();
  await requireStorage();
  const response = verifiedDownload(payload,file.filename,file.sha256,'d1.'+revision);
  response.headers.set('content-disposition',disposition(file.filename));
  response.headers.set('x-attachment-id',file.id);
  return response;
}
