-- Read-only pre-cutover evidence. Save privately; compare with the approved
-- backup/rehearsal. Run against the pre-migration schema, never as an upgrade.
begin read only;
set local statement_timeout='30s';
set local timezone='UTC';

do $$
begin
    if exists(select 1 from information_schema.columns where table_schema='public'
        and table_name in ('ai_usage','ai_requests') and column_name='bucket')
        or to_regclass('migration_archive.live_coach_ai_usage_v152') is not null
        or to_regclass('migration_archive.live_coach_ai_requests_v152') is not null then
        raise exception 'Not the expected pre-cutover schema; reconcile before proceeding';
    end if;
end $$;

-- Counts are not reconstructed from request rows. Hash every complete source row
-- to detect same-count edits; these are parity fingerprints, not backup files.
with usage_rows as (
select 'report_usage' as source,count(*) as rows,coalesce(sum(count),0) as charged_total,
    md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text) as row_hash
from public.ai_usage t
union all select 'coach_usage',count(*),coalesce(sum(count),0),
    md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text)
from public.live_coach_ai_usage t
), request_rows as (
select 'report_requests' as source,count(*) as rows,
    count(*) filter(where status='reserved') as reserved,
    count(*) filter(where status='completed') as completed,
    count(*) filter(where status='refunded') as refunded,
    md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text) as row_hash
from public.ai_requests t
union all select 'coach_requests',count(*),count(*) filter(where status='reserved'),
    count(*) filter(where status='completed'),count(*) filter(where status='refunded'),
    md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text)
from public.live_coach_ai_requests t
), routines as (

-- Review unexpected definition/grant changes before replacing an RPC. The
-- function definitions themselves are preserved by the full database archive.
select p.oid::regprocedure::text as routine,md5(pg_get_functiondef(p.oid)) as definition_hash,
    p.prosecdef as security_definer,
    has_function_privilege('anon',p.oid,'execute') as anon_can_execute,
    has_function_privilege('authenticated',p.oid,'execute') as signed_in_can_execute,
    has_function_privilege('service_role',p.oid,'execute') as service_can_execute
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.proname in ('reserve_ai_request','finish_ai_request',
    'reserve_live_coach_ai_request','finish_live_coach_ai_request','increment_ai_usage')
order by routine
), policies as (
select tablename,policyname,roles,cmd,qual,with_check from pg_policies
where schemaname='public' and tablename in
    ('ai_usage','ai_requests','live_coach_ai_usage','live_coach_ai_requests')
order by tablename,policyname
), constraints as (
select c.conrelid::regclass::text as relation,c.conname,pg_get_constraintdef(c.oid) as definition
from pg_constraint c where c.conrelid in
    ('public.ai_usage'::regclass,'public.ai_requests'::regclass,
    'public.live_coach_ai_usage'::regclass,'public.live_coach_ai_requests'::regclass)
order by relation,c.conname
)
select jsonb_build_object(
    'postgres_version',current_setting('server_version'),
    'public_base_tables',(select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'),
    'usage',(select jsonb_agg(to_jsonb(t) order by source) from usage_rows t),
    'requests',(select jsonb_agg(to_jsonb(t) order by source) from request_rows t),
    'routines',(select jsonb_agg(to_jsonb(t) order by routine) from routines t),
    'policies',(select coalesce(jsonb_agg(to_jsonb(t) order by tablename,policyname),'[]'::jsonb) from policies t),
    'constraints',(select jsonb_agg(to_jsonb(t) order by relation,conname) from constraints t)
) as preflight;
commit;
