import assert from 'node:assert/strict';
import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { createRobinhoodPilotHandler } from './robinhood-pilot.ts';
import { createSavedOptionsStore } from './saved-options-store.ts';
import type { SnapTradePilotClient } from './snaptrade-pilot-client.ts';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const localAccount = '33333333-3333-4333-8333-333333333333';
const webullAccount = '44444444-4444-4444-8444-444444444444';
const origin = 'https://release-options.trade-journal-2go.pages.dev';
const date = '2026-11-27';
const record = {
    transaction_date: date, contract_symbol: 'SPY   261127C00600000', activity_type: 'BUY_TO_OPEN',
    units: '1', price_per_share: '1.234567890123456789', amount: '-123.4567890123456789',
    currency: 'USD', recorded_fee: null,
};

Deno.test('saved history uses the owner, broker, date and bounded query and returns only public fields', async () => {
    const admin = createClient('https://database.fixture.test', 'fixture-key', { auth: { persistSession: false }, global: {
        fetch(input) {
            const url = new URL(String(input));
            assert.equal(url.searchParams.get('user_id'), `eq.${owner}`);
            if (url.pathname.endsWith('/broker_import_accounts')) {
                assert.equal(url.searchParams.get('select'), 'id,broker');
                assert.equal(url.searchParams.get('broker'), 'in.(robinhood,webull)');
                assert.equal(url.searchParams.get('provider'), 'eq.snaptrade');
                return Promise.resolve(Response.json([{ id: localAccount, broker: 'robinhood' }, { id: webullAccount, broker: 'webull' }]));
            }
            assert.equal(url.pathname, '/rest/v1/broker_option_transactions');
            assert.equal(url.searchParams.get('account_id'), `eq.${localAccount}`);
            assert.equal(url.searchParams.get('transaction_date'), `eq.${date}`);
            assert.equal(url.searchParams.get('broker_import_accounts.broker'), 'in.(robinhood,webull)');
            assert.equal(url.searchParams.get('offset'), '30');
            assert.equal(url.searchParams.get('limit'), '31');
            assert.equal(url.searchParams.get('order'), 'transaction_date.desc,provider_transaction_id.asc');
            assert.match(url.searchParams.get('select')!, /price_per_share::text/);
            return Promise.resolve(Response.json(Array.from({ length: 31 }, () => ({ ...record, provider_transaction_id: 'private-id' }))));
        },
    } });
    const store = createSavedOptionsStore(admin);
    assert.deepEqual(await store.listAccounts(owner, ['robinhood', 'webull']), [
        { id: localAccount, label: 'Robinhood investment account 1' }, { id: webullAccount, label: 'Webull US investment account 1' },
    ]);
    const page = await store.listActivity(owner, { accountId: localAccount, date, offset: 30 }, ['robinhood', 'webull']);
    assert.equal(page.rows.length, 30);
    assert.equal(page.nextOffset, 60);
    assert.deepEqual(page.rows[0], record);
});

Deno.test('saved options actions require the beta invite and never touch provider methods or locks', async () => {
    const provider = new Proxy({} as SnapTradePilotClient, { get() { throw new Error('Unexpected provider request'); } });
    const accessed: string[] = [];
    const handler = createRobinhoodPilotHandler({
        pilot: { ownerId: owner, origin: 'http://localhost:4200', provider },
        beta: { allowsOrigin: candidate => candidate === origin, openEnrollment: true, supportsOwner: (id, broker) => broker === 'webull' || id !== owner,
            withSession: () => Promise.reject(new Error('Unexpected member lock')),
            withStatusSessions: () => Promise.reject(new Error('Unexpected status lock')) },
        history: {
            betaMembership: id => Promise.resolve(id === other ? 'active' : 'new'),
            listAccounts: (id, brokers) => {
                accessed.push(id);
                assert.deepEqual(brokers, id === owner ? ['robinhood'] : ['robinhood', 'webull']);
                return Promise.resolve([{ id: localAccount, label: 'Options' }]);
            },
            listActivity: (id, page, brokers) => {
                accessed.push(id);
                assert.deepEqual(brokers, ['robinhood', 'webull']);
                assert.deepEqual(page, { date, accountId: localAccount, offset: 0 });
                return Promise.resolve({ rows: [record], nextOffset: null });
            },
        },
        authenticate: jwt => Promise.resolve(jwt.startsWith('signed-') ? jwt.slice(7) : null),
        effectivePlan: () => Promise.resolve('premium'),
        hasConsent: () => Promise.reject(new Error('Unexpected consent lookup')),
        recordConsent: () => Promise.reject(new Error('Unexpected consent write')),
        stage: () => Promise.reject(new Error('Unexpected staging write')),
    });
    const call = (body: unknown, jwt = `signed-${other}`, url = origin) => handler(new Request('https://project.fixture.test/robinhood-pilot', {
        method: 'POST', headers: { Origin: url, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    const accounts = { action: 'saved-accounts' };
    const activity = { action: 'saved-activity', accountId: localAccount, date, offset: 0 };
    assert.equal((await call(accounts, 'anonymous')).status, 401);
    assert.equal((await call(accounts, `signed-${localAccount}`)).status, 404);
    assert.equal((await call(accounts, `signed-${owner}`)).status, 200);
    assert.equal((await call(accounts, `signed-${other}`, 'https://nvzn-journal.com')).status, 404);
    assert.equal((await call({ ...activity, userId: owner })).status, 400);
    assert.equal((await call({ ...activity, broker: 'webull' })).status, 400);
    assert.equal((await call({ ...activity, offset: -1 })).status, 400);
    assert.equal((await call({ ...activity, date: '2026-11-31' })).status, 400);
    assert.deepEqual(accessed, [owner]);
    const response = await call(activity);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { rows: [record], nextOffset: null });
    assert.equal((await call(accounts, `signed-${owner}`, 'http://localhost:4200')).status, 200);
    assert.deepEqual(accessed, [owner, other, owner]);
});
