-- Private invite list, encrypted provider credentials, and a per-owner operation lease.
-- No broker password or plaintext userSecret lives in this table.
create table public.robinhood_beta_members (
    user_id uuid primary key references auth.users (id) on delete cascade,
    invited boolean not null default true,
    created_at timestamptz not null default now(),
    -- Claim this client ID before registration. A claim without a secret may be an interrupted registration.
    provider_client_id text check (length(provider_client_id) between 1 and 128),
    sealed_secret text,
    -- Keep the broker namespace after unlink so a recreated link can't duplicate old history.
    import_connection_id uuid,
    disconnect_connection_id uuid,
    disconnect_queued boolean not null default false check (not disconnect_queued or disconnect_connection_id is not null),
    erasure_pending boolean not null default false,
    erasure_queued boolean not null default false check (not erasure_queued or erasure_pending),
    operation_token uuid,
    operation_expires_at timestamptz,
    constraint robinhood_beta_secret_requires_client check (
        sealed_secret is null or (length(sealed_secret) between 1 and 2048 and provider_client_id is not null)
    ),
    constraint robinhood_beta_complete_lease check ((operation_token is null) = (operation_expires_at is null))
);

alter table public.robinhood_beta_members enable row level security;
revoke all on public.robinhood_beta_members from public, anon, authenticated, service_role;
grant select on public.robinhood_beta_members to service_role;
grant update (provider_client_id, sealed_secret, import_connection_id, disconnect_connection_id, disconnect_queued,
    erasure_pending, erasure_queued, operation_token, operation_expires_at) on public.robinhood_beta_members to service_role;

-- One lease for registration, import, disconnect and account erasure; provider calls never run in a DB transaction.
create function public.acquire_robinhood_beta_member(p_user_id uuid, p_token uuid, p_for_erasure boolean)
returns setof public.robinhood_beta_members
language sql
security invoker
set search_path = ''
as $$
    update public.robinhood_beta_members as member
    set operation_token = p_token, operation_expires_at = clock_timestamp() + interval '10 minutes'
    where p_token is not null and member.user_id = p_user_id
      and (p_for_erasure or (member.invited and not member.erasure_pending))
      and (member.operation_expires_at is null or member.operation_expires_at <= clock_timestamp())
    returning member.*;
$$;

revoke all on function public.acquire_robinhood_beta_member(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.acquire_robinhood_beta_member(uuid, uuid, boolean) to service_role;
