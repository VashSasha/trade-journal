import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { SupabaseService } from '../supabase.service';
import { UserOperation, UserSessionService } from '../user-session.service';
import { UserPreferencesReader } from './user-preferences-reader.service';

function setup() {
    type Response = { data: { prefs: Record<string, unknown> } | null; error: Error | null };
    const owner = (userId: string) => ({ userId, controller: new AbortController() });
    let current = owner('A');
    const capture = () => ({ userId: current.userId, signal: current.controller.signal });
    const isCurrent = (scope: UserOperation) => !scope.signal.aborted && scope.userId === current.userId;
    const assertCurrent = (scope: UserOperation) => { if (!isCurrent(scope)) throw new Error('Session changed'); };
    const requests: { userId: string; signal: AbortSignal; finish: (value: Response) => void }[] = [];
    const from = vi.fn(() => {
        let userId: string, signal: AbortSignal;
        const query = {
            select: () => query,
            eq: (_column: string, value: string) => { userId = value; return query; },
            abortSignal: (value: AbortSignal) => { signal = value; return query; },
            maybeSingle: () => new Promise<Response>(finish => requests.push({ userId, signal, finish })),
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
