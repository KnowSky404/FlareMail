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

0056 is append-only and retains all earlier records and migration bytes.
It replaces only the version-specific balanced delivery insert trigger's
marker/name and adds immutable typed-origin storage. Stage A allows the
normal safe typed compose/file/selection operations on schema56 while new
real-v2 send, signed callback and delivery lookup are **closed** there even
under explicit runtime provider config. Existing 53–55 send receipt recovery
continues; previous schema55 contract is unchanged by this source-only step.
Stage B must bind the exact verified lineage to the immutable V2 claim/handoff,
reject unknown and Reply All for actual dispatch, close new dispatch on55,
and restore historical delivery lookup/callback on the new schema before
any activation. Do not migrate shared PRE or use this intermediate source as
a production deployment. The legacy direct send route remains blocked on
53–56. No deployment, actual email, real provider credential, or migration of
existing services is authorized by local synthetic evidence.
