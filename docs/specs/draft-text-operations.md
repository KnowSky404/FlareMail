# Draft text operations v1

Batch 1 depends on active draft CAS. Attachment export pinning and search version credentials follow separately. No send, creation, restore, directory edit, auth change or deployment.

## Acceptance

Use a dedicated typed GET and PATCH for a plain-text draft. Restrict clients to subject and text. Keep recipients including malformed Bcc JSON, From, Reply-To, thread and idempotency fields, flags and attachment references byte-for-byte. Reject rich content. Check session Owner, current singleton Owner, active draft ID, observed timestamp, canonical body pointer and metadata, attachment revision, saved sender and live address/domain identity in the final SQL statement. A changed sender cannot be silently refreshed. Drafts have a deleted state, no archive or quarantine state. Other tables never participate as fallback.

One D1 batch must update exactly one row and record one operation receipt. Preserve the exact operation and version across a lost response. A second writer loses, an identical operation returns the original committed result, and mismatched use never writes. Missing or expired proof cannot establish failure or success. The client must retain its frozen input and use read-only reconciliation. No automatic resubmission.

Use a durable table because the draft may change again before lookup. Migration 0045 is additive. Keep core 42–44 and Telegram 44 support. Only the new routes require 45. Gate any future migration separately after deploying compatible readers to every consumer. A 44-only binary will reject marker 45. Roll back to a 45-compatible build with the new routes disabled, retaining receipts through their window. No down migration or online change in this batch.

Use unique, integrity-checked staged body objects with delayed reclamation. A staged key must be registered before upload, activated only inside the CAS batch and never deleted on ambiguous results. The old verified object becomes cleanup-eligible only after the winning switch. Test local Worker/D1/R2 and deterministic SQLite races, including old Web writes, no-op, stale revision, deleted or foreign rows, sender changes, failed final DML, replay, expiry and lost acknowledgements. Use only synthetic data.
