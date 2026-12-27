import type { MailMessage, MessagePatch } from '$lib/domain/mail';
import type { MessageDelta } from './mailbox-controller';

type Flags = Pick<MailMessage, 'read' | 'starred'>;
type FlagKey = keyof Flags;
const keys: FlagKey[] = ['read', 'starred'];

/** Serializes writes per message; reconciles only fields whose intent is current. */
export class MessageFlagsController {
  private epoch = 0;
  private revision = 0;
  private readonly queues = new Map<string, Promise<boolean>>();
  private readonly states = new Map<string, { confirmed: Flags; versions: Partial<Record<FlagKey, number>>; pending: MessagePatch }>();

  constructor(private readonly callbacks: {
    onPatch: (id: string, patch: MessagePatch) => void;
    onConfirmed: (result: MessageDelta, metricsCurrent: boolean) => void;
    onError: (error: unknown) => void;
    onSettled?: () => void;
  }) {}

  get busy() { return this.queues.size > 0; }

  overlay(message: MailMessage): MailMessage {
    return { ...message, ...this.states.get(message.id)?.pending };
  }

  update(message: MailMessage, patch: MessagePatch, send: () => Promise<MessageDelta>, canSend?: () => boolean): Promise<boolean> {
    const epoch = this.epoch;
    const revision = ++this.revision;
    const prior = this.queues.get(message.id);
    const state = this.states.get(message.id) ?? { confirmed: { read: message.read, starred: message.starred }, versions: {}, pending: {} };
    if (!prior) state.confirmed = { read: message.read, starred: message.starred };
    for (const key of keys) if (patch[key] !== undefined) { state.versions[key] = revision; state.pending[key] = patch[key]; }
    this.states.set(message.id, state);
    this.callbacks.onPatch(message.id, patch);
    const currentFields = (flags: Flags) => Object.fromEntries(keys.filter((key) => patch[key] !== undefined && state.versions[key] === revision).map((key) => [key, flags[key]]));
    let operation!: Promise<boolean>;
    operation = (async () => {
      await prior;
      if (epoch !== this.epoch) return false;
      try {
        // Automatic reads are scoped to an explicit opening, unlike manual flag writes.
        // Recheck after older queued writes settle and before any request leaves.
        if (canSend && !canSend()) {
          this.callbacks.onPatch(message.id, currentFields(state.confirmed));
          return false;
        }
        const result = await send();
        if (epoch !== this.epoch) return false;
        state.confirmed = { read: result.message.read, starred: result.message.starred };
        this.callbacks.onPatch(message.id, currentFields(state.confirmed));
        this.callbacks.onConfirmed(result, revision === this.revision);
        return true;
      } catch (error) {
        if (epoch === this.epoch) {
          this.callbacks.onPatch(message.id, currentFields(state.confirmed));
          this.callbacks.onError(error);
        }
        return false;
      } finally {
        if (epoch === this.epoch) for (const key of keys) if (state.versions[key] === revision) delete state.pending[key];
        if (epoch === this.epoch && this.queues.get(message.id) === operation) {
          this.queues.delete(message.id);
          this.callbacks.onSettled?.();
        }
      }
    })();
    this.queues.set(message.id, operation);
    return operation;
  }

  reset() {
    this.epoch++;
    this.revision++;
    this.queues.clear();
    this.states.clear();
  }

  async flush() { await Promise.all(this.queues.values()); }
}

type ReaderMessage = Pick<MailMessage, 'id' | 'source' | 'folder' | 'read'>;
type ReaderOpening = { id: string; generation: number; scope: string; source?: MailMessage['source']; folder?: MailMessage['folder']; link?: boolean };
type ReadContext = {
  generation: number;
  scope: string;
  selectedId: string | null;
  urlId?: string | null;
  message: ReaderMessage | null;
  eligible: boolean;
  foreground: boolean;
};
type ReadClaim = ReaderOpening & { consumed: boolean; suppressed: boolean };

/** Only an explicit opening may authorize one automatic read, not a visible preview. */
export class ReadActivationController {
  private opening: ReadClaim | null = null;

  open(intent: ReaderOpening) {
    const previous = this.opening;
    if (previous && previous.id === intent.id && previous.generation === intent.generation && previous.scope === intent.scope &&
        (!intent.source || !previous.source || previous.source === intent.source && previous.folder === intent.folder)) return;
    this.opening = { ...intent, consumed: false, suppressed: false };
  }

  /** Retire an unconfirmed or queued opening without making a repeated click a new opening. */
  suppress(id?: string) {
    if (this.opening && (!id || this.opening.id === id)) {
      this.opening.consumed = true;
      this.opening.suppressed = true;
    }
  }

  observe(context: ReadContext): ReadClaim | null {
    const opening = this.opening;
    if (!opening) return null;
    if (opening.generation !== context.generation || opening.scope !== context.scope) {
      this.reset();
      return null;
    }
    // A direct link can be awaiting its independent detail request. Never
    // mistake the current default or another visible row for that target.
    if (context.selectedId !== opening.id) {
      if (context.urlId === opening.id && (!opening.consumed && opening.link || context.selectedId === null)) return null;
      this.reset();
      return null;
    }
    const message = context.message;
    if (!message || message.id !== opening.id) return null;
    if (opening.source !== undefined && (opening.source !== message.source || opening.folder !== message.folder)) {
      this.reset();
      return null;
    }
    opening.source = message.source;
    opening.folder = message.folder;
    if (opening.consumed || !context.eligible || !context.foreground) return null;
    // Consume even if already read: a later manual unread or refresh is not an opening.
    opening.consumed = true;
    return message.folder === 'inbox' && !message.read ? opening : null;
  }

  isCurrent(claim: ReadClaim, context: ReadContext): boolean {
    return this.opening === claim && !claim.suppressed && claim.consumed &&
      claim.generation === context.generation && claim.scope === context.scope &&
      context.selectedId === claim.id && context.message?.id === claim.id &&
      context.message.source === claim.source && context.message.folder === claim.folder &&
      context.eligible && context.foreground;
  }

  reset() { this.opening = null; }
}


/** Same-document standalone return is a resume, not a new mail opening.
 * The marker is never persisted, never sent, and consumed by the destination once.
 */
type ReaderReturn = { href: string; account: string; id: string };
let pendingReaderReturn: ReaderReturn | null = null;
export function beginReaderReturn(returning: ReaderReturn) {
  pendingReaderReturn = returning;
  return () => { if (pendingReaderReturn === returning) pendingReaderReturn = null; };
}
export function takeReaderReturn(href: string, account: string, id: string | null): 'none' | 'resume' | 'mismatch' {
  const returning = pendingReaderReturn;
  pendingReaderReturn = null;
  if (!returning) return 'none';
  return returning.href === href && returning.account === account && returning.id === id ? 'resume' : 'mismatch';
}
