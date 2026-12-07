import { signal } from '@angular/core';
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
