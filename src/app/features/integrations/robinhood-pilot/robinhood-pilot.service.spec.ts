import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { SupabaseService } from '../../../core/services/supabase.service';
import type { UserOperation } from '../../../core/services/user-session.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import { RobinhoodPilotService, type PilotStatus } from './robinhood-pilot.service';

const connected: PilotStatus = { phase: 'connected', termsVersion: 'test', accounts: [] };

function setup() {
    const owner = signal('first');
    let session = new AbortController();
    const invoke = vi.fn<() => Promise<{ data: unknown; error: unknown }>>();
    const invalidateAccounts = vi.fn();
    TestBed.configureTestingModule({ providers: [
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } },
        { provide: OptionsActivityService, useValue: { allowed: () => true, invalidateAccounts } },
        { provide: AccessPolicyService, useValue: {
            capture: () => ({ userId: owner(), signal: session.signal }),
            isCurrent: (scope: UserOperation) => !scope.signal.aborted && scope.userId === owner(),
        } },
    ] });
    return { service: TestBed.inject(RobinhoodPilotService), invoke, invalidateAccounts,
        switchUser: () => { session.abort(); session = new AbortController(); owner.set('second'); } };
}

afterEach(() => TestBed.resetTestingModule());

it('does not hand the previous owner’s portal URL to the caller after a session change', async () => {
    const { service, invoke, switchUser } = setup();
    const url = 'https://app.snaptrade.com/snapTrade/redeemToken?token=fixture';
    invoke.mockResolvedValueOnce({ data: { url }, error: null });
    const portal = service.connect('robinhood', 'test');
    // Let the transport and queue finish, then switch before connect handles the URL.
    await Promise.resolve();
    await Promise.resolve();
    switchUser();
    await expect(portal).rejects.toThrow('session changed');
});

it('rejects a status still being delivered when the owner changes', async () => {
    const { service, invoke, switchUser } = setup();
    invoke.mockResolvedValueOnce({ data: connected, error: null });
    const status = service.status('webull');
    await Promise.resolve();
    await Promise.resolve();
    expect(service.connectionView()?.rows[0].phase).toBe('connected');
    switchUser();
    expect(service.connectionView()).toBeNull();
    await expect(status).rejects.toThrow('session changed');
});

it('discards a late broker error and queued import without disturbing the next owner’s status', async () => {
    const { service, invoke, invalidateAccounts, switchUser } = setup();
    const context = new Response(JSON.stringify({ error: 'Your NVZN plan doesn’t include broker connections.' }), { status: 403 });
    let finishOld!: () => void;
    let finishNew!: () => void;
    invoke.mockReturnValueOnce(new Promise(resolve => {
        finishOld = () => resolve({ data: null, error: { context } });
    })).mockReturnValueOnce(new Promise(resolve => {
        finishNew = () => resolve({ data: connected, error: null });
    }));
    const oldStatus = expect(service.status('webull')).rejects.toThrow('session changed');
    const queued = expect(service.importWindow('webull', 'first', '2026-01-01', '2026-01-02')).rejects.toThrow('session changed');
    switchUser();
    const fresh = service.status('webull');
    expect(invoke).toHaveBeenCalledTimes(2);
    finishOld();
    await Promise.all([oldStatus, queued]);
    expect(service.status('webull')).toBe(fresh);
    finishNew();
    await expect(fresh).resolves.toEqual(connected);
    expect(service.connectionView()?.rows[0].phase).toBe('connected');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invalidateAccounts).not.toHaveBeenCalled();
});
