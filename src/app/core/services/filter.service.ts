import { Injectable, signal } from '@angular/core';
import { Trade } from '../models/trade.model';
import { toDateStr } from '../utils/market-holidays';
import { tradeSessionDay } from '../utils/trade-stats.utils';

export interface FilterState {
    dateRange: { start: Date | null; end: Date | null };
    symbols: string[];
    setups: string[];
    sides: ('long' | 'short')[];
    accountIds: string[];
    accountSelectionActive?: boolean;
}

@Injectable({
    providedIn: 'root'
})
export class FilterService {
    // State
    private state = signal<FilterState>({
        dateRange: { start: null, end: null },
        symbols: [],
        setups: [],
        sides: [],
        accountIds: []
    });

    // Selectors
    filters = this.state.asReadonly();

    // Actions
    setDateRange(start: Date | null, end: Date | null) {
        this.state.update(s => ({ ...s, dateRange: { start, end } }));
    }

    toggleSymbol(symbol: string) {
        this.state.update(s => {
            const symbols = s.symbols.includes(symbol)
                ? s.symbols.filter(x => x !== symbol)
                : [...s.symbols, symbol];
            return { ...s, symbols };
        });
    }

    toggleSetup(setup: string) {
        this.state.update(s => {
            const setups = s.setups.includes(setup)
                ? s.setups.filter(x => x !== setup)
                : [...s.setups, setup];
            return { ...s, setups };
        });
    }

    toggleSide(side: 'long' | 'short') {
        this.state.update(s => {
            const sides = s.sides.includes(side)
                ? s.sides.filter(x => x !== side)
                : [...s.sides, side];
            return { ...s, sides };
        });
    }

    toggleAccount(accountId: string) {
        this.state.update(s => {
            const accountIds = s.accountIds.includes(accountId)
                ? s.accountIds.filter(x => x !== accountId)
                : [...s.accountIds, accountId];
            return { ...s, accountIds, accountSelectionActive: true };
        });
    }

    updateAccounts(accountIds: string[], accountSelectionActive = true) {
        this.state.update(s => ({ ...s, accountIds, accountSelectionActive }));
    }

    reset() {
        this.state.update(s => ({
            dateRange: { start: null, end: null },
            symbols: [],
            setups: [],
            sides: [],
            accountIds: s.accountIds,
            accountSelectionActive: s.accountSelectionActive
        }));
    }

    // Filtering Logic
    filterTrades(trades: Trade[]): Trade[] {
        const s = this.state();
        const start = s.dateRange.start && toDateStr(s.dateRange.start);
        const end = s.dateRange.end && toDateStr(s.dateRange.end);

        return trades.filter(t => {
            // Date Range — use the same session-date attribution as the calendar:
            // closed trades are attributed to their exitDate (session-adjusted),
            // open trades to their entryDate (session-adjusted).
            if (start || end) {
                const day = tradeSessionDay(t);
                if (!day || (start && day < start) || (end && day > end)) return false;
            }

            // Symbols
            if (s.symbols.length > 0 && !s.symbols.includes(t.symbol)) return false;

            // Setups
            if (s.setups.length > 0 && (!t.setup || !s.setups.includes(t.setup))) return false;

            // Sides
            if (s.sides.length > 0 && !s.sides.includes(t.direction)) return false;

            if (s.accountSelectionActive && !s.accountIds.includes(t.accountId || '0')) return false;

            return true;
        });
    }

    /** Same as filterTrades() but skips the date range filter.
     *  Use for components that manage their own date navigation (e.g. calendar heatmap). */
    filterTradesIgnoreDateRange(trades: Trade[]): Trade[] {
        const s = this.state();

        return trades.filter(t => {
            if (s.symbols.length > 0 && !s.symbols.includes(t.symbol)) return false;
            if (s.setups.length > 0 && (!t.setup || !s.setups.includes(t.setup))) return false;
            if (s.sides.length > 0 && !s.sides.includes(t.direction)) return false;

            if (s.accountSelectionActive && !s.accountIds.includes(t.accountId || '0')) return false;

            return true;
        });
    }
}
