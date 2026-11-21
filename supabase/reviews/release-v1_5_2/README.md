# Release v1_5_2 database review

Reviewed the connected NVZN production project (`elbcjsewyqptrckdydha`) on
2026-11-21 using read-only schema, aggregate-data, statistics and advisor queries.
**No database changes, deployments, backups or restores were performed.**

## Backup gate: NOT YET SATISFIED

The connected Supabase tools can inspect the database but do not expose backup
creation/listing. The dashboard browser requires sign-in. A successful backup
timestamp, location and restore test have **not** been verified. Do not promote or
execute the SQL proposals until this gate is satisfied.

The owner confirmed this project uses the Free plan without platform backups.
PostgreSQL 17 backup clients are now installed and their versions verified. The
local runner can create an independent export without Docker or a plan upgrade:

```sh
python3 scripts/backup-supabase.py
```

Run this in your own Terminal. It prompts for the database password with echo
disabled; no password is placed in command arguments or saved files. Desktop
automation cannot open Terminal, so the owner must start this command. It uses
the saved project's session-pooler address, verifies the TLS certificate, and sets
connections read-only. Output defaults to `~/.nvzn-backups/` outside the repository
with private directory/file permissions.

The runner exports a consistent full-database custom archive and a separate roles
export without role passwords. It reads/decompresses the entire archive, lists
its contents and records SHA-256 checksums. A failed command leaves only partial
output and no successful manifest. Unit tests cover read-only/TLS settings,
credential handling, corruption detection, failure handling and repository-path
rejection. The runner has **not yet been run with production credentials**.

An archive that passes those checks is still marked `restore_tested: false`.
Restoring Supabase's managed schemas/extensions requires a compatible isolated
environment; archive readability alone does not satisfy the restore-test gate.
Homebrew installed working backup binaries, but its background-service setup
failed; no PostgreSQL service was started. Do not assume a local Supabase restore
environment is available. Storage file contents and project secrets/configuration
remain separate backup tasks.

The first two manual export attempts failed before export at TLS verification:
the macOS CA bundle does not include Supabase's private database CA. The runner
now bundles the public root downloaded over HTTPS from the official dashboard's
configured source, validates its SHA-256 fingerprint, and keeps `verify-full`
enabled. A credential-free live PostgreSQL connection passed TLS verification
and reached the expected `no password supplied` authentication error. No password
was sent in that test. A `psql` preflight now exposes the underlying connection
error instead of only pg_dumpall's generic initial-connection failure.
Backup success and restore verification remain unconfirmed until the owner retries.

1. In [Database > Backups](https://supabase.com/dashboard/project/elbcjsewyqptrckdydha/database/backups/scheduled),
   verify the latest successful backup and record its UTC timestamp and recovery
   window. Do not assume the project tier includes backups.
2. Take a fresh logical backup before data/column cleanup. From a private directory
   outside this repository, use the official Supabase CLI procedure:

   ```sh
   umask 077
   supabase db dump --db-url "$NVZN_DB_URL" -f roles.sql --role-only
   supabase db dump --db-url "$NVZN_DB_URL" -f schema.sql
   supabase db dump --db-url "$NVZN_DB_URL" -f data.sql --use-copy --data-only
   shasum -a 256 roles.sql schema.sql data.sql > SHA256SUMS
   ```

   Supply the database connection privately; never commit it or the dumps.
   Verify each command succeeds, keep an encrypted off-device copy, and record
   row counts. The CLI requires Docker. Separate commands are not one shared
   transaction snapshot: pause app writes for a coordinated logical export before
   any destructive cleanup, or use a verified consistent platform recovery point.
3. Restore to an isolated, non-production Supabase environment following the
   [official backup/restore guide](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore).
   Verify auth users, application row counts, functions, grants, triggers, RLS and
   account isolation. Never test a restore against production.
4. Back up private Storage objects separately before touching attachments.
   Database backups contain object metadata, not the actual files. Account for
   Edge Function source/secrets and OAuth configuration separately.
5. Record the evidence here or in the private release checklist: backup time,
   protected location, checksums, restore-test environment/result and operator.
   Only then schedule a migration. Do not put backup contents in this repository.

References: [Supabase backups](https://supabase.com/docs/guides/platform/backups),
[CLI export procedure](https://supabase.com/docs/guides/self-hosting/restore-from-platform).

## Findings and safe actions

| Finding | Evidence | Action |
| --- | --- | --- |
| Repeated account writes | `pg_stat_statements` recorded 26,098 trading-account insert/upsert calls and 1,966 reads for the authenticated role. This is cumulative since statistics reset, not a seven-day rate or a count of proven duplicates. | Local app skips unchanged metadata. Identical balance updates refresh the UI/cache immediately and enqueue a freshness heartbeat at most once per minute; changed balances still enqueue immediately. |
| Repeated settings reads | Startup settings and alert/onboarding services queried the same owner row independently. | Local app shares in-flight reads with explicit columns. Reads after completion or a successful write fetch afresh. |
| RLS per-row auth evaluation | Performance advisor found 36 policies using bare `auth.uid()`. | Review `policy-optimization.sql` and paired rollback. It only wraps the existing owner checks with a scalar subquery; roles, commands and access conditions remain unchanged. Validate with two users and anon on staging before applying. |
| Signup trigger executable by clients | `handle_new_user()` is SECURITY DEFINER and executable by PUBLIC, anon and authenticated. | The proposal revokes direct client execution. The signup trigger remains installed and should work; explicitly test signup on staging. This finding does not establish that arbitrary callers can bypass Postgres trigger restrictions. |
| Duplicate connection ID and account list | All 18 connection JSON documents repeat `connection_id` as `data.id`; all contain `accounts` and 17 arrays are nonempty. | Candidate for a future versioned expand/contract migration. First migrate readers, reconcile account metadata against `trading_accounts`, retain old-browser compatibility and verify parity. Do not strip the JSON now. |
| Legacy journal field still used | 6 of 35 entries have a nonempty `avoided_news_events` value. | Keep it. Define and test a lossless conversion before dropping it; old clients still read/write it. |
| Large journal HTML | 35 entries contain 7,416,888 bytes in `content`; one entry contains embedded image data. Total table/index/TOAST footprint was about 15.5 MB. | Separate future project: upload image data into owner-private Storage, verify checksums/access and replace references transactionally. Preserve the original HTML until restore/parity checks pass. No content was downloaded or altered in this review. |
| Repeated names and calculated fields on trades | Trade rows carry account names, gross/net P&L, fees and timestamps. | Keep historical snapshots and broker-reported financial values. They are not safely removable merely because similar account data or derivable-looking values exist elsewhere. |
| Repeated plan columns | Profile has billing, Discord, admin override and cached effective plan. | Keep these distinct sources; access resolution also checks expiry/identity. Do not merge them into a client-writable plan field. |
| Repeated user IDs in child tables | Composite owner keys/FKs on private data. All 25 public base tables have RLS enabled. | Keep them; they support tenant isolation, ownership constraints and indexes. |
| Request ledger vs daily usage tables | AI/report/voice calls use retry ledgers separate from quota counters. | Keep both. They prevent retry charges and track reservation/refund state. Do not delete ledger rows until retention/idempotency windows are defined. |

## Index and advisor review

- `tradovate_connections_user_idx(user_id)` overlaps the leading owner key in
  `tradovate_connections_pkey(user_id,connection_id)`. It is a candidate for removal
  after backup, query-plan and index-usage comparison. No index was removed.
- The extra `trading_accounts_user_idx` mentioned in old migration files is already
  absent in production. Do not infer live schema from old migrations alone.
- `billing_stripe_customer_id_idx` overlaps a partial unique customer index for
  non-null lookups. Keep it pending query-plan checks; the table is tiny.
- The advisor flags two unused indexes. Being unused since a statistics reset is
  insufficient grounds to remove financial deduplication or day-query indexes.
- The health advisor returned no findings. Security info notices for the five
  service-only ledger tables without client policies are intentional fail-closed
  access, not a reason to add broad policies.
- `get_my_entitlements()` and `set_my_ai_coaching_mode()` intentionally expose
  owner-scoped SECURITY DEFINER RPCs. Do not revoke their required signed-in access.
- Leaked-password protection is disabled. Review the Auth setting separately;
  no auth configuration was changed.

Advisor references:
[RLS init plan](https://supabase.com/docs/guides/database/database-linter?lint=0003_auth_rls_initplan),
[function exposure](https://supabase.com/docs/guides/database/database-linter?lint=0028_anon_security_definer_function_executable),
[unused indexes](https://supabase.com/docs/guides/database/database-linter?lint=0005_unused_index),
[password protection](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection).

## Application verification and limits

The release adds tests for shared reads, failures/retries, local edits and session
changes; unchanged metadata and balance heartbeats; saved-answer recovery,
duplicate history reads, invalid dates, newest-first voice history with earlier
pages, and keyboard/IME behavior. The existing owner-bound durable outbox remains
responsible for writes and retrying offline changes.

Saved text conversations are capped at 100 turns on the server; all 100 remain
readable. Voice transcripts previously loaded only the oldest 200 messages.
The app now loads the latest 200 and offers stable-key pagination for earlier
messages without AI generation. Text AI responses remain buffered structured
answers; this release does not introduce streaming generation or change models.

Auth/entitlement reads, calendar refreshes, AI preferences and saved-chat menus
already have freshness/in-flight guards. OPTIONS requests in logs are CORS
preflights, not duplicate paid AI calls. Do not cache mutations, skip JWT checks,
or globally memoize AI generation to reduce request counts.

Local tests do not prove reduced production traffic or successful paid-provider
responses. Measure request counts after deployment under comparable activity.
No live AI requests, broker orders or production data writes were used to test.

Verification: `npm test -- --watch=false` passed all 104 test files and 832 tests
(7 existing TODO tests) on 2026-11-21. `git diff --check` passed. No production
build or deployment was run.

## Promoting the SQL proposal

The SQL files are deliberately outside `supabase/migrations/`, so `db push` cannot
apply them accidentally. They were prepared from the actual policies/grants, but
have **not** been executed or integration-tested in a database.

After the backup gate and staging tests pass, compare the current policies with
the captured expressions, promote the reviewed script to the next migration
number, and apply it transactionally with the included short lock timeout. Compare
row counts, two-user isolation, signup, entitlements and advisors afterwards.
For a policy regression, run the paired rollback after verifying no intervening
policy changes. It restores the captured expressions and signup function grants.
Data restore is a separate incident action, not the default rollback for this
non-data migration.
