-- Read-only broker data staging. No change to Tradovate connections, trades or client access.
create table public.broker_import_accounts (
    user_id uuid not null references auth.users (id) on delete cascade,
    id uuid not null default gen_random_uuid(),
    provider text not null check (provider = 'snaptrade'),
    broker text not null check (broker in ('robinhood', 'schwab', 'webull', 'fidelity', 'ibkr', 'chase', 'etrade', 'wells-fargo')),
    provider_account_id uuid not null,
    created_at timestamptz not null default now(),
    primary key (user_id, id),
    unique (user_id, provider, provider_account_id)
);

create table public.broker_option_transactions (
    user_id uuid not null,
    account_id uuid not null,
    provider_transaction_id text not null check (length(btrim(provider_transaction_id)) between 1 and 256),
    activity_type text not null check (activity_type ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    transaction_date date not null check (isfinite(transaction_date)),
    transaction_at timestamptz check ((transaction_at at time zone 'UTC')::date = transaction_date),
    instrument_id uuid not null,
    contract_symbol text not null check (length(btrim(contract_symbol)) between 1 and 96),
    underlying_symbol text check (length(btrim(underlying_symbol)) between 1 and 96),
    option_type text not null check (option_type in ('CALL', 'PUT')),
    expiration_date date not null check (isfinite(expiration_date)),
    strike_price numeric not null check (strike_price >= 0 and strike_price < 'Infinity'::numeric),
    multiplier numeric check (multiplier > 0 and multiplier < 'Infinity'::numeric),
    units numeric not null,
    price_per_share numeric,
    amount numeric not null,
    recorded_fee numeric,
    currency text check (currency ~ '^[A-Z]{3}$'),
    fx_rate numeric check (fx_rate > 0 and fx_rate < 'Infinity'::numeric),
    imported_at timestamptz not null default now(),
    primary key (user_id, account_id, provider_transaction_id),
    foreign key (user_id, account_id) references public.broker_import_accounts (user_id, id) on delete cascade
);

create index broker_option_transactions_account_date_idx
    on public.broker_option_transactions (user_id, account_id, transaction_date desc, provider_transaction_id);

alter table public.broker_import_accounts enable row level security;
alter table public.broker_option_transactions enable row level security;

revoke all on public.broker_import_accounts, public.broker_option_transactions from public, anon, authenticated, service_role;
grant select, insert on public.broker_import_accounts, public.broker_option_transactions to service_role;

-- Only an authenticated server integration that verified provider account ownership may call this.
-- Windows are atomic. Exact replays are no-ops; corrected transactions require reconciliation.
create function public.stage_broker_option_transactions(
    p_user_id uuid,
    p_provider text,
    p_broker text,
    p_provider_account_id uuid,
    p_events jsonb
)
returns table (account_id uuid, inserted_count integer)
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_account_id uuid;
    v_broker text;
    v_scoped_rows public.broker_option_transactions[];
    v_inserted integer;
begin
    if jsonb_typeof(p_events) is distinct from 'array' then
        raise exception using errcode = '22023', message = 'Expected an options transaction array';
    end if;
    if jsonb_array_length(p_events) > 2000 then
        raise exception using errcode = '22023', message = 'Options transaction limit exceeded';
    end if;

    insert into public.broker_import_accounts (user_id, provider, broker, provider_account_id)
    values (p_user_id, p_provider, p_broker, p_provider_account_id)
    on conflict (user_id, provider, provider_account_id) do nothing;

    select a.id, a.broker into strict v_account_id, v_broker
    from public.broker_import_accounts a
    where a.user_id = p_user_id and a.provider = p_provider and a.provider_account_id = p_provider_account_id;

    if v_broker is distinct from p_broker then
        raise exception using errcode = '22023', message = 'Broker identity mismatch';
    end if;

    -- Explicitly overwrite scope and server timestamp; undeclared JSON fields aren't stored.
    v_scoped_rows := array(
        select jsonb_populate_record(null::public.broker_option_transactions,
            event || jsonb_build_object('user_id', p_user_id, 'account_id', v_account_id, 'imported_at', now()))
        from jsonb_array_elements(p_events) as input(event)
    );

    -- Stable insert order prevents overlapping windows from taking locks in opposite orders.
    insert into public.broker_option_transactions
    select incoming.*
    from unnest(v_scoped_rows) as incoming
    order by incoming.provider_transaction_id
    on conflict on constraint broker_option_transactions_pkey do nothing;

    get diagnostics v_inserted = row_count;

    if exists (
        select 1 from unnest(v_scoped_rows) as incoming
        join public.broker_option_transactions stored using (user_id, account_id, provider_transaction_id)
        where (to_jsonb(stored) - 'imported_at') is distinct from (to_jsonb(incoming) - 'imported_at')
    ) then
        raise exception using errcode = 'NV001', message = 'Previously staged options transaction changed';
    end if;

    return query select v_account_id, v_inserted;
end;
$$;

revoke all on function public.stage_broker_option_transactions(uuid, text, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.stage_broker_option_transactions(uuid, text, text, uuid, jsonb) to service_role;
