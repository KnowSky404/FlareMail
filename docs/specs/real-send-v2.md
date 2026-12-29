# Native real send v2 · S4B/C staged durable intent and outcome (source-only)

This is not a release, executable migration, real send route or new deployment
capability. The repository's production schema remains 52; schema 42/43 and
all current runtime gates are unchanged. The SQL file
[`schema-candidates/0053_real_send_intents.sql`](schema-candidates/0053_real_send_intents.sql)
is intentionally **outside** the normal migrations directory and excluded from
normal bootstrap. Tests alone explicitly apply it to isolated local schema-52
fixtures. The release migration, all schema-53 compatibility gates, actual
provider wiring, environment enablement, user-facing recovery, and real PRE
acceptance require a separate reviewed integration.

## Current kernel (internal, no HTTP route)

- `preflightStagedRealSend` accepts a bounded exact current Owner/session,
  typed draft identity, operation `real-v1.<lowercase UUIDv4>`, full current
  source revision, expected draft updatedAt, body revision, attachment
  revision and ordered IDs, plus explicit canonical To/Cc/Bcc arrays.
  Only the staged schema-53 selector and current sender health, send-enabled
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
  The claim kernel only consumes its tuple. The S4C dormant orchestrator
  passes the same prepared closure from its live grant to the adapter once
  only after positively observed handoff. Tests inject synthetic transport;
  no route or live configuration enables dispatch.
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

Every write uses the explicit schema-53 storage/trigger/clock predicate and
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
No recipient, body, key, fence or adapter closure is exposed. No route
currently exports it. Existing legacy/fake paths cannot use the real schema
or keys; ordinary retry already blocks the entire `flaremail:confirmed:`
namespace. Tombstones and one-attempt guards are permanent even after Sent cleanup.

## Release gating matrix (must be completed before active schema 53)

| Surface | Candidate treatment | Later activation requirement |
|---|---|---|
| Normal migration registry (`migrations/`), schema.sql, FLAREMAIL_SCHEMA_VERSION | Unchanged 52 | Move exactly the reviewed candidate into registry, update snapshot and latest-schema tests together |
| Core capability/readiness (`db/schema-version.ts`, `db/capabilities.ts`, inbound writer routing) | Unchanged old 42/43–52; normal runtime refuses staged 53 | Coordinated runtime, production inbound writer/PRE binding compatibility; never migrate shared PRE first |
| Typed scope (`db/organization.ts`, `db/composition.ts`, `workspace/composition.ts`, `db/confirmed-send.ts`) | Explicit dormant 53-only internal selector; normal queries remain the same | Audit every role/scope, permit 53 deliberately in normal paths, isolate fake from real |
| Draft create/file/text (`db/draft-create.ts`, `db/draft-files.ts`, `workspace/draft-text.ts`) | Existing gates unchanged | Confirm reservation freezes edits, uploads, copy, labels, removal; UI recovery explicit |
| Filing/labels/collection/trash (`db/organization.ts`, `workspace/organization.ts`, `workspace/collection-detail.ts`, `workspace/trash-restore.ts`, `db/inline.ts`) | Existing 52-only/legacy ranges unchanged | Preserve unknown claims and block inappropriate removal/retry; recheck all current schema gates |
| Legacy send/delivery/retry/webhooks | No new route/config; staged live orchestrator and immutable atomic outcome; legacy receipt/status mutation blocked | Wire mutually exclusive V2 policy, expose scoped receipt, separately allow verified exact-provider-ID event projections; unknown no replay, late/reconciled receipts |
| Scripts (`mail-identity-backfill-core.ts` and schema-dependent deploy/migration/readiness scripts) | No version bump or remote changes | Audit every version constant, SQL allowlist, capability source, operational script and automated build trigger |
| Native iPhone/iPad | No new wire route, no TestFlight | Exact explicit user confirmation and current owner/draft scope; no legacy fallback; test unknown reservation/claim and manual verified recovery |

Use `rg -n 'FLAREMAIL_SCHEMA_VERSION|schema_version.*52' src scripts` as
the minimum inventory for the future active migration. The current scan had
54 version-related occurrences across capability gates and tests before
this tranche. Recheck fresh main at release. All activation and data
migration require isolated synthetic PRE first, including fresh inbound
writer compatible with actually deployed production routing, before
explicit separate approval. This PR contains no deploy, real API, credential,
or TestFlight change and does not change an exposed user/API workflow; no
Wiki publication is warranted for a dormant implementation.
