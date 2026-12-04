import { readJson } from '../request-body.ts';
import { OptionsImportError, UUID_PATTERN } from './options-brokers.ts';
import type { ReadSnapTradeTransactions } from './snaptrade-transactions.ts';

export interface SnapTradePilotClient {
    listConnections(): Promise<unknown>;
    listAccounts(): Promise<unknown>;
    openRobinhoodPortal(redirect: string, reconnect?: string): Promise<string>;
    readTransactions: ReadSnapTradeTransactions;
}

interface Credentials {
    readonly clientId: string;
    readonly consumerKey: string;
    readonly userId: string;
    readonly userSecret: string;
}

const API_ORIGIN = 'https://api.snaptrade.com';
const PORTAL_ORIGIN = 'https://app.snaptrade.com';
const PORTAL_PATH = '/snapTrade/redeemToken';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function portalUrl(payload: unknown): string {
    try {
        const raw = (payload as { redirectURI?: unknown } | null)?.redirectURI;
        if (typeof raw !== 'string' || raw.length > 4_096) throw new Error();
        const url = new URL(raw);
        if (url.origin === PORTAL_ORIGIN && url.pathname === PORTAL_PATH && !url.username && !url.password && !url.hash &&
            url.searchParams.get('token')) return url.href;
    } catch { /* suppress vendor responses, including launch tokens */ }
    throw new OptionsImportError('Could not open the Robinhood connection page.', 502);
}

/** Fixed-origin client for just the read-only portal and the three reads needed by the pilot. */
export function createSnapTradePilotClient(credentials: Credentials, fetcher = fetch, now = Date.now): SnapTradePilotClient {
    const encoder = new TextEncoder();
    // Loaded only in the server and only when the first approved request needs it.
    let key: Promise<CryptoKey> | undefined;
    async function send(path: string, extra: Record<string, string> = {}, body?: Record<string, string | boolean>) {
        const url = new URL(`/api/v1${path}`, API_ORIGIN);
        url.search = new URLSearchParams({
            clientId: credentials.clientId, timestamp: String(Math.floor(now() / 1000)),
            userId: credentials.userId, userSecret: credentials.userSecret, ...extra,
        }).toString();
        // All request bodies here are flat. The signed content is exactly what is sent.
        const content = body ? Object.fromEntries(Object.keys(body).sort().map(name => [name, body[name]])) : null;
        const text = JSON.stringify({ content, path: url.pathname, query: url.search.slice(1) });
        try {
            key ??= crypto.subtle.importKey('raw', encoder.encode(credentials.consumerKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
            const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await key, encoder.encode(text)));
            const response = await fetcher(url, {
                method: body ? 'POST' : 'GET',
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
                if (response.status === 429) throw new OptionsImportError('SnapTrade is busy. Wait a moment and try again.', 429);
                throw new OptionsImportError('Could not reach your Robinhood data. Try again or check the pilot setup.', 502);
            }
            return await readJson(response, MAX_RESPONSE_BYTES);
        } catch (error) {
            if (error instanceof OptionsImportError) throw error;
            throw new OptionsImportError('Could not reach your Robinhood data. Try again or check the pilot setup.', 502);
        }
    }

    return {
        listConnections: () => send('/authorizations'),
        listAccounts: () => send('/accounts/all'),
        async openRobinhoodPortal(redirect, reconnect) {
            return portalUrl(await send('/snapTrade/login', {}, {
                broker: 'ROBINHOOD', connectionType: 'read', connectionPortalVersion: 'v4',
                customRedirect: redirect, immediateRedirect: true, ...(reconnect ? { reconnect } : {}),
            }));
        },
        readTransactions({ accountId, startDate, endDate, limit, offset }) {
            if (!UUID_PATTERN.test(accountId)) throw new OptionsImportError('Invalid broker account.');
            return send(`/accounts/${accountId}/transactions`, { startDate, endDate, limit: String(limit), offset: String(offset) });
        },
    };
}
