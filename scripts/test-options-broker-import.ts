// Disposable Postgres database. No linked project or provider credentials.
import { PGlite } from 'npm:@electric-sql/pglite@0.3.14';
import assert from 'node:assert/strict';
import { createOptionImportStore } from '../supabase/functions/_shared/brokers/option-import-store.ts';
import { PILOT_TERMS_VERSION } from '../supabase/functions/_shared/brokers/robinhood-pilot.ts';
import { account, feed, transaction, window } from '../supabase/functions/_shared/brokers/snaptrade-transactions.fixture.ts';
import { importSnapTradeOptionWindow } from '../supabase/functions/_shared/brokers/snaptrade-transactions.ts';

const db = new PGlite();
const otherOwner = '33333333-3333-4333-8333-333333333333';
const otherAccount = '44444444-4444-4444-8444-444444444444';
const migrate = async (file: string) => db.exec(await Deno.readTextFile(new URL(`../supabase/migrations/${file}.sql`, import.meta.url)));
const query = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
const rpc = (user: string, broker: string, vendorId: string, json: unknown) => query(
    'select * from public.stage_broker_option_transactions($1, $2, $3, $4, $5::jsonb)',
    [user, account.provider, broker, vendorId, JSON.stringify(json)],
);
const store = createOptionImportStore(async (_fn, args) => {
    try {
        return { data: await rpc(args.p_user_id, args.p_broker, args.p_provider_account_id, args.p_events), error: null };
    } catch (error) {
        return { data: null, error };
    }
});

try {
    // Simulate a project with legacy Supabase defaults that auto-grant access in public.
    await db.exec(`
        create role anon;
        create role authenticated;
        create role service_role bypassrls;
        create schema auth;
        create table auth.users (id uuid primary key);
        create function auth.uid() returns uuid language sql as
            $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
        alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
        alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    `);
    await migrate('0002_user_data');
    await query('insert into auth.users values ($1), ($2)', [account.userId, otherOwner]);
    await query(`insert into public.trades (id, user_id, symbol, asset_type, direction, entry_date, entry_price, quantity, source, status)
        values ('tradovate-fixture', $1, 'MNQ', 'futures', 'long', '2026-11-16', 25000, 1, 'tradovate', 'closed')`, [otherOwner]);
    const legacyTrades = await query('select * from public.trades');
    await migrate('20261203052328_options_broker_import');
    await migrate('20261203053515_robinhood_pilot_consent');

    await db.exec('set role service_role');
    const consent = [account.userId, PILOT_TERMS_VERSION];
    const saveConsent = () => query(`insert into public.broker_pilot_consents (user_id, terms_version) values ($1, $2)
        on conflict (user_id, terms_version) do nothing`, consent);
    await saveConsent();
    const acceptance = await query('select * from public.broker_pilot_consents');
    assert.equal(acceptance.length, 1);
    await saveConsent();
    assert.deepEqual(await query('select * from public.broker_pilot_consents'), acceptance);
    await assert.rejects(query(`insert into public.broker_pilot_consents (user_id, terms_version, accepted_at)
        values ($1, $2, '2000-01-01T00:00:00Z')`, [otherOwner, PILOT_TERMS_VERSION]), /permission denied/);
    await assert.rejects(query('update public.broker_pilot_consents set accepted_at = now()'), /permission denied/);
    const source = feed([transaction('fill-a'), transaction('fill-b')], 1);
    const first = await importSnapTradeOptionWindow(account, window, source, store);
    const replay = await importSnapTradeOptionWindow(account, window, feed([
        transaction('fill-a', { amount: '-62.5000', date: '2026-11-16T15:42:18.123456+00:00' }), transaction('fill-b'),
    ], 1), store);
    assert.equal(first.insertedCount, 2);
    assert.equal(replay.accountId, first.accountId);
    assert.equal(replay.insertedCount, 0);
    assert.deepEqual(await query(`select provider_transaction_id, price_per_share::text as price, multiplier::text as multiplier,
        to_char(transaction_at at time zone 'UTC', 'HH24:MI:SS.US') as recorded_at
        from public.broker_option_transactions order by provider_transaction_id`), [
        { provider_transaction_id: 'fill-a', price: '3.1250000000000001', multiplier: '10', recorded_at: '15:42:18.123456' },
        { provider_transaction_id: 'fill-b', price: '3.1250000000000001', multiplier: '10', recorded_at: '15:42:18.123456' },
    ]);

    await assert.rejects(importSnapTradeOptionWindow(account, window, feed([
        transaction('fill-a', { amount: '-50' }), transaction('fill-c'),
    ]), store), /previously imported option transaction changed/);
    assert.deepEqual(await query('select provider_transaction_id from public.broker_option_transactions order by 1'), [
        { provider_transaction_id: 'fill-a' }, { provider_transaction_id: 'fill-b' },
    ]);
    await assert.rejects(rpc(account.userId, 'schwab', account.providerAccountId, []), /Broker identity mismatch/);
    await assert.rejects(rpc(account.userId, account.broker, account.providerAccountId, {}), /transaction array/);
    await assert.rejects(rpc(account.userId, account.broker, account.providerAccountId, Array.from({ length: 2001 }, () => null)), /limit exceeded/);

    const second = await importSnapTradeOptionWindow({ ...account, userId: otherOwner }, window, source, store);
    const third = await importSnapTradeOptionWindow({ ...account, providerAccountId: otherAccount }, window, source, store);
    assert.notEqual(second.accountId, first.accountId);
    assert.notEqual(third.accountId, first.accountId);
    assert.equal(second.insertedCount, 2);
    assert.equal(third.insertedCount, 2);

    const staged = (await query(`select to_jsonb(t) as event from public.broker_option_transactions t
        where user_id = $1 and account_id = $2 limit 1`, [account.userId, first.accountId]))[0].event as Record<string, unknown>;
    await assert.rejects(query(`insert into public.broker_option_transactions
        select (jsonb_populate_record(null::public.broker_option_transactions, $1::jsonb)).*`, [
        JSON.stringify({ ...staged, user_id: otherOwner }),
    ]), /foreign key constraint/);
    await rpc(account.userId, account.broker, account.providerAccountId, [{
        ...staged, provider_transaction_id: 'scoped', user_id: otherOwner, account_id: second.accountId, description: 'Do not store this',
    }]);
    const scoped = (await query("select to_jsonb(t) as event from public.broker_option_transactions t where provider_transaction_id = 'scoped'"))[0].event as Record<string, unknown>;
    assert.equal(scoped.user_id, account.userId);
    assert.equal(scoped.account_id, first.accountId);
    assert.equal(scoped.description, undefined);
    await assert.rejects(query('update public.broker_option_transactions set amount = 0'), /permission denied/);

    for (const role of ['anon', 'authenticated']) {
        await db.exec('reset role');
        await query("select set_config('request.jwt.claim.sub', $1, false)", [account.userId]);
        await db.exec(`set role ${role}`);
        for (const target of ['broker_import_accounts', 'broker_option_transactions', 'broker_pilot_consents']) {
            await assert.rejects(query(`select * from public.${target}`), /permission denied/);
            await assert.rejects(query(`insert into public.${target} default values`), /permission denied/);
        }
        await assert.rejects(rpc(account.userId, account.broker, account.providerAccountId, []), /permission denied/);
    }

    await db.exec('reset role');
    assert.deepEqual(await query(`select relname, relrowsecurity from pg_class where oid in
        ('public.broker_import_accounts'::regclass, 'public.broker_option_transactions'::regclass, 'public.broker_pilot_consents'::regclass) order by 1`), [
        { relname: 'broker_import_accounts', relrowsecurity: true }, { relname: 'broker_option_transactions', relrowsecurity: true },
        { relname: 'broker_pilot_consents', relrowsecurity: true },
    ]);
    await query('delete from auth.users where id = $1', [account.userId]);
    assert.deepEqual(await query('select id from public.broker_import_accounts'), [{ id: second.accountId }]);
    assert.deepEqual(await query('select distinct user_id from public.broker_option_transactions'), [{ user_id: otherOwner }]);
    assert.deepEqual(await query('select * from public.broker_pilot_consents'), []);
    assert.deepEqual(await query('select * from public.trades'), legacyTrades);
    console.log('PASS: scoped options storage, exact replay and precision, consent evidence, atomic conflicts, access controls, and account deletion.');
} finally {
    await db.close();
}
