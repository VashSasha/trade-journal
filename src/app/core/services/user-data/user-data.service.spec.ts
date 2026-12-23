import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AccountSettingsService } from '../account-settings.service';
import { AccessPolicyService } from '../access-policy.service';
import { AuthService } from '../auth.service';
import { DailyJournalService } from '../daily-journal.service';
import { GoalService } from '../goal.service';
import { SupabaseService } from '../supabase.service';
import { TradeService } from '../trade.service';
import { TradingAccountsService } from '../trading-accounts.service';
import { UserOperation, UserSessionService } from '../user-session.service';
import { CACHE_KEYS } from './user-data.cache';
import { UserDataRepo, UserDataTable } from './user-data.repo';
import { UserDataService } from './user-data.service';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

function setup(cachedOwner: string | null = 'A') {
    if (cachedOwner) localStorage.setItem(CACHE_KEYS.owner, JSON.stringify(cachedOwner));
    const owner = signal('A');
    const controller = new AbortController();
    const session = {
        ready: Promise.resolve(), userId: owner,
        capture: () => ({ userId: owner(), signal: controller.signal }),
        isCurrent: (scope: UserOperation) => scope.userId === owner() && !scope.signal.aborted,
        assertCurrent: (scope: UserOperation) => {
            if (scope.userId !== owner() || scope.signal.aborted) throw new Error('Session changed');
        },
    };
    const versions = new Map<UserDataTable, number>();
    const repo = {
        writeVersion: (table: UserDataTable) => versions.get(table) ?? 0,
        clearQueue: vi.fn(),
        flushQueue: vi.fn(async () => {}),
        fetchSettings: vi.fn<() => Promise<unknown>>(async () => null),
        fetchTrades: vi.fn<() => Promise<unknown[]>>(async () => []),
        fetchNotes: vi.fn(async () => []), fetchTemplates: vi.fn(async () => []),
        fetchTradingAccounts: vi.fn<() => Promise<unknown[]>>(async () => []),
        fetchGoals: vi.fn(async () => []),
    };
    const client = { auth: { onAuthStateChange: () => {} }, from: vi.fn() };
    const hydrateTrades = vi.fn(), hydrateAccounts = vi.fn();
    TestBed.configureTestingModule({ providers: [
        { provide: AuthService, useValue: { authReady: new Promise(() => {}), session: () => ({ user: { id: owner() } }) } },
        { provide: SupabaseService, useValue: { client } },
        { provide: AccessPolicyService, useValue: { capture: session.capture } },
        { provide: UserSessionService, useValue: session },
        { provide: UserDataRepo, useValue: repo },
        { provide: TradeService, useValue: { hydrate: hydrateTrades } },
        { provide: TradingAccountsService, useValue: { hydrate: hydrateAccounts } },
        { provide: AccountSettingsService, useValue: { hydrate: vi.fn() } },
        { provide: DailyJournalService, useValue: { hydrateNotes: vi.fn(), hydrateTemplates: vi.fn(), hydrateRules: vi.fn() } },
        { provide: GoalService, useValue: { hydrate: vi.fn() } },
    ] });
    return { service: TestBed.inject(UserDataService), repo, versions, hydrateTrades, hydrateAccounts, controller, client, owner };
}

const legacy = JSON.stringify([{ table: 'trades', op: 'delete-all' }]);

function setupLegacyQueue(cachedOwner: string | null) {
    vi.useFakeTimers();
    const { service, client, repo, owner } = setup(cachedOwner);
    localStorage.setItem(CACHE_KEYS.queue, legacy);
    const deleteFor = vi.fn(() => ({ abortSignal: async () => ({ error: null }) }));
    client.from.mockReturnValue({ delete: () => ({ eq: deleteFor }) });

    // Use the real outbox on each startup, keeping the workspace reads stubbed.
    const boot = () => TestBed.runInInjectionContext(() => new UserDataRepo());
    const first = boot();
    repo.clearQueue.mockImplementation(() => first.clearQueue());
    repo.flushQueue.mockImplementation(() => first.flushQueue());
    return { service, owner, deleteFor, boot };
}

describe('workspace hydration', () => {
    afterEach(() => {
        TestBed.resetTestingModule();
        vi.unstubAllGlobals();
        vi.useRealTimers();
        localStorage.clear();
    });

    it('never replays an ownerless legacy delete-all against the next user after restart', async () => {
        const { service, deleteFor, boot } = setupLegacyQueue(null);
        await service.reload();
        expect(localStorage.getItem(CACHE_KEYS.owner)).toBe(JSON.stringify('A'));
        expect(deleteFor).not.toHaveBeenCalled();

        await boot().flushQueue();
        expect(deleteFor).not.toHaveBeenCalled();
        expect(Object.values(localStorage)).toContain(legacy);
    });

    it('retries a known owner’s legacy write only for that owner and stops after acknowledgement', async () => {
        const { service, owner, deleteFor, boot } = setupLegacyQueue('B');
        await service.reload(); // A signs in with B's old cache on the device.
        expect(deleteFor).not.toHaveBeenCalled();

        owner.set('B');
        deleteFor.mockReturnValueOnce({ abortSignal: async () => { throw new Error('offline'); } });
        await expect(boot().flushQueue()).rejects.toThrow('offline');
        await boot().flushQueue();
        expect(deleteFor.mock.calls).toEqual([['user_id', 'B'], ['user_id', 'B']]);
        await boot().flushQueue();
        expect(deleteFor).toHaveBeenCalledTimes(2);
    });

    it('leaves the legacy queue unclaimed if storage cannot hold a recovery copy', async () => {
        const { service } = setup(null);
        const storage = localStorage;
        storage.setItem(CACHE_KEYS.queue, legacy);
        vi.stubGlobal('localStorage', {
            getItem: storage.getItem.bind(storage),
            removeItem: storage.removeItem.bind(storage),
            setItem: (key: string, value: string) => {
                if (value === legacy) throw new DOMException('Storage full', 'QuotaExceededError');
                storage.setItem(key, value);
            },
        });

        await service.reload();
        expect(storage.getItem(CACHE_KEYS.queue)).toBe(legacy);
        expect(storage.getItem(CACHE_KEYS.owner)).toBeNull();
        expect(service.dataLoaded()).toBe(true);
    });

    it('does not wait for settings or re-download history when an account balance changes', async () => {
        const { service, repo, versions, hydrateTrades, hydrateAccounts } = setup();
        const settings = deferred<null>(), trades = deferred<unknown[]>();
        repo.fetchSettings.mockReturnValueOnce(settings.promise);
        repo.fetchTrades.mockReturnValueOnce(trades.promise);
        repo.fetchTradingAccounts.mockResolvedValueOnce([{ lastBalance: 100 }]).mockResolvedValueOnce([{ lastBalance: 250 }]);
        const loading = service.reload();
        await vi.waitFor(() => expect(repo.fetchTradingAccounts).toHaveBeenCalledOnce());
        expect(repo.fetchTrades).toHaveBeenCalledOnce();
        versions.set('trading_accounts', 1);
        settings.resolve(null);
        trades.resolve([{ id: 'all-time-history' }]);
        await loading;
        expect(repo.fetchTrades).toHaveBeenCalledOnce();
        expect(repo.fetchSettings).toHaveBeenCalledOnce();
        expect(repo.fetchTradingAccounts).toHaveBeenCalledTimes(2);
        expect(hydrateTrades).toHaveBeenCalledExactlyOnceWith([{ id: 'all-time-history' }]);
        expect(hydrateAccounts).toHaveBeenCalledExactlyOnceWith([{ lastBalance: 250 }]);
        expect(service.dataLoaded()).toBe(true);
    });

    it('refreshes a changed trade snapshot without hydrating pre-edit history', async () => {
        const { service, repo, versions, hydrateTrades } = setup();
        const trades = deferred<unknown[]>();
        repo.fetchTrades.mockReturnValueOnce(trades.promise).mockResolvedValueOnce([{ id: 'new-trade' }]);
        const loading = service.reload();
        await vi.waitFor(() => expect(repo.fetchTrades).toHaveBeenCalledOnce());
        versions.set('trades', 1);
        trades.resolve([]);
        await loading;
        expect(repo.fetchTrades).toHaveBeenCalledTimes(2);
        expect(repo.fetchNotes).toHaveBeenCalledOnce();
        expect(hydrateTrades).toHaveBeenCalledExactlyOnceWith([{ id: 'new-trade' }]);
    });

    it('cannot apply old snapshots after the workspace changes', async () => {
        const { service, repo, hydrateTrades, hydrateAccounts, controller } = setup();
        const trades = deferred<unknown[]>();
        repo.fetchTrades.mockReturnValueOnce(trades.promise);
        const loading = service.reload();
        await vi.waitFor(() => expect(repo.fetchTrades).toHaveBeenCalledOnce());
        controller.abort();
        trades.resolve([{ id: 'previous-workspace-trade' }]);
        await loading;
        expect(hydrateTrades).not.toHaveBeenCalled();
        expect(hydrateAccounts).not.toHaveBeenCalled();
        expect(service.dataLoaded()).toBe(false);
    });
});
