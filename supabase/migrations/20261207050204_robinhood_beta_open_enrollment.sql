-- A verified, eligible user can enter the unlisted preview through the Edge Function.
-- Allow the server to create a member or a deletion tombstone; an upsert must not reopen a paused member.
-- No browser grants, no changes to RLS or existing rows.
grant insert (user_id, erasure_pending) on public.robinhood_beta_members to service_role;
