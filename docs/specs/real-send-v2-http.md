# Confirmed real-send v2 HTTP contract / 原生真实发送 v2

R3, **default closed**. This source tranche does not authorize deployment,
provider calls, production migration, a live PRE or TestFlight. It exposes
only the independently confirmed schema-56 typed lineage intent flow, distinct from the
legacy API and the local fake confirmed-send v1. A signed delivery event
association is a separate required rollout gate; an accepted provider ID is
not a delivery claim. See [durable intent and observation](real-send-v2.md).

## Runtime policy

The authenticated, current singleton Owner session and exact real storage/trigger/clock gate must pass for every call.
New claims, handoffs and provider dispatch require complete schema 56; existing submission receipt lookup remains supported at 53–56. Schema56 requires verified typed origin; existing 55 submissions remain lookup-only and signed delivery evidence remains independently available at 55/56.
Capability, preflight
and confirmation additionally require all of the following **server-side**:

- `REAL_V2_ENABLED` exactly `true`; `REAL_V2_PROVIDER` exactly `resend`;
  `REAL_V2_OWNER_USER_ID` exactly the current Owner ID; dedicated
  `REAL_V2_RESEND_API_KEY` with valid canonical syntax, distinct from any
  old `RESEND_API_KEY`. Additionally `REAL_V2_WEBHOOK_ENABLED` exactly
  `true` and dedicated canonical `REAL_V2_RESEND_WEBHOOK_SECRET` (Svix
  `whsec_` key, distinct even at decoded byte level from legacy webhook
  secret). No secret value or endpoint is returned to clients.
- Actual exported handlers allow only `APP_ENV=preview|production` under
  this explicit policy. Dedicated source test factory accepts `test` or
  `development` only with injected synthetic transport; no request field or
  runtime binding selects that factory.
- Legacy `OUTBOUND_PROVIDER` must be absent/unconfigured; no legacy
  configurable base URL. Fake flags, auto-reply and automatic inbound mail
  notifications must be absent or exactly false. The legacy direct send and
  retry entrypoints on schemas 53–56 must remain unavailable; existing <=52
  behavior is outside this real-v2 contract. Real-only Web send parity and
  actual signed webhook acceptance are required before changing incumbent production.
- All mutations require same-origin `Origin`; no `Idempotency-Key`, query,
  client provider/sender/body override or receipt headers on a POST. Strict
  JSON UTF-8, no encoding/BOM/duplicate members, maximum 32768 bytes, exact
  declared length where present. The actual adapter uses the fixed official
  endpoint and no redirect or repeat. Config and cancellation are checked
  before rate/irreversible reservation, before claim and handoff, and before
  the provider call. After a durable intent an interrupted operation is
  resolved only by lookup, never by releasing or replaying its key.

## Wire contract

All responses use the standard `{ok:true,data:...,requestId}` private,
no-store envelope. These routes do not accept arbitrary MIME or attachment
bytes; the existing save/file paths first create and pin the authoritative
server draft. Existing client code must never fall back to legacy send or
fake v1.

`GET /api/workspace/composition/v2/send/preflight` (no query, body or receipt
headers) returns the configured capability only:

```json
{"version":2,"action":"real-send","simulation":false,"available":true}
```

This is **not** a sender/draft/attachment/system/provider readiness proof.
The caller must obtain a current draft selection, then explicitly request
its exact preflight and show the returned final preview to the user.

`POST /api/workspace/composition/v2/send/preflight` requires exactly:

- `ownerUserId`, `target:{entityKind:"draft",id,folder:"drafts",addressId,domainId}`
- `operationId:"real-v1.<lowercase UUIDv4>"`, `revision` (64 lowercase hex),
  `expectedUpdatedAt` (exact selected value), `bodyRevision` (ID or null),
  `attachmentRevision` (nonnegative safe integer), `attachmentIds` (ordered
  unique IDs, at most 10)
- `to`, `cc`, `bcc`: explicit canonical `{name,email}` arrays with lowercase
  mailbox and exact roles. At least one To, at most 50 total unique
  recipients, bounded serialized addresses. Stored Bcc is never revealed;
  the user must re-enter or explicitly clear it and save the draft first.

Read-only response `data.preview` has exact fields:
`version:2`, `simulation:false`, `entityKind:"draft"`, `folder:"drafts"`,
`ownerUserId`, `operationId`, `id`, `addressId`, `domainId`, `revision`,
`identityRevision`, `from`, `to`, `cc`, `replyTo`, `subject`, `text`,
`messageId` (RFC Message-ID), `inReplyTo`, `references`, `attachments` (ordered
`{id,filename,contentType,size,sha256}`), `bccCount`, `payloadSha256`,
`objectPinsSha256`, `previewSha256`. Thread fields may be null. The body is
final server plaintext including managed signature (<=1 MiB UTF-8); each
file is <=8 MiB, <=12 MiB combined and verified from current server storage.
The Bcc text/list never appears in the response. The digest uses the existing
exact length-prefixed UTF-8 `flaremail-confirmed-real-v2` domain and golden
vector in the durable spec (local Bcc and the two opaque digest fields included).

`POST /api/workspace/composition/v2/send` accepts exactly the same preflight
fields plus `confirm:true` and that exact `previewSha256`. The client must
retain the exact confirmation bytes only in memory for the single handoff and
durably record their SHA-256 plus operation correlation before that handoff.
Never persist a raw replayable body or Bcc payload. Do not repeat or
automatically retry the POST. The backend regenerates the preview,
verifies identity and scope, reserves/claims atomically, and only the new
acknowledged claim can hand one frozen prepared request to the provider.

`GET /api/workspace/composition/v2/send?entityKind=draft&folder=drafts&id=<draftId>`
accepts exact `X-Composition-Operation-Id` and `X-Composition-Request-SHA256`
(original confirm request bytes, 64 lowercase hex). This is an authorized
read-only lookup of the existing operation. It works even after the dedicated
provider key or real-v2 flag is removed, provided the current Owner/session
and storage are still valid. Never use an old operation under new actor,
draft, account/instance or bytes.

Confirm and lookup return `data.operation`:
`version:2`, `action:"real-send"`, `simulation:false`, `ownerUserId`,
`entityKind:"draft"`, `folder:"drafts"`, `id`, `messageId` (local Sent ID or
null), `operationId`, `requestSha256`, `previewSha256`, `outcome`
(`unknown|accepted|rejected|stopped`), `reservedAt`, `claimedAt` (nullable),
`draftConsumed`, `handoffObserved`, `observedAt` (nullable), `reason`
(nullable), `remoteStatus` (nullable), `providerMessageId` (nullable), and
`retryAllowed:false`. No message body, recipient, provider payload, key,
response content, executor/fence or credential. A 404 `REAL_SEND_UNCONFIRMED`
does not prove a write failed or authorize new send. `REAL_SEND_UNKNOWN` and
`REAL_SEND_UNAVAILABLE` are non-retryable 503; stale/inconsistent pins give
409 `COMPOSITION_CONFLICT`; invalid wire 400, auth 401, origin 403, size 413,
media 415, and rate limit 429. Pre-submit cancellation returns 409
`REAL_SEND_CANCELLED`; after a durable reservation, the receipt remains the
truth. Lookup is the only recovery after a potentially attempted confirm.

## Separate signed delivery evidence (schema 55/56 only)

`POST /api/webhooks/resend/real-v2` is the dedicated machine-signature route;
only that exact path is exempt from user session/CSRF. It accepts raw UTF-8
JSON (max 256 KiB, no BOM, compression, partial content, duplicate members,
malformed or mismatching lengths), canonical Svix ID/timestamp and bounded
`v1` signatures with a 5-minute signature window, verified against the
original bytes before interpreting the event. Subscribe only to
`email.delivered`: a canonical provider UUID, UTC millisecond event time,
and one valid recipient in `data.to`. No recipient, subject, event body,
header or key is persisted or returned. The handler stores one digest-pinned
observation against the exact immutable accepted real result and single
submitted attempt only; it never uses a subject, recipient, RFC message-ID,
or timing heuristic to match a send.

- 200 `{ok:true,result:"observed"|"duplicate"|"already_observed"}`: first
  evidence, exactly replayed signed event, or a separate valid observation
  for the same already-observed ID. 409 `REAL_DELIVERY_CONFLICT` for a
  conflicting identity/body. 400 invalid JSON/event; 401 signature invalid or
  expired; 413 too large. 503 for unavailable policy/storage or an early /
  unknown provider UUID. The latter requests a **notification-only** retry;
  never resend the email. No local pending queue or new send authority.
- The old `/api/webhooks/resend` remains unchanged on <=52. On 53–56, it
  processes only exactly identified historical legacy sends or their unambiguous older attempt IDs, ignores new V2
  or unknown provider IDs without touching its event store, and cannot supply
  real-v2 delivery evidence.
- `REAL_V2_WEBHOOK_ENABLED=true` and its independent key/Owner/provider
  policy allow existing evidence after `REAL_V2_ENABLED=false` or removal
  of the dispatch key. Conversely, disabling or invalidating the callback
  configuration blocks new sends. No real callback has been configured.

`GET /api/workspace/composition/v2/send/delivery?entityKind=draft&folder=drafts&id=<original-draft-id>`
uses the **same** original `X-Composition-Operation-Id` and
`X-Composition-Request-SHA256` plus current Owner session as submission
lookup. Schemas 53/54 return 503 for this route (historic submission lookup
still works). A successful exact schema-55/56 lookup uses `data`:

```json
{"version":2,"action":"real-send-delivery","simulation":false,"ownerUserId":"owner-id","id":"draft-id","operationId":"real-v1.12345678-1234-4abc-8def-123456789abc","requestSha256":"<64 lowercase hex>","evidence":{"observed":true,"scope":"at-least-one-recipient","eventAt":"2026-12-29T10:00:00.000Z","observedAt":"2026-12-29T10:00:01.000Z"}}
```

`evidence:null` means no verified evidence, not non-delivery. Submission
receipt remains unchanged, with `outcome:accepted` distinct from delivery.
There is no aggregate multi-recipient delivered status or resend action.

Provider references: [raw signature verification](https://resend.com/docs/webhooks/verify-webhooks-requests),
[per-recipient events](https://resend.com/changelog/webhook-event-visibility),
[finite notification retry/replay](https://resend.com/docs/webhooks/retries-and-replays).
If provider routing is account-wide, isolate the actual authorized sending
namespace from unrelated email traffic before enabling this callback; unknown
IDs can exhaust notification retries and lead to provider-side webhook
suspension. A failed notification should be investigated/replayed only as a
notification through separately authorized operations, never by sending again.

## Rollout boundary / 上线边界

真实发送 v2 的能力检查仅说明当前用户、配置和数据库结构支持该接口，不代表发件
身份、邮件内容、附件或供应商状态已验证。必须先保存草稿，再经服务端精确预检展示
最终正文、地址和附件，最后由用户确认一次。供应商接受不等于收件人已收到。未知
结果只能按原操作和原请求摘要查询，不自动重试，也不切回旧接口。

默认不开启。不能迁移线上共享 PRE 或使用旧生产写入器直接升级；必须先通过独立
合成环境、真实受控账号及签名回执、兼容桥、原生客户端与 Web 既有能力对齐验收，
再按批准范围开启专用配置。不得写入或复制生产密钥、开启公共测试端点或发送真实
邮件作为本源码 PR 的验证。清除启用开关后仍可查询原回执。

Schema56 source-only typed origin and durable create recovery are documented in [draft lineage](./draft-lineage-v2.md). New real submission requires complete 56, immutable typed manual/single Reply/Forward origin and exact current review; unknown and Reply All cannot dispatch. Signed evidence remains independently available on 55/56. No shared PRE/production migration or deployment is approved.
