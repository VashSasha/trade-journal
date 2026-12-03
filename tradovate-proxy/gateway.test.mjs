// A real local Worker runtime, with both providers replaced by fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const bundle = await build({ entryPoints: ['tradovate-proxy/gateway.ts'], bundle: true,
    write: false, format: 'esm', platform: 'browser', target: 'es2022' });
const fixture = `
let mode = '', verified = 0, requests = [];
export default { async fetch(req) {
    const url = new URL(req.url);
    if (url.hostname === 'fixture.test') {
        if (req.method === 'POST') ({ mode } = await req.json());
        return Response.json({ requests, verified });
    }
    if (url.hostname === 'auth.test') {
        verified++;
        if (url.pathname !== '/auth/v1/user' || req.headers.get('apikey') !== 'fixture-public-key') throw new Error('Invalid fixture auth request');
        if (mode === 'auth-down') return new Response(null, { status: 503 });
        const token = req.headers.get('Authorization');
        const id = { 'Bearer nvzn-a': '11111111-1111-4111-8111-111111111111', 'Bearer nvzn-b': '22222222-2222-4222-8222-222222222222' }[token];
        return id ? Response.json({ id, aud: 'authenticated', is_anonymous: mode === 'anonymous' }) : new Response(null, { status: 401 });
    }
    if (!url.hostname.endsWith('.tradovateapi.com')) throw new Error('Unexpected destination in fixture');
    requests.push({ host: url.hostname, path: url.pathname + url.search, method: req.method,
        appToken: req.headers.get('X-NVZN-Authorization'), brokerToken: req.headers.get('Authorization'),
        ticket: req.headers.get('p-ticket'), cookie: req.headers.get('cookie'), body: await req.text() });
    if (mode === 'redirect') return Response.redirect('https://other.test/', 302);
    if (mode === 'broker-401') return Response.json({ errorText: 'Expired broker token' }, { status: 401, headers: { 'X-NVZN-Proxy-Error': 'fake' } });
    if (mode === 'large') {
        let chunks = 0;
        return new Response(new ReadableStream({ pull(controller) {
            if (chunks++ < 80) controller.enqueue(new Uint8Array(65536)); else controller.close();
        }}), { headers: { 'Content-Type': 'text/csv' } });
    }
    return Response.json({ ok: true }, { headers: { 'p-ticket': 'next-fixture-ticket', 'p-time': '2', 'Set-Cookie': 'private=fixture' } });
} };`;

const standard = { IP_LIMIT: { simple: { limit: 600, period: 60 } },
    USER_LIMIT: { simple: { limit: 300, period: 60 } }, LOGIN_LIMIT: { simple: { limit: 20, period: 60 } } };
const config = (name, ratelimits = standard) => ({ name, modules: true, script: bundle.outputFiles[0].text,
    routes: [`${name}.test/*`], compatibilityDate: '2026-07-02', compatibilityFlags: ['nodejs_compat'],
    outboundService: 'fixture', ratelimits, bindings: { SUPABASE_URL: 'https://auth.test', SUPABASE_PUBLISHABLE_KEY: 'fixture-public-key' } });
const origin = 'https://release-tradovate-gateway.trade-journal-2go.pages.dev';
const account = 'demo.tradovateapi.com/v1/account/list';
const report = 'rpt-demo.tradovateapi.com/v1/reports/requestreport';
const login = 'tv-demo.tradovateapi.com/authorize';
const params = [
    { name: 'startDate', value: '12/01/2026' }, { name: 'endDate', value: '12/02/2026' },
    { name: 'startTime', value: '00:00:00' }, { name: 'endTime', value: '23:59:59' },
    { name: 'account', value: 'Fixture account' },
];
const perf = { name: 'Performance', representationType: 'csv', template: 'Flex.html', timezone: -360, params };

test('prelive gateway exercises the journal broker contract in workerd', { timeout: 30_000 }, async t => {
    const mf = new Miniflare({ workers: [config('gateway'), config('limited', { ...standard, LOGIN_LIMIT: { simple: { limit: 1, period: 60 } } }),
        config('missing', {}), { name: 'fixture', modules: true, script: fixture, compatibilityDate: '2026-07-02' }] });
    try {
        const state = await mf.getWorker('fixture');
        const getState = async () => (await state.fetch('https://fixture.test/')).json();
        const mode = async value => { await (await state.fetch('https://fixture.test/', { method: 'POST', body: JSON.stringify({ mode: value }) })).text(); };
        const request = (path = account, method = 'GET', body, headers = {}, worker = 'gateway') => mf.dispatchFetch(`https://${worker}.test/v2/${path}`, {
            method, body: body === undefined ? undefined : JSON.stringify(body),
            headers: { Origin: origin, 'X-NVZN-Authorization': 'Bearer nvzn-a', Authorization: 'Bearer broker-fixture',
                'Content-Type': 'application/json', ...headers },
        });
        const expectStatus = async (promise, status, code) => {
            const response = await promise;
            await response.text();
            assert.equal(response.status, status);
            assert.equal(response.headers.get('X-NVZN-Proxy-Error'), code ?? null);
            return response.headers;
        };

        await t.test('approves only our preview origins, without calling either provider for preflight', async () => {
            const before = await getState();
            const headers = await expectStatus(request(report, 'OPTIONS', undefined, { 'X-NVZN-Authorization': '' }), 204);
            assert.equal(headers.get('access-control-allow-origin'), origin);
            assert.match(headers.get('access-control-allow-headers'), /p-ticket/i);
            const denied = await expectStatus(request(account, 'GET', undefined, { Origin: 'https://external.test' }), 403, 'proxy_origin');
            assert.equal(denied.get('access-control-allow-origin'), null);
            assert.deepEqual(await getState(), before);
        });

        await t.test('requires a verified non-anonymous journal session; fails closed if auth or limits are unavailable', async () => {
            const before = (await getState()).requests.length;
            for (const authorization of ['', 'Bearer invalid']) {
                await expectStatus(request(account, 'GET', undefined, { 'X-NVZN-Authorization': authorization }), 401, 'proxy_auth_required');
            }
            await mode('anonymous');
            await expectStatus(request(), 401, 'proxy_auth_required');
            await mode('auth-down');
            await expectStatus(request(), 503, 'proxy_unavailable');
            await mode('');
            await expectStatus(request(account, 'GET', undefined, {}, 'missing'), 503, 'proxy_unavailable');
            assert.equal((await getState()).requests.length, before);
        });

        await t.test('supports login and current GET renewal in Demo and Live, without forwarding journal credentials', async () => {
            for (const environment of ['demo', 'live']) {
                await expectStatus(request(`tv-${environment}.tradovateapi.com/authorize`, 'POST', { login: 'fixture-trader', password: 'fixture-password' }, { Cookie: 'fixture-cookie' }), 200);
                await expectStatus(request(`${environment}.tradovateapi.com/v1/auth/renewAccessToken`), 200);
            }
            const rows = (await getState()).requests.slice(-4);
            for (const [signin, renew] of [rows.slice(0, 2), rows.slice(2)]) {
                assert.equal(signin.method, 'POST');
                assert.equal(signin.brokerToken, null);
                assert.deepEqual(JSON.parse(signin.body), { locale: 'en', login: 'fixture-trader', password: 'fixture-password' });
                assert.equal(renew.method, 'GET');
                assert.equal(renew.brokerToken, 'Bearer broker-fixture');
                assert.ok(rows.every(row => row.appToken === null && row.cookie === null));
            }
        });

        await t.test('preserves balances, metadata, reports and ticket polling; streams a large report', async () => {
            await expectStatus(request(), 200);
            for (const endpoint of ['cashBalance/list', 'contract/item?id=12', 'contractMaturity/item?id=3', 'product/item?id=4', 'currency/item?id=5']) {
                await expectStatus(request(`demo.tradovateapi.com/v1/${endpoint}`), 200);
            }
            const headers = await expectStatus(request(report, 'POST', perf, { 'p-ticket': 'fixture-poll' }), 200);
            assert.equal(headers.get('p-ticket'), 'next-fixture-ticket');
            assert.equal(headers.get('set-cookie'), null);
            const row = (await getState()).requests.at(-1);
            assert.deepEqual(JSON.parse(row.body), perf);
            assert.equal(row.ticket, 'fixture-poll');
            await expectStatus(request(report, 'POST', { name: 'Orders', representationType: 'html', timezone: -360, params }), 200);
            for (const endpoint of ['pollreportstatus', 'downloadreport']) {
                await expectStatus(request(`rpt-demo.tradovateapi.com/v1/reports/${endpoint}?reportId=123`), 200);
            }
            await mode('large');
            const large = await request(report, 'POST', perf);
            assert.equal(large.status, 200);
            assert.equal((await large.arrayBuffer()).byteLength, 80 * 65536);
            await mode('');
        });

        await t.test('rejects unused broker actions, hosted OAuth, and invalid or oversized reports before reaching Tradovate', async () => {
            const before = (await getState()).requests.length;
            await expectStatus(request('demo.tradovateapi.com/v1/order/placeorder', 'POST', {}), 403, 'proxy_route');
            await expectStatus(request('oauth/token', 'POST', {}), 403, 'proxy_route');
            await expectStatus(request('demo.tradovateapi.com/v1/auth/renewAccessToken', 'POST', {}), 403, 'proxy_route');
            await expectStatus(request('demo.tradovateapi.com/v1/contract/item?id=1&id=2'), 400, 'proxy_query');
            await expectStatus(request(report, 'POST', { ...perf, name: 'Unsupported report' }), 400, 'proxy_body');
            await expectStatus(request(report, 'POST', { ...perf, filler: 'a'.repeat(66000) }), 413, 'proxy_body');
            await expectStatus(request(account, 'GET', undefined, { Authorization: '' }), 401, 'proxy_broker_auth_required');
            assert.equal((await getState()).requests.length, before);
        });

        await t.test('never follows redirects or lets upstream errors impersonate gateway errors', async () => {
            await mode('redirect');
            await expectStatus(request(), 502, 'proxy_redirect');
            await mode('broker-401');
            await expectStatus(request(), 401);
            await mode('');
        });

        await t.test('rate limits sign-in by verified owner before forwarding', async () => {
            const credential = { login: 'fixture-trader', password: 'fixture-password' };
            await expectStatus(request(login, 'POST', credential, {}, 'limited'), 200);
            const limited = await expectStatus(request(login, 'POST', credential, {}, 'limited'), 429, 'proxy_rate_limit');
            assert.equal(limited.get('retry-after'), '60');
            await expectStatus(request(login, 'POST', credential, { 'X-NVZN-Authorization': 'Bearer nvzn-b' }, 'limited'), 200);
        });
    } finally {
        await mf.dispose();
    }
});
