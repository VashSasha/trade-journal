// Disposable Postgres database. No linked project or provider credentials.
import { PGlite } from 'npm:@electric-sql/pglite@0.3.14';
import assert from 'node:assert/strict';
import { SNAPTRADE_PILOTS } from '../supabase/functions/_shared/brokers/options-brokers.ts';
import { createOptionImportStore } from '../supabase/functions/_shared/brokers/option-import-store.ts';
import { PILOT_TERMS_VERSION } from '../supabase/functions/_shared/brokers/robinhood-pilot.ts';
import { account, feed, transaction, window } from '../supabase/functions/_shared/brokers/snaptrade-transactions.fixture.ts';
import { importSnapTradeOptionWindow } from '../supabase/functions/_shared/brokers/snaptrade-transactions.ts';

const db = new PGlite();
const otherOwner = '33333333-3333-4333-8333-333333333333';
const otherAccount = '44444444-4444-4444-8444-444444444444';
const firstLease = '55555555-5555-4555-8555-555555555555';
const secondLease = '66666666-6666-4666-8666-666666666666';
const enrolledOwner = '77777777-7777-4777-8777-777777777777';
const erasingOwner = '88888888-8888-4888-8888-888888888888';
const webullAccount = '99999999-9999-4999-8999-999999999999';
const migrate = async (file: string) => db.exec(await Deno.readTextFile(new URL(`../supabase/migrations/${file}.sql`, import.meta.url)));
const query = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
const rpc = (user: string, broker: string, vendorId: string, json: unknown) => query(
    'select * from public.stage_broker_option_transactions($1, $2, $3, $4, $5::jsonb)',
    [user, account.provider, broker, vendorId, JSON.stringify(json)],
);
const acquire = (owner: string, token: string, erase = false) => query(
    'select user_id, operation_token from public.acquire_robinhood_beta_member($1, $2, $3)', [owner, token, erase],
);
const addMember = (owner: string, erase = false) => query(`insert into public.robinhood_beta_members (user_id, erasure_pending)
    values ($1, $2) on conflict (user_id) do nothing returning user_id, erasure_pending`, [owner, erase]);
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
    await query('insert into auth.users values ($1), ($2), ($3), ($4)', [account.userId, otherOwner, enrolledOwner, erasingOwner]);
    await query(`insert into public.trades (id, user_id, symbol, asset_type, direction, entry_date, entry_price, quantity, source, status)
        values ('tradovate-fixture', $1, 'MNQ', 'futures', 'long', '2026-11-16', 25000, 1, 'tradovate', 'closed')`, [otherOwner]);
    const legacyTrades = await query('select * from public.trades');
    await migrate('20261203052328_options_broker_import');
    await migrate('20261203053515_robinhood_pilot_consent');
    await migrate('20261204054451_robinhood_beta_members');
    await migrate('20261207050204_robinhood_beta_open_enrollment');
    await query('insert into public.robinhood_beta_members (user_id, invited) values ($1, true), ($2, false)', [account.userId, otherOwner]);
    await query('update public.robinhood_beta_members set import_connection_id = $1 where user_id = $2', [otherAccount, account.userId]);
    await migrate('20261207061955_snaptrade_beta_broker_links');

    await db.exec('set role service_role');
    assert.deepEqual(await addMember(enrolledOwner), [{ user_id: enrolledOwner, erasure_pending: false }]);
    assert.deepEqual(await addMember(enrolledOwner), []);
    assert.deepEqual(await acquire(enrolledOwner, firstLease), [{ user_id: enrolledOwner, operation_token: firstLease }]);
    assert.deepEqual(await addMember(otherOwner), []);
    assert.deepEqual(await addMember(erasingOwner, true), [{ user_id: erasingOwner, erasure_pending: true }]);
    assert.deepEqual(await addMember(erasingOwner), []);
    assert.deepEqual(await acquire(erasingOwner, firstLease), []);
    assert.deepEqual(await acquire(erasingOwner, firstLease, true), [{ user_id: erasingOwner, operation_token: firstLease }]);
    await assert.rejects(query('insert into public.robinhood_beta_members (user_id, invited) values ($1, true)', [otherOwner]), /permission denied/);
    assert.deepEqual(await acquire(account.userId, firstLease), [{ user_id: account.userId, operation_token: firstLease }]);
    assert.deepEqual(await query('select import_connection_id, broker_links from public.robinhood_beta_members where user_id = $1', [account.userId]),
        [{ import_connection_id: otherAccount, broker_links: {} }]);
    const brokerLinks = { webull: { import_connection_id: webullAccount, disconnect_connection_id: null, disconnect_queued: false } };
    assert.deepEqual(await query(`update public.robinhood_beta_members set broker_links = $1::jsonb
        where user_id = $2 and operation_token = $3 returning import_connection_id, broker_links`,
        [JSON.stringify(brokerLinks), account.userId, firstLease]), [{ import_connection_id: otherAccount, broker_links: brokerLinks }]);
    await assert.rejects(query("update public.robinhood_beta_members set broker_links = '[]'::jsonb"), /check constraint/);
    assert.deepEqual(await acquire(account.userId, secondLease), []);
    assert.deepEqual(await acquire(account.userId, secondLease, true), []);
    assert.deepEqual(await acquire(otherOwner, secondLease), []);
    assert.deepEqual(await acquire(otherOwner, secondLease, true), [{ user_id: otherOwner, operation_token: secondLease }]);
    await assert.rejects(query('update public.robinhood_beta_members set sealed_secret = $1 where user_id = $2', ['fixture', account.userId]),
        /robinhood_beta_secret_requires_client/);
    await assert.rejects(query('update public.robinhood_beta_members set invited = true'), /permission denied/);
    await assert.rejects(query('delete from public.robinhood_beta_members'), /permission denied/);
    assert.deepEqual(await query(`update public.robinhood_beta_members set operation_token = null, operation_expires_at = null
        where user_id = $1 and operation_token = $2 returning user_id`, [account.userId, secondLease]), []);
    await query(`update public.robinhood_beta_members set operation_expires_at = now() - interval '1 second'
        where user_id = $1 and operation_token = $2`, [account.userId, firstLease]);
    assert.deepEqual(await acquire(account.userId, secondLease), [{ user_id: account.userId, operation_token: secondLease }]);
    await query(`update public.robinhood_beta_members set erasure_pending = true, operation_token = null, operation_expires_at = null
        where user_id = $1 and operation_token = $2`, [account.userId, secondLease]);
    assert.deepEqual(await acquire(account.userId, firstLease), []);
    assert.deepEqual(await acquire(account.userId, firstLease, true), [{ user_id: account.userId, operation_token: firstLease }]);
    const consent = [account.userId, PILOT_TERMS_VERSION];
    const saveConsent = () => query(`insert into public.broker_pilot_consents (user_id, terms_version) values ($1, $2)
        on conflict (user_id, terms_version) do nothing`, consent);
    await saveConsent();
    const acceptance = await query('select * from public.broker_pilot_consents');
    assert.equal(acceptance.length, 1);
    await saveConsent();
    assert.deepEqual(await query('select * from public.broker_pilot_consents'), acceptance);
    await query('insert into public.broker_pilot_consents (user_id, terms_version) values ($1, $2)', [account.userId, SNAPTRADE_PILOTS.webull.termsVersion]);
    assert.equal((await query('select * from public.broker_pilot_consents')).length, 2);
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
    const webull = { ...account, broker: 'webull', providerAccountId: webullAccount } as const;
    const webullImport = await importSnapTradeOptionWindow(webull, window, source, store);
    assert.notEqual(webullImport.accountId, first.accountId);
    assert.equal(webullImport.insertedCount, 2);
    assert.equal((await importSnapTradeOptionWindow(webull, window, source, store)).insertedCount, 0);
    assert.deepEqual(await query('select broker from public.broker_import_accounts where id = $1', [webullImport.accountId]), [{ broker: 'webull' }]);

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
        for (const target of ['broker_import_accounts', 'broker_option_transactions', 'broker_pilot_consents', 'robinhood_beta_members']) {
            await assert.rejects(query(`select * from public.${target}`), /permission denied/);
            await assert.rejects(query(`insert into public.${target} default values`), /permission denied/);
        }
        await assert.rejects(rpc(account.userId, account.broker, account.providerAccountId, []), /permission denied/);
        await assert.rejects(acquire(account.userId, firstLease), /permission denied/);
        await assert.rejects(addMember(account.userId), /permission denied/);
        await assert.rejects(query("update public.robinhood_beta_members set broker_links = '{}'::jsonb"), /permission denied/);
    }

    await db.exec('reset role');
    assert.deepEqual(await query(`select relname, relrowsecurity from pg_class where oid in
        ('public.broker_import_accounts'::regclass, 'public.broker_option_transactions'::regclass, 'public.broker_pilot_consents'::regclass,
        'public.robinhood_beta_members'::regclass) order by 1`), [
        { relname: 'broker_import_accounts', relrowsecurity: true }, { relname: 'broker_option_transactions', relrowsecurity: true },
        { relname: 'broker_pilot_consents', relrowsecurity: true }, { relname: 'robinhood_beta_members', relrowsecurity: true },
    ]);
    await query('delete from auth.users where id = $1', [account.userId]);
    assert.deepEqual(await query('select id from public.broker_import_accounts'), [{ id: second.accountId }]);
    assert.deepEqual(await query('select distinct user_id from public.broker_option_transactions'), [{ user_id: otherOwner }]);
    assert.deepEqual(await query('select * from public.broker_pilot_consents'), []);
    assert.deepEqual(await query('select user_id from public.robinhood_beta_members order by user_id'),
        [otherOwner, enrolledOwner, erasingOwner].map(user_id => ({ user_id })));
    assert.deepEqual(await query('select * from public.trades'), legacyTrades);
    console.log('PASS: options precision, deduplication, consent, private enrollment, operation leases, and scoped account deletion.');
} finally {
    await db.close();
}
