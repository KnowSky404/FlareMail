# Attachment export v2

Batch 2 follows #66 and #69. A client must be able to confirm a single active file and download exactly that selection. The current v1 body and detail responses have existing strict consumers. Keep their shapes and the existing Web, CID, raw and typed routes. Never grant an export from a summary, CID capability, draft or trash view.

## Acceptance

- Use a separate authenticated GET resource with explicit metadata and download modes. Reuse the typed public message ID, kind, folder, current Owner and unique ready relationship. Bind the selected file ID, filename, MIME, size, disposition, inline and content ID, D1 SHA-256, timestamps, current entity revision, private key and R2 object version. An inbound message without a state row uses its creation snapshot until state exists. Return the expected digest for both sources before any content read.
- Require the same opaque revision and SHA-256 on download and echo the verified revision and Content-Digest. Fail closed for unknown, mixed or stale inputs, missing versions, changed metadata even with identical content, deleted or quarantined mail, duplicate pointers, ownership drift or changed R2 objects. Never downgrade or automatically refresh the selection.
- Use at most one bounded file buffer plus streaming chunks. Check size before fetching data, enforce 15 MiB inbound and 8 MiB workspace limits, hash the exact bytes and recheck R2 and D1 before starting the response. No second object body read, unverified partial response or private key in output.
- Test both sources through local Worker/D1/R2 and deterministic race fixtures, including #70's filename-only change, version-only rotation and unchanged v1 behavior. No schema, configuration, client, delivery or authentication changes. Rollback removes the new resource. Clients must stop on unsupported servers.
