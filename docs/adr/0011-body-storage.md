# ADR 0011: Tier large mail bodies into R2

Accepted 2026-08-19.

D1 caps row and value size in bytes. An inbound MIME message can carry both
large text and HTML alternatives, and including bodies in mailbox pages makes
SSR memory scale with message size. Store a bounded D1 projection and load
the canonical R2 body on demand. The original MIME remains the lossless
source when decoded content exceeds the canonical envelope budget.

D1 and R2 have separate failure boundaries. Use per-attempt object keys so
cleanup from a losing write cannot remove a winning write of identical
content. Defer deletion of superseded objects until maintenance confirms they
are no longer referenced.

App changes that write body pointers require migration 0012. Legacy inline
bodies continue serving reads. The [body storage tests](../../src/lib/server/body.test.ts)
cover encoding and integrity, and the [maintenance guide](../DEPLOYMENT.md)
covers recovery.
