# One verified binary export (D, R3)

Use a dedicated [v4 contract](../API.md#single-file-binary-export-v4).
Keep the legacy Web, CID, v2 including Archive and small Inbox text v3
contracts independent. No schema, configuration, send, sync or write.

1. Start with a selected active inbound Inbox or outbound Sent attachment.
   Check the current Owner and session, exact typed entity, enabled managed
   address/domain and stored envelope or From. Exclude Trash, archive,
   quarantine, inline, CID, wrong kind and ambiguous or unverified objects.
   Only inbound ingest and sent draft transfer have supported provenance.
2. Bind private D1 and R2 observations in opaque revisions. Metadata does
   HEAD only. The client compares its selection and asks before download.
   Recheck D1 after HEAD, verify the exact pinned object and full byte count
   and SHA-256, then recheck HEAD and D1 before constructing a response.
   Fail closed on missing or conflicting evidence. No partial output.
3. Limit exports to ordinary image/PDF MIME and filename pairs. Deliver as
   an untrusted attachment with no persistent URL. The native client verifies
   again and uses the explicit Files picker. No preview or automatic opening.
4. Exercise real handlers with synthetic D1 and R2, including cross-owner,
   state transitions during I/O, metadata and object races, zero and maximum
   lengths, unsafe files, legacy compatibility and a logged-in local Worker.
   Record the lack of cross-store locking and hosted load evidence.
