import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OptionsActivityComponent } from './options-activity.component';
import { OptionsActivityService, type OptionsActivityPage } from './options-activity.service';

const page = (contract_symbol: string, nextOffset: number | null = null): OptionsActivityPage => ({
    rows: [{ transaction_date: '2026-12-01', activity_type: 'BUY_TO_OPEN', contract_symbol, units: '1',
        price_per_share: '1.234567891234', amount: '-123.4567891234', currency: 'USD', recorded_fee: null }],
    nextOffset,
});

function setup(readPage = vi.fn<(id: string, day: string | null, offset: number) => Promise<OptionsActivityPage>>()) {
    TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: OptionsActivityService, useValue: {
        allowed: signal(true), accounts: signal([{ id: 'one', label: 'Robinhood 1' }, { id: 'two', label: 'Robinhood 2' }]),
        loadAccounts: () => Promise.resolve(), readPage,
    } }] });
    const fixture = TestBed.createComponent(OptionsActivityComponent);
    return { fixture, readPage, element: fixture.nativeElement as HTMLElement };
}

afterEach(() => TestBed.resetTestingModule());

describe('options activity', () => {
    it('renders exact saved cash amounts and loads the next page without creating trade stats', async () => {
        const { fixture, element, readPage } = setup();
        readPage.mockResolvedValueOnce(page('First contract', 30)).mockResolvedValueOnce(page('Second contract'));
        fixture.detectChanges();
        await vi.waitFor(() => { fixture.detectChanges(); expect(element.textContent).toContain('First contract'); });
        expect(element.textContent).toContain('Cash amounts are not trade P&L');
        expect(element.textContent).toContain('-123.4567891234 USD');
        element.querySelector<HTMLButtonElement>('.options-activity__more')!.click();
        await vi.waitFor(() => { fixture.detectChanges(); expect(element.textContent).toContain('Second contract'); });
        expect(element.textContent).toContain('First contract');
        expect(readPage.mock.calls).toEqual([['one', null, 0], ['one', null, 30]]);
    });

    it('ignores an in-flight response from the previous journal day', async () => {
        const { fixture, element, readPage } = setup();
        let resolveOld!: (value: OptionsActivityPage) => void;
        readPage.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; })).mockResolvedValueOnce(page('New day contract'));
        fixture.componentRef.setInput('date', '2026-12-01');
        fixture.detectChanges();
        fixture.componentRef.setInput('date', '2026-12-02');
        fixture.detectChanges();
        await vi.waitFor(() => { fixture.detectChanges(); expect(element.textContent).toContain('New day contract'); });
        resolveOld(page('Older contract'));
        await Promise.resolve();
        fixture.detectChanges();
        expect(element.textContent).not.toContain('Older contract');
        expect(readPage.mock.calls).toEqual([['one', '2026-12-01', 0], ['one', '2026-12-02', 0]]);
    });
});
