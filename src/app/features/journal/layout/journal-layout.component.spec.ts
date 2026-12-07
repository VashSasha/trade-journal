import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trade } from '../../../core/models/trade.model';
import { filterTradeAssetClass, parseAssetClass } from '../../../core/utils/asset-class-filter';
import { JournalLayoutComponent } from './journal-layout.component';

@Component({ standalone: true, template: 'Journal view' })
class JournalViewStub {}

afterEach(() => TestBed.resetTestingModule());

describe('journal asset-class filter', () => {
    it('classifies trades individually even in the same account', () => {
        const trades = [
            { assetType: 'futures', accountId: '1' }, { assetType: 'option', accountId: '1' }, { assetType: 'stock', accountId: '1' },
        ] as Trade[];
        expect(filterTradeAssetClass(trades, parseAssetClass(null))).toBe(trades);
        expect(filterTradeAssetClass(trades, parseAssetClass('futures'))).toEqual([trades[0]]);
        expect(filterTradeAssetClass(trades, parseAssetClass('options'))).toEqual([trades[1]]);
        expect(parseAssetClass('unknown')).toBe('all');
    });

    it('switches asset classes without navigating away, and keeps the filter when changing journal tabs', async () => {
        TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'journal', component: JournalLayoutComponent, children: [
            { path: 'daily', component: JournalViewStub }, { path: 'trades', component: JournalViewStub },
        ] }])] });
        const harness = await RouterTestingHarness.create('/journal/daily?asset=options&optionsAccount=saved');
        const router = TestBed.inject(Router);
        const root = harness.fixture.nativeElement as HTMLElement;
        const link = (text: string) => [...root.querySelectorAll('a')].find(a => a.textContent?.trim() === text)!;
        expect(link('Options').getAttribute('aria-current')).toBe('true');
        link('Futures').click();
        await vi.waitFor(() => expect(router.url).toBe('/journal/daily?asset=futures'));
        harness.detectChanges();
        expect(link('Futures').getAttribute('aria-current')).toBe('true');
        link('Trade notes').click();
        await vi.waitFor(() => expect(router.url).toBe('/journal/trades?asset=futures'));
        harness.detectChanges();
        link('All').click();
        await vi.waitFor(() => expect(router.url).toBe('/journal/trades'));
    });
});
