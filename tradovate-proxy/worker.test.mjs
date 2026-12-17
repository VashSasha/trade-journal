import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Bundle the actual entry point and shared TypeScript helpers; all upstream calls are fixtures.
const bundle = await build({ entryPoints: ['tradovate-proxy/worker.js'], bundle: true,
    write: false, format: 'esm', platform: 'browser', target: 'es2022' });
const { default: worker } = await import('data:text/javascript;base64,' +
    Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const report = 'rpt-demo.tradovateapi.com/v1/reports/requestreport';
const account = 'demo.tradovateapi.com/v1/account/list';
const login = 'tv-live.tradovateapi.com/authorize';
const app = 'https://nvzn-journal.com';
function request(path, method = 'GET', body, origin = app) {
    return worker.fetch(new Request('https://fixture.test/' + path, { method, body, headers: {
        Origin: origin, Authorization: 'Bearer broker', Cookie: 'fixture=private',
        'X-NVZN-Authorization': 'Bearer journal', 'Content-Type': 'application/json', 'p-ticket': 'fixture',
    } }), {});
}

test('only owned web origins may preflight including report tickets', async t => {
    t.mock.method(globalThis, 'fetch', async () => assert.fail('No upstream call expected'));
    for (const origin of [app, 'http://localhost:4200', 'https://release-test.trade-journal-2go.pages.dev']) {
        const res = await request(report, 'OPTIONS', undefined, origin);
        assert.equal(res.headers.get('access-control-allow-origin'), origin);
        assert.match(res.headers.get('access-control-allow-headers'), /p-ticket/i);
    }
    assert.equal((await request(account, 'GET', undefined, 'https://foreign.pages.dev')).status, 403);
});

test('rejects unlisted routes, methods, unsupported queries and unbound code exchange', async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'));
    for (const [path, method] of [[account, 'DELETE'], [account + '?extra=1', 'GET'],
        ['unlisted.tradovateapi.com/v1/account/list', 'GET'], ['demo.tradovateapi.com/v1/unknown', 'POST'],
        ['oauth/token', 'POST']]) {
        const res = await request(path, method);
        assert.ok(res.status >= 400 && res.status < 500, path);
    }
    assert.equal(upstream.mock.callCount(), 0);
});

test('bounds actual login and report bytes before contacting a broker', async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected'));
    for (const path of [login, report]) {
        assert.equal((await request(path, 'POST', JSON.stringify({ data: 'x'.repeat(66000) }))).status, 413);
        assert.equal((await request(path, 'POST', '{')).status, 400);
    }
    assert.equal(upstream.mock.callCount(), 0);
});

test('preserves only needed headers, status, and streamed report bytes', async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () =>
        new Response('report', { headers: { 'Set-Cookie': 'fixture=private', 'p-ticket': 'later' } }));
    const payload = { name: 'Performance', representationType: 'csv', template: 'Flex.html', timezone: -360,
        params: ['startDate', 'endDate', 'startTime', 'endTime'].map((name, i) =>
            ({ name, value: i < 2 ? '12/01/2026' : '00:00:00' })) };
    const res = await request(report, 'POST', JSON.stringify(payload));
    assert.equal(await res.text(), 'report');
    const [url, init] = upstream.mock.calls[0].arguments;
    assert.equal(String(url), 'https://' + report);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.get('authorization'), 'Bearer broker');
    assert.equal(init.headers.get('p-ticket'), 'fixture');
    assert.equal(init.headers.get('cookie'), null);
    assert.equal(init.headers.get('x-nvzn-authorization'), null);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('p-ticket'), 'later');
});

test('keeps login, renewal, metadata and balance reads working without forwarding redirects', async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
    const signIn = await request(login, 'POST', JSON.stringify({ locale: 'en', login: 'fixture', password: 'test' }));
    assert.equal(signIn.status, 200);
    assert.equal(upstream.mock.calls[0].arguments[1].headers.get('Authorization'), null);
    for (const path of [account, 'live.tradovateapi.com/v1/auth/renewAccessToken',
        'live.tradovateapi.com/v1/cashBalance/list', 'demo.tradovateapi.com/v1/contract/item?id=12',
        'rpt.tradovateapi.com/v1/reports/downloadreport?reportId=23']) {
        assert.equal((await request(path)).status, 200);
    }
    upstream.mock.mockImplementation(async () => Response.redirect('https://fixture.test/other'));
    const redirect = await request(account);
    assert.equal(redirect.status, 502);
    assert.equal(redirect.headers.get('location'), null);
});
