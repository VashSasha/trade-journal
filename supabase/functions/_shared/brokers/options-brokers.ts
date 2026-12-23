// Rollout targets, not active integrations. Do not use these IDs as provider slugs.
export const OPTIONS_BROKERS = {
    robinhood: { name: 'Robinhood', brokerApprovalRequired: false },
    schwab: { name: 'Charles Schwab (thinkorswim)', brokerApprovalRequired: true },
    webull: { name: 'Webull US', brokerApprovalRequired: false },
    fidelity: { name: 'Fidelity', brokerApprovalRequired: true },
    ibkr: { name: 'Interactive Brokers', brokerApprovalRequired: false },
    chase: { name: 'J.P. Morgan Self-Directed Investing (Chase)', brokerApprovalRequired: true },
    etrade: { name: 'E*TRADE', brokerApprovalRequired: false },
    'wells-fargo': { name: 'Wells Fargo Advisors', brokerApprovalRequired: true },
} as const;

export type OptionsBrokerId = keyof typeof OPTIONS_BROKERS;

// SnapTrade's US Webull slug is WEBULL, not WEBULL-CANADA. Only these pilots can request a portal.
export const SNAPTRADE_PILOTS = {
    robinhood: { slug: 'ROBINHOOD', route: '/account/integrations/robinhood', termsVersion: 'snaptrade-2025-01-08-robinhood-v1' },
    webull: { slug: 'WEBULL', route: '/account/integrations/webull', termsVersion: 'snaptrade-2025-01-08-webull-v1' },
} as const satisfies Partial<Record<OptionsBrokerId, { slug: string; route: string; termsVersion: string }>>;

export type SnapTradePilotBroker = keyof typeof SNAPTRADE_PILOTS;

export function isSnapTradePilotBroker(value: unknown): value is SnapTradePilotBroker {
    return typeof value === 'string' && Object.hasOwn(SNAPTRADE_PILOTS, value);
}

export function isOptionsBrokerId(value: unknown): value is OptionsBrokerId {
    return typeof value === 'string' && Object.hasOwn(OPTIONS_BROKERS, value);
}

// Construct only from a verified NVZN owner and a verified provider investment account.
// SnapTrade's account ID survives normal reconnects, not deletion and re-enrollment.
export interface VerifiedOptionAccount {
    readonly userId: string;
    readonly provider: 'snaptrade';
    readonly broker: OptionsBrokerId;
    readonly providerAccountId: string;
}

// An options ledger event, not a paired trade. All financial values are decimal strings.
export interface OptionLedgerEvent {
    readonly provider_transaction_id: string;
    readonly activity_type: string;
    readonly transaction_date: string;
    readonly transaction_at: string | null;
    readonly instrument_id: string;
    readonly contract_symbol: string;
    readonly underlying_symbol: string | null;
    readonly option_type: 'CALL' | 'PUT';
    readonly expiration_date: string;
    readonly strike_price: string;
    readonly multiplier: string | null;
    readonly units: string;
    readonly price_per_share: string | null;
    readonly amount: string;
    readonly recorded_fee: string | null;
    readonly currency: string | null;
    readonly fx_rate: string | null;
}

export type StageOptionWindow = (
    account: VerifiedOptionAccount,
    events: readonly OptionLedgerEvent[],
) => Promise<{ accountId: string; insertedCount: number }>;

export const OPTION_IMPORT_MAX_ROWS = 2_000;
export const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** An explicitly safe error intended for the person importing their own data. */
export class OptionsImportError extends Error {
    constructor(message: string, readonly status = 422) { super(message); }
}

export function isUtcDate(value: unknown): value is string {
    if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
