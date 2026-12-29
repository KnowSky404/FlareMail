# S4A · Confirmed real-provider transport (source only)

R3. This batch is an internal, dormant module. It does not enable, expose, or
validate a production send API. The existing legacy Resend and simulation
send routes remain unchanged. No new route, configuration, migration,
credential, release or provider interaction is introduced.

- The future confirmed send service builds the complete authoritative
  plaintext payload, including final signatures, exact recipient roles,
  canonical, unique thread IDs ending in the actual parent, and ordered
  verified ordinary attachment bytes. The adapter seals a private native
  byte snapshot, not caller-defined typed-array methods; shared, resizable,
  detached or invalid views are rejected. All mailbox roles have the same
  byte ceiling and the combined thread headers are bounded. It
  passes those internal values to `prepareConfirmedResend` before claiming.
  The returned sealed operation provides a reserved
  `flaremail:confirmed:real-v1.<uuid-v4>` key and SHA-256 of the exact JSON
  UTF-8 provider body. No payload or key credential is stored in a public
  receipt. HTML, inline/CID files, substituted headers and source URLs are
  unsupported.
- The future caller must enforce a **durable** single-use D1 claim with
  current Owner/session, identities, immutable draft/body/attachment
  generation, exact confirmation intent, provider, key and body digest.
  Only the executor that actually observes its new successful claim may call
  `submitOnce`; a reread, restart or an uncertain claim does not grant this
  authority. The prepared object additionally refuses repeat or concurrent
  submissions within the current process, which is not a durable lock.
- The transport is required explicitly from trusted future runtime wiring;
  there is no default transport or environment lookup. The adapter posts
  only to `https://api.resend.com/emails`, with manual/no-follow redirects
  (strict response classification rejects every 3xx), no browser-cookie
  forwarding, the fixed operation key and exact serialized
  bytes. One call, at most 15 seconds including response consumption; the
  response is capped at 16 KiB and checked for complete, valid UTF-8 JSON.
  The request asks for `Accept-Encoding: identity`; any partial or compressed response
  remains unknown regardless of its apparent success envelope. Worker compatibility
  dates before 2026-12-22 reject `redirect: "error"` before dispatch; manual
  preserves no-follow without changing the Worker date. See official
  [Request redirect modes](https://developers.cloudflare.com/workers/runtime-apis/request/).
- An exact documented-shaped success with a canonical provider UUID means
  **accepted for delivery, not delivered**. A narrow, complete matching
  HTTP 422 request-validation envelope is a rejection; other attempted
  outcomes, including rate limit, idempotency conflict, redirect, malformed
  success, timeout, connection loss and post-handoff cancellation, are
  unknown. A pre-dispatch configuration/claim mismatch stops before network
  I/O. Every outcome is non-retryable in this contract: future recovery is
  receipt lookup, not replay. Error text, credentials, subjects, addresses
  and response bodies are not returned or logged.
- Validation uses injected synthetic transport in the existing gateway test
  group. Real provider identity, response compatibility and delivery
  webhook, an executable schema 53 workflow, runtime enablement, independent
  PRE, physical-device acceptance and rollout are separate future gates.

Provider reference: [Send email](https://resend.com/docs/api-reference/emails/send-email),
[Errors](https://resend.com/docs/api-reference/errors),
[Idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys).
Resend's provider deduplication period is finite; this adapter never treats
it as safe authority to resubmit a previously uncertain operation.
