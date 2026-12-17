import { expect } from 'vitest';
import { buildEquityCurve, buildPerformanceEquityCurve, computeWindowedBalance } from './trade-stats.utils';
import type { Trade } from '../models/trade.model';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Build a minimal closed Trade for use in tests. exitDate defaults to entryDate. */
function trade(
    netPnl: number,
    sessionDate: string,     // YYYY-MM-DD — stored at noon so session roll never fires
    overrides: Partial<Trade> = {}
): Trade {
    const iso = `${sessionDate}T12:00:00`;
    return {
        id: crypto.randomUUID(),
        userId: 'u1',
        symbol: 'ES',
        assetType: 'futures',
        direction: 'long',
        entryDate: iso,
        entryPrice: 5000,
        quantity: 1,
        exitDate: iso,
        status: 'closed',
        netPnl,
        createdAt: iso,
        updatedAt: iso,
        ...overrides,
    } as Trade;
}

// ── computeWindowedBalance ────────────────────────────────────────────────────

describe('computeWindowedBalance', () => {
    const BASE = 25_000;

    it('does not double count late split-time exits in the next opening balance', () => {
        const day = '2026-08-10';
        const rows = [trade(40, day, { exitDate: day, exitTime: '16:59' }),
            trade(-10, day, { exitDate: day, exitTime: '17:00' })];
        expect(computeWindowedBalance(BASE, rows, '2026-08-11')).toBe(BASE + 40);
    });

    it('returns base unchanged when there are no trades', () => {
        expect(computeWindowedBalance(BASE, [], '2026-08-10')).toBe(BASE);
    });

    it('returns base unchanged when all trades fall ON the cutoff date', () => {
        const trades = [trade(500, '2026-08-10'), trade(200, '2026-08-10')];
        expect(computeWindowedBalance(BASE, trades, '2026-08-10')).toBe(BASE);
    });

    it('includes trades BEFORE the cutoff and excludes trades ON or AFTER it', () => {
        const trades = [
            trade(300, '2026-08-08'),   // before → included
            trade(200, '2026-08-09'),   // before → included
            trade(400, '2026-08-10'),   // ON cutoff → excluded
            trade(100, '2026-08-11'),   // after → excluded
        ];
        expect(computeWindowedBalance(BASE, trades, '2026-08-10')).toBe(BASE + 300 + 200);
    });

    it('handles losses (negative netPnl) correctly', () => {
        const trades = [
            trade(-500, '2026-08-08'),
            trade(200, '2026-08-09'),
        ];
        expect(computeWindowedBalance(BASE, trades, '2026-08-10')).toBe(BASE - 300);
    });

    it('skips open (non-closed) trades', () => {
        const openTrade = trade(999, '2026-08-08', { status: 'open', exitDate: undefined });
        expect(computeWindowedBalance(BASE, [openTrade], '2026-08-10')).toBe(BASE);
    });

    it('skips closed trades where netPnl is undefined', () => {
        const noNetPnl = trade(0, '2026-08-08', { netPnl: undefined });
        expect(computeWindowedBalance(BASE, [noNetPnl], '2026-08-10')).toBe(BASE);
    });

    it('uses exitDate when present for the session-date comparison', () => {
        // exitDate is '2026-08-09' (before cutoff) even though entryDate would be '2026-08-10'
        const t = trade(150, '2026-08-10', {
            entryDate: '2026-08-10T12:00:00',
            exitDate: '2026-08-09T12:00:00',
        });
        expect(computeWindowedBalance(BASE, [t], '2026-08-10')).toBe(BASE + 150);
    });

    it('a past-day baseline equals openingBalance + all prior P&L', () => {
        // Simulate three consecutive trading days leading up to Aug 10.
        const trades = [
            trade(400, '2026-08-07'),
            trade(-100, '2026-08-08'),
            trade(250, '2026-08-09'),
        ];
        // Balance at start of Aug 10 = 25000 + 400 - 100 + 250 = 25550
        expect(computeWindowedBalance(BASE, trades, '2026-08-10')).toBe(25_550);
    });

    it('curve-end minus baseline equals the day P&L (round-trip invariant)', () => {
        const dayPnl = 320;
        const dayTrades = [trade(dayPnl, '2026-08-10')];
        const priorTrades = [trade(200, '2026-08-09')];
        const allTrades = [...priorTrades, ...dayTrades];

        const baseline = computeWindowedBalance(BASE, allTrades, '2026-08-10');
        const curve = buildEquityCurve(dayTrades, baseline);

        // curve.values[0] is the baseline (Start), last value is baseline + dayPnl
        expect(curve.values[curve.values.length - 1] - curve.values[0]).toBeCloseTo(dayPnl);
    });
});

// ── buildEquityCurve ──────────────────────────────────────────────────────────

describe('buildEquityCurve', () => {
    it('starts with the given baseline and no trades → single point', () => {
        const { labels, values } = buildEquityCurve([], 25_000);
        expect(labels).toEqual(['Start']);
        expect(values).toEqual([25_000]);
    });

    it('flat day (0 netPnl trades) stays at the baseline — no red fill', () => {
        const { values } = buildEquityCurve([trade(0, '2026-08-10')], 25_000);
        expect(values[values.length - 1]).toBe(25_000);
    });

    it('cumulates correctly across multiple trades', () => {
        const trades = [trade(200, '2026-08-10'), trade(-100, '2026-08-10')];
        const { values } = buildEquityCurve(trades, 25_000);
        expect(values[values.length - 1]).toBe(25_100);
    });

    it('first value equals the startingBalance passed in', () => {
        const baseline = 24_500;
        const { values } = buildEquityCurve([trade(100, '2026-08-10')], baseline);
        expect(values[0]).toBe(baseline);
    });
});

describe('buildPerformanceEquityCurve', () => {
    it('groups trades without changing the final balance', () => {
        const trades = [
            trade(200, '2026-08-10', { exitDate: '2026-08-10T09:05:00' }),
            trade(-50, '2026-08-10', { exitDate: '2026-08-10T09:45:00' }),
            trade(100, '2026-08-11', { exitDate: '2026-08-11T10:00:00' }),
        ];

        expect(buildPerformanceEquityCurve(trades, 25_000, 'trade').values.at(-1)).toBe(25_250);
        expect(buildPerformanceEquityCurve(trades, 25_000, 'hour').values).toHaveLength(3);
        expect(buildPerformanceEquityCurve(trades, 25_000, 'day').values).toHaveLength(3);
    });

    it('uses exit time rather than entry time for chronological order', () => {
        const laterExit = trade(100, '2026-08-10', { exitDate: '2026-08-10T11:00:00' });
        const earlierExit = trade(-50, '2026-08-10', { exitDate: '2026-08-10T09:00:00' });
        const curve = buildPerformanceEquityCurve([laterExit, earlierExit], 1_000, 'trade');

        expect(curve.values).toEqual([1_000, 950, 1_050]);
    });

    it('orders split local exits and ISO exits by realization time and groups by local hour', () => {
        const day = '2026-08-10';
        const trades = [
            trade(100, day, { exitDate: day, exitTime: '11:10' }),
            trade(20, day, { exitDate: new Date('2026-08-10T09:45:00').toISOString(), exitTime: '12:00' }),
            trade(-50, day, { exitDate: day, exitTime: '09:05' }),
        ];

        expect.soft(buildPerformanceEquityCurve(trades, 1_000, 'trade')).toEqual({
            labels: ['Start', 'Aug 10', 'Aug 10', 'Aug 10'],
            values: [1_000, 950, 970, 1_070],
        });
        expect(buildPerformanceEquityCurve(trades, 1_000, 'hour').values).toEqual([1_000, 970, 1_070]);
    });

    it('rolls split local times into the next session at 17:00, including the entry fallback', () => {
        const day = '2026-08-10';
        const trades = [
            trade(40, day, { exitDate: day, exitTime: '16:59' }),
            trade(-10, day, { exitDate: day, exitTime: '17:00' }),
            trade(5, day, { exitDate: undefined, entryDate: day, entryTime: '18:00' }),
            trade(20, '2026-08-11'),
        ];

        expect(buildPerformanceEquityCurve(trades, 1_000, 'day')).toEqual({
            labels: ['Start', 'Aug 10', 'Aug 11'],
            values: [1_000, 1_040, 1_055],
        });
    });

    it.each(['trade', 'hour', 'day'] as const)('skips unusable dates in the %s view', grouping => {
        const day = '2026-08-10';
        const trades = [
            trade(100, day, { exitDate: 'invalid', entryDate: 'invalid' }),
            trade(200, day, { status: 'open' }),
            trade(300, day, { netPnl: undefined, pnl: 300 }),
            trade(0, day, { pnl: 50 }),
        ];

        expect(buildPerformanceEquityCurve(trades, 1_000, grouping).values).toEqual([1_000, 1_000]);
    });

    it('keeps date-only exits without a separate time equivalent to midnight UTC', () => {
        const day = '2026-08-10';
        const trades = [
            trade(20, day, { exitDate: day }),
            trade(30, day, { exitDate: '2026-08-10T00:00:00Z' }),
        ];
        expect(buildPerformanceEquityCurve(trades, 1_000, 'hour').values).toEqual([1_000, 1_050]);
    });
});
