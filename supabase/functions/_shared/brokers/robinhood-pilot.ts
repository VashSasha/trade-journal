import { appCorsHeaders, isAllowedAppOrigin } from '../cors.ts';
import { readJson, RequestError } from '../request-body.ts';
import {
    isSnapTradePilotBroker, isUtcDate, OPTIONS_BROKERS, OptionsImportError, SNAPTRADE_PILOTS,
    type SnapTradePilotBroker, type StageOptionWindow, UUID_PATTERN,
} from './options-brokers.ts';
import { importSnapTradeOptionWindow } from './snaptrade-transactions.ts';
import type { SnapTradePilotClient } from './snaptrade-pilot-client.ts';
import type { createRobinhoodBetaAccess, RobinhoodBetaSession } from './robinhood-beta.ts';
import { type createSavedOptionsStore, MAX_SAVED_OPTIONS_OFFSET } from './saved-options-store.ts';

export const PILOT_ROUTE = SNAPTRADE_PILOTS.robinhood.route;
export const PILOT_TERMS_VERSION = SNAPTRADE_PILOTS.robinhood.termsVersion;
const PILOT_SLUGS = new Set<string>(Object.values(SNAPTRADE_PILOTS).map(config => config.slug));
const MAX_DAYS = 31;
const MAX_SAMPLE = 15;
const DAY_MS = 86_400_000;
// Match the existing broker plan guard, using the effective plan from the server.
const BROKER_PLANS = new Set(['premium', 'premium_plus', 'lifetime', 'admin']);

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
    beta?: ReturnType<typeof createRobinhoodBetaAccess>;
    history?: ReturnType<typeof createSavedOptionsStore>;
    authenticate(jwt: string): Promise<string | null>;
    effectivePlan(ownerId: string): Promise<string | null>;
    hasConsent(ownerId: string, termsVersion: string): Promise<boolean>;
    recordConsent(ownerId: string, termsVersion: string): Promise<void>;
    stage: StageOptionWindow;
    now?: () => Date;
}

type AccountLists = Pick<SnapTradePilotClient, 'listConnections' | 'listAccounts'>;

async function connections(provider: AccountLists, broker: SnapTradePilotBroker) {
    const raw = await provider.listConnections();
    if (!Array.isArray(raw)) throw new OptionsImportError('SnapTrade returned an invalid connection list.', 502);
    const active = new Set<string>();
    const disabled = new Set<string>();
    const seen = new Set<string>();
    let otherAccess = false;
    let otherBroker = false;
    for (const value of raw) {
        const entry = record(value);
        const slug = record(entry?.brokerage)?.slug;
        if (typeof slug !== 'string' || !PILOT_SLUGS.has(slug)) { otherBroker = true; continue; }
        const isTarget = slug === SNAPTRADE_PILOTS[broker].slug;
        if (entry?.type !== 'read') {
            if (isTarget) otherAccess = true;
            else otherBroker = true;
            continue;
        }
        const id = uuid(entry.id);
        if (!id || typeof entry.disabled !== 'boolean' || seen.has(id)) {
            throw new OptionsImportError('SnapTrade returned an invalid connection.', 502);
        }
        seen.add(id);
        if (isTarget) (entry.disabled ? disabled : active).add(id);
    }
    return { active, disabled, otherAccess, otherBroker };
}

async function accounts(provider: AccountLists, active: ReadonlySet<string>, broker: SnapTradePilotBroker) {
    if (!active.size) return [];
    const raw = record(await provider.listAccounts())?.results;
    if (!Array.isArray(raw)) throw new OptionsImportError('SnapTrade returned an invalid account list.', 502);
    const eligible = [];
    const seen = new Set<string>();
    const name = OPTIONS_BROKERS[broker].name;
    for (const value of raw) {
        const entry = record(value);
        const connectionId = uuid(entry?.connection_id);
        if (entry?.kind !== 'investment' || entry.is_paper !== false || entry.status === 'unavailable' ||
            !connectionId || !active.has(connectionId)) continue;
        const id = uuid(entry.id);
        if (!id || seen.has(id)) throw new OptionsImportError('SnapTrade returned an invalid investment account.', 502);
        seen.add(id);
        // Never return a full account number, provider account name, or balances.
        const digits = typeof entry.masked_account_number === 'string' ? /^\*{2,}(\d{4})$/.exec(entry.masked_account_number)?.[1] : null;
        const status = record(record(entry.sync_status)?.transactions);
        eligible.push({
            id,
            connectionId,
            label: digits ? `${name} • ${digits}` : `${name} investment account ${eligible.length + 1}`,
            syncedThrough: status?.initial_sync_completed === true && isUtcDate(status.last_successful_sync) ? status.last_successful_sync : null,
            firstTransactionDate: isUtcDate(status?.first_transaction_date) ? status.first_transaction_date : null,
        });
    }
    return eligible;
}

function keysAre(body: Json, ...keys: string[]): boolean {
    return Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));
}

const connectStatus = (broker: SnapTradePilotBroker) => ({ phase: 'connect' as const, termsVersion: SNAPTRADE_PILOTS[broker].termsVersion, accounts: [] });
const requireReview = (name: string) => new OptionsImportError(`Only one read-only ${name} connection can be linked. Contact support to review this account.`, 409);
const invalidManagedLinks = (links: Awaited<ReturnType<typeof connections>>) => links.otherAccess || links.otherBroker || links.active.size + links.disabled.size > 1;

async function readStatus(deps: PilotDependencies, ownerId: string, broker: SnapTradePilotBroker,
    getProvider: () => Promise<AccountLists | null>, session?: RobinhoodBetaSession) {
    const status = connectStatus(broker);
    if (!await deps.hasConsent(ownerId, status.termsVersion)) return status;
    const provider = await getProvider();
    if (!provider) return status;
    const links = await connections(provider, broker);
    if (session && invalidManagedLinks(links)) throw requireReview(OPTIONS_BROKERS[broker].name);
    if (session?.pendingConnectionId) {
        if (links.active.has(session.pendingConnectionId) || links.disabled.has(session.pendingConnectionId)) {
            return { ...status, phase: 'disconnecting' as const, canDisconnect: !session.disconnectQueued };
        }
        await session.completeDisconnect();
    }
    if (!links.active.size) return {
        ...status, phase: links.disabled.size ? 'reconnect' as const : 'connect' as const,
        ...(session && { canDisconnect: links.disabled.size > 0 }),
    };
    return {
        ...status, phase: 'connected' as const, ...(session && { canDisconnect: true }),
        accounts: (await accounts(provider, links.active, broker)).map(({ connectionId: _connectionId, ...account }) => account),
    };
}

// Reuse provider snapshots only inside one overview request for one verified identity.
// Import and Manage still validate against fresh data. Never share legacy and managed lists.
function memoizeAccountLists(provider: AccountLists): AccountLists {
    let links: Promise<unknown> | undefined;
    let accountList: Promise<unknown> | undefined;
    return {
        listConnections: () => links ??= provider.listConnections(),
        listAccounts: () => accountList ??= provider.listAccounts(),
    };
}

async function connectionOverview(deps: PilotDependencies, ownerId: string, available: SnapTradePilotBroker[],
    legacy: SnapTradePilotClient | null, beta: PilotDependencies['beta'], newMember: boolean) {
    const unchecked = (broker: SnapTradePilotBroker) => ({ broker, phase: null, accountCount: 0 });
    const summarize = async (broker: SnapTradePilotBroker, getProvider: () => Promise<AccountLists | null>, session?: RobinhoodBetaSession) => {
        try {
            const status = await readStatus(deps, ownerId, broker, getProvider, session);
            return { broker, phase: status.phase, accountCount: status.accounts.length };
        } catch {
            return unchecked(broker);
        }
    };
    const rows = [];
    if (legacy) rows.push(await summarize('robinhood', () => Promise.resolve(legacy)));
    const managed = available.filter(broker => !legacy || broker !== 'robinhood');
    if (!beta || !managed.length) return rows;
    if (newMember) return [...rows, ...managed.map(broker => ({ broker, phase: 'connect' as const, accountCount: 0 }))];
    try {
        const statuses = await beta.withStatusSessions(ownerId, managed, async sessionFor => {
            let sharedLists: AccountLists | undefined;
            const summaries = [];
            for (const broker of managed) {
                const session = sessionFor(broker);
                summaries.push(await summarize(broker, async () => {
                    if (sharedLists) return sharedLists;
                    const provider = await session.provider(false);
                    return provider && (sharedLists = memoizeAccountLists(provider));
                }, session));
            }
            return summaries;
        });
        return [...rows, ...(statuses ?? [])];
    } catch {
        return [...rows, ...managed.map(unchecked)];
    }
}

async function perform(
    deps: PilotDependencies,
    body: Json,
    ownerId: string,
    origin: string,
    broker: SnapTradePilotBroker,
    getProvider: (allowRegistration: boolean) => Promise<SnapTradePilotClient | null>,
    session?: RobinhoodBetaSession,
): Promise<unknown> {
    const { termsVersion } = SNAPTRADE_PILOTS[broker];
    const name = OPTIONS_BROKERS[broker].name;
    const base = { termsVersion, accounts: [] };
    const checkBetaLinks = (links: Awaited<ReturnType<typeof connections>>) => {
        if (session && invalidManagedLinks(links)) throw requireReview(name);
    };

    if (body.action === 'connect') {
        if (session?.pendingConnectionId) throw new OptionsImportError('Wait for the previous disconnect to finish, then refresh status.', 409);
        await deps.recordConsent(ownerId, termsVersion);
        const provider = await getProvider(true);
        if (!provider) throw new OptionsImportError(`Could not set up your ${name} connection.`, 503);
        const links = await connections(provider, broker);
        checkBetaLinks(links);
        if (links.active.size) return { url: null }; // Existing read-only link: refresh accounts.
        if (links.otherAccess || links.disabled.size > 1) throw requireReview(name);
        return { url: await provider.openPortal(broker, origin, [...links.disabled][0]) };
    }

    if (body.action === 'status' && keysAre(body, 'action')) {
        return await readStatus(deps, ownerId, broker, () => getProvider(false), session);
    }

    if (body.action === 'disconnect' && keysAre(body, 'action', 'confirmed') && body.confirmed === true && session) {
        const provider = await getProvider(false);
        if (!provider?.removeConnection) throw new OptionsImportError(`No ${name} connection to disconnect.`, 409);
        const links = await connections(provider, broker);
        checkBetaLinks(links);
        const connectionId = [...links.active, ...links.disabled][0];
        if (!connectionId || (session.pendingConnectionId && session.pendingConnectionId !== connectionId)) {
            if (session.pendingConnectionId) await session.completeDisconnect();
            return { ...base, phase: 'connect' };
        }
        // Block all imports before requesting provider unlink, including when the provider is unreachable.
        if (!session.pendingConnectionId) await session.beginDisconnect(connectionId);
        if (!session.disconnectQueued) {
            try {
                await provider.removeConnection(connectionId);
                await session.markDisconnectQueued();
            } catch {
                return { ...base, phase: 'disconnecting', canDisconnect: true };
            }
        }
        return { ...base, phase: 'disconnecting', canDisconnect: false };
    }

    if (body.action === 'import' && keysAre(body, 'action', 'accountId', 'startDate', 'endDate')) {
        const id = uuid(body.accountId);
        const { startDate, endDate } = body;
        const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
        if (!id || !isUtcDate(startDate) || !isUtcDate(endDate) || startDate > endDate || endDate > today ||
            Date.parse(endDate) - Date.parse(startDate) >= MAX_DAYS * DAY_MS) {
            throw new RequestError(`Choose a ${name} account and a valid date range of up to 31 UTC days.`);
        }
        if (session?.pendingConnectionId) throw new OptionsImportError(`${name} imports are stopped while disconnecting.`, 409);
        if (!await deps.hasConsent(ownerId, termsVersion)) throw new OptionsImportError('Accept the SnapTrade terms before importing.', 403);
        const disconnected = () => new OptionsImportError(`Choose an account from your active read-only ${name} connection.`, 409);
        const provider = await getProvider(false);
        if (!provider) throw disconnected();
        const links = await connections(provider, broker);
        checkBetaLinks(links);
        const account = (await accounts(provider, links.active, broker)).find(candidate => candidate.id === id);
        if (!account) throw disconnected();
        if (!account.syncedThrough || endDate > account.syncedThrough) {
            throw new OptionsImportError('SnapTrade has not synced through the end of this range. Refresh account status or choose earlier dates.', 409);
        }
        await session?.bindImportConnection(account.connectionId);

        const scope = { userId: ownerId, provider: 'snaptrade', providerAccountId: account.id, broker } as const;
        // Preview exactly the redacted rows sent to the staging store.
        const sample: unknown[] = [];
        const result = await importSnapTradeOptionWindow(scope, { startDate, endDate }, provider.readTransactions, async (scope, events) => {
            for (const { transaction_date, transaction_at, activity_type, contract_symbol, units, price_per_share, amount, currency, recorded_fee } of events.slice(0, MAX_SAMPLE)) {
                sample.push({ transaction_date, transaction_at, activity_type, contract_symbol, units, price_per_share, amount, currency, recorded_fee });
            }
            return await deps.stage(scope, events);
        });
        return { scannedCount: result.scannedCount, optionEventCount: result.optionEventCount, insertedCount: result.insertedCount, sample };
    }
    throw new RequestError('Invalid pilot request.');
}

export function createRobinhoodPilotHandler(deps: PilotDependencies): (req: Request) => Promise<Response> {
    return async req => {
        const headers = { ...appCorsHeaders(req, deps.appOrigin), 'Cache-Control': 'no-store' };
        const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
        if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
        const unavailable = () => json({ error: 'This broker connection is not available on this account or site.' }, 404);
        const pilot = deps.pilot;
        const origin = req.headers.get('Origin');
        const beta = origin && deps.beta?.allowsOrigin(origin) ? deps.beta : null;
        if (!origin || (pilot?.origin !== origin && !beta)) return unavailable();

        try {
            const jwt = /^Bearer ([^\s]+)$/i.exec(req.headers.get('Authorization') ?? '')?.[1];
            const ownerId = jwt && jwt.length <= 8_192 ? await deps.authenticate(jwt) : null;
            if (!ownerId) return json({ error: 'Sign in again to manage broker connections.' }, 401);
            const legacyAllowed = pilot?.ownerId === ownerId && (pilot.origin === origin || beta?.openEnrollment === true);
            const betaAllows = (broker: SnapTradePilotBroker) => beta?.supportsOwner(ownerId, broker) === true;
            if (!legacyAllowed && !betaAllows('robinhood') && !betaAllows('webull')) return unavailable();
            const body = record(await readJson(req, 2_048));
            if (!body) throw new RequestError('Invalid pilot request.');
            const savedHistory = body.action === 'saved-accounts' || body.action === 'saved-activity';
            const overview = body.action === 'connection-overview';
            const discovery = overview || body.action === 'available-brokers';
            const broker = Object.hasOwn(body, 'broker') ? body.broker : 'robinhood';
            if (!isSnapTradePilotBroker(broker) || ((savedHistory || discovery) && Object.hasOwn(body, 'broker'))) throw new RequestError('Invalid pilot request.');
            delete body.broker;
            const useLegacy = broker === 'robinhood' && legacyAllowed;
            if (!savedHistory && !discovery && !useLegacy && !betaAllows(broker)) return unavailable();
            if (!BROKER_PLANS.has(await deps.effectivePlan(ownerId) ?? '')) return json({ error: 'Your NVZN plan doesn’t include broker connections.' }, 403);
            if (discovery) {
                if (!keysAre(body, 'action')) throw new RequestError('Invalid pilot request.');
                const available: SnapTradePilotBroker[] = [];
                let newMember = false;
                if (legacyAllowed) available.push('robinhood');
                // The chooser reads eligibility only. It must not open a SnapTrade session or enroll anyone.
                if (beta && deps.history && (!legacyAllowed || betaAllows('webull'))) {
                    const membership = await deps.history.betaMembership(ownerId);
                    newMember = membership === 'new' && beta.openEnrollment;
                    if (membership === 'active' || newMember) {
                        if (!legacyAllowed && betaAllows('robinhood')) available.push('robinhood');
                        if (betaAllows('webull')) available.push('webull');
                    }
                }
                if (overview) return json(await connectionOverview(deps, ownerId, available, legacyAllowed ? pilot.provider : null, beta ?? undefined, newMember));
                return json(available);
            }
            const connect = body.action === 'connect';
            if (connect) {
                if (!keysAre(body, 'action', 'agreeToTerms', 'termsVersion')) throw new RequestError('Invalid pilot request.');
                if (body.agreeToTerms !== true || body.termsVersion !== SNAPTRADE_PILOTS[broker].termsVersion) {
                    throw new RequestError('Review and accept the current SnapTrade terms before connecting.');
                }
            }
            if (savedHistory) {
                const history = deps.history;
                if (!history) return unavailable();
                const managed = beta && (!legacyAllowed || betaAllows('webull')) && await history.betaMembership(ownerId) === 'active';
                const brokers: SnapTradePilotBroker[] = [];
                if (legacyAllowed || (managed && betaAllows('robinhood'))) brokers.push('robinhood');
                if (managed && betaAllows('webull')) brokers.push('webull');
                if (!brokers.length) return unavailable();
                // History only reads locally saved rows: no provider access or import lease.
                if (body.action === 'saved-accounts' && keysAre(body, 'action')) return json(await history.listAccounts(ownerId, brokers));
                const { offset, date } = body;
                const accountId = uuid(body.accountId);
                if (body.action !== 'saved-activity' || !keysAre(body, 'action', 'accountId', 'offset', 'date') ||
                    !accountId || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
                    offset > MAX_SAVED_OPTIONS_OFFSET || (date !== null && !isUtcDate(date))) throw new RequestError('Invalid options history request.');
                return json(await history.listActivity(ownerId, { accountId, offset, date }, brokers));
            }
            if (useLegacy) return json(await perform(deps, body, ownerId, origin, broker, () => Promise.resolve(pilot.provider)));
            if (!beta) return unavailable();
            if (beta.openEnrollment && body.action === 'status' && keysAre(body, 'action') && deps.history) {
                const membership = await deps.history.betaMembership(ownerId);
                if (membership === 'new') return json(connectStatus(broker));
                if (membership === 'paused') return unavailable();
            }
            // Enrollment requires a valid affirmative Connect; reading status/history never creates a member.
            const result = await beta.withSession(ownerId, broker, session => perform(deps, body, ownerId, origin, broker, session.provider, session), connect);
            return result === null ? unavailable() : json(result);
        } catch (error) {
            if (error instanceof RequestError || error instanceof OptionsImportError) return json({ error: error.message }, error.status);
            return json({ error: 'Broker connections are temporarily unavailable. Try again.' }, 503);
        }
    };
}
