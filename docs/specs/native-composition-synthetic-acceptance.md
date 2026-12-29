# Native composition local synthetic HTTP acceptance

This is a **local Worker integration gate**, not formal PRE, production,
provider acceptance, Apple-device verification or authorization to send mail.
Default mode is the schema 52 `simulation:true` contract. Optional `--schema53`, `--schema54`, `--schema55` or `--schema56`
uses the complete formal migration through the selected schema and exercises safe composition, Reply,
Forward and files, then proves fake and legacy send denial, zero intent, rate
write, attempt, receipt or provider call. No mode enables actual V2 dispatch. `--schema55-callback` separately exercises the actual signed callback using a locally generated HMAC key and a synthetic acceptance fixture, with a disabled dispatcher and no provider API key. Run the actual
built Worker against new ephemeral Miniflare D1/R2/KV, not `mail.preview.*`,
shared PRE, a developer mailbox or real account credentials.

## Reproduce

Use a fresh isolated worktree whose tracked runtime inputs are clean. Install
the locked dependencies and the project's pinned `cf` CLI. Keep the CLI and
all tools locally available before disconnecting from external networks.
Build the Worker with the checked-in public local configuration only. The
acceptance script requires Node (the project range), Python 3's standard
`sqlite3` for statement splitting (including triggers), and the existing
locked Vite adapter's Miniflare. It adds no package or test partition change.

Run this from that isolated checkout, with a PATH containing the locally
installed `bun`, `node`, `python3` and pinned `cf` binaries. The command clears
inherited account, proxy, token and cloud configuration. Permit **loopback
only** for workerd and the test driver. Do not run any cloud command or
provide any real credentials. The script never accepts a network URL, bucket,
database ID, account identifier, password, or token as input.

```sh
state=$(mktemp -d /tmp/flaremail-native-http.XXXXXXXX)
mkdir -p "$state/home" "$state/cf" "$state/tmp"
env -i PATH="$PATH" HOME="$state/home" TMPDIR="$state/tmp" \
  FLAREMAIL_STATE_DIR="$state/cf" FLAREMAIL_CF_CONFIG="$PWD/cloudflare.local.json" \
  bun run build
env -i PATH="$PATH" HOME="$state/home" TMPDIR="$state/tmp" \
  node scripts/e2e/native-composition-synthetic.mjs
# Independent ephemeral runtime for schema53 safe-path/legacy-denial acceptance.
env -i PATH="$PATH" HOME="$state/home" TMPDIR="$state/tmp" \
  node scripts/e2e/native-composition-synthetic.mjs --schema53
# Separate ephemeral schema54 safe-path and historical empty signed-evidence ledger.
env -i PATH="$PATH" HOME="$state/home" TMPDIR="$state/tmp" \
  node scripts/e2e/native-composition-synthetic.mjs --schema54
# Separate ephemeral schema55 safe-path with corrected D1 ledger.
env -i PATH="$PATH" HOME="$state/home" TMPDIR="$state/tmp" \
  node scripts/e2e/native-composition-synthetic.mjs --schema55
  node scripts/e2e/native-composition-synthetic.mjs --schema56
# Separate synthetic signature-only preview runtime; no provider API key.
env -i PATH="$PATH" HOME="$state/home" TMPDIR="$state/tmp" \
  node scripts/e2e/native-composition-synthetic.mjs --schema55-callback
```

The second command binds `127.0.0.1` and gets a random free port. It starts
Miniflare directly with the generated Worker JavaScript modules, disposable
synthetic binding names and no persisted resource path. Static assets are
not served; this is an API and email event test, not a browser test. The
outbound HTTP service is replaced with a denial/counting handler and
telemetry disabled. The script asserts zero outbound HTTP attempts. This
count is not an OS-level firewall; run with external networking denied too.
Only synthetic data in the local process is used. `finally` disposes the
runtime. The caller may remove its own newly generated `state` directory and
rebuildable artifacts after inspecting the logs, never shared or user data.

Build the exact checked-out source before running; the script reports git
commit/tree, a framed SHA-256 of all loaded JS modules, Node and Miniflare
versions, observed schema, readiness version and HTTP counts. A stale
bundle cannot be identified from a git SHA alone; do not reuse build output
from another checkout. The Worker email event logs a literal
`environment:"production"` for the normal ingest branch; on this isolated
runtime that is a routing label only (`APP_ENV=development`, no remote
bindings). No actual production database or service is connected.

## Acceptance matrix

| Stage | Actual local proof | Limit |
| --- | --- | --- |
| Storage/runtime | Every numbered migration through 0052 applied to empty D1, exact schema 52; health, authenticated system readiness, local password login, cookie and sender discovery; unauthenticated and CSRF denials | No shared storage or Cloudflare Access/JWT |
| Receive | Two raw CRLF MIME events through Miniflare's local email event endpoint and the real Worker `email()` handler; raw MIME, file, SHA, ingest claim persisted | No public SMTP/MX |
| Compose | Exact create and receipt GET, explicit field PATCH and receipt, stale/malformed/foreign Owner and actual foreign-row denial | Plain typed draft only |
| Reply/Forward | Single Reply recipient matches visible Reply-To, Reply All deduplicated visible external participants, text-only Forward blank recipients/no threading; historical row deliberately removes only synthetic authority marker, then real strong raw R2/claim proof and verified create | No live legacy-message backfill; no native screen |
| Attachment | Explicit typed reader selection, one file copy, binary upload, rename, byte-for-byte/digest export and remove, stale denial, verified original retained | Small synthetic text files; other types, large files and races have separate endpoint suites |
| Simulated send | Preflight digest computed independently from exact fields; cancel before confirmation; both legacy send routes reject the same confirmed key; exact accepted/submitted (not delivered) receipt; independent second synthetic send with local D1 finish trigger causing unknown provenance and GET-only receipt; wrong receipt digest rejected | Fake gateway only. No real dispatch nor proof of provider acceptance or delivery |
| Invariants | Exactly one attempt per confirmed fake send; no other provider receipt; original rows, attachment references, completed claims, R2 versions and byte SHA unchanged; outbound HTTP attempts zero | No real external service |

The script computes documented client wire digests independently using exact
UTF-8 bytes. It validates the historical receipts without logging cookie,
credentials, request body, preview, object key, provider ID or recipient
contents. Status counts and recorded hashes apply only to this run. The
synthetic fault trigger is temporary and exists only in disposable D1. It
must never be applied to a deployed database.

## Schema 56 / confirmed real-send v2 follow-up

Do not broaden this fake schema 52 test to exercise a real provider by
changing configuration. Once v2 source and migration are reviewed, add a
separate synthetic gate with fresh schema 56 and mocked outbound transport
that asserts no real network access. Reuse the documented exact Native
Compose selections and draft/file receipts. Validate v2 capability and
preflight review digest, one-shot provider handoff (including exact request
parity, accepted/submitted vs webhook-confirmed delivery), definitive
rejection, network ambiguity, cancellation, duplicate/idempotency conflict,
owner/sender/required-reply-header drift, stale proof and receipt recovery.
Verify default-disabled legacy versions and schema 52 fake compatibility,
provider transport timeout/unknown without repeat, and current original
source/file preservation. The mock must never contact Resend or another
external service; separately approved isolated PRE and real-mail acceptance
are still necessary for any actual delivery claim. Native TestFlight,
physical Apple UI, and live provider credentials/authorization have separate
release and acceptance gates under `docs/WORKFLOW.md`.

Schema56 source-only typed origin and durable create recovery are documented in [draft lineage](./draft-lineage-v2.md). New real submission requires complete 56, immutable typed manual/single Reply/Forward origin and exact current review; unknown and Reply All cannot dispatch. Signed evidence remains independently available on 55/56. No shared PRE/production migration or deployment is approved.

The separate `scripts/e2e/real-send-d1-synthetic.mjs` built Worker fixture uses an invalid synthetic provider key and intercepts every provider fetch. It exercises actual typed manual creation, current canonical inbound Reply, original-file Forward, and a no-parent historical raw SHA/ingest-claim fixture (the locked Miniflare email emulator rejects absent Message-ID before the Worker). It verifies exact lineage, stale/replay/unknown denial, provider-body bytes, and signed individual-recipient evidence. This does not establish real provider ingress or delivery.
