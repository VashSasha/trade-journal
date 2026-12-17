import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type { Trade } from '../../../../core/models/trade.model';
import { AccountService } from '../../../../core/services/account.service';
import { DailyJournalService } from '../../../../core/services/daily-journal.service';
import { DemoModeService } from '../../../../core/services/demo-mode.service';
import { EconomicCalendarService } from '../../../../core/services/economic-calendar.service';
import { FilterService } from '../../../../core/services/filter.service';
import { TradeService } from '../../../../core/services/trade.service';
import { JournalFormState } from './journal-form.state';

function setup() {
    const trades = signal<Trade[]>([]);
    const notes = signal<{ date: string; content: string }[]>([]);
    const filter = new FilterService();
    TestBed.configureTestingModule({ providers: [
        JournalFormState,
        { provide: AccountService, useValue: { openingBalance: () => 25_000 } },
        { provide: TradeService, useValue: { trades } },
        { provide: DailyJournalService, useValue: { getNoteForDate: (date: string) => notes().find(n => n.date === date) } },
        { provide: DemoModeService, useValue: { active: () => false } },
        { provide: EconomicCalendarService, useValue: { getEventsForMonth: () => [] } },
        { provide: FilterService, useValue: filter },
    ] });
    return { form: TestBed.inject(JournalFormState), filter, trades, notes };
}

describe('journal session timeline', () => {
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-08-11T12:00:00')); });
    afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

    it('shares the session index between the selected day and timeline, including after note edits', () => {
        const { form, trades, notes, filter } = setup();
        let timestamps = 0;
        const row = { id: '1', accountId: 'A', status: 'closed', netPnl: 25, entryDate: '2026-08-10',
            get exitDate() { timestamps++; return '2026-08-10'; }, exitTime: '17:01' } as Trade;
        trades.set([row]);
        expect(form.timelineEntries()).toHaveLength(60);
        expect(form.timelineEntries()[0]).toMatchObject({ date: '2026-08-11', pnl: 25, isToday: true });
        const firstPass = timestamps;
        expect(firstPass).toBeLessThan(5);
        expect(form.dayTrades()).toEqual([row]);
        notes.set([{ date: '2026-08-11', content: 'Paused' }]);
        expect(form.timelineEntries()[0].preview).toBe('Paused');
        expect(timestamps).toBe(firstPass);
        filter.updateAccounts(['B']);
        expect(form.dayTrades()).toEqual([]);
        expect(form.timelineEntries()[0]).toMatchObject({ hasContent: true, pnl: undefined });
    });

    it('keeps open positions visible without adding their unrealized P&L to the day', () => {
        const { form, trades } = setup();
        trades.set([
            { status: 'open', entryDate: '2026-08-11T09:00', netPnl: 150 },
            { status: 'closed', entryDate: '2026-08-11T10:00', netPnl: -20 },
        ] as Trade[]);
        expect(form.dayTrades()).toHaveLength(2);
        expect(form.dayPnl()).toBe(-20);
        expect(form.timelineEntries()[0].pnl).toBe(-20);
    });
});
