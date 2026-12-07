import { inject, Signal, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map } from 'rxjs';
import { Trade } from '../models/trade.model';

export type AssetClassFilter = 'all' | 'futures' | 'options';

export function parseAssetClass(value: string | null): AssetClassFilter {
    return value === 'futures' || value === 'options' ? value : 'all';
}

/** Route-local so Journal/Analytics filtering never changes the dashboard or live alerts. */
export function injectAssetClassFilter(): Signal<AssetClassFilter> {
    const route = inject(ActivatedRoute, { optional: true });
    return route ? toSignal(route.queryParamMap.pipe(map(params => parseAssetClass(params.get('asset')))), {
        initialValue: parseAssetClass(route.snapshot.queryParamMap.get('asset')),
    }) : signal('all');
}

export function filterTradeAssetClass(trades: Trade[], asset: AssetClassFilter): Trade[] {
    if (asset === 'all') return trades;
    return trades.filter(trade => trade.assetType === (asset === 'options' ? 'option' : 'futures'));
}
