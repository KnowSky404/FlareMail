# Native Core → actual local Worker contract test (source only)

This fixture closes a **wire integration** gap between the independently
validated Swift Core / synthetic UI and the actual schema56 Worker send
harness. It does not enable a live App profile, remote service, real provider,
TLS exception, deployment or shared PRE migration.

## Safety and scope

`scripts/e2e/native-contract-stdio.mjs` starts the **fresh built** Worker in
local Miniflare/Workerd with new in-memory D1/R2/KV, all 56 formal migrations,
one synthetic Owner/managed sender, exact local password login, and one
intercepted synthetic provider POST. The API key is literal invalid fixture
text. All other outbound requests are denied; callback keys are synthetic
random local bytes. The caller cannot supply provider or cloud secrets,
resources, origins, external URLs, legacy send or arbitrary routes. It
requires explicit `FLAREMAIL_ACTUAL_CONTRACT=1`.

Swift tests use the existing **injected** PREPasswordSession exchange;
production URLSession, native HTTPS origin validation and compile guards
remain unchanged. Miniflare `dispatchFetch` preserves the fixed logical HTTPS
origin `https://native-contract.invalid:9443` and runs on loopback internally,
with manual redirect handling. This is not a general HTTP proxy. The bridge
owns one ephemeral synthetic session cookie; its value is never returned to
Swift, stored, or logged. No real data can enter the fresh DB/R2.
No assertion of real provider delivery or device TLS/transport compatibility.

The opt-in macOS native host test is maintained separately in the Apple
repository and should run against a pinned clean backend source/tree with
a fresh local build. The bridge asserts exact typed create, explicit text
PATCH, one local-file upload and export, durable classifier/recovery,
one single real-v2 preflight and confirmation, exact original request SHA
and provider payload SHA, accepted (not delivered), and immutable D1
intent/result/attempt/lineage plus attachment bytes. The Swift side can
discard the **actual** successful confirm reply, simulate lost ACK, then use
a fresh authentication epoch and exact read-only receipt recovery; no
second confirmation or provider handoff is permitted. This single manual
send is intentionally complementary to the backend's separate six-request
typed Reply/Forward/unknown/redirect/HMAC synthetic acceptance and native
UI/strict-wire tests.

## Protocol

Run with an isolated child environment after repository-local Worker build
(`bun run build` with the pinned local cf adapter). Standard input receives
one bounded NDJSON frame at a time; the only stdout records have
`FM_CONTRACT_V1 ` prefix. Runtime logs and source/tree/bundle attestations
go to stderr. No request body, receipt contents, credential or cookie is
logged.

- Startup: `{version:1,seq:0,ready:true,ownerUserId:"synthetic-owner"}`.
- Request: `{version:1,seq,method,url,headers,bodyBase64}`. Seq starts at 1 and
  increases exactly. URL must be fixed-origin exact typed allowlist. Body
  is canonical base64 (null if absent). No user-supplied cookie, auth or
  endpoint. Response: `{version:1,seq,status,headers,bodyBase64}`; actual
  Worker response status/body preserved, only bounded selected headers
  returned. No Set-Cookie exposed. Private response headers may be checked
  by the native pure transport validator.
- Optional exact fixture-only `{version:1,seq,pruneCreateReceipt:true}`:
  removes the single already-committed transient create receipt before
  confirmation, never arbitrary SQL; response `{version:1,seq,pruned:true}`.
  Durable creation evidence must survive.
- Finish: `{version:1,seq,finish:true}` verifies the local persistent
  invariants and exits; response `{version:1,seq,finished:true,providerCalls:1,confirmPosts:1,lookupGets,egress:0,accepted:true,lineage:true}`.

The bridge has a strict route/method/header/query and fixture-specific write
allowlist, 128 KiB line, 64 KiB request body, 256 KiB response and 64-frame cap,
15-second request deadline and 180-second fixture deadline. Malformed,
foreign and legacy requests fail closed; `native-contract-stdio-guard.mjs`
exercises eight negative cases against disposable isolated child fixtures.

A green standalone JS bridge/negative test is **not** proof of Swift
cross-component compatibility. The independently compiled native injected
test must drive the real Worker and obtain the exact final summary before
claiming the cross-component source acceptance.
