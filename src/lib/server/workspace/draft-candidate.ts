import { createHash } from 'node:crypto';
import type { MailAddress } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import type { Actor } from '$lib/server/db/organization';
import { canonicalCoordinates, plainText } from './collection-detail';
import { compositionHead, loadComposition, parseComposition } from './composition';
import { composeLocal, conflict, digest, invalid, sourceMode, verifyThread, type SourceMode } from './composition-fields';

type Reviewed = { ownerUserId: string; target: CollectionTarget; revision: string; mode: SourceMode; includeText: boolean };

// Fixed order and UTF-8 octet counts. No dependency on JSON key ordering,
// escaping, Unicode normalization or platform-specific string lengths.
export function candidateDigest(input: Reviewed,draft: ReturnType<typeof composeLocal>) {
  const { target: t } = input;
  const { from } = draft;
  const hash = createHash('sha256');
  const list = (items: MailAddress[]) => [String(items.length),...items.flatMap(v => [v.name,v.email])];
  for (const value of ['flaremail-candidate-v1',input.ownerUserId,t.entityKind,t.id,t.folder,t.addressId,t.domainId,
    input.revision,input.mode,input.includeText ? '1' : '0',from.addressId,from.domainId,from.name,from.email,
    from.canSend ? '1' : '0',from.canReceive ? '1' : '0',...list(draft.to),...list(draft.cc),
    draft.subject,draft.body,draft.inReplyTo,draft.references,'0']) {
    if (value === null) hash.update('-:');
    else hash.update(String(utf8ByteLength(value))+':').update(value);
  }
  return hash.digest('hex');
}

export function candidateCommand(a: Actor,bytes: Uint8Array) {
  if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
  const { input,t } = parseComposition(a,bytes,['operationId','revision','mode','includeText','candidateDigest','attachments']);
  const { operationId,revision,mode,includeText,attachments,candidateDigest: approved } = input;
  if (typeof operationId !== 'string' || t.entityKind === 'draft' || !digest(revision) || !digest(approved)
    || !sourceMode(mode) || (mode==='reply' && (t.entityKind!=='inbound' || t.folder!=='inbox')) || typeof includeText!=='boolean' || (mode==='forward' && !includeText)
    || !Array.isArray(attachments) || attachments.length) invalid();
  const reviewed: Reviewed = { ownerUserId: a.userId,target: t,revision,mode,includeText };
  return { operationId,resolve: async (env: CloudflareEnv) => {
    const { row,revision: current,recheck } = await loadComposition(env,a,t);
    if (current!==revision || row.archivedAt!==null) conflict();
    if (mode!=='forward') verifyThread(row);
    const object = canonicalCoordinates(row);
    const version = async () => object ? (await compositionHead(env,object.key,object.size,object.sha)).version : null;
    const before = await version();
    const quote = includeText ? await plainText(env,row) : null;
    const draft = composeLocal(row,mode,quote);
    if (candidateDigest(reviewed,draft)!==approved || utf8ByteLength(draft.body)>1024*1024
      || /[\0\p{Cs}]/u.test(draft.body) || utf8ByteLength((draft.inReplyTo ?? '')+(draft.references ?? ''))>8192) conflict();
    const checkVersion = async () => { if (await version()!==before) conflict(); };
    await checkVersion();
    await recheck();
    return { draft,source: { row,inReplyTo: draft.inReplyTo,references: draft.references },checkVersion };
  } };
}
