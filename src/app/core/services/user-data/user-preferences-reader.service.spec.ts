import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { SupabaseService } from '../supabase.service';
import { UserOperation, UserSessionService } from '../user-session.service';
import { UserPreferencesReader } from './user-preferences-reader.service';
import { UserDataRepo } from './user-data.repo';

function setup() {
    type Response = { data: { prefs: Record<string, unknown> } | null; error: Error | null };
    const owner = (userId: string) => ({ userId, controller: new AbortController() });
    let current = owner('A');
    const capture = () => ({ userId: current.userId, signal: current.controller.signal });
    const isCurrent = (scope: UserOperation) => !scope.signal.aborted && scope.userId === current.userId;
    const assertCurrent = (scope: UserOperation) => { if (!isCurrent(scope)) throw new Error('Session changed'); };
    const requests: { userId: string; signal: AbortSignal; columns: string; finish: (value: Response) => void }[] = [];
    const from = vi.fn(() => {
        let userId: string, signal: AbortSignal, columns: string;
        const query = {
            select: (value: string) => { columns = value; return query; },
            eq: (_column: string, value: string) => { userId = value; return query; },
            abortSignal: (value: AbortSignal) => { signal = value; return query; },
            maybeSingle: () => new Promise<Response>(finish => requests.push({ userId, signal, columns, finish })),
        };
        return query;
    });
    TestBed.configureTestingModule({ providers: [
        { provide: SupabaseService, useValue: { client: { from } } },
        { provide: UserSessionService, useValue: { capture, isCurrent, assertCurrent } },
    ] });
    return { reader: TestBed.inject(UserPreferencesReader), requests, capture,
        switchUser: (id: string) => { current.controller.abort(); current = owner(id); },
    };
}

describe('shared user preferences query', () => {
    it('shares startup settings with feature preferences without fetching unused row metadata', async () => {
        vi.useFakeTimers();
        try {
            const { reader, requests, capture } = setup();
            const settings = TestBed.inject(UserDataRepo).fetchSettings(), preferences = reader.read(capture());
            expect(requests).toHaveLength(1);
            expect(requests[0].columns).toBe('starting_balance,commission_per_contract,custom_rules,imported_at,prefs');
            requests[0].finish({ data: { prefs: {} }, error: null });
            await expect(settings).resolves.toMatchObject({ startingBalance: 25000, commissionPerContract: 0.25 });
            await expect(preferences).resolves.toEqual({ prefs: {} });
        } finally { vi.clearAllTimers(); vi.useRealTimers(); }
    });
    it('starts a fresh read after a write while allowing the pre-write caller to finish', async () => {
        const { reader, requests, capture } = setup();
        const old = reader.read(capture()); reader.invalidate(capture());
        const fresh = reader.read(capture());
        expect(requests).toHaveLength(2);
        requests[0].finish({ data: { prefs: { version: 1 } }, error: null }); await old;
        const overlapping = reader.read(capture());
        expect(requests).toHaveLength(2);
        requests[1].finish({ data: { prefs: { version: 2 } }, error: null });
        await expect(Promise.all([fresh, overlapping])).resolves.toEqual([{ prefs: { version: 2 } }, { prefs: { version: 2 } }]);
    });
    it('coalesces overlapping reads but fetches again after completion', async () => {
        const { reader, requests, capture } = setup();
        const reads = [reader.read(capture()), reader.read(capture()), reader.read(capture())];
        expect(requests).toHaveLength(1);
        expect(requests[0].userId).toBe('A');
        const data = { prefs: { onboarding: { started: true } } };
        requests[0].finish({ data, error: null });
        await expect(Promise.all(reads)).resolves.toEqual([data, data, data]);
        const next = reader.read(capture());
        expect(requests).toHaveLength(2);
        requests[1].finish({ data: null, error: null });
        await expect(next).resolves.toBeNull();
    });

    it('does not cancel unrelated callers when one caller leaves its workspace', async () => {
        const { reader, requests, capture } = setup();
        const workspace = new AbortController();
        const stale = expect(reader.read({ ...capture(), signal: workspace.signal })).rejects.toThrow('Session changed');
        const current = reader.read(capture());
        workspace.abort();
        expect(requests).toHaveLength(1);
        expect(requests[0].signal.aborted).toBe(false);
        requests[0].finish({ data: null, error: null });
        await stale;
        await expect(current).resolves.toBeNull();
    });

    it('discards a previous owner’s read and retries a failed request', async () => {
        const { reader, requests, capture, switchUser } = setup();
        const stale = expect(reader.read(capture())).rejects.toThrow('Session changed');
        switchUser('B');
        const failure = expect(reader.read(capture())).rejects.toThrow('Offline');
        expect(requests[0].signal.aborted).toBe(true);
        expect(requests[1].userId).toBe('B');
        requests[0].finish({ data: { prefs: { private: true } }, error: null });
        requests[1].finish({ data: null, error: new Error('Offline') });
        await Promise.all([stale, failure]);
        const retry = reader.read(capture());
        expect(requests[2].userId).toBe('B');
        requests[2].finish({ data: null, error: null });
        await expect(retry).resolves.toBeNull();
    });
});
