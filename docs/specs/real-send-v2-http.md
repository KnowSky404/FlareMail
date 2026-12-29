# Confirmed real-send v2 HTTP contract / 原生真实发送 v2

R3, **default closed**. This source tranche does not authorize deployment,
provider calls, production migration, a live PRE or TestFlight. It exposes
only the independently confirmed schema-53 intent flow, distinct from the
legacy API and the local fake confirmed-send v1. A signed delivery event
association is a separate required rollout gate; an accepted provider ID is
not a delivery claim. See [durable intent and observation](real-send-v2.md).

## Runtime policy

The authenticated, current singleton Owner session and exact real storage/trigger/clock gate must pass for every call.
New claims and handoffs remain schema-53-only in this transitional source batch; schema 54 is receipt lookup only until the signed webhook gate is complete.
Capability, preflight
and confirmation additionally require all of the following **server-side**:

- `REAL_V2_ENABLED` exactly `true`; `REAL_V2_PROVIDER` exactly `resend`;
  `REAL_V2_OWNER_USER_ID` exactly the current Owner ID; dedicated
  `REAL_V2_RESEND_API_KEY` with valid canonical syntax, distinct from any
  old `RESEND_API_KEY`. No secret value or endpoint is returned to clients.
- Actual exported handlers allow only `APP_ENV=preview|production` under
  this explicit policy. Dedicated source test factory accepts `test` or
  `development` only with injected synthetic transport; no request field or
  runtime binding selects that factory.
- Legacy `OUTBOUND_PROVIDER` must be absent/unconfigured; no legacy
  configurable base URL. Fake flags, auto-reply and automatic inbound mail
  notifications must be absent or exactly false. The legacy direct send and
  retry entrypoints on schemas 53 and 54 must remain unavailable; existing <=52
  behavior is outside this real-v2 contract. Real-only Web send parity and
  signed webhook readiness are required before changing incumbent production.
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
persist original request bytes/hash before explicit confirmation, then not
repeat or automatically retry the POST. The backend regenerates the preview,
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

## Rollout boundary / 上线边界

真实发送 v2 的能力检查仅说明当前用户、配置和数据库结构支持该接口，不代表发件
身份、邮件内容、附件或供应商状态已验证。必须先保存草稿，再经服务端精确预检展示
最终正文、地址和附件，最后由用户确认一次。供应商接受不等于收件人已收到。未知
结果只能按原操作和原请求摘要查询，不自动重试，也不切回旧接口。

默认不开启。不能迁移线上共享 PRE 或使用旧生产写入器直接升级；必须先通过独立
合成环境、真实受控账号及签名回执、兼容桥、原生客户端与 Web 既有能力对齐验收，
再按批准范围开启专用配置。不得写入或复制生产密钥、开启公共测试端点或发送真实
邮件作为本源码 PR 的验证。清除启用开关后仍可查询原回执。
