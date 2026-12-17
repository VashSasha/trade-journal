import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { Trade } from '../../core/models/trade.model';
import { AccountService } from '../../core/services/account.service';
import { FilterService } from '../../core/services/filter.service';
import { TradeService } from '../../core/services/trade.service';
import { AnalyticsDataService } from './analytics-data.service';

function closed(netPnl: number, exitDate: string, extra: Partial<Trade> = {}): Trade {
    return { accountId: 'A', assetType: 'futures', symbol: 'MNQ', status: 'closed',
        entryDate: exitDate, entryTime: '09:00', exitDate, exitTime: '10:00', netPnl, ...extra } as Trade;
}

describe('Analytics equity for the selected trading sessions', () => {
    function setup(rows: Trade[]) {
        const queryParamMap = convertToParamMap({ asset: 'futures' });
        TestBed.configureTestingModule({ providers: [
            AnalyticsDataService, FilterService,
            { provide: AccountService, useValue: { openingBalance: () => 25_000 } },
            { provide: TradeService, useValue: { trades: signal(rows) } },
            { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap }, queryParamMap: of(queryParamMap) } },
        ] });
        const filters = TestBed.inject(FilterService);
        filters.setDateRange(new Date(2026, 7, 11), new Date(2026, 7, 11));
        filters.updateAccounts(['A']);
        return { filters, data: TestBed.inject(AnalyticsDataService) };
    }

    it('includes only earlier realizations in the baseline and orders points by closing time', () => {
        const { data } = setup([
            closed(15, '2026-08-10'),
            closed(50, '2026-08-11', { entryDate: '2026-08-09', exitTime: '12:00' }),
            closed(-5, '2026-08-10', { exitTime: '17:00' }),
            closed(20, '2026-08-11'),
        ]);
        expect(data.equityBaseline()).toBe(25_015);
        expect(data.equityCurveData().values).toEqual([25_015, 25_010, 25_030, 25_080]);
    });

    it('does not import future profits or out-of-scope history into an empty period', () => {
        const { data, filters } = setup([
            closed(-10, '2026-08-10'),
            closed(100, '2026-08-12'),
            closed(50, '2026-08-10', { accountId: 'B' }),
            closed(25, '2026-08-10', { assetType: 'option' }),
            closed(15, '2026-08-10', { symbol: 'ES' }),
        ]);
        filters.toggleSymbol('MNQ');
        expect(data.equityCurveData().values).toEqual([24_990]);
        filters.updateAccounts([]);
        expect(data.equityCurveData().values).toEqual([25_000]);
        filters.updateAccounts(['A']);
        filters.setDateRange(null, null);
        expect(data.equityCurveData().values).toEqual([25_000, 24_990, 25_090]);
    });
});
