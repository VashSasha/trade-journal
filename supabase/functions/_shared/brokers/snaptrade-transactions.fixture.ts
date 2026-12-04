import type { VerifiedOptionAccount } from './options-brokers.ts';
import type { ReadSnapTradeTransactions } from './snaptrade-transactions.ts';

export const account = {
    userId: '11111111-1111-4111-8111-111111111111',
    provider: 'snaptrade',
    broker: 'robinhood',
    providerAccountId: '22222222-2222-4222-8222-222222222222',
} as const satisfies VerifiedOptionAccount;

export const window = { startDate: '2026-11-16', endDate: '2026-11-17' } as const;

export const contract = {
    kind: 'option', id: '899e2697-1d38-4c07-91ee-c16a2b1ce5c9', symbol: 'AAPL  261218C00240000',
    option_type: 'CALL', strike_price: '240', expiration_date: '2026-12-18', multiplier: '10',
    underlying: { kind: 'stock', symbol: 'AAPL' }, description: 'Fixture option description',
};

export function transaction(id: string, overrides: Record<string, unknown> = {}) {
    return {
        transaction_id: id, type: 'BUY_TO_OPEN', date: '2026-11-16T15:42:18.123456Z',
        description: 'Fixture broker description', instrument: contract,
        priced_in: { kind: 'cash', code: 'USD' }, units: '2', price: '3.1250000000000001',
        amount: '-62.5', fee: '1.30', fx_rate: null,
        ...overrides,
    };
}

export function feed(rows: unknown[], pageSize?: number): ReadSnapTradeTransactions {
    return ({ offset, limit }) => {
        limit = Math.min(pageSize ?? limit, limit);
        return Promise.resolve({ data: rows.slice(offset, offset + limit), pagination: { offset, limit, total: rows.length } });
    };
}
