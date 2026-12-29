import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { MAIL_LIMITS, serializeAddressJson, serializeAddressList } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { prepareBodyObject, projectBody } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { commitCreation, createSenders, creationReceipt, hasCreateStorage, reserveCreation, type Original, type Sender } from '$lib/server/db/draft-create';
import { candidateCommand } from './draft-candidate';
import { creationMode,type CreationLineage } from '$lib/server/db/draft-lineage';
import { draftGuardFailed } from '$lib/server/db/drafts';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { checkCompositionBody, compositionScope, expiry, unknown, uploadCompositionBody } from './composition';
import { address, addresses, conflict, decode, digest, exact, identifier, invalid, validRecipients } from './composition-fields';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

export async function createScope(event: RequestEvent,lookup = false) {
  const scope = await compositionScope(event);
  if (event.url.search || (!lookup && (event.request.headers.has('x-composition-operation-id')
    || event.request.headers.has('x-composition-request-sha256')))) invalid();
  if (!await hasCreateStorage(scope.env.DB)) {
    throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持新建草稿。',undefined,undefined,false);
  }
  return scope;
}

function choice(s: Sender) {
  if (!identifier(s.addressId) || !identifier(s.domainId) ||
    address({ name: s.name,email: s.email }).email !== s.email) conflict();
  return { addressId: s.addressId,domainId: s.domainId,name: s.name,email: s.email,revision: sha(s.snapshot) };
}

async function senders(db: D1Database,a: Actor) {
  const rows = await createSenders(db,a).catch(unknown);
  if (!rows.success || !rows.results.length) conflict();
  return rows.results;
}

export async function listCreateSenders(db: D1Database,a: Actor) {
  return { version: 1,ownerUserId: a.userId,senders: (await senders(db,a)).map(choice) };
}

async function proof(db: D1Database,a: Actor,operation: string,sum: string) {
  const receipt = await creationReceipt(db,a,operation).catch(unknown);
  if (!receipt) return null;
  if (receipt.requestSha256 !== sum) conflict();
  return { version: 1,action: 'create',outcome: 'committed',ownerUserId: a.userId,
    entityKind: 'draft',folder: 'drafts',attachmentRevision: 0,...receipt };
}

export async function lookupCreation(db: D1Database,a: Actor,headers: Headers) {
  const operation = headers.get('x-composition-operation-id'),sum = headers.get('x-composition-request-sha256');
  if (!operation || !digest(sum)) invalid();
  expiry(operation);
  const receipt = await proof(db,a,operation,sum);
  if (!receipt) throw new ApiError(404,'COMPOSITION_UNCONFIRMED','没有可确认的草稿回执。');
  return receipt;
}

function parse(a: Actor,bytes: Uint8Array) {
  let input;
  try { input = decode(new TextDecoder('utf-8',{ fatal: true,ignoreBOM: true }).decode(bytes)); }
  catch { invalid(); }
  if (!exact(input,['ownerUserId','operationId','from','to','cc','bcc','subject','body'])
    || input.ownerUserId !== a.userId || typeof input.operationId !== 'string') invalid();
  const { from,subject,body,operationId } = input;
  if (!exact(from,['addressId','domainId','name','email','revision']) || !identifier(from.addressId)
    || !identifier(from.domainId) || !digest(from.revision) || typeof from.name !== 'string' || typeof from.email !== 'string'
    || typeof subject !== 'string' || /[\p{Cc}\p{Cs}]/u.test(subject) || utf8ByteLength(subject)>MAIL_LIMITS.subject
    || typeof body !== 'string' || /[\0\p{Cs}]/u.test(body) || utf8ByteLength(body)>1024*1024) invalid();
  address({ name: from.name,email: from.email });
  return { from,operationId,subject,body,recipients: recipientFields(from.name,from.email,input) };
}

function recipientFields(name: string,email: string,input: Record<string,unknown>) {
  const to = addresses(input.to),cc = addresses(input.cc),bcc = addresses(input.bcc);
  validRecipients(to,cc,bcc);
  const recipients = { toEmail: to[0]?.email ?? '',cc: serializeAddressList(cc),toJson: serializeAddressJson(to),
    ccJson: serializeAddressJson(cc),bccJson: serializeAddressJson(bcc) };
  if (utf8ByteLength(Object.values(recipients).join('')+name+email+'[]')>16384) invalid();
  return recipients;
}

export async function createDraft(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  const { from,operationId,subject,body,recipients } = parse(a,bytes);
  return persistCreation(env,a,bytes,operationId,async () => {
    const sender = (await senders(env.DB,a)).find(s => s.addressId === from.addressId);
    if (!sender || sender.domainId !== from.domainId || sender.email !== from.email ||
      sender.name !== from.name || choice(sender).revision !== from.revision) conflict();
    return { sender,subject,body,recipients,lineage:{kind:'manual'} };
  });
}

export async function createFromSource(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  const { operationId,resolve } = candidateCommand(a,bytes);
  return persistCreation(env,a,bytes,operationId,async () => {
    const { draft,source,lineage,checkVersion } = await resolve(env);
    const { from,subject,body } = draft;
    const sender = (await senders(env.DB,a)).find(s => s.addressId === from.addressId);
    if (!sender || sender.domainId !== from.domainId || sender.email !== from.email || sender.name !== from.name) conflict();
    const recipients = recipientFields(sender.name,sender.email,{ to: draft.to,cc: draft.cc,bcc: [] });
    return { sender,subject,body,recipients,source,lineage,checkVersion };
  });
}

type Prepared = { sender: Sender; subject: string; body: string; recipients: ReturnType<typeof recipientFields>;
  lineage:CreationLineage; source?: Original; checkVersion?: () => Promise<void> };

async function persistCreation(env: CloudflareEnv,a: Actor,bytes: Uint8Array,operationId: string,prepare: () => Promise<Prepared>) {
  const expiresAt = expiry(operationId),requestSha256 = sha(bytes);
  const lookup = () => proof(env.DB,a,operationId,requestSha256);
  const prior = await lookup();
  if (prior) return prior;
  const mode=await creationMode(env.DB).catch(unknown);
  if(!mode)throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持可靠的新建草稿。',undefined,undefined,false);
  try {
    const { sender,subject,body,recipients,source,lineage,checkVersion } = await prepare();
    const id = crypto.randomUUID();
    const edit = { operationId,requestSha256,expiresAt,time: new Date().toISOString(),
      cleanup: new Date(Date.now()+86400000).toISOString() };
    const staged = await prepareBodyObject('draft',id,body,'',{ canonicalBytes: 2*1024*1024 }).catch(invalid);
    if (staged) {
      if (!env.BUCKET) unknown();
      const result = await reserveCreation(env.DB,a,sender,edit,id,staged,mode,source).catch(unknown);
      if (!result?.success || !result.meta) unknown();
      if (result.meta.changes !== 1) conflict();
      const version = await uploadCompositionBody(env,staged,body);
      await checkCompositionBody(env,staged,version);
    }
    await checkVersion?.();
    // The losing reservation remains pending. Even after a transport error
    // only the database knows whether activation and the receipt committed.
    await commitCreation(env.DB,a,sender,edit,{ ...recipients,id,subject,
      body: staged ? projectBody(body).textBody : body },staged,mode,lineage,source);
  } catch (error) {
    const winner = await lookup();
    if (winner) return winner;
    if (error instanceof ApiError) throw error;
    if (draftGuardFailed(error)) conflict();
    unknown();
  }
  return await lookup() ?? unknown();
}
