import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { SupabaseService } from '../../../core/services/supabase.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import { RobinhoodPilotComponent } from './robinhood-pilot.component';
import type { PilotStatus } from './robinhood-pilot.service';

const path = '/account/integrations/robinhood';
const webullPath = '/account/integrations/webull';
const connected: PilotStatus = {
    phase: 'connected', termsVersion: 'test-terms', accounts: [
        { id: 'options-account', label: 'Robinhood • 1234', firstTransactionDate: '2026-11-15', syncedThrough: '2026-11-30' },
    ],
};
const noError = (data: unknown) => ({ data, error: null });
const button = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find(entry => entry.textContent?.trim() === label)!;

async function setup(status: PilotStatus, url = path, importResult?: Promise<ReturnType<typeof noError>>) {
    const invalidateAccounts = vi.fn();
    const scope = { userId: 'trader', signal: new AbortController().signal };
    const invoke = vi.fn(async (_name: string, { body }: { body: Record<string, unknown> }) => {
        if (body['action'] === 'status') return noError(status);
        if (body['action'] === 'connect') return noError({ url: 'https://lookalike.invalid/snapTrade/redeemToken?token=test' });
        if (body['action'] === 'disconnect') return noError({ phase: 'disconnecting', canDisconnect: false, termsVersion: status.termsVersion, accounts: [] });
        return await importResult ?? noError({ scannedCount: 0, optionEventCount: 0, insertedCount: 0, sample: [] });
    });
    TestBed.configureTestingModule({ providers: [
        provideRouter([
            { path: 'account/integrations/robinhood', component: RobinhoodPilotComponent },
            { path: 'account/integrations/webull', component: RobinhoodPilotComponent, data: { optionsBroker: 'webull' } },
        ]),
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } },
        { provide: AccessPolicyService, useValue: { capture: () => scope, isCurrent: () => true } },
        { provide: OptionsActivityService, useValue: { invalidateAccounts, allowed: () => true } },
    ] });
    const harness = await RouterTestingHarness.create(url);
    await vi.waitFor(() => {
        harness.detectChanges();
        expect(harness.routeNativeElement?.querySelector('section')?.getAttribute('aria-busy')).toBe('false');
    });
    return { harness, invoke, invalidateAccounts, signal: scope.signal, root: harness.routeNativeElement! };
}

afterEach(() => TestBed.resetTestingModule());

describe('Options broker preview settings', () => {
    it('shows Webull US on the unlisted route and confirms its own consent', async () => {
        const { harness, invoke, signal, root } = await setup({ phase: 'connect', termsVersion: 'webull-terms', accounts: [] }, webullPath);
        expect(root.querySelector('h2')?.textContent?.trim()).toBe('Webull US');
        expect(root.textContent).toContain('my Webull US options history');
        expect(invoke).toHaveBeenCalledExactlyOnceWith('robinhood-pilot', { body: { action: 'status', broker: 'webull' }, timeout: 25_000, signal });
        root.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
        harness.detectChanges();
        button(root, 'Agree and Continue').click();
        await harness.fixture.whenStable();
        expect(invoke).toHaveBeenLastCalledWith('robinhood-pilot', {
            body: { action: 'connect', broker: 'webull', agreeToTerms: true, termsVersion: 'webull-terms' }, timeout: 25_000, signal,
        });
    });

    it('does not trust a portal callback and requires explicit consent before requesting the portal', async () => {
        const { harness, invoke, signal, root } = await setup({ ...connected, phase: 'connect', accounts: [] }, `${path}?status=SUCCESS&connection_id=forged`);
        const agree = root.querySelector<HTMLInputElement>('input[type=checkbox]')!;
        const action = button(root, 'Agree and Continue');
        expect(agree.checked).toBe(false);
        expect(action.disabled).toBe(true);
        expect(invoke).toHaveBeenCalledExactlyOnceWith('robinhood-pilot', { body: { action: 'status' }, timeout: 25_000, signal });
        expect(TestBed.inject(Router).url).toBe(path);
        agree.click(); harness.detectChanges(); action.click();
        await harness.fixture.whenStable(); harness.detectChanges();
        expect(invoke).toHaveBeenLastCalledWith('robinhood-pilot', { body: { action: 'connect', agreeToTerms: true, termsVersion: 'test-terms' }, timeout: 25_000, signal });
        expect(root.querySelector('[role=alert]')?.textContent).toContain('Could not open the Robinhood connection page');
    });

    it('waits for provider history coverage before offering an import', async () => {
        const { root } = await setup({ ...connected, accounts: [{ ...connected.accounts[0], syncedThrough: null }] });
        expect(root.textContent).toContain('hasn’t reported a history sync date');
        expect(root.querySelector('button[type=submit]')).toBeNull();
        expect(button(root, 'Disconnect Robinhood')).toBeUndefined();
    });

    it('only disconnects after confirmation and removes import controls while pending', async () => {
        const { harness, invoke, signal, root } = await setup({ ...connected, canDisconnect: true });
        button(root, 'Disconnect Robinhood').click(); harness.detectChanges();
        expect(root.textContent).toContain('Your saved records will stay');
        button(root, 'Cancel').click(); harness.detectChanges();
        expect(invoke).toHaveBeenCalledTimes(1);
        button(root, 'Disconnect Robinhood').click(); harness.detectChanges();
        const confirm = button(root, 'Confirm disconnect');
        confirm.click(); harness.detectChanges(); confirm.click();
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(root.textContent).toContain('Robinhood imports are paused');
        });
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(invoke).toHaveBeenLastCalledWith('robinhood-pilot', { body: { action: 'disconnect', confirmed: true }, timeout: 25_000, signal });
        expect(root.querySelector('button[type=submit]')).toBeNull();
    });

    it('imports once per click, limits the date range and shows a reconciliation preview', async () => {
        let finish!: (value: ReturnType<typeof noError>) => void;
        const pending = new Promise<ReturnType<typeof noError>>(resolve => { finish = resolve; });
        const { harness, invoke, invalidateAccounts, signal, root } = await setup(connected, path, pending);
        const submit = root.querySelector<HTMLButtonElement>('button[type=submit]')!;
        const start = root.querySelector<HTMLInputElement>('input[type=date]')!;
        start.value = '2026-10-01'; start.dispatchEvent(new Event('input')); harness.detectChanges();
        expect(submit.disabled).toBe(true);
        start.value = '2026-11-16'; start.dispatchEvent(new Event('input')); harness.detectChanges();
        expect(submit.disabled).toBe(false);
        submit.click(); harness.detectChanges(); submit.click();
        expect(submit.disabled).toBe(true);
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(invoke).toHaveBeenLastCalledWith('robinhood-pilot', { body: {
            action: 'import', accountId: 'options-account', startDate: '2026-11-16', endDate: '2026-11-30',
        }, timeout: 75_000, signal });
        finish(noError({ scannedCount: 2, optionEventCount: 2, insertedCount: 1, sample: [{
            transaction_date: '2026-11-16', transaction_at: null, activity_type: 'BUY_TO_OPEN', contract_symbol: 'AAPL  261218C00240000',
            units: '2', price_per_share: '3.125', amount: '-62.50', currency: 'USD', recorded_fee: '1.30',
        }] }));
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(root.textContent).toContain('1 new, 1 already saved');
        });
        expect(root.textContent).toContain('BUY TO OPEN');
        expect(root.textContent).toContain('Amount -62.50 USD');
        expect(invalidateAccounts).toHaveBeenCalledOnce();
    });
});
