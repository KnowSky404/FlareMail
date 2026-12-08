# FlareMail runtime budget

FlareMail combines SvelteKit SSR, Cloudflare Email Routing, D1, R2, MIME parsing,
attachment handling, hashing, and Resend calls in one Worker composition root.
The recommended production target for this architecture is Workers Paid. The
Workers Free plan is supported only as best-effort after a real remote preview
measurement; local wall time is not a substitute for Cloudflare `cpuTime` or
invocation outcome.

Authentication uses scrypt with `N=2^16`, `r=8`, and `p=2`: OWASP's 64 MiB
profile and a combination verified in a real Workers remote preview. Workers
rejects the previous 600,000-iteration PBKDF2 policy at runtime because its
PBKDF2 implementation is capped at 100,000 iterations. Do not lower password-
hash strength to fit a plan limit. If a workload is too expensive, change the
deployment plan or workload shape deliberately and record the evidence.

## Persisted text and object budgets

Keep mailbox pages independent of body size. D1 stores bounded projections in
encoded UTF-8 bytes, while R2 keeps the canonical body and attachment objects.
Size budgets leave headroom for parsing, hashing, and provider serialization
to coexist within a Worker isolate. Near-limit behavior requires measurement
in the target runtime.

Use the [body bounds and integrity tests](../src/lib/server/body.test.ts),
[attachment lifecycle tests](../src/lib/server/workspace/attachment.integration.test.ts),
and [search projection migration](../migrations/0015_search_fts.sql) for
current implementation limits. See [maintenance and recovery](DEPLOYMENT.md)
for reviewed R2 cleanup.

## Manual preview measurement

This repository does not run a remote benchmark automatically. An operator
should use an isolated preview Worker and preview D1/R2 resources, then:

1. generate deterministic local MIME inputs without contacting any remote
   service:

   ```bash
   bun run runtime:fixtures
   ```

   The directory contains deterministic 1 MiB, 5 MiB, near-raw-limit,
   near-15-MiB inbound attachment, near-12-MiB outbound aggregate,
   multi-attachment, HTML/CID, mismatched-length, checksum-mismatch, and
   deeply nested multipart fixtures. Each contains a stable
   `X-FlareMail-Runtime-Correlation` value and a recorded SHA-256.
2. execute the local parser measurement without contacting Cloudflare:

   ```bash
   bun run runtime:measure
   bun run runtime:measure -- --json
   ```

   This invokes the production MIME parser and reports fixture bytes, local
   parser wall duration, bounded result/error category, and correlation ID.
   D1, R2, upload, download, and send-preparation fields remain explicitly
   `preview_required`; the command never fabricates Workers CPU, memory, or
   subrequest values.
3. deploy the exact tested commit to the preview Worker and verify `/api/health`;
4. use Workers Logs in the Cloudflare Dashboard and record `cpuTime`, duration,
   invocation outcome, and any `exceededCpu` event;
5. test login (successful and rejected), an SSR mailbox request, and inbound
   MIME fixtures at approximately 1 MiB, 5 MiB, and near the configured limit;
6. separately observe D1, R2, parser, and Resend failure outcomes.
7. upload files near the 8 MiB per-file and 12 MiB total outbound limits, then
   record R2 put, integrity-read, serialization, and provider-call timings;
8. run `bun run search:index -- --mode verify --json` and record projection
   counts; use a reviewed rebuild only if drift is reported.

The application emits structured, non-sensitive phase timing events. They may
contain a correlation ID, byte/count totals, status code, and duration only;
they must not contain credentials, headers, message bodies, recipients, or
addresses.

Remote benchmark, real deploy, remote migration, Email Routing smoke test, and
real Resend sending are intentionally not part of this repository verification.
Production outbound remains Resend; this phase does not switch to Email Sending.
