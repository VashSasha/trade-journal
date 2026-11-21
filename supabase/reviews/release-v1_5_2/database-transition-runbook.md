# Beta database transition

**Status: implementation and local rehearsal complete; production unchanged.**

The first change is ready for review on `release/v1_5_2`. It combines duplicated
AI accounting without changing quotas, application RPC names, saved chats, trades,
billing or consent. The broader target is in
[database-structure-plan.md](database-structure-plan.md).

The earlier `policy-optimization.sql` proposal targets the current four-table
accounting layout. Apply and validate it separately before this cutover, or
regenerate it from the new catalog afterwards. Do not run that proposal or its
rollback unchanged against the Coach compatibility views. Do not combine the two
changes into one untested deployment.

## Stages and acceptance

| Stage | Work | Completion evidence / next gate |
| --- | --- | --- |
| 0. Recovery and release discipline | Preserve the verified backup; rehearse restoration; reconcile migration history before normal automated deployment. | Application restoration passed. Hosted migration history is empty, so ordinary `db push` is unsafe until the history/schema baseline is reconciled. |
| 1. AI accounting | Four active accounting tables become two bucketed tables. Keep existing public RPCs and Coach read endpoints. | Implemented and locally tested, including the restored beta data. Fresh cutover evidence and hosted API checks remain. |
| 2. Compatibility period | Monitor existing clients and RPC errors; keep restricted source snapshots. | At least two successful beta releases and 14 days without an accounting mismatch are a proposed minimum, not an automatic deletion date. |
| 3. Broker account integrity | Reconcile 11 missing owner/account pairs covering 672 historical trades; review the 26 missing-connection references. | Preview candidates, preserve names/history, prove owner-level parity. Do not invent balances or delete trades. |
| 4. Broker metadata | Move all account reads/writes to `trading_accounts`; introduce typed connection metadata with fallback reads before retiring JSON copies. | New clients use canonical fields; old-client writes are accounted for; rollback restores post-transition edits. |
| 5. Journal media and retirement | Move embedded images to owner-private Storage; separately retire obsolete copies/fields. | Verify image checksums and authenticated display, preserve old HTML, back up Storage files. Remove old data only with a fresh verified backup and a completed compatibility window. |

Keep profiles/payment state, preferences/explicit AI consent, and typed/voice
history separate. Their ownership and lifecycle rules differ. Reducing the number
of tables is a maintenance improvement; it is not by itself evidence of faster
requests. The largest storage opportunity is the embedded journal image, while
application request sharing and RLS evaluation address more immediate traffic cost.

## Stage 1 implementation

- Migration: [20261121233830_ai_accounting_buckets.sql](../../migrations/20261121233830_ai_accounting_buckets.sql).
- Read-only preflight: [ai-accounting.preflight.sql](ai-accounting.preflight.sql).
- Captured live metadata and aggregate fingerprints:
  [ai-accounting-preflight-2026-11-21.json](ai-accounting-preflight-2026-11-21.json).
- Rollback: [ai-accounting.rollback.sql](ai-accounting.rollback.sql).
- Integration tests: [test_ai_accounting_migration.py](../../../scripts/test_ai_accounting_migration.py).

Canonical keys are `(user_id,bucket,day)` and `(user_id,bucket,id)`. `report` and
`coach` preserve distinct charges, attempt limits, locks and retry keys. Historical
counters are copied directly; some legitimate report usage predates its ledger.

The migration changes the four existing reserve/finish RPCs into service-only
wrappers over private, invoker-security helpers. No new privileged function is
exposed to clients. The legacy increment function remains server-only and operates
on reports. Report admin totals continue to exclude Coach.

The old Coach names become read-only compatibility views, with caller RLS. The
current Angular allowance read therefore keeps working. Application writes already
use the preserved RPCs. Any external tool that directly writes the old Coach tables
or reads report counters directly must be identified before cutover; such tools
must use RPCs and filter the canonical table to `bucket='report'`, respectively.
No current repository caller reads `ai_usage` directly.

There will be **23 public base tables plus two private rollback tables**. The two
old Coach base tables move to `migration_archive`, with client and service-role
access revoked. They retain user-deletion cascades and are not immutable backups.
The original full archive remains the recovery source. Keep both private schemas
(`ai_private`, `migration_archive`) outside the Data API's exposed schema list.

## Verified locally

On 2026-11-21, 15 PostgreSQL integration tests passed against private disposable
clusters. They cover exact historical preservation, separate UUID namespaces and
limits, six concurrent callers, retry protection, exactly-once refunds, original
UTC-day settlement, stale busy windows, old Coach reads, admin totals, client
permission denial, user deletion, lock-timeout cancellation, invalid counters,
repeat-application failure and rollback after new writes.

A separate test cloned the restored beta database containing 64 tables and 19,920
rows. It copied all 50 report and 37 Coach counter rows and all 53 report and 481
Coach request rows exactly. Two authenticated owners saw only their own Coach
usage. Unrelated table hashes and report admin results were unchanged. Completed
and refunded requests created after cutover survived rollback with their retry
keys. A second cutover and account-deletion cascade passed. After final rollback,
all original table row hashes matched. The clone was removed and the local server
was stopped. Production was never written.

Private evidence lives alongside the verified backup in
`~/.nvzn-backups/elbcjsewyqptrckdydha-20261121T230718.777864Z/` under
`ai-accounting-rehearsal-*/report.json`. Use the latest successful report whose
archive, migration and rollback SHA-256 values match the reviewed files. Earlier
reports refer to earlier drafts. The scoped restore excludes Vault and the hosted
Supabase services as described in [README.md](README.md).
The final rehearsal is `ai-accounting-rehearsal-234109/report.json`; its UTC
preflight matches the live usage/request fingerprints, routine definitions,
policies and constraints captured at 23:40 UTC. This comparison covers the
accounting scope, not a claim that every live application table is unchanged.

Repeat the isolated tests with PostgreSQL 17 tools available on PATH:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 scripts/test_ai_accounting_migration.py
```

These tests need local shared memory and Unix sockets. They create no TCP listener,
use synthetic accounts, ignore inherited PostgreSQL connection settings and do not
read project credentials. They are separate from Angular tests. Hosted PostgREST
schema reload and actual browser/Edge Function requests still need staging checks;
SQL-level compatibility does not establish an end-to-end hosted deployment.

## Controlled cutover

1. Reconcile deployment history. The connected project reported **zero migration
   records** despite its existing schema. Do not replay `0001` onward or mark all
   old files applied without comparing their effects with the live catalog.
   Capture a reviewed schema baseline, including application changes to `auth`
   triggers and Storage policies, in an isolated checkout. Test that baseline
   recreates the current application schema. Record only verified history;
   `migration repair` changes history records, not the database schema.
2. Inventory deployed Edge Functions, browser/Electron versions, dashboard jobs,
   external admin tools and the Data API schema list. Confirm all generation writes
   use the four preserved RPCs; direct legacy-table upserts are not compatible.
   Run the exact proposed SQL on an isolated hosted test project and test the old
   allowance URL, report/Coach calls, retry/refund paths, anonymous denial, two-user
   isolation and report admin reads. Use test accounts and controlled test inputs.
3. Arrange a brief beta maintenance interval for AI generation. Pause new AI work
   at the service ingress and drain existing reservation/settlement SQL calls;
   simply hiding a browser button does not stop old clients. Wait for outstanding
   provider work to settle or explicitly account for reserved IDs. Do not clear
   ledgers or mass-refund requests to make the migration run. The table cutover
   cannot guarantee that an already executing old RPC body safely crosses DDL.
4. Run the read-only preflight and save its output privately. Compare schema,
   routine hashes/grants and counters with the approved evidence. Refresh the
   logical backup when any data has changed since the tested archive. Verify the
   new archive and rehearse it before proceeding. The cutover's in-transaction
   full-row parity check is additional protection, not a replacement for backup.
5. Apply only the reviewed migration to the confirmed NVZN project, recording its
   exact content and checksum. Until the baseline is reconciled, use a targeted
   migration operation rather than broad `db push`. Keep a single source of
   migration history; record the actual applied version and reconcile local files
   before enabling automated deployment. The transaction uses a 5-second lock
   timeout and 60-second statement timeout. On failure, leave it rolled back;
   investigate contention/schema drift rather than removing timeouts or using
   `CASCADE`. A successful migration deliberately cannot be applied twice.
6. Verify per-bucket row fingerprints and stored totals against preflight in UTC;
   validate 23 public base tables plus two private snapshots, owner RLS, grants,
   RPC outcomes, report-only admin totals, compatibility view reads and Data API
   schema refresh. Run Supabase security/performance/health advisors. Resume AI
   traffic after checks pass and watch failures/charges in the beta workload.

A logical database backup does not include Storage file contents, Edge Function
secrets or external broker/provider state. Stage 1 does not change these systems;
include their backups before the later media migration or destructive retirement.

## Rollback and later retirement

For a quota, permission or compatibility regression, pause AI ingress again and
drain SQL work. Verify no later schema changes depend on the new structure. Run
only the paired rollback file, then repeat the old RPC/read and access checks.
It copies the **current** canonical Coach state back, including new requests and
refunds, before restoring the original names and keys. It does not rename stale
snapshots over live data. A rollback also requires migration-history reconciliation
so the deployment system accurately reflects the restored schema.

No retirement script is included. After the compatibility window, obtain a fresh
verified backup and separately review removal of private snapshots and obsolete
public views. Keep canonical request ledgers: deleting retry keys can make an old
request charge again. Future ledger retention needs a defined retry horizon.

Primary guidance:
[Supabase migration workflow](https://supabase.com/docs/guides/deployment/database-migrations),
[CLI migration history](https://supabase.com/docs/reference/cli/introduction),
[PostgreSQL view security](https://www.postgresql.org/docs/17/sql-createview.html).
