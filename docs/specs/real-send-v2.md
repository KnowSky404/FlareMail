# Native real send v2 · durable intent and outcome (source-only)

Schemas 53–56 are registered **in source**. The formal append-only
[migration 0053](../../migrations/0053_real_send_intents.sql), [0054](../../migrations/0054_real_send_delivery_evidence.sql) [0055](../../migrations/0055_real_delivery_expression_depth.sql) and [0056](../../migrations/0056_draft_lineage.sql) have matching
schema.sql table/trigger definitions and explicit runtime compatibility.
This is not a deployment, enabled real send runtime, live migration,
or evidence that any hosted database is at 56. Existing storage schemas
42–52 remain supported (including the shared PRE schema43); only complete real
storage at 56 is eligible for new submission with immutable typed lineage. Schemas 53–55 preserve historical receipt lookup. Fixture tests apply the
actual migration from 52 and follow the full historical chain from 43.
The actual hosted production/PRE inventory and physical native/Web
acceptance remain separately gated.

**Do not apply 0053–0056 to any shared or production D1 yet.** Existing older
deployed readers/writers reject 53, including production inbound routing
into shared PRE. Before any migration update and independently verify all
actual writers/readers (including inbound, old preview deployments and
scheduled tasks), drain old in-flight requests, preserve a verified recovery
point, isolate a synthetic PRE with the full 56 chain, and preserve existing
Web write/send behavior by migrating it to reviewed V2 or another independently
approved compatible path. Legacy direct send/retry is explicitly blocked on
53–56 before rate/claim/provider access; simulation V1 remains 51–52 only.
Neither normal readiness nor schema version alone enables any new dispatch.
The [default-closed real V2 API/config source](real-send-v2-http.md) is
separate from formal schema compatibility; signed provider event handling,
user-driven recovery and deployment remain separately gated.

## Current kernel (internal, gated HTTP integration)

- `preflightStagedRealSend` accepts a bounded exact current Owner/session,
  typed draft identity, operation `real-v1.<lowercase UUIDv4>`, full current
  source revision, expected draft updatedAt, body revision, attachment
  revision and ordered IDs, plus explicit canonical To/Cc/Bcc arrays.
  Only the schema-56 submission selector and current sender health, send-enabled
  identity, send-clock and active auth session qualify. A preexisting
  reservation is ineligible. Preflight is read-only.
- Freeze the existing authoritative composition: sender's exact current
  signature appended to the actual plain-text body, the final subject and
  canonical recipients, owned Reply-To, generated RFC Message-ID and
  complete unique reply chain terminating in the parent. Verify full
  attachment bytes/digest, metadata and version. In staged-real mode both
  initial HEAD and the actual GET response must supply exact native SHA-256,
  immutable version/key/size, the exact draft attachment identity/lifecycle
  metadata and MIME type, with no encoding; failed unread streams are
  cancelled. Canonical body objects require the newer conditional upload's
  exact native SHA and version, JSON MIME, empty custom metadata and no
  encoding; older bodies without this evidence cannot qualify. Strict HEAD
  metadata checks repeat immediately before reservation/claim and both sides
  of handoff CAS. Normal/fake paths keep their existing checks. Source revision binds
  selected row and ordered object observations. No user-supplied sender,
  Message-ID, delivery state, raw provider credentials or arbitrary files.
- The reviewed pure Resend adapter preparer (S4A) supplies a frozen closure
  with exact provider (resend), key
  `flaremail:confirmed:real-v1.<UUID>`, exact serialized request SHA-256.
  The claim kernel only consumes its tuple. The S4C orchestrator
  passes the same prepared closure from its live grant to the adapter once
  only after positively observed handoff. Tests inject synthetic transport;
  the real-v2 HTTP route requires explicit dedicated Owner/provider
  configuration, absent by default. No live configuration has enabled it.
  Synthetic tests use a pure preparer; a separate exact adapter test uses the actual
  `prepareConfirmedResend` serializer and verifies identical SHA and closure identity, with network forbidden.
- Distinct digest domain `flaremail-confirmed-real-v2`: existing confirmed
  send length-prefixed nullable UTF-8 frames for Owner, operation, typed
  draft, identity pin, exact reviewed From/To/Cc/Bcc/Reply-To, subject, final
  body, RFC fields and ordered file details; append
  `payloadSha256` (actual provider serialization) and `objectPinsSha256`
  (opaque SHA over selected body and ordered R2 observations/file coordinates).
  Existing confirmed **fake** domain and vectors are unchanged. The independent
  35-frame UTF-8 real golden vector (with all fake example fields held fixed
  except operation `real-v1.12345678-1234-4abc-8def-123456789abc`,
  payload SHA 64 c's and object pins SHA 64 d's) is
  `49822d6c99bfc2eeda2442d915f0a63f1fa0679d0654d44a0dd203ccfa688f4b`.
  Bcc is
  explicitly provided by the authorized caller, never echoed in preview
  (only count). The raw confirmation request SHA, preview digest and full
  payload/identity/source/object pin digests are immutable.
- `confirmStagedRealSend` requires exact `confirm:true` and previewSha256
  freshly regenerated; normal rate limiting is consumed only at explicit
  confirm. The first unique durable reservation binds one draft ID and one
  operation globally, exact immutable digests, Owner, and a per-invocation
  random executor fence hash. A receipt never exposes the fence or a grant.

## Durable state machine

| Durable observation | Draft consumed? | Provider authority? | User-facing eventual behavior |
|---|---:|---|---|
| No reservation observed | No proof | None | Report no confirmed operation; an unknown response permits lookup only |
| Reserved, `claimed_at=NULL` | No | None | Unknown/not consumed; original draft is frozen |
| Claimed, `handoff_at=NULL` | Yes | None unless same original live acknowledged grant wins CAS | Unknown/submitting; query only |
| Handoff observed, no outcome observation | Yes | At most one live prepared closure from CAS winner | Unknown/submitting; **not** accepted/delivered |
| Accepted observation | Yes | None | Provider accepted/submitted, **not** delivered |
| Definitive rejected or pre-provider stopped observation | Yes | None | Failed, fixed reason, no automatic replay |
| Unknown observation | Yes | None | Unknown/submitting, observedAt and bounded reason; lookup only |

Reservation must be positively acknowledged by the original invocation
before consumption is attempted. Even if an ensuing claim never executes,
the permanent reservation prevents repurposing or re-claiming the same
draft under another key. On an uncertain reservation acknowledgement, query
only; no claim. A durable receipt returned from any lookup or duplicate
request never recovers executor authority. The reserved but unconsumed draft,
existing ready attachments and original active canonical body are immutable
via schema-53 candidate triggers until the atomic claim succeeds.
Guard implicit replacement conflicts across primary and unique keys on draft,
attachment and body rows for both INSERT and UPDATE, independent of SQLite
recursive-trigger settings. Unknown initial status/attempt rows likewise
reject all replacement, deletion and mutation after their single exact
submitting/attempt-1 inserts. S4C permits only the exact terminal projection
from one newly inserted immutable observation. Future
user-driven abandon/reconcile/copy/edit recovery must prove no execution,
be separately reviewed and never silently delete, unlock or re-send.

The successful claim atomically sets claimed_at, activates an exact staged
body if needed, retains the old body as delayed cleanup, inserts the Sent
copy with exact content/roles/RFC data, transfers the exact ordered ready
attachments and labels, consumes the draft, creates a single attempt and
delivery status `submitting`, and commits the durable unknown receipt.
No provider receipt or accepted/delivered status is fabricated. A failed
batch leaves the original draft and reservation, with any staged object
remaining under normal delayed cleanup; no compensating deletion.

Every reservation/claim/handoff uses the explicit complete schema-56 storage/trigger/clock predicate and
current D1 pins; the claim rechecks exact source/identity inside the D1
transaction. Every prepared statement (including those in a batch) remains within
[Cloudflare D1’s documented 100-bind limit](https://developers.cloudflare.com/d1/platform/limits/).
The maximum-attachment + staged-body synthetic lifecycle observes 92 binds at
most and guards the 95-bind budget. The claim evaluates the exact immutable
intent on the outer UPDATE without rebinding the same values inside its guard.
Conflict-row exclusions use NULL-safe SQLite comparisons so nullable legacy
text primary keys cannot bypass reservation/attempt replacement protection.
The live grant is a private in-process WeakMap token created
only from a positively observed fresh claim. It is destroyed before handoff
CAS. R2 versions are rechecked before and after handoff CAS; the same query
atomically checks the permanent claim/fence, current Sent/attempt/identity
and file/body pins, then sets handoff_at once. An unconfirmed CAS, altered
source, session/identity/policy or R2 version, or lost process never restores
authority. The returned object from a successful handoff is the original
frozen preparer result, not a reconstructed payload. No R2 lock is claimed.

`dispatchStagedRealSend` is the source-only S4C orchestrator: confirm with
the actual reviewed `prepareConfirmedResend`; burn the unique grant and
require the positively acknowledged handoff CAS and subsequent exact
verification; then invoke the same frozen `submitOnce` closure with its
exact claim tuple and the injected transport. No retry even on adapter
exception, timeout, abort, ambiguous response or lost database ACK. The
only tests of this path inject synthetic fetch; no live environment calls it.

The immutable `workspace_real_send_results` evidence row binds operation,
draft, owner, original executor/payload SHA, exact handoff timestamp, UTC
observation, typed outcome, bounded reason and remote status; accepted
requires a canonical provider UUID with status 200/201/202, rejection the
adapter's explicit narrow 422 classes, stopped the pre-provider classes.
No raw provider content, Bcc, payload, token, query, or response body appears
in the evidence. Duplicate/foreign provider UUID, wrong ledger tuple,
missing handoff, stale prior status/attempt or existing legacy receipt
reject insertion. SQL constraints and BEFORE guards prohibit destructive
replacement, delete and in-place result mutation independently of
recursive-trigger settings.

A single SQLite statement atomically appends evidence and projects exactly
one still-submitting delivery and its original attempt through the guarded
AFTER INSERT trigger. Accepted becomes submitted with the exact provider
UUID and observed timestamp, never sent/delivered; definitive rejection or
pre-provider stopped becomes failed with safe fixed reason. Unknown records
the observation while leaving both status/attempt submitting. Failure of
either projection rolls back evidence and both updates; a lost ACK permits
read-only lookup of the same operation. Legacy receipt/status/attempt writes
cannot overwrite the real result. Session revocation after provider dispatch
does not erase already-authorized evidence, but receipt lookup requires a
current authorized session. There is no provider-ID guessing: signed webhook
association, late/manual reconciliation and UI recovery remain future tasks.

`lookupStagedRealSend` is an internal GET-equivalent only: exact current
owner/session, draft ID, original operation and request SHA. Public projection
contains outcome, reservedAt, nullable claimedAt, draftConsumed, nullable
messageId, handoffObserved, nullable observedAt/reason/remoteStatus/providerMessageId
and retryAllowed:false, plus correlation fields. No observation means
observedAt=null, which differs from an explicit unknown observation.
No recipient, body, key, fence or adapter closure is exposed. The
[real-v2 GET route](real-send-v2-http.md) permits only scoped lookup,
including after the dedicated provider flag or key is removed. Existing legacy/fake paths cannot use the real schema
or keys; ordinary retry already blocks the entire `flaremail:confirmed:`
namespace. Tombstones and one-attempt guards are permanent even after Sent cleanup.

## Release gating matrix (must be completed before active real-v2 deployment)

| Surface | Candidate treatment | Later activation requirement |
|---|---|---|
| Normal migration registry (`migrations/`), schema.sql, FLAREMAIL_SCHEMA_VERSION | Formal 53–56 registered in source only; exact reviewed tables/triggers, snapshot excludes migration prerequisite | Apply only after coordinated release gates below; do not migrate shared PRE first |
| Core capability/readiness (`db/schema-version.ts`, `db/capabilities.ts`, inbound writer routing) | 42–56 supported; 53 readiness requires all 52 prerequisites and real ledger/observation guards; 54–56 also require historical delivery evidence storage; 56 additionally requires typed lineage storage; new submission is 56 only | Coordinated actual hosted writer/reader compatibility; existing deployed old writers do not accept 53 |
| Typed scope (`db/organization.ts`, `db/composition.ts`, `workspace/composition.ts`, `db/confirmed-send.ts`) | Existing safe typed scopes include 53–56; real receipt lookup supports all four and new claims require complete 56; fake send 51–52 only | Keep actual V2 config/read/dispatch boundaries separate |
| Draft create/file/text (`db/draft-create.ts`, `db/draft-files.ts`, `workspace/draft-text.ts`) | 53–56 enabled for ordinary unreserved drafts; mutation precheck avoids staging on reserved drafts; transaction triggers remain authoritative | UI recovery explicit, no compensating delete or re-create |
| Filing/labels/collection/trash (`db/organization.ts`, `workspace/organization.ts`, `workspace/collection-detail.ts`, `workspace/trash-restore.ts`, `db/inline.ts`) | Explicit safe selectors include 53–56; original proof scopes/unknown delivery freezes unchanged | Hosted performance, UI and privacy acceptance; preserve immutable receipt and no retry |
| Legacy send/delivery/retry/webhooks | Legacy direct and retry fail closed on 53–56; old 42–52 preserved; real status/receipt writes protected | Web send parity is a hard rollout gate; V2 HTTP, scoped receipt and dedicated signed evidence source complete; real provider and Web parity still independently gated |
| Scripts (`mail-identity-backfill-core.ts` and schema-dependent deploy/migration/readiness scripts) | Formal latest source version 56; S5A local fake HTTP harness explicitly pins migrations through 52 | Actual maintenance/deploy/backfill requires separately approved compatibility plan; no remote command |
| Native iPhone/iPad | Exact real-v2 wire route defined, no TestFlight | Exact explicit user confirmation and current owner/draft scope; no legacy fallback; test unknown reservation/claim and manual verified recovery |

Use `rg -n 'FLAREMAIL_SCHEMA_VERSION|schema_version.*52' src scripts` as
the minimum inventory for the future active migration. The current scan had
54 version-related occurrences across capability gates and tests before
this tranche. Recheck fresh main at release. All activation and data
migration require isolated synthetic PRE first, including fresh inbound
writer compatible with actually deployed production routing, before
explicit separate approval. This PR contains no deploy, real API, credential,
or TestFlight change and does not change an exposed user/API workflow; no
Wiki publication is warranted for a dormant implementation.


## Schema 54–56: separate delivery observation (source only)

`0054_real_send_delivery_evidence.sql` leaves 0053 byte-for-byte unchanged.
Its single evidence row is pinned to the exact accepted UUID, original
operation, owner, draft ID, executor/payload digests, handoff and acceptance
timestamps, and the single submitted attempt. The row is immutable and
unique even under SQLite replacement semantics. `email.delivered` means at
least one signed provider-recipient observation, **not** delivery to all To,
Cc or Bcc recipients. Only signed event ID, body digest, event type/time and
observation time are retained; no recipient or raw event content. The
existing submission receipt, status and attempt remain untouched.

0055 keeps 0054 byte-for-byte unchanged and replaces only its insert trigger with distinct `real_delivery_evidence_insert_v55`
and the identical 15 predicate groups arranged into a balanced Boolean tree.
Actual isolated Workerd D1 rejected even an empty insert under 0054 with
expression depth limit 100; balanced same predicates passed actual signed
callback acceptance. Existing evidence rows and update/delete guards are
unchanged. A marker-only upgrade or simultaneous old/new insert guards fail
readiness. No live migration was performed.

The dedicated [signed delivery callback and scoped lookup](real-send-v2-http.md)
now supply this separate proof. Early/unmatched notifications create no
evidence or send authority and receive a bounded provider-notification retry
response. A committed write with a lost acknowledgement is recovered only
by an immutable scoped read. Ordinary typed operations and historical
submission receipt lookup support 53–56; current new claims, handoff and
dispatch require complete 56 storage and both dedicated configuration lanes.
An already-authorized 53–56 handoff observation remains recordable after
configuration disables new sends. Actual system readiness uses the separate
56 lane only when explicitly configured, leaving old <=52 legacy checks
unchanged. Signed event association is not provider-wide or aggregate
recipient acceptance. No shared PRE or production migration, provider
configuration, or hosted acceptance is authorized by this source change.
Quiesce in-flight senders before actual migration; do not infer completion
from a schema marker or source readiness alone.

## Local Workerd runtime compatibility regression

The D1 runtime enforces an expression-depth limit of 100 even when the
number of SQL bind parameters is within budget. The staged source guard
materializes the exact current selected projection and compares all 50
NULL-safe fields in a balanced conjunction; the handoff guard groups
all existing Sent/attempt/body/attachment predicates and materializes the
identity projection. All bindings, exact comparisons, and atomic claim/handoff
boundaries are retained. The adapter uses manual/no-follow redirects on the
existing compatibility date, rejects every 3xx, and does not resubmit.

After a fresh local Worker build, run
`node scripts/e2e/real-send-d1-synthetic.mjs` on isolated localhost. It applies
only synthetic schema56 migrations and seeds only reserved `.test` addresses.
Every Worker outbound fetch is handled in-memory by a fixed fixture callback;
no external request is forwarded and no real credentials are used. Verify
inline accept plus signed individual-recipient delivery proof, a large typed canonical R2 body with 10 attachments and unknown
provider outcome, 307 without redirect follow, exact GET receipt/replay
with no additional provider call, and one durable attempt per draft.
This is local runtime evidence, not hosted migration, actual Resend,
PRE, or real recipient delivery acceptance.


Schema56 source-only typed origin and durable create recovery are documented in [draft lineage](./draft-lineage-v2.md). New real submission requires complete 56, immutable typed manual/single Reply/Forward origin and exact current review; unknown and Reply All cannot dispatch. Signed evidence remains independently available on 55/56. No shared PRE/production migration or deployment is approved.
