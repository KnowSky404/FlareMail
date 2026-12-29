# FlareMail deployment with global cf

[First self-hosted deployment](#first-self-hosted-deployment) · [Deployment variables](#deployment-variables) · [Deploy with an agent / 复制部署提示词](docs/DEPLOY_WITH_AGENT.md) · [中文操作说明](#中文操作说明)

Use the deployment instructions, lockfile, and migration sequence in the revision you intend to deploy. The commands below describe this checkout. It uses Bun ≥ 1.4.0, Node.js ≥ 22.18, global `cf 1.0.0-rc.1` (the CI pin), and the locked Cloudflare Vite plugin `2.0.0-rc.0`. Node runs `cf`; Bun runs the project scripts.

```sh
bun install --global cf@1.0.0-rc.1
command -v cf
cf --version
bun install --frozen-lockfile
```

## First self-hosted deployment

1. **Choose a revision and validate locally.** For a stable install, select a published [GitHub Release](https://github.com/KnowSky404/FlareMail/releases). Fetch tags and use a full checkout. Run `bun run deploy:dry-run` and follow [local development](docs/DEVELOPMENT.md) to test with isolated D1/R2 and a demo provider. This phase needs no Cloudflare credentials.
2. **Select your own Cloudflare account and resources.** For remote operations, sign in with `cf auth login` (`--no-browser` over SSH) or use an authorized, scoped `CLOUDFLARE_API_TOKEN`. Verify the account with `cf auth whoami` and set `CLOUDFLARE_ACCOUNT_ID` when selecting an account explicitly. Create or identify the D1 database and R2 bucket in that account using the Dashboard. Choose a Worker name, an HTTPS web hostname (the Worker Custom Domain or its verified `workers.dev` URL), and a Cloudflare receiving domain. Keep the receiving route pointed at any existing mail system until cutover is approved.
3. **Prepare a private target.** Copy [`cloudflare.deploy.json.example`](cloudflare.deploy.json.example) to `cloudflare.deploy.json`, set mode `0600`, and fill in the Worker name, D1 UUID/name, R2 bucket, `APP_BASE_URL` and authentication mode. Use `AUTH_MODE=local` for username/password or configure the Owner-only [Cloudflare Access application](docs/PRODUCTION_CHECKLIST.md#target-configuration-and-invariants). Set `APP_VERSION` to a build label that identifies the selected commit. Add optional bindings only for the features you intend to use. See [deployment variables](#deployment-variables).
4. **Initialize the database and Owner.** On the reviewed new D1, inspect migrations with `cf d1 migrations list <database-id> --dir migrations` and `bun run db:migrate:remote -- --dry-run`. A separate reviewed, authorized migration procedure is required to initialize any remote D1; the general script does not apply remote migrations. Complete that procedure before bootstrapping the Owner. For username/password, provide `FLAREMAIL_ADMIN_USERNAME` and `FLAREMAIL_ADMIN_PASSWORD` (at least 12 characters) through the current shell or a secret manager, then run `bun run auth:bootstrap:remote` once. For Access, run `bun run auth:bootstrap:access:remote` with local credential variables unset and use the resulting Owner ID as `ACCESS_OWNER_USER_ID`. The other Access variables are listed below. For an existing install, follow [the upgrade checklist](docs/PRODUCTION_CHECKLIST.md#d1-target-and-migration-evidence) and preserve the existing Owner.
5. **Configure Resend and publish.** Verify the exact sending domain in Resend. Configure the signed webhook at `https://<web-host>/api/webhooks/resend` with the [supported events](docs/PRODUCTION_CHECKLIST.md#first-deployment-or-production-runtime-changes). After the local dry-run passes, publish with both Resend secrets in the Worker secret store or use a protected JSON file outside the repository with `bun run deploy -- --secrets-file <path>`. Attach the Custom Domain if chosen. If you need a live endpoint before obtaining the signing secret, publish the bootstrap Worker with `bun run deploy` and attach the domain first, then finish the webhook and secrets and deploy the final configuration before switching receiving routes.
6. **Verify before enabling inbound delivery.** Check `GET /api/health`, then sign in as Owner and check `GET /api/readiness?scope=system` for `ok: true` and the expected build label. Configure the receiving domain in Cloudflare Email Routing and point the intended exact address rule at this Worker. In FlareMail, connect the domain and address in **Domains** / **Email addresses**, or import existing eligible rules via **Sync Cloudflare configuration**. See the [mail setup checklist](docs/PRODUCTION_CHECKLIST.md#first-deployment-or-production-runtime-changes) and [user guide](docs/USER_GUIDE.md#domains-and-addresses). Confirm the desired From identity and verify the requested receive/send flow with test mail. A Resend `email.delivered` webhook provides delivery evidence distinct from API submission.

This path uses your own account and chosen release. For an update to an existing deployment, start with its active bindings, configuration and schema, then follow the [production checklist](docs/PRODUCTION_CHECKLIST.md).

## Build and local validation

Run these commands from the selected checkout. For maintainer releases, `bun run release:preflight -- --json` runs the local release gates on a clean committed revision. Initialize local D1 with `bun run db:migrate:local` for its search and maintenance checks. The preflight starts subprocesses with a minimal environment. They need access to the npm advisory API and a writable Cloudflare local registry.

For everyday changes, use the [scoped development checks](docs/DEVELOPMENT.md#verify-changes).
Use the following pre-release commands with the [production checklist](docs/PRODUCTION_CHECKLIST.md).

```sh
bun run test
bun run check
bun run build
bun run cf:typegen -- --check
bun run deploy:dry-run
bun run audit:dependencies
```

The build has two stages: SvelteKit 3 creates the application, then global `cf build` packages `worker/index.ts` through the native Cloudflare Vite plugin in the `worker` workspace. The wrapper exports **fetch, email and scheduled**. Filtered browser assets exclude server `_worker.js` and source maps. Native Build Output lives under `worker/.cloudflare/output`; never deploy the Svelte directory as unfiltered public assets.

`deploy:dry-run` builds the public local target and runs `cf deploy --prebuilt --dry-run`; it does not read a private target, authenticate, upload or migrate remote D1.

Local D1/R2 and `bun run preview` share `.cloudflare/state`. Override `FLAREMAIL_STATE_DIR` for isolated tests. The old `.wrangler` state is not implicitly reused. `bun run dev` is the Svelte HMR server with the selected local target and shared isolated persistence; use `bun run preview` to exercise the complete Worker. Set `FLAREMAIL_DEV_HOST` and `FLAREMAIL_DEV_PORT` for the built Worker preview (defaults `::` and `8787`).

## Configuration and migration

`cloudflare.config.ts` is the native configuration. It selects a JSON target:

| Mode | Target | Allowed environment |
| --- | --- | --- |
| development | `cloudflare.local.json` (public, demo provider) | development/test |
| production | `cloudflare.deploy.json` (private) | production |
| preview | `cloudflare.preview.json` (private) | preview |

Copy the corresponding `.example`, fill in the actual D1 UUID, database name, bucket, authentication/provider variables and Worker name, then protect the file with `chmod 600`. Private targets are ignored by Git. `FLAREMAIL_CF_CONFIG` can select another explicit target. Remote commands fail closed for local targets or placeholder bindings; no command should provision replacement production resources to work around missing config.

Retired TOML configurations are not loaded. Migrate their non-secret variables, binding IDs/names, compatibility settings, schedules and observability settings into the appropriate JSON target. JSON uses `compatibilityDate`, `compatibilityFlags`, `databaseId`, `databaseName`, `bucket`, `cron` and `vars`. Observability uses camelCase, including `headSamplingRate`. Keep all templates aligned. `.dev.vars` is not an implicit source of deployment secrets.

Keep production `APP_ENV=production`, the real provider (normally `resend`), the reviewed Owner authentication mode and real `APP_BASE_URL`. Never enable demo/fake providers in production. Disable URL tracing when Telegram tokens may appear in provider URLs. The public templates disable Telegram until its privacy/configuration boundary is reviewed.

## Deployment variables

All entries in target `vars` are strings. Worker secrets use the separate target `secrets` array for names and the Cloudflare secret store or a protected file for values. For `--secrets-file`, prefer JSON to avoid dotenv variable expansion.

| Purpose | Current inputs |
| --- | --- |
| Core production | Target `name`, `databaseId`, `databaseName` and `bucket`. Set `APP_ENV=production`, `OUTBOUND_PROVIDER=resend`, `AUTH_MODE`, and the canonical HTTPS origin in `APP_BASE_URL`. Set `APP_VERSION` for traceability. |
| Resend | Worker secrets `RESEND_API_KEY` and `RESEND_WEBHOOK_SECRET`. The default API origin is `https://api.resend.com`. Resend domain status queries require a Full access key. A Sending access key supports sending only. |
| Cloudflare Access | With `AUTH_MODE=cloudflare-access`, set `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, `ACCESS_JWKS_URL`, `ACCESS_ALLOWED_SUBJECT` and `ACCESS_OWNER_USER_ID`. Follow the [Access checklist](docs/PRODUCTION_CHECKLIST.md#target-configuration-and-invariants). |
| Cloudflare APIs in FlareMail | Add the account ID as `CLOUDFLARE_ACCOUNT_ID` in the target's `vars`. Bind one Worker Secret named `FLAREMAIL_CLOUDFLARE_API_TOKEN` for diagnostics and Email Routing. Set `FLAREMAIL_CLOUDFLARE_ROUTING_MODE` to `read` for discovery and health checks or `manage` for route creation and deletion. The default `off` enables diagnostics only. Set `MAIL_IDENTITY_WORKER_NAME` to the receiving Worker when using domain onboarding or sync. [Minimum permissions](#cloudflare-runtime-token-permissions) |
| Automatic messages | New installs leave `AUTO_REPLY_ENABLED` and `INBOUND_NOTIFICATION_ENABLED` off. When needed, set `OUTBOUND_FROM_EMAIL` to a verified sender, set `NOTIFICATION_EMAIL` for inbound notifications, and customize message text or prefixes as needed. Workspace mail uses the selected managed sender. |
| Telegram | Set `TELEGRAM_ENABLED=true`, a real `TELEGRAM_BOT_USERNAME`, and the `TELEGRAM_BOT_TOKEN` Secret. `TELEGRAM_WEBHOOK_SECRET` is optional and the default timeout is 5 seconds. Keep Worker traces disabled. The username placeholder in the template can be left out of private targets with Telegram disabled. [Telegram setup](docs/TELEGRAM.md) |
| Native inline images v1 (optional) | Requires schema 52–56 and the same approved proof root as collection details. The Worker derives a separate inline session key. A missing or invalid root disables v1. Rotation invalidates all outstanding slots. No new binding or migration. For rollback, withdraw native v1 requests and use plain text. Check local MIME fixtures and hosted CPU, D1 scans for shared keys and R2 reads separately before release. |
| Collection details (optional) | Requires schema 46 through 56 and the approved result-proof secret below. A separate domain-specific derivation isolates collection proofs from search. Missing or invalid material disables both collection routes. Rotation invalidates existing selections and cursors. No new configuration or migration. Roll back by removing the opt-in collection readers while keeping existing schema and search access. |
| Active search proofs (optional) | Enabling these two routes requires separate approval for a dedicated Worker Secret `SEARCH_PROOF_SIGNING_KEY`. Use 32 bytes from a cryptographically secure random source encoded as 64 lowercase hex characters, independent for each target. Never reuse other credentials or log the value. Missing, malformed or repeated-byte keys disable both routes with 503. Rotation invalidates existing search proofs, revisions and cursors. Legacy Web search works without this binding. |
| Mail AI | Set the `AI_SETTINGS_KEY` Secret before saving provider credentials in **Settings → AI settings**. Preserve the same key for existing encrypted settings. [AI setup](docs/AI.md) |
| Remote MCP | Set `MCP_PUBLIC_URL` to the canonical origin plus `/mcp` and add the target's `oauthKvId` for its dedicated KV namespace. Enable MCP in **Settings → Integrations**. [MCP setup](docs/MCP.md) |
| CLI, scripts and local tools | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `FLAREMAIL_CF_CONFIG`, `FLAREMAIL_STATE_DIR` and Owner bootstrap inputs belong to the operator's environment. Use the [development guide](docs/DEVELOPMENT.md#initialize-the-local-owner) for bootstrap inputs. |

### Cloudflare runtime token permissions

Create one account-scoped Cloudflare API token for each deployed environment that uses Cloudflare API features. Store it in the Worker secret store under `FLAREMAIL_CLOUDFLARE_API_TOKEN`; the deploy CLI uses its own `CLOUDFLARE_API_TOKEN` or OAuth session. Grant these permissions only for the features you enable.

| Feature | Permission | Scope |
| --- | --- | --- |
| D1 daily rows and R2 Analytics | Account Analytics Read | Deployment account |
| Automatic Workers Free/Paid detection | Billing Read | Deployment account |
| Email Routing checks and discovery (`read`) | Zone Read and Email Routing Rules Read | Selected mail zones |
| Email Routing management (`manage`) | Zone Read and Email Routing Rules Edit (called Email Routing Rules Write in the API) | Selected mail zones |

Email Routing Rules Edit also permits reading routing rules. The D1 and R2 storage bindings cover basic diagnostics without an API token. On the normal read-only `mail` PRE, leave routing mode off and grant only the required account read permissions. Bind the PRE token on that Preview; keep it out of Previews Base.

Existing deployments can continue using `CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN`, `CLOUDFLARE_EMAIL_ROUTING_TOKEN`, `MAIL_IDENTITY_ACCOUNT_ID`, and the previous diagnostics Worker Secret `CLOUDFLARE_API_TOKEN` during migration. Once the new Worker Secret is present, it takes precedence. Set the routing mode and account ID in the same deployment as the new binding. Verify discovery and the relevant read/write operations before removing the old Worker Secrets. For shared inbound deployments with an active production observer for PRE catch-all domains, stage credential changes through the [shared inbound release process](docs/specs/shared-inbound-routing.md) to preserve the observer's credential continuity.

For a routine upgrade, compare **private target, active Worker versions, and
Preview Base** before dropping any key. Deployment replaces Dashboard plain-text
variables with the target's `vars`. Omit `RESEND_API_BASE_URL` at the official
origin, `TELEGRAM_TIMEOUT_MS` at 5000, and `INBOUND_MAX_*` values that match
the current code defaults. Keep explicit overrides when they differ or document
an operator policy. Migrate the supported `MAIL_FROM` alias to
`OUTBOUND_FROM_EMAIL` when you verify the effective system sender stays the
same. Preserve live integrations, encryption keys and shared-inbound bindings.
Use [the Preview guide](docs/PREVIEW.md) for PRE credentials and storage
isolation.

## PRE, PR and production

When a release candidate needs PRE, follow the
[workflow](docs/WORKFLOW.md) and [Preview guide](docs/PREVIEW.md) after the
applicable local checks and required independent reviews. Native PRE uses dedicated
storage and Owner mapping.
Default acceptance is read-only. Writes, migrations and real provider actions
require their own authorization.

Formal PRE and production uploads contain only compiled Worker modules,
required runtime assets and deployment metadata. Both release modes disable
Worker source maps. Inspect the target's Worker bundle and assets before
uploading and exclude uncompiled repository source, source archives and
external or inline source maps. Use the authorized project release command and
preflight for each environment. [PRE package requirements](docs/PREVIEW.md#pre-发布产物)

```bash
# Authorized PRE only; uses private cloudflare.preview.json
bun run deploy:pre -- --preview-name mail
```

Record the accepted commit, tree, build inputs, Preview URL/ID and business
checks. Follow the [production checklist](docs/PRODUCTION_CHECKLIST.md) for
the exact final release input, authorization and smoke tests.

About displays the highest stable `vMAJOR.MINOR.PATCH` Git tag reachable from the build commit. A checkout without release tags uses `package.json.version`. Authenticated `/api/readiness` reports the `APP_VERSION` Worker build label. Before building for deployment, run `git fetch --tags`, or `git fetch --unshallow --tags` from a shallow checkout. Release preflight and deployment reject shallow checkouts.

For maintainers publishing a new FlareMail release, create its local stable tag on the exact verified merge commit on `origin/main`. Verify the final local and PRE inputs before pushing the authorized tag. If the tag changes the version shown in About, verify the tagged build's display. Push the tag, confirm that it resolves to the intended commit, and record a successful `Release CI gate` for that commit before production deployment. Publish the matching GitHub Release after the production smoke checks pass. Deployments that retain the product version use the applicable local checks, PRE evidence and production checklist.

Maintainer production releases use an explicitly authorized, clean verified `origin/main` commit. Self-hosters deploy their selected clean revision with the same project command.

```sh
bun run deploy
```

This builds the application and runs global `cf deploy --mode production` in `worker/`. Production provisioning is disabled (`--provision=false`): a mistyped/missing binding fails instead of creating replacement resources. Secret-file paths are resolved from the caller directory before entering `worker/`. It is not a PRE command. Do not apply triggers or deploy an uploaded version separately to bypass the release gates. List required existing Worker secret names in the target `secrets` array; values never belong in JSON targets. Keep secret files outside the repo with mode `0600`; when needed, pass the reviewed `--secrets-file <path>` through `bun run deploy -- ...`. Check the installed CLI's help and inspect secret **names only**, never values. Copy every Dashboard variable you intend to retain into the private target before deploying. Native cf replaces the variables with `target.vars`. Review required existing secret names separately; do not assume a code upload configures a new account.

## Data, Owner and provider setup

Migrations remain append-only in `migrations/`; `schema.sql` is a snapshot. Local: `bun run db:migrate:local`. Remote: `bun run db:migrate:remote -- --dry-run` inspects the plan. The general remote command rejects apply before invoking cf, including on new remote targets. Its target file cannot prove that every active writer/reader of the D1 is compatible. Before a separately reviewed and authorized apply procedure, record the actual account and D1 UUID, exact source and pending list, schema transition, all deployed consumers (including production routing into shared PRE), and verified recovery point. No override flag exists. Local apply is unchanged; both scripts accept `-- --dry-run`, forwarding it to cf without applying migrations; unknown options fail before invoking cf. Never run fixtures or automated browser seeds against shared PRE/production data.

Schema 42 requires a coordinated migration and Worker cutover when live Workers still require an earlier schema. Use a verified schema-42-compatible Worker for a code rollback. Restoring D1 to an earlier schema requires separate authorization and a review of writes since the recovery bookmark. See the [delivery attention upgrade checklist](docs/PRODUCTION_CHECKLIST.md#schema-42-delivery-attention-upgrade).

For Telegram interactive mail, deploy a compatible Worker to every consumer of the target D1 before applying migration 0044, or arrange an authorized pause and drain during the cutover. Verify the active schema and existing notifications before updating the Webhook and enabling permissions. Keep a schema-44-compatible notification build for rollback. [Telegram upgrade](docs/TELEGRAM.md#schema-44-rollout-and-rollback)

The optional organization actions for recoverable Trash and Inbox categories require separately approved migration 0052 after 0051. This change covers source and synthetic local testing only. Record a recovery point and update all consumers to a 51/52-compatible build before migration. Drain older builds. Verify version 52, the singleton workspace_filing_clock, six message triggers, earlier identity and restore guards, authenticated readiness and eight-row rollback. Budget one generation write per source row insertion, relevant column update or deletion and extra selection reads. New mail may invalidate a pending review. There are no new secrets or bindings. Roll back only to compatible code preserving the generation, typed restore, receipt lookups and subsequent data. Do not rewind the clock.

Confirmed draft simulation requires 0051 after 0050, only in an isolated local synthetic database for this change. No provider credentials, new bindings or production enablement. This is source-only. Any later migration needs separate approval, a recovery point, 50/51-compatible consumers and drained older builds. Verify version 51, workspace_confirmed_sends, workspace_send_clock singleton, six identity triggers, confirmed_no_recreate, readiness and concurrent lost-ack lookup. Budget a permanent claim per consumed draft, clock writes on address/domain changes and bounded object reads. Keep delayed cleanup for unactivated stages. Roll back only to a 51-compatible build retaining lookup, retry guards, claims and pending objects. Never rewind generations or delete uncertain claims.

Attachment commands require separate approval for additive migration 0050 after 0049. Record a recovery point and deploy 49/50-compatible code to all consumers before migration. Drain older requests. Verify version 50, workspace_draft_file_operations, idx_draft_file_owner, authenticated readiness and existing generation triggers. Test conditional R2 writes, readback, expiry and receipt recovery with synthetic fixtures. Budget pending storage, HEAD calls, readback and ledger writes. Retain existing delayed cleanup and reviewed orphan inventory checks, including late objects after permanent draft purge. No new bindings or secrets. Roll back only to a 50-compatible build preserving GET lookup, reservations, references and cleanup. Keep subsequent writes and do not drop the ledger.

Plain-text draft creation requires separate approval for 0049 after 0048. Record a recovery point, deploy 48/49-compatible readers and writers and drain older builds before migration. Verify version 49, workspace_draft_create_operations and idx_draft_create_owner, authenticated readiness, same-operation races, lost-response lookup, staged cleanup and legacy autosave. Budget the extra receipt, indexes and cleanup writes. No new secrets or bindings. Roll back only to a 49-compatible build retaining lookup and cleanup. Keep all receipts, drafts and object state.

Draft composition requires separately authorized 0048 after 0047. Verify a recovery point, deploy 47/48-compatible readers and writers everywhere and drain older requests first. Budget one generation row per draft including Trash, extra trigger writes on draft and attachment mutations, and R2 HEAD and verification reads. Check version 48, both new tables, six triggers, authenticated readiness, legacy autosave, synthetic lost-response reconciliation, staged object retirement and local previews. No new keys or bindings. Web and the prior opt-in features remain usable on their supported schemas. Composition rejects earlier versions. Roll back only to a 48-compatible build that retains receipt lookup and cleanup safeguards. Keep all generations, operations, object records and subsequent writes. Verify hosted limits and cleanup behavior separately before release.

Typed organization requires separately authorized migration 0047 after 0046. Verify the recovery point and deploy a 46/47-compatible build to every reader and writer, then drain older requests. No new binding or secret is needed. Verify schema 47, the singleton organization clock, all 12 generation triggers, the independent receipt table and readiness. Check synthetic same-time relabel, eight-item rollback and lost-response recovery. Budget extra writes for generation updates including every link on label deletion. Verify hosted D1 request limits, latency and write costs before release. The Web remains usable before migration and organization v1 refuses older schemas. Roll back only to a 47-compatible build preserving all guards and receipt lookups. Keep the clock, receipts and subsequent writes. Never rewind a live generation.

Typed Trash restore requires migration 0046 after 0045. First verify a recovery point and deploy compatible readers and writers to every consumer, draining older requests before any separately authorized migration. Budget writes for backfilling deleted rows in three tables. Check schema 46, all six generation triggers, the independent receipt ledger, readiness, a synthetic re-delete and read-only receipt recovery. Web remains available on schemas 42–45 and v1 refuses requests there. Roll back only to a 46-compatible build that maintains generation and purge guards. Preserve the ledger and do not reverse the migration or discard later writes. No new secret or binding is required.

Discover resource commands using anonymous queries such as `cf cli search "list database migrations"`; inspect help/schema and a dry-run before a new operation. cf's local SQL command is `cf d1 raw <database-id> --local --persist-to <isolated-state> --sql <sql>`; `cf d1 query` is not the local equivalent. Raw result column/value arrays are normalized by the maintenance scripts without discarding statement metadata.

Initialize the stable Owner once with the existing `auth:bootstrap:*` project scripts, only against the intended authorized target. Login credentials, profile email and managed mail identities remain separate. Do not bootstrap or reset an existing PRE/production Owner as part of validation.

Configure Email Routing for managed receiving addresses and a Resend-verified sending domain. Workspace messages use the selected managed sender. Keep the stable production Worker/account as the Email Routing destination and follow the management UI procedure for environments with a dedicated route target. Current PRE identity acceptance uses saved records. Enable inbound routing after verifying Owner, storage, authentication and outbound-provider setup. See [Preview identity acceptance](docs/PREVIEW.md).

After deployment, `/api/health` checks liveness. Owner-authenticated `/api/readiness?scope=system` checks schema, R2 access and required provider configuration. The default `/api/readiness` adds domain/provider health data from D1. Verify login, mailbox, owned HTML/CID attachments and authorization errors. Verify Worker `email()`, scheduled handling and provider delivery in separate authorized tests. Rollback must consider code and data compatibility together; never restore D1 without a reviewed recovery target and separate authorization.

With single-Worker PRE inbound configured, verify the running production email handler as part of PRE storage changes. Select rollback code that keeps the reserved-address guard and pauses PRE delivery. See [Preview guide](docs/PREVIEW.md), [production checklist](docs/PRODUCTION_CHECKLIST.md) and [single-Worker PRE inbound SPEC](docs/specs/single-worker-pre-inbound.md).

## 中文操作说明

首次自托管按 [部署顺序](#first-self-hosted-deployment) 操作，也可 [复制提示词交给 agent](docs/DEPLOY_WITH_AGENT.md#简体中文)。按所选版本的文档与锁文件配置工具。本分支使用 Bun ≥ 1.4.0、Node.js ≥ 22.18 和 `bun install --global cf@1.0.0-rc.1`。只有远端操作需要 Cloudflare 凭据，可用 `cf auth login` 或受限 API Token。

`bun run build` 会先构建 SvelteKit，再由全局 `cf` 原生打包 Worker。`bun run preview` 用于本地预览，`bun run deploy:pre -- --preview-name mail` 用于授权后的远程 PRE，`bun run deploy` 用于另行授权的生产发布。私有配置分别为 `cloudflare.preview.json` 和 `cloudflare.deploy.json`，由对应公开示例填写，禁止提交真实资源标识或密钥。

当前原生 PRE 使用独立 D1、R2 和 Owner 映射，默认只读验收。在当前候选通过适用的本地检查和必要审查后，按 [研发工作流](docs/WORKFLOW.md) 和 [Preview 指南](docs/PREVIEW.md) 完成正式验收。生产发布独立授权。

「关于」显示构建提交历史中版本号最高的稳定 `v主版本.次版本.补丁版本` 标签。无稳定发布标签时使用 `package.json.version`。登录后访问 `/api/readiness` 可查看 `APP_VERSION` 构建标识。部署构建前执行 `git fetch --tags`，浅克隆须使用 `git fetch --unshallow --tags`。发版预检和部署脚本拒绝浅克隆。

发布新稳定版本时，在已核验的 `origin/main` 合入提交创建本地标签。核对本地与 PRE 验收证据。如果标签改变了「关于」版本显示，先复核带标签的构建。推送获准的标签，核对远端标签的提交，并等待该提交的 `Release CI gate` 通过。获得独立授权并完成生产部署与冒烟后，再发布对应的 GitHub Release。沿用产品版本时，按适用的本地检查、PRE 证据及生产清单发布。

单 Worker 收信方案启用后，调整 PRE 存储须同时核对生产收信代码。生产回退使用保留地址拒收保护、且暂停 PRE 投递的版本。参见 [生产发布清单](docs/PRODUCTION_CHECKLIST.md)和[单 Worker SPEC](docs/specs/single-worker-pre-inbound.md)。

本地与远程迁移脚本均支持 `-- --dry-run`，会透传给 cf，仅预检而不应用迁移；未知选项直接报错，避免拼错参数后意外执行写入。

Telegram 交互需要迁移 0044。先核对读取该 D1 的所有 Worker 均兼容升级前后结构，或安排经授权的暂停与排空。核对认证后就绪和原通知后，再更新 Webhook 并由 Owner 按需授权。准备兼容 schema 44 的仅通知版本作为代码回退目标。[Telegram 升级](docs/TELEGRAM.md#schema-44-rollout-and-rollback)

## Optional Remote MCP

Follow the [MCP deployment guide](docs/MCP.md) for optional KV, URL and Access configuration, migration 0043, PRE acceptance and rollback.


### Schema 53–56 real-send source compatibility (deployment NOT approved)

0053–0056 are formal append-only migrations in source only. 0053 creates
an empty real intent ledger and immutable result evidence with atomic guards;
0054 independently records at least one signed recipient delivery observation,
not full delivery for multi-recipient mail. 0055 preserves 0054 exactly and
replaces only its insert guard with a distinct versioned trigger using a logically equivalent balanced Boolean
tree after actual Workerd D1 rejected the earlier expression depth. No
configuration or deployment activates actual dispatch here. The real-v2
HTTP source is default closed; safe typed draft,
file, text, read and organization scopes accept 53–56, but legacy direct
send/retry deliberately fail closed on all three and simulation V1 stays 51–52.
**Do not apply 0053–0056 to shared PRE or production.** All actual inbound
writers, deployed Web/native readers, scheduled jobs and legacy endpoints
must first be upgraded to verified compatible builds and old in-flight
requests drained. Existing production inbound routing into shared PRE makes
upgrading the database first unsafe. Preserve a verified recovery point,
run fresh isolated synthetic PRE validation, and restore or migrate existing
Web compose/send experience to an independently reviewed real V2 path
before any hosted migration. Roll back only to code preserving both actual deployed schema and
immutable real-send/delivery records; never rewrite old schema markers or erase
an unknown operation. No production data, real send or hosted migration
was executed by this source tranche.

### Confirmed real-send v2 integration (not rollout authorization)

The source-only [real-send v2 HTTP contract](specs/real-send-v2-http.md) is
closed by default. Dedicated `REAL_V2_ENABLED`, `REAL_V2_PROVIDER`,
`REAL_V2_OWNER_USER_ID` and secret `REAL_V2_RESEND_API_KEY` are separate from
legacy outbound, with no configurable endpoint. No production configuration,
shared PRE migration or provider callback is implied. Before any rollout,
prove new and old writers' schema compatibility, isolated PRE, signed delivery
receipt, incumbent Web send parity, and exact private runtime configuration.
Disabling real send does not disable authorized submission receipt lookup.
New dispatch requires complete 56 and both explicit lanes; schemas 53/54/55
remain submission lookup-only. `REAL_V2_WEBHOOK_ENABLED=true` and dedicated secret
`REAL_V2_RESEND_WEBHOOK_SECRET` must validate independently of the send key
(the callback may remain active after disable), with the exact same current
Owner/provider. Production system readiness verifies this complete schema56 policy,
not actual provider receipt. Subscribe only the separate
`/api/webhooks/resend/real-v2` endpoint to `email.delivered` for the isolated
authorized provider namespace. Unknown signed IDs are notification-retry
503, not resend; account-wide unrelated IDs can exhaust provider retries,
so verify provider scope/isolation before enabling. Keep old <=52 legacy
callback semantics; on 53–56 only existing legacy or exact historical attempt IDs may enter that store.

Schema56 source-only typed origin and durable create recovery are documented in [draft lineage](./docs/specs/draft-lineage-v2.md). New real submission requires complete 56, immutable typed manual/single Reply/Forward origin and exact current review; unknown and Reply All cannot dispatch. Signed evidence remains independently available on 55/56. No shared PRE/production migration or deployment is approved.
