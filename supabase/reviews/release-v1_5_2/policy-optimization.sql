-- REVIEW ONLY: not in migrations/, not applied to any database.
-- Require a verified backup and successful staging validation before promotion.
-- Captured from the NVZN public schema on 2026-11-21.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '30s';

alter policy "Users delete own ai analyses" on public."ai_analyses"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own ai analyses" on public."ai_analyses"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own ai analyses" on public."ai_analyses"
    using ((user_id = (select auth.uid())));

alter policy "Users update own ai analyses" on public."ai_analyses"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users view own AI usage" on public."ai_usage"
    using ((user_id = (select auth.uid())));

alter policy "billing_select_own" on public."billing"
    using (((select auth.uid()) = user_id));

alter policy "Owner sync receipts" on public."broker_sync_checkpoints"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Owners manage dashboard layouts" on public."dashboard_layouts"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Owners manage goals" on public."goals"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users delete own journal entries" on public."journal_entries"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own journal entries" on public."journal_entries"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own journal entries" on public."journal_entries"
    using ((user_id = (select auth.uid())));

alter policy "Users update own journal entries" on public."journal_entries"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users delete own templates" on public."journal_templates"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own templates" on public."journal_templates"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own templates" on public."journal_templates"
    using ((user_id = (select auth.uid())));

alter policy "Users update own templates" on public."journal_templates"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users view own Live Coach AI usage" on public."live_coach_ai_usage"
    using ((user_id = (select auth.uid())));

alter policy "Users can view own profile" on public."profiles"
    using ((id = (select auth.uid())));

alter policy "Users update own profile" on public."profiles"
    using ((id = (select auth.uid())))
    with check ((id = (select auth.uid())));

alter policy "Users delete own trades" on public."trades"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own trades" on public."trades"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own trades" on public."trades"
    using ((user_id = (select auth.uid())));

alter policy "Users update own trades" on public."trades"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users delete own trading accounts" on public."trading_accounts"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own trading accounts" on public."trading_accounts"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own trading accounts" on public."trading_accounts"
    using ((user_id = (select auth.uid())));

alter policy "Users update own trading accounts" on public."trading_accounts"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users delete own tradovate connections" on public."tradovate_connections"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own tradovate connections" on public."tradovate_connections"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own tradovate connections" on public."tradovate_connections"
    using ((user_id = (select auth.uid())));

alter policy "Users update own tradovate connections" on public."tradovate_connections"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

alter policy "Users delete own settings" on public."user_settings"
    using ((user_id = (select auth.uid())));

alter policy "Users insert own settings" on public."user_settings"
    with check ((user_id = (select auth.uid())));

alter policy "Users select own settings" on public."user_settings"
    using ((user_id = (select auth.uid())));

alter policy "Users update own settings" on public."user_settings"
    using ((user_id = (select auth.uid())))
    with check ((user_id = (select auth.uid())));

-- Signup trigger still executes normally; clients should not invoke it directly.
revoke execute on function public.handle_new_user() from public, anon, authenticated;

commit;

