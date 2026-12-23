import { Trade } from '../models/trade.model';
import { tradeSessionDateStr } from './market-holidays';
import { tradeTimestamp } from './trade-decisions.utils';

export interface DayStats {
    totalTrades: number;
    netPnl: number;
    grossPnl: number;
    commissions: number;
    winners: number;
    losers: number;
    breakeven: number;
    winRate: number;
    totalVolume: number;
    avgNetPnl: number;
    bestTrade: Trade | null;
    worstTrade: Trade | null;
}

export interface EquityCurve {
    labels: string[];
    values: number[];
}

export type EquityCurveGrouping = 'trade' | 'hour' | 'day';

/** Realized trades use their exit; open trades and missing exits use entry.
 * Preserve the historical midnight UTC interpretation of date-only records.
 * An embedded ISO time always wins over a separate, local clock field. */
function tradeEventTime(trade: Trade): number | null {
    const exit = trade.status === 'closed' && !!trade.exitDate;
    return tradeTimestamp(exit ? trade.exitDate : trade.entryDate,
        (exit ? trade.exitTime : trade.entryTime) || '00:00:00Z');
}

export function tradeSessionDay(trade: Trade): string | null {
    const time = tradeEventTime(trade);
    return time === null ? null : tradeSessionDateStr(time);
}

/** One pass per filtered workspace, independent of calendar navigation and note edits. */
export function groupTradesBySession(trades: readonly Trade[]): ReadonlyMap<string, Trade[]> {
    const sessions = new Map<string, Trade[]>();
    for (const trade of trades) {
        const day = tradeSessionDay(trade);
        if (!day) continue;
        const bucket = sessions.get(day);
        if (bucket) bucket.push(trade);
        else sessions.set(day, [trade]);
    }
    return sessions;
}

export function computeDayStats(trades: Trade[]): DayStats {
    const closed = trades.filter(t => t.status === 'closed');
    const netPnl = closed.reduce((sum, t) => sum + (t.netPnl ?? t.pnl ?? 0), 0);
    const grossPnl = closed.reduce((sum, t) => sum + (t.pnl ?? 0), 0);
    const commissions = closed.reduce((sum, t) => sum + (t.fees ?? 0), 0);
    const totalVolume = closed.reduce((sum, t) => sum + (t.quantity ?? 0), 0);
    const winners = closed.filter(t => (t.netPnl ?? t.pnl ?? 0) > 0).length;
    const losers = closed.filter(t => (t.netPnl ?? t.pnl ?? 0) < 0).length;
    const breakeven = closed.length - winners - losers;
    const winRate = closed.length > 0 ? (winners / closed.length) * 100 : 0;
    const avgNetPnl = closed.length > 0 ? netPnl / closed.length : 0;

    let bestTrade: Trade | null = null;
    let worstTrade: Trade | null = null;
    if (closed.length > 0) {
        bestTrade  = closed.reduce((best, t)  => (t.netPnl ?? t.pnl ?? 0) > (best.netPnl ?? best.pnl ?? 0) ? t : best, closed[0]);
        worstTrade = closed.reduce((worst, t) => (t.netPnl ?? t.pnl ?? 0) < (worst.netPnl ?? worst.pnl ?? 0) ? t : worst, closed[0]);
    }

    return { totalTrades: closed.length, netPnl, grossPnl, commissions, winners, losers, breakeven, winRate, totalVolume, avgNetPnl, bestTrade, worstTrade };
}

/**
 * Balance at the start of a given trading day.
 *
 * = base (opening/funded balance) + Σ netPnl of closed trades whose CME
 *   session date is STRICTLY BEFORE cutoffDate (YYYY-MM-DD).
 *
 * Used by the journal day-view and anywhere else a windowed equity anchor
 * is needed. Pre-filters to closed trades with netPnl; callers are
 * responsible for scoping `trades` to the relevant accounts first.
 */
export function computeWindowedBalance(base: number, trades: Trade[], cutoffDate: string): number {
    return base + trades
        .filter(t => {
            if (t.status !== 'closed' || t.netPnl === undefined) return false;
            const day = tradeSessionDay(t);
            return day !== null && day < cutoffDate;
        })
        .reduce((sum, t) => sum + (t.netPnl ?? 0), 0);
}

export function buildEquityCurve(trades: Trade[], startingBalance = 0, order: 'entry' | 'exit' = 'entry'): EquityCurve {
    const sorted = [...trades]
        .filter(t => t.status === 'closed')
        .sort((a, b) => {
            if (order === 'exit') return (tradeEventTime(a) ?? 0) - (tradeEventTime(b) ?? 0);
            const aKey = `${a.entryDate}T${a.entryTime ?? '00:00'}`;
            const bKey = `${b.entryDate}T${b.entryTime ?? '00:00'}`;
            return aKey.localeCompare(bKey);
        });

    const labels: string[] = ['Start'];
    const values: number[] = [startingBalance];
    let cumulative = startingBalance;

    sorted.forEach((t, i) => {
        cumulative += (t.netPnl ?? t.pnl ?? 0);
        labels.push(order === 'exit' ? `#${i + 1}` : t.entryTime ? t.entryTime.substring(0, 5) : `#${i + 1}`);
        values.push(Math.round(cumulative * 100) / 100);
    });

    return { labels, values };
}

/** Dashboard equity series grouped by realization time and anchored to an opening balance. */
export function buildPerformanceEquityCurve(
    trades: Trade[],
    startingBalance: number,
    grouping: EquityCurveGrouping,
): EquityCurve {
    const closed: Array<{ date: Date; pnl: number }> = [];
    for (const trade of trades) {
        if (trade.status !== 'closed' || trade.netPnl === undefined) continue;
        const timestamp = tradeEventTime(trade);
        if (timestamp === null) continue;
        closed.push({ date: new Date(timestamp), pnl: trade.netPnl });
    }
    closed.sort((left, right) => left.date.getTime() - right.date.getTime());
    const points: Array<{ label: string; pnl: number; timestamp: number }> = [];

    if (grouping === 'trade') {
        for (const { date, pnl } of closed) {
            points.push({
                label: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                pnl,
                timestamp: date.getTime(),
            });
        }
    } else {
        const grouped = new Map<string, { date: Date; pnl: number }>();
        for (const { date: realizedAt, pnl } of closed) {
            const key = grouping === 'hour'
                ? new Date(realizedAt.getFullYear(), realizedAt.getMonth(), realizedAt.getDate(), realizedAt.getHours()).toISOString()
                : tradeSessionDateStr(realizedAt.getTime());
            const date = grouping === 'hour' ? new Date(key) : new Date(`${key}T12:00:00`);
            const current = grouped.get(key);
            grouped.set(key, { date, pnl: (current?.pnl ?? 0) + pnl });
        }
        for (const { date, pnl } of grouped.values()) {
            points.push({
                label: grouping === 'hour'
                    ? date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' })
                    : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                pnl,
                timestamp: date.getTime(),
            });
        }
        points.sort((left, right) => left.timestamp - right.timestamp);
    }

    let cumulative = startingBalance;
    const labels = ['Start'];
    const values = [Math.round(cumulative * 100) / 100];
    for (const point of points) {
        cumulative += point.pnl;
        labels.push(point.label);
        values.push(Math.round(cumulative * 100) / 100);
    }
    return { labels, values };
}
