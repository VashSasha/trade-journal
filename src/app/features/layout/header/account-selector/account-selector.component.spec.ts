import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountService } from '../../../../core/services/account.service';
import { OptionsActivityService, type SavedOptionsAccount } from '../../../options-activity/options-activity.service';
import { AccountSelectorComponent } from './account-selector.component';

describe('header account selector', () => {
    function setup(saved: SavedOptionsAccount[] | null = null, optionsAvailable = saved !== null) {
        const ids = signal([1, 2]);
        const balance = signal<number | null>(1200);
        const busy = signal(false);
        const account = {
            selectedIds: ids, currentBalance: balance, aggregatedBalance: () => balance() ?? 0,
            accounts: signal([{ id: 1, name: 'Live trading account' }]),
            historicalAccounts: signal([{ id: 2, name: 'Historical evaluation account with a long name' }]),
            accountBalances: signal(new Map([[1, 1000], [2, 200]])),
            staleAsOf: signal<string | null>('2026-09-18T10:00:00Z'), isRefreshing: busy,
            init: vi.fn(), refreshBalances: vi.fn(() => busy.set(true)),
            selectAll: vi.fn(() => ids.set([1, 2])), deselectAll: vi.fn(() => ids.set([])),
            toggle: vi.fn((id: number) => ids.update(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])),
        };
        const options = { accounts: signal(saved), discoverInPicker: () => optionsAvailable, loadAccounts: vi.fn<() => Promise<void>>(async () => undefined) };
        TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: AccountService, useValue: account },
            { provide: OptionsActivityService, useValue: options }] });
        const fixture = TestBed.createComponent(AccountSelectorComponent);
        fixture.detectChanges();
        const root = fixture.nativeElement as HTMLElement;
        const trigger = root.querySelector<HTMLButtonElement>('.acct-widget__trigger')!;
        const open = async () => { trigger.click(); fixture.detectChanges(); await fixture.whenStable(); };
        const tab = (name: string) => root.querySelector<HTMLButtonElement>(`#account-tab-${name}`)!;
        const selectTab = (name: string) => { tab(name).click(); fixture.detectChanges(); };
        return { fixture, root, trigger, account, ids, balance, busy, open, options, tab, selectTab };
    }
    afterEach(() => TestBed.resetTestingModule());

    it('shows the selection name or count, preserves zero balances, and labels stored balances', () => {
        const { fixture, root, ids, balance, account } = setup();
        expect(account.init).toHaveBeenCalledOnce();
        expect(root.textContent).toContain('2 accounts selected');
        expect(root.textContent).toContain('$1,200.00');
        expect(root.textContent).toContain('Last known');
        ids.set([2]); balance.set(0); fixture.detectChanges();
        expect(root.textContent).toContain('Historical evaluation account with a long name');
        expect(root.querySelector('.acct-widget__value')?.textContent).toContain('$0.00');
        ids.set([]); fixture.detectChanges();
        expect(root.querySelector('.acct-widget__value')?.textContent?.trim()).toBe('—');
    });

    it('opens from the balance area and restores focus on Escape', async () => {
        const { fixture, root, trigger, open } = setup();
        await open();
        const close = root.querySelector<HTMLButtonElement>('.acct-dropdown__close')!;
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(document.activeElement).toBe(close);
        expect(root.querySelector('[role="dialog"]')?.getAttribute('aria-labelledby')).toBe('account-selection-title');
        close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); fixture.detectChanges();
        expect(root.querySelector('[role="dialog"]')).toBeNull();
        expect(document.activeElement).toBe(trigger);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    it('keeps active and historical selection in the existing account service', async () => {
        const { fixture, root, account, ids, open } = setup(); await open();
        root.querySelector<HTMLButtonElement>('.acct-dropdown__history-toggle')!.click(); fixture.detectChanges();
        const checkboxes = root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
        expect(checkboxes).toHaveLength(2);
        expect(checkboxes[1].checked).toBe(true);
        checkboxes[1].click(); fixture.detectChanges();
        expect(account.toggle).toHaveBeenCalledWith(2);
        expect(ids()).toEqual([1]);
        expect(root.textContent).toContain('Historical evaluation account with a long name');
        root.querySelectorAll<HTMLButtonElement>('.acct-dropdown__action')[1].click(); fixture.detectChanges();
        expect(account.deselectAll).toHaveBeenCalledOnce();
        expect(ids()).toEqual([]);
    });

    it('loads options only from its own tab and keeps its history separate from futures balances', async () => {
        const { root, open, ids, options, tab, selectTab } = setup([{ id: 'saved-account', label: 'Robinhood investment account 1' }]);
        await open();
        expect(tab('futures').getAttribute('aria-selected')).toBe('true');
        expect(options.loadAccounts).not.toHaveBeenCalled();
        expect(root.querySelector('a.acct-dropdown__import-link')).toBeNull();
        expect(root.querySelectorAll('input[type=checkbox]')).toHaveLength(1);
        selectTab('options');
        expect(tab('options').getAttribute('aria-selected')).toBe('true');
        expect(options.loadAccounts).toHaveBeenCalledOnce();
        expect(root.querySelector('a.acct-dropdown__import-link')?.getAttribute('href')).toBe('/journal/trades?asset=options&optionsAccount=saved-account');
        expect(root.querySelectorAll('input[type=checkbox]')).toHaveLength(0);
        expect(ids()).toEqual([1, 2]);
        expect(root.textContent).toContain('$1,200.00');
        selectTab('futures');
        expect(root.querySelector('input[type=checkbox]:checked')).not.toBeNull();
    });

    it('shows an honest equities empty state without querying or displaying Robinhood options', async () => {
        const { root, open, options, selectTab } = setup([{ id: 'saved-account', label: 'Robinhood investment account 1' }]);
        await open();
        selectTab('equities');
        expect(root.querySelector('#account-panel-equities')?.hasAttribute('hidden')).toBe(false);
        expect(root.querySelector('#account-panel-equities')?.textContent).toContain('Stock and ETF imports aren’t available yet.');
        expect(root.querySelector('a.acct-dropdown__import-link')).toBeNull();
        expect(options.loadAccounts).not.toHaveBeenCalled();
    });

    it('supports arrow keys, Home and End in the asset tabs', async () => {
        const { fixture, open, tab, options } = setup();
        await open();
        tab('futures').focus();
        const press = (key: string) => {
            document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
            fixture.detectChanges();
        };
        press('ArrowRight');
        expect(document.activeElement).toBe(tab('options'));
        expect(tab('options').getAttribute('tabindex')).toBe('0');
        expect(options.loadAccounts).not.toHaveBeenCalled();
        press('End');
        expect(document.activeElement).toBe(tab('equities'));
        press('Home');
        expect(document.activeElement).toBe(tab('futures'));
        press('ArrowLeft');
        expect(document.activeElement).toBe(tab('equities'));
    });

    it('can retry an options lookup without changing the futures selection', async () => {
        const { fixture, root, open, options, ids, selectTab } = setup(null, true);
        options.loadAccounts.mockRejectedValueOnce(new Error('Unavailable')).mockImplementationOnce(async () => options.accounts.set([]));
        await open();
        selectTab('options');
        expect(root.querySelector('[role="status"]')?.textContent).toContain('Loading options accounts');
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(root.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t load saved options accounts');
        });
        root.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
        await vi.waitFor(() => {
            fixture.detectChanges();
            expect(root.textContent).toContain('No imported options accounts yet');
        });
        expect(ids()).toEqual([1, 2]);
    });

    it('collapses historical accounts without changing selections or totals', async () => {
        const { fixture, root, ids, balance, open } = setup(); await open();
        const toggle = root.querySelector<HTMLButtonElement>('.acct-dropdown__history-toggle')!;
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.textContent).toContain('1 selected');
        expect(root.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
        toggle.click(); fixture.detectChanges(); toggle.click(); fixture.detectChanges();
        expect(ids()).toEqual([1, 2]); expect(balance()).toBe(1200);
    });

    it('searches historical names and IDs while preserving global selection', async () => {
        const { fixture, root, ids, open } = setup(); await open();
        const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
        const query = (value: string) => { search.value = value; search.dispatchEvent(new Event('input')); fixture.detectChanges(); };
        query('EVALUATION');
        expect(root.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
        expect(root.querySelector('.acct-dropdown__item')?.textContent).toContain('Historical evaluation');
        query('1'); expect(root.querySelector('.acct-dropdown__item')?.textContent).toContain('Live trading');
        query('nothing'); expect(root.textContent).toContain('No matching historical accounts');
        query(''); expect(root.querySelector<HTMLButtonElement>('.acct-dropdown__history-toggle')!.getAttribute('aria-expanded')).toBe('false');
        expect(ids()).toEqual([1, 2]);
    });

    it('closes when keyboard focus leaves, without stealing focus back', async () => {
        const { fixture, root, trigger, open } = setup(); await open();
        const outside = document.createElement('button'); document.body.append(outside);
        try {
            outside.focus(); fixture.detectChanges();
            expect(root.querySelector('[role="dialog"]')).toBeNull();
            expect(document.activeElement).toBe(outside);
            await open(); document.body.click(); fixture.detectChanges();
            expect(trigger.getAttribute('aria-expanded')).toBe('false');
        } finally { outside.remove(); }
    });

    it('disables both refresh controls while balances are refreshing', async () => {
        const { fixture, root, account, open } = setup(); await open();
        root.querySelector<HTMLButtonElement>('.acct-widget__refresh')!.click(); fixture.detectChanges();
        const buttons = root.querySelectorAll<HTMLButtonElement>('.acct-widget__refresh, .acct-dropdown__action--refresh');
        expect([...buttons].every(button => button.disabled)).toBe(true);
        buttons.forEach(button => button.click());
        expect(account.refreshBalances).toHaveBeenCalledOnce();
    });
});
