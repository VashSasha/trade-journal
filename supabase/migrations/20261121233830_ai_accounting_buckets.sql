-- Phase 1: one counter and one request ledger, with separate report/Coach buckets.
-- Keeps current RPC signatures and old Coach read URLs. No user data is deleted.
-- Coach source tables are retained in a non-API archive schema for rollback.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local timezone = 'UTC';

lock table public.ai_usage, public.ai_requests,
    public.live_coach_ai_usage, public.live_coach_ai_requests in access exclusive mode;

do $$
begin
    if exists (select 1 from information_schema.columns
        where table_schema='public' and table_name in ('ai_usage','ai_requests') and column_name='bucket')
        or to_regclass('migration_archive.live_coach_ai_usage_v152') is not null
        or to_regclass('migration_archive.live_coach_ai_requests_v152') is not null then
        raise exception 'AI accounting transition is already applied or needs reconciliation';
    end if;
    if exists(select 1 from public.ai_usage where count < 0) then
        raise exception 'Negative report usage must be reconciled before migration';
    end if;
end $$;

create temporary table ai_accounting_cutover_check on commit drop as
select 'report_usage'::text as source,
    coalesce(jsonb_agg(to_jsonb(t) order by user_id,day),'[]'::jsonb) as rows
from public.ai_usage t
union all select 'report_requests',coalesce(jsonb_agg(to_jsonb(t) order by user_id,id),'[]'::jsonb) from public.ai_requests t
union all select 'coach_usage',coalesce(jsonb_agg(to_jsonb(t) order by user_id,day),'[]'::jsonb) from public.live_coach_ai_usage t
union all select 'coach_requests',coalesce(jsonb_agg(to_jsonb(t) order by user_id,id),'[]'::jsonb) from public.live_coach_ai_requests t;

alter table public.ai_usage add column bucket text not null default 'report'
    constraint ai_usage_bucket_check check(bucket in ('report','coach'));
alter table public.ai_usage add constraint ai_usage_nonnegative_check check(count >= 0);
alter table public.ai_usage drop constraint ai_usage_pkey;
alter table public.ai_usage add primary key(user_id,bucket,day);
alter table public.ai_requests add column bucket text not null default 'report'
    constraint ai_requests_bucket_check check(bucket in ('report','coach'));
alter table public.ai_requests drop constraint ai_requests_pkey;
alter table public.ai_requests add primary key(user_id,bucket,id);
drop index public.ai_requests_user_day;
create index ai_requests_user_day on public.ai_requests(user_id,bucket,day);

-- Counters are historical records: do not recompute them from incomplete ledgers.
insert into public.ai_usage(user_id,bucket,day,count)
select user_id,'coach',day,count from public.live_coach_ai_usage;
insert into public.ai_requests(user_id,bucket,id,day,created_at,status)
select user_id,'coach',id,day,created_at,status from public.live_coach_ai_requests;

do $$
begin
    if (select rows from ai_accounting_cutover_check where source='report_usage') is distinct from
        (select coalesce(jsonb_agg(to_jsonb(t)-'bucket' order by user_id,day),'[]'::jsonb) from public.ai_usage t where bucket='report')
    or (select rows from ai_accounting_cutover_check where source='coach_usage') is distinct from
        (select coalesce(jsonb_agg(to_jsonb(t)-'bucket' order by user_id,day),'[]'::jsonb) from public.ai_usage t where bucket='coach')
    or (select rows from ai_accounting_cutover_check where source='report_requests') is distinct from
        (select coalesce(jsonb_agg(to_jsonb(t)-'bucket' order by user_id,id),'[]'::jsonb) from public.ai_requests t where bucket='report')
    or (select rows from ai_accounting_cutover_check where source='coach_requests') is distinct from
        (select coalesce(jsonb_agg(to_jsonb(t)-'bucket' order by user_id,id),'[]'::jsonb) from public.ai_requests t where bucket='coach') then
        raise exception 'AI accounting parity check failed; migration cancelled';
    end if;
end $$;

create schema if not exists migration_archive;
revoke all on schema migration_archive from public,anon,authenticated,service_role;
alter table public.live_coach_ai_usage set schema migration_archive;
alter table migration_archive.live_coach_ai_usage rename to live_coach_ai_usage_v152;
alter table public.live_coach_ai_requests set schema migration_archive;
alter table migration_archive.live_coach_ai_requests rename to live_coach_ai_requests_v152;
revoke all on migration_archive.live_coach_ai_usage_v152,
    migration_archive.live_coach_ai_requests_v152 from public,anon,authenticated,service_role;
comment on schema migration_archive is 'Private migration rollback snapshots. Never expose through the Data API; retire only after a verified rollback window.';

drop policy "Users view own AI usage" on public.ai_usage;
create policy "Users view own AI usage" on public.ai_usage for select to authenticated
    using(user_id=(select auth.uid()));
revoke all on public.ai_usage,public.ai_requests from public,anon,authenticated;
grant select on public.ai_usage to authenticated;
grant all on public.ai_usage,public.ai_requests to service_role;

create view public.live_coach_ai_usage with(security_invoker=true) as
select user_id,day,count from public.ai_usage where bucket='coach';
create view public.live_coach_ai_requests with(security_invoker=true) as
select user_id,id,day,created_at,status from public.ai_requests where bucket='coach';
revoke all on public.live_coach_ai_usage,public.live_coach_ai_requests from public,anon,authenticated,service_role;
grant select on public.live_coach_ai_usage to authenticated,service_role;
grant select on public.live_coach_ai_requests to service_role;

-- Internal helpers use the service caller's existing table permissions. They do
-- not elevate privileges and are not exposed through the public Data API schema.
create schema if not exists ai_private;
revoke all on schema ai_private from public,anon,authenticated,service_role;
grant usage on schema ai_private to service_role;

-- Hardcoded policies are selected by trusted service-only wrappers, not by clients.
create function ai_private.reserve_ai_request_in_bucket(p_user_id uuid,p_request_id uuid,p_bucket text)
returns text language plpgsql security invoker set search_path='' as $$
declare
    v_day date := (now() at time zone 'UTC')::date;
    v_limit integer; v_attempts integer; v_window interval; v_lock bigint; v_count integer;
begin
    if p_bucket='report' then v_limit:=10; v_attempts:=30; v_window:=interval '2 minutes'; v_lock:=19;
    elsif p_bucket='coach' then v_limit:=30; v_attempts:=60; v_window:=interval '30 seconds'; v_lock:=26;
    else raise exception 'Invalid AI quota bucket'; end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,v_lock));
    if exists(select 1 from public.ai_requests where user_id=p_user_id and bucket=p_bucket and id=p_request_id) then return 'duplicate'; end if;
    if (select count(*) from public.ai_requests where user_id=p_user_id and bucket=p_bucket and day=v_day)>=v_attempts then return 'attempt_limit'; end if;
    if exists(select 1 from public.ai_requests where user_id=p_user_id and bucket=p_bucket and status='reserved' and created_at>now()-v_window) then return 'busy'; end if;
    insert into public.ai_usage(user_id,bucket,day,count) values(p_user_id,p_bucket,v_day,0)
        on conflict(user_id,bucket,day) do nothing;
    update public.ai_usage set count=count+1 where user_id=p_user_id and bucket=p_bucket and day=v_day and count<v_limit returning count into v_count;
    if not found then return 'daily_limit'; end if;
    insert into public.ai_requests(user_id,bucket,id,day) values(p_user_id,p_bucket,p_request_id,v_day);
    return 'reserved';
end $$;

create function ai_private.finish_ai_request_in_bucket(p_user_id uuid,p_request_id uuid,p_bucket text,p_success boolean)
returns void language plpgsql security invoker set search_path='' as $$
declare v_day date; v_lock bigint;
begin
    if p_success is null then raise exception 'Success is required'; end if;
    if p_bucket='report' then v_lock:=19;
    elsif p_bucket='coach' then v_lock:=26;
    else raise exception 'Invalid AI quota bucket'; end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,v_lock));
    update public.ai_requests set status=case when p_success then 'completed' else 'refunded' end
        where user_id=p_user_id and bucket=p_bucket and id=p_request_id and status='reserved' returning day into v_day;
    if found and not p_success then
        update public.ai_usage set count=greatest(0,count-1) where user_id=p_user_id and bucket=p_bucket and day=v_day;
    end if;
end $$;

create or replace function public.reserve_ai_request(p_user_id uuid,p_request_id uuid)
returns text language sql security invoker set search_path='' as $$
    select ai_private.reserve_ai_request_in_bucket(p_user_id,p_request_id,'report');
$$;
create or replace function public.reserve_live_coach_ai_request(p_user_id uuid,p_request_id uuid)
returns text language sql security invoker set search_path='' as $$
    select ai_private.reserve_ai_request_in_bucket(p_user_id,p_request_id,'coach');
$$;
create or replace function public.finish_ai_request(p_user_id uuid,p_request_id uuid,p_success boolean)
returns void language sql security invoker set search_path='' as $$
    select ai_private.finish_ai_request_in_bucket(p_user_id,p_request_id,'report',p_success);
$$;
create or replace function public.finish_live_coach_ai_request(p_user_id uuid,p_request_id uuid,p_success boolean)
returns void language sql security invoker set search_path='' as $$
    select ai_private.finish_ai_request_in_bucket(p_user_id,p_request_id,'coach',p_success);
$$;

-- Legacy service-only contract. Current AI generation uses reserve/finish.
create or replace function public.increment_ai_usage(p_user_id uuid)
returns integer language plpgsql security invoker set search_path='' as $$
declare v_count integer;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,19));
    insert into public.ai_usage(user_id,bucket,day,count) values(p_user_id,'report',(now() at time zone 'UTC')::date,1)
        on conflict(user_id,bucket,day) do update set count=public.ai_usage.count+1 returning count into v_count;
    return v_count;
end $$;

revoke all on function ai_private.reserve_ai_request_in_bucket(uuid,uuid,text),ai_private.finish_ai_request_in_bucket(uuid,uuid,text,boolean),
    public.reserve_ai_request(uuid,uuid),public.reserve_live_coach_ai_request(uuid,uuid),
    public.finish_ai_request(uuid,uuid,boolean),public.finish_live_coach_ai_request(uuid,uuid,boolean),public.increment_ai_usage(uuid)
    from public,anon,authenticated;
grant execute on function ai_private.reserve_ai_request_in_bucket(uuid,uuid,text),ai_private.finish_ai_request_in_bucket(uuid,uuid,text,boolean),
    public.reserve_ai_request(uuid,uuid),public.reserve_live_coach_ai_request(uuid,uuid),
    public.finish_ai_request(uuid,uuid,boolean),public.finish_live_coach_ai_request(uuid,uuid,boolean),public.increment_ai_usage(uuid)
    to service_role;

create or replace view public.ai_usage_admin with(security_invoker=true) as
with usage_by_user as (
    select user_id,
        coalesce(sum(count) filter(where day=(now() at time zone 'UTC')::date),0) as today_count,
        sum(count) as total_count,max(day) filter(where count>0) as last_usage_day
    from public.ai_usage where bucket='report' group by user_id
)
select coalesce(p.id,u.user_id) as user_id,p.email,p.display_name,
    coalesce(u.today_count,0) as today_count,coalesce(u.total_count,0) as total_count,u.last_usage_day
from public.profiles p full join usage_by_user u on u.user_id=p.id;
revoke all on public.ai_usage_admin from public,anon,authenticated;
grant select on public.ai_usage_admin to service_role;
comment on table public.ai_usage is 'Owner/day quota counters in independent report and Coach buckets. Historical counts are preserved, not reconstructed from request ledgers.';
comment on table public.ai_requests is 'Service-only retry and refund ledger. Request UUIDs and locks are independent per owner and quota bucket.';
comment on view public.live_coach_ai_usage is 'Read-only compatibility endpoint for existing Coach allowance clients. Uses canonical Coach counter rows and caller RLS.';
comment on view public.live_coach_ai_requests is 'Service-only read compatibility endpoint; reservation writes use the service-only RPCs.';
notify pgrst,'reload schema';
commit;
