# P0-4 · Active draft edits and attachment references

R3, source only, after P0-1 pagination, P0-2 typed reads and P0-3 exports.
Owner deferred PRE for these four batches until integrated source acceptance.
No schema, send, reply, forward, authentication, Access policy or deployment changes.

## Acceptance

- Use the existing draft table and session Owner. Typed detail and update require
  `entityKind=draft&folder=drafts`. Reject incomplete, duplicated and unrelated
  scope. A draft has no archive state. Missing, foreign and trashed rows return
  the same 404. Trash reading stays on the separate read-only body path.
- Compare the observed update time, opaque body ID (explicit null for inline)
  and attachment revision together with active ownership inside the write
  transaction. A stale edit, confirmed overwrite or replay cannot win. Trash
  and restore invalidate old versions even within one clock tick.
- Keep Web creation, save-as-copy, explicit conflict resolution and legacy
  projection preservation. No arbitrary ID upsert. A copy never inherits file
  references. A write must never promote a list projection into a full body.
- Commit pointer metadata, lifecycle changes and attachment snapshot together.
  Stage unique R2 keys first. Never delete possibly committed bytes on lost
  acknowledgements. Return a v1 active receipt and allow a fresh GET by ID.
  Unknown results require reconciliation. No durable command history or
  exactly-once create guarantee.
- Fence upload reservation and completion, rename, cancellation and removal.
  Verify unchanged owner, draft, active state and revision across R2 awaits.
  Distinguish temporary upload lifecycle from committed attachment revisions.
- Exercise malformed requests, same-ID and foreign ownership, stale versions,
  competing clients, ABA, unknown outcomes, atomic rollback, legacy Web and
  actual local Worker/D1/R2. Require independent code and security review.
  Revert the source commit as a unit if needed. Preserve stored objects and
  reconcile uncertain writes before retries.

## Manual saves in a live editor

Freeze the submitted input before asynchronous work. A successful save may
close only the originating editor with no newer edits. If editing continued,
keep the latest text and recipient input and advance only the saved baseline,
draft ID, body revision, attachment set and timestamp from that submission.
A copy gets its own ID and no inherited attachments. Overwrite still uses
the confirmed server version. Suppress duplicate submissions and pause on
uncertain outcomes. Ignore delayed responses after editor replacement.
Verify with a gated local POST response, including a later save to the same
ID, copy, overwrite and discard followed by another editor.
