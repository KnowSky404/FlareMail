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
supported 42–52; `real-v2` for supported 53–55. Schemas 53/54 are receipt-only for real send; the separately reviewed complete
schema55 configuration is required for new capability/preflight/confirm. Unsupported schema,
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
legacy direct endpoint on 53–55.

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

Typed original-source Reply/Reply All/Forward, rich HTML, verified large
body rewrite and complete Bcc editing support must
preserve the existing user workflow without reducing privacy or silently
downgrading content. No claim of Web send parity until those gates and
isolated synthetic PRE/physical browser acceptance are complete. Actual
hosted migration remains blocked by old production inbound writers sharing
PRE, Web compatibility and independent rollout approval.
