# FlareMail Telegram mail

For a FlareMail profile photo for your Telegram account or bot, use the
[Logo downloads](./brand/README.md) (1024 × 1024 JPG/PNG avatars).

Each Worker has one optional Telegram Bot for inbound notifications and mail
actions. The Owner can bind one Telegram private chat, confirm it in FlareMail,
then explicitly enable notifications and any mail interaction permissions.

This feature does not replace Resend, Cloudflare Email Routing, the legacy
`INBOUND_NOTIFICATION_ENABLED` / `NOTIFICATION_EMAIL` path, or the profile
`forwardingEnabled` compatibility field. The legacy field still controls the
existing email summary behavior; it does not enable Telegram and it does not
forward the original message.

## Data and delivery boundary

The inbound Worker first stores the accepted message in D1/R2. When Telegram
is enabled, configured, and the schema required by the deployed Worker is present, the same D1 batch inserts a
small Telegram outbox row only when all of these checks pass:

- the trusted Email Routing envelope recipient resolves to an active managed
  address owned by the stable workspace Owner;
- the user has an active, enabled binding with the current authorization
  version;
- the message is not deleted; and
- the Telegram tables are available.

The local username, Access identity, MIME `To`/`Cc`, `Delivered-To` header, and
editable profile email are intentionally not trusted for this decision. The
envelope recipient and matched address ID are stored with each inbound message.
The outbox stores ownership, message ID, binding ID, and authorization
version, not raw MIME, body, attachment bytes, or a copied notification
payload. The dispatcher reloads the message and binding before every send.

The Telegram notification contains either a privacy-mode line or the sender,
recipient, subject, server-persisted receive time rendered in the Owner's
stored timezone, attachment count, and an optional bounded plain-text summary.
The receive time is `email_messages.created_at`; an untrusted RFC 5322
`Date` header is not used as the delivery clock. Invalid user timezone values
fall back to UTC. Full bodies are available separately on request if permitted.
Notifications include a **View in FlareMail** link using authenticated mailbox
URL state (`?folder=inbox&message=email:<storage-id>`). An eligible notification
also includes action buttons for the current mail state and permissions. Web
page previews and Telegram markup parsing are disabled.

Delivery is at-least-once around the external API boundary. A Worker timeout,
connection failure, or database finalization failure becomes
`unknown_delivery` and is never retried automatically. A manual retry warns
that Telegram may already have displayed the message. A `sent` row is never
an automatic retry target.

## Mail interaction permissions

Open the Telegram settings tab and expand **Mail interaction**. Existing and
new bindings start with all five interaction permissions off. Turn on the master
switch and each permission you want the Bot to use. Choose Simplified Chinese
or English for the Bot in the same settings. Existing bindings default to
Simplified Chinese. AI summary language has its own setting.

| Permission | Default | Allows |
| --- | --- | --- |
| Enable mail interaction | Off | Grants access to the selected permissions below |
| Allow viewing full messages | Off | On-demand plain-text mail in the private chat |
| Allow quick replies | Off | A plain-text reply with a mandatory preview and confirmation |
| Allow organizing mail | Off | Category, read status, stars, archive, labels, trash and restore |
| Allow managing blocked senders | Off | Review, add or remove an Owner-wide exact sender rule |

The notification switch controls incoming alerts. Privacy mode takes precedence
over the interaction permissions and keeps the notification to the minimal alert
and the authenticated Web link. Turning off a permission, switching to privacy
mode, using `/stop` or unbinding invalidates the affected pending actions. Re-enable
access and use a current notification to start again.

Telegram Bot private chats are processed by Telegram and are outside its
end-to-end encrypted Secret Chats. Viewing a body or writing a reply sends
that content to Telegram. Revocation prevents further access within FlareMail
but cannot erase content already sent to Telegram or recall a provider request
that has already started. Content protection is a Telegram client feature.

## Use the mail buttons

An eligible new notification can show **Read full email**, **Quick reply**,
**Mark as read** or **Mark as unread**, its current category, **Star** or **Unstar**,
**Archive** or **Unarchive**, and **More actions**. The More actions menu
contains the applicable label, block sender, and trash or restore controls.
Use **View in FlareMail** for the full reader and attachments.

- **Read full email** opens the message as plain text. HTML-only messages are
  converted to text without running scripts or fetching external resources.
  The Bot sends a separate body message with page controls, **Close body**,
  and a reader link. It marks partial content. Opening text in Telegram does
  not mark mail read.
- The **Category** button shows the current Inbox category and opens the
  shared category menu. Choose Primary, Transactions, Security, Updates,
  Subscriptions, or Promotions. A manual choice overrides automation for
  this message only.
  Use **Restore automatic category** to clear the manual choice.
- **Manage labels** adds or removes existing labels on this message. A single
  Inbox category reflects its purpose. Multiple labels can coexist and are
  visible across mail folders. Create or rename the labels in FlareMail.
- **Block sender** shows the exact address and asks for confirmation. Future
  matching mail to any of the Owner's managed addresses enters Quarantine and
  skips ordinary notifications. The rule uses the existing MIME From and
  envelope sender policy and exact address matching. Existing mail remains
  where it is. Unblocking does not automatically release quarantined mail.
  [Blocked sender semantics](./specs/blocked-senders.md)
- **Move to Trash** asks for confirmation. Use **Restore** while the message
  remains eligible for recovery. Permanent deletion is available in the Web
  workspace.

`/start` and `/help` explain linking. `/start <token>` is sent by opening a
fresh one-time binding link. Send `/stop` as a standalone message to revoke
the binding. Use the buttons to work on individual notifications. Unattached
chat text is ignored.

## Quick reply

1. Click **Quick reply** and enter plain text as a Telegram reply to the Bot's
   prompt. You can also use Telegram's native Reply on an eligible notification.
2. Check **From**, **To**, **Subject**, and the reply body. FlareMail selects the
   managed identity already matched to the original envelope recipient,
   including the stored match for a `+tag` address. It resolves the reply
   address, signature and thread headers using the same rules as Web replies.
   If that identity cannot send mail, check its sending status in FlareMail.
3. Choose **Confirm send**, **Continue editing**, or **Cancel**. You can also
   reply `/cancel` to the text-entry prompt. Editing replaces the confirmation,
   and only the new preview can submit the edited text. Each prompt targets
   its own message.
4. Check the outcome. A submitting request is in progress. **Accepted** means
   the outbound provider accepted the request. The FlareMail Sent folder and
   delivery timeline track final delivery or failure independently. If the
   result is unknown, inspect the existing Sent item and delivery state before
   deciding whether to retry. Use the workspace's guarded delivery recovery
   for the same request. A new reply creates a separate send.

If a reply was interrupted before a preview appeared, reopen **Quick reply**
or reply to the notification again and enter the text. If **Continue editing**
fails to open a prompt, the original preview can reopen editing or cancel
until it expires. A Worker interruption can require waiting briefly for
maintenance to release the edit claim. Use the replacement preview for
sending. After any attempt to confirm a send, check Sent before starting
another reply.

Quick replies support plain text up to 2,400 UTF-16 code units and one ordinary
reply recipient. The reply plus signature must fit the confirmation preview.
For Reply All, forwarding, formatting and attachments, use the Web workspace.

Initial notification actions expire after seven days. Prompts, confirmation
buttons and follow-up menus expire after 30 minutes. A change to mail or
permissions can make a button stale sooner. If the original Telegram message
can no longer be edited, the Bot can report the outcome in a separate message.
An edit failure does not repeat the mail operation. For a stale menu, open the
current notification or FlareMail.

Body reading permits up to 512 KiB of canonical R2 data per message, processes
up to 64 KiB of HTML and shows up to 24 KiB of extracted text across at most
eight pages. Larger R2 objects may display a partial local excerpt. Label
pages show up to eight items. Telegram limits message text to 4,096 characters
and callback data to 64 bytes. Client rendering and editing behavior can vary.
[Telegram Bot API](https://core.telegram.org/bots/api)

## Optional automatic AI summary

The existing **Include short summary** switch continues to mean a bounded snippet.
The separate **Automatic AI summary** switch defaults off and asks for explicit
consent to send bounded subject/sender/body text to the configured AI provider and
consume the shared Owner quota. Both queue-time and current settings must allow
AI, summaries and non-private delivery. Enabling the switch does not grant consent
to older queued notifications. Privacy mode never generates or displays a summary.

The outbox reuses the mail AI cache and validation. Successful results use a
300-character plain-text **AI summary**; failures fall back to the ordinary
snippet without delaying mail persistence or adding a second notification. The
summary language follows [AI settings](AI.md#summary-language--摘要语言). Automatic
background summary language is the interface language captured on the last
AI-settings save.

Each delivery reserves AI generation at most once, separately from Telegram's
external-send marker. A retry can read an existing ready cache, but does not
initiate a new AI attempt. Short inbound dispatch budgets defer eligible work to
Cron. Permission is checked before AI processing and again before Telegram sends.
Content already submitted to an external provider cannot be recalled by revoking
consent during the request.

Migration `0031_telegram_ai_summary.sql` adds default-off binding/outbox consent
and an AI-attempt marker. The new application accepts schema 30/31 for ordinary
mail, but Telegram requires the new columns; before migration its settings report
that migration is required. **Old production code accepts only schema 30.** Do not
apply migration 0031 to production D1 (or a target sharing it) while that old code
serves traffic:
first arrange an explicitly authorized compatibility deployment that only accepts
schema 31 while retaining the existing schema-30 Telegram implementation, then
the remote migration and feature acceptance. Do not deploy the full feature to
production before migration: its schema-30 Telegram gate suppresses new outbox
rows, so notifications received during that gap would not be queued. A PRE-only deployment does not upgrade
production handlers or prove that migration is safe for production.

The current `mail-ai` Preview uses dedicated D1 and R2. Authorized migrations
run against the verified Preview D1. See [Preview guide](PREVIEW.md).

中文：自动 AI 摘要需要独立授权，已有短摘要开关不会自动升级为外部 AI 同意。
入队/当前授权取交集；隐私模式优先；失败退回原摘要；同一通知不因 Telegram 重试
重复生成。迁移 0031 前须先解决生产旧代码仅支持 schema 30 的兼容问题，不能直接在
与生产共享的数据库上升级；当前独立 PRE D1 可单独授权迁移。收信与 Cron 的真实 handler 仍属于生产，需要单独授权验收。

## Configuration

The checked-in cf JSON targets keep Telegram disabled. For an online deployment,
put all reviewed non-secret Telegram settings in the private
`cloudflare.deploy.json` under `vars`. The native cf configuration treats this
file as authoritative: the next code deployment replaces Dashboard-only variable
edits with the target values. Before the first cf deployment, migrate existing
Dashboard non-secret variables into this target, including an intentionally
enabled `TELEGRAM_ENABLED`, the bot username, base URL and timeout. Do not rely on
the retired `keep_vars` behavior.

Store secret values in the Worker's Dashboard secrets or provide a reviewed
restricted secrets file through the production release workflow. List required
existing secret names in the target `secrets` array; never store their values in
JSON targets, command arguments or Git. Production deployment remains a
separately authorized step.

| Variable | Kind | Required when enabled | Purpose |
| --- | --- | --- | --- |
| `TELEGRAM_ENABLED` | non-secret var | yes | Global feature switch; default `false` |
| `TELEGRAM_BOT_USERNAME` | non-secret var | yes | BotFather username without `@` |
| `APP_BASE_URL` | non-secret var | yes | Credential-free HTTPS origin used by the detail button |
| `TELEGRAM_TIMEOUT_MS` | non-secret var | no | Telegram request timeout, bounded to 1–15 seconds, default 5 seconds |
| `TELEGRAM_BOT_TOKEN` | secret | yes | Bot API credential |
| `TELEGRAM_WEBHOOK_SECRET` | secret | no | Optional independent override; otherwise derived from the Bot Token |

`APP_BASE_URL` must be an origin with no path, credentials, query, or
fragment. Production and preview require HTTPS. Development/test may use
`http://127.0.0.1`, `http://localhost`, or `http://[::1]`. The Bot Token and
any explicit webhook-secret override must never enter Git, a client response,
a user-visible or persisted application URL, or application logs. Telegram
does not provide a webhook secret: FlareMail derives a stable HMAC-based value
from the Bot Token when no override is set.

The Bot API requires the token in requests to Telegram, for example
`https://api.telegram.org/bot<token>/sendMessage`. Interaction requests can
contain mail text, and D1 writes can contain a pending reply snapshot. Before
using a real Bot in PRE or production, verify that the effective Worker version
has `observability.traces.enabled=false`, as in the production template. Keep
credentials, request URLs, provider payloads and D1 values out of logs, exports,
and shared evidence. Local tracing is for isolated mock fixtures only.

When `TELEGRAM_ENABLED=false`, inbound receive processing performs no Telegram
table scan and makes no Telegram network request. Enabling the switch with
incomplete credentials fails closed at runtime/preflight and leaves accepted
mail independent of the optional channel. Migration 0020 also installs a D1
delete trigger: deleting a workspace user revokes its retained Telegram
binding, replaces pending bind challenges, clears user/chat rate-limit state,
and cancels outbox work that has not started an external request. An already
started external request is preserved for delivery reconciliation. Migration
0021 records the consuming webhook update on each challenge so invalid,
conflicting, and successful update states are finalized atomically. Migration
0022 snapshots the least-privileged privacy and summary settings on each
outbox row; current stricter settings still apply before send, but an old row
cannot gain a summary merely because the user enabled it while the row waited.

## Recommended online setup

The normal setup no longer requires a local `.env`, `curl`, or a separate
administrator role. It still requires one initial database migration and one
Bot token entry in Cloudflare, because the token must never be sent through or
stored in the browser. For an existing database, follow the [rollout and
rollback order](#schema-44-rollout-and-rollback).

1. Create a Bot with BotFather and copy its username without `@`.
2. In **Variables and Secrets**, add these non-secret variables: `TELEGRAM_ENABLED=true`,
   `TELEGRAM_BOT_USERNAME`, the exact public `APP_BASE_URL`, and optionally
   `TELEGRAM_TIMEOUT_MS=5000`.
3. Add `TELEGRAM_BOT_TOKEN` as a **Secret** value. You may optionally add
   `TELEGRAM_WEBHOOK_SECRET` as an independent override, but it is not needed.
   Do not put either value in Git, D1, browser storage, or a URL.
4. Apply all ordered migrations through the checkout's current schema version.
   Verify the applied migration metadata and authenticated readiness.
   The Telegram tables originate in migrations 0019-0022; migrations 0023-0024
   add Owner/auth separation and managed mail identities without changing the
   Telegram delivery model. Then deploy the Worker and
   click **Deploy** after saving the Dashboard variables/secrets.
5. Log in to FlareMail. In the Telegram panel, click **连接 / 更新 Webhook**.
   The Worker calls `getMe`, checks that the Bot username matches, and calls
   `setWebhook` for `/api/webhooks/telegram` with `message` and `callback_query`.
6. Click **生成 Telegram 绑定链接**, open it in your private Telegram chat,
   send `/start`, click **确认绑定**, and enable notifications when ready.

The authenticated workspace Owner performs these actions. Deployment-level
configuration and secrets are managed through the Worker deployment workflow.

### Upgrade an existing Webhook

Complete the schema and Worker upgrade in the order below. In the Telegram
settings tab, click **Connect / update webhook**. Existing registrations may
only accept `message` updates. This action verifies the Bot and registers
`allowed_updates=["message","callback_query"]` on the same URL with
`drop_pending_updates=false`. Registration happens on setup, independently of
normal notification delivery. Telegram applies the event filter to updates
created after registration. Use a new, eligible notification or a newly
generated test callback to check the upgraded route.

The settings indicator records the last successful FlareMail registration for
the current Bot and deployment. A manual Bot API change does not update that
indicator. Run the settings action after an out-of-band change and confirm the
actual endpoint and event types with `getWebhookInfo` when authorized.

### Schema 44 rollout and rollback

Migration `0044_telegram_interactive_mail.sql` adds default-off binding
permissions, the Bot language, Webhook registration metadata and durable
interaction state to D1. The compatible candidate serves existing features
before migration, with all new interactions gated on schema 44. Older deployed
code may reject schema 44. Upgrade or drain every Worker using the target D1
before migration. After applying it, verify schema version 44 in D1 metadata,
authenticated readiness, `interactionSchemaReady` in Telegram settings and
notification delivery. Keep the new permissions disabled until acceptance and
Owner opt-in. [Production upgrade checklist](PRODUCTION_CHECKLIST.md#schema-44-telegram-interactive-mail-upgrade)

To stop interaction while retaining notifications, turn off the master switch.
For code rollback, use a reviewed version proven against schema 44 that serves
notifications without interactive access. Keep the additive migration and
outbox records for reconciliation. A database restore requires a separate
authorization and review of writes since the restore point. Review the active
Webhook and event types when changing Bot configuration or rolling back.

## Production setup order (advanced/operator reference)

Every remote operation below is an operator action requiring its own approval.
This order applies to initial setup. For an existing database, use the
[rollout and rollback order](#schema-44-rollout-and-rollback).

1. Review the release commit, create/verify the intended D1 Time Travel
   bookmark, and apply all ordered migrations required by the release to the intended D1
   database. Confirm the migration metadata and authenticated readiness before
   enabling the feature. [Production checklist](PRODUCTION_CHECKLIST.md)
2. Create a Bot with BotFather. Record the username without `@`. Keep the
   returned token in the secret manager only.
3. Deploy with `TELEGRAM_ENABLED=false` first, upload the Telegram Bot Token
   through the approved secret path, and optionally upload an independent
   webhook-secret override. Verify `/api/health` and the public HTTPS origin.
   Do not place secret values in `cloudflare.deploy.json`.
4. Set `TELEGRAM_ENABLED=true`, `TELEGRAM_BOT_USERNAME`, and the exact
   `APP_BASE_URL` in the reviewed private deployment config. Deploy the same
   code/config/schema combination and verify the health/config gate again.
5. The authenticated settings page can verify the bot identity and register
   exactly one webhook at:
   `https://<PUBLIC_HOST>/api/webhooks/telegram`, with the derived or explicitly
   configured secret header and `allowed_updates=["message","callback_query"]`. An operator may use the manual
   Bot API checks below instead. The endpoint must not be redirected by
   Cloudflare Access, an origin proxy, or a trailing-slash rule.
6. Verify `getWebhookInfo` reports the intended URL, update types and no
   pending-error backlog. Log in to FlareMail, generate a binding link, open
   it in the intended Telegram private chat, send `/start`, click **确认绑定**,
   and separately enable notifications. Record authorized live delivery
   evidence independently of Webhook registration.

Useful Bot API methods are `getMe`, `setWebhook`, `getWebhookInfo`, and
`deleteWebhook`. A webhook Bot must not also be polled with `getUpdates`; the
two modes conflict. Local and production deployments using the same Bot also
conflict, so use a separate development Bot or explicitly delete/re-register
the webhook during an approved local test.

### Executing Bot API checks safely

The following commands are concrete examples, but the referenced files must be
rendered by the approved secret manager outside this repository with mode
`0600`. The Bot token appears in the Bot API URL and an explicit webhook secret
appears in the `setWebhook` JSON; keeping both in a temporary `curl` config
file avoids shell history and ordinary process-argument exposure. Remove the
files after the approved check.

```bash
curl --fail-with-body --silent --show-error --config /secure/telegram-getme.curl
curl --fail-with-body --silent --show-error --config /secure/telegram-set-webhook.curl
curl --fail-with-body --silent --show-error --config /secure/telegram-get-webhook-info.curl
curl --fail-with-body --silent --show-error --config /secure/telegram-delete-webhook.curl
```

The rendered config files should POST to the corresponding endpoints:
`.../getMe`, `.../setWebhook`, `.../getWebhookInfo`, and
`.../deleteWebhook`. The `setWebhook` request body must contain the exact
`https://<PUBLIC_HOST>/api/webhooks/telegram` URL, the derived or configured
`secret_token`, `allowed_updates:["message","callback_query"]`, and
`drop_pending_updates:false`. Inspect the returned `ok`, Bot username,
Webhook URL, allowed event types, pending-update count and last error metadata.
Keep the token, secret, chat ID and full response out of tickets and logs.

To disable the channel additively, set `TELEGRAM_ENABLED=false` and deploy.
Existing mail, D1 outbox rows, Resend behavior, and Email Routing remain
intact; the dispatcher stops scanning and sending. To rotate a token, create
the replacement secret, verify `getMe`, deploy the reviewed config, and
register the webhook again. To replace a Bot, users must bind the new Bot and
the old Bot's webhook should be deleted only after the cutover review.

## Webhook and binding behavior

The exact route `/api/webhooks/telegram` checks the secret header before
reading the body or querying D1. Only a private chat whose `from.id` equals
`chat.id` is accepted. The Worker checks the Bot message context for callbacks
and replies and rejects forwarded messages, other bots, groups, channels and
invalid payloads. Telegram `update_id` deduplicates deliveries. An operation has
its own durable execution guard, including when repeated clicks use distinct
update IDs.

- `/start <one-time-token>` consumes a pending 10-minute challenge and creates
  a disabled candidate binding.
- `/start` or `/help` returns best-effort setup guidance.
- `/stop` revokes the binding, clears the stored chat target, increments the
  authorization version, and cancels pending or not-yet-sent outbox rows.
- Active bindings cannot be silently replaced. The user must explicitly
  unbind before beginning a new binding.
- Expired, replaced, reused, or invalid tokens never identify a workspace
  user and never create a candidate.

The browser receives the one-time deep link only from the authenticated bind
route. It is not stored in localStorage, URL state, D1, or logs. The API
returns no Telegram chat ID to the browser; settings and delivery history are
always scoped to the current authenticated session.

## Dispatcher, Cron, and limits

The Worker exports `scheduled()` and both checked-in cf target configurations
declare `* * * * *`. Each run uses bounded sequential claims with a D1 lease
and claim token. Stale processing rows that had already started an external
request become `unknown_delivery`; stale rows that had not started can be
reclaimed. The dispatcher applies a request-level `AbortController` timeout,
reloads binding/message ownership, and limits each invocation by task count
and time budget.

Persistent D1 limits cover setup, bind, confirm, test, unbind, and manual
retry actions, plus Bot/user/chat delivery scopes. Telegram 429 responses honor
`retry_after` with jitter. Temporary failures use bounded exponential backoff
and max attempts; 401/403 and other permanent failures become terminal
`failed` rows.

The UI can verify the deployment Bot and update its Webhook, then shows
candidate/active/enabled state, the bound Telegram display-name and username
summary (never the chat ID), privacy and summary switches, test action, unbind
action, paginated deliveries with localized status labels, and manual retry
warnings. Open the Telegram settings tab to load status and history. History
uses 20 records per page through the deliveries endpoint. Switching settings
tabs retains binding links and history position while stopping hidden polling
and focus changes; returning refreshes status and the current history page. API responses are the normal `{ ok, data, requestId }` no-store
envelope.

The scheduled dispatcher also expires pending challenges and candidate
bindings, cancels their not-yet-started delivery work, and removes terminal
challenge/update rows older than 30 days plus sent/failed/cancelled delivery
rows older than 180 days. Each category is capped at 500 rows per Cron run;
`unknown_delivery` rows are retained for operator review. This is a bounded
retention pass, not a destructive live-mail cleanup.

For local Worker preview, use `bun run preview` (global cf dev). Its Local Explorer API exposes a scheduled-handler route under `/cdn-cgi/local/explorer/api/local/scheduled`. Inspect the running server's OpenAPI schema for the request body, then invoke only against isolated local D1/R2 with fake fetch/provider behavior. Do not assume the former Wrangler scheduled-test endpoints exist, and do not invoke production/PRE scheduled work as an automated test.

This proves only local code, local D1, and injected/fake fetch behavior. It is
not evidence of Cloudflare Cron execution or Telegram delivery.

## Troubleshooting

| Symptom | Checks |
| --- | --- |
| `401` webhook | Secret header, exact route, no proxy rewrite, no Access challenge, and no redirect |
| `TELEGRAM_NOT_READY` | Enabled var, Bot token/username, HTTPS `APP_BASE_URL`, and all ordered migrations through the current schema version |
| Bot never sees `/start` | `getWebhookInfo`, webhook URL, pending errors, Bot blocked by the user, and production/local Bot conflict |
| Button spins or disappears without acting | Check the Webhook upgrade, current permission, privacy mode, message state and whether the button expired. Reopen the mail in FlareMail if needed |
| Reply identity unavailable | Check that the original managed recipient and domain still support sending |
| Reply outcome unknown | Check the corresponding existing Sent item and provider timeline before retrying through the guarded recovery flow |
| Candidate expires | Generate a new link and send `/start` from the same private chat within 10 minutes |
| Confirm fails | The candidate update was not accepted, the chat is not private, or the candidate was replaced |
| No new notification | Confirmed binding, enabled switch, active managed envelope recipient, deleted state, D1 outbox status, and Cron backlog |
| Telegram `403` | The user blocked the Bot or the chat is no longer reachable; the row is terminal until the user rebinds |
| Telegram `429` | Inspect persistent Bot/user/chat cooldowns and wait for the stored retry time |
| `unknown_delivery` | Do not assume absence. Inspect Telegram manually, then use the UI's warned manual retry only if a duplicate is acceptable |
| Schema/readiness failure | Apply migrations in order, verify the checkout's expected schema version, the Telegram tables, account-delete cleanup trigger, challenge provenance column, and privacy snapshot columns, then rerun authenticated readiness locally |
| `getUpdates` conflict | Delete polling or webhook mode and use only one update transport for this Bot |

Do not treat `/api/health = 200`, local unit/integration tests, a mocked
`fetch`, or a local scheduled invocation as proof of real Telegram delivery.
Real delivery evidence requires an explicitly approved production binding and
operator-observed Bot API response, and should record only safe metadata—not
tokens, message bodies, raw MIME, chat IDs, or secrets.
