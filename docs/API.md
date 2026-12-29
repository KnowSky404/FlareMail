# FlareMail workspace API

This document describes the current authenticated workspace contracts. Routes
return the standard typed JSON envelope and reject unauthenticated or
cross-owner requests without exposing mailbox existence.

## Remote MCP

`POST /mcp` serves stateless MCP with its own OAuth bearer credentials.
The Owner manages policy, grants and tool activity through
`GET /api/workspace/integrations/mcp` and its same-origin `POST`, using normal
browser authentication. The supported actions are `settings` with `enabled`
and `scopes`, `revoke` with an authorization `id`, `revoke-all`, and
`register-client` with `name` and an allowlisted `redirectUri`. Client creation
requires enabled MCP on the canonical host and returns the OAuth registration
as a private HTTP 201 response. Page tool activity with the returned `time`
and `id` cursor. See the [MCP contract](MCP.md).

## Workspace snapshot

`GET /api/workspace/session` returns the authenticated workspace snapshot. The response
contains `activeFolder`, `mailboxPages`, `metrics`, and `mailIdentityOptions`.

- `activeFolder` is `inbox`, `sent`, `drafts`, or `archive`.
- Only the active folder's first page is loaded during the initial snapshot.
- `metrics` is fetched once for the snapshot and is not repeated per folder.
- `metrics` contains mailbox counts and outbound aggregates for the full Owner
  when no identity filter is selected, or for the selected domain/address when
  one is active:
  `queuedCount`, `delayedCount`, `failedCount`, `bouncedCount`,
  `complainedCount`, and `staleDeliveryCount`. These values cover the owned
  selected scope, not only the currently loaded page. A submission is stale
  after 15 minutes in `submitting` state.
- `mailIdentityOptions` contains the Owner's configured domains and address
  choices. Address options expose lifecycle, address/domain send switches,
  Resend status and sending status, the last check time/failure flag, send
  readiness, and the selected default; they never expose provider credentials
  or remote API details.
- Changing folder loads that folder lazily. The browser reuses a session-local
  cache (16 views, 30-second freshness); stale cached lists remain visible during
  refresh, and writes/cross-tab notifications invalidate freshness. `archive` is
  a mailbox section backed by inbox rows with `archived_at`, not a persisted `folder`
  value.
- Logging out clears the client snapshot, metrics, selected message, detail
  cache, and mailbox pages before another user can log in.

## Browser authentication expiry and recovery

The browser client adds `X-Requested-With: XMLHttpRequest` to requests whose
target is the current origin and `/api` or `/api/...`, including JSON requests
and attachment uploads. It removes the header from requests to every other
origin. This is Cloudflare Access's documented AJAX signal for returning
`401` when an Access session expires instead of sending an XHR/fetch caller
through a login redirect.

On same-origin API requests, the client classifies a Worker JSON `401` with
`ACCESS_REQUIRED` or `AUTHENTICATION_REQUIRED`, an edge non-JSON `401`, or a
redirect that ends at a recognized Cloudflare Access login URL as a session
expiry. Other HTML is not treated as a login page. `403` remains forbidden;
`502`/`503`, arbitrary invalid responses, offline status, and network/CORS
failures keep separate error states.

After expiry, normal API work, polling, and compose autosave stop. The open
composer and its edits remain in that tab's memory; credentials, tokens, and
draft bodies are not copied to local storage or broadcast. The user can open a
same-origin sign-in path or retry the session check. Once another tab has
authenticated, the expired tab receives only an authentication-state signal,
then refreshes `GET /api/workspace/session` and other safe workspace GETs.
Failed writes, sends, deletions, and bulk actions are never automatically
replayed. The user must choose the action again after recovery; a send retry
continues to use the existing stable idempotency key.

## Mailbox pages

`GET /api/workspace/mailbox` accepts one `folder` (default `inbox`, or `sent`,
`drafts`, `archive`, `starred`, `label`). Supply an owned `label` ID only for
the label view. An explicit `section` must match the folder, with
`folder=inbox&section=archive` also accepted. Send each parameter once.
Use either `q` or `query` and URL-encode literal plus signs as `%2B`.
`identity` accepts `domain:<owned-id>` or `address:<owned-id>`. Unknown or
foreign identities and labels are rejected. Scope applies before pagination.

`data.page` echoes the selected view as both `folder` and `section`, the trimmed
`query`, `filter`, normalized `category`, `identityFilter`, `deliveryStatus`
(from `status`), `labelId` and `limit` (1–100, default 40). Absent identity,
status and label are null. Each row carries `ownerUserId`, `entityKind`
(`message`, `inbound` or `draft`), its stored `folder`, and the existing `source`
and `id`. Archived rows retain `folder=inbox`. IDs may repeat across kinds.
The server derives ownership from the authenticated session.

### Mailbox cursor v3

Omit `cursor` on the first page. Pass the opaque `nextCursor` unchanged in the
same Owner session with the same effective scope, including category and label.
A valid page size may change. A null cursor ends pagination. Results are ordered
by timestamp, public ID and entity kind descending, using binary comparisons.
The timestamp key keeps its exact stored spelling. Alongside canonical
`toISOString()` timestamps, v3 accepts valid UTC seconds in
`YYYY-MM-DDTHH:mm:ssZ` form. For example, a key ending in `:00Z` sorts
before `:00.999Z` in descending binary order. Adding milliseconds to a
cursor changes the boundary and invalidates its signature.
The boundary survives removal of the last row. Concurrent edits can change
membership between pages.

The cursor uses canonical UTF-8 JSON encoded as unpadded base64url (at most
4096 characters) with a session-bound integrity check. It can contain search
terms, so keep it out of logs. Empty, stale (including all v2), malformed,
altered or mismatched cursors return HTTP 400 `INVALID_CURSOR`. The server
never silently restarts the list. Refresh explicitly to begin a new search.

Mailbox list rows contain metadata and a short snippet but do not select or
return stored inbound, sent, or draft bodies. Inbound text is loaded through
the owned message detail route. Workspace sent text is loaded through
`GET /api/workspace/messages/:id/body`; the response never contains raw HTML.
Ownership is checked on every list and detail path.
`GET /api/workspace/messages/:id` returns reader metadata, including the
current Owner's applied labels in `message.userLabels`.

### Typed body and delivery reads v1

Use the row's public ID, `entityKind` and actual `folder` together. The Owner
comes from the authenticated session. Archive and Starred are views. Keep
the row's underlying folder when reading from either view.

| GET path | Accepted query combinations |
| --- | --- |
| `/api/workspace/messages/:id/body` | `entityKind=message&folder=sent`, `entityKind=message&folder=inbox`, `entityKind=draft&folder=drafts`, `entityKind=inbound&folder=inbox` (public `email:` ID) |
| `/api/workspace/messages/:id/delivery` | `entityKind=message&folder=sent` |

Body data includes `id`, `ownerUserId`, `entityKind`, `folder`, plain-text
`body`, `bodyState` and an `attachments` array (workspace message summaries
only). A verified zero-length text field gives `empty`, even when HTML exists.
Other text gives `text`. A pointed body must pass object ownership, size and
digest checks and a final check of the current entity and pointer.
Delivery `data.detail` includes `messageId`, the same scope fields, status,
result kind, last event and time, and events with only `type` and `createdAt`.
Typed responses omit Bcc, provider identifiers, raw events and diagnostics.

Partial, repeated, unknown or incompatible parameters return 400. Deleted,
quarantined, mismatched or inaccessible rows and missing delivery details
return 404. Object integrity failures return 409. Without a canonical body
pointer, inbound plain text reaching the 128 KiB projection limit or within
three bytes of it may be truncated by UTF-8 encoding. Those reads return
409 `BODY_INCOMPLETE`, including exact fits. An unavailable storage
binding returns 503. Never substitute a snippet or retry under another kind.

For Web compatibility, a parameterless body request reads an active workspace
message only. Trash uses a separate `trash=1&folder=sent`, `inbox` or `drafts`
selection on the body route for deleted items only. A parameterless delivery
request retains the provider identifiers used by the Web timeline for active
Sent messages regardless of ID prefix. Trash search results use the same
deleted-only reader as Trash. Neither delivery mode returns raw webhook payloads.

Inbound `email_messages."to"` is the Cloudflare Email Routing envelope
recipient. MIME `To` and `Cc` remain separate parsed headers, and raw
`Delivered-To` remains a separate header snapshot. The detail view displays
the actual envelope destination independently from the message's To header.

## Mailbox counts and read state

`GET /api/workspace/mailbox/metrics?identity=address:<id>|domain:<id>` returns
`{ metrics, metricsScope: { identityFilter } }`. Omit `identity` for the Owner
scope. Invalid identity syntax returns 400; unknown/foreign identities return
404. Authentication is required. Category, search and pagination do not narrow
these metrics. `inboxCount` counts non-deleted, non-archived received messages;
`unreadCount` counts their unread subset. Inbox navigation badges use the latter.

Navigation shows only Inbox `unreadCount` and Drafts `draftsCount` in the current
identity scope. Sent retains its delivery labels and folder total. Raw delivery
metrics count current delivery facts for existing, non-deleted sent messages in
the requested scope. `queuedCount` includes queued/submitting and
`failedCount` includes failed/suppressed. `staleDeliveryCount` is a subset of
submitting. Settings loads global counts using the Owner scope.

`PATCH /api/workspace/messages/:id/flags` accepts one or both boolean fields
`read` and `starred`. The optional `identity` query parameter selects response
metrics scope, not target ownership; the server validates it before writing.
Only supplied fields are updated, preserving concurrent changes to the other
field and archive/deletion state. Drafts have no read state; a read-only draft
patch is a no-op and does not rewrite its star. The response includes a body-free `message`,
`metrics`, and `metricsScope`. Deleted or foreign messages return 404; invalid
patches return 400. Existing calls without identity retain Owner-wide metrics.

GETs never mark messages read. The browser PATCHes a received message when its
reader becomes visible, including split view and both kinds of deep link. A
manual unread stays unread until that reader is closed and reopened. Writes are
serialized per message, and stale responses cannot replace a newer selection.
Lists, flags, and metrics remain `private, no-store` at the HTTP layer; the
browser view cache is in memory and is cleared on logout/authentication expiry.
Authenticated requests on these paths expose available phase durations and
`total` through `Server-Timing`; timing logs omit mail identifiers and content.

See the [mailbox controller tests](../src/lib/client/mailbox-controller.test.ts) and
[navigation browser tests](../tests/e2e/navigation-attention.ts) for timing and regression cases.

## Blocked senders and quarantine

Owner-authenticated workspace APIs use the standard JSON envelope and CSRF protections:

- `GET /api/workspace/blocked-senders` returns `senders` with `email` and `createdAt`. `POST` with `{ "email": "sender@example.com" }` adds an exact case-insensitive address idempotently; `DELETE` with the same JSON removes it idempotently.
- `GET /api/workspace/quarantine?cursor=...&direction=next|previous` returns `items` (id, sender, subject, timestamp, quarantinedAt), `previousCursor`, and `nextCursor`; pages contain up to 20 messages and cursors are Owner-scoped. `direction` defaults to `next`; `previous` requires a cursor. `POST /api/workspace/quarantine/:id` releases one Owner-owned quarantined message. An unavailable or cross-owner message returns 404.
- Matching uses MIME From, falling back to the envelope sender only when From is absent. Header addresses can be forged. Quarantined mail stays in D1/R2, is excluded from regular mailbox lists/search/counts and the compatibility `GET /api/messages` list, and does not trigger inbound notifications or auto-replies. Removing a rule does not release mail; releasing a message does not remove its rule. Rules apply to future mail only. Owned inbound message details expose `quarantinedAt` so direct readers can require release before reply or forward.
- The feature requires migration `0029_blocked_senders.sql`. See the [spec](./specs/blocked-senders.md) for failure and deployment boundaries.

## Managed domains and addresses

`GET /api/workspace/mail-identities` returns only the authenticated Owner's
configured domains and addresses. `domainOnboarding` reports whether browser
enrollment is available and whether route management credentials are configured.
`routingReadOnly` indicates whether the current deployment allows identity writes.
The deployment fixes `MAIL_IDENTITY_WORKER_NAME` and `MAIL_IDENTITY_ACCOUNT_ID`;
the browser supplies a domain and Zone ID, which the server verifies against
Cloudflare before recording the mapping. The browser cannot choose a Worker,
account, API origin, or Cloudflare endpoint. The operator command
`bun run mail:domain:configure` remains available. Provider-configuration flags
never return a token or key; `cloudflareManagement` separately reports whether
the management credential is available for the current environment.
`providerConfiguration.productionVerifiesCatchAll` identifies shared-inbound
PRE. Its catch-all status uses the production Cron observation to verify the
rule. The production delivery switch is checked separately at SMTP ingress.

With shared PRE and PROD inbound routing configured, creating an address or
enabling catch-all collection reserves a route for that environment. A
conflicting claim returns HTTP 409 with `MAIL_ROUTING_OWNERSHIP_CONFLICT`.
If a stored domain points to a different Worker, exact route provisioning and
catch-all enrollment return HTTP 409 with `MAIL_DOMAIN_WORKER_MAPPING_CONFLICT`.
Exceeding the PRE catch-all reservation limit returns HTTP 409 with
`MAIL_PREVIEW_CATCH_ALL_CAPACITY_REACHED`. Disabled domains retain ownership
and count toward the limit.
Sync imports only routes assigned to the current environment. Disabling or
deleting a mailbox preserves its receiving ownership. See the
[shared inbound routing SPEC](./specs/shared-inbound-routing.md).
Enable catch-all collection in workspace domain settings when shared inbound
routing is configured. The domain configuration CLI only accepts `reject` in
that configuration.
For a collecting PRE domain without an ownership entry, check the domain and
save the collection setting again. After claiming the domain, production Cron
must verify the route before PRE accepts unknown recipients.

In standalone fixed-address PRE, the workspace can read saved identities.
Identity and domain writes and discovery return HTTP 403 with
`MAIL_ROUTING_FIXED_PRE_READ_ONLY`. Cloudflare identity checks are disabled
for this local mode.

Native shared-routing PRE acceptance returns HTTP 403 with
`MAIL_ROUTING_PREVIEW_READ_ONLY` for identity writes and discovery.
Authenticated readiness checks the bound ownership table and reports the
current routing environment and read-only state.

Domain warnings on both management pages use the current `cloudflare_error_code`
and `resend_error_code` independently, with provider-specific credential guidance
for access failures. These warnings first honor the current deployment's
`providerConfiguration` flags: absent credentials show a configuration message,
even if a shared database retains a provider error from another deployment.
The persisted error is preserved, and becomes visible when credentials are
configured. A missing credential is not reported as an access denial.
The legacy domain `last_error_code` mirrors the latest
Cloudflare check, including scheduled recovery; it does not represent Resend
health. Address `last_error_code` still reports that address's routing operation
failure. Discovery sync does not replace a provider health check or clear an
unresolved routing or sending error.

- `POST /api/workspace/mail-identities/sync` discovers accessible zones in the
  deployment account and imports existing literal recipient rules targeting
  the configured Worker. It requires the authenticated workspace Owner and
  Zone Read / Email Routing Rules Read permissions. The management UI invokes
  it only after the Owner explicitly chooses the sync/import action. Address-list
  Refresh and the saved-list-only menu action use `GET /api/workspace/mail-identities`.
  Domains also performs automatic health observations through the separate
  `/domains/:domainId/refresh` endpoint; Refresh all uses the full domain check.
  Neither refresh discovers or imports new identity records.
  Provider requests are
  read-only, paginated and bounded. Other Worker/forward/drop rules, malformed
  recipients and competing exact rules are skipped. Worker catch-all imports
  a domain without inventing addresses; a new domain collects unknown recipients
  only when its catch-all is verified to target this Worker. Existing settings,
  tombstones and operations are preserved. Imported addresses are never granted
  send permission or remote rule ownership. Returns `sync.domainsCreated`,
  `addressesCreated`, `skippedRules` and per-domain `warnings` with safe error
  categories. Provider failures retain local configuration. This writes shared
  D1 identity metadata, without rewriting historical mail or remote routing.
- `POST /api/workspace/mail-identities/domains` accepts only `domainName` and
  `zoneId`. It requires Zone Read permission, checks the zone ID, domain suffix
  boundary and deployment account, and enrolls with unknown recipients rejected.
  A repeated identical enrollment returns the existing domain; existing mappings
  and ownership are never overwritten. Enrollment does not modify DNS or create
  Email Routing rules, and does not claim receiving or sending readiness.
- `PATCH /api/workspace/mail-identities/domains/:domainId` accepts `enabled`
  and/or `unknownRecipientPolicy` (`reject` or `collect`). It preserves the zone,
  Worker mapping, addresses and historical mail. Switching to collect requires
  a fresh successful observation of catch-all targeting the configured Worker.
  Disabling a domain stops application receiving/sending without deleting
  external rules. Concurrent settings or health updates cause a refresh/retry.
- `PATCH /api/workspace/mail-identities/:addressId` accepts `displayName` and
  `signature`. It edits only the authenticated Owner's non-deleted address and
  preserves the email, routing, and receiving/sending preferences.

- `GET /api/workspace/mail-identities/:addressId/delete-preview` is an
  authenticated, read-only snapshot of the exact-address rule, catch-all target
  and freshness, local lifecycle, and history-retention effect. Its 60-second
  UI expiry is advisory; DELETE independently re-reads the configured zone and
  exact rule before any remote mutation. Unknown or stale provider state is
  shown as such and never enables removal of an unverified managed rule.
- `POST /api/workspace/mail-identities` creates an address in an already
  configured domain. The Worker creates an exact Email Routing rule and stores
  the returned rule ID. Repeated or concurrent requests reconcile the same
  address operation; an uncertain remote result remains visible as pending or
  error for a later check/retry.
- `POST /api/workspace/mail-identities/domains/:domainId/refresh` performs an
  authenticated Owner-scoped health observation without reconciling address
  lifecycle or preferences. It reuses Cron's independent Cloudflare/Resend leases
  and enforces a five-minute cooldown against both success and error timestamps.
  The response contains `refresh.cloudflare` and `refresh.resend` summaries;
  recent/busy providers perform no remote work. Provider operations are read-only,
  while health metadata is saved in D1. No request body options bypass cooldown.
- `POST /api/workspace/mail-identities/domains/:domainId/check` reads that
  configured zone's exact rules and catch-all, and checks the domain-level
  Resend sending status. The two provider reads have separate expiring leases;
  a concurrent click or scheduled read returns an in-progress result instead
  of starting a duplicate request. The check has bounded provider timeouts.
  A matching Worker rule may be explicitly imported; a duplicate or same-name
  rule to another target is a conflict and is never overwritten automatically.
  Address results may be `busy` while another address operation owns its lease;
  that check result is discarded for that address. Route observations never
  change an address's `receive_enabled` preference. `deleted_absent` is a
  completed tombstone result, while `imported_preserved` is an expected
  preserved-rule result.
- `POST /api/workspace/mail-identities/:addressId` supports `disable`,
  `enable`, `import`, `restore`, `retry`, `enable_send`, `disable_send`, and
  `make_default`. Receive lifecycle and sending permission are separate.
- `DELETE /api/workspace/mail-identities/:addressId` requires
  `{ "confirm": "delete" }`. Optional `policy` is `remove_owned_route`,
  `retain_reject_route`, or (for explicitly imported routes only)
  `preserve_imported_route`; older clients may omit it and use the
  persisted/default behavior. The request closes local send/receive access
  and records a tombstone before remote rule cleanup. It does not delete
  historical mail, drafts, or R2 content. Before removing a FlareMail-owned
  rule it verifies the saved ID, API source, exact management marker, enabled
  literal recipient matcher, single Worker action, and full configured Worker
  target, then reads the rule set again immediately before DELETE. The preview
  recommends retaining a verified FlareMail route: the address becomes a
  deleted tombstone and inbound handling rejects it before catch-all
  collection, while the precise route remains in place. Removing the rule may
  still leave delivery through a separate external catch-all. Imported rules
  are never changed, and unverified imported state is reported as unverified
  rather than as confirmed preservation. A rule changed externally returns a
  conflict and is left alone. Restore is allowed only after deletion is
  reconciled and no address operation lease is active; it verifies or
  recreates the route before enabling receiving. An active operation or
  unresolved deletion returns `MAIL_ADDRESS_OPERATION_CONFLICT`.

The [Cloudflare Email Routing Rules API](https://developers.cloudflare.com/api/resources/email_routing/subresources/rules/)
documents deletion by rule ID without an ETag/version precondition. The final
read narrows the external-change window but cannot make the Cloudflare request
and D1 update atomic. Timeouts are reconciled with a read before a retry can
issue another DELETE.

The default unknown-recipient policy is `reject`. Optional `collect` is allowed
only for a configured domain whose read-only check confirms its catch-all
targets this Worker; collected messages retain the actual envelope address and
do not create a sendable identity. A healthy catch-all observation is normally
fresh for 24 hours. If the last check then fails with a transient Cloudflare
network, timeout, rate-limit, or upstream error, an already-confirmed explicit
`collect` domain may keep collecting for one additional bounded 24-hour grace.
This does not update the success timestamp. Permission/configuration errors,
missing credentials, an observed target mismatch, disabled domains, and
disabled/deleted explicit addresses do not receive that grace. Unknown domains
are never globally accepted. A previously disabled/deleted explicit address
is rejected before catch-all collection. Deleting this application's exact
rule cannot block an external Worker or forwarding catch-all that also matches
the domain. `reject_route_preserved` is an expected terminal observation for a
deleted address whose exact FlareMail route was deliberately retained; checks
do not enqueue cleanup or reactivate the address.

Inbound plus addressing follows Cloudflare's
[subaddressing contract](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/#subaddressing).
An explicitly registered `name+tag` identity takes precedence, including its
disabled/deleted state. Otherwise the Worker resolves `name+tag` to the
configured `name` identity and applies the same ownership, lifecycle, receive,
and routing guards. The original envelope recipient is retained in the stored
message and dedupe key; aliases do not create another address or grant a new
sender identity. Without a configured base, the existing unknown-recipient
policy applies. Cloudflare's subaddressing setting controls whether a base
routing rule delivers an alias to this Worker.

A processing ingest lease is not proof of persistence. When another invocation
holds the lease, the Worker rechecks the committed message before treating the
delivery as a duplicate. If no message exists, it throws `INBOUND_CLAIM_BUSY`
without writing R2, changing the other claim, or calling `setReject`. A completed
claim remains evidence of a previously committed delivery, including after an
operator has deleted that message. See the
[inbound reliability spec](./specs/inbound-delivery-reliability.md).

The current [Email Routing Worker handler contract](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
documents `message.setReject()` for an explicit refusal but does not promise
automatic redelivery when a handler throws. FlareMail therefore does not rely
on throw-to-retry as a delivery guarantee. Inbound storage or D1 failures still
throw rather than being converted to a permanent reject; their redelivery
behavior must be verified against the deployed Cloudflare account separately.
There is no automatic inbound replay queue: a lease expiring or being removed
does not itself redeliver or reconstruct mail.

## Sender selection and readiness

For new mail and forwards, a ready exact address selected in the mailbox filter
is the initial sender. Other views, including a domain filter, use the ready
global default; if the exact address is not ready, the client falls back to that
ready global default or leaves From unset. Replies and Reply All keep the
identity of the specific received message or sent message, regardless of a
later filter change. An opened draft keeps its saved sender ID, including an
explicitly empty sender, rather than adopting a newer default.

The compose view explains whether sending is blocked by address or domain
disablement, an unverified/disabled Resend sending state, a stale successful
check, or a failed provider check. A refreshed identity list changes the
available status and explanation without replacing the current From choice or
discarding compose edits. Draft content can still be saved while its sender is
not ready; the server independently enforces sender readiness before delivery.

## Scheduled provider health

The existing one-minute Worker Cron remains active for Telegram's durable
outbox. Mail health checks run in an independently caught scheduled task. Each
provider selects only due rows through indexed next-check fields and an
independent expiring D1 lease; one invocation checks at most one due domain per
provider. Cloudflare reads are capped at ten rules pages and a 12-second
provider deadline; Resend reads have a 10-second total deadline. No scheduler
path calls the Cloudflare create/delete API or changes address lifecycle,
send, or receive preferences.

Healthy provider checks schedule the next attempt 16–20 hours later with stable
per-domain jitter. Checks that observe a non-ready domain or route schedule a
six-hour review. Retryable API errors use jittered exponential backoff capped
at 20 hours; permission/configuration errors retry after six hours. Provider
success timestamps never advance on a timeout, 403, 429, invalid response, or
unknown result. A real Resend state such as `pending`, `failed`, `missing`, or
sending-disabled is stored as an observation with its actual check time and a
degraded state. Cloudflare and Resend timestamps/errors do not block one another.
Mail health refresh uses `FLAREMAIL_CLOUDFLARE_API_TOKEN` in routing mode `read` or `manage`. Existing deployments can retain their legacy routing credentials until they configure the shared runtime Secret.
The former needs read-only zone/routing access; address create/delete
operations still require the latter's edit permission.

`GET /api/readiness` is authenticated and includes per-domain provider state
(`fresh`, `stale`, `refreshing`, `degraded`, or `not_configured`), last success,
next scheduled check, last failure, safe error code, and catch-all observation
time. Public `GET /api/health` remains only `{ "ok": true }`.

## Response and runtime errors

Authenticated JSON routes use one correlation ID in the response body and the
`X-Request-ID` header:

```json
{
  "ok": false,
  "error": {
    "code": "D1_UNAVAILABLE",
    "message": "工作区数据服务暂时不可用。",
    "retryable": true
  },
  "requestId": "correlation-id"
}
```

Runtime failures are classified as `CONFIG_INVALID`,
`AUTHENTICATION_UNAVAILABLE`, `SCHEMA_NOT_READY`, `D1_UNAVAILABLE`,
`R2_UNAVAILABLE`, `NETWORK_FAILURE`, or `INTERNAL_ERROR`. Server logs contain
the correlation ID and safe classification metadata, never request bodies,
mail content, bindings, credentials, or raw exception messages. HTML page loads
return a typed unavailable view with retry and the read-only health link; they
do not turn a storage or schema failure into the login page.

`GET /api/health` is a minimal public liveness endpoint and returns only
`{ "ok": true }`; it does not read bindings or disclose deployment state.
`GET /api/readiness` is private and requires a valid workspace session. It
checks runtime configuration and compatibility with the active schema and
reports safe cleanup-queue counts and mail-domain health metadata. `version`
identifies the Worker build. Use the integration-specific settings status for
Telegram interaction availability. Failures return a typed safe error and
correlation ID without configuration values or schema internals.

## Telegram notification API

Telegram routes are authenticated workspace operations and use the standard
`{ ok, data, requestId }` envelope with `cache-control: private, no-store`.
They never return the Bot token or Telegram chat ID and cannot select another
user's binding or delivery rows.

- `GET /api/workspace/notifications/telegram/settings` returns global enabled
  state, configuration/schema readiness, `interactionSchemaReady`,
  `webhookStatus`, the current user's candidate/active binding state and
  switches, and a small recent-delivery list. The binding includes
  `interactionEnabled`, `bodyEnabled`, `replyEnabled`, `organizeEnabled`,
  `blockSenderEnabled`, and Bot `locale`.
- `POST /api/workspace/notifications/telegram/setup` verifies the configured Bot
  username and registers the exact Webhook with `message` and `callback_query`
  updates when the interaction schema is ready. A compatible pre-upgrade
  schema uses the existing `message`-only subscription. `webhookStatus`
  records `registered` after a successful registration for the current
  configuration, `update_required` when there is no such record, or `null`
  when configuration or the interaction schema is unavailable.
- `POST /api/workspace/notifications/telegram/bind` creates a 10-minute,
  one-time deep link. The token is returned only in that authenticated response
  and is stored only as a hash. An active binding must be explicitly unbound
  before it can be replaced.
- `POST /api/workspace/notifications/telegram/confirm` promotes the current
  candidate to an active but disabled binding.
- `PATCH /api/workspace/notifications/telegram/settings` accepts boolean
  `enabled`, `privacyMode`, `summaryEnabled`, `aiSummaryEnabled`,
  `interactionEnabled`, `bodyEnabled`, `replyEnabled`, `organizeEnabled`, and
  `blockSenderEnabled`. It also accepts Bot `locale` as `zh-CN` (default) or
  `en`. All five interaction switches default to `false`. The new fields
  require the interaction schema. Existing notification settings remain
  available on a compatible pre-upgrade schema.
  Effective access requires the master switch and the corresponding child
  switch. Privacy mode suppresses mail interactions even with both switches
  on. The AI switch defaults off and requires queue-time and current consent,
  summaries and non-private delivery. Enabling notifications requires an
  active binding. `forwardingEnabled` and `INBOUND_NOTIFICATION_ENABLED`
  control the separate legacy email notification path.
- `POST /api/workspace/notifications/telegram/test` sends only a fixed safe
  test line to the current active/enabled chat.
- `POST /api/workspace/notifications/telegram/unbind` revokes the binding,
  increments its authorization version and invalidates pending interactions
  and pending notification rows that have yet to start an external request.
- `GET /api/workspace/notifications/telegram/deliveries?limit=...&cursor=...` returns
  owner-scoped status metadata without body or attachment content. The response
  contains `deliveries`, `hasMore`, and `nextCursor` (null at the end). Limit
  defaults to 20 and accepts 1–50; omit cursor for the first page. Cursors bind
  the Owner and creation-time/ID order. Invalid or foreign cursors return
  `400 INVALID_CURSOR`; invalid limits return `400 INVALID_LIMIT`.
- `POST /api/workspace/notifications/telegram/deliveries/:id/retry` is a
  manual owner-scoped retry for failed/retryable/unknown rows. The response
  carries a manual-duplicate warning for `unknown_delivery`.

`POST /api/webhooks/telegram` receives provider updates. It validates
`X-Telegram-Bot-Api-Secret-Token` before parsing or D1 access, bounds the
request body, checks private-chat context and deduplicates by Telegram
`update_id`. Interactive callbacks additionally require the original Bot
message context and a matching live binding and action. Side effects use
separate operation guards. A callback acknowledgement only clears the
Telegram loading state. Browser sessions and MCP keep their existing scopes.
[Telegram setup, Cron and acceptance](./TELEGRAM.md)

## `/api/send` compatibility contract

`POST /api/send` is a compatibility adapter for the first-generation compose
client. It is still an authenticated workspace operation; it is not a public
Resend proxy. The adapter keeps `RESEND_API_KEY` server-side and applies the
same recipient/subject/body limits, sender authorization, and rate limits as
the workspace send route. `senderAddressId` is the requested managed identity;
the server resolves its From name/email/signature from D1. A new message may
omit the ID only when an explicit ready default sender exists. Arbitrary `from`
and client-controlled `replyTo` values do not set the outgoing identity.
Legacy `OUTBOUND_FROM_EMAIL` / `MAIL_FROM` values are used only for system
auto-replies and inbound notifications, never to override a workspace sender.

The minimum legacy request is:

```http
POST /api/send
Content-Type: application/json
Idempotency-Key: flaremail-legacy-client-20260823-001

{
  "senderAddressId": "managed-address-uuid",
  "to": "recipient@example.test",
  "subject": "Hello",
  "html": "<p>Hello from FlareMail</p>"
}
```

`to` may be a single address (the legacy shape); implementations may also
accept the current address-list form. `text`, `cc`, `bcc`, and RFC threading
fields are optional extensions. New clients should send `senderAddressId`; the
server still validates it against the authenticated Owner and current address
and domain send readiness. The server must reject an empty/invalid
recipient, an overlong subject/body, and malformed JSON. `Idempotency-Key` is
recommended for retryable clients; when it is absent, the server uses the
request correlation ID, so a later retry must reuse that ID to deduplicate the
logical send. A successful compatibility response retains the old fields (the
standard envelope also adds `ok`, `data`, and `requestId`):

```json
{
  "ok": true,
  "data": {
    "message": {
      "id": "sent-local-message-id",
      "deliveryProviderMessageId": "provider-message-id"
    },
    "metrics": {}
  },
  "success": true,
  "id": "provider-message-id",
  "sentAt": "2026-08-23T12:00:00.000Z",
  "messageId": "sent-local-message-id",
  "requestId": "correlation-id"
}
```

The `id` is a provider message ID, not proof of delivery. The standard `data`
payload remains the typed workspace message/metrics result used by the web UI;
the top-level fields preserve the small compatibility contract. Clients should
inspect the persisted `submitted`/`delivered` state. Errors use the normal private
`requestId`/field-error envelope where possible; they never include the API key,
raw message body, R2 key, or provider credential details. The application-level
limit is 10 send or retry attempts per authenticated user per 60-second fixed
window; HTTP `429` includes `Retry-After`. `400`, `401`, `409`, `429`, and `503`
retain their normal meaning and are safe for clients to retry only when the
response contract allows it.

On the first accepted logical send, the server persists the chosen address ID,
From name/email, signature-rendered body, recipient sets, threading data, and
Message-ID domain. Same-key retries replay that persisted payload. A definitive `email.failed` event prevents ordinary retry. Same-key retries never
switch to a new default or signature. If that original address can no longer
send, retry stops with an explicit error and leaves its persisted delivery
state intact. `Reply-To` is omitted unless generated from trusted server state;
it is never copied from the client. Replies to inbound mail default to the
address that received that exact delivery, while replies to sent mail preserve
the sent item's historical sender identity.

### HTML safety boundary

The `html` field is email content, not trusted application markup. The adapter
must validate its UTF-8 size and treat it as an opaque payload for the provider;
it must never expose `RESEND_API_KEY` to the browser or interpolate the request
into a page with Svelte `{@html}`. Any preview, sent-message detail, or inbound
message display goes through the server sanitizer and the sandboxed HTML route:

- scripts, event-handler attributes, forms, frames, SVG, `javascript:`/unsafe
  `data:` URLs, and unsafe CSS are removed;
- inbound HTML reading preserves allowlisted inline CSS, scoped class/id rules,
  width media queries, and table presentation attributes using CSSTree. CSS URLs,
  imports, web fonts, active functions, and positioning are removed even when
  HTTPS images are enabled. The isolated mail canvas stays light and does not add
  borders or padding to layout-table cells. Solid fallback colors are retained
  when a background image URL is removed; safe local gradients remain supported.
  Reader links keep their layout and show the URL on hover; mode explanations
  appear in the reader toolbar's information control rather than in the message.
  Already allowlisted reader HTML is normalized with parse5 in a div context
  so malformed tables cannot escape the content wrapper. The normalized HTML,
  CSS share the output byte limit. Repaired DOM depth and
  node count are checked iteratively before recursive serialization; element
  creation is also capped during parsing. Logical html/body roots are synthesized
  when omitted and retain type-selector specificity without matching div/span
  rules. Legacy presentation hints retain their lower cascade priority, and
  bgcolor/text/font colors follow HTML legacy-color parsing rather than CSS
  syntax alone (including hex colors without a leading #). Compose sanitization is unchanged;
- links receive safe target/rel handling. `GET /api/workspace/messages/:id/html`
  defaults to Safe HTML and always blocks remote images, including when the
  legacy `remote=1` parameter is supplied. Only explicit `mode=unsafe` selects
  Unsafe HTML and permits HTTPS image sources. Both modes retain the shared
  structural/CSS sanitizer, ownership checks, no-referrer policy and sandbox/CSP;
  scripts, forms, frames, CSS resource requests and HTTP images stay blocked.
  Unsafe HTML names its remote tracking/privacy risk rather than enabling script
  execution. The selection is scoped to the message reader and resets when the
  reader changes messages;
- inline CID images are resolved only through an ownership-checked attachment
  route; attachment bytes and raw MIME are never embedded in JSON;
- the text view remains the safe fallback, and raw `.eml` download is an
  attachment response rather than executable HTML.

This boundary protects FlareMail's UI even when an outbound or inbound message
contains hostile HTML. It does not claim that a recipient's mail client will
render provider-delivered HTML identically; production testing must use a
dedicated mailbox and must not send secrets or personal data in fixtures.

## Create one plain-text draft (composition v1, schemas 49–56)

These three routes use the normal authenticated Owner session, the standard
`{ok:true,data,requestId}` response and no query parameters. Writes require
same-origin JSON. There is no fallback to the Web autosave route.

1. `GET /api/workspace/composition/v1/create/senders` returns
   `data = {version:1,ownerUserId,senders}`. Each sender has exactly
   `{addressId,domainId,name,email,revision}`. Select one explicitly and copy
   all five fields unchanged. Only active managed senders with sending enabled
   on an enabled owned domain qualify. At most 100 managed addresses including
   inactive rows. The lowercase SHA-256 revision compares current identity,
   timestamps and session. It grants no authority or historical ABA guarantee.
2. Freeze the exact UTF-8 bytes, their lowercase hex SHA-256, the Owner, the
   selected sender and operation ID before the first and only submission.
   `POST /api/workspace/composition/v1/create` takes exactly this shape.
   Replace angle-bracket placeholders with the selected values and fresh ID.

```json
{
  "ownerUserId": "<owner>",
  "operationId": "<ten Unix seconds digits>.<lowercase UUIDv4>",
  "from": {"addressId":"<address>","domainId":"<domain>","name":"Ada","email":"ada@example.test","revision":"<revision>"},
  "to": [{"name":"","email":"friend@example.test"}],
  "cc": [],
  "bcc": [],
  "subject": "",
  "body": "  plain text\n"
}
```

All fields required. All three arrays may be empty, as may subject and body.
Use exactly `{name,email}` per recipient. Mailboxes normalize to lowercase.
No untrimmed names or addresses, invalid mailboxes, duplicate mailboxes across
or within roles, control or format characters in names, or names above 200
UTF-16 units. Limit 50 recipients combined and 4096 UTF-8 bytes per serialized
address list. Stored To/Cc/Bcc JSON, first To email, formatted Cc, sender name
and email and empty Reply-To JSON together must fit 16384 bytes. Subject
allows 998 UTF-8 bytes without controls. Body allows 1 MiB UTF-8 without NUL.
Both preserve whitespace. Limit 2 MiB each for request and canonical body.
Reject unknown or duplicate keys, malformed UTF-8 and unpaired surrogates.
No draft ID, HTML, files, threading, source reference, Reply-To or send options.
Bcc is write-only on these routes.

3. For an uncertain result use only `GET /api/workspace/composition/v1/create`
   with headers `X-Composition-Operation-Id` and
   `X-Composition-Request-SHA256` from step 2. No draft ID or body is needed.
   POST and lookup both return HTTP 200 and exactly this `data.operation` shape.

```json
{
  "version":1,"action":"create","outcome":"committed","ownerUserId":"<owner>",
  "entityKind":"draft","folder":"drafts","id":"<assigned UUID>",
  "operationId":"<operation>","requestSha256":"<digest>",
  "updatedAt":"2026-12-27T00:00:00.000Z","bodyRevision":null,
  "attachmentRevision":0,"expiresAt":1798416000
}
```

Validate the operation, digest, Owner and typed result before adopting the
server ID. `bodyRevision` is null or an object UUID. Keep any newer local
typing and reselect the draft with the original sender IDs for current state.
This is a historical receipt, even after a later edit or removal. Identical
concurrent requests converge on the same draft. A changed valid payload or
digest conflicts. The separate create ledger accepts at most 60 seconds future
skew, expires at issuance plus 86400 Unix seconds, limits each Owner to 1024
live entries and prunes up to 16 expired entries per commit.

Malformed input returns 400, invalid session 401, origin failure 403, oversized
request 413 and unsupported media type 415. Conflicts (409) require inspection.
An unconfirmed lookup (404), expiry (410), unavailable service (503), lost
response or mismatched receipt cannot prove absence of a commit. Preserve the
local draft and pending record. Never infer success from a list, automatically
resubmit, or mint a replacement operation to resolve uncertainty.

## Draft composition v1

Use the normal authenticated Owner session on schemas 48–56. Base path
`/api/workspace/composition/v1`. Responses use the standard `data` envelope.
Use same-origin protection and UTF-8 JSON except for binary attachment commands. No query keys on
POST or PATCH. Unknown and duplicate keys, including nested duplicates,
are rejected. The selection and preview POSTs are read-only with an 8192-byte request limit.

### Select a draft or source

POST `/selection` with exactly `{ownerUserId,target}`. The target has five
required strings `{entityKind,id,folder,addressId,domainId}`. Copy the exact
managed identity and typed public ID. A draft uses `draft` and `drafts`.
For an original use `message` with underlying `sent` or `inbox`, or `inbound`
with exactly one `email:` ID prefix and `inbox`. No ID inference, Trash,
quarantine, inactive identity, or automatic change to the default sender.
The exact address must support sending and a receiving source also requires
an active or imported receive route. This check cannot establish live
provider readiness.

The response contains `version:1`, `ownerUserId`, `target`, opaque
`revision`, `subject`, `archivedAt`, `from` (the proposed **local sender**)
and ordered `attachments` with `{id,filename,contentType,size,sha256}`.
The revision compares current session, identity directory, entity, body and
file state. It conveys no authority by itself. For a source, only eligible
forward candidates are listed. No file bytes or external resources are loaded.

An existing draft additionally returns `updatedAt`, nullable `bodyRevision`,
`attachmentRevision`, `body`, `to`, `cc`, `hasBcc`, `replyTo` and `options`.
The sender and options contain `{addressId,domainId,name,email,canSend,canReceive}`.
Address lists use `[{name,email}]`. Null lists signal opaque stored data.
Bcc is write-only. Treat `hasBcc:true` as present or opaque. Never initialize
a replacement from an empty UI field. If recipients cannot be validated,
keep their fields untouched or ask for explicit replacement of affected roles.
Require an exact active managed draft sender with matching stored display
name. HTML drafts, unassigned or renamed senders, oversized or unverified
objects and unresolved files cannot be edited through this contract.
Never silently flatten content or fall back to the Web replacement path.

### Confirm a field patch

PATCH the base path with exactly the fields shown. Record the operation ID
and lowercase hex SHA-256 of the **exact transmitted bytes** before submission.

```json
{
  "ownerUserId": "owner",
  "target": {"entityKind":"draft","id":"draft-1","folder":"drafts","addressId":"address","domainId":"domain"},
  "revision": "<selection revision>",
  "expectedUpdatedAt": "<selection updatedAt>",
  "bodyRevision": null,
  "attachmentRevision": 0,
  "attachmentIds": [],
  "operationId": "<ten Unix seconds digits>.<lowercase UUIDv4>",
  "patch": {"subject":"Review","cc":[{"name":"A","email":"a@example.test"}]}
}
```

Copy the selection pins unchanged. Supply the exact ordered attachment IDs.
Use the existing typed upload, rename and removal routes separately and
reselect afterwards. A field patch cannot attach, remove, reorder or copy
files. Draft files require unique active references, stored and R2 SHA-256,
version and matching upload metadata. At most ten files, 8 MiB each, 12 MiB
total. In-progress and failed files block selection. The directory limit is
100 managed addresses including inactive entries.

| Optional patch key | Meaning when present |
| --- | --- |
| `to`, `cc`, `bcc` | Replace that entire role with explicit name/email pairs. An empty array clears it. Up to 50 unique recipients overall, each serialized role at most 4096 UTF-8 bytes. No overlaps across roles. |
| `senderAddressId` | Select an exact `canSend` option. Only the server resolves From. |
| `replyToAddressId` | Select an exact `canReceive` option or null to clear. This is draft metadata. Existing Web sends do not transmit custom Reply-To. |
| `subject` | At most 998 UTF-8 bytes without controls. |
| `body` | Explicit plain text up to 1 MiB without NUL. Empty string clears the text. |

Request and canonical body limits are each 2 MiB. The visible address
projection must fit 16 KiB and stored Bcc must fit 16 KiB. Omitted fields,
raw recipient bytes, threading, idempotency key, flags and attachment order
are retained. Only real changes commit. The conditional draft mutation,
object activation and retirement, and receipt share one D1 batch. Each
staged body uses a unique key, conditional put, verified read-back, final
version check and delayed cleanup. R2 and D1 do not share a transaction.

After interruption use only GET on the base path with
`?entityKind=draft&folder=drafts&id=<encoded draft ID>` and headers
`X-Composition-Operation-Id` and `X-Composition-Request-SHA256`.
Commit and lookup return `data.operation` with `version:1`, `outcome:"committed"`,
`ownerUserId`, `entityKind:"draft"`, `folder:"drafts"`, `id`, `operationId`,
`requestSha256`, `updatedAt`, `bodyRevision`, `attachmentRevision` and
`expiresAt` in Unix seconds. Verify the frozen digest and identity. This is
a historical receipt, even after a later edit or removal. Reselect for current
state and preserve any newer local typing. Identical submissions have one
effect. Different bytes with the same ID conflict. IDs can be at most 60
seconds ahead and expire after 24 hours. Limit 1024 live receipts per Owner,
pruning up to 16 expired entries per success.

Malformed requests return 400. A 409 conflict requires fresh inspection.
Missing confirmation (404), expiry (410), service error (503) or transport
failure after a write leaves the outcome uncertain. Never automatically
replay or infer success from a mailbox refresh.

### Draft attachment operations

Schemas 50–56 only. Use the authenticated Owner session and existing same-origin
write protection. Select an active plain-text draft with `POST /selection`
first. Preserve its exact target, revision, versions and ordered complete
attachment records. Never infer an ID from a filename. Each command acts on
one file. No replacement, reordering, message import, HTML editing or send.

`POST /api/workspace/composition/v1/attachments` accepts exactly
`Content-Type: application/octet-stream`, no content encoding, query or
receipt headers. Construct a frame of at most **8,404,996 bytes** by
concatenating these three parts in order.

1. Four bytes containing the unsigned big-endian byte length of part 2.
2. One UTF-8 JSON object of at most 16,384 bytes. No duplicate, extra or
   omitted fields. Use the exact selected values shown by placeholders.
3. Only for add, append the selected file's exact binary bytes, without any
   separator, base64 conversion or multipart encoding. Zero bytes are valid.

```json
{
  "ownerUserId": "<owner>",
  "target": {"entityKind":"draft","folder":"drafts","id":"<draft>","addressId":"<address>","domainId":"<domain>"},
  "operationId": "<ten Unix seconds digits>.<lowercase UUIDv4>",
  "revision": "<selection revision>",
  "expectedUpdatedAt": "<selection updatedAt>",
  "bodyRevision": null,
  "attachmentRevision": 0,
  "attachments": [],
  "change": {"action":"add","filename":"note.txt","contentType":"text/plain","size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}
}
```

The example assumes no existing files, revision counter zero, inline body
and payload bytes `61 62 63` (hex). Otherwise copy the nullable body object
ID, numeric counter and all `{id,filename,contentType,size,sha256}` records
in their selected order. For rename replace only the change shape with
`{"action":"rename","attachmentId":"<id>","filename":"new.txt"}`. For
removal use `{"action":"remove","attachmentId":"<id>"}`. Both require a
selected ready ID and an empty part 3. An unchanged name is a conflict.

Use a filename of 1–255 UTF-8 bytes unchanged by the Web filename sanitizer
(NFKC, trimmed, no leading dots or underscores, path separators or
`<>:"|?*`). Reject controls, format characters, unpaired surrogates and
line/paragraph separators. Use a lowercase ASCII MIME type of at most 127
bytes matching `^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$`. Use integer
byte counts and lowercase hexadecimal SHA-256. Keep at most ten ready
files, 8 MiB each and 12 MiB combined. The server checks actual bytes and
rechecks capacity in D1. It appends new IDs, preserves all other references
and draft fields, advances the attachment counter once and updates draft time.

Before submitting once, durably retain the Owner, selected draft, operation ID,
action, expected result and lowercase hex SHA-256 of **the entire frame**
including prefix, exact JSON bytes and payload. Do not reconstruct JSON to
compute this value later. To reconcile use only
`GET /api/workspace/composition/v1/attachments?entityKind=draft&folder=drafts&id=<encoded draft ID>`
with `X-Composition-Operation-Id` and `X-Composition-Request-SHA256`.
A committed POST and confirmed GET return exactly this `data.operation` shape.

```json
{
  "version":1,"outcome":"committed","ownerUserId":"<owner>","entityKind":"draft","folder":"drafts",
  "id":"<draft>","operationId":"<operation>","requestSha256":"<frame SHA-256>",
  "action":"add","attachmentId":"<server UUID>","updatedAt":"<committed time>",
  "bodyRevision":null,"attachmentRevision":1,"expiresAt":1800000000
}
```

Check the entire receipt, including the targeted ID for rename/remove.
Times use the existing composition formats. Expiry is Unix seconds at
issuance plus 86,400 seconds with at most 60 seconds of future clock skew.
Use a fresh ID per intent. File operations share one independent ledger,
limited to 1,024 live claims per Owner including pending uploads. Each claim
prunes up to 16 expired records. A committed duplicate returns its historical
receipt even after further edits or deletion. Changed bytes conflict. Pending
claims cannot start another upload. GET 404 means unconfirmed. HTTP 410
means expired. Treat a timeout, ambiguous response, pending operation or
503 as unresolved. Keep local state and query only. Never replay the write,
infer success from a list or downgrade to legacy routes. On confirmed success
refresh selection. On 409 recheck state and obtain explicit new intent.

Adds use fresh private keys, a delayed cleanup reservation and one conditional
put followed by bounded readback and version checks. The post-reservation
generation comes from the reservation batch. Final D1 CAS checks the same
session, managed identity, generation, file set and unexpired attempt. D1
commits activation or reference change with the receipt. Rename and remove
verify HEAD metadata without transferring file contents. Removal schedules
delayed cleanup. No synchronous R2 deletion occurs. Object checks cannot
lock R2 against a later external change.

### Copy one original attachment into a selected draft (schemas 50–56)

After an explicit user file choice in the forward draft flow, the source
must be an active managed Inbox or Sent item. Use its exact composition
selection and attachment ID from the typed reader, never from a filename,
URL or legacy message route. A source file may be a currently supported
ordinary PDF/JPEG/PNG/GIF/WebP attachment (V4 filename/type policy, at most
8 MiB) or UTF-8 `text/plain` `.txt` (at most 256 KiB, without NUL). No
inline/CID, shared, deleted, archived, retired or unresolved references;
no external link, HTML rendering or copied R2 key. Actual binary signatures
and text validity are checked before copying; this does not establish that
an attachment is safe to open.

`POST /api/workspace/composition/v1/attachments/copy/selection` is read-only.
Use exact UTF-8 JSON, max 16 KiB, `Content-Type: application/json` (optional
`charset=utf-8`), no query, content encoding, Range, conditional or other
proof/receipt headers. Copy the current source revision and chosen ID:

```json
{
  "ownerUserId":"<owner>",
  "target":{"entityKind":"inbound","folder":"inbox","id":"email:<source>","addressId":"<address>","domainId":"<domain>"},
  "revision":"<source selection revision>",
  "attachmentId":"<source file ID>"
}
```

For Sent use `entityKind:"message"`, `folder:"sent"`, and its typed ID.
The standard JSON success `data` is exactly `{version:1,ownerUserId,target,
revision,attachment,copyRevision}`. Here `attachment` is exactly
`{id,filename,contentType,size,sha256}` and `copyRevision` is an opaque
`fc1.<64 lowercase hex>` pin bound to source selection, file metadata and
private key/native R2 version. No body/file bytes, storage key or object URL
are returned; the metadata request only checks the chosen object's HEAD.
The pin is not authorization and cannot replace a fresh authenticated
selection. Display the exact source file and selected destination draft and
let the user explicitly confirm the copy.

`POST /api/workspace/composition/v1/attachments/copy` uses the same exact
JSON and header restrictions. The destination is an active selected draft
with the same Owner, address ID and domain ID as the source. Its selection
must include all ordered files even for a single copy. Use a new operation
ID and exact source proof:

```json
{
  "ownerUserId":"<owner>",
  "target":{"entityKind":"draft","folder":"drafts","id":"<draft>","addressId":"<address>","domainId":"<domain>"},
  "revision":"<draft selection revision>",
  "expectedUpdatedAt":"<draft updatedAt>",
  "bodyRevision":null,
  "attachmentRevision":0,
  "attachments":[],
  "source":{
    "target":{"entityKind":"inbound","folder":"inbox","id":"email:<source>","addressId":"<address>","domainId":"<domain>"},
    "revision":"<source selection revision>",
    "attachment":{"id":"<source file ID>","filename":"note.txt","contentType":"text/plain","size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"},
    "copyRevision":"<source proof>"
  },
  "operationId":"<ten Unix seconds digits>.<lowercase UUIDv4>",
  "confirm":true
}
```

This is an explicit single-file source-to-draft transfer, not implicit
source provenance or inferred recipients. Only user-selected files may be
copied, after preparing a forward draft. Reinspect on identity change.
The complete destination file set must fit ten files, 8 MiB per file and
12 MiB total including the new file. Never download then re-upload the
source on the client. The server checks source D1 scope and all destination
pins, fully hashes the bounded source object against its native checksum,
validates GET metadata, checks R2 versions before and after reading and
fences both D1 source and destination in the **same atomic reservation and
final activation transactions**. A fresh destination ID and unique private
key with conditional put, verified readback and final object checks ensure
no shared object reference. There is no D1/R2 distributed lock; a later
independent content change invalidates its selection. A pending destination
from an interrupted copy remains on delayed cleanup, never compensation
deletion. The original row, read state, attachment and object are unchanged.
No send or provider call occurs.

Use the existing attachment receipt ledger and GET endpoint. A committed
copy returns the normal `data.operation` shape for `action:"add"`, with the
new server attachment ID, updated draft time and revision. Before submitting,
store the operation ID, exact Owner and destination, reviewed source, and
SHA-256 of the exact **UTF-8 JSON bytes** (no four-byte prefix). JSON and the
zero-prefixed binary upload frame are disjoint, so the same operation ID
cannot cross-replay between the copy and binary add/rename/remove routes.
An exact confirmed retry returns only the historical receipt. Conflicting
bytes or destination reject; a pending operation or ambiguous response
cannot initiate a new copy under the same ID. After interruption query only
`GET /api/workspace/composition/v1/attachments?entityKind=draft&folder=drafts&id=<encoded draft ID>`
with the original `X-Composition-Operation-Id` and `X-Composition-Request-SHA256`.
Do not automatically retry POST or infer success from a refresh. Explicitly
refresh the current destination and select the next file only after the
previous copy is confirmed. A user who gives up an unconfirmed file must
review the actual current attachment set before proceeding; never silently
claim it was included. An expired or genuinely unresolved outcome remains
unconfirmed. Stale versions or scope drift require a new explicit intent.

Malformed input returns 400, no session 401, unsupported type/signature
415, size-limited JSON 413, scope/metadata/revision conflict 409, unknown
outcome or unavailable capability/storage 503. GET-only receipt lookup may
return 404 or 410. No migration, credential, binding, public exposure or
production enablement is added. Source/destination HEAD checks, one bounded
source GET, destination reservation/conditional put/readback and final D1
receipt batch are the additional budget for a successful copy. A refusal
before reservation makes no writes.

### Download a selected draft attachment (schemas 50–56)

Use `POST /api/workspace/composition/v1/attachments/export` only for an
explicit user file action. The existing `/selection` response already
contains all required metadata; no new discovery call, object URL or
receipt is needed. The request uses the current authenticated Owner session
and same-origin request protection, `Content-Type: application/json` (optional
`charset=utf-8`), UTF-8 JSON up to 16 KiB, no query, content encoding, Range, conditional
request or other attachment/receipt/proof headers. Copy the exact selected
values and the complete ordered attachment list unchanged:

```json
{
  "ownerUserId":"<owner>",
  "target":{"entityKind":"draft","folder":"drafts","id":"<draft>","addressId":"<address>","domainId":"<domain>"},
  "revision":"<selection revision>",
  "expectedUpdatedAt":"<selection updatedAt>",
  "bodyRevision":null,
  "attachmentRevision":1,
  "attachments":[{"id":"<file ID>","filename":"note.txt","contentType":"text/plain","size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}],
  "attachmentId":"<file ID>"
}
```

A 200 is raw attachment bytes (including zero bytes), not JSON. Require
exact `Content-Type: application/octet-stream`, `Content-Length` equal to
the selected size, `X-Attachment-Id` equal to the selected ID,
`X-Attachment-Revision: d1.<selection revision>` and `Content-Digest:
sha-256=:<standard padded base64 of the selected SHA-256>:`. Verify actual
bytes and length again on the device before preview, sharing or export. The
server returns a safe `Content-Disposition: attachment` with ASCII fallback
and complete UTF-8 `filename*`, private no-store, nosniff, no-referrer and
sandboxed default-deny CSP. The selected filename and MIME are metadata,
not evidence that the content is safe to interpret. Do not automatically
render web/active content or interpret binary bytes using a claimed MIME.
Keep an explicit safe native preview policy; otherwise offer ordinary
file export to a user-selected destination. Scope temporary local files
to the current Owner, instance and selection, and clear when no longer
needed. No inline response or broad file access is granted.

The server reuses the typed draft composition selection, covering the
current session, managed sender, draft generation, body pointer, draft
time, attachment counter, ordered file metadata and R2 versions. Reject
foreign, shared, retired, non-ready, inline or ambiguous references and
changed metadata. A file must retain its private scoped key, expected
size, native SHA-256, version and upload lifecycle/attachment ID. The
server checks the exact current R2 head and GET object, reads the complete
selected file into a bounded buffer (at most 8 MiB), verifies byte count
and SHA-256, then rechecks R2 versions, current schema/table/index/trigger capability
and D1 selection before releasing any bytes. D1 and R2 have no distributed lock; a later independent change
invalidates the selection. No request changes any draft, attachment, object,
receipt, message state or delivery. No provider is called.

Malformed input returns 400; old schemas or missing required storage
return 503; conflicts, invalid/stale references or failed integrity checks
return 409, with no bytes returned. Unauthenticated requests return 401,
and unsupported body type/oversized JSON return 415/413. A transport or
verification failure leaves no write to reconcile. Reinspect and present
current state before the user retries; do not fall back to legacy message
or raw-object routes. Reads require additional bounded HEAD checks for all
selected files/body, one selected-object GET and byte verification. No
migration, new binding, credential or send feature is enabled.

### Discover and build a single-recipient Reply (schemas 49–56)

After the ordinary active Inbox selection, optionally check
`POST /api/workspace/composition/v1/reply/availability` with exactly
`{ownerUserId,target,revision}`, where `target` is the current typed inbound
Inbox selection. Use the same authenticated same-origin JSON request,
at most 8192 bytes, without BOM, query or receipt headers. Successful `data` has
exactly `{version:1,ownerUserId,target,revision,mode:"reply",available:true}`.
This is a read-only eligibility observation, not confirmation; it does not
return message content or download body or attachment objects. The selected
source revision still pins stored row and file metadata. Require the exact
Owner, target and revision. A missing route (old server), unavailable storage,
unauthenticated, stale or unsafe selection cannot enable Reply and is never
a reason to fall back to Reply All or legacy send.

Only the nonarchived active inbound Inbox source qualifies. The new ingest
writer must have stored an internal v1 authority marker. It independently
checks the complete first RFC822 CRLF-delimited top-level header block within
32 KiB, refusing malformed fields, truncated or duplicate authority and
thread headers, invalid encoding or unsupported mailbox syntax. The persisted
technical-header projection is intentionally lossy; its absence of Reply-To
is **not** proof. Historic messages without the marker are not admitted by this **ordinary**
availability check. The explicit, separate historical verification flow below
can qualify some such messages; Reply All and Forward remain separate workflows.

The proof requires one valid visible From plus at most one explicit Reply-To,
each exactly one mailbox. If Reply-To exists, it must match canonical stored
Reply-To; empty, duplicated, malformed or mismatched headers never fall back
to From. If absent, stored Reply-To must be empty. The verified structured
sender and exact existing stored sender label must agree. Message-ID,
In-Reply-To and References must agree with complete normalized original
thread fields; absent roots cannot invent a chain. Exclude owned identities,
including retired aliases, plus variants, profile/login email and local
catch-all domains. No To/Cc/Bcc or envelope addresses are used. The marker
contains only already stored authority metadata; it is not a MIME technical
header and is not returned in detail, export, or availability. A revision
binds the marker and the final insert compares it again; unmarked legacy
rows retain their prior revision algorithm, marked rows require reselection.

Use the ordinary selection-bound POST `/preview` below with
`mode:"reply"`, `attachments:[]`, and explicit `includeText: true|false`.
The server independently regenerates the single external recipient and
normalized thread: exactly one To, empty Cc, no files, Re subject and optional
verified plain-text quote. Strict normalized thread validation applies to the
availability check, preview and saved draft. No Sent or archived sources;
invalid input is 400, an unsafe or changed source is 409, unavailable schema
or create storage is 503. The existing schema 43 and legacy client contracts
are unchanged. No schema migration is required. No send or automatic read.

#### Verify an existing historical Inbox message (explicit user action)

A normal availability 409 remains the generic `COMPOSITION_CONFLICT`, never
permission or evidence that historical verification is possible. An opt-in
client may check `POST /api/workspace/composition/v1/reply/historical/availability`
with the exact same `{ownerUserId,target,revision}`. On success `data` is
exactly `{version:1,ownerUserId,target,revision,mode:"reply",verificationRequired:true}`.
This is only D1 eligibility for a *verification attempt*. No R2 request, mark
read, body return, source write, backfill, background scan or sending occurs.
Require exact current owner, session, typed unarchived managed Inbox target
and revision. Only a genuinely absent marker in known legacy technical-header
records, unique canonical original path, matching completed ingest claim,
current recipient and canonical dedupe namespace, and bounded original size
can qualify. A malformed or unknown marker, stale target, missing claim or
unavailable capability is not eligible (409/503); old backend route 404 is
unavailable.

Only after the user chooses Reply, call
`POST /api/workspace/composition/v1/reply/historical/preview` with the ordinary
preview request and literal `mode:"reply"`, explicit `includeText` and
`attachments:[]`. Both endpoints require an authenticated same-origin JSON
request at most 8192 bytes, no BOM, query or receipt headers. Verification
requires original R2 key, size (1 byte to 25 MiB),
`message/rfc822`, matching messageId, nonempty object version, native SHA-256,
a full size-bounded streamed SHA-256 equal to the native checksum and, for
hash-based ingest keys, the content digest in the D1 dedupe key. Only the
first bounded complete 32 KiB top-level header block is retained; body and
attachment MIME are not decoded in historical proof processing. The explicit
quote option may separately read the ordinary verified canonical text body.
The same strict authority scanner as the new ingest path and header-only MIME
decode must agree with existing stored From, Reply-To and complete thread.
No SMTP or lossy header fallback, no raw export and no proof backfill.
Verification repeats current D1 and R2 metadata checks, and rejects any
invalid or ambiguous evidence. A successful preview has the ordinary local
candidate shape plus root `data.historicalProof`, exactly 64 lowercase hex
characters, an opaque binding to current source revision, completed claim
snapshot, verified R2 version/checksum and authority. It remains stable with
the same session and evidence, cannot authorize other modes or other sources,
and contains no raw key, original header bytes, claim token or raw body.

Save via the existing `/create/from-source` request with the exact additional
root field `historicalProof`. Historical candidate digest uses the same
length-prefixed nullable UTF-8 frames as ordinary Reply with first frame
`flaremail-candidate-historical-v1` and an additional final frame containing
`historicalProof` (26 frames for the one-recipient test vector). For the
ordinary direct-reply test case below with proof `"ab"` repeated 32 times,
the historical digest is
`e2e6b2aeba0f39743492639d4d3a0b95659e54df44b049a8001c622fcbe47268`.
Ordinary Reply, Reply All and Forward digests and exact wire shapes do not
change. Save re-streams and verifies the original independently, checks the
same opaque proof and candidate digest, compares the exact source and ingest
claim inside both guarded writes, and rechecks object version/checksum before
commit. R2 is not a transactional D1 resource; the server checks the immutable
original object version immediately before the atomic DB write, not an R2 lock.
A lost response uses the existing exact operation receipt only. The old
message and stored metadata are unchanged. If historical verification cannot
prove the source, offer manual new compose instead; never infer a recipient
from transport or Reply All. This source-only capability requires the existing
composition schemas 49–56 and needs no new migration or live provider.
The uniqueness check uses the existing schema (no new raw-key index); actual
large-inbox D1 cost and latency remain to be measured before deployment.

### Build an unsaved reply-all or forward

POST `/preview` with exactly `{ownerUserId,target,revision,mode,includeText,attachments}`
using the selected source and a Boolean quote choice. Show the full returned
composition for confirmation. Response fields are `version:1`, `localOnly:true`,
`ownerUserId`, `target`, `revision`, `mode`, `includeText` and
`draft:{from,to,cc,subject,body,inReplyTo,references,attachments}`. No automatic
draft creation, mark-read, HTML loading, file download, upload or send.

- `replyAll` requires an empty attachment array. Inbound mail uses stored
  Reply-To or verified visible From. Original visible To and Cc become
  copies. Sent mail keeps its original To and Cc roles. Deduplicate To first
  and exclude owned addresses including inactive aliases, plus-tag variants,
  profile/login and locally collected catch-all domains. Missing primary,
  ambiguous headers and unsafe recipients fail closed. Use the stored
  canonical headers available after ingest. Original RFC completeness cannot
  be recovered. Neither Bcc nor envelope-only addresses become recipients.
- `forward` starts with empty recipients and no thread headers. Include text
  or at least one explicitly chosen file reference. Select zero to three
  non-inline `.txt` files of type `text/plain` up to 256 KiB each. Send
  `{id,sha256,exportRevision,inboxRevision}` for each. Use current Inbox v3
  detail and export metadata for nonarchived inbound files. For Sent use
  typed export v2 metadata and explicit null `inboxRevision`. No downgrade.
  Returned file references include those pins and display metadata. They are
  not downloaded or attached bytes. If a later user action needs file bytes,
  use the corresponding pinned export separately and verify the content
  digest and plain-text encoding. Stop if the selection changed.
- Quote text comes only from verified plain text, up to 1 MiB before quoting.
  A missing, truncated or HTML-only body cannot be quoted. Recheck the
  selection after every interruption. Never treat preview as a send grant.

### Save a confirmed Reply All or Forward preview (schemas 49–56)

Use the existing selection and preview above, including the separately
negotiated single-recipient Reply mode. Only unarchived, active Inbox or
Sent sources with an exact current managed identity qualify. Review
the complete preview including the sender, visible participants, threading
and quote. Require explicit confirmation of **this unchanged preview**.
If any file is selected, stop. Never silently strip file references.
A separate, newly reviewed text-only preview can be saved.

Send one same-origin UTF-8 JSON `POST /api/workspace/composition/v1/create/from-source`
with no query or operation headers, no BOM, at most 8192 bytes. All keys are
required and unique. No draft fields, sender overrides, recipient edits, HTML,
file references, message IDs, source content or delivery options are accepted.

```json
{
  "ownerUserId": "<owner>",
  "operationId": "<ten Unix seconds digits>.<lowercase UUIDv4>",
  "target": {"entityKind":"inbound","id":"email:m","folder":"inbox","addressId":"a","domainId":"d"},
  "revision": "<selection revision>",
  "mode": "replyAll",
  "includeText": true,
  "candidateDigest": "<lowercase SHA-256 of reviewed fields>",
  "attachments": []
}
```

Copy `target`, `revision`, `mode` and `includeText` exactly from the confirmed
preview. All three modes require an empty attachment array. For `forward` require
`includeText:true`, no recipients and no thread. For `replyAll` and `reply`
allow either quote choice. Single `reply` additionally requires an active
unarchived typed inbound Inbox source and independently checks exactly one
actual recipient with empty Cc; no client-side cropping of Reply All. Only
validated visible roles and the normalized reply chain from the preview are retained. No parent means no thread. Partial or
unsupported message ID chains are rejected. Each References or In-Reply-To
field must use all bare IDs or all angle-bracketed IDs in ASCII. Mixed
formats or non-ASCII IDs return 409 before staging. The new draft has no copied
Message-ID, Bcc, Reply-To, attachment or source idempotency key. Create
limits apply after quoting, including 1 MiB text and 2 MiB canonical JSON.

#### Candidate digest for native clients

Concatenate frames in the following exact order. A string frame is its
UTF-8 byte count in ASCII decimal with no leading zeros, one ASCII `:`,
then the original UTF-8 bytes. Empty is `0:` and null is `-:`. Booleans
are framed strings `1` or `0`. Counts are framed decimal strings.
Do not normalize Unicode, sort recipients, escape JSON or change newlines.
Hash the resulting bytes with SHA-256 and encode as 64 lowercase hex digits.

1. Literal `flaremail-candidate-v1`, ownerUserId, then target entityKind, id,
   folder, addressId, domainId.
2. revision, mode, includeText.
3. draft.from addressId, domainId, name, email, canSend, canReceive.
4. To count, then name and email per To entry in order. Repeat for Cc.
5. draft.subject, body, inReplyTo, references and the zero attachments count.

Test vector as individual unframed values below. The revision has 64 zeros.
JSON escapes denote the decoded scalars including the decomposed accent.

```json
["flaremail-candidate-v1","u","inbound","email:m","inbox","a","d",
 "0000000000000000000000000000000000000000000000000000000000000000","replyAll","1",
 "a","d","阿/达","a@example.test","1","1","1","🙂","t@example.test","0",
 "Re: e\u0301","\n\n> A/B\r\n> 中文",null,null,"0"]
```

Expected digest is `81b83151e2f536d2e6487560b2f9ea101a89527fdf36902444a84ee55ad95433`.
With only the literal mode changed to `reply`, the expected digest is
`80240150208c89b3e7b26868cbedee7409c99c54fb3adbe00495a13bdac72f95`.
This digest checks client/server agreement. The server independently
regenerates the candidate and checks its source inside the draft insert.
Quoted object bytes must match the stored SHA-256. Object versions are
checked during save, including just before the D1 batch. D1 and R2 do not
share a lock. This contract compares current evidence and cannot prove
that identical historical values were never restored.

#### Confirmation and recovery

Freeze the exact POST bytes and their **separate raw request SHA-256**
before submission. The normal create receipt above, including `action:"create"`,
applies unchanged. The raw digest binds the source, mode, quote choice and
candidate digest. The ordinary and from-source routes share one operation
namespace, 24-hour expiry and capacity. Changed bytes conflict even across
routes. Matching committed operations still confirm after the source moves.

After an ambiguous result, use only `GET /api/workspace/composition/v1/create`
with `X-Composition-Operation-Id` and `X-Composition-Request-SHA256` from
the raw confirmed request. Verify the complete create receipt before adopting
the draft ID. A missing or expired receipt leaves the outcome unresolved.
Never automatically replay, change operation IDs or fall back to ordinary
creation. Reconcile and reselect before any later explicit field edits.
Stale or unavailable evidence requires a new review. Saving does not send
mail or mark the original as read.

## Confirm one saved draft (simulation v1, schemas 51–52)

This opt-in contract exercises one local fake handoff. It cannot send external mail.
Use the authenticated Owner cookie and same-origin write protections. The Worker
requires explicit `APP_ENV=test` or `development`, enabled `ALLOW_FAKE_SERVICES`
and `OUTBOUND_PROVIDER=fake` or `demo`. All other environments refuse the
operation. Only the fake gateway is constructed. Never fall back to Web send,
retry, MCP, another key or a copy. A Sent row is evidence of a claim only.

### Selection and preflight

Base path `/api/workspace/composition/v1`. Use `POST /selection` with the active
draft target below. No credentials in URLs. POST bodies use strict UTF-8 JSON,
no BOM, duplicate keys, extensions, query parameters, receipt headers or
`Idempotency-Key`. Each send POST is limited to 32,768 bytes.

`POST /send/preflight` is read only. Supply exactly these fields.

| Field | Source |
| --- | --- |
| `ownerUserId`, `target` | Current selection. Target has exactly `entityKind:"draft"`, `folder:"drafts"`, `id`, `addressId`, `domainId`. |
| `operationId` | Literal `confirmed-v1.` followed by a fresh lowercase UUIDv4, unique per review. Legacy send refuses this prefix. |
| `revision`, `expectedUpdatedAt`, `bodyRevision`, `attachmentRevision` | Exact selection revision, updatedAt, bodyRevision (including null), attachmentRevision. |
| `attachmentIds` | All selected attachment IDs in the returned order, including an empty array for none. |
| `bcc` | Explicit ordered list of exact `{name,email}` pairs, including `[]` for none. If the list is unknown, require a deliberate replacement or clear via the draft PATCH and select again. |

The server reconstructs the message from saved fields. At least one To, a
nonblank subject and nonblank plain body are required. The existing composer
trims subject and body and appends a nonempty trimmed signature after two LF
characters. Display the **resulting** subject and text. Reject malformed or
ambiguous legacy roles, an existing draft Message-ID, noncanonical reply
chains, HTML, unavailable sender or reply alias, unverifiable or changing
objects and pending uploads. At most 50 unique recipients across To/Cc/Bcc,
4,096 UTF-8 bytes per serialized role, subject 998 bytes, final text 1 MiB
and canonical body JSON 2 MiB. The sender must be explicitly enabled with a
verified enabled domain and a successful check within 24 hours. Reply-To is
empty or one currently enabled receiving alias with the exact stored name.
Files are all ordinary ready non-inline draft attachments, at most 10,
8 MiB each and 12 MiB total. Both phases verify version, byte count and SHA-256.

Read `data.preview`. Require `version:1`, `simulation:true`, `entityKind:"draft"`,
`folder:"drafts"` and exact flat `ownerUserId,operationId,id,addressId,domainId,revision`.
Preserve `identityRevision` as opaque. Show `from` (one name/email pair), ordered
`to,cc,replyTo` arrays, the local Bcc list after checking `bccCount`, `subject,text`,
RFC `messageId`, nullable `inReplyTo,references`, and every ordered attachment
`{id,filename,contentType,size,sha256}`. Never log previews, recipients, keys
or bodies. Verify `previewSha256` locally. Discard the review on edits, identity
or session changes. No background confirmation.

### Digest and native test vector

SHA-256 is lowercase hex. For each field concatenate its UTF-8 byte count as
unsigned decimal ASCII, one ASCII colon and the exact bytes. Null is `-:`,
empty is `0:`. No separators between fields, normalization or re-escaping.
Encode each list as a framed decimal count then framed fields for each item.
Recipient item order is name, email (canonical lowercase). Use the locally
confirmed Bcc. The preview digest fields in order are

```text
flaremail-confirmed-fake-v1, ownerUserId, operationId, draft, id, drafts, addressId, domainId,
revision, identityRevision, from.name, from.email, list(to), list(cc), list(bcc), list(replyTo),
subject, text, messageId, inReplyTo, references,
attachmentCount, [id, filename, contentType, decimalSize, sha256] per attachment
```

The following synthetic vector uses the exact command below, identityRevision
of 64 lowercase b characters, From Ada / ada@example.test, To 李🙂 / to@example.test,
no Cc, Reply-To Team / team@example.test, subject `A/B`, JSON string
`"e\u0301\r\n内容\n\n署名"` as text, Message-ID
`<confirmed-v1.12345678-1234-4abc-8def-123456789abc@example.test>`, both reply
headers null, and one `f1` named `附件.bin` with MIME `application/octet-stream`
and two octets 00 ff. Its SHA-256 is
`06eb7d6a69ee19e5fbdf749018d3d2abfa04bcbd1365db312eb86dc7169389b8`.
The following single line without a trailing newline has request SHA-256
`c1219a41c8fd7fda8b757b71f3bff6e98e7c4e0abab779142a476891577dc63c`.

```json
{"ownerUserId":"owner","target":{"entityKind":"draft","id":"d1","folder":"drafts","addressId":"a1","domainId":"zone"},"operationId":"confirmed-v1.12345678-1234-4abc-8def-123456789abc","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","expectedUpdatedAt":"2026-08-10T00:00:00.000Z","bodyRevision":null,"attachmentRevision":1,"attachmentIds":["f1"],"bcc":[{"name":"","email":"hidden@example.test"}],"confirm":true,"previewSha256":"787e617c9f97fc720ab9f519fa9a36f6bce363913ceda5356fa310e4859312e3"}
```

### Confirm once and reconcile

After explicit approval, `POST /send` once, with the same fields plus
`confirm:true` and `previewSha256`. No body override. Before dispatch keep
the Owner, target, operation ID, preview digest and SHA-256 of the exact
UTF-8 JSON request bytes in protected local state. Do not persist a replay
payload. Even a whitespace change yields a different request digest.

Only query `GET /send?entityKind=draft&folder=drafts&id=<draft-id>` with
`X-Composition-Operation-Id` and `X-Composition-Request-SHA256`. No mutations,
retry or delivery polling result inference. POST and GET return `data.operation`
with `version:1,action:"send",simulation:true,entityKind:"draft",folder:"drafts"`,
`ownerUserId,id,operationId,requestSha256,previewSha256,claimedAt,completedAt,outcome`,
`retryAllowed:false` and `messageId` (local Sent ID, equal to the draft id).
Times are UTC ISO strings, completedAt is null while unknown. Verify all pins.
A receipt survives deletion of Sent and never authorizes another handoff.

| Outcome | Meaning |
| --- | --- |
| `unknown` | Durable claim. Handoff may never have started or its result may be missing. Use GET only. |
| `stopped` | Claim persisted, final authorization or object check failed before handoff. |
| `rejected` | Explicit nonretryable fake rejection. |
| `accepted` | Fake gateway acknowledged submission. No delivery evidence. |

The original successful claimant alone may call the fake gateway. Identical
duplicates return the current receipt, which may still be unknown. A key
cannot claim a second draft. A different key cannot claim a consumed draft.
The server rechecks actor, generation, identity, health and all file and body
pins. Large final bodies first have cleanup-eligible draft reservations. Conditional
R2 upload and readback must pass before activation. Only the D1 claim
transaction changes ownership to the Sent entity. It persists the receipt, Sent copy, active body,
attachment and label moves, draft consumption and first attempt together.
A second D1 transaction records a known outcome and delivery state. A crash,
lost acknowledgement, timeout or unrecognized response can leave an unknown
claim indefinitely. D1 and R2 do not share a transaction. The fake gateway
receives the already verified bytes after final storage and D1 rechecks.

Handle 400/413/415 as invalid input, 401/403 as authorization errors, 409 as
a conflict and 429 as rate limited. A missing receipt (404 SEND_UNCONFIRMED),
503, network failure, ambiguous POST or unverifiable response proves no outcome.
Use only the original lookup. Never infer success from Sent, absence from Drafts
or an HTTP 200 alone. No TTL releases a claim.

## Draft text operations v1 (schema 45)

Use `/api/workspace/drafts/:id/text?entityKind=draft&folder=drafts` with the
normal Owner session. Both query keys are mandatory. This resource edits an
existing active plain-text draft. It cannot create, copy, send, restore,
change identities, rewrite recipient lists or edit HTML. Keep the Web POST
contract below for its existing callers.

1. GET without operation headers returns `data.subject`, `body`, an active
   `receipt` as below and an opaque `editRevision`. The latter covers the
   saved sender, live address/domain identity, text and body metadata.
   A selected sender must still be active in the Owner's enabled domain
   with the same mailbox and resolved display name. Unassigned drafts keep
   their saved From fields. Missing, foreign, trashed, rich or unavailable
   drafts fail closed. Do not fall back to a whole replacement.
2. After explicit confirmation, freeze a flat UTF-8 JSON object with exactly
   the eight fields below. Submit one PATCH. Keep the exact submitted bytes
   or their SHA-256 for reconciliation. Never automatically retry a write.

| Field | Value |
| --- | --- |
| `operationId` | Current 10-digit Unix seconds, a dot, then a fresh lowercase UUIDv4. At most 60 seconds ahead of server time. |
| `ownerUserId` | Exact receipt Owner, checked against the session |
| `expectedUpdatedAt` | Exact receipt timestamp |
| `bodyRevision` | Exact receipt body ID or explicit JSON null |
| `attachmentRevision` | Exact nonnegative safe integer from the receipt |
| `editRevision` | Unmodified value from GET |
| `subject` | Plain string, at most 998 UTF-8 bytes. No CR, LF or NUL. |
| `body` | Plain string, at most 8 MiB UTF-8. No NUL. |

Both strings preserve whitespace and may be empty. The request and supported
canonical body object are each bounded at 8 MiB plus 32 KiB including JSON
escaping. An unchanged edit returns 409 without updating the draft. The CAS
checks the active Owner, exact draft, sender, text and version tuple within
one D1 transaction. Its only draft assignments are subject, text projection,
body pointer and updated timestamp. A subject-only change retains the pointer.

3. Acknowledgement is `data.operation` with `version: 1`, `outcome: "committed"`,
   `operationId`, `ownerUserId`, `entityKind: "draft"`, `folder: "drafts"`,
   `id`, `updatedAt`, `bodyRevision`, `attachmentRevision` and `expiresAt`
   (Unix seconds). This proves the original commit only. Use a fresh GET
   before another edit. Duplicate delivery of identical bytes returns the
   original result while available. Reusing a committed key with other bytes,
   a different draft or a different Owner cannot write.
4. After a timeout or 503 `DRAFT_OPERATION_UNKNOWN`, only GET the same URL
   with headers `X-Draft-Operation-Id` and `X-Draft-Request-SHA256` (lowercase
   hex SHA-256 of the original PATCH bytes). Require the matching committed
   operation. A 404, including during an in-flight commit or after deletion,
   is inconclusive. A changed digest returns 409. An expired ID returns 410.
   Preserve local edits on any unconfirmed outcome. No operation headers or
   request bodies belong in logs.

The logical lookup window ends 24 hours after the ID timestamp. Only
committed operations consume the 1,024 live receipts per Owner. A full window
returns 409. Successful edits lazily remove up to 16 expired records, so
physical retention may exceed the lookup window. The table stores identifiers,
versions, expiry and a digest, with no mail text. Older schema versions return
503 on this resource. No automatic migration occurs.

## Draft concurrency and active receipt v1

Use `GET /api/workspace/drafts/:id?entityKind=draft&folder=drafts` to load
the active draft. Bare GET and `?active=1` remain Web aliases. A foreign,
trashed or absent draft returns 404. The read-only Trash body route remains
separate. Archive is unsupported for drafts. The server verifies the canonical
body and rechecks the active version after reading storage. Reload on 409.

For an edit or autosave, use
`POST /api/workspace/drafts?entityKind=draft&folder=drafts`. Send the full
compose input plus all four fields from the observed draft. Include an explicit
subject and text or HTML, with empty strings to clear content. This is a
replacement. Omitted recipient lists are empty. The server owns
the From snapshot and resolves `senderAddressId` within the session Owner.
Client From and Reply-To headers cannot override that identity.

| JSON field | Required typed update value |
| --- | --- |
| `draftId` | Active draft ID from the detail response |
| `expectedUpdatedAt` | Exact `receipt.updatedAt` string |
| `bodyRevision` | Opaque canonical body ID or JSON null for inline text |
| `attachmentRevision` | Nonnegative safe integer |

Detail and successful writes return `data.receipt` with `version: 1`,
`ownerUserId`, `entityKind: "draft"`, `folder: "drafts"`, `id`,
`status: "active"`, `updatedAt`, `bodyRevision` and `attachmentRevision`.
The attachment list and write receipt reflect one D1 transaction. Mailbox
metrics are read separately. An in-progress or failed upload is a temporary
reservation and can change independently of the committed attachment set.

Invalid or duplicate scope and malformed versions return 400. The typed path
rejects creation, copy and overwrite flags. In the original unqualified Web
POST, omit ID for creation or explicitly request `saveAsCopy: true` for a new
server ID without inherited attachment references. Existing drafts always
require the observed time, including confirmed overwrite. A missing attachment
revision denotes zero. Omitting a canonical body ID is safe only for an
unchanged text projection without HTML. Other projection edits return
`DRAFT_BODY_RELOAD_REQUIRED`. A supplied revision must always match.

An edit or replay using an obsolete version returns 409 `DRAFT_CONFLICT`
with only the draft ID and current timestamp in error details. Trash and
restore invalidate both timestamps and attachment revisions. On 503
`DRAFT_SAVE_UNKNOWN` the response is non-retryable and provides the draft ID.
Re-read active detail and compare content and revisions before taking further
action. A missing response can also mean the write committed. Never replay
creation or copy automatically. There is no durable operation history or
idempotency key for these requests. A later edit may supersede the observed
state. Staged R2 keys without confirmed rollback can require reconciliation.

## Outbound attachments

For versioned PUT, PATCH and DELETE add `entityKind=draft&folder=drafts`,
`expectedUpdatedAt` and `bodyRevision` to the query. URL-encode each value
and use the literal `null` for inline text. Pass the attachment revision in
the location specified below. Partial scope is invalid. The Web editor now
uses this contract. Older calls with none of those four keys compare the
attachment revision and fence the active draft version observed at request
start. They cannot detect an earlier body-only edit. Stale versions return
409 `ATTACHMENT_CONFLICT`. Reload detail before retrying an uncertain upload
or cancellation. A repeat PUT with the current version, same ready ID,
checksum and size returns the existing snapshot.

Attachment bytes never enter the compose JSON or D1. The browser computes a
SHA-256 digest, then sends the raw request body to
`PUT /api/workspace/drafts/:draftId/attachments/:attachmentId` with `filename`,
`size`, and `attachmentRevision` query parameters plus `Content-Type` and
`X-FlareMail-SHA256` headers. The Worker streams that body to a server-generated
`outbound/v1/...` R2 key that contains no user filename. The response returns
the next attachment revision and the complete visible lifecycle summary list.
`failed` and interrupted `uploading` rows remain visible after refresh so the
client can retry or remove them; `delete_pending` rows are hidden and do not
block sending while maintenance completes cleanup.

`PATCH` on the same route accepts `{ filename, attachmentRevision }`; `DELETE`
accepts `attachmentRevision` in the query. Every operation checks draft owner,
uses optimistic concurrency, sanitizes the display filename, and keeps failed
or interrupted objects in a bounded cleanup lifecycle. Limits are 10 files,
8 MiB per file, and 12 MiB total raw bytes. The total leaves headroom below
Resend's 40 MB post-Base64 message limit and the Worker serialization budget.
The server validates a present `Content-Length` and always wraps the request
stream in a byte-counting transform, so chunked or misleading uploads abort as
soon as they exceed the declared per-file limit.

A draft send must present the current `attachmentRevision`. Before persistence,
the server reloads every ready R2 object and verifies its size and SHA-256. The
sent message insert, attachment relation transfer, and draft deletion then run
in one guarded D1 batch. Provider failure or an unknown result does not delete
the attachment: same-key delivery retries reload and verify the same persisted
objects. `GET /api/workspace/messages/:id/body` includes sent attachment
summaries, and the owned attachment route forces safe download headers after a
fresh integrity check.

## Authenticated inline images v1

This optional read-only interface is available on schemas 52–56 with the
[server-side proof key](../DEPLOY.md#deployment-variables). It accepts only
a current authenticated Owner session. A successful document with
`version:1` and a validated manifest advertises support for this message.
Do not infer support from the Web HTML endpoint, any export version or a
successful plain-text read. Keep plain text available on any failure.

### Document

After the user chooses the offline view, issue the following GET with the
current cookie. Percent-encode the public message ID as one path component.

```http
GET /api/workspace/messages/email%3Amail-1/inline/v1?ownerUserId=owner&entityKind=inbound&folder=inbox&addressId=addr&domainId=domain&mode=document
X-Inline-Recipient: owner@example.test
```

Use exactly the six query fields above and the exact envelope recipient of
the selected managed identity. The public ID is `email:` plus 1–128 ASCII
letters, digits, underscores or hyphens. The folder is `inbox` or `archive`
for the corresponding current inbound state. Deleted, quarantined, unmapped
and disabled records are unavailable. No signed Web URLs, raw MIME,
display-header addresses, attachment ID, key, range, validators, alternate
proofs or arbitrary parameters are accepted as selectors.

Read the normal success envelope's `data`. The following is a shape example
with non-working placeholders.

```json
{
  "version":1, "ownerUserId":"owner", "entityKind":"inbound", "id":"email:mail-1",
  "folder":"inbox", "status":"active", "archivedAt":null, "sentAt":"2026-08-20T00:00:00Z",
  "addressId":"addr", "domainId":"domain", "envelopeRecipient":"owner@example.test",
  "revision":"<64 lowercase hex>", "expiresAt":1800000000,
  "html":"<p>Logo</p><span data-fm-slot=\"0\"></span>",
  "slots":[{"index":0, "slotId":"<opaque>", "attachmentId":"attachment-1",
    "contentType":"image/png", "size":68, "sha256":"<64 lowercase hex>"}]
}
```

Verify all scope echoes, the current selection and the document revision
before retaining anything in memory. Archive has a non-null archive timestamp.
The sanitized HTML fragment contains no active hyperlinks, styles, image
URLs or image bytes. Only the sanitizer can emit the empty
`span[data-fm-slot]` markers. Match each once by its decimal ordinal in
the same result, contiguous from zero. Reject duplicate or missing markers,
IDs or unexpected attributes. Never use text, links or attributes as URLs.
Ignore this result on any change of message, session, identity or folder.

The server matches 1–8 distinct CID references in encounter order. It
accepts ASCII letters, digits, dots, underscores, plus, @ and hyphen,
case-insensitively, optionally in angle brackets. It checks at most 50
candidate rows per message. Missing, ambiguous or unsupported mappings
fail the document. Each selected row must be ready, private, inline, and
have a matching R2 version, ETag, metadata, size and checksum. Only metadata
is read from selected image objects at this step. A canonical body object
may require a separate verified read. In-place HTML requires matching
ingest markers and at most 65,532 bytes to exclude truncated projections.
Canonical JSON is capped at 2 MiB. Sanitizer limits are 256 KiB input and
output, 2,048 tags and depth 48.

### One selected image

Only after a user chooses a specific marker, repeat the same GET with
`mode=image`, identical scope and `X-Inline-Recipient`, and add
`X-Inline-Slot` containing exactly that slot's opaque `slotId`. Never
place it in a URL, log or persistent cache. It requires the same live
session, expires at `expiresAt` (Unix seconds, at most 300 seconds and
never beyond the session) and binds the current managed identity, message,
body, sanitized fragment, ordered mapping, object versions and index.
The server rebuilds the current document and verifies the selected image
before responding. Its final D1 and R2 observations cannot lock the two
stores together. Even unrelated mail or identity changes may invalidate a slot.

Require HTTP 200 with the exact media type, `Content-Length`, RFC 9530
`Content-Digest: sha-256=:<base64>:`, strong `ETag` (quoted lowercase
hex SHA-256), `X-Inline-Revision`, `X-Inline-Index`, `X-Inline-Width` and
`X-Inline-Height`. Require the original revision, index, byte length and
digest independently. Enforce a nonempty response of at most 2 MiB per
image and 8 MiB for the whole manifest. The server checks a restricted
static 8-bit noninterlaced PNG or baseline single-scan JPEG structure.
This is not a full decoder. Independently inspect type, frame count, dimensions
and decode with a memory bound. Reject more than 4,096 pixels on either side,
more than 4,194,304 pixels, animation or decoding errors. Disable remote
loads, redirects, scripting, navigation, persistence and automatic downloads.
Drop bytes and decoded images on dismissal or any scope or expiry change.

Both modes use private no-store responses. A 400 means invalid input,
401 requires login, 409 means stale or unverifiable state, 415/422 indicates
unsupported media or document, and 503 means unavailable. Older servers
may return 404. Never automatically retry, reuse a stale slot or fall back
to Web CID capabilities, raw HTML, generic attachments or remote URLs.
See [acceptance scope](specs/native-inline.md).

## Single-file binary export v4

Use this opt-in read only on schemas 47–55 with the current authenticated
Owner session. Start from one explicitly selected attachment of a current
unarchived message. Construct the URL on the configured mailbox origin.
Never follow a supplied download URL, redirect to another origin, or retry
on the Web, CID, v2, v3 or raw endpoints. Do not issue speculative requests.

`GET /api/workspace/messages/:id/attachments/:attachmentId/export/v4?entityKind=inbound&folder=inbox&ownerUserId=owner&addressId=addr&domainId=domain&mode=metadata`

Encode both path segments and each query value separately. Require all six
keys exactly once. Use only these sources.

| Source | Typed selector | Identity to compare | Limit |
| --- | --- | --- | --- |
| Managed Inbox | `entityKind=inbound&folder=inbox`, public ID with exactly one `email:` prefix | Exact envelope recipient, recipient address ID and domain | 15 MiB or a smaller configured inbound per-file limit |
| Sent | `entityKind=message&folder=sent`, unprefixed public ID | Exact From email, sender address ID and domain | 8 MiB |

These correspond to inbound ingest and the outbound draft-to-message
transfer. Workspace Inbox rows have no verified file writer under this
contract. Reject them, unmapped and plus-alias-only mappings, archive,
Trash, quarantine, disabled identities and ambiguous ownership. Do not
infer the address from display headers. Use the selected address and
domain IDs from the current managed directory. The server verifies the
live session and exact stored recipient or sender against that directory.

1. Use the ordinary Inbox detail or typed Sent body to identify the desired
   file. Request metadata with no pin headers. This makes an R2 HEAD
   observation and rechecks the source without reading the file body.
   Require HTTP 200 and the following `data` shape. Placeholder revisions
   stand for opaque values. The example size is in bytes.

```json
{
  "version":4,"ownerUserId":"owner","id":"email:mail-1","entityKind":"inbound",
  "folder":"inbox","addressId":"addr","domainId":"domain","status":"active",
  "addressEmail":"owner@example.test","sentAt":"2026-08-20T00:00:00Z",
  "scopeRevision":"<64 lowercase hexadecimal digits>","attachmentId":"file-1",
  "filename":"photo.png","contentType":"image/png","size":1234,
  "sha256":"<64 lowercase hexadecimal digits>","inline":false,"contentId":null,
  "disposition":"attachment","state":"ready","exportRevision":"v4.<64 lowercase hexadecimal digits>"
}
```

2. Compare the exact account, typed mail, timestamp, managed identity and
   all previously observed attachment fields including the digest if known.
   For Inbox use the stored envelope. For Sent require the selected body
   digest to match. Keep the entire response frozen in memory. Show the
   file name, MIME, size and expected SHA-256 for explicit confirmation.
   The scope revision binds the session, identity and current message.
   The export revision also binds the file row, digest, private key and
   R2 version. These values compare observations and grant no access.
   Changes to mailbox selection state can conservatively invalidate them.
3. On confirmation use the same GET with only `mode` changed to `download`.
   Supply `X-Attachment-Revision` equal to the frozen `exportRevision` and
   `X-Attachment-SHA256` equal to the frozen lowercase hex `sha256`. Send
   no ranges, conditional headers, CID, v3 or other operation credentials.
   Keep pins out of URLs and logs. Require 200, exact revision echo,
   `Content-Type: application/octet-stream`, exact `Content-Length`,
   `Content-Disposition: attachment` with the same filename, and
   `Content-Digest: sha-256=:<standard base64 of digest bytes>:`.
   Responses use private no-store caching, nosniff and sandbox policy.
4. **Apple Files** clients should enforce the same byte cap, length, name,
   type and digest against the frozen metadata before offering a file.
   Discard on cancellation, changed selection/session, missing evidence or
   late completion. Use a private temporary location, an explicit system
   export picker and cleanup on every exit. No automatic preview, execution,
   sync, overwrite, sharing, opening or sending.

Accepted types are `application/pdf` (.pdf), `image/png` (.png),
`image/jpeg` (.jpg, .jpeg), `image/gif` (.gif) and `image/webp` (.webp).
Require exact lowercase MIME without parameters and an ASCII extension
(case insensitive). The name must be unchanged by the Web sanitizer,
NFKC, at most 255 UTF-8 bytes and fully representable in the 512-character
disposition header. Require one dot. Start the stem with a Unicode letter
or number and use only letters, numbers, combining marks, spaces, hyphens,
underscores and parentheses. Reject trailing spaces and reserved device names.
Exclude inline or CID objects, generic binary types, archives, executables,
HTML, SVG, .eml, multiple extensions and unverifiable legacy metadata.

The server checks unique reference, object key namespace, size, required
writer metadata, native SHA-256 and version. It buffers one capped file,
verifies the full count and SHA-256, checks the format prefix for nonempty
files and rechecks R2 HEAD and D1 before releasing any bytes. A zero-byte
file requires the empty digest. Prefix checks cannot certify file safety.
There is no cross-store lock or long-lived capability. No read flag changes.

Stop on invalid scope or pins (400), missing session (401), inaccessible
or missing file (404), stale or unverifiable evidence (409), size violation
(413), unsupported format (415), or unavailable storage (503). Require
fresh user review after a conflict. Never silently replace a pin.

## Active Inbox text attachment v3

Use this opt-in contract only from an ordinary, unsearched Inbox selection.
A client must match its typed list row and detail, including the Owner, ID,
sent timestamp, recipient address ID, exact envelope, and displayed files.
Do not follow a supplied download URL. Construct these same-origin GETs
locally and preserve the authenticated session. Treat missing v3 fields,
conflicts, cancellation and late responses as a stop. Never fall back to
a different route or automatically replace a selection.

1. GET `/api/workspace/messages/:id/detail?attachmentScope=inbox-v3` with
   the public `email:` ID. The usual `data.detail` gains `inboxScope` and
   each attachment gains `inboxRevision` (null for an ineligible file).
   Require `i3.` followed by 64 lowercase hex digits. Only ready, non-inline
   `text/plain` files with a .txt extension, null CID, stored SHA-256 and
   size at most 262144 bytes can be checked. Detail does no attachment I/O.
2. On explicit file selection, GET
   `/api/workspace/messages/:id/attachments/:attachmentId/export/v3?entityKind=inbound&folder=inbox&mode=metadata`
   with `X-Inbox-Revision` from that detail file. The response uses the v2
   metadata fields below with `version: 3`, `exportRevision` prefixed by
   `v3.` and exact additional `inboxScope` and `inboxRevision` echoes.
   Compare all identity and file fields before showing the digest and size.
3. On confirmation GET the same v3 path with `mode=download`. Keep the
   original `X-Inbox-Revision` and supply `X-Attachment-Revision` and
   `X-Attachment-SHA256` from the accepted metadata. Verify the extra
   `X-Inbox-Revision` echo and all v2 binary checks below before displaying
   literal UTF-8. Discard bytes on any error. Never put pins in URLs or logs.

The scope contains `version: 3`, `ownerUserId`, public `id`,
`entityKind: "inbound"`, `folder: "inbox"`, `status: "active"`,
`recipientAddressId`, `domainId`, `envelopeRecipient`, `sentAt` and
`messageRevision` (64 lowercase hex digits). The stored envelope must match
the active receiving address and enabled domain byte for byte. The route
must be active or imported. A plus tag resolved through a base address
cannot qualify without its own exact managed mapping. The server
checks the live Owner session and excludes archive, deletion, quarantine
and unmapped mail. It binds address and domain versions, message generation,
state timestamp or absent state, body pointer and file version to the
selection. A read-state change can require a fresh detail. The export
revision also binds the R2 version. The server rechecks D1 after HEAD and
after verifying bytes and the final object version. Pins compare observed
state and convey no authority. No cross-store lock is implied.

Reject unexpected or duplicate query keys, ranges, missing pins or wrong
versions (400). Stop on missing session (401), inaccessible or ineligible
rows (404), changed or unverifiable evidence (409) or storage failure (503).
The original detail, Web, CID and v2 Archive paths remain available to
their existing callers. They do not accept the new pin for export.

## Pinned attachment export v2

For a client that needs to download exactly the file reviewed by its user,
use the following GET resource with the authenticated Owner session.

`/api/workspace/messages/:id/attachments/:attachmentId/export?entityKind=inbound&folder=inbox&mode=metadata`

The only other scopes are `entityKind=message` with `folder=sent` or
`folder=inbox`. Use the public message ID including the inbound `email:`
prefix. All three query keys are required exactly once. No other selectors,
CID credentials, inline display or byte ranges are supported. Archive keeps
the underlying folder. Drafts, Trash and quarantine are excluded.

1. After selecting one file, GET `mode=metadata` without pin headers. This
   reads D1 and R2 HEAD only. Check the returned `data` against the selected
   account, mail, file and all previously displayed metadata. Show any
   changes for fresh review. Treat the digest as expected, pending verification.
2. Freeze that response for confirmation. On explicit download, use the same
   path and scope with `mode=download`. Send both `X-Attachment-Revision`
   equal to `exportRevision` and `X-Attachment-SHA256` equal to `sha256`.
   Never put the pins in the URL. The existing v1 attachment path rejects
   these headers. Never retry a failed selection on v1 or with a new pin
   without fresh confirmation.
3. Require status 200, the exact echoed `X-Attachment-Revision`, attachment
   disposition, `application/octet-stream`, exact length and
   `Content-Digest: sha-256=:<base64>:`. Independently bound and hash the
   received bytes against the frozen digest before releasing the file.
   Discard incomplete or mismatched output.

| Metadata field | Value |
| --- | --- |
| `version`, `state` | 2 and `ready` |
| `ownerUserId`, `id`, `entityKind`, `folder`, `attachmentId` | Exact Owner, public mail ID, kind, folder and file ID |
| `filename`, `contentType`, `size` | Stored name, declared MIME and bytes. Limits are 15 MiB inbound and 8 MiB workspace. |
| `inline`, `contentId`, `disposition` | Boolean, string or null, and stored disposition. Download always forces attachment. |
| `sha256` | Expected D1 SHA-256 as 64 lowercase hex characters, including for inbound mail |
| `exportRevision` | Opaque `v2.` followed by 64 lowercase hex characters. Compare literally. |

The revision binds that metadata to the Owner, active parent and attachment
revisions, body pointer, archive state, private object key and R2 version.
Inbound mail without a state row is bound to its creation snapshot and
absence of state. Creating state invalidates that selection. The revision
grants no access. Every request rechecks current ownership and eligibility.
A download checks R2 HEAD before GET, reads the bounded object once, verifies
its digest and size, then rechecks R2 HEAD and D1 before returning bytes.
The checks cover the observed snapshots, without locking later mailbox changes.

Bad or mixed requests return 400. Missing authentication returns 401.
Inaccessible, missing or ambiguous files return 404. Stale selections,
unknown checksums, unsafe or unrepresentable metadata and integrity conflicts
return 409. Oversize files return 413 and storage outages can return 503.
Errors contain no file bytes. Neither the current v1 inbound detail nor
the v1 workspace body is a pinned selection. Their response shapes are
unchanged. No schema migration or checksum repair runs during reads.

## Attachment and raw exports v1

Use the public row ID and append both `entityKind` and the actual `folder` to the
existing GET paths. The authenticated session supplies the Owner.

| Path | Typed scope | Byte limit |
| --- | --- | --- |
| `/api/workspace/messages/:id/attachments/:attachmentId` | `entityKind=inbound&folder=inbox` with an `email:` ID | 15 MiB |
| Same attachment path | `entityKind=message&folder=sent` or `entityKind=message&folder=inbox` | 8 MiB |
| `/api/workspace/messages/:id/raw` | `entityKind=inbound&folder=inbox` with an `email:` ID | 25 MiB |

Typed exports require the active row and its exact Owner, folder and relation.
Only ready attachments qualify. Draft attachment editing is separate. An object
key must match the stored entity and file IDs in the appropriate namespace.
Deleted, quarantined, ambiguous or mismatched records fail closed. Archive
retains the underlying folder. Restore or release an item before exporting.

The Worker checks the declared limit before reading the object, verifies the
actual size and SHA-256, then rechecks the R2 version and D1 revision, state,
pointer and file metadata before responding. Successful typed responses include
`Content-Digest: sha-256=:<base64>:`, `Content-Length`, safe attachment
disposition, private no-store and nosniff. Files use application/octet-stream.
Raw RFC 822 downloads use message/rfc822. The raw limit matches the ingress
ceiling and replaces the former 50 MiB download ceiling. No partial content is
sent before verification.

Attachment checksums come from D1. New raw objects use R2's native SHA-256
check at ingest. For mail deduplicated by its raw SHA-256, D1 independently
pins that digest. Where both values exist they must agree. An RFC Message-ID
deduplication key alone provides no digest. The R2 checksum verifies the
current object version and does not establish the history of prior versions.
No backfill runs during a read.

Missing session returns 401. Mixed, repeated or incomplete parameters return
400. Missing or inaccessible files return 404. Missing typed checksums and
integrity conflicts return 409. Oversize files return 413 and unavailable
storage returns 503. Do not retry a failed typed read with a weaker selector.

For old Web links with no query, `email:` selects inbound only. Other IDs
select workspace attachments only. Raw always requires an inbound ID.
Historical inbound objects without a checksum retain size verification and a
degraded integrity event on the Web path only. Such responses omit
`Content-Digest`. Malformed checksums, noncanonical keys, unknown raw sizes
and missing workspace checksums are rejected. The authenticated inbound
`inline=1` form is Web-only. Signed CID images use their own exact capability
parameters and safe inline image types. Invalid capabilities cannot fall back
to cookies or be combined with typed downloads.

## Mailbox mutations

`POST /api/workspace/mailbox/mutate`

```json
{
  "action": "archive|unarchive|read|unread|star|unstar|trash",
  "ids": ["selected-message-id"],
  "scope": {
    "section": "inbox|sent|archive|starred|label",
    "identityFilter": null,
    "threadScope": "selected"
  }
}
```

`scope` is required; old clients that omit it receive `MAILBOX_SCOPE_REQUIRED`.
Every explicit ID is checked against the authenticated Owner and declared
section/address filter by the server before any write. `identityFilter` is
`null`, `{ "kind": "domain", "id": "..." }`, or
`{ "kind": "address", "id": "..." }`. A foreign identity, section, Owner,
or selected message outside that scope is rejected without a partial mutation.
For `section: "label"`, `scope.labelId` is required and each selected ID must
still belong to that Owner's label. For `section: "starred"`, each selected ID
must still be starred. These two cross-folder views accept only
`threadScope: "selected"`; they never expand a thread or silently include
unselected mail. Drafts can be selected for bulk label management, but are
not targets of this mailbox mutation endpoint.

The client selects only currently loaded rows. “Select all” means all rows
loaded in the current page that match the active search, unread, or starred
filter; it does not mean every result in `searchTotal`. A normal selected-message
operation (`threadScope: "selected"`) changes only the IDs in `ids` and must
not include `threadKeys`. A filtered-thread operation explicitly includes the
selected thread anchors and repeats the current `query` and `filter`; the server
checks each anchor belongs to an explicit ID and resolves only messages in
those threads that match that query, section, address
filter, and unread/starred filter. This can include matching messages outside
the loaded page, but never other search results. An Owner-wide thread operation
uses `threadScope: "owner"` and is an explicit expansion across the Owner's
addresses and inbox/archive/sent sections. Archive and unarchive still affect
only inbox rows; drafts are not bulk-thread targets.

All IDs are resolved and capped at 100 before the transaction. Oversized or
partially invalid requests fail before any write. The write is one D1
`batch()` transaction. Archive and unarchive only operate on inbox-owned rows
and change `archived_at` while retaining the inbox folder. A single-message
archive or unarchive returns
`404 MAILBOX_MESSAGE_NOT_FOUND` when the scoped write matches zero rows.

The response returns affected summaries, movement information, the resolved
scope, and metrics with an explicit `metricsScope.identityFilter`. A null
metrics identity is Owner-global; a domain/address value is scoped to that
identity and is not narrowed to the selected page or search. Clients discard
metrics from a different identity scope and refresh when a message delta does
not fit the current page.

For filtered Sent mutations scoped by attention or delivery status, `skippedCount`
counts messages that leave the requested scope before the write. The summaries include only applied writes.

Trash has no identity filter: entering it clears the current identity filter,
and its list/empty operation is Owner-global. A bulk `trash` action from
any mailbox view is still scoped to the declared identity and section or
cross-folder view membership.

## Mailbox search

`GET /api/workspace/mailbox` accepts `q`/`query` and executes the normalized
query through the owner-scoped D1 FTS5 projection. Free text and the following
operators are supported: `from:`, `to:`, `cc:`, `subject:`, `is:unread`,
`is:starred`, `is:archived`, `is:trash`, `has:attachment`, `attachment:yes|no`,
`date:YYYY-MM-DD` (the exact UTC day), `after:YYYY-MM-DD`,
`before:YYYY-MM-DD`, `status:` and `label:`. `has:attachment` is an alias for
`attachment:yes`; contradictory attachment filters are rejected. Quotes group spaces. Unknown
operators, malformed quotes, dates and statuses return
`INVALID_SEARCH_QUERY`; no user input is interpolated as SQL or as an FTS
column name.

Search pages use the [mailbox cursor](#mailbox-cursor-v3). The first page also
returns `searchTotal` and `searchHitFields`; each result can include a bounded
`searchSnippet` whose private-use delimiters are rendered as text highlights,
never as HTML. BCC, raw MIME, attachment bytes and secrets are not searchable.

### Typed organization v1

Use the existing authenticated Owner session, JSON responses under `data`, and
the normal same-origin write protections. The original actions require schemas 47–55 and
reject URL parameters. Both POST requests take UTF-8 JSON of at most 32 KiB
with exactly the keys specified below. Duplicate keys, unknown fields, implicit
selections and fallback to older mutations are forbidden.

1. `GET /api/workspace/organization/v1` returns
   `{version:1,ownerUserId,labels:[{id,name,nameKey,revision}],items:[]}`.
   Pin the explicit label ID and revision. For deletion, confirm removal
   of that label from **all** its links. No message is deleted.
2. For mail actions, `POST /api/workspace/organization/v1/selection` with
   `{ownerUserId,targets:[{entityKind,id,folder,addressId,domainId}]}` reads
   1–8 distinct typed items. Use exact IDs from a trusted list and managed
   identity. Never infer the address from display headers. Use `message`
   for underlying `inbox` or `sent`, `inbound` with exactly one `email:`
   prefix for `inbox`, and `draft` for `drafts`. Archive uses the underlying
   folder and non-null `archivedAt`. The catalog response now has ordered
   `items`, each echoing its five fields plus `addressEmail`, `subject`,
   `read`, `starred`, `archivedAt`, `labelIds` and `revision`. Drafts report
   read. Show this fresh preview before confirmation. Freeze this order,
   these revisions and the label from this same response. If the client
   cannot establish the exact selection, disable the action.
3. `POST /api/workspace/organization/v1` takes
   `{operationId,ownerUserId,action,labelId,labelRevision,name,targets}`.
   All fields are required. Use explicit JSON nulls for unused scalar fields.
   Send only the five selector keys plus `revision` per item. Every item must
   change as requested. A stale, unavailable or already satisfied item rejects
   the entire batch. No thread expansion, partial success or automatic splitting.

| Action | Label ID and revision | Name | Targets |
| --- | --- | --- | --- |
| `renameLabel` | required | canonical new name | empty array |
| `deleteLabel` | required | null | empty array |
| `addLabel`, `removeLabel` | required | null | 1–8 items |
| `star`, `unstar` | null | null | 1–8 items |
| `read`, `unread` | null | null | 1–8 non-drafts |
| `archive`, `unarchive` | null | null | 1–8 underlying Inbox items |

Names must already be NFC, trimmed, with internal whitespace runs represented
by a single ASCII space. Use 1–48 Unicode scalar values and at most 96 UTF-8
bytes, excluding controls, format characters and unpaired surrogates. The
server enforces the Web `name_key` rule (lowercase under `und`) per Owner.
Revisions are opaque, session-bound SHA-256 comparison values. Authorization
always uses current SQL state. The singleton catalog generation covers label
and typed link changes, including remove and re-add within the same millisecond.
State changes can also invalidate unrelated item selections. Address and domain
checks compare current values and versions, with no history guarantee if all
values and timestamps return to their original state.

Generate a fresh operation ID as ten Unix seconds digits, a dot and a lowercase
UUIDv4, up to 60 seconds ahead. Save the ID and digest before submission. The
digest is lowercase hexadecimal SHA-256 over UTF-8 ECMAScript `JSON.stringify`
of this array with no spacing, slash escaping or extra Unicode escaping.

```js
["organization-v1", operationId, ownerUserId, action, labelId, labelRevision, name,
 targets.map(t => [t.entityKind, t.id, t.folder, t.addressId, t.domainId, t.revision])]
```

Commit and reconciliation return `data.operation` with `version:1`,
`outcome:"committed"`, `ownerUserId`, `operationId`, `requestSha256`, `action`,
`affected` (one for a label command), `committedAt` (UTC) and `expiresAt`
(Unix seconds, issuance + 86400). Verify the receipt against the frozen
request. It proves the historical commit. Refresh to obtain current state.
The transaction records one receipt with the changes. Identical concurrent
requests converge on that receipt. A changed payload conflicts. Limit 1024
live receipts per Owner with up to 16 expired receipts pruned per commit.

After a timeout or uncertain result use **only** GET on the same base path
with both headers `X-Organization-Operation-Id` and
`X-Organization-Request-SHA256`. Missing confirmation (404), expiry (410),
a service error (503) or transport loss leaves the outcome unresolved.
Never retry the mutation automatically or infer success from mailbox state.
Malformed input returns 400. Conflict (409) requires inspection and fresh
confirmation for any new command. A stale or changed session requires
reauthentication. Older schemas return 503 for this opt-in feature.

#### Recoverable Trash and Inbox category actions (schemas 52–56)

These two opt-in actions reuse the organization v1 paths, authenticated Owner,
32 KiB request limit, ordering, 1–8 item bound, receipt shape, 24-hour lifetime
and GET headers above. Their selection and POST shapes and **raw-byte**
request hash are distinct. Existing actions keep their original digest.
Never send a generic mutation, delete, category or label request as fallback.

1. `POST /api/workspace/organization/v1/selection` with exactly
   `{ownerUserId,action,category,scope,targets}`. Each target is exactly
   `{entityKind,id,folder,addressId,domainId,addressEmail}`. Use the typed
   underlying folder and public ID rules above. Include the exact managed
   email matching the stored envelope recipient for Inbox, or stored From
   for Sent and drafts. Do not infer it from display headers. Obtain the
   identity from the active mailbox and managed address directory.
   All targets must have the exact same `addressId`, `domainId` and
   `addressEmail` as the first target, even in Starred or a label. Mixing
   identities under the same Owner or domain returns 400 at selection and
   submission, including individually valid revisions. No change or receipt
   is written. This rule applies only to `trash` and `setCategory`.
2. Set `scope` to exactly `{section,category,labelId}`. Use one section
   `inbox`, `archive` (archived Inbox), `sent`, `drafts`, `starred` or `label`.
   For `label`, pin a current owned label ID, otherwise use null. Use the
   current Inbox source category or `all`. Other sections require `all`.
   Only the selected rows participate. Never send thread keys, a query,
   implicit all-results selection or an automatically split operation.
3. For `action:"trash"` the top-level `category` must be null. Trash requires
   an ID accepted by typed restore. Raw IDs allow ASCII letters, digits,
   underscore, colon and hyphen, no dots or leading `email:`. The one public
   `email:` prefix is mandatory for inbound only. The whole public ID is
   at most 256 characters. The existing typed restore projection must find
   every moved item in the same transaction, with its original folder,
   archive timestamp and identity. Recover with a **fresh** selection from
   `/api/workspace/trash/restore/v1`. No permanent deletion is involved.
4. For `action:"setCategory"` use only active unarchived Inbox and specify
   `primary`, `transactions`, `security`, `updates`, `subscriptions`,
   `promotions` or explicit null to clear a manual override. The Web aliases
   `social` and `forums` are invalid here. Setting the current automatic
   result as an explicit override is a change. Repeating an existing override
   or resetting an already automatic row rejects the entire selection.
5. Verify `data.version:1`, Owner, action, category, scope, catalog and
   ordered selection. Each item has all six target fields plus `subject`,
   `read`, `starred`, `archivedAt`, `labelIds`, `inboxCategory` (effective),
   `inboxCategoryOverride` and opaque `revision`. Both category fields are
   null outside ordinary Inbox. Show the current rows and proposed effect.
   If any client edit, upload or send is pending or unresolved, stop and
   reconcile first. Cancel the selection on a changed view or identity.
6. After explicit confirmation, `POST /api/workspace/organization/v1` with
   exactly those five selection fields plus a new `operationId` in the format
   above. Add only `revision` to each six-field target. Maintain target order.
   Persist the operation ID and lowercase SHA-256 over the **exact UTF-8
   request body bytes** before transmission. Every byte including whitespace
   is significant. No BOM, duplicate fields, URL parameters or POST receipt
   headers. Verify every receipt field including action and affected count.
   A response lost after submission permits only the existing organization
   receipt GET. A missing, expired or unverifiable receipt leaves the result
   unknown. Never retry or derive a historical outcome from a list refresh.

The following synthetic digest vector without a trailing newline hashes to
`47b2305f07473bcc35651cdc56f760fb0cd89eba3037abaef0464d3cbed2ba35`.
Its operation time and revision are illustrative.

```json
{"ownerUserId":"u","action":"setCategory","category":null,"scope":{"section":"inbox","category":"updates","labelId":null},"targets":[{"entityKind":"inbound","id":"email:m","folder":"inbox","addressId":"a","domainId":"d","addressEmail":"a@example.test","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"operationId":"1800000000.12345678-1234-4abc-8def-123456789abc"}
```

The selection binds the proposed effect, section, current identity, managed
domain, active session, document, labels, underlying state, source version
and category inputs. A new message or unrelated identity change can invalidate
a review. The server rejects ambiguous mappings, unavailable versions, missing
draft generations, outstanding staged draft bodies or file operations, unsafe
file states and unresolved send claims. For safety this includes Sent rows
with queued, submitting, delayed or failed current delivery status or unfinished
attempts. An unobservable local edit must be handled by the client. Only
metadata changes. No content, attachment or raw object reads, provider calls,
mark-read, automatic categorization requests or quarantine release are needed.
Schema 51 and earlier refuse these actions. See [scope and negative
cases](specs/typed-trash-category.md).

### Verified collection details v1

Use these two opt-in GET endpoints with an active Owner session. They are
available on schemas 46–55 with the separately approved server-only
`SEARCH_PROOF_SIGNING_KEY`. They derive a collection-specific session key
with HMAC-SHA256 and separate purposes for cursors, revisions and selections.
Search proofs and ordinary mailbox cursors cannot be interchanged with them.
The [scope and acceptance plan](specs/collection-details.md) covers this
source batch.

1. List with `GET /api/workspace/collections/v1?collection=label&label=work&limit=40`.
   Supply exactly one `collection` from `archive`, `starred`, `label`. Only
   Label requires and permits `label`, the canonical owned ID. Optional
   `identity=domain:ID` or `identity=address:ID` narrows the selection.
   Use 1–40 for `limit` (default 40). For another page, repeat the selection
   scope and send its opaque `cursor`. The order is descending stored
   timestamp, public ID and type. Never silently restart after a cursor error.
2. Read `data.page` containing `version:1`, `collection`, nullable `labelId`
   and `identityFilter` (an object with `kind` and `id` when present),
   `messages`, `limit`, `hasMore` and nullable `nextCursor`. Each item contains
   `ownerUserId, entityKind, id, folder, addressId, domainId, addressEmail,
   status, archivedAt, labelName, subject, sentAt, read, starred, deliveryStatus,
   revision, expiresAt, proof`. Status is `active` (also for archived members).
   Archive time, selected label name and delivery status can be null. Drafts
   use their update time for `sentAt` and have no unread state.
3. On selection call `GET /api/workspace/collections/v1/detail`. Repeat only
   the original `collection`, `label` and `identity` criteria that were used.
   Append exactly the item's `entityKind, id, folder, addressId, domainId`.
   Encode the public ID once, for example `id=email%3Aexample`. Set
   `X-Collection-Proof` to the complete opaque `cp1` value. Keep it out of
   URLs, history and logs. The server binds it to the Owner, session,
   collection, filter, typed item, managed address, version and expiry.
   `expiresAt` is Unix seconds, at most five minutes from issue and capped by
   session expiry.
4. Read `data` directly. It echoes version and scope plus the selected
   item's fields except `proof`, and adds `from` (a name and email object),
   `to`, `cc` and `replyTo` (arrays of those objects), `body` (plain text)
   and `bodyState` (`text` or verified `empty`). Compare the echoed selection,
   revision, expiry and current navigation before display. Treat all mail
   fields as untrusted text. Never render them as HTML. Display addresses
   are independent of `addressEmail`, the managed identity. A missing inbound
   To header remains an empty list. No Bcc, hidden headers, object keys,
   attachments or raw messages are included.

| Collection | Current eligibility |
| --- | --- |
| Archive | Explicit non-null archive time, underlying Inbox or Sent. The current Web archive action only archives received mail. |
| Starred | Current star on Inbox, Sent or Drafts, including archived members. |
| Label | Exact owned label and typed message link on Inbox, Sent or Drafts, including archived members. |

An `inbound` ID has exactly one `email:` prefix and requires `folder=inbox`.
A `message` uses Inbox or Sent, a `draft` uses Drafts. Both use unprefixed
IDs. Use lowercase folder tokens. The list omits deleted or quarantined
mail, unmapped identities, disabled addresses or domains, drafts lacking a
managed sender, missing typed index entries and missing active body records.
Recipients require active or imported routing and matching stored envelope
or workspace recipient. Senders must be send-enabled. Subjects are bounded
to 4 KiB and stored visible address fields to 16 KiB per item.

The server checks live membership and session together before and after the
read. This reader makes no mail changes, read acknowledgements, search queries
or indexing writes. Normal authentication session maintenance still applies.
It requires complete plain text within 1 MiB and canonical objects within
2 MiB. The server verifies object ownership, key, size, digest and UTF-8
byte counts. Unverified historical inbound snippets, possible truncated
inline projections and HTML-only content return 409 `BODY_INCOMPLETE`.
A list entry does not promise that complete plain text is available.

Unknown, empty, duplicate, mismatched or malformed parameters or proofs are
rejected with 400. Missing authentication returns 401. On list, a missing or foreign
label or identity returns 404. An owned but disabled identity yields a
successful empty page. A stale, expired or changed selection
returns 409. Missing signing material or unsupported schema returns 503
`COLLECTION_PROOF_UNAVAILABLE`. Discard the selection on failure, refresh and
select again. Do not fall back to a bare-ID, Web, search or Trash lookup.

### Active search proofs v1

`GET /api/workspace/mailbox/search?folder=sent&query=subject%3Ainvoice`
is an opt-in metadata page for clients that need to open a specific current
search result. Existing mailbox search and cursor contracts remain available.

Both new endpoints require the dedicated server-only Worker Secret
`SEARCH_PROOF_SIGNING_KEY` described in [Deployment](../DEPLOY.md#deployment-variables).
Missing or invalid key material returns 503 `SEARCH_PROOF_UNAVAILABLE` on
valid authenticated requests. Stop without falling back to an unbound read.
Rotation invalidates outstanding search cursors, revisions and proofs.
The session digest is only context for the server's key derivation.
Revision, cursor and proof MACs have distinct purposes.

- Require one explicit `folder` (inbox, sent or drafts) and a nonempty
  `query` of at most 200 UTF-16 units without surrounding whitespace.
  Encode a literal plus as `%2B`. Use the search language above except for
  `is:trash` and `is:archived`, including quoted and escaped forms.
  Optional criteria are the existing `filter`, canonical `category`,
  `identity` and Sent `status`. Reject duplicate, empty or unknown parameters.
- Only active, unarchived records with an exact current managed address and
  enabled domain belonging to the Owner qualify. The stored mailbox and FTS
  address must match that identity. For inbound mail use the stored envelope
  and managed recipient mapping. For workspace Inbox use the recipient, and
  for Sent and Drafts use the sender. Exclude deleted and quarantined mail.
  Attachment predicates check only ready files on that exact typed relation.
  Unmapped history can still appear in the original mailbox.
- Page parameters are `limit` (1–100, default 40) and optional `cursor`.
  The v3 cursor has a separate signing scope. Do not exchange cursors with
  the original mailbox. `data.page` returns `version: 1`, `folder`, `query`,
  `filter`, `category`, `identityFilter`, `deliveryStatus`, `limit`, `messages`,
  `hasMore` and `nextCursor`. This page omits totals, snippets, recipients,
  provider details and message bodies.
- Each row has `ownerUserId`, public `id`, `entityKind`, `folder`, `domainId`,
  `addressId`, `status: "active"`, `subject`, `sentAt` (draft update time for
  drafts), `read`, `starred`, `deliveryStatus`, opaque `revision`, `expiresAt`
  (Unix seconds) and a 102-character `proof`. The server HMAC binds the
  exact effective criteria, typed identity, revision and expiry. The
  revision covers the indexed generation, displayed fields, parent state,
  address, domain and body pointer and digest. Proofs last at most five
  minutes, capped by the issuing session. Keep queries, cursors and proofs
  out of logs. Store proofs only with the current in-memory selection.

On explicit opening, GET `/api/workspace/mailbox/search/body` with the same
criteria and exact `id`, `entityKind`, `domainId` and `addressId` from that
row. Omit `limit` and `cursor`. Send the original proof only in
`X-Search-Proof`. The ordinary typed body route rejects this header.
Compare the returned `data.version`, Owner, typed identity, active status,
revision and expiry against the selection before showing `body`.
`bodyState` is `text` or `empty`. Discard late replies after a selection,
search or session change.

The server authenticates the proof, reruns the original search restricted to
one typed row, verifies any canonical body object and checks the result again
after object I/O. It checks session currency before returning. This proves
membership at the observed read, without freezing the mailbox or page
position. A repeated read must still pass all checks. The proof grants no
write, attachment access or delivery action. The routes never mark mail read.

Malformed or mismatched requests return 400, unavailable sessions 401,
unknown identity filters on page requests 404, and expired, changed,
incomplete or inaccessible selections 409. Storage failures may return
503. Stop on failure and require a fresh search and selection. Never
automatically retry with another kind or a weaker URL.

## Delivery attention

- `GET /api/workspace/attention/summary` returns `{ pendingCount, snapshot: { version, asOf } }`.
- `POST /api/workspace/attention/summary` first reconciles ready Resend events
  for the authenticated Owner, then returns the summary with a `replayed` event count.
  A request processes up to four provider IDs and four events per ID. The optional
  `messageId` query parameter limits replay to the current Resend ID of that owned
  Sent message. An invalid or repeated parameter returns 400. An inaccessible
  message triggers no replay. If replay fails, the response includes
  `replayFailed: true`, the committed replay count and the available summary.
  It sends no mail.
- `GET /api/workspace/attention?view=pending|history&kind=<kind>&limit=20&cursor=<opaque>`
  returns `{ notices, nextCursor, summary }`. Pending is the default. The page
  limit is 1–50. The cursor is bound to the Owner, view and type. Each notice has
  `id`, `version`, `messageId`, `kind`, `state`, `occurredAt`,
  `acknowledgedAt`, `closedAt`, a bounded `subject` and `sender`.
- Kinds are `delayed`, `failed`, `bounced`, `complained`, `suppressed` and
  `stale_submitting`. States are `open`, `acknowledged`, `resolved` and
  `superseded`. The inbox identity filter does not narrow these endpoints.
- `POST /api/workspace/attention` accepts
  `{ action: "acknowledge" | "reopen", incident: { id, version } }` or
  `{ action: "acknowledge_all", snapshot: { version, asOf } }`. Submit the
  server-returned snapshot for the pending collection the Owner confirmed.
  The result is `{ changed, summary }`. Repeating the same valid confirmation
  changes zero rows. A missing/foreign/trashed issue returns 404. A changed,
  inactive or already closed incident returns 409 if the action no longer applies.
- `GET /api/workspace/mailbox?folder=sent&filter=attention` returns messages with a
  pending issue in the requested identity/search scope. Cursor and filtered total
  use the same scope. `GET /api/workspace/messages/:id/delivery` includes the
  current delivery status and its active attention record, when present.
- `GET /api/readiness?scope=system` is an authenticated readiness summary. It
  verifies D1 and probes R2 by reading metadata. It omits cleanup and domain
  reports. It does not call provider APIs.

All attention operations enforce session and Owner scope; writes use the usual
same-origin CSRF rules. Status changes record attention independently of the
provider timeline, send retries and workspace flags. See the [lifecycle
contract](specs/delivery-attention-lifecycle.md).

## Delivery retry

Retry is available only when the persisted delivery state is retryable
(`submitting`, `delayed`, or `failed`), the durable idempotency key is present,
the attempt has started, and the attempt remains inside the 24-hour provider
idempotency window. `queued`, `submitted`, `accepted`, delivered, and other
terminal states are not ordinary retry targets.

The UI and server use the same domain eligibility rule. The server additionally
rechecks ownership, message/delivery linkage, persisted key, attempt count, and
window before sending. A business rejection returns a typed conflict/error
response; an expired attempt requires delivery review rather than silently
creating a new provider idempotency key.

## Trash

`DELETE /api/workspace/messages/:id` is a soft delete. It keeps the owned
message, draft, or inbound state and records its deletion time; repeated
requests are idempotent. Normal mailbox lists and counts exclude these rows.

`GET /api/workspace/trash?limit=100&cursor=...` returns one ownership-scoped page across
workspace messages, drafts, and inbound messages. Each item includes its
`deletedAt` and `originalFolder` (`inbox`, `archive`, `sent`, or `drafts`).
The response retains `items`, `hasMore`, and `metrics`, and adds `nextCursor`
(null at the end). Omit cursor for the first page; limit defaults to 100 and
accepts 1–500, while the browser requests 40. The opaque cursor binds the Owner
and the merged deletion-time/public-ID/kind order across all three sources.
It remains usable after its boundary record is removed. Invalid or foreign
cursors return `400 INVALID_CURSOR`; invalid limits return `400 INVALID_LIMIT`.
Every request still checks the authenticated Owner independently of the cursor.

`POST /api/workspace/trash/:id` restores an item to the persisted folder and
archive state. `DELETE /api/workspace/trash/:id` permanently deletes only an
owned trash item. Permanent deletion removes delivery status, attempts,
events, receipts, attachment/body metadata, and their owned R2 objects. The
operation is ownership-preflighted and safe to retry. It commits the owned D1
deletion before deleting R2 objects, so a storage failure cannot leave live D1
pointers to missing data. The same D1 transaction records every object in
`workspace_r2_cleanup_queue`; successful deletes mark those records completed
and retain the lifecycle evidence. `cleanupPending: true` means retry/backoff or
manual review remains. Claim tokens, leases, bounded attempts, canonical key
scope, and source ownership make later API or reviewed maintenance replay
idempotent.

`POST /api/workspace/trash` with `{ "action": "empty" }` permanently deletes
all owned trash items up to the bounded batch size. Expired trash is reported
by `scripts/maintenance.ts --trash-retention-days 30` in dry-run mode; the
maintenance command does not perform remote destructive trash cleanup.

### Typed single-item Trash restore v1

Use only `/api/workspace/trash/restore/v1` with a current Owner mailbox session and
schema 46 through 55. This opt-in contract never falls back to ID-only Web operations.
Responses below describe the normal `data` envelope. No R2, send, purge, read
flag change or release from quarantine is part of this contract.

1. `GET ?limit=40` returns `{version:1, items, nextCursor}`. Use 1–40 and
   optionally `&cursor=...` from this list. The cursor is only a position.
   Each item contains `ownerUserId, entityKind, id, addressId, domainId, email,
   subject, deletedAt, folder, archivedAt, originalFolder, revision`.
   The subject is a confirmation preview of up to 1,024 characters.
   `folder` is the stored inbox, sent or drafts folder. `originalFolder` is
   archive when `archivedAt` is non-null, otherwise the stored folder.
   Use `inbound` with exactly one `email:` prefix, or `message` or `draft`
   with an unprefixed ID. The ID is at most 256 ASCII characters from
   `A-Za-z0-9:_-`. The server requires a matching owned account, enabled domain,
   current indexed message and exact active address. Inbound recipients require
   enabled routing (active or imported) and the stored managed envelope.
   Workspace Inbox uses the recipient, Sent and Drafts use a send-enabled
   sender. Only canonical UTC deletion times with seconds or milliseconds qualify. Ineligible, quarantined or unmapped items are omitted. This is a
   list of restorable items, not a total Trash count.
2. For detail, commit and lookup always use the same URL parameters
   `?folder=trash&entityKind=inbound&id=email%3Aexample` with the item's actual
   kind and percent-encoded public ID. `GET` with `X-Trash-Revision` equal to
   the selected opaque lowercase SHA-256 revision returns `{version:1, item}`.
   Check the full scope and show the destination before confirmation. This
   read-only confirmation detail excludes bodies, Bcc, keys and provider data.
   Selection binds the current session, identity, deletion generation, archive,
   row, search document and applicable draft or delivery versions.
3. Persist the operation and its digest before one user-confirmed `POST`.
   Use normal same-origin write protection and UTF-8 JSON up to 4,096 bytes
   containing exactly `operationId, ownerUserId, revision` as strings.
   Operation ID is ten decimal Unix seconds, a dot and a lowercase UUIDv4.
   Future skew is limited to 60 seconds. The digest is lowercase hex SHA-256
   of UTF-8 `JSON.stringify(["trash-restore-v1",operationId,ownerUserId,entityKind,id,revision])`
   with no spaces or trailing newline. Use the exact public ID before URL encoding.
   A successful response contains `operation` with `version:1`, `outcome:"committed"`,
   `operationId, ownerUserId, entityKind, id, requestSha256, folder, archivedAt,
   restoredAt, expiresAt`. Compare every binding. Restore clears deletion and
   advances version fields while retaining the original archive state, flags,
   labels, content, attachments and delivery state. Refresh the destination.
4. On interruption, timeout or `503 TRASH_RESTORE_UNKNOWN`, use only `GET`
   with `X-Trash-Operation-Id` and `X-Trash-Request-SHA256` on that typed URL.
   The same receipt confirms a historical commit even if the item moved again.
   An identical duplicate cannot restore a later deletion. Never retry
   automatically, infer failure from 404, or infer success from a missing item.
   Keep the outcome unresolved if lookup is unavailable, unconfirmed or expired.

Unknown or duplicate parameters are invalid (400). Stale selections, conflicting
ID reuse, mismatched digests and full receipt capacity return 409. Lookup without
a matching owned typed receipt returns 404. Operations expire at the encoded
time plus 86,400 seconds (410), even after pruning. At most 1,024 live receipts
per Owner are allowed. A commit prunes up to 16 expired records. Older schemas
return 503. See the [source plan](specs/typed-trash-restore.md).

The legacy Web paths still use their existing request shapes. Ambiguous IDs
and changed deletion generations fail closed. A v1 restore during a Web bulk
Trash action can invalidate the entire selection, even for an unrelated
message. Refresh before selecting again. Cleanup checks for surviving key
references and sends aliases to manual review.

## Evidence boundary

Unit, D1 integration, isolated Playwright, and axe checks use local/fake
bindings and do not prove production delivery. Production deployment, remote
migration, real Resend calls, Email Routing, and real-mail smoke tests remain
explicit operator actions.

## Optional mail AI

`GET /api/workspace/messages/[id]/ai?language=zh-CN|en` reads an owner-scoped cache, never the model. Request `language` remains a validated legacy interface-context field; the saved preference controls output, with auto resolving to the saved workspace background language for all callers. `POST` to the same path accepts only `{ "language": "en", "regenerate": false }` (JSON, at most 1024 bytes); `regenerate` is optional. URL, model, key and body overrides are rejected. Authentication, CSRF and no-store policies apply.

The standard envelope contains `{status, analysis, language?, truncated?, updatedAt?, refreshing?, appliedCategory?}`; status is `disabled`, `unconfigured`, `empty`, `processing` or `ready`. Analysis contains `summary`, `keyPoints`, `actionItems`, verbatim `dates`, `language`, and nullable `suggestion: {category, confidence, reason}`. Categories are primary, transactions, security, updates, subscriptions and promotions. Retired social/forums filter and mutation IDs normalize to updates. AI-confirmed category PATCH requests set `onlyIfAutomatic: true`; the database updates only a null category override, so concurrent manual edits win and the response returns their current summaries. `language` exposes the effective output-language code when present. GET never mutates categories. When automatic classification is enabled, explicit POST analysis can save an automatic category and return appliedCategory. A successful null suggestion clears an existing automatic category and returns the local-rule fallback as appliedCategory; manual overrides, current consent and saved-analysis guards are preserved atomically. The category PATCH endpoint records manual choices. AI-confirmation requests use category all for the selected message while retaining its identity filter, so an automatic category change does not invalidate an open reader’s old category link. updatedAt is the last successful generation time; refreshing indicates an in-flight replacement while a previous valid result is retained. Failed regeneration preserves that success.

Only owned inbox messages are supported, including archived inbox sources. Trash, quarantine, blocked messages, sent mail and drafts cannot generate analyses. Claims expire after 60 seconds, with a 30-second cooldown and 30 attempts/hour per Owner. Body/model/endpoint/language/schema changes invalidate caches. Permanent deletion triggers cache cleanup. See [privacy, environment configuration and error codes](AI.md).

### Translate an inbox message

`POST /api/workspace/messages/[id]/ai/translate` accepts only `{ "language": "ja" }` (JSON, at most 1024 bytes). Supported targets are `zh-CN`, `zh-TW`, `en`, `ja`, `ko`, `fr`, `de`, `es`, `it`, `pt` and `ar`. The standard private, no-store response contains `{text, language, truncated}`. A true `truncated` means the requested translation covered only the bounded beginning of the body.

The endpoint uses the same authentication, CSRF, inbox eligibility, Provider routing and hourly Owner quota as analysis. Each POST applies to one confirmed request for the server-owned message body. Each accepted call invokes at most one provider. The translation itself is transient. See [reader translation and privacy details](AI.md#translate-a-message--翻译邮件).

### Owner AI settings

`GET /api/workspace/ai/settings/providers` lists the sanitized provider settings. `PATCH` at the same path accepts one revision-checked action. Use `save-settings` for the AI enablement, language, classification, default provider and `default-only` or `round-robin` strategy. Use `save-provider` for an individual provider configuration, with an optional new or cleared key. Use `delete-provider` with a provider ID to remove it. Both methods return the updated public settings view. See [the provider settings implementation](../src/lib/server/ai/provider-settings.ts) for shapes.

The compatibility endpoint can still read the default provider. Legacy single-provider writes cannot replace multi-provider settings.

`GET /api/workspace/ai/settings` returns `{settings, hasApiKey, canSave, revision, source}`.
`settings` contains `enabled`, `baseUrl`, `model`, `apiFormat` (`chat-completions` or
`responses`), `timeoutMs` (100–30000), `maxInputChars` (256–32000),
`automaticClassification` (boolean, default false), `summaryLanguage` (`auto` or a canonical BCP 47 tag up to 64 characters), and
`backgroundLanguage` (`zh-CN` or `en`). Missing legacy fields default to `auto`
and `zh-CN`; clients omitting them on save preserve current preferences. All auto callers use the language saved with AI settings. Classification opt-in is independent of Telegram and only queues newly arriving eligible mail; server-only consent tokens are never accepted from or exposed to clients.
`PATCH` accepts those fields plus the latest `revision`, optional `apiKey` and
optional `clearApiKey` (JSON, at most 12 KiB). Blank/omitted keys are retained;
endpoint changes require key re-entry. Delete with `clearApiKey: true` while
disabled. Unknown fields and invalid public HTTPS endpoints are rejected.
Only the singleton Owner can read/write these settings; authentication, CSRF
and no-store apply. Neither API returns plaintext/ciphertext keys. Stale saves
return 409 `AI_SETTINGS_CONFLICT`; encryption setup errors return 503
`AI_SETTINGS_KEY_UNAVAILABLE`. Saving has no provider call and takes effect
on the next analysis request. Existing encrypted settings override environment
defaults. The language preferences reuse the existing settings JSON; Telegram
automatic generation additionally requires migration 0031. See the
[summary and classification SPEC](specs/ai-summary-and-automatic-classification.md). Schema 32 is required; durable classification jobs, independent automatic/manual category fields and last-success times are added by migration 0032.

AI provider URLs accept either an HTTPS base or a full `/responses` or `/chat/completions` URL. The selected API format determines the final method path; it is appended once. Stored URL values are preserved to retain encrypted-key bindings.

For direct OpenAI Platform requests, the adapter uses the official `api.openai.com`
origin with strict structured output: Responses `text.format` and
`max_output_tokens`, or Chat Completions `response_format.json_schema` and
`max_completion_tokens`. Common provider failures use `AI_PROVIDER_AUTH`,
`AI_PROVIDER_FORBIDDEN`, `AI_PROVIDER_MODEL_NOT_FOUND`, `AI_PROVIDER_NOT_FOUND`,
`AI_PROVIDER_BAD_REQUEST`, `AI_PROVIDER_QUOTA` and `AI_RATE_LIMITED`. Upstream
401/403 do not expire the workspace session: they return an application 503 with
a provider error code and `retryable: false`. Provider quota failures return
429 without an automatic retry. Output-token exhaustion (`AI_OUTPUT_LIMIT`) and
refusal (`AI_REFUSED`) return 502 without partial analysis or upstream messages.

Provider failures may include a safe `error.details.reason`: `provider_http_<status>` or a fixed network category (`provider_redirect`, `provider_tls_error`, `provider_dns_error`, `provider_header_error`, `provider_network_error`). These diagnostics never include upstream messages, URLs, keys or email content.

`AI_TIMEOUT` with `error.details.reason: before_provider_request` means the local time budget expired before invoking the provider. Background classification defers this work without consuming its single generation attempt; a timeout after invoking the provider is not automatically retried.

## Confirmed real-send v2 (default closed)

The [v2 HTTP contract](specs/real-send-v2-http.md) defines authenticated
capability, exact saved-draft preflight, explicit one-shot confirmation and
read-only receipt lookup. It is separate from fake v1 and legacy send. The
source permits new submission only with complete schema 56 and both
explicitly enabled, separate server-side dispatch and signed callback lanes.
Schemas 53–55 support ordinary typed operations and historical submission receipt recovery
only. The distinct signed delivery lookup is schema 55/56 only and reports
at least one recipient observation, never aggregate delivery.
There is no enabled runtime or provider acceptance evidence from this source change.
Accepted is not delivered. After a possibly attempted confirmation, use the
original operation and request digest for lookup only, never re-submit.

Schema56 source-only typed origin and durable create recovery are documented in [draft lineage](./specs/draft-lineage-v2.md). New real submission requires complete 56, immutable typed manual/single Reply/Forward origin and exact current review; unknown and Reply All cannot dispatch. Signed evidence remains independently available on 55/56. No shared PRE/production migration or deployment is approved.
