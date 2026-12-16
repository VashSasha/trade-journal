import assert from 'node:assert/strict';
import { SNAPTRADE_PILOTS, type SnapTradePilotBroker } from './options-brokers.ts';
import { createRobinhoodBetaAccess, queueRobinhoodBetaErasure, type RobinhoodBetaMember, type WithRobinhoodMember } from './robinhood-beta.ts';
import { createRobinhoodPilotHandler, PILOT_ROUTE, PILOT_TERMS_VERSION } from './robinhood-pilot.ts';
import { createSnapTradeCredentialVault } from './snaptrade-credential-vault.ts';
import { account, feed, transaction, window } from './snaptrade-transactions.fixture.ts';

const origin = 'https://release-options-broker-found.trade-journal-2go.pages.dev';
const otherOwner = '33333333-3333-4333-8333-333333333333';
const otherAccount = '44444444-4444-4444-8444-444444444444';
const firstLink = '55555555-5555-4555-8555-555555555555';
const replacement = '66666666-6666-4666-8666-666666666666';
const outsider = '77777777-7777-4777-8777-777777777777';
const webullLink = '88888888-8888-4888-8888-888888888888';
const webullAccount = '99999999-9999-4999-8999-999999999999';
const clientId = 'fixture-client';
const oldKey = btoa('a'.repeat(32));
const newKey = btoa('b'.repeat(32));
const keyRing = JSON.stringify({ active: 'a', keys: { a: oldKey } });
const connect = { action: 'connect', agreeToTerms: true, termsVersion: PILOT_TERMS_VERSION };
const webullConnect = { ...connect, broker: 'webull', termsVersion: SNAPTRADE_PILOTS.webull.termsVersion };
const disconnect = { action: 'disconnect', confirmed: true };
const importRequest = { action: 'import', accountId: account.providerAccountId, ...window };
const newMember = (): RobinhoodBetaMember => ({
    provider_client_id: null, sealed_secret: null, import_connection_id: null, disconnect_connection_id: null,
    disconnect_queued: false, erasure_pending: false, erasure_queued: false, broker_links: {},
});

Deno.test('vault authenticates the owner and client, uses a fresh nonce, and reads old keys for rotation', async () => {
    const vault = createSnapTradeCredentialVault(keyRing)!;
    const owners = [account.userId, otherOwner];
    const plaintext = 'fixture-private-credential';
    const sealed = await vault.seal(plaintext, owners[0], clientId);
    assert.ok(!sealed.includes(plaintext));
    assert.notEqual(sealed, await vault.seal(plaintext, owners[0], clientId));
    assert.deepEqual(await vault.open(sealed, owners[0], clientId), { value: plaintext, rotate: false });
    await assert.rejects(vault.open(sealed, owners[1], clientId), { status: 503 });
    await assert.rejects(vault.open(sealed, owners[0], 'a-different-client'), { status: 503 });
    const parts = sealed.split('.');
    parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
    await assert.rejects(vault.open(parts.join('.'), owners[0], clientId), { status: 503 });
    for (const config of [undefined, 'not-json', '{"active":"a","keys":{"a":"invalid"}}', JSON.stringify({ active: 'b', keys: { a: oldKey } })]) {
        assert.equal(createSnapTradeCredentialVault(config), null);
    }
    const rotated = createSnapTradeCredentialVault(JSON.stringify({ active: 'b', keys: { a: oldKey, b: newKey } }))!;
    const opened = await rotated.open(sealed, owners[0], clientId);
    assert.deepEqual(opened, { value: plaintext, rotate: true });
    assert.match(await rotated.seal(opened.value, owners[0], clientId), /^v1\.b\./);
});

function setup(options: { registrationFails?: boolean; deletionFails?: boolean; openEnrollment?: boolean; uninvited?: boolean; webullEnabled?: boolean; extraOrigins?: string } = {}) {
    const config: Record<string, string> = {
        SNAPTRADE_BETA_ENABLED: 'true', SNAPTRADE_BETA_ORIGIN: origin, SNAPTRADE_BETA_KEYRING: keyRing,
        SNAPTRADE_PILOT_OWNER_ID: outsider, SNAPTRADE_CLIENT_ID: clientId, SNAPTRADE_CONSUMER_KEY: 'fixture-key',
        APP_ORIGIN: 'https://nvzn-journal.com',
        SNAPTRADE_BETA_OPEN_ENROLLMENT: String(options.openEnrollment ?? false),
        SNAPTRADE_WEBULL_ENABLED: String(options.webullEnabled ?? false),
        SNAPTRADE_BETA_EXTRA_ORIGINS: options.extraOrigins ?? '',
    };
    const env = (name: string) => config[name];
    const members = new Map([[account.userId, newMember()], [otherOwner, newMember()], [outsider, newMember()]]);
    if (options.uninvited) members.delete(otherOwner);
    const plans = new Map<string, string>();
    const paused = new Set<string>();
    const links = new Map<string, string>();
    const webullLinks = new Map<string, { id: string; slug: string; type: string; disabled?: boolean }>();
    const registered = new Map<string, string>();
    const consent = new Set<string>();
    const consentKey = (owner: string, version: string) => `${owner}/${version}`;
    const staged: { owner: string; broker: SnapTradePilotBroker; count: number }[] = [];
    const calls: string[] = [];
    const leases: string[] = [];
    const portalRedirects: string[] = [];
    const withMember: WithRobinhoodMember = async (owner, operation, work) => {
        leases.push(`${operation}/${owner}`);
        if (!members.has(owner) && operation !== 'session') {
            members.set(owner, { ...newMember(), erasure_pending: operation === 'erase' });
        }
        const state = members.get(owner);
        if (!state || (operation !== 'erase' && (state.erasure_pending || paused.has(owner)))) return null;
        return await work({ state, save: changes => Promise.resolve(void Object.assign(state, changes)),
            hasPreviouslyImported: broker => Promise.resolve(staged.some(row => row.owner === owner && row.broker === broker)) });
    };
    const providerId = (owner: string) => `nvzn-robinhood-beta-${owner}`;
    let unlinkFails = false;
    let accountsUnavailable = false;
    const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname.replace('/api/v1', '');
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const userId: string = body?.userId ?? url.searchParams.get('userId');
        calls.push(`${init?.method} ${path} ${userId}`);
        assert.equal(url.origin, 'https://api.snaptrade.com');
        assert.equal(url.searchParams.get('clientId'), clientId);
        if (path === '/snapTrade/registerUser') {
            assert.equal(url.searchParams.get('userSecret'), null);
            assert.equal(url.searchParams.get('userId'), null);
            assert.match(userId, /^nvzn-robinhood-beta-/);
            assert.ok([...consent].some(key => key.startsWith(`${userId.slice('nvzn-robinhood-beta-'.length)}/`)));
            assert.equal(registered.get(userId), undefined);
            const userSecret = `fixture-private-${userId}`;
            registered.set(userId, userSecret);
            if (options.registrationFails) throw new Error(userSecret);
            return Response.json({ userId, userSecret });
        }
        if (path === '/snapTrade/deleteUser') {
            assert.equal(init?.method, 'DELETE');
            assert.equal(url.searchParams.get('userSecret'), null);
            if (options.deletionFails) return Response.json({ error: 'private deletion error' }, { status: 503 });
            if (!registered.delete(userId)) return new Response(null, { status: 404 });
            return Response.json({ status: 'deleted' });
        }
        assert.equal(url.searchParams.get('userSecret'), registered.get(userId));
        const connection = links.get(userId);
        const webull = webullLinks.get(userId);
        if (path === '/authorizations') return Response.json([
            ...(connection ? [{ id: connection, type: 'read', disabled: false, brokerage: { slug: 'ROBINHOOD' } }] : []),
            ...(webull ? [{ id: webull.id, type: webull.type, disabled: webull.disabled ?? false, brokerage: { slug: webull.slug } }] : []),
        ]);
        if (path === '/snapTrade/login') {
            assert.equal(body.connectionType, 'read');
            assert.ok(body.broker === 'WEBULL' || body.broker === 'ROBINHOOD');
            assert.equal(new URL(body.customRedirect).pathname, body.broker === 'WEBULL' ? '/account/integrations/webull' : PILOT_ROUTE);
            portalRedirects.push(body.customRedirect);
            assert.equal(body.reconnect, body.broker === 'WEBULL' && webull?.disabled ? webull.id : undefined);
            return Response.json({ redirectURI: 'https://app.snaptrade.com/snapTrade/redeemToken?token=fixture' });
        }
        const accountId = userId === providerId(account.userId) ? account.providerAccountId : otherAccount;
        const investment = (id: string, connection_id: string) => ({
            id, connection_id, kind: 'investment', is_paper: false,
            sync_status: { transactions: { initial_sync_completed: true, last_successful_sync: window.endDate } },
        });
        if (path === '/accounts/all') return accountsUnavailable ? new Response(null, { status: 503 }) : Response.json({ results: [
            ...(connection ? [investment(accountId, connection)] : []),
            ...(webull ? [investment(webullAccount, webull.id)] : []),
        ] });
        const target = path === `/connection/${connection}` ? connection : path === `/connection/${webull?.id}` ? webull?.id : undefined;
        if (target) {
            assert.equal(init?.method, 'DELETE');
            return unlinkFails ? Response.json({ error: 'private vendor failure' }, { status: 503 }) : Response.json({ connection_id: target });
        }
        const transactionAccount = path === `/accounts/${webullAccount}/transactions` && webull ? webullAccount : accountId;
        assert.equal(path, `/accounts/${transactionAccount}/transactions`);
        return Response.json(await feed([transaction('fixture-fill')])({ accountId: transactionAccount, ...window, offset: 0, limit: 250 }));
    };
    const beta = createRobinhoodBetaAccess(env, withMember, fetcher);
    const handler = createRobinhoodPilotHandler({
        pilot: null, beta, appOrigin: env('APP_ORIGIN'),
        authenticate: jwt => Promise.resolve(jwt === 'first' ? account.userId : jwt === 'second' ? otherOwner : jwt === 'legacy' ? outsider : null),
        effectivePlan: owner => Promise.resolve(plans.get(owner) ?? 'premium'),
        history: {
            betaMembership: owner => Promise.resolve(!members.has(owner) ? 'new' :
                paused.has(owner) || members.get(owner)?.erasure_pending ? 'paused' : 'active'),
            listAccounts: () => Promise.resolve([]),
            listActivity: () => Promise.resolve({ rows: [], nextOffset: null }),
        },
        hasConsent: (owner, version) => Promise.resolve(consent.has(consentKey(owner, version))),
        recordConsent: (owner, version) => Promise.resolve(void consent.add(consentKey(owner, version))),
        stage: (scope, rows) => {
            assert.ok(scope.broker === 'webull' || scope.broker === 'robinhood');
            assert.equal(scope.providerAccountId, scope.broker === 'webull' ? webullAccount : scope.userId === account.userId ? account.providerAccountId : otherAccount);
            staged.push({ owner: scope.userId, broker: scope.broker, count: rows.length });
            return Promise.resolve({ accountId: firstLink, insertedCount: rows.length });
        },
        now: () => new Date('2026-12-03T00:00:00Z'),
    });
    return {
        env, config, withMember, fetcher, calls, leases, portalRedirects, members, staged, links, webullLinks, providerId, plans, paused,
        setUnlinkFailure: (value: boolean) => { unlinkFails = value; },
        makeAccountsUnavailable: () => { accountsUnavailable = true; },
        call: (body: unknown, token = 'first', requestOrigin = origin) => handler(new Request('https://test.invalid/robinhood-pilot', {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: requestOrigin, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        })),
    };
}

Deno.test('overview uses one owner-scoped lease and shares only that identity’s provider lists', async () => {
    const { call, calls, leases, links, webullLinks, providerId, makeAccountsUnavailable } = setup({ webullEnabled: true });
    const overview = { action: 'connection-overview' };
    assert.equal((await call(connect)).status, 200);
    assert.equal((await call(webullConnect)).status, 200);
    const vendorId = providerId(account.userId);
    links.set(vendorId, firstLink);
    webullLinks.set(vendorId, { id: webullLink, slug: 'WEBULL', type: 'read' });
    const start = calls.length;
    const leaseStart = leases.length;
    const response = await call(overview);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), [
        { broker: 'robinhood', phase: 'connected', accountCount: 1 },
        { broker: 'webull', phase: 'connected', accountCount: 1 },
    ]);
    assert.deepEqual(calls.slice(start), [`GET /authorizations ${vendorId}`, `GET /accounts/all ${vendorId}`]);
    assert.deepEqual(leases.slice(leaseStart), [`session/${account.userId}`]);

    assert.deepEqual(await (await call(overview, 'second')).json(), [
        { broker: 'robinhood', phase: 'connect', accountCount: 0 },
        { broker: 'webull', phase: 'connect', accountCount: 0 },
    ]);
    assert.equal(calls.length, start + 2);

    webullLinks.set(vendorId, { id: webullLink, slug: 'WEBULL', type: 'read', disabled: true });
    makeAccountsUnavailable();
    assert.deepEqual(await (await call(overview)).json(), [
        { broker: 'robinhood', phase: null, accountCount: 0 },
        { broker: 'webull', phase: 'reconnect', accountCount: 0 },
    ]);
    assert.deepEqual(calls.slice(start + 2), [`GET /authorizations ${vendorId}`, `GET /accounts/all ${vendorId}`]);
});

Deno.test('overview preserves the plan and preview gates and never enrolls an eligible new user', async () => {
    const { call, calls, leases, plans, members } = setup({ webullEnabled: true, openEnrollment: true, uninvited: true });
    const overview = { action: 'connection-overview' };
    assert.equal((await call(overview, 'second', 'https://nvzn-journal.com')).status, 404);
    assert.equal((await call(overview, 'anonymous')).status, 401);
    plans.set(otherOwner, 'free');
    assert.equal((await call(overview, 'second')).status, 403);
    plans.set(otherOwner, 'premium');
    assert.deepEqual(await (await call(overview, 'second')).json(), [
        { broker: 'robinhood', phase: 'connect', accountCount: 0 },
        { broker: 'webull', phase: 'connect', accountCount: 0 },
    ]);
    assert.equal(members.has(otherOwner), false);
    assert.deepEqual(leases, []);
    assert.deepEqual(calls, []);
});

Deno.test('extra local origins reuse beta connections without opening production or redirecting to another site', async () => {
    const local = ['http://localhost:4200', 'http://127.0.0.1:4200'];
    const wrong = ['https://nvzn-journal.com', 'http://localhost:4201', 'https://trade-journal-2go.pages.dev', 'https://outside.example'];
    const { call, calls, portalRedirects, plans } = setup({
        webullEnabled: true, openEnrollment: true, extraOrigins: [...local, ...wrong, '*'].join(', '),
    });
    for (const site of wrong.concat('https://other.trade-journal-2go.pages.dev')) {
        assert.equal((await call({ action: 'available-brokers' }, 'first', site)).status, 404);
        assert.equal((await call(webullConnect, 'first', site)).status, 404);
    }
    plans.set(account.userId, 'free');
    assert.equal((await call(webullConnect, 'first', local[0])).status, 403);
    assert.equal(calls.length, 0);
    plans.set(account.userId, 'premium');
    for (const site of [origin, ...local]) {
        assert.deepEqual(await (await call({ action: 'available-brokers' }, 'first', site)).json(), ['robinhood', 'webull']);
        assert.equal((await call(webullConnect, 'first', site)).status, 200);
    }
    assert.deepEqual(portalRedirects, [origin, ...local].map(site => `${site}/account/integrations/webull`));
    assert.equal(calls.filter(value => value.startsWith('POST /snapTrade/registerUser')).length, 1);
});

Deno.test('unlisted enrollment requires a broker plan and consent, and does not change the preview origin', async () => {
    const { call, calls, members, plans, paused } = setup({ openEnrollment: true, uninvited: true });
    assert.equal((await call(connect, 'second', 'https://nvzn-journal.com')).status, 404);
    plans.set(otherOwner, 'free');
    for (const request of [{ action: 'status' }, connect, importRequest, { action: 'saved-accounts' }]) {
        assert.equal((await call(request, 'second')).status, 403);
    }
    for (const plan of ['premium', 'premium_plus', 'lifetime', 'admin']) {
        plans.set(otherOwner, plan);
        assert.equal((await (await call({ action: 'status' }, 'second')).json()).phase, 'connect');
    }
    assert.equal((await call({ action: 'saved-accounts' }, 'second')).status, 404);
    assert.equal((await call({ ...connect, termsVersion: 'old' }, 'second')).status, 400);
    assert.equal((await call({ ...connect, userId: account.userId }, 'second')).status, 400);
    assert.equal(members.has(otherOwner), false);
    assert.equal(calls.length, 0);
    plans.set(otherOwner, 'lifetime');
    assert.equal((await call(connect, 'second')).status, 200);
    assert.ok(members.get(otherOwner)?.sealed_secret);
    assert.equal(calls.filter(value => value.startsWith('POST /snapTrade/registerUser')).length, 1);
    assert.equal((await call({ action: 'saved-accounts' }, 'second')).status, 200);
    plans.set(otherOwner, 'free');
    const callCount = calls.length;
    assert.equal((await call({ action: 'saved-accounts' }, 'second')).status, 403);
    assert.equal((await call(connect, 'second')).status, 403);
    plans.set(otherOwner, 'premium');
    paused.add(otherOwner);
    assert.equal((await call({ action: 'status' }, 'second')).status, 404);
    assert.equal((await call(connect, 'second')).status, 404);
    assert.equal(calls.length, callCount);
});

Deno.test('the enrollment flag defaults off and a deletion tombstone prevents a late connection', async () => {
    const closed = setup({ uninvited: true });
    assert.equal((await closed.call(connect, 'second')).status, 404);
    assert.equal(closed.members.has(otherOwner), false);
    const open = setup({ openEnrollment: true, uninvited: true });
    await queueRobinhoodBetaErasure(otherOwner, open.env, open.withMember, open.fetcher);
    assert.equal(open.members.get(otherOwner)?.erasure_queued, true);
    assert.equal((await open.call(connect, 'second')).status, 404);
    assert.equal(open.calls.length, 0);
});

Deno.test('Webull is separately gated and status does not enroll a new user', async () => {
    const disabled = setup({ openEnrollment: true });
    assert.equal((await disabled.call(webullConnect)).status, 404);
    assert.deepEqual(disabled.calls, []);

    const { call, calls, members, plans } = setup({ openEnrollment: true, uninvited: true, webullEnabled: true });
    const status = { action: 'status', broker: 'webull' };
    assert.equal((await call(webullConnect, 'second', 'https://nvzn-journal.com')).status, 404);
    assert.equal((await call(webullConnect, 'anonymous')).status, 401);
    plans.set(otherOwner, 'free');
    assert.equal((await call(webullConnect, 'second')).status, 403);
    plans.set(otherOwner, 'premium');
    assert.deepEqual(await (await call(status, 'second')).json(), {
        phase: 'connect', termsVersion: SNAPTRADE_PILOTS.webull.termsVersion, accounts: [],
    });
    assert.equal((await call({ ...webullConnect, termsVersion: PILOT_TERMS_VERSION }, 'second')).status, 400);
    assert.equal((await call({ ...webullConnect, broker: 'WEBULL-CANADA' }, 'second')).status, 400);
    assert.equal((await call({ ...webullConnect, redirect: 'https://untrusted.test' }, 'second')).status, 400);
    assert.equal(members.has(otherOwner), false);
    assert.deepEqual(calls, []);
    assert.equal((await call(webullConnect, 'second')).status, 200);
    assert.ok(members.get(otherOwner)?.sealed_secret);
    // A legacy owner may use the shared enrollment for Webull, not for a second Robinhood identity.
    assert.equal((await call(webullConnect, 'legacy')).status, 200);
    assert.equal((await call(connect, 'legacy')).status, 404);
});

Deno.test('chooser discovers only eligible preview brokers without enrolling or contacting SnapTrade', async () => {
    const request = { action: 'available-brokers' };
    const open = setup({ openEnrollment: true, uninvited: true, webullEnabled: true });
    assert.equal((await open.call(request, 'second', 'https://nvzn-journal.com')).status, 404);
    assert.equal((await open.call(request, 'anonymous')).status, 401);
    open.plans.set(otherOwner, 'free');
    assert.equal((await open.call(request, 'second')).status, 403);
    open.plans.set(otherOwner, 'premium');
    assert.deepEqual(await (await open.call(request, 'second')).json(), ['robinhood', 'webull']);
    assert.equal((await open.call({ ...request, broker: 'webull' }, 'second')).status, 400);
    assert.equal(open.members.has(otherOwner), false);
    open.paused.add(account.userId);
    assert.deepEqual(await (await open.call(request)).json(), []);
    assert.deepEqual(open.calls, []);

    const closed = setup({ uninvited: true });
    assert.deepEqual(await (await closed.call(request, 'second')).json(), []);
    assert.deepEqual(await (await closed.call(request)).json(), ['robinhood']);
    assert.deepEqual(closed.calls, []);
});

Deno.test('Webull imports and disconnects independently of Robinhood under one SnapTrade identity', async () => {
    const { call, calls, members, staged, links, webullLinks, providerId } = setup({ webullEnabled: true });
    const user = providerId(account.userId);
    const status = { action: 'status', broker: 'webull' };
    const importWebull = { ...importRequest, broker: 'webull', accountId: webullAccount };
    assert.equal((await call(connect)).status, 200);
    links.set(user, firstLink);
    assert.equal((await call(importRequest)).status, 200);
    assert.equal((await call(importWebull)).status, 403);
    assert.equal((await call(webullConnect)).status, 200);
    assert.equal(calls.filter(call => call.startsWith('POST /snapTrade/registerUser')).length, 1);

    for (const [slug, type] of [['WEBULL-CANADA', 'read'], ['WEBULL', 'trade']]) {
        webullLinks.set(user, { id: webullLink, slug, type });
        assert.equal((await call(importWebull)).status, 409);
    }
    webullLinks.set(user, { id: firstLink, slug: 'WEBULL', type: 'read' });
    assert.equal((await call(importWebull)).status, 502);
    webullLinks.set(user, { id: webullLink, slug: 'WEBULL', type: 'read', disabled: true });
    assert.equal((await (await call(status)).json()).phase, 'reconnect');
    assert.equal((await call(webullConnect)).status, 200);
    webullLinks.set(user, { id: webullLink, slug: 'WEBULL', type: 'read' });

    const response = await (await call(status)).json();
    assert.deepEqual(response.accounts.map((row: { id: string; label: string }) => [row.id, row.label]), [[webullAccount, 'Webull US investment account 1']]);
    assert.equal((await call({ ...importWebull, accountId: account.providerAccountId })).status, 409);
    assert.equal((await call({ ...importRequest, accountId: webullAccount })).status, 409);
    assert.equal((await call(importWebull)).status, 200);
    assert.deepEqual(staged, ['robinhood', 'webull'].map(broker => ({ owner: account.userId, broker, count: 1 })));

    assert.equal((await call({ ...disconnect, broker: 'webull' })).status, 200);
    assert.equal(calls.at(-1), `DELETE /connection/${webullLink} ${user}`);
    assert.equal((await call(importWebull)).status, 409);
    assert.equal((await (await call({ action: 'status' })).json()).phase, 'connected');
    webullLinks.delete(user);
    assert.equal((await (await call(status)).json()).phase, 'connect');
    const member = members.get(account.userId)!;
    assert.equal(member.import_connection_id, firstLink);
    assert.equal(member.disconnect_connection_id, null);
    assert.deepEqual(member.broker_links.webull, {
        import_connection_id: webullLink, disconnect_connection_id: null, disconnect_queued: false,
    });
    webullLinks.set(user, { id: replacement, slug: 'WEBULL', type: 'read' });
    assert.equal((await call(importWebull)).status, 409);
    assert.equal(staged.length, 2);
});

Deno.test('beta requires the exact approved origin, opt-in, and isolated credentials per invited user', async () => {
    const { config, withMember, env, call, calls, links, providerId, members, staged } = setup();
    for (const invalid of ['https://evil.invalid', 'https://nvzn-journal.com', 'https://other.trade-journal-2go.pages.dev']) {
        assert.equal((await call(connect, 'first', invalid)).status, 404);
    }
    assert.equal((await call(connect, 'legacy')).status, 404);
    assert.equal((await call(connect, 'anonymous')).status, 401);
    assert.equal((await call({ ...connect, ownerId: otherOwner })).status, 400);
    assert.equal((await call({ ...connect, agreeToTerms: false })).status, 400);
    assert.equal((await call(importRequest)).status, 403);
    assert.equal((await (await call({ action: 'status' })).json()).phase, 'connect');
    assert.equal(calls.length, 0);
    for (const disallowed of [config.APP_ORIGIN, 'https://trade-journal-2go.pages.dev']) {
        assert.equal(createRobinhoodBetaAccess(name => name === 'SNAPTRADE_BETA_ORIGIN' ? disallowed : env(name), withMember), null);
    }
    assert.equal(createRobinhoodBetaAccess(name => name === 'SNAPTRADE_BETA_ENABLED' ? 'false' : env(name), withMember), null);

    for (const [token, owner] of [['first', account.userId], ['second', otherOwner]]) {
        const connected = await call(connect, token);
        assert.equal(connected.status, 200);
        assert.ok(!(await connected.text()).includes('fixture-private-'));
        assert.match(members.get(owner)!.sealed_secret!, /^v1\.a\./);
        links.set(providerId(owner), firstLink);
    }
    assert.notEqual(members.get(account.userId)!.sealed_secret, members.get(otherOwner)!.sealed_secret);
    assert.equal((await call(connect)).status, 200);
    assert.equal(calls.filter(call => call.startsWith('POST /snapTrade/registerUser')).length, 2);
    assert.equal((await call({ ...importRequest, accountId: otherAccount })).status, 409);
    assert.equal((await call(importRequest, 'second')).status, 409);
    assert.equal((await call(importRequest)).status, 200);
    assert.equal((await call({ ...importRequest, accountId: otherAccount }, 'second')).status, 200);
    assert.deepEqual(staged, [{ owner: account.userId, broker: 'robinhood', count: 1 }, { owner: otherOwner, broker: 'robinhood', count: 1 }]);
});

Deno.test('an interrupted enrollment is not retried and the lost provider identity can still be erased', async () => {
    const { call, calls, env, withMember, fetcher, members, providerId } = setup({ registrationFails: true });
    const failed = await call(connect);
    assert.equal(failed.status, 502);
    assert.ok(!(await failed.text()).includes('fixture-private-'));
    assert.equal(members.get(account.userId)?.provider_client_id, clientId);
    assert.equal(members.get(account.userId)?.sealed_secret, null);
    assert.equal((await call(connect)).status, 409);
    assert.deepEqual(calls, [`POST /snapTrade/registerUser ${providerId(account.userId)}`]);
    await queueRobinhoodBetaErasure(account.userId, env, withMember, fetcher);
    assert.equal(calls.at(-1), `DELETE /snapTrade/deleteUser ${providerId(account.userId)}`);
    assert.equal(members.get(account.userId)?.erasure_queued, true);
});

Deno.test('disconnect blocks writes and only finishes after a fresh provider listing; history and its namespace remain', async () => {
    const { call, calls, members, staged, links, providerId, setUnlinkFailure } = setup();
    await call(connect);
    links.set(providerId(account.userId), firstLink);
    assert.equal((await call(importRequest)).status, 200);
    assert.equal(members.get(account.userId)?.import_connection_id, firstLink);
    assert.equal((await call({ ...disconnect, connectionId: replacement })).status, 400);
    assert.equal((await call({ ...disconnect, confirmed: false })).status, 400);
    setUnlinkFailure(true);
    const pending = { phase: 'disconnecting', canDisconnect: true, termsVersion: PILOT_TERMS_VERSION, accounts: [] };
    assert.deepEqual(await (await call(disconnect)).json(), pending);
    assert.equal((await call(importRequest)).status, 409);
    assert.equal((await call(connect)).status, 409);
    setUnlinkFailure(false);
    assert.deepEqual(await (await call(disconnect)).json(), { ...pending, canDisconnect: false });
    assert.deepEqual(await (await call({ action: 'status' })).json(), { ...pending, canDisconnect: false });
    await call(disconnect);
    assert.equal(calls.filter(call => call.startsWith('DELETE /connection/')).length, 2);
    links.delete(providerId(account.userId));
    assert.equal((await (await call({ action: 'status' })).json()).phase, 'connect');
    assert.equal(members.get(account.userId)?.disconnect_connection_id, null);
    links.set(providerId(account.userId), replacement);
    const duplicate = await call(importRequest);
    assert.equal(duplicate.status, 409);
    assert.match((await duplicate.json()).error, /saved history is safe/);
    assert.deepEqual(staged, [{ owner: account.userId, broker: 'robinhood', count: 1 }]);
    assert.equal(members.get(account.userId)?.import_connection_id, firstLink);
});

Deno.test('explicit account erasure is idempotent with beta off and retains local credentials on vendor failure', async () => {
    const success = setup();
    await success.call(connect);
    success.config.SNAPTRADE_BETA_ENABLED = 'false';
    await queueRobinhoodBetaErasure(account.userId, success.env, success.withMember, success.fetcher);
    await queueRobinhoodBetaErasure(account.userId, success.env, success.withMember, success.fetcher);
    await queueRobinhoodBetaErasure(otherOwner, success.env, success.withMember, success.fetcher);
    assert.equal(success.calls.filter(call => call.startsWith('DELETE')).length, 1);
    assert.equal(success.members.get(account.userId)?.erasure_pending, true);
    assert.equal(success.members.get(account.userId)?.sealed_secret, null);

    const failed = setup({ deletionFails: true });
    await failed.call(connect);
    const sealed = failed.members.get(account.userId)?.sealed_secret;
    assert.ok(sealed);
    await assert.rejects(queueRobinhoodBetaErasure(account.userId, failed.env, failed.withMember, failed.fetcher), { status: 502 });
    assert.equal(failed.members.get(account.userId)?.erasure_pending, true);
    assert.equal(failed.members.get(account.userId)?.erasure_queued, false);
    assert.equal(failed.members.get(account.userId)?.sealed_secret, sealed);
    assert.equal((await failed.call({ action: 'status' })).status, 404);
});
