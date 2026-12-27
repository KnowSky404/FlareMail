import { createHash } from 'node:crypto';
import { normalizeMessageId, type MailAddress } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import type { CompositionRow } from '$lib/server/db/composition';
import type { Actor } from '$lib/server/db/organization';
import { canonicalCoordinates, plainText } from './collection-detail';
import { compositionHead, loadComposition, parseComposition } from './composition';
import { composeLocal, conflict, digest, invalid } from './composition-fields';

type Mode = 'replyAll' | 'forward';
type Reviewed = { ownerUserId: string; target: CollectionTarget; revision: string; mode: Mode; includeText: boolean };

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

// Preview tolerates malformed legacy chains by dropping invalid tokens. A
// durable reply may only adopt a complete, unambiguous chain of message IDs.
function verifyThread(row: CompositionRow) {
  if (!row.parent && (row.refs || row.inReplyTo)) conflict();
  for (const [i,raw] of [row.parent,row.inReplyTo,row.refs].entries()) {
    if (raw === null || raw === '') continue;
    // The preview parser ignores bare IDs whenever a bracketed ID is
    // present. Reject mixed fields and check ASCII before case folding.
    if (/[^\x20-\x7e]/u.test(raw)) conflict();
    const ids = raw.split(/ +/u);
    if (i===0 && ids.length!==1) conflict();
    const bracketed = raw.startsWith('<');
    for (const token of ids) {
      const normalized = normalizeMessageId(token);
      if (!normalized || token.toLowerCase()!==(bracketed ? '<'+normalized+'>' : normalized)
        || !/^[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(normalized)) conflict();
    }
  }
}

export function candidateCommand(a: Actor,bytes: Uint8Array) {
  if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
  const { input,t } = parseComposition(a,bytes,['operationId','revision','mode','includeText','candidateDigest','attachments']);
  const { operationId,revision,mode,includeText,attachments,candidateDigest: approved } = input;
  if (typeof operationId !== 'string' || t.entityKind === 'draft' || !digest(revision) || !digest(approved)
    || (mode!=='forward' && mode!=='replyAll') || typeof includeText!=='boolean' || (mode==='forward' && !includeText)
    || !Array.isArray(attachments) || attachments.length) invalid();
  const reviewed: Reviewed = { ownerUserId: a.userId,target: t,revision,mode,includeText };
  return { operationId,resolve: async (env: CloudflareEnv) => {
    const { row,revision: current,recheck } = await loadComposition(env,a,t);
    if (current!==revision || row.archivedAt!==null) conflict();
    const reply = mode==='replyAll';
    if (reply) verifyThread(row);
    const object = canonicalCoordinates(row);
    const version = async () => object ? (await compositionHead(env,object.key,object.size,object.sha)).version : null;
    const before = await version();
    const quote = includeText ? await plainText(env,row) : null;
    const draft = composeLocal(row,reply,quote);
    if (candidateDigest(reviewed,draft)!==approved || utf8ByteLength(draft.body)>1024*1024
      || /[\0\p{Cs}]/u.test(draft.body) || utf8ByteLength((draft.inReplyTo ?? '')+(draft.references ?? ''))>8192) conflict();
    const checkVersion = async () => { if (await version()!==before) conflict(); };
    await checkVersion();
    await recheck();
    return { draft,source: { row,inReplyTo: draft.inReplyTo,references: draft.references },checkVersion };
  } };
}
