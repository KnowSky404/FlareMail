# Existing draft attachment operations (C, R3)

One opt-in command adds one local file, changes one name or retires one
reference. Preserve all other fields, ordered references, legacy Web and
preview behavior. Exclude sending, source copying, forwarding, exports and
HTML drafts. See [wire contract](../API.md#draft-attachment-operations).

1. Require a current authenticated Owner and the exact composition selection
   including managed sender, active domain, generation, body pointer, draft
   time, attachment counter, ordered metadata and object versions. Refuse
   ambiguous keys, unsupported states, stale observations and unsafe names.
2. Bound actual input, count, individual and total size. Verify hash before
   reserving. Schema 50 adds a separate pending/committed ledger because a
   draft may have many file operations and an upload must claim its ID before
   object I/O. Reserve a fresh hidden delete_pending reference and capture
   the new generation in that same guarded transaction. Never authorize from
   a later refresh. Legacy uploads cannot resume this state.
3. Use a conditional put and verify content by bounded readback. Recheck
   object versions immediately before D1 CAS. Commit reference, draft time,
   counter and receipt together. D1 and R2 have no distributed lock. A later
   independent object change invalidates selection. Failed attempts remain
   on the existing delayed maintenance path. Never compensate by deleting.
4. Test migration and rollback boundaries, exact replay, stale scope and
   races, failure before and after commit, receipt-only recovery, lifecycle,
   hidden fields and legacy interoperability with local synthetic storage
   and authenticated HTTP. Independent review before source integration.
