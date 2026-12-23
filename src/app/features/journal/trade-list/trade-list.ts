import { Component, computed, effect, inject, linkedSignal, signal, DOCUMENT } from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { TradeService } from '../../../core/services/trade.service';
import { SyncService } from '../../../core/services/sync.service';
import { FilterService } from '../../../core/services/filter.service';
import { Trade } from '../../../core/models/trade.model';
import { TradeTableComponent } from '../../../shared/components/trade-table/trade-table.component';
import { filterTradeAssetClass, injectAssetClassFilter } from '../../../core/utils/asset-class-filter';
import { OptionsActivityComponent } from '../../options-activity/options-activity.component';

type SortField = 'symbol' | 'assetType' | 'entryDate' | 'pnl' | 'status';
type SortDirection = 'asc' | 'desc';

/** Spreadsheet export only. Keep numeric losses numeric; protect text that
 * could be interpreted as a formula on import, even after trimming spaces. */
function csvField(value: string | number | undefined): string {
    if (typeof value === 'number') return String(value);
    const text = value ?? '';
    const prefix = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]/u.test(text) ? '\t' : '';
    return '"' + prefix + text.replaceAll('"', '""') + '"';
}

@Component({
    selector: 'app-trade-list',
    standalone: true,
    imports: [CurrencyPipe, RouterLink, TradeTableComponent, OptionsActivityComponent],
    templateUrl: './trade-list.html',
    styleUrl: './trade-list.scss'
})
export class TradeListComponent {
    private tradeService = inject(TradeService);
    private syncService = inject(SyncService);
    private filterService = inject(FilterService);
    private document = inject(DOCUMENT);
    readonly assetClass = injectAssetClassFilter();

    // Signals for filtering and sorting
    searchQuery = signal('');
    statusFilter = signal<'all' | 'open' | 'closed' | 'missed'>('all');
    visibleCount = signal(50);

    isImporting = this.syncService.isSyncing;

    constructor() {
        effect(() => {
            this.assetClass();
            this.visibleCount.set(50);
            this.selectedTradeIds.set(new Set());
        });
    }

    async importTrades() {
        try {
            const count = await this.syncService.syncTrades();
            if (count > 0) {
                alert(`Successfully imported ${count} trades!`);
            } else {
                alert('No new trades found to import.');
            }
        } catch (err) {
            alert('Failed to import trades. Please check your settings.');
        }
    }
    sortField = signal<SortField>('entryDate');
    sortDirection = signal<SortDirection>('desc');

    // Get all trades from service
    allTrades = this.tradeService.trades;

    // Account-filtered trades (no search/status filter) — used for stats so they
    // reflect the selected account regardless of what's typed in the search box.
    private accountFilteredTrades = computed(() =>
        filterTradeAssetClass(this.filterService.filterTradesIgnoreDateRange(this.allTrades()), this.assetClass())
    );
    readonly hasLoggedTrades = computed(() => this.accountFilteredTrades().length > 0);

    // Filtered and sorted trades (account filter applied via FilterService)
    filteredTrades = computed(() => {
        let trades = this.accountFilteredTrades();

        // Filter by search query
        const query = this.searchQuery().toLowerCase();
        if (query) {
            trades = trades.filter(t =>
                t.symbol.toLowerCase().includes(query) ||
                t.setup?.toLowerCase().includes(query)
            );
        }

        // Filter by status
        const status = this.statusFilter();
        if (status !== 'all') {
            trades = trades.filter(t => t.status === status);
        }

        // Sort
        const field = this.sortField();
        const direction = this.sortDirection();

        trades = [...trades].sort((a, b) => {
            let aVal: any = a[field];
            let bVal: any = b[field];

            // Handle null/undefined
            if (aVal === null || aVal === undefined) return 1;
            if (bVal === null || bVal === undefined) return -1;

            // Compare
            if (aVal < bVal) return direction === 'asc' ? -1 : 1;
            if (aVal > bVal) return direction === 'asc' ? 1 : -1;
            return 0;
        });

        return trades;
    });

    visibleTrades = computed(() => this.filteredTrades().slice(0, this.visibleCount()));
    hasMore = computed(() => this.filteredTrades().length > this.visibleCount());

    // Retain only rows still on screen, including when the same trade ID
    // appears in another user's workspace. Loading more does not clear checks.
    readonly selectedTradeIds = linkedSignal<Trade[], Set<string>>({
        source: this.visibleTrades,
        computation: (visible, previous) => {
            if (!previous?.value.size) return new Set<string>();
            const owners = new Map(previous.source.map(t => [t.id, t.userId]));
            return new Set(visible
                .filter(t => previous.value.has(t.id) && owners.get(t.id) === t.userId)
                .map(t => t.id));
        },
    });

    // Stats derived from account-filtered trades so they match the table
    stats = computed(() => this.tradeService.calculateStats(this.accountFilteredTrades()));
    missedTradesCount = computed(() => this.accountFilteredTrades().filter(t => t.status === 'missed').length);

    setStatusFilter(status: 'all' | 'open' | 'closed' | 'missed'): void {
        this.statusFilter.set(status);
        this.visibleCount.set(50);
    }

    loadMore(): void {
        this.visibleCount.update(n => n + 50);
    }

    setSort(field: SortField): void {
        if (this.sortField() === field) {
            // Toggle direction
            this.sortDirection.set(this.sortDirection() === 'asc' ? 'desc' : 'asc');
        } else {
            this.sortField.set(field);
            this.sortDirection.set('desc');
        }
    }

    onSearchInput(event: Event): void {
        const input = event.target as HTMLInputElement;
        this.searchQuery.set(input.value);
        this.visibleCount.set(50);
    }

    deleteSelected(): void {
        const ids = this.selectedTradeIds();
        if (!ids.size || !confirm(`Delete ${ids.size} selected trade${ids.size === 1 ? '' : 's'}?`)) return;
        this.tradeService.deleteTrades(ids);
        this.selectedTradeIds.set(new Set());
    }

    exportSelected(): void {
        const ids = this.selectedTradeIds();
        const trades = this.visibleTrades().filter(t => ids.has(t.id));
        if (trades.length === 0) return;

        const headers = ['Date', 'Symbol', 'Type', 'Side', 'Status', 'Entry', 'Exit', 'Qty', 'PnL', 'Fees', 'Setup', 'Notes'];
        const csvContent = [
            headers.join(','),
            ...trades.map(t => [
                t.entryDate,
                t.symbol,
                t.assetType,
                t.direction,
                t.status,
                t.entryPrice,
                t.exitPrice,
                t.quantity,
                t.netPnl ?? 0,
                t.fees ?? 0,
                t.setup,
                t.notes
            ].map(csvField).join(','))
        ].join('\r\n');

        const blob = new Blob([csvContent], { type: 'text/csv' });
        const url = window.URL.createObjectURL(blob);
        const a = this.document.createElement('a');
        a.href = url;
        a.download = `trades_export_${new Date().toISOString().split('T')[0]}.csv`;
        a.click();
        window.URL.revokeObjectURL(url);
    }
}
