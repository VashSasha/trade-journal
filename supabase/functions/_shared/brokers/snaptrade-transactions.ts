import {
    isOptionsBrokerId,
    isUtcDate,
    OPTION_IMPORT_MAX_ROWS,
    OptionsImportError,
    type OptionLedgerEvent,
    type StageOptionWindow,
    UUID_PATTERN,
    type VerifiedOptionAccount,
} from './options-brokers.ts';

const PAGE_SIZE = 250;
const MAX_PAGES = OPTION_IMPORT_MAX_ROWS / PAGE_SIZE;
// deno-lint-ignore no-control-regex
const ASCII_CONTROL = /[\x00-\x1f\x7f]/;
const OPTION_ACTIVITY_TYPES = new Set([
    'BUY_TO_OPEN', 'BUY_TO_CLOSE', 'SELL_TO_OPEN', 'SELL_TO_CLOSE',
    'OPTIONEXPIRATION', 'OPTIONASSIGNMENT', 'OPTIONEXERCISE',
]);

export interface TransactionWindow {
    readonly startDate: string;
    readonly endDate: string;
}

export type ReadSnapTradeTransactions = (
    request: TransactionWindow & { accountId: string; offset: number; limit: number },
) => Promise<unknown>;

type JsonObject = Record<string, unknown>;

function fail(field: string): never {
    // Do not put provider payloads, identifiers or credentials into error messages.
    throw new OptionsImportError(`Invalid options import: ${field}.`);
}

function object(value: unknown, field: string): JsonObject {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field);
    return value as JsonObject;
}

function token(value: unknown, field: string, maxLength: number): string {
    if (typeof value !== 'string' || !value.trim() || value.length > maxLength || ASCII_CONTROL.test(value)) {
        fail(field);
    }
    return value;
}

function uuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) fail(field);
    return value.toLowerCase();
}

function calendarDate(value: unknown, field: string): string {
    if (!isUtcDate(value)) fail(field);
    return value;
}

function transactionDate(value: unknown): Pick<OptionLedgerEvent, 'transaction_date' | 'transaction_at'> {
    if (typeof value !== 'string') fail('transaction date');
    const transaction_date = calendarDate(value.slice(0, 10), 'transaction date');
    if (value === transaction_date) return { transaction_date, transaction_at: null };
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)) {
        fail('transaction time must be UTC');
    }
    return { transaction_date, transaction_at: value.replace(/\+00:00$/, 'Z') };
}

function decimal(value: unknown, field: string): string {
    // Match exact decimals; rejecting floats prevents earlier loss of precision in JSON parsing.
    if (typeof value !== 'string' || !/^-?\d{1,24}(?:\.\d{1,16})?$/.test(value)) fail(field);
    return value;
}

function optionalDecimal(value: unknown, field: string): string | null {
    return value == null ? null : decimal(value, field);
}

function positiveDecimal(value: unknown, field: string): string | null {
    const result = optionalDecimal(value, field);
    if (result !== null && (result.startsWith('-') || !/[1-9]/.test(result))) fail(field);
    return result;
}

function cashCurrency(value: unknown): string | null {
    if (value === null) return null;
    const { kind, code } = object(value, 'price denomination');
    if (kind !== 'cash' || typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) fail('price denomination');
    return code;
}

function normalizeOptionEvent(raw: JsonObject, id: string | null): OptionLedgerEvent | null {
    const activity_type = token(raw.type, 'activity type', 64);
    if (!/^[A-Z][A-Z0-9_]*$/.test(activity_type)) fail('activity type');

    // Cash, equity and futures-option records aren't part of this equity-options slice.
    // A missing instrument on a trade could hide an unresolved contract; don't silently skip it.
    const instrument = raw.instrument === null ? null : object(raw.instrument, 'instrument');
    const kind = instrument === null ? null : token(instrument.kind, 'instrument kind', 32);
    if (instrument === null || kind !== 'option') {
        if (kind !== 'future_option' && (OPTION_ACTIVITY_TYPES.has(activity_type) ||
            (kind === null && (activity_type === 'BUY' || activity_type === 'SELL')))) {
            fail('unresolved option instrument');
        }
        return null;
    }

    if (id === null) fail('stable transaction ID required');
    const { option_type } = instrument;
    if (option_type !== 'CALL' && option_type !== 'PUT') fail('option type');
    const strike_price = decimal(instrument.strike_price, 'strike');
    if (strike_price.startsWith('-')) fail('strike');
    const underlying = instrument.underlying == null ? null : object(instrument.underlying, 'underlying');

    return {
        provider_transaction_id: id,
        activity_type,
        ...transactionDate(raw.date),
        instrument_id: uuid(instrument.id, 'option instrument ID'),
        contract_symbol: token(instrument.symbol, 'contract symbol', 96),
        underlying_symbol: underlying?.symbol == null ? null : token(underlying.symbol, 'underlying symbol', 96),
        option_type,
        expiration_date: calendarDate(instrument.expiration_date, 'expiration date'),
        strike_price,
        multiplier: positiveDecimal(instrument.multiplier, 'contract multiplier'),
        units: decimal(raw.units, 'units'),
        price_per_share: optionalDecimal(raw.price, 'price'),
        amount: decimal(raw.amount, 'amount'),
        recorded_fee: optionalDecimal(raw.fee, 'fee'),
        currency: cashCurrency(raw.priced_in),
        fx_rate: positiveDecimal(raw.fx_rate, 'exchange rate'),
    };
}

/** Reads/validates one bounded UTC window before making a single atomic staging write. */
export async function importSnapTradeOptionWindow(
    account: VerifiedOptionAccount,
    window: TransactionWindow,
    readPage: ReadSnapTradeTransactions,
    stage: StageOptionWindow,
) {
    if (account.provider !== 'snaptrade' || !isOptionsBrokerId(account.broker)) fail('broker account');
    const scope = {
        ...account,
        userId: uuid(account.userId, 'verified owner ID'),
        providerAccountId: uuid(account.providerAccountId, 'provider account ID'),
    };
    const startDate = calendarDate(window.startDate, 'start date');
    const endDate = calendarDate(window.endDate, 'end date');
    if (startDate > endDate) fail('date window');

    const events: OptionLedgerEvent[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let expectedTotal: number | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
        let response: unknown;
        try {
            response = await readPage({ accountId: scope.providerAccountId, startDate, endDate, offset, limit: PAGE_SIZE });
        } catch (error) {
            // Provider/SDK errors can contain request URLs with credentials.
            if (error instanceof OptionsImportError) throw error;
            throw new OptionsImportError('Could not fetch options transactions. Try again later.', 502);
        }
        const payload = object(response, 'transaction page');
        const { total, limit, offset: returnedOffset } = object(payload.pagination, 'pagination');
        const { data } = payload;
        if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < offset ||
            returnedOffset !== offset || typeof limit !== 'number' || !Number.isInteger(limit) ||
            limit < 1 || limit > PAGE_SIZE || !Array.isArray(data) || data.length !== Math.min(limit, total - offset)) {
            fail('invalid pagination');
        }
        if (total > OPTION_IMPORT_MAX_ROWS) fail('too many transactions; use a smaller date window');
        if (expectedTotal !== undefined && total !== expectedTotal) fail('history changed during pagination; retry');
        expectedTotal = total;

        for (const value of data) {
            const row = object(value, 'transaction');
            const id = row.transaction_id == null ? null : token(row.transaction_id, 'transaction ID', 256);
            // Even a repeated non-option record can mean a shifting offset page hid a fill.
            if (id !== null) {
                if (seen.has(id)) fail('duplicate transaction ID in window');
                seen.add(id);
            }
            const event = normalizeOptionEvent(row, id);
            if (!event) continue;
            if (event.transaction_date < startDate || event.transaction_date > endDate) fail('transaction outside date window');
            events.push(event);
        }

        offset += data.length;
        if (offset === total) {
            const result = await stage(scope, events);
            return { ...result, scannedCount: total, optionEventCount: events.length };
        }
    }

    fail('incomplete history; use a smaller date window');
}
