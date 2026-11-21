"""Real PostgreSQL migration tests. Private disposable cluster; no network/production.

Run: PYTHONDONTWRITEBYTECODE=1 python3 scripts/test_ai_accounting_migration.py
"""
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / 'supabase/migrations/20261121233830_ai_accounting_buckets.sql'
DOWN = ROOT / 'supabase/reviews/release-v1_5_2/ai-accounting.rollback.sql'
A = '11111111-1111-4111-8111-111111111111'
B = '22222222-2222-4222-8222-222222222222'


class AccountingMigrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Keep Unix socket paths below PostgreSQL's platform limit.
        cls.temp = tempfile.TemporaryDirectory(prefix='nvzn-ai-migration-', dir='/private/tmp')
        cls.directory = Path(cls.temp.name)
        pg_config = shutil.which('pg_config')
        if not pg_config:
            cls.temp.cleanup()
            raise RuntimeError('Install PostgreSQL 17 server/client tools before running these tests.')
        cls.bin = Path(pg_config).parent
        cls.env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
        cls.env.update(PGHOST=str(cls.directory), PGPORT='55442', PGUSER='nvzn_migration_tester', PGDATABASE='postgres')
        cls.started = False
        cls.addClassCleanup(cls.cleanup)
        cls.run_pg('initdb', '-D', str(cls.directory/'cluster'), '--username=nvzn_migration_tester',
                   '--auth-local=trust', '--auth-host=reject', '--no-locale', '--encoding=UTF8')
        cls.run_pg('pg_ctl', '-D', str(cls.directory/'cluster'), '-l', str(cls.directory/'server.log'),
                   '-w', '-t', '20', '-o', f"-c listen_addresses='' -c unix_socket_directories='{cls.directory}' -c unix_socket_permissions=0700 -p 55442", 'start')
        cls.started = True
        cls.sql_base('create role anon; create role authenticated; create role service_role bypassrls;'
                     'create schema auth; create table auth.users(id uuid primary key);'
                     "create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;"
                     'grant usage on schema public,auth to anon,authenticated,service_role;'
                     'create table public.profiles(id uuid primary key references auth.users(id) on delete cascade,email text,display_name text);')
        for name in ('0004_ai_usage.sql', '0019_ai_request_reservations.sql'):
            cls.sql_base((ROOT/'supabase/migrations'/name).read_text())
        coach = (ROOT/'supabase/migrations/0026_live_coach_ai.sql').read_text().split('-- Extend the existing validated alert RPC')[0]
        cls.sql_base(coach + '\ncommit;')
        cls.sql_base((ROOT/'supabase/migrations/0039_ai_usage_admin_summary.sql').read_text())
        cls.sql_base('grant select on public.profiles to service_role;'
                     'grant select on public.ai_usage to authenticated; grant all on public.ai_usage to service_role;'
                     f"insert into auth.users values('{A}'),('{B}');"
                     f"insert into public.profiles(id) values('{A}'),('{B}');"
                     f"insert into public.ai_usage values('{A}','2000-01-01',7);"
                     f"insert into public.live_coach_ai_usage values('{A}','2000-01-01',3),('{B}','2000-01-01',2);")

    @classmethod
    def run_pg(cls, tool, *args, env=None, check=True):
        result = subprocess.run([str(cls.bin/tool), *args], env=env or cls.env,
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
        if check and result.returncode:
            raise AssertionError(tool + ' failed: ' + result.stderr[-6000:])
        return result

    @classmethod
    def sql_base(cls, query):
        return cls.run_pg('psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', query).stdout.strip()

    @classmethod
    def cleanup(cls):
        if cls.started:
            cls.run_pg('pg_ctl', '-D', str(cls.directory/'cluster'), '-m', 'fast', '-w', '-t', '20', 'stop')
        cls.temp.cleanup()

    def setUp(self):
        self.name = 'accounting_' + uuid.uuid4().hex
        self.run_pg('createdb', '--template=postgres', self.name)
        self.current_env = {**self.env, 'PGDATABASE': self.name}
        self.addCleanup(lambda: self.run_pg('dropdb', self.name))
        self.sql(UP.read_text())

    def sql(self, query, fail=False):
        result = self.run_pg('psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', query,
                             env=self.current_env, check=not fail)
        if fail:
            self.assertNotEqual(result.returncode, 0)
            return result.stderr
        return result.stdout.strip()

    def scalar(self, query):
        return self.sql(query).splitlines()[-1]

    def reserve(self, bucket='report', request=None, owner=A):
        request = request or str(uuid.uuid4())
        fn = 'reserve_ai_request' if bucket == 'report' else 'reserve_live_coach_ai_request'
        return self.scalar(f"set role service_role; select public.{fn}('{owner}','{request}');")

    def finish(self, request, success, bucket='report', owner=A):
        fn = 'finish_ai_request' if bucket == 'report' else 'finish_live_coach_ai_request'
        self.sql(f"set role service_role; select public.{fn}('{owner}','{request}',{str(success).lower()});")

    def count_today(self, bucket='report', owner=A):
        return int(self.scalar(f"select coalesce((select count from public.ai_usage where user_id='{owner}' and bucket='{bucket}' and day=(now() at time zone 'UTC')::date),0);"))

    def test_preserves_historical_counters_without_reconstructing_ledger(self):
        self.assertEqual(self.scalar(f"select count from public.ai_usage where user_id='{A}' and bucket='report' and day='2000-01-01'"), '7')
        self.assertEqual(self.scalar('select count(*) from public.ai_requests'), '0')
        self.assertEqual(self.scalar('select count(*) from public.ai_usage'), '3')
        self.assertEqual(self.scalar("select relkind from pg_class where oid='public.live_coach_ai_usage'::regclass"), 'v')
        self.assertEqual(self.scalar('select count(*) from migration_archive.live_coach_ai_usage_v152'), '2')

    def test_current_coach_read_endpoint_is_owner_scoped_read_only_and_anon_denied(self):
        rows = self.sql(f"set role authenticated; select set_config('request.jwt.claim.sub','{A}',false); select jsonb_agg(jsonb_build_object('user_id',user_id,'count',count)) from public.live_coach_ai_usage;").splitlines()[-1]
        self.assertEqual(json.loads(rows), [{'user_id': A, 'count': 3}])
        self.assertIn('permission denied', self.sql('set role anon; select * from public.live_coach_ai_usage;', fail=True))
        self.assertIn('permission denied', self.sql(f"set role authenticated; update public.ai_usage set count=999 where user_id='{A}';", fail=True))
        self.assertIn('permission denied', self.sql('set role service_role; delete from migration_archive.live_coach_ai_usage_v152;', fail=True))

    def test_clients_cannot_invoke_reservation_or_bucket_helpers_for_other_users(self):
        for role in ('anon', 'authenticated'):
            for function in (f"public.reserve_ai_request('{B}',gen_random_uuid())", f"ai_private.reserve_ai_request_in_bucket('{B}',gen_random_uuid(),'coach')",
                             f"ai_private.finish_ai_request_in_bucket('{B}',gen_random_uuid(),'coach',false)", f"public.increment_ai_usage('{B}')"):
                self.assertIn('permission denied', self.sql(f'set role {role}; select {function};', fail=True))
        self.assertIn('Invalid AI quota bucket', self.sql(f"set role service_role; select ai_private.reserve_ai_request_in_bucket('{A}',gen_random_uuid(),'other');", fail=True))
        self.assertEqual(self.scalar("select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='ai_private' and p.prosecdef"), '0')

    def test_legacy_coach_view_does_not_grant_client_writes(self):
        self.assertIn('permission denied', self.sql(f"set role authenticated; insert into public.live_coach_ai_usage(user_id,day,count) values('{A}',current_date,999);", fail=True))
        self.assertIn('permission denied', self.sql(f"set role service_role; update public.live_coach_ai_usage set count=999;", fail=True))

    def test_owner_deletion_cascades_to_canonical_and_archived_rows(self):
        self.reserve(request=str(uuid.uuid4())); self.reserve('coach',str(uuid.uuid4()))
        self.sql(f"delete from auth.users where id='{A}';")
        for table in ('public.ai_usage','public.ai_requests','migration_archive.live_coach_ai_usage_v152','migration_archive.live_coach_ai_requests_v152'):
            self.assertEqual(self.scalar(f"select count(*) from {table} where user_id='{A}'"), '0')
        self.assertEqual(self.scalar(f"select count(*) from public.ai_usage where user_id='{B}'"), '1')

    def test_same_request_uuid_is_independent_per_bucket_and_refunds_once(self):
        request = str(uuid.uuid4())
        self.assertEqual(self.reserve(request=request), 'reserved')
        self.assertEqual(self.reserve('coach', request), 'reserved')
        self.assertEqual(self.reserve(request=request), 'duplicate')
        self.finish(request, False); self.finish(request, False)
        self.assertEqual(self.count_today(), 0); self.assertEqual(self.count_today('coach'), 1)
        self.finish(request, True, 'coach'); self.finish(request, False, 'coach')
        self.assertEqual(self.count_today('coach'), 1)
        self.assertEqual(self.scalar(f"select status from public.ai_requests where bucket='coach' and id='{request}'"), 'completed')

    def test_daily_limits_and_attempt_caps_remain_separate(self):
        for bucket, limit, attempts in [('report',10,30),('coach',30,60)]:
            self.sql(f"insert into public.ai_usage(user_id,bucket,day,count) values('{A}','{bucket}',(now() at time zone 'UTC')::date,{limit-1});")
            request = str(uuid.uuid4()); self.assertEqual(self.reserve(bucket, request), 'reserved'); self.finish(request, True, bucket)
            self.assertEqual(self.reserve(bucket), 'daily_limit'); self.assertEqual(self.count_today(bucket), limit)
            self.sql(f"insert into public.ai_requests(user_id,bucket,id,day,status) select '{B}','{bucket}',gen_random_uuid(),(now() at time zone 'UTC')::date,'refunded' from generate_series(1,{attempts});")
            self.assertEqual(self.reserve(bucket, owner=B), 'attempt_limit'); self.assertEqual(self.count_today(bucket,B), 0)

    def test_busy_windows_and_duplicate_keys_do_not_expire_with_the_window(self):
        request = str(uuid.uuid4()); self.assertEqual(self.reserve(request=request), 'reserved')
        self.assertEqual(self.reserve(), 'busy')
        self.sql(f"update public.ai_requests set created_at=now()-interval '3 minutes' where id='{request}';")
        self.assertEqual(self.reserve(request=request), 'duplicate')
        self.assertEqual(self.reserve(), 'reserved')
        coach = str(uuid.uuid4()); self.assertEqual(self.reserve('coach',coach), 'reserved')
        self.sql(f"update public.ai_requests set created_at=now()-interval '31 seconds' where id='{coach}';")
        self.assertEqual(self.reserve('coach'), 'reserved')

    def test_settlement_uses_original_utc_day_and_rejects_null_success(self):
        request = str(uuid.uuid4())
        self.sql(f"insert into public.ai_usage(user_id,bucket,day,count) values('{A}','coach',(now() at time zone 'UTC')::date-1,1);"
                 f"insert into public.ai_requests(user_id,bucket,id,day) values('{A}','coach','{request}',(now() at time zone 'UTC')::date-1);")
        self.finish(request, False, 'coach')
        self.assertEqual(self.scalar(f"select count from public.ai_usage where user_id='{A}' and bucket='coach' and day=(now() at time zone 'UTC')::date-1"), '0')
        self.assertIn('Success is required', self.sql(f"set role service_role; select public.finish_ai_request('{A}',gen_random_uuid(),null);", fail=True))
        self.sql(f"set timezone='Pacific/Auckland'; set role service_role; select public.reserve_ai_request('{B}',gen_random_uuid());")
        self.assertEqual(self.count_today(owner=B), 1)

    def test_concurrent_tabs_share_atomic_reservations_and_do_not_double_charge(self):
        request = str(uuid.uuid4())
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as executor:
            results = list(executor.map(lambda _: self.reserve(request=request), range(6)))
        self.assertEqual(results.count('reserved'), 1); self.assertEqual(results.count('duplicate'), 5)
        self.assertEqual(self.count_today(), 1)
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as executor:
            results = list(executor.map(lambda _: self.reserve('coach'), range(6)))
        self.assertEqual(results.count('reserved'), 1); self.assertEqual(results.count('busy'), 5)
        self.assertEqual(self.count_today('coach'), 1)

    def test_admin_summary_and_legacy_increment_do_not_mix_coach_and_reports(self):
        self.sql(f"set role service_role; select public.increment_ai_usage('{A}');")
        coach = str(uuid.uuid4()); self.assertEqual(self.reserve('coach',coach), 'reserved')
        self.assertEqual(self.scalar(f"set role service_role; select total_count from public.ai_usage_admin where user_id='{A}'"), '8')
        self.assertEqual(self.count_today(), 1); self.assertEqual(self.count_today('coach'), 1)
        self.assertIn('permission denied', self.sql('set role authenticated; select * from public.ai_usage_admin;', fail=True))

    def test_rollback_preserves_new_writes_and_supports_a_second_cutover(self):
        request = str(uuid.uuid4())
        self.reserve(request=request); self.reserve('coach',request); self.finish(request,False,'coach')
        report = json.loads(self.scalar("select jsonb_agg(to_jsonb(t)-'bucket' order by user_id,day) from public.ai_usage t where bucket='report'"))
        coach = json.loads(self.scalar("select jsonb_agg(to_jsonb(t)-'bucket' order by user_id,day) from public.ai_usage t where bucket='coach'"))
        self.sql(DOWN.read_text())
        self.assertEqual(json.loads(self.scalar('select jsonb_agg(to_jsonb(t) order by user_id,day) from public.ai_usage t')), report)
        self.assertEqual(json.loads(self.scalar('select jsonb_agg(to_jsonb(t) order by user_id,day) from public.live_coach_ai_usage t')), coach)
        self.assertEqual(self.scalar(f"set role service_role; select public.reserve_ai_request('{A}','{request}')"), 'duplicate')
        self.assertEqual(self.scalar(f"set role service_role; select public.reserve_live_coach_ai_request('{A}','{request}')"), 'duplicate')
        self.sql(UP.read_text())
        self.assertEqual(self.count_today(), 1); self.assertEqual(self.count_today('coach'), 0)
        self.assertEqual(self.scalar(f"select status from public.ai_requests where bucket='coach' and id='{request}'"), 'refunded')

    def test_second_migration_attempt_fails_atomically_without_changing_data(self):
        before = self.scalar('select jsonb_agg(to_jsonb(t) order by user_id,bucket,day) from public.ai_usage t')
        self.sql(UP.read_text(), fail=True)
        after = self.scalar('select jsonb_agg(to_jsonb(t) order by user_id,bucket,day) from public.ai_usage t')
        self.assertEqual(before, after)

    def test_invalid_old_counter_aborts_the_entire_cutover(self):
        self.sql(DOWN.read_text())
        self.sql(f"update public.ai_usage set count=-1 where user_id='{A}';")
        self.assertIn('Negative report usage', self.sql(UP.read_text(),fail=True))
        self.assertEqual(self.scalar("select count(*) from information_schema.columns where table_schema='public' and table_name='ai_usage' and column_name='bucket'"), '0')
        self.assertEqual(self.scalar(f"select count from public.ai_usage where user_id='{A}'"), '-1')

    def test_busy_database_aborts_cutover_at_lock_timeout_without_partial_changes(self):
        self.sql(DOWN.read_text())
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
            holder = executor.submit(self.sql, 'begin; lock table public.ai_usage in exclusive mode; select pg_sleep(6); commit;')
            deadline=time.monotonic()+3
            while self.scalar("select count(*) from pg_locks where relation='public.ai_usage'::regclass and mode='ExclusiveLock' and granted")!='1':
                if time.monotonic()>deadline:
                    self.fail('Test lock was not acquired')
                time.sleep(0.02)
            self.assertIn('lock timeout', self.sql(UP.read_text(),fail=True))
            holder.result()
        self.assertEqual(self.scalar("select count(*) from information_schema.columns where table_schema='public' and table_name='ai_usage' and column_name='bucket'"), '0')
        self.assertEqual(self.scalar("select relkind from pg_class where oid='public.live_coach_ai_usage'::regclass"), 'r')
        self.sql(UP.read_text())


if __name__ == '__main__':
    unittest.main(verbosity=2)
