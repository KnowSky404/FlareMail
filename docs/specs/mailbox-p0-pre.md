# Mailbox P0 consolidated PRE acceptance plan

The Owner deferred formal PRE until the four source batches are integrated.
This plan records local evidence and outstanding checks. Release remains on
hold. No PRE deployment, migration or production action is authorized here.

## Candidate and isolation

1. After source integration, verify the exact main commit and tree against
   the reviewed preview, lockfile, tool versions and target configuration.
   Recheck deployment triggers, separate PRE authorization, backup and
   rollback options. Record the authorized deployment ID, URL, running
   version and authenticated readiness before acceptance.
2. Use isolated synthetic owners, a disposable D1/R2 dataset, local sign-in
   and a mock transport. Keep real mail, provider traffic, credentials,
   private payloads, session data and signed capabilities out of evidence.
   Stop on a target mismatch, cross-owner data, unintended egress, incorrect
   bytes, a lost update or a resource limit. Preserve redacted counts and
   timings. Revert to the previous approved build if authorized. Database
   recovery and staged-object reconciliation are separate decisions.

## Scenario matrix

| Group | Required checks |
| --- | --- |
| 1 · list | Traverse 40+1 and multi-page equal-time cross-source IDs, Chinese, emoji, combining marks and plus signs. Compare typed scope, filters and IDs. Reject old, tampered, malformed and wrong-session cursors without a reset. |
| 2 · detail | Check Sent, inbox, draft and explicit Trash reads. Compare verified empty and missing bodies. Deny same-ID fallback, foreign, deleted, quarantined, stale pointer and changed delivery parent cases. Inspect responses for private header or provider leakage. |
| 3 · exports | Compare actual SHA-256 and size for inbound, Sent, legacy Web and CID. Reject wrong type, duplicate owner/key, missing digest, over-limit objects, transitions during reads and stale revisions before bytes leave the Worker. Measure the scale cases below. |
| 4 · draft | Exercise typed and Web edit, autosave, copy and conflict confirmation. Race two editors and an upload against edit, trash and restore. Check one winner per observed version, receipt parity on GET, lost acknowledgement recovery, unchanged R2 bytes, stale retries, foreign rows and no upsert. |

Repeat unauthenticated requests and Web regression flows for all four groups.
Access review is conceptual only. An edge challenge cannot establish a
workspace Owner, replace session checks or authorize an object. Retain the
existing username/password flow and keep policy, identity and bindings unchanged.

## Export scale evidence and release gates

Local measurements used source `69ebed590d7fceb6307ee66ae07f44c108e7c2f9`.
SQLite 3.53.1 used the repository schema, 16 synthetic owners and the actual
duplicate-pointer SQL. Times are warm medians in milliseconds for two
successful snapshots over 31 samples per case, excluding R2 and authentication.

| Rows per table | Raw | Inbound file | Sent file |
| ---: | ---: | ---: | ---: |
| 1,000 | 0.124 | 0.103 | 0.101 |
| 10,000 | 3.00 | 1.47 | 1.59 |
| 100,000 | 29.68 | 16.29 | 16.17 |
| 100,000 with two test indexes | 0.0075 | 0.0122 | 0.0098 |

Both anti-joins performed `SCAN x`. Nonunique indexes on
`email_messages(raw_key)` and `workspace_attachments(r2_key)` changed both
to indexed search, using about 17.95 MiB combined at 100,000 rows. Adding
`id` raised this to 24.41 MiB for only four fewer VM steps per pair. Keep
the duplicate rejection logic. Review the single-column pair separately with
write cost, build duration, storage, rollback and migration authorization.
This batch includes no schema change.

A local development Worker with synthetic D1/R2 served seven verified
26,214,400-byte raw downloads. One wave per concurrency level, measured
through reading and hashing the response. Aggregate workerd RSS sampled at
35 ms includes emulated services and allocator effects.

| Concurrent requests | Completion range (ms) | Baseline / peak RSS (KiB) |
| ---: | ---: | ---: |
| 1 | 708 | 270724 / 356816 |
| 2 | 635–653 | 356816 / 465180 |
| 4 | 1222–1394 | 382280 / 592448 |

These observations cannot establish D1 billing or deployed isolate headroom.
Four payloads alone total 100 MiB before hashing and copies. Before release,
repeat at 1k, 10k and 100k in authorized PRE, including multiple CID images
and draft key cleanup. Record per-snapshot D1 rows read/written, query plan,
SQL duration, end-to-end p50/p95 and errors separately from authentication
and R2. Compare with approved latency and usage budgets. Treat linear scan
growth without an accepted budget or independently reviewed fix as blocking.
Repeat concurrent 1/2/4 waves with 25 MiB and over-limit bodies. Check CPU,
memory pressure, truncation, digest, errors and resource-limit events against
the deployed plan. Hold release if headroom is unknown or inadequate. Assess
a lower bounded limit or an independently reviewed verification strategy
before permitting higher concurrency. Never stream unverified bytes.
