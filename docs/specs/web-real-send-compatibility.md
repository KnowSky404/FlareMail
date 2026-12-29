# Web confirmed send V2 · transport discovery and client protocol (source only)

The incumbent Web compose experience still calls the existing direct endpoint.
This first batch introduces a **not-yet-connected** Web protocol module and
read-only transport discovery. No actual Web send change, production/PRE
migration, route configuration, or external provider call results from this
batch. The existing Web behavior on schemas 42–52 is unchanged.

## Explicit transport discovery and V2 prerequisites

`GET /api/workspace/send-mode` requires the current authenticated Owner's exact
D1-backed session (token, actor and current expiry checked against D1).
Returns only `{version:1,ownerUserId,schemaVersion,mode}`: `legacy` for
supported 42–52; `real-v2` for supported 53–56. Schemas 53/54/55 are receipt-only for real send; the separately reviewed complete
schema56 configuration is required for new capability/preflight/confirm. Unsupported schema,
missing/stale session or storage does not return a mode. No key or provider
configuration is returned. It is read-only and private no-store.

The default browser requester retains the shared same-origin/Access expiry
handling but requires literal HTTP 2xx JSON with the exact standard success
envelope (ok:true, data, requestId), bounded UTF-8 body and no duplicate keys,
partial/redirected or unwrapped/legacy response. Mode/receipt cap 64 KiB;
selection/preflight cap 8 MiB. Invalid confirmation response retains lookup
proof; a malformed terminal 200 cannot settle it.

This is **not** send authorization or provider readiness. Before a real
review the client separately requires the exact successful existing V2
capability GET at `/api/workspace/composition/v2/send/preflight`. 403/404/503,
unknown responses, expiry, network failure or disabled V2 must never be
interpreted as legacy permission. New UI must choose legacy explicitly only
from the transport probe, retain old behavior on 42–52 and never call the
legacy direct endpoint on 53–56.

## Explicit saved draft and review

`web-real-send.ts` is an isolated typed browser-side protocol helper.
It consumes a frozen **already saved** editor snapshot, not an unsaved
composer or arbitrary source. Requires exact Owner/draft/managed sender
scope, current draft/body/attachment revisions and ordered file metadata
with verified hashes, explicit displayed To/Cc/Bcc and Reply-To, subject
and plain body. Typed selection is requested from composition v1 and
compared to the exact saved editor values; selection only contains Bcc
presence, never Bcc addresses. Preflight validates that the explicit
caller Bcc exactly equals stored Bcc server-side; the client compares the
presence and count, uses only the user's visible Bcc and recomputes the
separate UTF-8 real-V2 preview digest (including Bcc and opaque provider
payload/object digests). No hidden recipient inference or extra response
fields. The actual final subject and signed body, From/To/Cc/visible Bcc/
Reply-To, ordered attachments and thread must be shown in an explicit
review before confirmation. User cancellation retires the in-process
review grant without posting confirmation.

HTML is not silently converted, and unverified original reply/forward
source is ineligible. Manual new composition cannot invent RFC reply
metadata. The later Web source flow must build and confirm actual typed
source selection/preview/save evidence before classifying a reply/forward
as verified; this helper is not itself proof of historical source provenance.
Old external body objects may lack native SHA proof. Any missing proof must
fail closed, preserve the draft and use a separately reviewed typed resave,
never assume it is valid.

## One-shot and lookup-only

The exact confirmed JSON string and raw UTF-8 request SHA are minted from
the reviewed snapshot once. A private WeakMap grants only that one
in-process confirmation; it is burned before any network operation.
Persist a bounded browser lookup proof first: owner, draft, operation ID,
preview SHA and request SHA only (no email addresses, subject, body,
credentials or request bytes). Distinct operation keys prevent two tabs
from overwriting one another's proof; the server's unique immutable intent
is the authority against competing claims. A proof-store failure denies
POST; confirmed request or response uncertainty, including HTTP errors,
permits only explicit GET of the original operation using exact scope and
headers. No 404 or absence can prove safe resend. The helper presents
accepted as provider-accepted/submitted (not delivered), definitive
rejected/stopped, or unknown with/without observed evidence. Only a terminal
receipt actually validated from the server in this client instance can
clear its exact lookup proof. Lookup after reload requires fresh session
and the existing backend receipt route.

## Remaining rollout gates

The manual plain-text Web compose flow now checks the authenticated mode at
actual Send and legacy Retry; only an explicit legacy mode (42–52) permits the
original direct API. For real-v2 the current composer freezes its visible
input and waits for any in-progress autosave, checks the dedicated capability
before a preparatory write, and validates the same active draft and exact
revision, body, ordered files and identity through typed selection. Unchanged
saved drafts are not rewritten. For manual new/edited plain text only, a
legacy **draft-save** (not legacy send) can be used; exact readback and typed
selection precede review. Uncertain save stops automatic save/submit and retains the editor, directing
the owner to Drafts rather than a repeated create. Explicit close warns that
no more save occurs, and offers local subject/text copy. Every send mode
(including legacy after schema rollback), and legacy Retry, re-reads the
current Owner’s local proof for the effective draft ID immediately before
submission; matching proof denies any send and offers lookup only, even
if a storage event has not arrived. Existing nonempty Bcc cannot be changed via this preparatory legacy
save: V1 returns presence only; unchanged visible Bcc is checked against the
full saved list at V2 preflight. The review dialog displays the final body,
signature and roles, visible Bcc, Reply-To and ordered attachments. Cancel
retires the in-memory grant without posting. Confirm writes minimal proof
before exact once POST. Accepted is not delivered; unknown and missing
receipt remain visibly pending and allow only explicit scoped GET, including
after reload. Browser storage is origin-specific and Owner-partitioned; a
storage failure denies confirmation. Source-only local fixture tests use
synthetic Workerd and a disposable browser, no real provider traffic.

Typed original-source Reply All/Forward, rich HTML, verified large
body rewrite and complete Bcc editing support must
preserve the existing user workflow without reducing privacy or silently
downgrading content. No claim of Web send parity until those gates and
isolated synthetic PRE/physical browser acceptance are complete. Actual
hosted migration remains blocked by old production inbound writers sharing
PRE, Web compatibility and independent rollout approval.

## Authoritative Web single Reply (F3A, source-only)

The same Inbox Reply action probes the authenticated current mode. Legacy
42–52 retains its existing editor; a matching uncertain earlier typed
creation proof blocks repeating that source even after schema rollback.
Newer mode uses exact managed recipient address/domain, scoped V1 selection
revision and strict direct-reply availability (or independently eligible
strong historical proof). No From/SMTP fallback. The user explicitly chooses
quote inclusion and reviews the derived one recipient before creating a
draft; preview itself performs no mutation. This Web tranche additionally
requires a canonical non-null RFC parent and References ending in that
parent. A valid original without Message-ID cannot safely be distinguished
from a manual draft after reopening, so it is refused before creation until
a durable source-lineage contract exists. Reply All has legacy parser
semantics without the complete single-reply authority proof and remains
explicitly unsupported in real mode, pending its own review.

Confirmed create uses the existing UTF-8 candidate digest and exact request
SHA. Store minimal Owner/origin-partitioned source ID, operation, sender
coordinates and digests before POST, never original body or recipient
content. An immediate exclusive browser source lock rejects competing tabs
without queueing another creation. Unknown result means exact original
creation GET only (no repeated POST). Exact receipt, typed selection and
active draft receipt/RFC fields verify the created draft. A persistent
lookup proof alone cannot authorize sending as a source-verified reply:
only the original in-process verified creation can issue that grant. A
recovered draft after reload is surfaced with the source-send gate closed.
An ordinary Drafts reopen also cannot enter the manual real-send path: its
non-null stored RFC parent/References require source authority.
The current verified editor locks From and the single recipient, retains
canonical references and allows text/ordinary newly uploaded attachment
editing. Subsequent real review must recheck the exact owner, reply draft,
managed sender, recipient and thread; no auto-send. Existing large-body
proof and persistent source-provenance gates remain separate.

Actual isolated Workerd55/Chrome fixture ingests synthetic MIME, refuses
explicit empty Reply-To, verifies genuine strong historical source, creates
a confirmed reply draft, edits response text, submits exactly once through
intercepted synthetic provider with expected Reply-To and RFC parent, and
loses a historical create ACK then reloads/GETs its original draft without
granted send authority. No live account, external provider or deployment.

Schema56 source-only typed origin and durable create recovery are documented in [draft lineage](./draft-lineage-v2.md). New real submission requires complete 56, immutable typed manual/single Reply/Forward origin and exact current review; unknown and Reply All cannot dispatch. Signed evidence remains independently available on 55/56. No shared PRE/production migration or deployment is approved.

## Typed Web manual draft core (F2B.1)

The dormant Web adapter separates scoped draft editing from send capability.
Schemas 53–56 use the exact authenticated modern mode, not a successful send
capability probe; legacy schemas never enter these typed writes. New Compose
requires an explicit manual-new intent before it fetches current
server-approved sender choices and calls V1 typed create. Missing draft ID
or empty RFC metadata does not imply manual origin; existing-draft intent
requires an actual saved ID. A legacy Reply/Forward editor cannot become a
manual create merely through missing source metadata. An existing draft pairs
an active detail receipt with current typed selection (owner, sender/domain, revision, canonical body, visible
recipient roles, attachment IDs and pins). There is no write for unchanged
state, no legacy save fallback, no HTML downgrade, and no guessed Bcc. An
omitted Bcc field preserves it; a deliberate explicit replacement can be
patched. If typed Bcc presence and active detail disagree, stop before write.
The canonical text is preserved rather than adopting the legacy detail's
trimmed/untitled presentation.

A single-use plan reserves a minimal origin-partitioned proof before its
one write; an immediate owner-wide Web Lock denies concurrent writes without
queueing them. The proof stores IDs/operation/revision coordinates and
SHA-256 commitments and the exact issued schema, never body, subject,
recipient list, sender names or file names. Exact creation/PATCH receipt and
current canonical readback are both required to settle. Lost, malformed, stale or mismatched outcome keeps the
proof and only allows the original scoped GET. Reload never reissues the
write. Browser storage or lock unavailable fails closed. A receipt is an edit
receipt, not send authority. On schema56 a current exact classifier is also
read; manual typed create requires manual lineage. A 56-issued uncertain
create only uses the durable V2 creation GET, checks the original operation,
request digest, owner and manual kind, and verifies the current lineage and
content before adopting an active draft. An inactive committed tombstone can
be explicitly acknowledged without reopening or recreating. A 53–55-issued
proof retains its original V1 lookup even if the schema advances; neither a
56-to-earlier rollback nor a missing durable result allows a fallback/retry.
PATCH keeps its original V1 receipt. The proof format is not shipped to
users yet; an incompatible local proof without issuedSchema fails closed.

This core is not yet wired into the actual composer. The next source batch
will route all explicit modern saves/attachment preparation/final review
through it and disable silent legacy autosave in modern/unknown modes, while
preserving legacy behavior. Stage B binds durable lineage to schema56 send claims in backend source; Web UI integration and actual rollout remain separately gated. Old drafts with unknown lineage
cannot become manual solely because thread fields are empty. No deployment or
actual mail is authorized by this source work.

After Stage B, the default and explicit `--closed55` rendered fixtures prove
that a new schema55 send is denied with visible draft, CC/Bcc and file intact,
and an exact historical unknown receipt remains GET-only. `--reply55` still
exercises authoritative draft creation, source lock, malformed/missing parent
and lost-create-ACK recovery, but now requires **zero** new sends or old fallback.
The prior positive 55 screenshots/results describe the pre-Stage-B source only.
Actual positive schema56 UI send needs the separately reviewed typed editor
integration; the backend's own actual schema56 synthetic provider harness is
independent evidence, not physical UI or real provider acceptance.

## Explicit typed saves in the Web composer (F2B.2, source only)

The existing New Compose and Drafts editor reads a fresh authenticated send
mode. Schemas 42–52 retain legacy autosave and explicit actions; unknown mode
does not authorize any automatic save. On 53–56, autosave is disabled and
Save, Save and Close, explicit attachment preparation and an enabled Send
review use only the typed draft client. New manual creation requires both
the actual New Compose editor and explicit manual-new intent. An existing
saved draft uses the current strict typed selection/active detail; rich HTML,
legacy source without a saved typed draft, and copy/overwrite shortcuts do
not silently downgrade or create another draft. Modern original-source
Forward and Reply All remain separate reviewed features.

Every mutation rechecks current editor/session and minimal stored proof for
the effective/original draft. Where Web Locks are supported, legacy rollback
writes and modern confirmation also use the same immediate owner mutation
lock as typed save. New typed operations require this lock. A pending typed
create/patch never becomes permission to use legacy send. A legacy browser
without Web Locks cannot start new typed operations; existing old workflows
still read proof before any write. Actual attachment upload, rename, remove
and cancellation cleanup run under the same owner lock, recheck exact
editor/draft revision and fresh persisted typed/reply/send proof immediately
before the request. A preparatory save alone is not admission. Single
mailbox trash/permanent removal checks exact protected draft or Sent ID;
unbounded thread/empty-trash removal is deferred when pending proof could
cover an affected item. Source reply creation uses the same owner lock.

The existing footer/pending strip offers only exact original receipt lookup
for uncertain typed save, with saved state verified by current canonical
selection. A positive own-editor recovery adopts exact saved metadata;
if later keystrokes happened it merges only persisted coordinates and keeps
the newer unsaved values. A different editor or tab never loses its local
text because an unrelated draft was recovered. Lookup never sends. A durable
inactive create receipt requires explicit acknowledgment, not reopening or
recreating. No invented mailbox metrics: typed writes refresh actual mailbox
state.

On schema56 an enabled real review checks server lineage: manual for
New/manual draft, reply for the same verified single-reply editor only.
Reopened source and unknown/Reply All stay closed to real send until their
own lineage-aware editor is reviewed. The final current typed readback,
explicit recipients including Bcc, exact text/attachment pins and independent
V2 preview/confirmation remain authoritative and distinct from delivery.
The backend derives its exact lineage pin, never a client-supplied kind.
Source-only local synthetic UI verification is not external mail acceptance.

Hosted shared PRE/production migrations and deployments remain blocked until
the full compatibility/rollout gates are proven. Rich HTML, authoritative
forward and original-file copy, reopened source editors, and physical native
acceptance remain separate work; no claim of full production Web parity.
Modern attachment retry/cancel within the current editor does not imply
reopened pending/failed attachment recovery: the typed readback accepts only
ready file pins, so this case must remain visibly unavailable until an exact
scoped recovery flow is reviewed. The backend still enforces schema and
revision at write time; changing hosted schema under an active old Web
session is not an accepted rollout plan.

## F3B.1 typed text-only Forward core (source only)

Schema56 provides a distinct typed Forward path for the current exact active
Inbox or Sent row and its managed recipient/sender identity. Selection is
read-only, then the explicit Forward text preview is verified against the
same revision and identity. It carries **no recipients, RFC reply thread or
original files**. The one-use preview builds the existing forward candidate
digest and a separate confirmed typed create plan. No legacy compose or send
is reachable from this core.

A `forward-create` typed proof reuses the existing durable owner-scoped store
and mutation lock, containing only the operation/request and expected content
commitments and draft/identity coordinates, without source text or recipients.
Only schema56 can issue or recover this proof. Recovery is the exact durable
create receipt GET and fresh canonical active draft selection/classifier of
`forward` (or a non-adoptable inactive tombstone); no fallback to manual,
legacy save, another create or a provider call. Prior manual/PATCH proof wire
and behavior are unchanged. A closed or stale proof does not authorize
another write.

The core is not yet wired into the rendered Forward action. The next bounded
UI tranche will require explicit recipient input and fresh server lineage
review, including reopened drafts; original-file copy and pending attachment
recovery remain separate. Hosted schema changes, actual delivery and full
Web parity remain outside this source tranche.

## F3B.2 rendered Forward and lineage-aware draft reopening (source only)

On schema56, the existing Forward command opens a read-only text preview,
with the actual managed sender, empty recipients and a clear notice that
original files are not copied. Cancel performs no create; Create forwarded
draft commits the existing one-use typed plan under the owner lock. Only an
exact active verified result enters the editor. A lost response uses the
existing pending-save strip and exact durable operation lookup, not another
create. Recipients are explicitly entered and current exact typed values are
reviewed again before V2 confirmation. Original-file copy and pending/failed
attachment recovery remain separate rollout gates.

Opening a typed Drafts row now derives its editor label (ordinary, reply,
forward) from the current verified server classifier. This label is not
authorization: before V2 review, the current selected draft's exact
owner/identity, revisions, immutable lineage, body, recipients (including
any explicit CC/Bcc and Reply-To), RFC thread and ready attachment pins
must all agree, and an explicit save receipt must agree if user edits changed
the payload. A verified source may be reopened after reload without an
ephemeral local creation grant. Unknown/Reply All lineage, an unsupported
body, arbitrary caller-supplied thread or mismatched mode cannot become
manual or verified source. A current direct single Reply still retains its
existing more restrictive local editor controls; reopened drafts display the
actual visible roles for independent review. Earlier schema dispatch remains
closed, legacy <=52 behavior unchanged. No automatic send, provider replay,
hosted migration or release is part of this source change.

## Durable single Reply create recovery (source only)

A new schema56 single Reply proof records version2 and issued schema56, bound
to the exact current source preview's server mode/owner, original operation
and request/content commitments. The initial active creation receipt must
also classify as reply. A lost response allows only the durable exact
create-operation GET while the current service is still schema56. Current
active draft selection, identity, canonical single recipient/text/thread,
zero hidden roles or files, and reply lineage must all match the original
commitment. It never recreates a draft or recovers an ephemeral source
grant. A verified inactive receipt is a tombstone: acknowledge it explicitly
without adopting or recreating a draft.

Old V1 proofs remain exact transient V1 lookup only; they have no issued
schema and must not be guessed into the durable contract, even on a newer
server. A new V2 proof cannot fall back during rollback, to legacy create,
or to resend. No expansion of the current Web single-reply source criteria
or Reply All, no hosted migration or real provider activity.

## F3C.1 typed original-file copy core (source only)

A positively observed, direct schema56 Forward creation returns a bounded
same-window editor binding to the exact original source selection and new
forward draft ID. A durable lookup/reopen does not recreate that binding.
It is an editor UX restriction, not a substitute for server authorization:
the existing server copy command independently enforces current owner,
managed identity, exact source coordinates/revision, native file identity
and bytes, current destination revision and CAS.

The user-visible original-file summary contributes only its ID, name,
type, size and optional digest to a read-only one-file verification. The
server returns an exact copy revision, which is retained with the selection.
No browser download or re-upload is used. Before preparing an explicit
copy, the caller must supply its exact observed saved destination. The
independently read current destination must still classify as forward and
match the original managed identity and that saved snapshot, including
canonical body, all recipients, revisions and ordered ready-file pins.
A newer other-client edit does not become an implicit copy destination. The shared one-use typed plan and owner lock save a
`forward-copy` proof before the single copy request. Its domain-separated
commitment covers the prior canonical draft plus the selected file metadata;
the exact add receipt and fresh typed readback must supply the new appended
ID, matching byte digest and unchanged previous ordered pins/content. Once
admitted, the original file ID cannot be copied again in that same editor
binding (also while outcome is unknown).

The original scoped attachment-operation GET is the only recovery; no
copy replay, cleanup deletion or fallback. That existing receipt expires,
so an aged unverified outcome remains visibly unresolved rather than being
guessed. Reopened/historically recovered forwards retain current draft
editing and new local attachments, but cannot infer lost original-source
context from lineage or local proof. A fresh, explicitly created forward
can choose original files. Rendered file-selection/copy controls are the
next tranche; no live changes, real mail or hosted migration.

## F3C.2 rendered original-file forwarding (source only)

A directly observed Forward create may show eligible, user-visible original
file summaries in the same live composer. No original file is included
by default. Each row has a separate read-only verification and explicit
**Save and copy attachment** confirmation. The latter saves the current
editor (including explicit recipient fields and body), then passes the
verified saved snapshot into the F3C.1 copy command. The current editor is
locked during the operation. The owner, source binding, draft identity,
workspace URL and authentication generation must remain current. Other
proof lanes are refreshed before the save and under the copy admission
lock. The source file is not downloaded to the browser or uploaded again.
The exact server receipt and current typed readback determine the appended
file; authorized ordinary draft attachment actions remain unchanged.

An uncertain copied-file outcome retains its exact operation proof and
locks mutations until receipt lookup establishes the result (GET only).
No automatic retry, cleanup or fallback follows an unclear result. A new
editor, navigation, logout, or historical recovery cannot resurrect the
original-file grant. Reopened current forwards can still edit and send
known saved files, or add local attachments. Aged transient copy receipts
may remain unresolved; no new original-source grants are inferred from
lineage. Modern HTML, Reply All and failed/pending attachment recovery
remain separately gated. No hosted migration or real provider activity.

## F4A ready-file typed add, rename and remove core (source only)

For verified modern schema53–56, explicit ready-file actions use the existing
binary-framed composition attachment endpoint. The exact previously observed
saved draft must still match current owner, managed identity, target,
revision, body generation, attachment revision, every recipient/body field,
lineage and ordered ready-file pins. A newer saved draft is never silently
substituted. Metadata is a bounded UTF-8 JSON frame (four-byte big-endian
length), followed only by the exact new file bytes for add. Add bounds are
8 MiB per file, ten files and 12 MiB total; names/MIME match server rules.
Rename and remove use a zero-byte payload and an exact current attachment ID.

The existing owner lock and one-use typed plan retain only the full frame
SHA-256 and domain-separated expected readback commitment before a single
POST. The proof includes its actual schema and previous revisions, not the
file bytes, name, recipient addresses or draft body. The exact operation
receipt must match the action, designated attachment, revision increment and
current readback. Add verifies the server-generated final appended ID and
all earlier pins; rename/remove verify the expected ordered result and the
receipt ID. All preserve the exact canonical content, body generation and
lineage. The original scoped attachment-operation GET is the only recovery
and requires the issued schema. No retries, auto deletion, fallback to an
older schema or legacy attachment endpoint. Aged/unavailable receipts remain
unresolved. No new backend migration or real-provider activity.

This core is not yet used by the rendered composer. Legacy42–52 behavior is
unchanged. Rendering the modern ready-file actions is a separate batch;
historical uploading/failed rows require separately reviewed scoped recovery
and are not made sendable by this change.

## F4B rendered modern local ready-file editor (source only)

The live editor retains its own last independently verified typed saved
snapshot, separate from locally edited recipients and body. Adding a local
file explicitly saves the current draft (and committed valid recipient
chips) first. Rename and remove instead apply only to that exact previously
saved file snapshot, preserving unsaved local text. A fresh mode proof is
required before any operation, including the attachment preparation save. A changed owner/schema/lane stops before any draft or file write; only verified legacy42–52 uses the original
XHR/progress/cancel path. Modern53–56 uses the F4A binary operation and
owner lock, never a legacy attachment mutation or inferred replacement
draft. Chosen filenames must already meet the server rules, rather than
silently changing after selection; absent/noncanonical browser MIME falls
back to application/octet-stream.

The exact verified result advances saved attachment metadata only. Uncertain ready-file recovery also merges metadata against the actual saved baseline, including text that was already dirty before admission. A
later local edit, closed/replaced composer, changed authentication or
other-client destination cannot adopt an old result. An admitted operation
with lost/uncertain response keeps its exact proof and is checked only by
the original scoped GET. It cannot be automatically retried, canceled or
compensated by deleting a file. The local upload queue does not retain a
retry button for an admitted add, and an unadmitted local failed item can
be discarded without a server DELETE. After recovery the same verified
active draft can continue editing. The existing shared proof checks also
cover the modern attachment operations, legacy rollback path, and
mailbox-level deletion gates.

Historical unready file recovery, HTML and Reply All remain separate rollout
gates. No hosted migration, deployment, or genuine provider activity.

## F4C.1 definitely-failed historical attachment recovery (backend source)

Normal typed composition and real-send selection still reject incomplete
active files. A separate, modern53–56 authenticated endpoint
`/api/workspace/composition/v1/attachments/recovery/selection` accepts only
an exact current managed draft target and returns a bounded recovery
revision (`fr1...`), current draft revisions, ready count, and safe
summaries of definitely failed files. The revision binds the current
schema, authenticated D1 projection, generation, identity and file metadata.
It is not a send or ready-file integrity proof. If any active upload exists,
status is `uploading` and no failed-file choices are offered; malformed,
shared, foreign or out-of-scope data fail closed. `clear` means only the
incomplete-file metadata gate is clear, not that ready R2 objects are valid.
No body, hidden recipients, storage coordinates or raw object bytes leave
this endpoint.

An explicit `POST .../recovery/abandon` identifies exactly one current
failed file, the issued schema, recorded recovery revision, draft revision
fields, unique operation ID and `confirm:true`. The transaction uses the
existing attachment-operation ledger, atomically increments the exact
draft attachment revision and marks that exact failed row `delete_pending`.
Other files, roles, subject, body and lineage are untouched; another active
upload or reserved real-send intent blocks the command. No R2 object is
read or deleted by this caller and no retry/recreate is issued. Its durable
cleanup reference is retained for the existing independently authorized
cleanup workflow. The exact remove receipt is available through the existing
scoped attachment GET, including while other failed siblings remain. Lost
acknowledgment permits lookup only; expired/unavailable receipts remain
unresolved. A repeated exact operation can only read its existing receipt,
not abandon another file. The old legacy and typed ready-file routes are
unchanged. No schema migration is required for the new endpoint.

Client recovery UI and historical `uploading` recovery remain separate;
ordinary typed entrypoints cannot bypass the ready gate. Source/local
synthetic tests only, no live deployment, migration or mail.

## F4C.2A failed-file Web recovery client (source only)

A dedicated client verifies the minimal recovery selection from a current
managed Drafts row, exact owner/schema/target and bounded failed summary.
The returned choice is in-memory and consumed by preparing one explicitly
confirmed failed-file abandon. Uploading, clear, stale/forged or foreign
selections cannot create a plan. It shares the existing owner mutation lock
and typed draft proof store (kind `failed-abandon`), retaining only scoped
IDs, actual issued schema, request SHA-256 and a domain-separated expected
metadata commitment. No file names, private body, recipients or object bytes
are persisted. The commitment verifies the exact receipt action/attachment
ID, unchanged body generation and ready count, ordered remaining failed
summaries, revision increment and resulting failed/clear metadata status.

One JSON POST can follow a positively saved proof. An uncertain response
leaves that proof active; only the exact issued-schema scoped attachment
GET and fresh recovery selection can settle it. No resend, legacy fallback,
cleanup or expiry reset. The ordinary typed-draft receipt lookup explicitly
refuses to adopt a recovery proof as a normal draft, even after metadata
status becomes `clear`. A later user action must independently read the
current normal typed draft and ready object pins before editing or sending.
No rendered caller yet; the explicit recovery panel and its separate proof
lookup UI follow in the next batch. No deployment or genuine mail.

## F4C.2B rendered failed-file recovery panel (source only)

An explicit current Drafts edit action enters the recovery panel only after
the normal strict typed open verifies the current managed active detail and
finds a bounded, well-formed incomplete-file projection. Generic auth,
ownership, malformed-detail or ready-object verification failures do not
trigger this fallback. The independently authenticated recovery selection,
current editor/session and owner mutation lock guard each file choice.
Uploading is read-only; one definitely failed file can be explicitly
confirmed for abandonment while all ready files, body and other files remain
untouched. Pending typed, source and real-send proofs block admission.

After a lost acknowledgment the panel and the persistent pending strip
offer only the exact issued-schema GET to check the original operation,
not another abandonment or upload. The recovery result is a metadata
selection, never a normal draft. A clear selection stays in the panel
until an explicit independent normal typed open verifies the current draft
generation, identity and ready file pins. No automatic editor adoption,
send, physical object cleanup or legacy fallback. Historical uploading
recovery remains unsupported; no production or shared PRE migration or
deployment is authorized by this source work.
