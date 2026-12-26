# Verified collection detail v1

Second batch of the [four-batch plan](typed-trash-restore.md). Provide a read-only native list and a proof-bound detail with complete, bounded plain text and visible addressing. No write, automatic read, search, external fetch, HTML rendering, raw file, attachment, Trash, or compose action. Preserve existing Web routes.

## Decisions

- Use the schema 46 deletion generation and existing server-only result signing facility with a separate collection key derivation and distinct cursor, revision and selection purposes. Disable the opt-in routes on older schemas or without the approved signing secret. No migration, configuration or secret change.
- Archive requires an actual non-null archive marker on an inbound or workspace Inbox or Sent row. Web only archives received mail today. Do not synthesize Sent membership or add writes. Starred and Label can include active Inbox, archived mail, Sent and drafts. Use the exact typed label link and owned canonical label. Use an explicit underlying folder even within a collection.
- Authenticate the short-lived proof before looking up one exact typed item. Use the same current singleton Owner, live session, enabled domain, exact enabled identity, typed row, search document generation and membership SQL for listing and both detail checks. Bind the stored managed envelope rather than a display recipient. Reject missing, disabled, deleted, quarantined, moved or stale targets. No ID-only fallback.
- Return only display fields and verified plain text. Never project Bcc, credentials, diagnostic fields, hidden headers, object keys or HTML to clients. Reject ambiguous projections and oversized or unverifiable content. A pointer requires its active typed owner record, canonical key, size and SHA-256. Check session and source together after reading bytes.
- Test signed paging, same-ID collisions, altered scope/proof, lost membership or identity, pointer and digest races, expiry, no-key behavior, empty text, Web compatibility and no side effects. Use the local Worker with synthetic D1/R2 and no real providers. No PRE or release. Rollback removes the opt-in readers.
