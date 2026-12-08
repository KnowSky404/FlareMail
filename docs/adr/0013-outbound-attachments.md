# ADR 0013: Persist outbound attachments in R2 before send

Accepted.

Uploads persist independently of compose text so autosave can stay small and
an uncertain provider outcome can be reconciled using the same attachment
bytes and durable idempotency key. Reserve memory for integrity checks,
Base64 expansion, and the provider request when selecting limits.

R2 and D1 cannot share a transaction. Per-attempt keys prevent a losing
upload from deleting a winning object. Attachment revisions and cancellation
reservations prevent late uploads from changing the verified send set. Transfer
attachments with the sent row and queue durable cleanup before removing their
last owning records.

See the [attachment lifecycle tests](../../src/lib/server/workspace/attachment.integration.test.ts)
and [outbound integration tests](../../src/lib/server/workspace/outbound.integration.test.ts)
for limits and failure behavior.
