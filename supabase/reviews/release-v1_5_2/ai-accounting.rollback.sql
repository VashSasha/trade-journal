-- Phase-1 rollback. Preserve post-cutover usage/requests; never restore stale snapshots.
-- Run only before later schema changes/retirement, during a controlled rollback.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local timezone = 'UTC';
lock table public.ai_usage, public.ai_requests,
    migration_archive.live_coach_ai_usage_v152,migration_archive.live_coach_ai_requests_v152 in access exclusive mode;

do $$ begin
    if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='ai_usage' and column_name='bucket') then
        raise exception 'Bucketed AI accounting is not active';
    end if;
end $$;

-- Archive rows are pre-cutover snapshots. Replace them with the current canonical
-- Coach state, including new requests and settled refunds since the migration.
delete from migration_archive.live_coach_ai_usage_v152;
delete from migration_archive.live_coach_ai_requests_v152;
insert into migration_archive.live_coach_ai_usage_v152(user_id,day,count)
select user_id,day,count from public.ai_usage where bucket='coach';
insert into migration_archive.live_coach_ai_requests_v152(user_id,id,day,created_at,status)
select user_id,id,day,created_at,status from public.ai_requests where bucket='coach';

do $$ begin
    if (select coalesce(jsonb_agg(to_jsonb(t) order by user_id,day),'[]'::jsonb) from migration_archive.live_coach_ai_usage_v152 t) is distinct from
        (select coalesce(jsonb_agg(to_jsonb(t)-'bucket' order by user_id,day),'[]'::jsonb) from public.ai_usage t where bucket='coach')
    or (select coalesce(jsonb_agg(to_jsonb(t) order by user_id,id),'[]'::jsonb) from migration_archive.live_coach_ai_requests_v152 t) is distinct from
        (select coalesce(jsonb_agg(to_jsonb(t)-'bucket' order by user_id,id),'[]'::jsonb) from public.ai_requests t where bucket='coach') then
        raise exception 'Rollback parity failed; no changes committed';
    end if;
end $$;

-- Compatibility views have no writable clients; stop safely if a new dependency
-- was introduced. No CASCADE. Restore the original table names in this transaction.
drop view public.live_coach_ai_usage;
drop view public.live_coach_ai_requests;
alter table migration_archive.live_coach_ai_usage_v152 rename to live_coach_ai_usage;
alter table migration_archive.live_coach_ai_usage set schema public;
alter table migration_archive.live_coach_ai_requests_v152 rename to live_coach_ai_requests;
alter table migration_archive.live_coach_ai_requests set schema public;
revoke all on public.live_coach_ai_usage,public.live_coach_ai_requests from public,anon,authenticated;
grant select on public.live_coach_ai_usage to authenticated;
grant all on public.live_coach_ai_usage,public.live_coach_ai_requests to service_role;

-- Preserve report rows in place; only the Coach copies have moved back.
delete from public.ai_usage where bucket='coach';
delete from public.ai_requests where bucket='coach';
create or replace view public.ai_usage_admin with(security_invoker=true) as
with usage_by_user as (
    select user_id,
        coalesce(sum(count) filter(where day=(now() at time zone 'UTC')::date),0) as today_count,
        sum(count) as total_count,max(day) filter(where count>0) as last_usage_day
    from public.ai_usage group by user_id
)
select coalesce(p.id,u.user_id) as user_id,p.email,p.display_name,
    coalesce(u.today_count,0) as today_count,coalesce(u.total_count,0) as total_count,u.last_usage_day
from public.profiles p full join usage_by_user u on u.user_id=p.id;
alter table public.ai_usage drop constraint ai_usage_pkey;
alter table public.ai_usage drop column bucket;
alter table public.ai_usage drop constraint ai_usage_nonnegative_check;
alter table public.ai_usage add primary key(user_id,day);
alter table public.ai_requests drop constraint ai_requests_pkey;
drop index public.ai_requests_user_day;
alter table public.ai_requests drop column bucket;
alter table public.ai_requests add primary key(user_id,id);
create index ai_requests_user_day on public.ai_requests(user_id,day);
drop policy "Users view own AI usage" on public.ai_usage;
create policy "Users view own AI usage" on public.ai_usage for select to authenticated using(user_id=auth.uid());
create or replace function public.increment_ai_usage(p_user_id uuid)
returns integer
language sql
set search_path = ''
as $$
    insert into public.ai_usage (user_id, day, count)
    values (p_user_id, current_date, 1)
    on conflict (user_id, day)
    do update set count = public.ai_usage.count + 1
    returning count;
$$;

create or replace function public.reserve_ai_request(p_user_id uuid, p_request_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_day date := (now() at time zone 'UTC')::date; v_status text; v_count integer;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 19));
    select status into v_status from public.ai_requests where user_id = p_user_id and id = p_request_id;
    if found then return 'duplicate'; end if;
    if (select count(*) from public.ai_requests where user_id = p_user_id and day = v_day) >= 30 then
        return 'attempt_limit';
    end if;
    if exists (select 1 from public.ai_requests where user_id = p_user_id and status = 'reserved'
        and created_at > now() - interval '2 minutes') then return 'busy'; end if;
    insert into public.ai_usage(user_id, day, count) values (p_user_id, v_day, 0)
        on conflict (user_id, day) do nothing;
    update public.ai_usage set count = count + 1
        where user_id = p_user_id and day = v_day and count < 10 returning count into v_count;
    if not found then return 'daily_limit'; end if;
    insert into public.ai_requests(user_id, id, day) values (p_user_id, p_request_id, v_day);
    return 'reserved';
end;
$$;

create or replace function public.finish_ai_request(p_user_id uuid, p_request_id uuid, p_success boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare v_day date;
begin
    if p_success is null then raise exception 'Success is required'; end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 19));
    update public.ai_requests set status = case when p_success then 'completed' else 'refunded' end
        where user_id = p_user_id and id = p_request_id and status = 'reserved' returning day into v_day;
    if found and not p_success then
        update public.ai_usage set count = greatest(0, count - 1) where user_id = p_user_id and day = v_day;
    end if;
end;
$$;

create or replace function public.reserve_live_coach_ai_request(p_user_id uuid, p_request_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_day date := (now() at time zone 'UTC')::date;
    v_status text;
    v_count integer;
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 26));
    select status into v_status
    from public.live_coach_ai_requests
    where user_id = p_user_id and id = p_request_id;
    if found then return 'duplicate'; end if;

    if (select count(*) from public.live_coach_ai_requests
        where user_id = p_user_id and day = v_day) >= 60 then
        return 'attempt_limit';
    end if;
    if exists (
        select 1 from public.live_coach_ai_requests
        where user_id = p_user_id and status = 'reserved'
          and created_at > now() - interval '30 seconds'
    ) then
        return 'busy';
    end if;

    insert into public.live_coach_ai_usage(user_id, day, count)
    values (p_user_id, v_day, 0)
    on conflict (user_id, day) do nothing;
    update public.live_coach_ai_usage
    set count = count + 1
    where user_id = p_user_id and day = v_day and count < 30
    returning count into v_count;
    if not found then return 'daily_limit'; end if;

    insert into public.live_coach_ai_requests(user_id, id, day)
    values (p_user_id, p_request_id, v_day);
    return 'reserved';
end;
$$;

create or replace function public.finish_live_coach_ai_request(
    p_user_id uuid,
    p_request_id uuid,
    p_success boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_day date;
begin
    if p_success is null then raise exception 'Success is required'; end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text, 26));
    update public.live_coach_ai_requests
    set status = case when p_success then 'completed' else 'refunded' end
    where user_id = p_user_id and id = p_request_id and status = 'reserved'
    returning day into v_day;
    if found and not p_success then
        update public.live_coach_ai_usage
        set count = greatest(0, count - 1)
        where user_id = p_user_id and day = v_day;
    end if;
end;
$$;

drop function ai_private.reserve_ai_request_in_bucket(uuid,uuid,text);
drop function ai_private.finish_ai_request_in_bucket(uuid,uuid,text,boolean);
revoke all on function public.reserve_ai_request(uuid,uuid),public.reserve_live_coach_ai_request(uuid,uuid),
    public.finish_ai_request(uuid,uuid,boolean),public.finish_live_coach_ai_request(uuid,uuid,boolean),public.increment_ai_usage(uuid)
    from public,anon,authenticated;
grant execute on function public.reserve_ai_request(uuid,uuid),public.reserve_live_coach_ai_request(uuid,uuid),
    public.finish_ai_request(uuid,uuid,boolean),public.finish_live_coach_ai_request(uuid,uuid,boolean),public.increment_ai_usage(uuid)
    to service_role;
revoke all on public.ai_usage_admin from public,anon,authenticated;
grant select on public.ai_usage_admin to service_role;
comment on table public.ai_usage is null;
comment on table public.ai_requests is 'Private AI attempt ledger. A started/partial response consumes quota; pre-output failures refund once. Stale reservations remain charged conservatively.';
notify pgrst,'reload schema';
commit;
