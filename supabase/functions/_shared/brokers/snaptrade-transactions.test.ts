import assert from 'node:assert/strict';
import { createOptionImportStore } from './option-import-store.ts';
import { isOptionsBrokerId, OPTIONS_BROKERS, type OptionLedgerEvent, type VerifiedOptionAccount } from './options-brokers.ts';
import { account, contract, feed, transaction, window } from './snaptrade-transactions.fixture.ts';
import { importSnapTradeOptionWindow, type ReadSnapTradeTransactions } from './snaptrade-transactions.ts';

const accountId = '41414141-4141-4141-8141-414141414141';

Deno.test('all eight options broker targets have internal IDs, separate from provider slugs', () => {
    assert.deepEqual(Object.keys(OPTIONS_BROKERS), ['robinhood', 'schwab', 'webull', 'fidelity', 'ibkr', 'chase', 'etrade', 'wells-fargo']);
    for (const id of Object.keys(OPTIONS_BROKERS)) assert.equal(isOptionsBrokerId(id), true);
    for (const invalid of ['tradovate', 'toString', '__proto__', 'ROBINHOOD', null]) assert.equal(isOptionsBrokerId(invalid), false);
});

Deno.test('options import reads every page before staging, preserving separate fills and exact contract values', async () => {
    const source = feed([
        transaction('fill-a'),
        transaction('fill-b'), // Identical data, distinct provider IDs: not duplicates.
        transaction('deposit', { transaction_id: null, type: 'CONTRIBUTION', instrument: null }),
        transaction('stock', { type: 'BUY', instrument: { kind: 'stock' } }),
        transaction('future', { instrument: { kind: 'future_option' } }),
    ], 2);
    const offsets: number[] = [];
    const result = await importSnapTradeOptionWindow(account, window, (request) => {
        offsets.push(request.offset);
        assert.equal(request.accountId, account.providerAccountId);
        assert.equal(request.startDate, window.startDate);
        assert.equal(request.endDate, window.endDate);
        return source(request);
    }, (scope, events) => {
        assert.deepEqual(scope, account);
        assert.deepEqual(offsets, [0, 2, 4]);
        assert.deepEqual(events.map((row) => row.provider_transaction_id), ['fill-a', 'fill-b']);
        assert.deepEqual(events[0], {
            provider_transaction_id: 'fill-a', activity_type: 'BUY_TO_OPEN', transaction_date: '2026-11-16',
            transaction_at: '2026-11-16T15:42:18.123456Z', instrument_id: contract.id, contract_symbol: contract.symbol,
            underlying_symbol: 'AAPL', option_type: 'CALL', expiration_date: '2026-12-18', strike_price: '240', multiplier: '10',
            units: '2', price_per_share: '3.1250000000000001', amount: '-62.5', recorded_fee: '1.30', currency: 'USD', fx_rate: null,
        });
        return Promise.resolve({ accountId, insertedCount: events.length });
    });
    assert.deepEqual(result, { accountId, insertedCount: 2, optionEventCount: 2, scannedCount: 5 });
});

Deno.test('lifecycle events and adjustments retain source classifications without inventing times or prices', async () => {
    const types = ['OPTIONEXPIRATION', 'OPTIONEXERCISE', 'OPTIONASSIGNMENT', 'ADJUSTMENT', 'SELL_TO_OPEN'];
    const rows = types.map((type) => transaction(type, {
        type, date: '2026-11-17', instrument: { ...contract, option_type: 'PUT', multiplier: null },
        price: null, priced_in: null, units: '-2', fee: '0', fx_rate: '1.032',
    }));
    await importSnapTradeOptionWindow(account, window, feed(rows), (_scope, events) => {
        assert.deepEqual(events.map((event) => event.activity_type), types);
        for (const event of events) {
            assert.equal(event.option_type, 'PUT');
            assert.equal(event.transaction_date, '2026-11-17');
            assert.equal(event.transaction_at, null);
            assert.equal(event.multiplier, null);
            assert.equal(event.units, '-2');
            assert.equal(event.price_per_share, null);
            assert.equal(event.recorded_fee, '0');
            assert.equal(event.currency, null);
            assert.equal(event.fx_rate, '1.032');
        }
        return Promise.resolve({ accountId, insertedCount: events.length });
    });
});

const neverStage = (): never => assert.fail('Incomplete history must never be staged');

Deno.test('missing IDs, malformed option metadata and duplicate offset rows fail before any write', async () => {
    const scenarios: ReadonlyArray<[Record<string, unknown>, RegExp]> = [
        [{ transaction_id: null }, /stable transaction ID/],
        [{ transaction_id: 'bad\n' }, /transaction ID/],
        [{ instrument: null }, /unresolved option instrument/],
        [{ instrument: { kind: 'stock' } }, /unresolved option instrument/],
        [{ instrument: { ...contract, multiplier: '0' } }, /contract multiplier/],
        [{ instrument: { ...contract, expiration_date: '2026-02-30' } }, /expiration date/],
        [{ amount: -62.5 }, /amount/],
        [{ price: 'NaN' }, /price/],
        [{ date: '2026-11-16T15:42:18' }, /UTC/],
        [{ date: '2026-11-18' }, /outside date window/],
        [{ transaction_id: 'first' }, /duplicate transaction ID/],
        [{ transaction_id: 'first', type: 'CONTRIBUTION', instrument: null }, /duplicate transaction ID/],
    ];
    for (const [override, error] of scenarios) {
        await assert.rejects(importSnapTradeOptionWindow(account, window, feed([
            transaction('first'), transaction('second', override),
        ], 1), neverStage), error);
    }
});

Deno.test('paging refuses partial pages, changing counts, oversized windows and provider errors', async () => {
    const pages: ReadonlyArray<[ReadSnapTradeTransactions, RegExp]> = [
        [() => Promise.resolve({ data: [], pagination: { offset: 0, limit: 2, total: 1 } }), /invalid pagination/],
        [() => Promise.resolve({ data: [transaction('a')], pagination: { offset: 1, limit: 1, total: 2 } }), /invalid pagination/],
        [(r) => Promise.resolve({ data: [transaction(`a-${r.offset}`)], pagination: { offset: r.offset, limit: 1, total: 2 + r.offset } }), /history changed/],
        [(r) => Promise.resolve({ data: [transaction('a')], pagination: { offset: r.offset, limit: 1, total: 2_001 } }), /smaller date window/],
        [feed(Array.from({ length: 9 }, (_, idx) => transaction(`a-${idx}`)), 1), /incomplete history/],
        [(r) => r.offset === 0 ? feed([transaction('a'), transaction('b')], 1)(r) : Promise.reject(new Error('Private request details')), /^Error: Could not fetch options transactions\. Try again later\.$/],
    ];
    for (const [read, error] of pages) {
        await assert.rejects(importSnapTradeOptionWindow(account, window, read, neverStage), error);
    }
});

Deno.test('invalid account scope is rejected before fetching; empty history is a valid result', async () => {
    for (const scope of [{ ...account, userId: 'not-an-id' }, { ...account, broker: 'tradovate' }]) {
        await assert.rejects(importSnapTradeOptionWindow(scope as VerifiedOptionAccount, window, neverStage, neverStage));
    }
    const result = await importSnapTradeOptionWindow(account, window, feed([]), (_scope, events) => {
        assert.deepEqual(events, []);
        return Promise.resolve({ accountId, insertedCount: 0 });
    });
    assert.deepEqual(result, { accountId, insertedCount: 0, scannedCount: 0, optionEventCount: 0 });
});

Deno.test('store uses the scoped RPC and returns sanitized errors for conflicting or invalid responses', async () => {
    const events: OptionLedgerEvent[] = [];
    const stage = createOptionImportStore((name, args) => {
        assert.equal(name, 'stage_broker_option_transactions');
        assert.deepEqual(args, {
            p_user_id: account.userId, p_provider: account.provider, p_broker: account.broker,
            p_provider_account_id: account.providerAccountId, p_events: events,
        });
        return Promise.resolve({ data: [{ account_id: accountId, inserted_count: 0 }], error: null });
    });
    assert.deepEqual(await stage(account, events), { accountId, insertedCount: 0 });

    const conflict = createOptionImportStore(() => Promise.resolve({ data: null, error: { code: 'NV001', message: 'Private data' } }));
    await assert.rejects(conflict(account, events), { message: 'A previously imported option transaction changed; review the import before retrying.' });
    const invalid = createOptionImportStore(() => Promise.resolve({ data: [{ account_id: accountId, inserted_count: 1 }], error: null }));
    await assert.rejects(invalid(account, events), /Invalid options import result/);
    const unavailable = createOptionImportStore(() => Promise.reject(new Error('Private request details')));
    await assert.rejects(unavailable(account, events), { message: 'Could not stage the options import.' });
});
