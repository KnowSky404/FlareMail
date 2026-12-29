import { createHash } from 'node:crypto';
import type { MailAddress } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import type { Actor } from '$lib/server/db/organization';
import type { CreationLineage } from '$lib/server/db/draft-lineage';
import { canonicalCoordinates, plainText } from './collection-detail';
import { compositionHead, loadComposition, parseComposition } from './composition';
import { composeLocal, conflict, digest, invalid, sourceMode, verifyThread, type SourceMode } from './composition-fields';
import { verifyHistoricalReply } from './historical-reply';

type Reviewed = { ownerUserId: string; target: CollectionTarget; revision: string; mode: SourceMode; includeText: boolean; historicalProof?: string };

// Fixed order and UTF-8 octet counts. No dependency on JSON key ordering,
// escaping, Unicode normalization or platform-specific string lengths.
export function candidateDigest(input: Reviewed,draft: ReturnType<typeof composeLocal>) {
  const { target: t } = input;
  const { from } = draft;
  const hash = createHash('sha256');
  const list = (items: MailAddress[]) => [String(items.length),...items.flatMap(v => [v.name,v.email])];
  for (const value of [input.historicalProof ? 'flaremail-candidate-historical-v1' : 'flaremail-candidate-v1',input.ownerUserId,t.entityKind,t.id,t.folder,t.addressId,t.domainId,
    input.revision,input.mode,input.includeText ? '1' : '0',from.addressId,from.domainId,from.name,from.email,
    from.canSend ? '1' : '0',from.canReceive ? '1' : '0',...list(draft.to),...list(draft.cc),
    draft.subject,draft.body,draft.inReplyTo,draft.references,'0',...(input.historicalProof ? [input.historicalProof] : [])]) {
    if (value === null) hash.update('-:');
    else hash.update(String(utf8ByteLength(value))+':').update(value);
  }
  return hash.digest('hex');
}

export function candidateCommand(a: Actor,bytes: Uint8Array) {
  if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
  const { input,t } = parseComposition(a,bytes,['operationId','revision','mode','includeText','candidateDigest','attachments'],['historicalProof']);
  const { operationId,revision,mode,includeText,attachments,candidateDigest: approved,historicalProof } = input;
  if (typeof operationId !== 'string' || t.entityKind === 'draft' || !digest(revision) || !digest(approved)
    || !sourceMode(mode) || (mode==='reply' && (t.entityKind!=='inbound' || t.folder!=='inbox')) || typeof includeText!=='boolean' || (mode==='forward' && !includeText)
    || !Array.isArray(attachments) || attachments.length
    || ('historicalProof' in input && (mode!=='reply' || !digest(historicalProof)))) invalid();
  const reviewed: Reviewed = { ownerUserId: a.userId,target: t,revision,mode,includeText,...(digest(historicalProof) ? {historicalProof} : {}) };
  return { operationId,resolve: async (env: CloudflareEnv) => {
    const { row,revision: current,recheck } = await loadComposition(env,a,t);
    if (current!==revision || row.archivedAt!==null) conflict();
    if (mode!=='forward') verifyThread(row);
    const verified = digest(historicalProof) ? await verifyHistoricalReply(env,a,row,revision) : null;
    if (verified && verified.proof!==historicalProof) conflict();
    const object = canonicalCoordinates(row);
    const version = async () => object ? (await compositionHead(env,object.key,object.size,object.sha)).version : null;
    const before = await version();
    const quote = includeText ? await plainText(env,row) : null;
    const draft = composeLocal(verified?.verifiedRow ?? row,mode,quote);
    if (candidateDigest(reviewed,draft)!==approved || utf8ByteLength(draft.body)>1024*1024
      || /[\0\p{Cs}]/u.test(draft.body) || utf8ByteLength((draft.inReplyTo ?? '')+(draft.references ?? ''))>8192) conflict();
    const checkVersion = async () => { if (await version()!==before) conflict(); await verified?.checkVersion(); };
    await checkVersion();
    await recheck();
    // Commit to the exact typed origin already reviewed above, never raw
    // source coordinates, headers, recipients or body in the durable ledger.
    const lineage:CreationLineage={kind:mode,sourceTargetSha256:createHash('sha256').update(JSON.stringify([
      'flaremail-draft-lineage-source-v1',a.userId,t.entityKind,t.id,t.folder,t.addressId,t.domainId])).digest('hex'),
      sourceRevisionSha256:revision,candidateSha256:approved};
    return { draft,lineage,source: { row,inReplyTo: draft.inReplyTo,references: draft.references,...(verified ? {historical:verified.historical} : {}) },checkVersion };
  } };
}
