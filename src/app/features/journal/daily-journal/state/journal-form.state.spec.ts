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

function setup(initial: Trade[] = [], demo = false) {
    const trades = signal<Trade[]>(initial);
    const notes = signal<{ date: string; content: string }[]>([]);
    const filter = new FilterService();
    TestBed.configureTestingModule({ providers: [
        JournalFormState,
        { provide: AccountService, useValue: { openingBalance: () => 25_000 } },
        { provide: TradeService, useValue: { trades } },
        { provide: DailyJournalService, useValue: { getNoteForDate: (date: string) => notes().find(n => n.date === date) } },
        { provide: DemoModeService, useValue: { active: () => demo } },
        { provide: EconomicCalendarService, useValue: { getEventsForMonth: () => [] } },
        { provide: FilterService, useValue: filter },
    ] });
    return { form: TestBed.inject(JournalFormState), filter, trades, notes };
}

describe('journal session timeline', () => {
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-08-11T12:00:00')); });
    afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

    it('starts the demo on the latest available sample session just once', () => {
        const { form, trades } = setup([
            { status: 'closed', entryDate: '2026-08-09T17:00', netPnl: 20 },
            { status: 'closed', entryDate: '2026-08-06T12:00', netPnl: 10 },
            { status: 'closed', entryDate: '2026-08-15T12:00', netPnl: 5 },
        ] as Trade[], true);
        expect(form.selectedDate()).toBe('2026-08-10');
        expect(form.dayPnl()).toBe(20);
        form.selectDate('2026-08-06');
        trades.update(rows => [...rows]);
        TestBed.tick();
        expect(form.selectedDate()).toBe('2026-08-06');
    });

    it('does not move a real journal back to the last trade', () => {
        const { form } = setup([{ status: 'closed', entryDate: '2026-08-07T12:00' }] as Trade[]);
        expect(form.selectedDate()).toBe('2026-08-11');
    });

    it('keeps today selected when a demo has no matching trades', () => {
        expect(setup([], true).form.selectedDate()).toBe('2026-08-11');
    });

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
