-- Additional per-broker import and disconnect state, under the existing per-owner lease.
-- Keep the original Robinhood columns intact for rolling deploys. No credentials or browser grants.
alter table public.robinhood_beta_members
    add column broker_links jsonb not null default '{}'::jsonb
    check (jsonb_typeof(broker_links) = 'object');

grant update (broker_links) on public.robinhood_beta_members to service_role;
