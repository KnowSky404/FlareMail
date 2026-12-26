# FlareMail maintenance and recovery procedures

The complete first-deployment and ordinary upgrade flow is
[DEPLOY.md](../DEPLOY.md). This document is intentionally focused on
read-only-by-default maintenance, FTS-aware export, cleanup and incident
recovery. It does not authorize production operations by itself.

`cloudflare.local.json` is the local development template. Copy
`cloudflare.deploy.json.example` to the private `cloudflare.deploy.json`, replace
the D1 and R2 placeholders, and keep that file out of Git.

Remote maintenance uses global cf's OAuth profile or `CLOUDFLARE_API_TOKEN`. Authenticate with `cf auth login` (`--no-browser` for SSH); verify the account without sharing identity or credential output. Project scripts select an explicit JSON target. Production operations still require separate authorization.

The local template enables Workers Observability logs and traces for isolated
debugging. The deployment template keeps application logs but disables Worker
traces by default. Telegram's Bot API requires the token in the provider URL,
and interactive requests can contain mail text. Confirm traces are disabled
in the effective Worker configuration before enabling a real Telegram Bot.
Application logs contain correlation IDs and stable internal IDs only. Keep
credentials, mail bodies, raw headers and R2 object contents out of logs.

## Telegram operational checks

Telegram setup and the full threat/data boundary are documented in
[TELEGRAM.md](./TELEGRAM.md). For maintenance, treat these as separate
checks from the existing Resend and Email Routing checks:

- verify the checkout's current ordered migrations and schema metadata before
  enabling the global switch;
- inspect only safe Bot API metadata with `getMe` and `getWebhookInfo`;
- confirm the exact HTTPS webhook has no Access/WAF authentication challenge
  and no redirect, and subscribes to `message` and `callback_query`;
- inspect outbox counts/statuses and Cron execution without selecting message
  bodies or raw MIME;
- distinguish local fake-fetch/isolated D1 evidence from authenticated
  production Bot API evidence; and
- treat `unknown_delivery` as an operator review state, never as proof that a
  Telegram message was absent.

To retain notifications during an interaction incident, disable the master
interaction switch. Reconcile existing reply attempts in the Sent delivery
timeline. Use the existing outbound snapshot and provider idempotency window
for any retry. For code rollback after migration 0044, a reviewed Worker must
serve against schema 44. Preserve the new tables and delivery history. A token
rotation requires a reviewed secret update, `getMe`, `setWebhook`, and
`getWebhookInfo` sequence. [Telegram rollout and rollback](./TELEGRAM.md#schema-44-rollout-and-rollback)

## Schema 45 draft text receipts

Migration 0045 adds a receipt table and indexes without modifying existing
drafts. Core Web flows still support schema 42–44. Verify all D1 consumers
and a rollback build that accepts 45 before any separately authorized migration.
A 44-only Worker will reject a database marked 45. Keep receipts during rollback.
Review the [draft text API](./API.md#draft-text-operations-v1-schema-45)
for logical expiry, read-only recovery and delayed physical pruning.

Large edits reserve unique body metadata with a 24-hour cleanup delay before
upload. Only a successful D1 transaction activates a new pointer. Leave unknown
outcomes alone. Review maintenance dry-run and the R2 inventory before any
authorized cleanup. Reconciliation includes up to 500 expired pending draft
body keys per run so a failed upload with no object can be cleared. Active
and unexpired reservations remain protected.

## Historical mail identity backfill

`bun run mail:identity:dry-run` remains read-only. The separate
`bun run mail:identity:backfill` workflow creates a bounded plan, applies only
after `--apply` plus the matching `--confirm <sha256>`, and verifies the same
plan. It requires an explicit Owner ID, address ID, a schema version supported by
the checked-out code, and a local cf persistence directory. The plan records the
actual schema version and cannot be applied after that version changes. Its parser
rejects `--remote`; the
global cf invocation is fixed to `--local`, `cloudflare.local.json`, and
`flaremail-db`. Do not point it at a shared development store when reviewing a
production copy.

Before a production migration is considered, record a verified D1 backup or
Time Travel bookmark, retain the read-only identity audit and conflict
decisions without message bodies or secrets, and restore a reviewed copy into
an isolated local D1 persistence directory. Use the same persistence path for
the audit, plan, apply, and verification commands:

```bash
LOCAL_STATE=/secure/flaremail-reviewed-local-copy
PLAN_FILE=/secure/flaremail-address-backfill-plan.json

FLAREMAIL_STATE_DIR="$LOCAL_STATE" bun run db:migrate:local
bun run mail:identity:dry-run -- --domain example.com --persist-to "$LOCAL_STATE" --json
bun run mail:identity:backfill -- plan --persist-to "$LOCAL_STATE" \
  --owner-id 'STABLE_OWNER_ID' --address-id 'MANAGED_ADDRESS_ID' \
  --limit 100 --out "$PLAN_FILE"
# Inspect the plan file and digest before explicitly confirming it.
bun run mail:identity:backfill -- apply --persist-to "$LOCAL_STATE" \
  --plan "$PLAN_FILE" --confirm 'PLAN_SHA256' --apply
bun run mail:identity:backfill -- verify --persist-to "$LOCAL_STATE" --plan "$PLAN_FILE"
bun run search:index -- --mode verify --persist-to "$LOCAL_STATE"
```

If the plan reports `hasMore`, inspect and apply the current page first, then
create another plan using its `nextAfterId` and a new output path. Reapplying
an unexpired plan is idempotent; the same path, schema, Owner/address target,
and current row snapshots must still match.

For example, add `--after-id 'LAST_ID_FROM_PREVIOUS_PAGE'` to the next `plan`
command. Never put message bodies, provider credentials, or Access tokens in
the plan file or command arguments.

Review the final projection/index state and domain/address counts.
The current tool intentionally cannot apply to remote D1. A production apply
requires a separate explicit operational approval and a separately reviewed
remote procedure; it is not authorized or performed by this local workflow.

If an approved production apply is later performed, verify the same planned
IDs are linked only to the selected Owner/address, all message and mailbox
state snapshots and R2 references remain unchanged, and FTS projection/index
verification passes. Since the metadata association is additive, ordinary
Worker rollback does not remove the column or mail; correcting an incorrect
association requires a reviewed conditional metadata update against a verified
pre-change backup, followed by search-index verification. A D1 Time Travel
restore remains an incident-only destructive recovery and requires a separate
approval.

## Maintenance CLI

The maintenance command is read-only by default. It reports expired/revoked
sessions, stale inbound claims, delivery review windows, old `workspace_outbound_events`, durable
`workspace_r2_cleanup_queue` retries, and R2 objects that are not referenced by
live mail/body/attachment metadata:

```bash
bun scripts/maintenance.ts --config cloudflare.local.json
bun scripts/maintenance.ts --remote --config cloudflare.deploy.json --json
```

Retention defaults are 30 days for sessions and 180 days for webhook events.
Adjust them explicitly with `--session-retention-days N` and
`--webhook-retention-days N`.

R2 inventory is deliberately explicit. Use a reviewed JSON manifest for local
or offline runs:

```json
{"objects":[{"key":"inbound/2026-08-01/example/message.eml"}]}
```

Remote runs also require an explicitly generated and reviewed inventory. The
CLI does not infer an object list or reuse broad Cloudflare credentials. If no
inventory is supplied, R2 is reported as unavailable and no R2 object can be
deleted.

Review a dry-run report first. Applying D1 and R2 cleanup requires the separate
`--apply` flag:

```bash
bun scripts/maintenance.ts --remote --config cloudflare.deploy.json --r2-manifest /secure/reviewed-r2-inventory.json --json
bun scripts/maintenance.ts --remote --config cloudflare.deploy.json --r2-manifest /secure/reviewed-r2-inventory.json --apply
```

The retention/orphan `--apply` path deletes only unreferenced managed `inbound/YYYY-MM-DD/<id>/...`,
`body/v1/...`, and `outbound/v1/YYYY-MM-DD/<uuid>/<uuid>.bin` keys. Expired
`uploading`/`failed`/`delete_pending` outbound rows stop protecting their objects; after a
reviewed R2 delete, matching expired attachment/body metadata may be removed.
Cleanup queue rows are append-only lifecycle evidence and are never removed by
retention maintenance. Active and
not-yet-expired rows remain references. Other key shapes are reported and
skipped. The command never
executes a remote operation unless `--remote` is supplied, and never executes
any deletion unless `--apply` is supplied.

## Durable cleanup queue

Migration `0017_r2_cleanup_queue_reliability.sql` upgrades the existing queue
with `pending`, `processing`, `retryable`, `completed`, and `manual_review`
states; bounded attempt/backoff metadata; claim tokens and five-minute leases;
completion/error summaries; and source ownership scope. Existing `0016` rows
cannot prove those relations, so migration marks them `legacy/manual_review`
instead of auto-deleting an object.

Use the dedicated commands for local or isolated Preview queue work:

```bash
bun run maintenance -- cleanup-report --config cloudflare.local.json --json
bun run maintenance -- cleanup-drain --dry-run --limit 50 --config cloudflare.local.json --json
bun run maintenance -- cleanup-drain --apply --limit 50 --config cloudflare.local.json --json
bun run maintenance -- cleanup-retry --dry-run --limit 50 --max-attempts 8 --config cloudflare.local.json --json
```

Remote execution requires both `--remote` and a separately maintained
`APP_ENV=preview` config with Preview D1/R2 resources. The selected bucket is
derived from its `BUCKET` binding; `--bucket` is rejected. A mutation requires
the additional `--apply` flag. These commands refuse production configs, never
process `legacy` keys automatically, never print complete keys, and handle at
most 500 rows per invocation. Production cleanup remains a separately reviewed
operator workflow; the current configuration does not create a Cron trigger.

An R2 delete is followed by a claim-token-guarded D1 completion update. A
temporary delete failure schedules exponential backoff; exhausted or unsafe
jobs enter `manual_review`. If deletion succeeds but finalization fails, the
lease expires and idempotent replay safely retries the missing-object delete.
Completed rows remain as evidence.

## Inbound attachment integrity repair

New inbound attachments persist a lowercase SHA-256 in D1 and R2 put metadata.
Downloads verify owner scope, object existence, actual size, and checksum before
returning bytes. Historical checksum-null rows remain size-checked and can be
audited or repaired in bounded batches:

```bash
bun run attachment:integrity -- --limit 100 --json
bun run attachment:integrity -- --apply --limit 100 --cursor ATTACHMENT_ID --json
```

The default is local/report-only. An isolated Preview run additionally requires
`--remote --config cloudflare.preview.json`; the config must declare
`APP_ENV=preview` plus Preview D1/R2 resources. Replacing a non-null mismatched
digest also requires `--repair-mismatches`. Production configs are refused.
Reports contain internal IDs and stable result categories, never filenames,
addresses, message bodies, object keys, cookies, or credentials.

Before production maintenance, record a current D1 Time Travel bookmark and
the exact commit. Time Travel is automatic on supported production databases;
the current Cloudflare documentation describes a bounded recent history, so
verify availability and retention for the active account at release time.
Restoring a bookmark overwrites D1 in place and is a separately approved
incident action. D1 SQL export does not support databases containing FTS5
virtual tables. Do not run a normal logical export after migration 0015 unless
the explicit FTS export procedure below is in a maintenance window. Production
deployment and remote migration remain separate, explicitly authorized
operations.

## Search index verification and D1 export

`workspace_search_documents` is a bounded, owner-scoped projection of inbound,
sent, and draft text. `workspace_search_fts` is an external-content FTS5 table
that can always be recreated from that projection. Raw MIME, attachment bytes,
BCC and secrets are never indexed.

The index command is local and read-only by default:

```bash
bun run search:index -- --mode verify --json
bun run search:index -- --mode rebuild --apply
```

`verify` reports canonical, projected, missing and orphan counts. `rebuild`
upserts every bounded projection, removes orphan projection rows and asks FTS5
to rebuild its virtual index. Remote use requires both `--remote` and, for a
mutation, `--apply`.

Prefer D1 Time Travel for production rollback evidence:

```bash
cf d1 get <reviewed-database-id>
cf d1 time-travel get-bookmark <reviewed-database-id>
```

These commands act on remote production D1; the current cf CLI does not
need a `--remote` flag for `d1 info` or `d1 time-travel`. Record the returned
bookmark without running `time-travel restore`. A logical export is appropriate
only when a longer-lived SQL artifact is explicitly required.

If a logical SQL export is mandatory, stop application writes and use this
sequence. The canonical projection table remains intact while the unsupported
virtual layer is absent:

```bash
bun run search:index -- --mode verify --remote --config cloudflare.deploy.json --json
bun run search:index -- --mode prepare-export --remote --config cloudflare.deploy.json --apply
# Export the reviewed database through Cloudflare Dashboard to a protected SQL file.
bun run search:index -- --mode restore-export --remote --config cloudflare.deploy.json --apply
bun run search:index -- --mode verify --remote --config cloudflare.deploy.json --json
```

If export fails, restore the virtual layer before reopening traffic. After any
SQL import or Time Travel restore, run the reviewed rebuild command. The
current restore command accepts a bookmark or timestamp:

```bash
# Discover `cf d1 time-travel restore`, inspect help/schema and the exact target.
# Execute only after separate recovery authorization; never infer flags from cf.
```

Time Travel restore overwrites the target database, cancels in-flight queries,
and always requires the recorded pre-change bookmark plus separate operator
approval. It is never part of ordinary deployment.

## Schema, claims, and delivery review

Migration `0009_inbound_ingest_claims.sql` adds the project-owned
`workspace_schema_metadata` version marker and the inbound claim lease.
Migration `0010_mailbox_archive_and_bulk.sql` append-only adds `archived_at` and
the mailbox indexes used by archive and bulk actions. Apply migrations in order;
do not edit `0001` through `0010`. A stale claim report is
read-only by default. Review the claim age and D1/R2 evidence before using the
explicit `--apply` path to remove stale processing claims. Migration
`0015_search_fts.sql` adds the rebuildable FTS projection, virtual index and
canonical-row synchronization triggers. Migration
`0016_outbound_attachments.sql` adds draft/message attachment relations,
upload/ready/failure/delete-pending states, SHA-256 metadata, cleanup deadlines,
and the draft attachment revision used by guarded sends.

Migration `0017_r2_cleanup_queue_reliability.sql` append-only adds the durable
claim/lease/retry/manual-review lifecycle. Migration
`0018_outbound_rate_limits.sql` adds the per-user outbound rate-limit state and
advances the current schema metadata to 18. Migration
`0019_telegram_notifications.sql` adds the optional Telegram binding, webhook
deduplication, durable notification outbox, and persistent delivery limits.
Migration `0020_telegram_user_delete_cleanup.sql` adds the account-delete
cleanup trigger. Migration `0021_telegram_challenge_provenance.sql` records
the consuming update ID. Migration `0022_telegram_delivery_privacy_snapshot.sql`
stores the least-privileged privacy/summary snapshot and advances the current
schema metadata to 22. Do not modify
or downgrade published migrations; rollback restores Worker code while preserving newer D1
columns and queue evidence.

A fresh processing inbound claim without a committed message causes
`INBOUND_CLAIM_BUSY`, not a successful duplicate receipt. A competing commit is
rechecked before failing. An expired lease can be reclaimed by a subsequent
delivery, but expiry or maintenance removal does not reconstruct the message
or trigger replay. Do not treat stale-claim cleanup, a successful HTTP health
check, or Email Routing's `dropped` label as proof of mail persistence. Use the
application's message/R2 evidence and invocation outcome; sampled logs cannot
establish historical completeness. See the
[inbound reliability spec](./specs/inbound-delivery-reliability.md).

The maintenance report also lists stale submitting attempts, attempts within
one hour of the Resend 24-hour idempotency expiry, and expired attempts that
require review. A normal retry after expiry returns
`DELIVERY_REVIEW_REQUIRED`; inspect Resend Dashboard, the inbox, and the
delivery timeline before choosing any separately authorized resend workflow.


## Delivery attention recovery

Migration 0033 adds attention storage, and 0034 backfills unresolved delays.
Keep attention history during code rollback with a build tested against the
actual database schema. If a restore is required, review all post-bookmark mail,
session and attention writes and follow the isolated restore procedure before
switching production. See the [schema 42 cutover checklist](PRODUCTION_CHECKLIST.md#schema-42-delivery-attention-upgrade).

## Schema 43 and Remote MCP

The MCP rollout used a Worker compatible with schema 42 before migration
0043 advanced the schema to 43, even with MCP disabled. D1 code rollback uses
a build verified against the schema actually present. Follow
the [schema 43 checklist](PRODUCTION_CHECKLIST.md#schema-43-mcp-upgrade) for
migration and recovery, and the [MCP guide](MCP.md) for the optional KV, URL and
Access settings and PRE acceptance.
