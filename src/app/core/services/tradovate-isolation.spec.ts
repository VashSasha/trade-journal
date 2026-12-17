import { signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom, from, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { AuthService } from './auth.service';
import { SupabaseService } from './supabase.service';
import { UserSessionService } from './user-session.service';
import { UserDataRepo } from './user-data/user-data.repo';
import { AccessPolicyService } from './access-policy.service';
import { TradingAccountsService } from './trading-accounts.service';
import { TradovateConnection, TradovateService } from './tradovate.service';

const CACHE = 'tj_cache_tradovate_connections';
const OWNER = 'tj_cache_tradovate_owner';
const ACTIVE = 'tj_cache_tradovate_active';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => resolve = done);
    return { promise, resolve };
}

function connection(id = 'valid', expired = false): TradovateConnection {
    return {
        id, name: id, token: `dummy-${id}`, mdToken: `dummy-md-${id}`,
        tokenExpiresAt: new Date(Date.now() + (expired ? -60_000 : 3_600_000)).toISOString(),
        config: { authMode: 'direct', environment: 'demo', username: 'fixture' },
        accounts: [{ id: 12, userId: 34, name: 'Fixture account', active: true, accountType: 'Customer' }],
        createdAt: new Date().toISOString(),
    };
}

function cache(owner: string | null, connections = [connection('expired', true), connection()]) {
    localStorage.setItem(CACHE, JSON.stringify(connections));
    localStorage.setItem(ACTIVE, 'valid');
    if (owner) localStorage.setItem(OWNER, owner);
}

function setup(userId: string, authReady = Promise.resolve()) {
    type Session = { user: { id: string } } | null;
    const session = signal<Session>({ user: { id: userId } });
    const callbacks: ((event: string, session: Session) => void)[] = [];
    const unsubscribe = vi.fn();
    const client = { auth: {
        getSession: async () => ({ data: { session: session() } }),
        onAuthStateChange: (cb: typeof callbacks[number]) => {
            callbacks.push(cb);
            return { data: { subscription: { unsubscribe } } };
        },
    } };
    const repo = {
        flushQueue: vi.fn(async () => undefined),
        fetchConnections: vi.fn<() => Promise<unknown[]>>(async () => []),
        queueConnectionUpserts: vi.fn(),
    };
    const http = { get: vi.fn(), post: vi.fn() };
    const snapshots = { recordAccounts: vi.fn((_id, accounts) => accounts), recordBalances: vi.fn() };
    TestBed.configureTestingModule({ providers: [
        TradovateService, UserSessionService,
        { provide: AuthService, useValue: { session, authReady } },
        { provide: SupabaseService, useValue: { client } },
        { provide: HttpClient, useValue: http },
        { provide: UserDataRepo, useValue: repo },
        { provide: TradingAccountsService, useValue: snapshots },
        { provide: AccessPolicyService, useValue: {
            assertAction: vi.fn(), canAct: () => true,
            capture: () => TestBed.inject(UserSessionService).capture(),
        } },
    ] });
    const service = TestBed.inject(TradovateService);
    const users = TestBed.inject(UserSessionService);
    return { service, users, repo, http, snapshots, unsubscribe, session,
        changeUser(id: string | null) {
            session.set(id ? { user: { id } } : null);
            callbacks.forEach(cb => cb(id ? 'SIGNED_IN' : 'SIGNED_OUT', session()));
        },
    };
}

async function settle() {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    TestBed.tick();
}

describe('Tradovate credential owner isolation', () => {
    beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
    afterEach(() => {
        TestBed.resetTestingModule();
        vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear();
    });

    it('waits for restored authentication before exposing credentials or scheduling expiry', async () => {
        cache('A');
        const ready = deferred<void>();
        const { service, repo, http } = setup('A', ready.promise);
        await settle();
        expect(service.connections()).toEqual([]);
        expect(service.activeConnection()).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        expect(repo.fetchConnections).not.toHaveBeenCalled();
        expect(http.get).not.toHaveBeenCalled();
        ready.resolve(); await settle();
        expect(service.connections()).toHaveLength(2);
        expect(service.activeConnection()?.token).toBe('dummy-valid');
    });

    it('does not relabel mixed expired/live foreign credentials or push them as the next user', async () => {
        cache('A');
        const original = localStorage.getItem(CACHE);
        const { service, repo, http } = setup('B');
        await settle();
        expect(service.connections()).toEqual([]);
        expect(service.settingsConnections()).toEqual([]);
        expect(service.accounts()).toEqual([]);
        expect(service.activeConnection()).toBeNull();
        expect(localStorage.getItem(OWNER)).toBe('A');
        expect(localStorage.getItem(CACHE)).toBe(original);
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(http.get).not.toHaveBeenCalled();
    });

    it('does not attach a foreign token to a cloud connection with the same id', async () => {
        cache('A');
        const { service, repo } = setup('B');
        repo.fetchConnections.mockResolvedValue([{ connection_id: 'valid', data: { name: 'B account' }, is_active: true }]);
        await settle();
        expect(service.connections()[0].name).toBe('B account');
        expect(service.connections()[0].token).toBe('');
        expect(service.connections()[0].mdToken).toBeUndefined();
        expect(service.connections()[0].accounts).toEqual([]);
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
    });

    it('rejects an interleaved cache write whose embedded owner differs from the separate marker', async () => {
        cache('B');
        localStorage.setItem(CACHE, JSON.stringify({ version: 1, owner: 'A', connections: [connection()] }));
        const { service, repo } = setup('B'); await settle();
        expect(service.connections()).toEqual([]);
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('restores a same-owner atomic cache after a reload', async () => {
        cache('A');
        localStorage.setItem(CACHE, JSON.stringify({ version: 1, owner: 'A', connections: [connection()] }));
        const { service } = setup('A'); await settle();
        expect(service.activeConnection()?.token).toBe('dummy-valid');
        expect(JSON.parse(localStorage.getItem(CACHE)!)).toMatchObject({ version: 1, owner: 'A' });
    });

    it('keeps same-owner cached connections usable offline and expires only their stale token', async () => {
        cache('A');
        const { service, repo } = setup('A');
        repo.fetchConnections.mockRejectedValue(new Error('offline'));
        await settle();
        expect(service.activeConnection()?.token).toBe('dummy-valid');
        expect(service.connections().find(c => c.id === 'expired')?.token).toBe('');
        expect(localStorage.getItem(OWNER)).toBe('A');
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(1);
        repo.fetchConnections.mockResolvedValue([]);
        window.dispatchEvent(new Event('online')); await settle();
        expect(repo.fetchConnections).toHaveBeenCalledTimes(2);
        expect(repo.queueConnectionUpserts).toHaveBeenCalledOnce();
        const metadata = JSON.stringify(repo.queueConnectionUpserts.mock.calls[0]);
        expect(metadata).not.toContain('dummy-');
    });

    it('quarantines ownerless and pre-cloud credentials without importing or erasing them', async () => {
        cache(null);
        localStorage.setItem('tradovate_connections', JSON.stringify([connection('legacy')]));
        localStorage.setItem('tradovate_token', 'dummy-unowned');
        localStorage.setItem('tradovate_config', JSON.stringify({ username: 'legacy' }));
        const snapshot = Object.entries(localStorage);
        const { service, repo } = setup('B'); await settle();
        expect(service.connections()).toEqual([]);
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        expect(Object.entries(localStorage)).toEqual(snapshot);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('clears visible data and timers on a cross-tab user change and ignores the previous cloud response', async () => {
        cache('A');
        const oldRead = deferred<unknown[]>();
        const { service, repo, changeUser } = setup('A');
        repo.fetchConnections.mockReturnValueOnce(oldRead.promise);
        await settle();
        expect(service.connections()).toHaveLength(2);
        changeUser('B');
        expect(service.connections()).toEqual([]);
        expect(service.accounts()).toEqual([]);
        await vi.advanceTimersByTimeAsync(0); await settle();
        oldRead.resolve([{ connection_id: 'stale', data: { name: 'A private' }, is_active: true }]);
        await settle();
        expect(service.connections()).toEqual([]);
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('hides credentials on local logout even without a successful remote sign-out event', async () => {
        cache('A');
        const { service, users, repo } = setup('A'); await settle();
        repo.queueConnectionUpserts.mockClear();
        users.clear();
        expect(service.connections()).toEqual([]);
        expect(service.activeConnection()).toBeNull();
        service.markConnectionExpired('valid');
        service.updateConnectionSyncTime('valid');
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        await settle();
        expect(localStorage.getItem(CACHE)).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('ignores an in-flight token renewal after switching users', async () => {
        const nearExpiry = connection();
        nearExpiry.tokenExpiresAt = new Date(Date.now() + 120_000).toISOString();
        cache('A', [nearExpiry]);
        const { service, repo, http, changeUser } = setup('A'); await settle();
        const response = deferred<{ accessToken: string; expirationTime: string }>();
        http.get.mockReturnValue(from(response.promise));
        const pending = service.ensureFreshToken('valid');
        expect(http.get).toHaveBeenCalledOnce();
        changeUser('B');
        await vi.advanceTimersByTimeAsync(0); await settle();
        repo.queueConnectionUpserts.mockClear();
        response.resolve({ accessToken: 'dummy-renewed-A', expirationTime: new Date(Date.now() + 90 * 60_000).toISOString() });
        await pending; await settle();
        expect(service.connections()).toEqual([]);
        expect(localStorage.getItem(CACHE)).not.toContain('dummy-renewed-A');
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
    });

    it('uses GET and shares an approaching-expiry renewal between wake and sync', async () => {
        const nearExpiry = connection();
        nearExpiry.config.environment = 'live';
        nearExpiry.tokenExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
        cache('A', [nearExpiry]);
        const { service, repo, http } = setup('A'); await settle();
        repo.queueConnectionUpserts.mockClear();
        const response = deferred<{ accessToken: string; expirationTime: string }>();
        http.get.mockReturnValue(from(response.promise));
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('online'));
        const syncing = service.ensureFreshToken('valid');
        expect(http.get).toHaveBeenCalledOnce();
        const [url, options] = http.get.mock.calls[0];
        expect(url).toMatch(/live\.tradovateapi\.com\/v1\/auth\/renewAccessToken$/);
        expect(options.headers.get('Authorization')).toBe('Bearer dummy-valid');
        expect(http.post).not.toHaveBeenCalled();

        const expirationTime = new Date(Date.now() + 90 * 60_000).toISOString();
        response.resolve({ accessToken: 'dummy-renewed', expirationTime });
        await syncing;
        expect(service.activeConnection()).toMatchObject({ id: 'valid', token: 'dummy-renewed',
            tokenExpiresAt: expirationTime, mdToken: nearExpiry.mdToken, accounts: nearExpiry.accounts });
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(1);
    });

    it('retries a transient renewal failure and only clears credentials on auth rejection', async () => {
        const nearExpiry = connection();
        nearExpiry.tokenExpiresAt = new Date(Date.now() + 2 * 60_000).toISOString();
        cache('A', [nearExpiry]);
        const { service, http } = setup('A'); await settle();
        http.get.mockReturnValueOnce(throwError(() => ({ status: 503 })))
            .mockReturnValueOnce(throwError(() => ({ status: 401 })));
        await service.ensureFreshToken('valid');
        expect(service.activeConnection()?.token).toBe(nearExpiry.token);
        expect(service.expiredConnectionIds()).toEqual([]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(http.get).toHaveBeenCalledTimes(2);
        expect(service.activeConnection()).toMatchObject({ id: 'valid', token: '', accounts: nearExpiry.accounts });
        expect(service.expiredConnectionIds()).toEqual(['valid']);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('leaves a newer reconnect intact after an older renewal or account read fails', async () => {
        const nearExpiry = connection();
        nearExpiry.tokenExpiresAt = new Date(Date.now() + 2 * 60_000).toISOString();
        cache('A', [nearExpiry]);
        const { service, http } = setup('A'); await settle();
        const oldRenewal = deferred<void>();
        const oldRead = deferred<void>();
        const denied = { status: 401 };
        const failAfter = (gate: Promise<void>) => from(gate.then(() => { throw denied; }));
        http.get.mockReturnValueOnce(failAfter(oldRenewal.promise)).mockReturnValueOnce(failAfter(oldRead.promise));
        const pending = service.ensureFreshToken('valid');
        const accounts = expect(firstValueFrom(service.getAccountsForConnection(service.activeConnection()!))).rejects.toEqual(denied);
        service.updateConnectionToken('valid', 'dummy-new-login', new Date(Date.now() + 90 * 60_000).toISOString());
        oldRenewal.resolve(); oldRead.resolve();
        await Promise.all([pending, accounts]);
        expect(service.activeConnection()?.token).toBe('dummy-new-login');
        expect(service.expiredConnectionIds()).toEqual([]);
    });

    it('does not expire a different active account when an older read is rejected', async () => {
        cache('A', [connection(), connection('other')]);
        const { service, http } = setup('A'); await settle();
        const read = deferred<void>();
        http.get.mockReturnValue(from(read.promise.then(() => { throw { status: 401 }; })));
        const pending = expect(firstValueFrom(service.getCashBalances())).rejects.toMatchObject({ status: 401 });
        service.setActiveConnection('other');
        read.resolve();
        await pending;
        expect(service.activeConnection()?.token).toBe('dummy-other');
        expect(service.expiredConnectionIds()).toEqual(['valid']);
    });

    it('does not populate the active account cache with a previous connection’s response', async () => {
        cache('A', [connection(), connection('other')]);
        const { service, http } = setup('A'); await settle();
        const read = deferred<TradovateConnection['accounts']>();
        http.get.mockReturnValue(from(read.promise));
        const pending = expect(firstValueFrom(service.getAccounts())).rejects.toThrow(/connection changed/i);
        service.setActiveConnection('other');
        read.resolve(connection().accounts);
        await pending;
        expect(service.accounts()).toEqual([]);
    });

    it('never resumes a delayed Performance ticket under the next journal user', async () => {
        cache('A', [connection()]);
        const { service, http, changeUser } = setup('A'); await settle();
        http.post.mockReturnValueOnce(of('{"p-ticket":"fixture","p-time":2}')).mockReturnValue(of(''));
        const result = firstValueFrom(service.getPerformanceTrades(
            new Date(), new Date(), 'Fixture account', 12, 0, undefined, service.activeConnection()!,
        )).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(1);
        expect(http.post).toHaveBeenCalledOnce();
        changeUser('B'); await settle();
        await vi.advanceTimersByTimeAsync(5000);
        expect(http.post).toHaveBeenCalledOnce();
        expect(await result).toMatchObject({ message: expect.stringMatching(/session changed/i) });
    });

    it('stops a queued Orders poll when the active broker changes', async () => {
        cache('A', [connection(), connection('other')]);
        const { service, http } = setup('A'); await settle();
        http.post.mockReturnValue(of('{"reportId":42}'));
        http.get.mockReturnValue(of({ status: 'Failed' }));
        const result = firstValueFrom(service.getHistoricalReportsAPI(new Date())).catch((error: Error) => error);
        service.setActiveConnection('other');
        await vi.advanceTimersByTimeAsync(1000);
        expect(http.get).not.toHaveBeenCalled();
        expect(await result).toMatchObject({ message: expect.stringMatching(/connection changed/i) });
    });

    it('polls once at the requested delay for an unchanged, explicitly selected connection', async () => {
        cache('A', [connection(), connection('other')]);
        const { service, http } = setup('A'); await settle();
        http.post.mockReturnValueOnce(of('{"p-ticket":"fixture","p-time":3}'))
            .mockReturnValueOnce(of('<div class="performance-chart"><h5>Trades</h5><table><tbody></tbody></table></div>'));
        const result = firstValueFrom(service.getPerformanceTrades(
            new Date(), new Date(), 'Fixture account', 12, 0, undefined, service.activeConnection()!,
        ));
        await vi.advanceTimersByTimeAsync(1);
        service.setActiveConnection('other');
        await vi.advanceTimersByTimeAsync(2998);
        expect(http.post).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(5);
        expect(http.post).toHaveBeenCalledTimes(2);
        const headers = http.post.mock.calls[1][2].headers;
        expect(headers.get('p-ticket')).toBe('fixture');
        expect(headers.get('Authorization')).toBe('Bearer dummy-valid');
        expect(await result).toEqual([]);
    });

    it('does not try to renew an already expired token when the app wakes', async () => {
        cache('A', [connection()]);
        const { service, http } = setup('A'); await settle();
        vi.setSystemTime(Date.now() + 61 * 60_000);
        window.dispatchEvent(new Event('online'));
        expect(http.get).not.toHaveBeenCalled();
        expect(service.expiredConnectionIds()).toEqual(['valid']);
    });

    it('shares concurrent reads and persistence for each broker endpoint, with no stale cache', async () => {
        cache('A', [connection()]);
        const { service, http, snapshots } = setup('A'); await settle();
        const conn = service.connections()[0];
        const accountReply = deferred<typeof conn.accounts>();
        const balanceReply = deferred<{ id: number; accountId: number; amount: number }[]>();
        const balances = [{ id: 1, accountId: 12, amount: 25000 }];
        http.get.mockImplementation((url: string) => from(url.endsWith('/account/list')
            ? accountReply.promise : balanceReply.promise));

        const accountsA = firstValueFrom(service.getAccountsForConnection(conn));
        const accountsB = firstValueFrom(service.getAccountsForConnection(conn));
        const balancesA = firstValueFrom(service.getCashBalancesForConnection(conn));
        const balancesB = firstValueFrom(service.getCashBalancesForConnection(conn));
        expect(http.get).toHaveBeenCalledTimes(2);
        accountReply.resolve(conn.accounts);
        balanceReply.resolve(balances);

        await expect(Promise.all([accountsA, accountsB])).resolves.toEqual([conn.accounts, conn.accounts]);
        await expect(Promise.all([balancesA, balancesB])).resolves.toEqual([balances, balances]);
        expect(snapshots.recordAccounts).toHaveBeenCalledOnce();
        expect(snapshots.recordBalances).toHaveBeenCalledOnce();
        await firstValueFrom(service.getAccountsForConnection(conn));
        expect(http.get).toHaveBeenCalledTimes(3);
    });

    it('allows a fresh broker read after a failed request', async () => {
        cache('A', [connection()]);
        const { service, http, snapshots } = setup('A'); await settle();
        const conn = service.connections()[0];
        http.get.mockReturnValueOnce(throwError(() => new Error('Offline'))).mockReturnValueOnce(of(conn.accounts));
        const request = service.getAccountsForConnection(conn);
        await expect(firstValueFrom(request)).rejects.toThrow('Offline');
        await expect(firstValueFrom(request)).resolves.toEqual(conn.accounts);
        expect(http.get).toHaveBeenCalledTimes(2);
        expect(snapshots.recordAccounts).toHaveBeenCalledOnce();
    });

    it('does not reuse or apply a pending snapshot after the journal user changes', async () => {
        cache('A', [connection()]);
        const { service, http, snapshots, changeUser } = setup('A'); await settle();
        const old = service.connections()[0];
        const delayed = deferred<typeof old.accounts>();
        http.get.mockReturnValueOnce(from(delayed.promise));
        const request = service.getAccountsForConnection(old);
        const rejected = expect(firstValueFrom(request)).rejects.toThrow('session changed');
        changeUser('B');
        await vi.advanceTimersByTimeAsync(0); await settle();
        delayed.resolve(old.accounts);
        await rejected;
        await expect(firstValueFrom(request)).rejects.toThrow('session changed');
        expect(http.get).toHaveBeenCalledOnce();
        expect(snapshots.recordAccounts).not.toHaveBeenCalled();
    });

    it('persists a newly connected broker only for the established owner without cloud tokens', async () => {
        cache('A');
        const { service, repo } = setup('B'); await settle();
        service.addConnection('B new', 'dummy-B-token', { authMode: 'direct', environment: 'demo' });
        expect(localStorage.getItem(OWNER)).toBe('B');
        expect(JSON.parse(localStorage.getItem(CACHE)!)).toMatchObject({ version: 1, owner: 'B' });
        expect(localStorage.getItem(CACHE)).not.toContain('dummy-valid');
        expect(service.connections()).toHaveLength(1);
        const rows = repo.queueConnectionUpserts.mock.calls[0][0];
        expect(rows[0].data).not.toHaveProperty('token');
        expect(rows[0].data).not.toHaveProperty('mdToken');
    });

    it('reuses a saved login in the same environment without dropping its history', async () => {
        const saved = { ...connection('broker', true), lastSyncedAt: '2026-09-01T00:00:00Z' };
        cache('A', [saved]);
        const { service, repo, http } = setup('A'); await settle();
        http.post.mockReturnValue(of({ d: { access_token: 'dummy-reauth' } }));
        const { connectionId } = await firstValueFrom(service.simpleLogin('fixture', 'test-password', 'Broker', 'demo'));
        expect(connectionId).toBe(saved.id);
        expect(service.connections()).toMatchObject([{
            id: saved.id, accounts: saved.accounts, lastSyncedAt: saved.lastSyncedAt,
            token: 'dummy-reauth', tokenExpiresAt: undefined,
        }]);
        expect(service.expiredConnections()).toEqual([]);
        expect(JSON.stringify(repo.queueConnectionUpserts.mock.calls)).not.toMatch(/test-password|dummy-reauth/);

        const live = await firstValueFrom(service.simpleLogin('fixture', 'test-password', 'Live Broker', 'live'));
        expect(live.connectionId).not.toBe(saved.id);
        expect(service.connections()).toHaveLength(2);
        expect(http.post.mock.lastCall?.[0]).toContain('tv-live.tradovateapi.com/authorize');
    });

    it('reconnects the existing live connection and clears the old expiry when the broker omits one', async () => {
        const saved = connection('broker', true);
        saved.config.environment = 'live';
        cache('A', [saved]);
        const { service, repo, http } = setup('A'); await settle();
        expect(service.expiredConnections()).toHaveLength(1);
        repo.queueConnectionUpserts.mockClear();
        http.post.mockReturnValue(of({ accessToken: 'dummy-reauth' }));
        await firstValueFrom(service.reconnectConnection('broker', 'test-password'));
        expect(http.post.mock.lastCall?.[0]).toContain('tv-live.tradovateapi.com/authorize');
        expect(service.connections()).toMatchObject([{
            id: saved.id, token: 'dummy-reauth', tokenExpiresAt: undefined, accounts: saved.accounts,
        }]);
        expect(service.expiredConnections()).toEqual([]);
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
    });

    it('does not attach a late reconnect token after the broker is disconnected', async () => {
        cache('A', [connection('broker', true)]);
        const { service, http } = setup('A'); await settle();
        const delayed = deferred<{ accessToken: string }>();
        http.post.mockReturnValue(from(delayed.promise));
        const reconnected = expect(firstValueFrom(service.reconnectConnection('broker', 'test-password')))
            .rejects.toThrow('This connection changed');
        service.removeConnection('broker');
        delayed.resolve({ accessToken: 'dummy-reauth' });
        await reconnected;
        expect(service.settingsConnections()).toEqual([]);
        expect(localStorage.getItem(CACHE)).not.toContain('dummy-reauth');
    });

    it('unsubscribes and stops renewal timers when destroyed', async () => {
        cache('A');
        const { unsubscribe } = setup('A'); await settle();
        TestBed.resetTestingModule();
        expect(unsubscribe).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
    it('does not rewrite the connection metadata when an account snapshot has not changed', async () => {
        cache('A'); const { service, repo } = setup('A'); await settle();
        repo.queueConnectionUpserts.mockClear();
        const current = service.activeConnection()!;
        service.updateConnectionAccounts(current.id, current.accounts.map(account => ({ ...account })));
        expect(repo.queueConnectionUpserts).not.toHaveBeenCalled();
        service.updateConnectionAccounts(current.id, current.accounts.map(account => ({ ...account, name: 'Renamed' })));
        expect(repo.queueConnectionUpserts).toHaveBeenCalledOnce();
    });
});
