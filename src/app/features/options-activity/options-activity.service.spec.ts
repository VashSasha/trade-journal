import { DOCUMENT, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../core/services/access-policy.service';
import { SupabaseService } from '../../core/services/supabase.service';
import type { UserOperation } from '../../core/services/user-session.service';
import { OptionsActivityService } from './options-activity.service';

afterEach(() => TestBed.resetTestingModule());

it('shares account requests within a session but never displays the previous user’s history', async () => {
    const user = signal('first');
    const allowed = signal(true);
    const scope = new AbortController();
    const isCurrent = (operation: UserOperation) => !operation.signal.aborted && user() === operation.userId;
    const invoke = vi.fn(async () => ({ data: [{ id: user(), label: 'Fixture options account' }], error: null }));
    TestBed.configureTestingModule({ providers: [
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } },
        { provide: AccessPolicyService, useValue: {
            canOpen: () => allowed(), capture: () => ({ userId: user(), signal: scope.signal }), isCurrent,
            assertCurrent: (operation: UserOperation) => { if (!isCurrent(operation)) throw new Error('Session changed'); },
        } },
    ] });
    const service = TestBed.inject(OptionsActivityService);
    await Promise.all([service.loadAccounts(), service.loadAccounts()]);
    await service.loadAccounts();
    expect(invoke).toHaveBeenCalledOnce();
    expect(service.accounts()?.[0].id).toBe('first');
    user.set('second');
    expect(service.accounts()).toBeNull();
    await service.loadAccounts();
    expect(service.accounts()?.[0].id).toBe('second');
    allowed.set(false);
    expect(service.accounts()).toBeNull();
    await service.loadAccounts();
    expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(['nvzn-journal.com', 'release-next.trade-journal-2go.pages.dev'])('checks broker availability only on owned previews (%s)', async hostname => {
    const allowed = signal(true);
    const user = signal('owner');
    const isCurrent = (operation: UserOperation) => user() === operation.userId;
    const invoke = vi.fn(async () => ({ data: ['webull', 'unsupported'], error: null }));
    TestBed.configureTestingModule({ providers: [
        { provide: DOCUMENT, useValue: { location: { hostname } } },
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } },
        { provide: AccessPolicyService, useValue: {
            canOpen: () => allowed(), capture: () => ({ userId: user(), signal: new AbortController().signal }), isCurrent,
            assertCurrent: (operation: UserOperation) => { if (!isCurrent(operation)) throw new Error('Session changed'); },
        } },
    ] });
    const service = TestBed.inject(OptionsActivityService);
    const preview = hostname.endsWith('.pages.dev');
    const available = preview ? ['webull'] : [];
    expect(await Promise.all([service.availableBrokers(), service.availableBrokers()])).toEqual([available, available]);
    expect(invoke).toHaveBeenCalledTimes(preview ? 1 : 0);
    user.set('another-owner');
    expect(await service.availableBrokers()).toEqual(available);
    allowed.set(false);
    expect(await service.availableBrokers()).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(preview ? 2 : 0);
});
