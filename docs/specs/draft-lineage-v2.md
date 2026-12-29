# Schema56 durable typed draft origin (stage A, source only)

A verified typed manual create, single Reply, Reply All or Forward records its
classification in `workspace_draft_lineage` **in the same D1 batch** as the
draft and its existing transient create receipt. Prior drafts have unknown
origin. A nullable Message-ID is not proof of manual composition, and the
ordinary draft save route never grants a lineage marker. No automatic
historical inference/backfill, and no content, source coordinates, recipient
address or header is persisted in this record: only the owner/draft/operation,
exact original request SHA, classification, timestamps and three source proof
hashes (source target, source revision, reviewed candidate; null for typed
manual). This is server-controlled provenance, not cryptographic proof against
a compromised database administrator. The original message need not remain
present and edits do not erase origin.

## Read-only API, current authenticated workspace owner

- `POST /api/workspace/composition/v2/draft-lineage`: exact JSON
  `{ownerUserId,target,revision}` using the current typed active draft selection.
  Response data `{version:1,action:"draft-lineage",ownerUserId,target,revision,kind}`
  where kind is `manual|reply|replyAll|forward|unknown`. On supported pre-56
  schemas, origin is unknown; invalid shape is 400, stale/unavailable scoped
  selection 409, missing storage/readiness 503. No source body/identity or
  hidden recipients are returned. Explicit selection only.
- `GET /api/workspace/composition/v2/create/operation`: exact original
  `X-Composition-Operation-Id` and `X-Composition-Request-SHA256` headers,
  no query or legacy idempotency header. Response data
  `{version:1,action:"draft-lineage-create",outcome:"committed",ownerUserId,id,operationId,requestSha256,kind,draftAvailability}`.
  Availability is `active|not-active`; an active draft needs a fresh typed
  selection before editing. Missing/foreign 404 is not permission to retry;
  digest mismatch 409. Only current scoped owner can read. Durable lookup
  remains possible after the original V1 24-hour receipt expires; persist
  original operation and SHA, not raw Bcc/request body.

V1 wire, create receipt expiry and earlier schema contracts are unchanged.
Tombstones and origin are permanent; ordinary edit can change body, subject,
recipient, identity and attachments, not server-derived RFC origin metadata.
Lineaged draft deletion or trash does not recreate the operation. An omitted
RFC field in legacy edits preserves the original; conflicting explicit fields
are rejected. No message is created on read.

## Activation fence

0056 is append-only, preserving all earlier migration bytes.
It replaces only the version-specific balanced delivery insert trigger's
marker/name and adds immutable typed-origin storage. Stage A shipped source
storage and read-only classification; Stage B closes new real dispatch on55
and requires complete56 with current verified manual, single Reply, or Forward.
Unknown and Reply All are denied **before** rate consumption or reservation,
even if ordinary draft edits remain possible. An old unclassified draft may be
edited/read or consciously replaced by a new explicitly typed manual draft;
no silent backfill or automatic resend.

The server's current staged-send projection includes the original immutable
lineage pin. It is excluded from the existing ordinary V1 editor revision
to preserve exact selection compatibility, but included in the existing
opaque object-pins SHA in both preflight and confirmation. The SQL reserve,
stage and claim boundary match the full pin alongside source/identity/current
payload; post-consume handoff rechecks the permanent lineage row against the
same owner/draft and pin. No source hash or raw origin content is returned on
the send wire. This pin does not substitute for current explicit user review
of recipients, body, attachments and sender.

Submission receipt recovery at 53–56 and distinct signed at-least-one-recipient
delivery evidence at 55/56 are unchanged in semantics. Existing 53/54 accepted
facts remain readable by exact receipt, and delivery evidence is available after
an appropriate compatible upgrade. Callback cannot grant or retry a send.
Legacy direct send remains blocked on 53–56; prior 42–52 contract unchanged.
No user-facing production rollout, real provider access, hosted migration, or
deployment is authorized by these synthetic local tests. Shared PRE still uses
an older production writer and must not be migrated until all actual writer /
Web / Apple compatibility and isolated acceptance gates pass.
