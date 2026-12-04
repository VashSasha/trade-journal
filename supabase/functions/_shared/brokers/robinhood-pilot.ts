import { appCorsHeaders, isAllowedAppOrigin } from '../cors.ts';
import { readJson, RequestError } from '../request-body.ts';
import { isUtcDate, OptionsImportError, type StageOptionWindow, UUID_PATTERN } from './options-brokers.ts';
import { importSnapTradeOptionWindow } from './snaptrade-transactions.ts';
import type { SnapTradePilotClient } from './snaptrade-pilot-client.ts';

export const PILOT_ROUTE = '/account/integrations/robinhood';
export const PILOT_TERMS_VERSION = 'snaptrade-2025-01-08-robinhood-v1';
const MAX_DAYS = 31;
const MAX_SAMPLE = 15;
const DAY_MS = 86_400_000;

export function readRobinhoodPilotSettings(env: (name: string) => string | undefined) {
    const ownerId = env('SNAPTRADE_PILOT_OWNER_ID');
    const origin = env('SNAPTRADE_PILOT_ORIGIN');
    const clientId = env('SNAPTRADE_CLIENT_ID');
    const consumerKey = env('SNAPTRADE_CONSUMER_KEY');
    const userSecret = env('SNAPTRADE_PILOT_USER_SECRET');
    if (env('SNAPTRADE_PILOT_ENABLED') !== 'true' || !ownerId || !UUID_PATTERN.test(ownerId) ||
        !isAllowedAppOrigin(origin, env('APP_ORIGIN')) || !clientId?.trim() || !consumerKey?.trim() || !userSecret?.trim()) return null;
    // A dedicated vendor identity with no emails, shared customer account, or user-specified credentials.
    return { ownerId: ownerId.toLowerCase(), origin, credentials: { clientId, consumerKey, userSecret, userId: `nvzn-robinhood-${ownerId.toLowerCase()}` } };
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const uuid = (value: unknown): string | null => typeof value === 'string' && UUID_PATTERN.test(value) ? value.toLowerCase() : null;

interface PilotDependencies {
    appOrigin?: string;
    pilot: { ownerId: string; origin: string; provider: SnapTradePilotClient } | null;
    authenticate(jwt: string): Promise<string | null>;
    hasConsent(ownerId: string, termsVersion: string): Promise<boolean>;
    recordConsent(ownerId: string, termsVersion: string): Promise<void>;
    stage: StageOptionWindow;
    now?: () => Date;
}

async function connections(provider: SnapTradePilotClient) {
    const raw = await provider.listConnections();
    if (!Array.isArray(raw)) throw new OptionsImportError('SnapTrade returned an invalid connection list.', 502);
    const active = new Set<string>();
    const disabled = new Set<string>();
    let otherAccess = false;
    for (const value of raw) {
        const entry = record(value);
        if (record(entry?.brokerage)?.slug !== 'ROBINHOOD') continue;
        if (entry?.type !== 'read') { otherAccess = true; continue; }
        const id = uuid(entry.id);
        if (!id || typeof entry.disabled !== 'boolean' || active.has(id) || disabled.has(id)) {
            throw new OptionsImportError('SnapTrade returned an invalid Robinhood connection.', 502);
        }
        (entry.disabled ? disabled : active).add(id);
    }
    return { active, disabled, otherAccess };
}

async function accounts(provider: SnapTradePilotClient, active: ReadonlySet<string>) {
    if (!active.size) return [];
    const raw = record(await provider.listAccounts())?.results;
    if (!Array.isArray(raw)) throw new OptionsImportError('SnapTrade returned an invalid account list.', 502);
    const eligible = [];
    const seen = new Set<string>();
    for (const value of raw) {
        const entry = record(value);
        if (entry?.kind !== 'investment' || entry.is_paper !== false || entry.status === 'unavailable' ||
            !active.has(uuid(entry.connection_id) ?? '')) continue;
        const id = uuid(entry.id);
        if (!id || seen.has(id)) throw new OptionsImportError('SnapTrade returned an invalid Robinhood account.', 502);
        seen.add(id);
        // Never return a full account number, provider account name, or balances.
        const digits = typeof entry.masked_account_number === 'string' ? /^\*{2,}(\d{4})$/.exec(entry.masked_account_number)?.[1] : null;
        const status = record(record(entry.sync_status)?.transactions);
        eligible.push({
            id,
            label: digits ? `Robinhood • ${digits}` : `Robinhood investment account ${eligible.length + 1}`,
            syncedThrough: status?.initial_sync_completed === true && isUtcDate(status.last_successful_sync) ? status.last_successful_sync : null,
            firstTransactionDate: isUtcDate(status?.first_transaction_date) ? status.first_transaction_date : null,
        });
    }
    return eligible;
}

function keysAre(body: Json, ...keys: string[]): boolean {
    return Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));
}

export function createRobinhoodPilotHandler(deps: PilotDependencies): (req: Request) => Promise<Response> {
    return async req => {
        const headers = { ...appCorsHeaders(req, deps.appOrigin), 'Cache-Control': 'no-store' };
        const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
        if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
        const unavailable = () => json({ error: 'The Robinhood pilot is not available on this account or site.' }, 404);
        const pilot = deps.pilot;
        if (!pilot || req.headers.get('Origin') !== pilot.origin) return unavailable();

        try {
            const jwt = /^Bearer ([^\s]+)$/i.exec(req.headers.get('Authorization') ?? '')?.[1];
            const ownerId = jwt && jwt.length <= 8_192 ? await deps.authenticate(jwt) : null;
            if (!ownerId) return json({ error: 'Sign in again to use the Robinhood pilot.' }, 401);
            if (ownerId !== pilot.ownerId) return unavailable();

            const body = record(await readJson(req, 2_048));
            if (!body) throw new RequestError('Invalid pilot request.');
            const { provider } = pilot;

            if (body.action === 'connect' && keysAre(body, 'action', 'agreeToTerms', 'termsVersion')) {
                if (body.agreeToTerms !== true || body.termsVersion !== PILOT_TERMS_VERSION) {
                    throw new RequestError('Review and accept the current SnapTrade terms before connecting.');
                }
                await deps.recordConsent(ownerId, PILOT_TERMS_VERSION);
                const links = await connections(provider);
                if (links.active.size) return json({ url: null }); // Existing read-only link: just refresh accounts.
                if (links.otherAccess || links.disabled.size > 1) {
                    throw new OptionsImportError('The pilot needs one dedicated read-only Robinhood connection. Check your SnapTrade setup.', 409);
                }
                const redirect = new URL(PILOT_ROUTE, pilot.origin).href;
                return json({ url: await provider.openRobinhoodPortal(redirect, [...links.disabled][0]) });
            }

            if (body.action === 'status' && keysAre(body, 'action')) {
                const base = { termsVersion: PILOT_TERMS_VERSION, accounts: [] };
                if (!await deps.hasConsent(ownerId, PILOT_TERMS_VERSION)) return json({ ...base, phase: 'connect' });
                const links = await connections(provider);
                if (!links.active.size) return json({ ...base, phase: links.disabled.size ? 'reconnect' : 'connect' });
                return json({ ...base, phase: 'connected', accounts: await accounts(provider, links.active) });
            }

            if (body.action === 'import' && keysAre(body, 'action', 'accountId', 'startDate', 'endDate')) {
                const id = uuid(body.accountId);
                const { startDate, endDate } = body;
                const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
                if (!id || !isUtcDate(startDate) || !isUtcDate(endDate) || startDate > endDate || endDate > today ||
                    Date.parse(endDate) - Date.parse(startDate) >= MAX_DAYS * DAY_MS) {
                    throw new RequestError('Choose a Robinhood account and a valid date range of up to 31 UTC days.');
                }
                if (!await deps.hasConsent(ownerId, PILOT_TERMS_VERSION)) throw new OptionsImportError('Accept the SnapTrade terms before importing.', 403);
                const links = await connections(provider);
                const account = (await accounts(provider, links.active)).find(candidate => candidate.id === id);
                if (!account) throw new OptionsImportError('Choose an account from your active read-only Robinhood connection.', 409);
                if (!account.syncedThrough || endDate > account.syncedThrough) {
                    throw new OptionsImportError('SnapTrade has not synced through the end of this range. Refresh account status or choose earlier dates.', 409);
                }

                const scope = { userId: ownerId, provider: 'snaptrade', providerAccountId: account.id, broker: 'robinhood' } as const;
                // Build the small reconciliation preview from the exact rows passed to the staging store.
                const sample: unknown[] = [];
                const result = await importSnapTradeOptionWindow(scope, { startDate, endDate }, provider.readTransactions, async (scope, events) => {
                    for (const { transaction_date, transaction_at, activity_type, contract_symbol, units, price_per_share, amount, currency, recorded_fee } of events.slice(0, MAX_SAMPLE)) {
                        sample.push({ transaction_date, transaction_at, activity_type, contract_symbol, units, price_per_share, amount, currency, recorded_fee });
                    }
                    return await deps.stage(scope, events);
                });
                return json({ scannedCount: result.scannedCount, optionEventCount: result.optionEventCount, insertedCount: result.insertedCount, sample });
            }

            throw new RequestError('Invalid pilot request.');
        } catch (error) {
            if (error instanceof RequestError || error instanceof OptionsImportError) return json({ error: error.message }, error.status);
            return json({ error: 'The Robinhood pilot is temporarily unavailable. Try again.' }, 503);
        }
    };
}
