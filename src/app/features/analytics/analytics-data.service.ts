import { computed, inject, Injectable, signal } from '@angular/core';
import { AccountService } from '../../core/services/account.service';
import { FilterService } from '../../core/services/filter.service';
import { TradeService } from '../../core/services/trade.service';
import { toDateStr } from '../../core/utils/market-holidays';
import { buildEquityCurve, computeWindowedBalance } from '../../core/utils/trade-stats.utils';
import { filterTradeAssetClass, injectAssetClassFilter } from '../../core/utils/asset-class-filter';
import {
    AnalyticsUnit,
    analyticsUnitLabel,
    buildAnalyticsObservations,
} from './utils/analytics-performance.utils';

/** Shared, scoped projections consumed independently by Analytics widgets. */
@Injectable()
export class AnalyticsDataService {
    private readonly filters = inject(FilterService);
    private readonly trades = inject(TradeService);
    private readonly accounts = inject(AccountService);

    readonly assetClass = injectAssetClassFilter();
    readonly unit = signal<AnalyticsUnit>('decision');
    readonly unitLabel = computed(() => analyticsUnitLabel(this.unit()));
    readonly filteredTrades = computed(() => filterTradeAssetClass(this.filters.filterTrades(this.trades.trades()), this.assetClass()));
    readonly observations = computed(() =>
        buildAnalyticsObservations(this.filteredTrades(), this.unit()),
    );
    readonly equityBaseline = computed(() => {
        const balance = this.accounts.openingBalance();
        const start = this.filters.filters().dateRange.start;
        if (!start) return balance;
        // The first entry can predate the window (overnight positions) or
        // not exist at all. Anchor to the requested session, not a trade.
        const history = this.filters.filterTradesIgnoreDateRange(this.trades.trades());
        return computeWindowedBalance(balance, filterTradeAssetClass(history, this.assetClass()), toDateStr(start));
    });
    readonly equityCurveData = computed(() =>
        buildEquityCurve(this.filteredTrades(), this.equityBaseline(), 'exit'),
    );
}
