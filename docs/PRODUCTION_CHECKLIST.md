# FlareMail production release checklist

This is the checkable release gate for every future production release. The
complete first-deployment and upgrade procedure is
[DEPLOY.md](../DEPLOY.md); this file records evidence and stop conditions. It
does not authorize or perform deployment, remote migration, real mail,
webhook registration, Email Routing changes, D1 restore or R2 deletion.

Record the command, UTC timestamp, target and result for each checked item.
Never put secrets, passwords, cookies, message bodies, raw MIME, complete
recipient addresses or full R2 keys into shared evidence.

Use global cf and the native build/target workflow in [DEPLOY.md](../DEPLOY.md). The official Svelte adapter still uses an internal compatibility library; no direct Wrangler CLI commands are part of release operations.

## Release identity

- [ ] Verify the [risk-based workflow](./WORKFLOW.md) evidence. The PR records
  the applicable local checks, independent review results, blocking-finding resolutions
  and final PRE business acceptance or the permitted alternative. PRE evidence
  includes candidate SHA, tree, build inputs, URL and deployment/version ID.
- [ ] Shared source and build inputs match the accepted candidate, including the
  lockfile. Verify the expected PRE/PRO differences against their own targets,
  including isolated bindings, private configuration and build labels. Rebase
  may change the commit SHA. If a shared input or expected target setting changes,
  repeat affected verification and business acceptance before publication.
- [ ] Record the PR URL, original head, merge SHA, and main integration and
  cleanup results under the [merge procedure](./DEVELOPMENT.md#rebase-merge-and-cleanup).
  Verify independent production authorization before deploying.
- [ ] The release is being prepared from `main`, or an explicitly approved
  immutable release commit has been selected and recorded.
- [ ] `git status --short` is empty.
- [ ] The 40-character `git rev-parse HEAD` SHA is recorded.
- [ ] Record the version shown in PRE's About dialog. If tags fetched or
  created after PRE acceptance change the resolved version, verify the About
  dialog in the new build against the planned release tag before upload.
- [ ] For a new stable product version, create the `vMAJOR.MINOR.PATCH` tag on
  the exact verified merge commit on `origin/main`. Verify the local and PRE
  evidence before pushing the authorized tag. Verify the remote tag resolves
  to that commit, including dereferencing annotated tags.
- [ ] Before deploying a new stable version, record a successful `Release CI gate`
  and its dependency audit for the exact tag and commit. Publish the matching
  GitHub Release after production smoke checks pass.
- [ ] The release SHA is reachable from `origin/main`:

  ```bash
  git fetch origin main
  git merge-base --is-ancestor <RELEASE_SHA> origin/main
  ```

- [ ] The final commit has applicable local browser QA, build and release
  preflight evidence. Any reuse is justified by the recorded build inputs.
  These checks also apply to deployments that retain the product version.
- [ ] No gate depends on a historical RC branch, old base SHA, closed PR, or
  feature-branch relationship.
- [ ] The checkout uses the newest locally installed stable Bun satisfying
  `engines.bun`; its actual version is recorded. CI reads its reproducible
  baseline from `packageManager` in `package.json`. Local Bun need not equal
  that baseline, and release preflight accepts supported stable versions.
- [ ] `bun.lock` is committed and `bun install --frozen-lockfile` succeeds.
- [ ] Record a passing local dependency audit for every production deployment,
  including deployments that retain the product version. Release preflight
  runs `bun run audit:dependencies`, which checks for high and critical issues.

## Target, configuration and invariants

- [ ] The target is explicitly recorded as production and uses production
  application variables. Production and the current native Preview each use
  their own D1, R2 and Owner mapping. Preview HTTP publication serves the
  Preview URL under the production Worker. See [PREVIEW.md](./PREVIEW.md).
- [ ] The private `cloudflare.deploy.json` was created from
  `cloudflare.deploy.json.example` and `git check-ignore cloudflare.deploy.json`
  confirms it is ignored.
- [ ] `cloudflare.local.json` is not being used for a production deploy.
- [ ] `APP_ENV=production`; every browser-facing Worker hostname is HTTPS.
- [ ] `OUTBOUND_PROVIDER=resend` and `RESEND_API_BASE_URL` is the official
  `https://api.resend.com` origin or is omitted to use the code default.
- [ ] `DB`, `BUCKET` and `ASSETS` bindings point to the reviewed production
  resources. If a PRE recipient is reserved, both `PRE_INBOUND_DB` and
  `PRE_INBOUND_BUCKET` are required even with PRE delivery paused. Verify each
  PRE binding differs from its production counterpart and matches the actual
  native PRE HTTP binding. Temporary mismatch is limited to an authorized
  storage cutover after PRE requests and deliveries are paused and drained.
  An emergency pause can run while PRE metadata is unavailable or drifted.
  Deploy a new version with verified guard code, the same reservation and
  configuration, and PRE delivery set to disabled. Recheck equality before
  either PRE entry point resumes. See [single-Worker PRE inbound SPEC](specs/single-worker-pre-inbound.md).
- [ ] If a PRE recipient is reserved, every reachable version with access to
  production identity or rule management enforces the same reserved address
  guard. Verify version URLs and close incompatible entry points before
  cutover, later releases and rollbacks.
- [ ] Verify the reservation against the active Worker binding and the private
  release record before publishing. Block a candidate that omits or changes
  the established address, or whose baseline cannot be verified. Use one
  serialized window for production and PRE activation and recheck both
  active deployments immediately before activation. A normal release with a
  reserved address requires one production version serving 100% of traffic.
  For an emergency pause,
  verify production and the reservation again even if PRE metadata remains
  unavailable or drifted. Repeat preflight if the required baseline changed.
- [ ] `RESEND_API_KEY` and `RESEND_WEBHOOK_SECRET` are present as Worker
  secrets; record only presence, never values. Domain status checks require
  Full access under Resend's current key model; Sending access is send-only.
- [ ] The chosen managed sender address belongs to its exact From domain, and
  that domain's recent Resend check reports `verified` and sending `enabled`.
  `OUTBOUND_FROM_EMAIL` / `MAIL_FROM` are reviewed only for system auto-replies
  and inbound notifications; they never set a user's From address.
- [ ] `AUTO_REPLY_ENABLED`, `INBOUND_NOTIFICATION_ENABLED` and
  `NOTIFICATION_EMAIL` were reviewed as real outbound behavior.
- [ ] Every ordinary managed production address enabled for receiving has its
  exact mail domain, Cloudflare zone, exact Worker rule and enabled identity
  in production D1. A reserved PRE address is verified under its PRE Owner and
  PRE D1. Mail identity ownership is independent of the login or profile email.
- [ ] `FLAREMAIL_CLOUDFLARE_API_TOKEN` has only the [permissions for enabled runtime features](../DEPLOY.md#cloudflare-runtime-token-permissions).
  Email Routing grants cover the configured mail zones and declared routing mode.
  Use separate credentials for deployment. The production scheduler uses a
  credential with read access to every PRE zone collecting unknown recipients.
  The protection build verifies it can query the live ownership table before
  upload. Wait for the active protection deployment to record
  a fresh catch-all observation for each of these zones before activation.
  Keep a recurring minute or hourly trigger with enough runs to refresh every
  enabled PRE catch-all domain within the four-hour margin before verification
  expires. The default `* * * * *` trigger checks one due domain per invocation.
  Shared-inbound releases preserve the production Worker secret selected for
  Cron and reject `--secrets-file`. Handle credential rotation separately and
  verify PRE catch-all observations with the new credential.
  Provision and verify the observer before onboarding the first PRE collector.
  Mailbox-only installations using externally managed rules can cut over with
  read-only PRE while the observer is absent. Enabling in-app PRE routing
  management requires the live production credential and a recurring Cron trigger.
  The PRE deployment derives its catch-all reservation limit from that trigger.
  Changing production Cron must preserve the limit of the active writable PRE.
- [ ] `AUTH_MODE` is explicitly selected. In `cloudflare-access` mode, the
  issuer, AUD, JWKS URL, single allowed `sub`, and stable Owner ID match the
  Cloudflare Access application and controlled bootstrap record.
- [ ] The external Access HTTP application covers every hostname attached to
  this Worker, including `workers.dev`, with an Owner-only Allow/Include rule.
  Only exact provider webhook paths `/api/webhooks/resend` and
  `/api/webhooks/telegram` are exempted; neither an `/api` wildcard nor a
  mailbox path is bypassed. The Worker still validates the Access JWT on every
  private HTTP request.
- [ ] Browser mutations are same-origin on every intended Worker hostname;
  cross-origin and missing-`Origin` mutations are rejected.

## Next release worker variable cleanup

Completed for the maintained FlareMail deployment in [PR #59](https://github.com/KnowSky404/FlareMail/pull/59). The active builds `production+d310a90` and `preview+0c6c07d` were verified without the 12 production and 9 PRE variables below. The table records the previous values and corresponding code defaults. For a different installation or future cleanup, recheck the active versions, Previews Base and the chosen release revision independently for each environment.

### Omit from both targets (nine variables in each environment)

| Variable | Verified value and reason for omission |
| --- | --- |
| `RESEND_API_BASE_URL` | `https://api.resend.com`. The [Resend gateway](../src/lib/server/outbound/gateway.ts) selects this official origin when the variable is absent. |
| `ALLOW_FAKE_SERVICES` | `false`. The [runtime parser](../src/lib/server/config/env.ts) defaults to false. Verify the Resend provider remains selected and there is no enabled legacy fake-service flag. |
| `AI_ENABLED` | `false`. Both the [server AI config](../src/lib/server/ai/config.ts) and [legacy settings fallback](../src/lib/server/ai/legacy-settings.ts) default to false. Preserve the existing Owner settings and `AI_SETTINGS_KEY`. |
| `OUTBOUND_FROM_NAME` | `FlareMail`. The [system sender](../src/lib/server/outbound/system.ts) uses that name by default. Workspace identities supply their own sender information. |
| `AUTO_REPLY_SUBJECT_PREFIX` | `Re:`. The [system auto-reply](../src/lib/server/outbound/system.ts) uses this prefix by default if automatic replies are enabled later. |
| `INBOUND_MAX_RAW_BYTES` | `26214400` (25 MiB). This is the [Worker's default raw-message limit](../src/lib/server/email.ts). |
| `INBOUND_MAX_ATTACHMENT_COUNT` | `50`. This is the [Worker's default attachment count limit](../src/lib/server/email.ts). |
| `INBOUND_MAX_ATTACHMENT_BYTES` | `15728640` (15 MiB). This is the [Worker's default per-attachment limit](../src/lib/server/email.ts). |
| `INBOUND_MAX_ATTACHMENT_TOTAL_BYTES` | `25165824` (24 MiB). This is the [Worker's default combined attachment limit](../src/lib/server/email.ts). |

### Production only (three more variables)

| Variable | Verified value and reason for omission |
| --- | --- |
| `TELEGRAM_TIMEOUT_MS` | `5000`. [Telegram config](../src/lib/server/telegram/config.ts) defaults to 5 seconds. Keep the production Telegram enable flag and Bot credentials. The native PRE deployment already omits the timeout. |
| `AUTO_REPLY_ENABLED` | `false`. The [runtime parser and auto-reply handler](../src/lib/server/outbound/system.ts) default to off. |
| `INBOUND_NOTIFICATION_ENABLED` | `false`. The [runtime parser and email notification handler](../src/lib/server/outbound/system.ts) default to off. |

For PRE, keep `AUTO_REPLY_ENABLED=false`, `INBOUND_NOTIFICATION_ENABLED=false`
and `TELEGRAM_ENABLED=false` explicitly in the target. The
[shared-inbound PRE release guard](../scripts/shared-inbound-preview.ts)
requires all three strings. Preserve intentional overrides such as
`NOTIFICATION_SUBJECT_PREFIX`, existing sender and reply text, and all
functional routing, provider, authentication, storage and Secret bindings.

### Verification and recovery

- [ ] **Before editing private targets.** Read the active production version
  bindings and the latest native `mail` PRE bindings, including Previews Base.
  Compare each candidate's type and value with the table and the selected
  revision's fallback. Keep a protected copy of both private targets and
  record the prior deployment/version pointers. Record only variable names and
  equality results in shared evidence. Skip any key that drifted or needs an
  explicit operator override.
- [ ] **Candidate.** Remove the verified keys only from the respective private
  targets' `vars`. Compare the remaining maps with the reviewed active bindings,
  accounting for the intended `APP_VERSION`. Verify that Previews Base cannot
  reintroduce an omitted key. Diff the candidate's Secret names, D1/R2, OAuth
  KV, routing bindings, Cron and observability against the baseline. Regenerate
  the applicable private release receipts and target hashes from the edited
  targets. Run the public-target `bun run deploy:dry-run` for packaging and use
  isolated D1/R2, synthetic mail, and mocked providers to compare fallback and
  explicit values for inbound limits, Resend origin, system sender and reply
  prefix, disabled automatic mail and legacy AI, and the Telegram timeout. The
  public dry-run validates the package, so use the private target diff and the
  deployed binding inventories to verify omission.
- [ ] **PRE first.** Follow the [native PRE workflow](PREVIEW.md#默认验收顺序).
  Re-read the active PRE binding names and confirm that the nine keys are
  absent, the required switches are explicit, storage and read-only routing
  match the baseline, and the production deployment pointer is unchanged.
  Check liveness, Owner login, default `/api/readiness`, and read an already-read
  message and attachment. Use system readiness only when the PRE has its own
  required Resend secrets. The production `email()` handler delivers shared
  inbound mail into PRE storage and takes its inbound limits from production.
  PRE HTTP checks cover the application and bindings. Verify SMTP limits in the
  isolated handler and the separately authorized production smoke.
- [ ] **Production.** Apply removals during the shared-inbound routine
  `maintain` release. The pause, resume and activation guards require exact
  active configuration parity. If a release is performing one of those
  operations, defer cleanup to a routine release. After the authorized upload,
  confirm the intended version serves 100% of production traffic and the
  twelve names are absent. Check `/api/health` and Owner
  `/api/readiness?scope=system`, including the expected build label. Follow the
  [production smoke](#production-smoke) for authorized send/receive and signed
  Resend delivery. Check the enabled Telegram path and Cron under the normal
  smoke authorization. Confirm that automatic replies and notification mail
  stay off. Use isolated fixtures for size-limit rejection tests.
- [ ] **Recovery.** If either environment differs from the approved binding
  diff or behavior, stop before advancing the release. Restore the affected
  environment's saved target values in an authorized release or use its
  reviewed compatible recovery version. Rebuild the shared-inbound receipts
  against current deployment pointers and use the
  [rollback checklist](#rollback-readiness-and-incident-recovery) for production.
  This cleanup changes Worker variables only and requires no D1 restore.

## Browser authentication smoke

- [ ] In a dedicated browser session, confirm same-origin `/api` requests carry
  `X-Requested-With: XMLHttpRequest`; no request to an external origin carries
  that header.
- [ ] Expire Access while a draft is open. The UI keeps its current content,
  stops polling/autosave, and offers a same-origin reauthentication path.
- [ ] Reauthenticate in another tab and confirm the expired tab refreshes only
  session/mailbox/detail GETs. It does not repeat a draft save, send, delete, or
  bulk mutation until the user explicitly chooses an action.
- [ ] Confirm `403`, provider-verification `503`, arbitrary HTML/`502`, and
  offline/network errors remain distinguishable from an expired session.
- [ ] Verify Access still protects HTML/CID, raw-message, standalone-reader,
  and attachment routes on every Worker hostname; no mailbox route is exempted.

## D1 target and migration evidence

- [ ] The intended D1 target is confirmed with:

  ```bash
  cf d1 get <reviewed-database-id>
  ```

- [ ] The current Time Travel state/bookmark is recorded before migration:

  ```bash
  cf d1 time-travel get-bookmark <reviewed-database-id>
  ```

  These Time Travel commands are remote-only in the global cf CLI; do
  not add a legacy `--remote` option to them.
- [ ] The migration list was reviewed against the checked-out files:

  ```bash
  rg --files migrations | sort | tail -n 1
  cf d1 migrations list <reviewed-database-id> --dir migrations
  ```

- [ ] Before applying `0023`–`0026` to an existing database, a reviewed local
  copy was inspected with `bun run mail:identity:dry-run -- --domain <domain>
  --json`. The report and conflict decisions are retained without bodies or
  secrets; no unowned mail is implicitly assigned.
- [ ] For any requested historical address association, the operator recorded
  a verified D1 backup/Time Travel bookmark, then reviewed the explicit
  Owner/address plan and applied/verified it only against an isolated local D1
  copy. The current backfill tool rejects `--remote`; no production writes are
  implied by local plan/apply/verify evidence.

- [ ] The checkout's latest migration filename and schema version are recorded;
  the repository's `schema-version.ts` and preflight output were checked rather
  than relying on an old number.
- [ ] Review the complete pending plan without applying:

  ```bash
  bun run db:migrate:remote -- --dry-run
  ```

  The general remote apply command is blocked before invoking cf. A separately
  reviewed migration procedure is required even for a new remote database;
  do not work around the guard. Record explicit authorization for the exact
  account, target UUID, source SHA, from/to schema and all pending migrations;
  independently verify every actual deployed reader/writer (including
  production inbound routing into shared PRE), drain incompatible writers,
  and retain the verified recovery point. Apply in numeric order only under
  that procedure, then record the actual outcome. The local command is
  unaffected.

- [ ] No published migration was edited, skipped or downgraded.
- [ ] `workspace_schema_metadata.schema_version` and every health-required table
  are present after migration.
- [ ] `workspace_search_documents` remains canonical. Migration `0015`'s FTS5
  virtual layer is treated as rebuildable, not as the mail source of truth.
- [ ] A logical export, if required, followed the FTS-aware procedure in
  [docs/DEPLOYMENT.md](./DEPLOYMENT.md): verify, prepare, export during a write
  freeze, restore the virtual layer, and verify again.
- [ ] No Time Travel restore was run during ordinary release work. Restore is
  an incident-only destructive operation requiring separate approval.

## Code and preflight gates

- [ ] `bun run check` passes.
- [ ] `bun test src scripts` passes.
- [ ] `bun run build` passes.
- [ ] `bun run release:preflight -- --json` passes with no `FAIL` checks.
- [ ] `bun run deploy:dry-run` passes without reading the private config or
  publishing a Worker.
- [ ] `git diff --check` passes.
- [ ] If UI behavior changed, the isolated local browser gates were run:

  ```bash
  bun run test:e2e
  bun run test:e2e:webkit
  bun run test:a11y
  ```

- [ ] Local, mock, browser and CI evidence is labeled as such; none is claimed
  as proof of Cloudflare production capacity, Resend delivery, Email Routing,
  production webhook registration or real-device Safari.
- [ ] The same commit passed local verification before the authorized remote
  Preview deployment. Its URL, deployment/version ID and relevant acceptance
  evidence are recorded, along with confirmation that Preview publication did
  not switch production traffic. If this is a first deployment, incident, or
  handler change that Preview cannot cover, the alternative verification path
  is documented. Shared Preview writes require authorization for their
  production data effects; production publication is separately authorized.

## First deployment or production runtime changes

- [ ] Email Routing remains disabled while the bootstrap Worker is deployed.
- [ ] The bootstrap Worker was created with `bun run deploy` from the exact
  release SHA and private config.
- [ ] The Custom Domain was attached and resolves to the intended Worker:

  ```text
  Workers & Pages → flaremail → Settings → Domains & Routes
  → Add → Custom Domain
  ```

- [ ] Resend sending domain DNS is verified; SPF is merged into one SPF record,
  DKIM uses the dashboard-generated selector/target, and DMARC is reviewed.
- [ ] Resend webhook endpoint uses one stable Worker hostname:
  `https://<PUBLIC_HOST>/api/webhooks/resend`.
- [ ] The webhook subscribes to the code-supported events:
  `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`,
  `email.failed`, `email.complained`, and `email.suppressed`. `email.opened`
  and `email.clicked` are timeline-only events in the current code.
- [ ] The Resend secrets and, when managed address mutations are enabled, the
  separate zone-scoped Cloudflare read and management tokens were uploaded with the
  final code using
  `bun run deploy -- --secrets-file <secure-outside-repo-path>` so
  code/config/bindings/secrets form one reviewed release. If the fallback
  `secret put` process was used, Email Routing remained disabled while the
  intermediate versions were incomplete and a final `bun run deploy` followed.
- [ ] `GET https://<PUBLIC_HOST>/api/health` returns HTTP 200 as a minimal
  public liveness check; it is not evidence of configuration or D1 readiness.
- [ ] An authenticated Owner request to `/api/readiness?scope=system` reports
  `ok: true` and the expected build label after checking the supported schema,
  R2 access and Resend configuration. Use the default `/api/readiness` for
  saved domain/provider health details.
- [ ] Email Routing **Destination Addresses** contains an operator-controlled
  mailbox whose verification email was completed. This is Cloudflare's setup
  destination, not the incoming FlareMail recipient.
- [ ] Only after authenticated readiness and dependency review passed was
  Email Routing enabled:

  ```text
  Email Routing → Enable/Get started → verify the zone's current DNS
  ```

- [ ] For ordinary production identities, the domain-to-zone/Worker mapping is recorded by authenticated
  Cloudflare configuration sync, verified browser enrollment, or
  `bun run mail:domain:configure -- --remote` after separate approval. The
  application identity manager created or imported each exact
  literal `to` Worker rule; it did not create a destination-address forwarding
  rule or overwrite a conflicting route.
- [ ] The ordinary production receiving address is active and receive-enabled. Its rule and any
  existing catch-all were checked for priority and target. External catch-all
  rules were not changed; the operator understands that deleting an app-owned
  exact rule cannot block delivery through an external catch-all.
- [ ] Cloudflare subaddressing and ordinary production alias behavior were reviewed.
  An unregistered `name+tag` maps to its enabled base identity; a registered
  literal alias takes precedence, and disabled/deleted aliases or bases are
  rejected. The actual envelope recipient remains in the stored message.
  Any real-mail smoke is explicitly authorized; local fixtures do not prove
  production routing or SMTP failure/redelivery behavior.
- [ ] For single-Worker PRE inbound, the authorized administrator validated the
  dedicated exact rule and its production Worker target while the guard rejected
  the reserved address. The PRE identity is recorded in PRE D1, production
  identity operations exclude the reservation, and the guard rejects its
  `+tag` variants even when the exact address accepts delivery.
  See [single-Worker PRE inbound SPEC](specs/single-worker-pre-inbound.md).
- [ ] Address deletion review used the authenticated live preview, checked its
  route observation and catch-all freshness, and selected either removal of a
  verified FlareMail rule or retention as the deleted tombstone's rejection
  entry point. Imported rules remain unchanged; no choice is described as
  blocking a separate external catch-all.

## Production smoke

- [ ] Inbound smoke reached Worker `email()`, resolved the exact envelope
  recipient to the stable Owner/managed address before R2 writes, and displayed
  the message in the unified Inbox with its actual delivery address.
- [ ] Inbound UTF-8/Chinese text, sender, subject, threading, raw `.eml`, plain
  text, sanitized HTML, attachment download, size and SHA-256 integrity passed.
- [ ] Expected inbound size/MIME rejects did not become Worker failures.
- [ ] Outbound smoke reached Resend from the verified domain and first reported
  local state `submitted` with a provider message ID.
- [ ] A valid signed `email.delivered` webhook changed the local state to
  `delivered`. API acceptance or `email.sent` alone was not counted as delivery.
- [ ] Bounce, delayed, failed, complained and suppressed events were reviewed;
  duplicate/out-of-order events did not move delivery state backwards.
- [ ] `/api/health = 200` was not used as proof of login, inbound, R2,
  outbound, webhook or mailbox delivery.
- [ ] If Telegram is enabled, a private-chat bind/confirm/enable test was
  separately approved and observed; local fake fetch, Cron invocation, and
  health 200 were not recorded as real Telegram delivery proof.
- [ ] If Telegram interactions are enabled, separately authorized synthetic
  use verified the current callback subscription, permission revocation, live
  mailbox state and identity-safe confirmed reply. Record actual test clients
  and distinguish provider acceptance from webhook-confirmed delivery.
- [ ] Evidence contains no secrets, message body, raw MIME or complete R2 key.

## Rollback readiness and incident recovery

- [ ] Current and previous known-good Worker SHAs/versions are recorded.
- [ ] The production D1 target, schema version and pre-change Time Travel
  bookmark are recorded.
- [ ] Production D1/R2 binding names, Resend webhook endpoint/event set,
  Email Routing rule and secret-present status are recorded without values.
- [ ] If Telegram is enabled, a schema version supported by the checkout and
  Telegram migrations 0019-0022 are applied,
  including the account-delete cleanup trigger, challenge provenance, and privacy snapshot. `APP_BASE_URL` is a credential-free HTTPS origin, the Bot Token is present only as a secret, any webhook-secret override is also secret-only, and the one-Bot webhook is reviewed with `getMe`/`getWebhookInfo`.
- [ ] The rollback Worker version is verified against the active bindings
  and append-only D1 schema and preserves cleanup/delivery evidence and
  canonical R2 objects. If single-Worker PRE inbound is configured, the
  rollback version keeps the guard for the reserved address and its
  `+tag` variants with PRE delivery disabled. Verify this rollback target
  before enabling SMTP. See [single-Worker PRE inbound SPEC](specs/single-worker-pre-inbound.md).
- [ ] No older Worker rollback plan requires dropping new D1 columns or deleting
  raw mail, body or attachment objects.
- [ ] Any D1 restore has a separate incident approval and a reviewed bookmark or
  timestamp. The operator understands that restore overwrites D1 and cancels
  in-flight queries.
- [ ] After rollback/restore, health, schema metadata, FTS projection/index,
  cleanup queue, attachment integrity, delivery reconciliation and R2
  references will be reverified before traffic is reopened.

## Schema 32 AI summary/classification upgrade

- [ ] Review [SPEC](specs/ai-summary-and-automatic-classification.md), migration 0032 and the exact accepted SHA. New code requires schema 32; older schema-31 code rejects 32, so do not migrate a shared live database before an explicitly authorized compatibility rollout and restore-point plan. This feature is not the compatibility bridge. Schema-version tolerance alone does not mirror old category-column writes into the new columns: pause web classification writes during migration/cutover or use an explicitly reviewed dual-write bridge.
- [ ] Verify six-category manual mappings, retained legacy values, empty background queue, default-off automatic classification and unchanged provider credentials. Prompt version 3 invalidates prior analyses without automatically regenerating historical mail.
- [ ] Check independently authorized classification and Telegram consent, workspace output language and shared 30 attempts/hour limit. Do not enable new external processing as a side effect of deployment.
- [ ] Rehearse rollback on the additive schema: original columns remain, but new-category choices are stored separately and older code will not see them. Preserve the upgraded data and deploy a compatible rollback binary rather than dropping columns/jobs or restoring over unreviewed new mail.


## Schema 42 delivery attention upgrade

- [ ] Review [migration and lifecycle](specs/delivery-attention-lifecycle.md), exact SHA and D1 size. The new Worker requires schema 42. Confirm PRE separation and inventory every live Worker and webhook binding that uses the affected database.
- [ ] Prepare a verified recovery bookmark or snapshot and a schema-42-compatible code rollback, or schedule an approved controlled cutover. Apply pending migrations 0033 through 0042 in order and verify migration metadata, trigger/index existence, the unresolved delay backfill and recovered legacy terminal outcomes, Owner visibility and authenticated system readiness.
- [ ] Accept the full lifecycle with synthetic data only in isolated PRE. For shared environments use explicitly authorized read-only checks. In production verify Owner counts, existing sent states and history without changing a real message unless authorized.

## Schema 43 MCP upgrade

- Confirm independent PRE acceptance, exact main SHA, target D1, existing
  consumers, compatibility window and Time Travel restore point. Migration
  0043 adds tables and advances the schema version. Deploy all consumers on
  the compatible 42/43 runtime with MCP disabled before applying 0043. The
  earlier schema-42-only Worker cannot serve after the migration. Recheck the
  actual D1 schema version after cutover because readiness accepts both.
- Default to disabled. Optional MCP setup requires the canonical origin and a
  dedicated, environment-specific OAuth KV namespace. Verify edge Access and
  both Owner and machine authentication before enabling through Settings.
- Stop sharing by globally disabling MCP and verifying existing access/refresh
  credentials fail. If needed, roll back the Worker to a schema-compatible
  version with separate authorization. Keep the additive migration and revoked
  grant history. Review the [operation guide](MCP.md).

## Schema 44 Telegram interactive mail upgrade

- [ ] Confirm independent PRE evidence, exact accepted SHA, target D1, a
  recovery bookmark and every active Worker that can access that D1. Use a
  schema-compatible release order or a reviewed pause and drain. Shell and
  browser operations keep the existing target and approval boundaries.
- [ ] Verify legacy and empty-database migration checks, default-off settings
  on an existing binding, persistence of outstanding notification work and
  Owner removal and Cron cleanup. After the authorized migration, check the
  actual D1 schema metadata, authenticated readiness and `interactionSchemaReady`
  in Telegram settings.
- [ ] With separate authorization, update the intended Bot's Webhook to
  `message` and `callback_query`; verify the exact URL and existing update
  delivery. Keep production and test Bots separate. Enable interaction only
  through Owner settings after feature acceptance.
- [ ] Before using a real Telegram Bot, verify `observability.traces.enabled`
  is `false` on the effective Worker version. Use only redacted identifiers
  and outcomes as evidence. [Telegram configuration](TELEGRAM.md#configuration)
- [ ] Confirm rollback can stop interactions while keeping notifications and
  new schema data. Use a schema-44-compatible notification build for a code
  rollback. Preserve the outbound snapshots and provider delivery evidence.
  D1 restore requires separate approval and post-bookmark write review.
  [Telegram rollout and rollback](TELEGRAM.md#schema-44-rollout-and-rollback)
