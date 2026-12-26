# Typed Trash restore v1

## Four source batches in dependency order

1. Establish typed Trash selection, read-only detail, one-item restore CAS and durable confirmation. This is the only implementation in this change.
2. Use typed versions for active collection detail. Recheck actual archive, star, label or search membership on read. Opening a collection must not mark mail read.
3. Use canonical label IDs and versions for rename/delete and bounded typed selections for organization. Require atomic results or explicit per-item outcomes.
4. Extend drafts with explicit field patches, attachment versions, verified own aliases, reply-all and forward composition. Never expose hidden Bcc or send during acceptance.

Each backend contract precedes its native consumer and independent review. Only synthetic local validation is in scope. Hosted PRE, production, external providers, live migrations and release approval remain separate.

## Decision and acceptance

The Web ID route cannot distinguish a draft from a sent message of the same ID. A deletion timestamp can repeat within a millisecond. Schema 0046 adds a per-row random generation on entry to and exit from Trash, including existing deletions, and an independent bounded receipt ledger. No rewrite of bodies or address data. Older supported schemas retain Web access and refuse v1.

Use one SQL projection for eligible list, version-pinned detail and final compare-and-set. Bind current session, singleton owner, exact type and canonical ID, managed enabled recipient or sender, domain, original underlying folder and archive state, deletion generation and current row version. Reject quarantine, historical unmapped identities and stale selections. Return only confirmation metadata. No implicit read, R2 access, cleanup, delivery change, send or delete during restore.

Only clear the selected deletion and advance version metadata. Preserve read/star, archive, labels, body, attachments and delivery. The unique operation and guarded change must commit together or roll back. A receipt proves the historical effect only. Missing confirmation after interruption is unknown. Never replay automatically. Reject expired IDs even after pruning.

Narrow legacy race guards must fence delayed soft delete and purge against restore and re-delete, scope related data by type, and reject ambiguous untyped targets. Test same-ID triples, equal-clock ABA, session/owner/identity changes, stale detail, lost response, duplicate/conflicting requests, rollback, Web and local Worker entry points. See docs/API.md for the native wire contract.
