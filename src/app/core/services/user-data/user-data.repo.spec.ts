import { Injector, runInInjectionContext } from '@angular/core';
import { vi } from 'vitest';
import { SupabaseService } from '../supabase.service';
import { UserSessionService } from '../user-session.service';
import { UserDataRepo } from './user-data.repo';
import { UserPreferencesReader } from './user-preferences-reader.service';
import { Trade } from '../../models/trade.model';

describe('owner-bound persistence', () => {
    let callback: (_event: string, session: any) => void;
    let session: UserSessionService;
    let client: any;
    const from = (result: () => any) => {
        const query: any = { select: () => query, eq: () => query, order: () => query, limit: () => query,
            gt: () => query, abortSignal: () => query, maybeSingle: () => query,
            then: (yes: any, no: any) => Promise.resolve().then(result).then(yes, no) };
        return query;
    };
    const repo = () => runInInjectionContext(Injector.create({ providers: [
        UserPreferencesReader,
        { provide: SupabaseService, useValue: { client } },
        { provide: UserSessionService, useValue: session }
    ] }), () => new UserDataRepo());
    beforeEach(async () => {
        localStorage.clear(); vi.useFakeTimers();
        client = { auth: { onAuthStateChange: (cb: any) => { callback = cb; },
            getSession: async () => ({ data: { session: { user: { id: 'A' } } } }) } };
        session = runInInjectionContext(Injector.create({ providers: [
            { provide: SupabaseService, useValue: { client } }
        ] }), () => new UserSessionService());
        await session.ready;
    });
    afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
    it('invalidates old work even when the same user logs back in', () => {
        const old = session.capture(); session.clear();
        callback('SIGNED_IN', { user: { id: 'A' } });
        expect(session.isCurrent(old)).toBe(false);
    });
    it('rejects a read completed after another user signs in', async () => {
        let finish: (v: any) => void;
        client.from = () => from(() => new Promise(resolve => { finish = resolve; }));
        const pending = repo().fetchTrades();
        const assertion = expect(pending).rejects.toThrow('session changed');
        await Promise.resolve(); await Promise.resolve();
        callback('SIGNED_IN', { user: { id: 'B' } });
        finish!({ data: [], error: null });
        await assertion;
    });
    it('fetches all pages even when the server cap is smaller than requested', async () => {
        const all = Array.from({ length: 1205 }, (_, i) => ({ id: String(i).padStart(5, '0'), user_id: 'A', entry_date: '2026-01-01' }));
        const owners: string[] = [];
        client.from = () => {
            let cursor = '';
            const query = from(() => ({ data: all.filter(r => r.id > cursor).slice(0, 333), error: null }));
            query.gt = (_key: string, value: string) => { cursor = value; return query; };
            query.eq = (_key: string, value: string) => { owners.push(value); return query; };
            return query;
        };
        expect(await repo().fetchTrades()).toHaveLength(1205);
        expect(owners.every(owner => owner === 'A')).toBe(true);
        expect(owners).toHaveLength(5);
    });
    it('loads complete reference lists in one request each without counting large histories', async () => {
        const counts: string[] = [];
        const calls = new Map<string, number>();
        client.from = (table: string) => {
            const first = !calls.has(table);
            calls.set(table, (calls.get(table) ?? 0) + 1);
            const query = from(() => ({
                data: first && !['trades', 'journal_entries'].includes(table) ? [{ id: 'x', connection_id: 'a', account_id: 1 }] : [],
                error: null, count: counts.includes(table) ? 1 : null,
            }));
            query.select = (_: string, opts?: { count: string }) => {
                if (opts?.count === 'exact') counts.push(table);
                return query;
            };
            return query;
        };
        const store = repo();
        const results = await Promise.all([store.fetchConnections(), store.fetchGoals(),
            store.fetchTemplates(), store.fetchTradingAccounts(), store.fetchNotes(), store.fetchTrades()]);
        expect(counts.sort()).toEqual(['goals', 'journal_templates', 'trading_accounts', 'tradovate_connections']);
        expect(results.map(list => list.length)).toEqual([1, 1, 1, 1, 0, 0]);
        expect([...calls.values()]).toEqual([1, 1, 1, 1, 1, 1]);
    });
    it('never uses a previous count to truncate a capped list or a page without count metadata', async () => {
        const rows = ['a', 'b', 'c'].map(connection_id => ({ connection_id }));
        const pages = [
            { data: [rows[0]], count: 2 }, { data: [rows[1]], count: null },
            { data: [rows[2]], count: null }, { data: [], count: null },
        ];
        const cursors: string[] = [];
        client.from = () => {
            const query = from(() => pages.shift());
            query.gt = (key: string, value: string) => {
                expect(key).toBe('connection_id');
                cursors.push(value);
                return query;
            };
            return query;
        };
        expect(await repo().fetchConnections()).toEqual(rows);
        expect(cursors).toEqual(['a', 'b', 'c']);
    });
    it.each([undefined, 'a'])('rejects a missing or repeated cursor (%s) instead of accepting a partial list', async last => {
        const pages = [[{connection_id: 'a'}], [{connection_id: last}], []];
        client.from = () => from(() => ({ data: pages.shift(), error: null }));
        await expect(repo().fetchConnections()).rejects.toThrow(/cursor/i);
    });
    it('shares a complete paginated read across concurrent consumers, but never caches completed reads', async () => {
        const query = vi.fn(() => from(() => ({ data: [], error: null })));
        client.from = query;
        const store = repo();
        await Promise.all([store.fetchTrades(), store.fetchTrades(), store.fetchTrades()]);
        expect(query).toHaveBeenCalledTimes(1);
        await store.fetchTrades();
        expect(query).toHaveBeenCalledTimes(2);
    });
    it('does not discard an in-flight trade read when only a goal or broker connection is saved', async () => {
        const query = vi.fn(() => from(() => ({ data: [], error: null })));
        client.from = query;
        const store = repo();
        const trades = store.fetchTrades();
        store.queueGoalDelete('old-goal');
        store.queueConnectionUpserts([{ connection_id: 'broker' }]);
        await expect(Promise.all([trades, store.fetchTrades()])).resolves.toEqual([[], []]);
        expect(query).toHaveBeenCalledTimes(1);
        expect(store.writeVersion('trades')).toBe(0);
        expect(store.writeVersion('goals')).toBe(1);
    });
    it('does not reuse a read after a local edit or an owner change, and old cleanup cannot discard a newer read', async () => {
        const finishes: ((value: any) => void)[] = [];
        client.from = vi.fn(() => from(() => new Promise(done => finishes.push(done))));
        const store = repo();
        const old = store.fetchTrades();
        const oldAssertion = expect(old).rejects.toThrow('session changed');
        store.queueTradeUpserts([{ id: 'edited', userId: 'A' } as Trade]);
        const edited = store.fetchTrades();
        const editedAssertion = expect(edited).rejects.toThrow('session changed');
        callback('SIGNED_IN', { user: { id: 'B' } });
        const next = store.fetchTrades();
        await Promise.resolve(); await Promise.resolve();
        expect(client.from).toHaveBeenCalledTimes(3);
        finishes[0]({ data: [], error: null }); finishes[1]({ data: [], error: null });
        await Promise.all([oldAssertion, editedAssertion]);
        const same = store.fetchTrades();
        expect(client.from).toHaveBeenCalledTimes(3);
        finishes[2]({ data: [], error: null });
        await expect(Promise.all([next, same])).resolves.toEqual([[], []]);
    });
    it('allows an unsuccessful shared read to be retried', async () => {
        let failed = true;
        client.from = vi.fn(() => from(() => ({ data: [], error: failed ? new Error('offline') : null })));
        const store = repo();
        await expect(Promise.all([store.fetchNotes(), store.fetchNotes()])).rejects.toThrow('offline');
        expect(client.from).toHaveBeenCalledTimes(1);
        failed = false; await expect(store.fetchNotes()).resolves.toEqual([]);
        expect(client.from).toHaveBeenCalledTimes(2);
    });
    it('retains rejected saves across logout and never flushes them as another user', async () => {
        let rejected = true;
        const sent: any[] = [];
        client.rpc = (_name: string, args: any) => {
            sent.push(args);
            return from(() => rejected ? { error: { message: 'constraint failure' } } : { data: [], error: null });
        };
        const store = repo();
        store.queueTradeUpserts([{ id: 'trade', userId: 'A' } as Trade]);
        expect(Object.keys(localStorage).some(k => k.startsWith('tj_outbox_v2:A:'))).toBe(true);
        await expect(store.flushQueue()).rejects.toBeTruthy();
        expect(store.pending()).toBe(1);
        expect(store.saveError()).toBeTruthy();
        callback('SIGNED_IN', { user: { id: 'B' } }); store.clearQueue();
        await store.flushQueue();
        expect(sent).toHaveLength(1);
        expect(sent[0].p_rows[0].user_id).toBe('A');
        callback('SIGNED_IN', { user: { id: 'A' } }); rejected = false;
        await store.flushQueue();
        expect(store.pending()).toBe(0);
        expect(store.saveError()).toBeNull();
    });
    it('rejects a trade belonging to a different user before queueing it', () => {
        expect(() => repo().queueTradeUpserts([{ userId: 'B' } as Trade])).toThrow('owner changed');
        expect(Object.keys(localStorage)).toHaveLength(0);
    });
});
