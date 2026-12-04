-- A checked consent box and the authenticated owner's acceptance of the displayed terms.
-- Keep the original acceptance date on retries. No provider credentials are stored here.
create table public.broker_pilot_consents (
    user_id uuid not null references auth.users (id) on delete cascade,
    terms_version text not null check (length(terms_version) between 1 and 96),
    accepted_at timestamptz not null default now(),
    primary key (user_id, terms_version)
);

alter table public.broker_pilot_consents enable row level security;
revoke all on public.broker_pilot_consents from public, anon, authenticated, service_role;
grant select on public.broker_pilot_consents to service_role;
grant insert (user_id, terms_version) on public.broker_pilot_consents to service_role;
