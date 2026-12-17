import { FilterService } from './filter.service';
import { Trade } from '../models/trade.model';

describe('explicit account selection', () => {
    it('filters split local timestamps by session, using exit for closed and entry for open trades', () => {
        const filter = new FilterService();
        const day = new Date(2026, 7, 11);
        filter.setDateRange(day, day);
        const row = { entryDate: '2026-08-10', entryTime: '16:59', exitDate: '2026-08-10',
            exitTime: '17:00', status: 'closed' } as Trade;
        const open = { ...row, status: 'open' as const };
        const evening = { ...open, entryTime: '17:05' };
        expect(filter.filterTrades([row, open, evening])).toEqual([row, evening]);
    });
    const trades = [{ id: 'live', accountId: '1' }, { id: 'historical', accountId: '2' },
        { id: 'manual' }] as Trade[];
    it('uses identical accounts for dated and undated views', () => {
        const filter = new FilterService();
        filter.updateAccounts(['2']);
        expect(filter.filterTrades(trades).map(t => t.id)).toEqual(['historical']);
        expect(filter.filterTradesIgnoreDateRange(trades).map(t => t.id)).toEqual(['historical']);
    });
    it('deselect all means none, not all', () => {
        const filter = new FilterService();
        filter.updateAccounts([]);
        expect(filter.filterTrades(trades)).toEqual([]);
        expect(filter.filterTradesIgnoreDateRange(trades)).toEqual([]);
    });
    it('selects manual trades explicitly and preserves selection on filter reset', () => {
        const filter = new FilterService();
        filter.updateAccounts(['0']); filter.reset();
        expect(filter.filterTrades(trades).map(t => t.id)).toEqual(['manual']);
    });
});
