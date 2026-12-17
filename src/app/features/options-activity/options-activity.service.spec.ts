import { DOCUMENT, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../core/services/access-policy.service';
import { SupabaseService } from '../../core/services/supabase.service';
import type { UserOperation } from '../../core/services/user-session.service';
import { OptionsActivityService } from './options-activity.service';

afterEach(() => TestBed.resetTestingModule());

function setup() {
    const user = signal('first');
    const allowed = signal(true);
    let scope = new AbortController();
    const isCurrent = (operation: UserOperation) => !operation.signal.aborted && user() === operation.userId;
    const invoke = vi.fn<() => Promise<{ data: unknown; error: unknown }>>()
        .mockImplementation(async () => ({ data: [{ id: user(), label: 'Fixture options account' }], error: null }));
    TestBed.configureTestingModule({ providers: [
        { provide: DOCUMENT, useValue: { location: { hostname: 'localhost' } } },
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } },
        { provide: AccessPolicyService, useValue: {
            canOpen: () => allowed(), capture: () => ({ userId: user(), signal: scope.signal }), isCurrent,
            assertCurrent: (operation: UserOperation) => { if (!isCurrent(operation)) throw new Error('Session changed'); },
        } },
    ] });
    return { service: TestBed.inject(OptionsActivityService), invoke, allowed,
        switchUser: () => { scope.abort(); scope = new AbortController(); user.set('second'); } };
}

it('shares account requests within a session but never displays the previous user’s history', async () => {
    const { service, invoke, allowed, switchUser } = setup();
    await Promise.all([service.loadAccounts(), service.loadAccounts()]);
    await service.loadAccounts();
    expect(invoke).toHaveBeenCalledOnce();
    expect(service.accounts()?.[0].id).toBe('first');
    switchUser();
    expect(service.accounts()).toBeNull();
    await service.loadAccounts();
    expect(service.accounts()?.[0].id).toBe('second');
    allowed.set(false);
    expect(service.accounts()).toBeNull();
    await service.loadAccounts();
    expect(invoke).toHaveBeenCalledTimes(2);
});

it('rejects a saved-account result if the owner changes just before the cache write', async () => {
    const { service, switchUser } = setup();
    const pending = service.loadAccounts();
    await Promise.resolve();
    switchUser();
    await expect(pending).rejects.toThrow('Session changed');
    await service.loadAccounts();
    expect(service.accounts()?.[0].id).toBe('second');
});

it('does not let a previous owner’s activity 404 discard the new account load', async () => {
    const { service, invoke, switchUser } = setup();
    await service.loadAccounts();
    invoke.mockResolvedValueOnce({ data: null, error: { context: { status: 404 } } });
    const oldPage = service.readPage('first', null, 0);
    // The transport has settled, but the page handler has not processed the 404 yet.
    await Promise.resolve();
    switchUser();
    const fresh = service.loadAccounts();
    await expect(oldPage).rejects.toThrow('Session changed');
    await fresh;
    expect(service.accounts()?.[0].id).toBe('second');
    await service.loadAccounts();
    expect(invoke).toHaveBeenCalledTimes(3);
});

it('still invalidates accounts for the current owner’s activity 404', async () => {
    const { service, invoke } = setup();
    await service.loadAccounts();
    invoke.mockResolvedValueOnce({ data: null, error: { context: { status: 404 } } });
    await expect(service.readPage('first', null, 0)).rejects.toThrow('no longer available');
    expect(service.accounts()).toBeNull();
});

it('rejects an activity page if the owner changes between transport and delivery', async () => {
    const { service, invoke, switchUser } = setup();
    await service.loadAccounts();
    invoke.mockResolvedValueOnce({ data: { rows: [], nextOffset: null }, error: null });
    const page = service.readPage('first', null, 0);
    await Promise.resolve();
    switchUser();
    await expect(page).rejects.toThrow('Session changed');
});

it.each(['fresh', 'cached'])('checks ownership when delivering %s broker availability', async source => {
    const { service, invoke, switchUser } = setup();
    invoke.mockResolvedValueOnce({ data: ['webull'], error: null });
    if (source === 'cached') await service.availableBrokers();
    const brokers = service.availableBrokers();
    if (source === 'fresh') await Promise.resolve();
    switchUser();
    await expect(brokers).rejects.toThrow('Session changed');
    invoke.mockResolvedValueOnce({ data: ['robinhood'], error: null });
    expect(await service.availableBrokers()).toEqual(['robinhood']);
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
