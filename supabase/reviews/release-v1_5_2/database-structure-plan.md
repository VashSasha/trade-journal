# ADR: Consolidate duplicated accounting and normalize broker metadata

**Status:** AI accounting implemented and locally rehearsed; production unchanged

**Date:** 2026-11-21  
**Decision owner:** NVZN application owner

## Recommendation

Keep the current product data domains. Consolidate the duplicated AI quota
implementation from four base tables to two, using an explicit quota bucket.
Normalize broker metadata after reconciling missing historical accounts. Retire
legacy fields only after their readers and writers have been migrated.

This would reduce public base tables from **25 to 23** after the AI migration.
No current base table is established as safe to drop outright: each has a current
application, SQL-function, integration or recovery responsibility. Similar names,
empty tables and shared columns are not sufficient evidence of redundancy.

The existing backup and scoped restore are recorded in [README.md](README.md).
Obtain a fresh backup at the eventual cutover if writes have occurred since it.
This proposal does not authorize deleting rows or dropping tables in production.
The concrete scripts, test evidence and phased beta cutover are in
[database-transition-runbook.md](database-transition-runbook.md).

## Evidence from the live database

The review used read-only catalogs, aggregates, advisor results, SQL function
definitions and repository references. No private record content is included.
Catalog text matching supports the dependency review but is not a complete
dependency graph for dynamic SQL or clients outside this repository.

- 25 public base tables, all with RLS enabled. `users_admin` and `ai_usage_admin`
  are views; they do not store duplicate copies of their result rows.
- Public table/index/TOAST footprint: 24,535,040 bytes, approximately 23.4 MiB.
  `journal_entries` accounts for about 63% and `trades` about 26%.
- Four AI accounting tables hold 50 report usage days, 37 Coach usage days,
  53 report requests and 481 Coach requests. Current counter totals are 129 and
  475 respectively. No request UUID currently overlaps across the two buckets,
  but the new primary key must still preserve independent bucket namespaces.
- 26 report-usage days differ from counts reconstructed from the available
  reserved/completed request ledger. Coach days currently reconcile. This is not
  evidence of corruption: earlier usage predates the reservation ledger. Preserve
  counters and ledgers independently instead of fabricating missing history.
- All 18 connection JSON documents repeat their scalar connection ID and contain
  an account array. Together they contain 35 embedded account records and only
  17,846 bytes of JSON. `trading_accounts` contains 187 records. The JSON list is
  therefore not a complete substitute for the permanent account table.
- 672 of 9,026 trades reference 11 owner/account pairs absent from
  `trading_accounts`; 26 trades reference missing connections. Existing history
  must be reconciled, not deleted to satisfy a new foreign key.
- Every current trade account ID is numeric text. Names match current account
  rows where those rows exist, but missing historical accounts still need the
  names captured on trades. All 9,026 rows have a name snapshot.
- `entry_time` and `exit_time` are currently null throughout trades, but the app
  still supports reading/writing separate times. Null population is not proof
  the fields are safe to drop from the application contract.
- Journal sections are distinct: 11 nonempty notes, 14 plans and 12 reviews;
  none of the nonempty plans/reviews equals the note content exactly. Six entries
  still have legacy avoided-news values. Preserve these until converted.
- Typed/voice context JSON totals only 18,451 bytes across 26 typed turns and
  38 voice messages. A new context-deduplication table would add complexity for
  little current storage benefit.

## Table decisions

| Current tables | Decision | Why |
| --- | --- | --- |
| `ai_usage`, `live_coach_ai_usage` | Consolidate into bucketed `ai_usage` | Same per-owner/day counter shape; keep report and Coach quotas separate. |
| `ai_requests`, `live_coach_ai_requests` | Consolidate into bucketed `ai_requests` | Same reservation/refund/idempotency lifecycle; preserve independent bucket/request identities. |
| `tradovate_connections`, `trading_accounts` | Keep both; normalize connection JSON | A connection and a permanent account have different lifetimes. Account history survives disconnecting. |
| `broker_sync_checkpoints` | Keep | Per-account sync coverage/progress, not account metadata or chat history. |
| `trades` | Keep | Trading ledger, manual annotations and historical financial values. |
| `journal_entries`, `journal_templates` | Keep separately | Authored daily content versus reusable templates; different identities and lifetimes. |
| `goals` | Keep | Structured goal definitions; calculated progress is already excluded from persisted rows. |
| `profiles`, `billing` | Keep separately | Application identity/access sources versus payment-provider reconciliation state. |
| `billing_operations` | Keep, even when empty | Cross-request lease locks serialize billing changes; successful operations release rows. |
| `billing_events` | Keep, even when empty | Payment webhook idempotency; later event replays must not be treated as new work. |
| `deleted_billing_customers` | Keep, even when empty | Tombstones for late payment events after account deletion; intentionally outlives the auth user. |
| `coach_conversations` | Keep | Parent identity/ownership and cascade boundary shared by typed and voice history. |
| `coach_chat_turns`, `coach_voice_messages` | Keep for this release | Structured paired exchanges and provider-observed individual messages have different keys, validation and interruption semantics. A future unified message model is possible but not a low-risk performance fix. |
| `live_coach_history` | Keep | Automatic observations and captured context, independent of manually opened conversations. |
| `ai_analyses` | Keep | Saved journal/report documents; not a duplicate of automatic observations or conversations. |
| `user_settings` | Keep | Ordinary portable preferences and journal/account defaults. |
| `ai_coaching_preferences` | Keep separate | Validated explicit consent; merging it into generally client-writable preferences could weaken the write boundary. |
| `dashboard_layouts` | Keep | Versioned per-page configurations, not the same lifecycle as ordinary settings. |
| `custom_alert_sounds` | Keep | Owner-private media metadata and validation; actual file contents live in Storage. |

## Target AI accounting structure

| Table | Primary key | Remaining data |
| --- | --- | --- |
| `ai_usage` | `(user_id, bucket, day)` | `count >= 0`, with bucket restricted to `report` or `coach` |
| `ai_requests` | `(user_id, bucket, id)` | `day`, `created_at`, and validated `status` |

The bucket is selected by trusted server code/RPCs, not arbitrary browser input.
Keep the existing report and Coach daily limits, attempt limits and busy windows.
These are currently 10/30 charged requests per UTC day, 30/60 attempts and
2-minute/30-second busy windows, respectively. Preserve the two lock namespaces
or use an explicitly equivalent owner-and-bucket lock.

Usage counters and request ledgers remain separate because they answer different
questions. Counters include legitimate historical usage without ledger records;
request rows provide concurrency control, replay protection and exactly-once
refunds. Replacing counters with `COUNT(*)` would change history and quotas.

Two counter categories are not a proposal to merge voice token accounting.
The voice Worker also has Durable Object session/token accounting outside these
Supabase tables. Leave its token budget and transcript-write boundary unchanged.

### Compatibility-preserving cutover

1. Inventory deployed functions, old browser clients and admin integrations in
   addition to the repository. Snapshot counts and hashes immediately before
   the migration. Test the migration against the restored copy first.
2. In a bounded, transactional cutover, lock the four accounting tables, add the
   bucket discriminator to the canonical tables and expand their primary keys.
   Preserve report rows as `report`; copy Coach rows as `coach`. Copy stored
   counters directly, including old usage days without ledger history.
3. Replace the four reserve/finish function implementations while keeping their
   existing names/signatures. They select the correct bucket, maintain atomic
   reservations/refunds, and keep service-role-only execution. Also update the
   legacy `increment_ai_usage` function, which still references the old counter
   key even though current Edge Function code uses reserve/finish.
4. Preserve the current client read of `live_coach_ai_usage` using an owner-filtered,
   `security_invoker` compatibility view over Coach rows, or ship its replacement
   reader before retiring the old name. PostgreSQL supports SQL upserts through
   simple updatable views, but the old `(user_id, day)` conflict target no longer
   matches the bucketed key. Keep reservation writes on canonical tables through
   explicitly updated RPCs instead of assuming legacy view upserts still work.
   A service-only legacy request view can preserve administrative reads if needed.
5. Update `ai_usage_admin` so its report totals remain report-only unless the UI
   intentionally introduces separate totals. Otherwise the consolidated table
   silently adds Coach usage to existing report metrics.
6. Verify exact per-bucket row/counter parity, then retain the old data under
   restricted rollback names during a compatibility window. Deny application
   writes to the retained copies. The implementation moves those two tables into
   a private archive schema: public base tables fall to 23, while total application
   base tables remain 25 until the snapshots are retired.
7. A rollback after new writes must split the canonical rows back by bucket,
   including reservations created after cutover. Renaming stale backup tables
   back into place would lose requests and break quota/retry accounting.
8. Remove retained source tables only after the rollback/compatibility window,
   a fresh backup and parity checks. Never use `DROP ... CASCADE` for cleanup.

Required tests: concurrent reservations; the same UUID in different buckets;
duplicate attempts; refund exactly once; failures/partial output; UTC rollover;
same-user concurrent tabs; old allowance reader; admin totals; anonymous and
cross-user isolation; source-to-target parity; and rollback after post-cutover writes.

## Broker metadata normalization

Treat `trading_accounts` as the canonical account store. Keep connection name,
auth mode, environment, non-secret username, lifecycle flags, creation/sync time
and active-selection state on `tradovate_connections`, with explicit types for
frequently queried fields. Credentials remain device/server secret state.

First reconcile the 11 missing historical account pairs. Preview candidate rows,
resolve account/connection/name conflicts and avoid inventing balances or active
status. Backfill proven metadata with idempotent inserts that cannot overwrite a
newer existing account. Preserve the 26 trades with missing connections; source
metadata may legitimately outlive a removed or legacy connection.

Then move all account readers/writers to the canonical account table. Old clients
still write the JSON account list, so use a bounded compatibility period before
stripping `data.accounts` or `data.id`. Prove parity at the owner/account level;
the 35 JSON records cannot simply replace all 187 stored account records.

Do not add a cascading account/connection delete relationship to trades. Historical
trades must survive lifecycle changes. Standardize account identifier types before
considering an owner-safe composite relationship.

## Earlier, lower-risk improvements

1. Apply the already locally tested RLS optimization as a separate reviewed change.
   It addresses the live advisor's 36 per-row auth evaluations without changing
   table layout. The proposal and rollback remain unapplied to production.
   Those files target the pre-consolidation schema: apply them before the AI
   migration or regenerate/test them afterwards for the new tables and views.
2. Measure query plans before removing overlapping indexes. The connection-owner
   index has 1,913 recorded scans and is only 16 KiB; its primary-key prefix can
   support owner lookups, but overlap alone does not prove a meaningful win.
   The non-unique billing customer index also overlaps its partial unique index;
   retain the unique customer constraint and verify null-lookup requirements.
3. Move embedded journal images to private Storage as a separately tested media
   migration. One entry contains embedded image data, and journal note HTML totals
   about 7.4 MB. This is a more substantial storage/payload opportunity than
   deleting several tiny operational tables. Upload and verify first; replace
   references only after access/restore checks, retaining old HTML for rollback.
4. Define request-ledger retention only after defining the maximum retry horizon.
   Deleting an idempotency key may permit an old request to run and charge again.
   Expired reservations and billing event/tombstone retention require explicit
   rules, not a blanket "delete old/empty tables" job.

## Trade-offs and acceptance gates

Keeping the current layout is lowest risk and costs little at this size. AI
consolidation reduces duplicated schema/RPC maintenance, but adds a bucket to
every key/query and requires a real online cutover strategy. A generic table for
all settings, messages, billing and usage would reduce table count while weakening
constraints and ownership boundaries; it is rejected.

Do not convert financial fields to generated columns or remove historical names
merely because current rows reconcile. Current net P&L matches gross minus fees,
but existing clients explicitly write those fields and historical broker values
must remain interpretable. Convert legacy time fields to canonical timestamps
only after auditing parsing/timezones and migrating manual-trade inputs.

Acceptance requires unchanged financial totals, preserved history, owner-safe
access, identical quota behavior, documented rollback including new writes,
and old-client compatibility. No claimed speed/storage improvement substitutes
for those checks. Production removal is a later, explicit cutover action.

## Primary guidance

- [Supabase JSON data](https://supabase.com/docs/guides/database/json): use relational
  tables for relational entities and JSONB for flexible document-shaped data.
- [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security): retain
  explicit tenant isolation and test authenticated/anonymous access after changes.
- [RLS advisor](https://supabase.com/docs/guides/database/database-linter?lint=0003_auth_rls_initplan).
- [PostgreSQL views](https://www.postgresql.org/docs/17/sql-createview.html): compatibility
  views need deliberate security semantics and are not drop-in upsert targets.
