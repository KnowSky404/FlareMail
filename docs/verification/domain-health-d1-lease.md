# Domain health lease — local D1 verification

Migration 0051 adds an `AFTER UPDATE` trigger that advances `workspace_send_clock` on every `mail_domains` update. A single matching domain update therefore reports `meta.changes = 2` on Workerd D1 (direct row + trigger), even though it acquired exactly one provider lease. Treating that count as direct-row ownership leaves a lease occupied without reading provider metadata or finalizing the observation. An atomic, guarded `UPDATE … RETURNING id` identifies the directly claimed row without changing the existing owner, timing, policy or token predicates.

## Reproduction and regression

In a dedicated clean checkout of the candidate, use the repository's locked dependencies and the `cf` version pinned in `.github/actions/setup-flaremail/action.yml`. Build fresh against the checked-in **local** target, then run the isolated synthetic harness:

```sh
bun install --frozen-lockfile
bun test src/lib/server/mail-identities/health-refresh.test.ts src/lib/server/scheduled.test.ts
FLAREMAIL_CF_CONFIG="$PWD/cloudflare.local.json" bun run build
node scripts/e2e/health-refresh-d1-synthetic.mjs
```

The harness binds the actual built Workerd scheduled handler to three fresh in-memory D1 instances, local R2/KV, loopback only and synthetic read-only Cloudflare/Resend responses; any other outgoing call is rejected. It requires no provider account, token, production/PRE binding, deployment or remote migration. It applies the ordered migrations locally and checks schema 43/43, 43/51, 56/56, clock increments, overlapping claims, an overwritten lease's stale completion, expiry/recovery, error cleanup and unchanged routing ownership. Schema 43 continues to claim/finalize normally. The standard unit fixture mirrors trigger-inclusive D1 change counts and verifies both provider leases and clock increments.

The original baseline `43f7e11c9c17a32b65dd049a43570ea579ad6aba` passed the schema 43/43 case but left the PRE Cloudflare token occupied with zero PRE provider requests in the schema 43/51 case. Candidate checks cover that failure using actual local Workerd; record the exact candidate source/tree and run outcome in the PR. Hosted D1, actual domain metadata and remote deployment remain independently authorized acceptance steps.
