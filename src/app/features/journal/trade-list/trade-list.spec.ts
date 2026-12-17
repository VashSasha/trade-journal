import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { Trade } from '../../../core/models/trade.model';
import { FilterService } from '../../../core/services/filter.service';
import { SyncService } from '../../../core/services/sync.service';
import { TradeService } from '../../../core/services/trade.service';
import { TradeListComponent } from './trade-list';

describe('Journal trade list', () => {
    function setup() {
        const trades = signal([
            { id: 'a', userId: 'one', accountId: 'A', symbol: 'NQ', entryDate: '2026-08-01', status: 'closed', direction: 'long' },
            { id: 'b', userId: 'one', accountId: 'B', symbol: 'ES', entryDate: '2026-08-02', status: 'open', direction: 'short' },
        ] as Trade[]);
        const deleteTrades = vi.fn();
        TestBed.configureTestingModule({ providers: [
            provideRouter([]), FilterService,
            { provide: SyncService, useValue: { isSyncing: signal(false) } },
            { provide: TradeService, useValue: { trades, deleteTrades, calculateStats: TradeService.prototype.calculateStats } },
        ] });
        const fixture = TestBed.createComponent(TradeListComponent);
        fixture.detectChanges();
        const root = fixture.nativeElement as HTMLElement;
        const selectAll = root.querySelector<HTMLInputElement>('thead input')!;
        const first = root.querySelector<HTMLInputElement>('tbody input')!;
        return { fixture, list: fixture.componentInstance, root, selectAll, first,
            trades, deleteTrades, filters: TestBed.inject(FilterService) };
    }

    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('counts missed rows in All and exposes the active status to assistive technology', () => {
        const { fixture, root, trades, list } = setup();
        trades.update(rows => [...rows, { ...rows[0], id: 'missed', status: 'missed' }]);
        fixture.detectChanges();
        const buttons = root.querySelectorAll<HTMLButtonElement>('.trade-list__status-btn');
        expect(buttons[0].textContent).toContain('3');
        expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
        buttons[3].click(); fixture.detectChanges();
        expect(buttons[3].getAttribute('aria-pressed')).toBe('true');
        expect(list.visibleTrades().map(t => t.id)).toEqual(['missed']);
    });

    it('exports only checked rows with quoted text, literal formulas, numeric losses and zero exits', async () => {
        const { list, trades } = setup();
        trades.update(rows => [{ ...rows[0], symbol: 'NQ,"June"', setup: '  =1+1',
            notes: 'first\nsecond "note"', exitPrice: 0, entryPrice: 2, netPnl: -4, quantity: 2 }, rows[1]]);
        list.selectedTradeIds.set(new Set(['a']));
        let file: Blob | undefined;
        vi.stubGlobal('URL', class extends URL {
            static override createObjectURL(value: Blob) { file = value; return 'blob:mock'; }
            static override revokeObjectURL() {}
        });
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        list.exportSelected();
        expect(file).toBeDefined();
        const csv = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(file!);
        });
        expect(csv).toContain('"NQ,""June"""');
        expect(csv).toContain(',2,0,2,-4,0,');
        expect(csv).toContain('"\t  =1+1"');
        expect(csv).toContain('"first\nsecond ""note"""');
        expect(csv).not.toContain('ES');
    });

    it('never deletes a hidden selection after switching accounts or status', () => {
        const { list, filters, selectAll, deleteTrades } = setup();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        selectAll.click();
        expect(list.selectedTradeIds().size).toBe(2);
        filters.updateAccounts(['A']);
        list.deleteSelected();
        expect(deleteTrades).toHaveBeenCalledWith(new Set(['a']));
        list.selectedTradeIds.set(new Set(['a']));
        list.setStatusFilter('open');
        list.deleteSelected();
        expect(confirm).toHaveBeenCalledOnce();
    });

    it('does not restore hidden selections when clearing a search or changing users', () => {
        const { list, trades, selectAll } = setup();
        selectAll.click();
        list.searchQuery.set('ES');
        expect(list.selectedTradeIds()).toEqual(new Set(['b']));
        list.searchQuery.set('');
        expect(list.selectedTradeIds()).toEqual(new Set(['b']));
        trades.update(rows => rows.map(row => ({ ...row, userId: 'two' })));
        expect(list.selectedTradeIds().size).toBe(0);
    });

    it('updates the header checkbox when the selected rows change', () => {
        const { fixture, first, selectAll } = setup();
        selectAll.click(); fixture.detectChanges();
        first.click(); fixture.detectChanges();
        expect(selectAll.checked).toBe(false);
        expect(selectAll.indeterminate).toBe(true);
        first.click(); fixture.detectChanges();
        expect(selectAll.checked).toBe(true);
        expect(selectAll.indeterminate).toBe(false);
    });
});
