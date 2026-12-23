import { readJson } from '../request-body.ts';
import { OptionsImportError, SNAPTRADE_PILOTS, type SnapTradePilotBroker, UUID_PATTERN } from './options-brokers.ts';
import type { ReadSnapTradeTransactions } from './snaptrade-transactions.ts';

export interface SnapTradePilotClient {
    listConnections(): Promise<unknown>;
    listAccounts(): Promise<unknown>;
    openPortal(broker: SnapTradePilotBroker, origin: string, reconnect?: string): Promise<string>;
    readTransactions: ReadSnapTradeTransactions;
    removeConnection?(connectionId: string): Promise<void>;
}

export interface SnapTradeCommercialKey {
    readonly clientId: string;
    readonly consumerKey: string;
}

interface Credentials extends SnapTradeCommercialKey {
    readonly userId: string;
    readonly userSecret: string;
}

const API_ORIGIN = 'https://api.snaptrade.com';
const PORTAL_ORIGIN = 'https://app.snaptrade.com';
const PORTAL_PATH = '/snapTrade/redeemToken';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const NOT_FOUND = Symbol('provider record not found');

function portalUrl(payload: unknown): string {
    try {
        const raw = (payload as { redirectURI?: unknown } | null)?.redirectURI;
        if (typeof raw !== 'string' || raw.length > 4_096) throw new Error();
        const url = new URL(raw);
        if (url.origin === PORTAL_ORIGIN && url.pathname === PORTAL_PATH && !url.username && !url.password && !url.hash &&
            url.searchParams.get('token')) return url.href;
    } catch { /* suppress vendor responses, including launch tokens */ }
    throw new OptionsImportError('Could not open the SnapTrade connection page.', 502);
}

function createSnapTradeTransport(credentials: SnapTradeCommercialKey, fetcher: typeof fetch, now: () => number) {
    const encoder = new TextEncoder();
    // Loaded only in the server and only when the first approved request needs it.
    let key: Promise<CryptoKey> | undefined;
    return async function send(
        path: string, query: Record<string, string>, body?: Record<string, string | boolean>, remove = false,
    ): Promise<unknown> {
        const url = new URL(`/api/v1${path}`, API_ORIGIN);
        url.search = new URLSearchParams({
            clientId: credentials.clientId, timestamp: String(Math.floor(now() / 1000)),
            ...query,
        }).toString();
        // All request bodies here are flat. The signed content is exactly what is sent.
        const content = body ? Object.fromEntries(Object.keys(body).sort().map(name => [name, body[name]])) : null;
        const text = JSON.stringify({ content, path: url.pathname, query: url.search.slice(1) });
        try {
            key ??= crypto.subtle.importKey('raw', encoder.encode(credentials.consumerKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
            const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await key, encoder.encode(text)));
            const response = await fetcher(url, {
                method: body ? 'POST' : remove ? 'DELETE' : 'GET',
                headers: {
                    Accept: 'application/json', Signature: btoa(String.fromCharCode(...signature)),
                    ...(body && { 'Content-Type': 'application/json' }),
                },
                body: body ? JSON.stringify(content) : undefined,
                redirect: 'error',
                signal: AbortSignal.timeout(7_000),
            });
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                if (remove && response.status === 404) return NOT_FOUND;
                if (response.status === 429) throw new OptionsImportError('SnapTrade is busy. Wait a moment and try again.', 429);
                throw new OptionsImportError('Could not reach SnapTrade. Try again or check the pilot setup.', 502);
            }
            return await readJson(response, MAX_RESPONSE_BYTES);
        } catch (error) {
            if (error instanceof OptionsImportError) throw error;
            throw new OptionsImportError('Could not reach SnapTrade. Try again or check the pilot setup.', 502);
        }
    };
}

/** No order endpoints. All user-scoped calls use only the authenticated owner's credentials. */
export function createSnapTradePilotClient(credentials: Credentials, fetcher = fetch, now = Date.now): SnapTradePilotClient {
    const transport = createSnapTradeTransport(credentials, fetcher, now);
    const send = (path: string, extra: Record<string, string> = {}, body?: Record<string, string | boolean>, remove = false) =>
        transport(path, { userId: credentials.userId, userSecret: credentials.userSecret, ...extra }, body, remove);

    return {
        listConnections: () => send('/authorizations'),
        listAccounts: () => send('/accounts/all'),
        async openPortal(broker, origin, reconnect) {
            const { slug, route } = SNAPTRADE_PILOTS[broker];
            return portalUrl(await send('/snapTrade/login', {}, {
                broker: slug, connectionType: 'read', connectionPortalVersion: 'v4',
                customRedirect: new URL(route, origin).href, immediateRedirect: true, ...(reconnect ? { reconnect } : {}),
            }));
        },
        readTransactions({ accountId, startDate, endDate, limit, offset }) {
            if (!UUID_PATTERN.test(accountId)) throw new OptionsImportError('Invalid broker account.');
            return send(`/accounts/${accountId}/transactions`, { startDate, endDate, limit: String(limit), offset: String(offset) });
        },
        async removeConnection(connectionId) {
            if (!UUID_PATTERN.test(connectionId)) throw new OptionsImportError('Invalid broker connection.');
            const response = await send(`/connection/${connectionId}`, {}, undefined, true);
            const queued = (response as { connection_id?: unknown } | null)?.connection_id;
            if (response !== NOT_FOUND && (typeof queued !== 'string' || queued.toLowerCase() !== connectionId)) {
                throw new OptionsImportError('SnapTrade did not confirm that the connection was queued for removal.', 502);
            }
        },
    };
}

/** Commercial enrollment and explicit NVZN account erasure, never exposed as arbitrary API calls. */
export function createSnapTradeUserAdmin(key: SnapTradeCommercialKey, fetcher = fetch, now = Date.now) {
    const send = createSnapTradeTransport(key, fetcher, now);
    return {
        async registerUser(userId: string): Promise<string> {
            const reply = await send('/snapTrade/registerUser', {}, { userId }) as { userId?: unknown; userSecret?: unknown } | null;
            if (reply?.userId !== userId || typeof reply.userSecret !== 'string' || !reply.userSecret.trim() || reply.userSecret.length > 512) {
                throw new OptionsImportError('SnapTrade did not confirm the new user. Contact support before trying again.', 502);
            }
            return reply.userSecret;
        },
        async queueUserErasure(userId: string): Promise<void> {
            const response = await send('/snapTrade/deleteUser', { userId }, undefined, true);
            if (response !== NOT_FOUND && (response as { status?: unknown } | null)?.status !== 'deleted') {
                throw new OptionsImportError('SnapTrade did not confirm the account erasure request.', 502);
            }
        },
    };
}
