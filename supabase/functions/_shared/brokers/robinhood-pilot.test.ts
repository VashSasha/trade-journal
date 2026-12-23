import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRobinhoodPilotHandler, PILOT_ROUTE, PILOT_TERMS_VERSION, readRobinhoodPilotSettings } from './robinhood-pilot.ts';
import { createSnapTradePilotClient, type SnapTradePilotClient } from './snaptrade-pilot-client.ts';
import { account, feed, transaction, window } from './snaptrade-transactions.fixture.ts';

const ORIGIN = 'https://release-options.trade-journal-2go.pages.dev';
const PORTAL = 'https://app.snaptrade.com/snapTrade/redeemToken?token=test';
const connectionId = '33333333-3333-4333-8333-333333333333';
const oldId = '44444444-4444-4444-8444-444444444444';
const otherId = '55555555-5555-4555-8555-555555555555';
const localId = '66666666-6666-4666-8666-666666666666';
const link = { id: connectionId, type: 'read', disabled: false, brokerage: { slug: 'ROBINHOOD' } };
const investment = {
    kind: 'investment', id: account.providerAccountId, connection_id: connectionId, is_paper: false,
    display_name: 'Private user label', masked_account_number: '****1234', balance: { amount: 100 },
    sync_status: { transactions: { initial_sync_completed: true, last_successful_sync: window.endDate, first_transaction_date: window.startDate } },
};

function setup(options: { consent?: boolean; links?: unknown[]; results?: unknown[]; off?: boolean } = {}) {
    const calls: string[] = [];
    let consent = options.consent ?? false;
    const provider: SnapTradePilotClient = {
        listConnections: () => { calls.push('connections'); return Promise.resolve(options.links ?? [link]); },
        listAccounts: () => { calls.push('accounts'); return Promise.resolve({ results: options.results ?? [investment] }); },
        openPortal: (broker, origin, reconnect) => {
            calls.push('portal');
            assert.equal(broker, 'robinhood');
            assert.equal(origin, ORIGIN);
            if (options.links?.length) assert.equal(reconnect, oldId);
            return Promise.resolve(PORTAL);
        },
        readTransactions: req => {
            calls.push('transactions');
            assert.equal(req.accountId, account.providerAccountId);
            return feed([transaction('buy')])(req);
        },
    };
    const handler = createRobinhoodPilotHandler({
        pilot: options.off ? null : { ownerId: account.userId, origin: ORIGIN, provider },
        authenticate: jwt => Promise.resolve(jwt === 'pilot-token' ? account.userId : jwt === 'other-token' ? otherId : null),
        effectivePlan: () => Promise.resolve('premium'),
        hasConsent: () => Promise.resolve(consent),
        recordConsent: (owner, version) => {
            assert.equal(owner, account.userId);
            assert.equal(version, PILOT_TERMS_VERSION);
            calls.push('consent'); consent = true;
            return Promise.resolve();
        },
        stage: (scope, events) => {
            calls.push('stage');
            assert.deepEqual(scope, account);
            return Promise.resolve({ accountId: localId, insertedCount: events.length });
        },
        now: () => new Date('2026-12-01T00:00:00Z'),
    });
    return {
        calls,
        call: (body: unknown, token = 'pilot-token', origin = ORIGIN) => handler(new Request('https://example.test/robinhood-pilot', {
            method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        })),
    };
}

const connect = { action: 'connect', agreeToTerms: true, termsVersion: PILOT_TERMS_VERSION };
const importRequest = { action: 'import', accountId: account.providerAccountId, ...window };

Deno.test('pilot is opt-in with exact owner and origin; no provider calls for denied requests', async () => {
    const env: Record<string, string> = {
        SNAPTRADE_PILOT_ENABLED: 'true', SNAPTRADE_PILOT_OWNER_ID: account.userId, SNAPTRADE_PILOT_ORIGIN: ORIGIN,
        SNAPTRADE_CLIENT_ID: 'client', SNAPTRADE_CONSUMER_KEY: 'key', SNAPTRADE_PILOT_USER_SECRET: 'user-secret',
    };
    assert.equal(readRobinhoodPilotSettings(key => env[key])?.credentials.userId, `nvzn-robinhood-${account.userId}`);
    for (const key of Object.keys(env)) assert.equal(readRobinhoodPilotSettings(name => name === key ? undefined : env[name]), null);
    assert.equal(readRobinhoodPilotSettings(name => name === 'SNAPTRADE_PILOT_ORIGIN' ? 'https://example.org' : env[name]), null);
    const off = setup({ off: true });
    const closed = await off.call(connect);
    assert.equal(closed.status, 404);
    assert.equal(closed.headers.get('Cache-Control'), 'no-store');
    const { call, calls } = setup();
    assert.equal((await call(connect, 'other-token')).status, 404);
    assert.equal((await call({ ...connect, broker: 'webull' })).status, 404);
    assert.equal((await call(connect, 'bad-token')).status, 401);
    assert.equal((await call(connect, 'pilot-token', 'http://localhost:4200')).status, 404);
    assert.deepEqual(calls, []);
});

Deno.test('status without consent makes no broker request; the portal requires explicit current consent and a fixed return URL', async () => {
    const { call, calls } = setup({ links: [] });
    assert.deepEqual(await (await call({ action: 'status' })).json(), { phase: 'connect', termsVersion: PILOT_TERMS_VERSION, accounts: [] });
    for (const body of [{ ...connect, agreeToTerms: false }, { ...connect, termsVersion: 'old' },
        { ...connect, redirect: 'https://untrusted.example' }, { ...connect, userId: otherId }]) {
        assert.equal((await call(body)).status, 400);
    }
    assert.equal((await call(importRequest)).status, 403);
    assert.deepEqual(calls, []);
    assert.deepEqual(await (await call(connect)).json(), { url: PORTAL });
    assert.deepEqual(calls, ['consent', 'connections', 'portal']);
});

Deno.test('reconnect uses only the verified disabled read-only connection, not a browser-supplied ID', async () => {
    const { call, calls } = setup({ consent: true, links: [{ ...link, id: oldId, disabled: true }] });
    assert.equal((await (await call({ action: 'status' })).json()).phase, 'reconnect');
    assert.equal((await call({ ...connect, connectionId })).status, 400);
    assert.equal((await call(importRequest)).status, 409);
    assert.deepEqual(await (await call(connect)).json(), { url: PORTAL });
    assert.deepEqual(calls, ['connections', 'connections', 'consent', 'connections', 'portal']);
    const trade = setup({ consent: true, links: [{ ...link, type: 'trade' }] });
    assert.equal((await trade.call(connect)).status, 409);
    assert.equal((await trade.call(importRequest)).status, 409);
    assert.ok(!trade.calls.includes('portal') && !trade.calls.includes('transactions'));
});

Deno.test('only live investment accounts of the authorized Robinhood connection are surfaced, without sensitive fields', async () => {
    const { call } = setup({ consent: true, links: [link, { ...link, id: oldId, disabled: true },
        { ...link, id: otherId, brokerage: { slug: 'WEBULL' } }], results: [
        investment, { ...investment, kind: 'deposit', is_paper: undefined }, { ...investment, is_paper: true },
        { ...investment, connection_id: oldId }, { ...investment, connection_id: otherId },
    ] });
    const value = await (await call({ action: 'status' })).json();
    assert.deepEqual(value, { phase: 'connected', termsVersion: PILOT_TERMS_VERSION, accounts: [{
        id: account.providerAccountId, label: 'Robinhood • 1234', syncedThrough: window.endDate, firstTransactionDate: window.startDate,
    }] });
    assert.equal((await call({ action: 'status', connection_id: otherId })).status, 400);
});

Deno.test('manual import verifies fresh scope and sync coverage before reading or staging options', async () => {
    const { call, calls } = setup({ consent: true });
    assert.equal((await call({ ...importRequest, accountId: otherId })).status, 409);
    assert.equal((await call({ ...importRequest, endDate: '2026-11-19' })).status, 409);
    assert.equal((await call({ ...importRequest, startDate: '2026-10-17' })).status, 400);
    assert.equal((await call({ ...importRequest, startDate: '2026-11-31' })).status, 400);
    assert.ok(!calls.includes('transactions'));
    const unsynced = setup({ consent: true, results: [{ ...investment, sync_status: { transactions: { initial_sync_completed: false } } }] });
    assert.equal((await unsynced.call(importRequest)).status, 409);
    assert.ok(!unsynced.calls.includes('transactions'));
    const result = await (await call(importRequest)).json();
    assert.deepEqual(calls.slice(-4), ['connections', 'accounts', 'transactions', 'stage']);
    assert.equal(result.insertedCount, 1);
    assert.equal(result.scannedCount, 1);
    assert.equal(result.optionEventCount, 1);
    assert.equal(result.sample[0].price_per_share, '3.1250000000000001');
    assert.equal(result.sample[0].description, undefined);
    assert.equal(result.accountId, undefined);
});

Deno.test('SnapTrade signs the exact query and canonical body, requesting read-only Robinhood access', async () => {
    const credentials = { clientId: 'nvzn test', consumerKey: 'fixture', userId: 'pilot', userSecret: 'a+b/c=' };
    const paths: string[] = [];
    const client = createSnapTradePilotClient(credentials, (input, init) => {
        const url = new URL(String(input));
        paths.push(url.pathname);
        assert.equal(url.origin, 'https://api.snaptrade.com');
        assert.equal(url.searchParams.get('userSecret'), credentials.userSecret);
        assert.equal(url.searchParams.get('timestamp'), '1781111111');
        assert.equal(init?.redirect, 'error');
        const content = init?.body ? JSON.parse(String(init.body)) : null;
        const canonicalContent = content ? Object.fromEntries(Object.entries(content).sort(([a], [b]) => a.localeCompare(b))) : null;
        const data = JSON.stringify({ content: canonicalContent, path: url.pathname, query: url.search.slice(1) });
        const expected = createHmac('sha256', credentials.consumerKey).update(data).digest('base64');
        assert.equal(new Headers(init?.headers).get('Signature'), expected);
        if (init?.method === 'POST') {
            assert.equal(content.connectionType, 'read');
            assert.equal(content.broker, 'ROBINHOOD');
            assert.equal(content.customRedirect, `${ORIGIN}${PILOT_ROUTE}`);
            assert.equal(content.reconnect, oldId);
        }
        return Promise.resolve(Response.json(init?.method === 'POST' ? { redirectURI: PORTAL } : {}));
    }, () => 1_781_111_111_000);
    assert.equal(await client.openPortal('robinhood', ORIGIN, oldId), PORTAL);
    await client.listConnections();
    await client.listAccounts();
    await client.readTransactions({ accountId: account.providerAccountId, offset: 0, limit: 250, ...window });
    assert.deepEqual(paths, ['/api/v1/snapTrade/login', '/api/v1/authorizations', '/api/v1/accounts/all', `/api/v1/accounts/${account.providerAccountId}/transactions`]);
});

Deno.test('transport rejects redirected portal hosts and sanitizes private provider request failures', async () => {
    const creds = { clientId: 'test', consumerKey: 'test', userId: 'test', userSecret: 'test' };
    const malicious = createSnapTradePilotClient(creds, () => Promise.resolve(Response.json({ redirectURI: 'https://app.snaptrade.com.evil.test/snapTrade/redeemToken?token=test' })));
    await assert.rejects(malicious.openPortal('robinhood', ORIGIN), /Could not open/);
    const failure = createSnapTradePilotClient(creds, () => Promise.reject(new Error('private-request-details')));
    await assert.rejects(failure.listAccounts(), { message: 'Could not reach SnapTrade. Try again or check the pilot setup.' });
    const limited = createSnapTradePilotClient(creds, () => Promise.resolve(Response.json({ detail: 'private' }, { status: 429 })));
    await assert.rejects(limited.listAccounts(), { status: 429 });
});
