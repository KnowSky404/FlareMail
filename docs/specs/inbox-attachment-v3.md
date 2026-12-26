# Inbox text attachment selection v3

## Scope

An ordinary Inbox client must be able to reject a file if its managed recipient or active Inbox membership changes after detail selection, even before the first storage check. The existing v2 contract intentionally supports Archive. Keep its valid callers, ordinary detail, Web and CID unchanged. Reuse current tables and the bounded v2 integrity reader. No mutation, migration or new secret.

## Acceptance

1. Only an explicit `detail?attachmentScope=inbox-v3` may add a typed `inboxScope` and per-file `inboxRevision`. Bind the live Owner session, inbound ID, sent timestamp, exact managed envelope, receiving address and enabled domain with their versions, unarchived active state, indexed message generation, body pointer and exact ready attachment including length and stored digest. Compare the active parent before and after loading detail. Ordinary clients still get the old shape.
2. On `attachments/:attachmentId/export/v3`, both metadata and download require that detail revision. Metadata echo must agree with the chosen list and detail. Download also requires the reviewed export revision and digest. These validators detect changes, grant no authority and never replace current authenticated SQL checks. No generic or v2 fallback.
3. Only non-inline text/plain .txt with null CID through 256 KiB qualify. Check object metadata, version, size and digest. Recheck the current object and joined D1 snapshot after storage I/O before releasing bytes. Refuse ambiguous, unavailable, stale or conflicting evidence. Current observations do not guarantee a distributed lock or detect an exact restoration of every stored field.
4. Test real local Worker/D1/R2, synthetic Owner/foreign fixtures, stale and missing pins, invalid scopes, archive or identity changes at each boundary, object races, tampering, legacy Archive and CID compatibility. Removing the opt-in routes and fields rolls back the feature. Clients must stop if v3 evidence is missing.
