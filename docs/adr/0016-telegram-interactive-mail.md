# ADR 0016 — Telegram mail interaction

## Decision

The existing Telegram Webhook serves the Owner's bound private chat. It
shares the workspace repositories and mail services with Web. Telegram
authorization starts at the verified provider route. A private-chat message
or button alone grants no workspace access. The browser still authenticates
through its existing session and MCP retains its read-only scope.

## Operation authority

The webhook secret is checked before reading the bounded request body. For
interactive updates the handler also checks the private chat, actor, Bot
message context and active binding. An authorization version and current Bot
configuration identity bind the operation to the same Owner and deployment.
D1 assigns every notification's action and every follow-up prompt to a single
inbound message. Telegram message IDs are scoped to their chat. Bot message
text, subjects and display names carry no authority.

Callbacks carry short, opaque references within Telegram's 64-byte limit.
Server-side state holds the action, target, message context, expiry and its
execution status. The handler reloads the binding, gates access through the
master and per-feature switches and privacy mode, and checks mail ownership
and current lifecycle. The Webhook's Telegram `update_id` tracks duplicate
delivery; an atomic D1 transition separately claims the business operation.

Browser unbind, `/stop`, removal of the Owner, replacing the binding and
stricter permissions invalidate pending actions. Changes to Telegram Bot
configuration invalidate actions bound to the previous identity. Each local write includes the current grant in its D1 mutation
predicate alongside the applicable mailbox or association version. Content
disclosure and provider submission recheck the grant and message availability
immediately before the external request. An
external request in flight may finish, so retain the resulting outcome for
reconciliation.

## Interaction state and outbound reconciliation

Keep message correlation and operation state in D1 across Worker invocations.
Actions move through input or confirmation, a guarded execution claim and a
terminal result. Cancellation and expiry prevent later execution. An
interrupted claim with possible external effects is treated as unknown until
reconciled. Scheduled maintenance removes expired interaction state in bounded
passes and retains the authoritative outbound records.

Quick replies prepare the ordinary `ComposeInput` for the managed identity
matched to the original envelope recipient, including a stored base-address
match for a `+tag` delivery. The current preview describes the selected sender,
reply address, subject and plain text. Editing supersedes the previous confirmation.
Confirmation revalidates sender readiness and uses one durable outbound send
request, the existing gateway limits and its provider idempotency key.
If a replacement edit prompt fails or the Worker stops while opening it,
the unexpired snapshot remains available for the edit and cancel buttons.
The previous send button remains invalid. A Worker interruption
before a reply preview is persisted can require entering the text again.
Telegram acknowledgements report receipt of the click only. Provider acceptance
is distinct from delivery events. Recover ambiguous attempts from the original
snapshot and Sent delivery timeline under the existing retry window.

Mail body actions reuse Owner and canonical R2 integrity checks. The Bot reads
a bounded plain-text page when requested, and converts sanitized HTML to text
for HTML-only messages. It uses plain Telegram messages and prevents automatic
external previews. It keeps body contents out of callback data, logs and
operation state. Reply snapshots have an expiration and are held only for the
confirmation and outbound lifecycle.

## Compatibility and validation

Migration `0044_telegram_interactive_mail.sql` is additive. Existing
notification settings and outbox records remain compatible with the upgrade.
New interactions require the upgraded schema, an active binding and explicit
Owner opt-in. Webhook registration is a separate Owner action for existing
Bots. For deployment and code rollback follow the operating guide. Validate
limits and concurrency with isolated D1/R2 and Mock Telegram and Resend before
separately authorized provider tests.

[Telegram operating guide](../TELEGRAM.md) · [Telegram Bot API](https://core.telegram.org/bots/api)
