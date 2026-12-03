import { DestroyRef, Injectable, signal, computed, effect, inject, isDevMode, untracked } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable, throwError, of, timer, forkJoin, from, firstValueFrom, defer } from 'rxjs';
import { catchError, map, switchMap, tap, takeWhile, mergeMap, filter, concatMap, reduce, timeout, finalize, share } from 'rxjs/operators';
import { AuthService } from './auth.service';
import { SupabaseService } from './supabase.service';
import { TradingAccountsService } from './trading-accounts.service';
import { UserOperation, UserSessionService } from './user-session.service';
import { UserDataRepo } from './user-data/user-data.repo';
import { parsePerformanceCsv } from '../utils/tradovate-performance.utils';
import { AccessPolicyService } from './access-policy.service';
import { BrokerGatewayError, PRELIVE_GATEWAY_URL, USE_PRELIVE_BROKER_GATEWAY } from '../http/tradovate-gateway.interceptor';
import { BrokerAccountRequest, brokerAccountKey } from '../../features/integrations/sync-status/broker-sync.model';

const TOKEN_RENEWAL_LEAD_MS = 15 * 60_000;
const TOKEN_RENEWAL_RETRY_MS = 30_000;
const TOKEN_RENEWAL_TIMEOUT_MS = 15_000;

export interface TradovateFill {
    id: number;
    symbol: string;
    action: 'Buy' | 'Sell';
    qty: number;
    price: number;
    timestamp: string;
    orderId?: number;
    contractId?: number;
    accountId?: number;
}

export interface TradovateAccount {
    id: number;
    name: string;
    userId: number;
    accountType: string;
    active: boolean;
    timestamp?: string; // ISO date string from /account/list — when the account was created
}

/** An account report is all-or-nothing; failures never masquerade as empty history. */
export interface TradovateAccountReport {
    connectionId: string;
    accountId: number;
    accountName: string;
    trades: any[];
    error?: string;
}

/** Token endpoints reply either flat or wrapped in `d` (tv-* hosts) */
interface TradovateAuthResponse {
    access_token?: string;
    accessToken?: string;
    mdAccessToken?: string;
    errorText?: string;
    /** Epoch-millisecond timestamp when this token expires (direct-auth endpoints). */
    expirationTime?: number | string;
    /** Seconds until expiry (OAuth endpoints). */
    expiresIn?: number;
    expires_in?: number;
    d?: { access_token?: string; accessToken?: string; mdAccessToken?: string; expirationTime?: number | string };
}

export interface TradovateCashBalance {
    id: number;
    accountId: number;
    amount: number;
    currencyId?: number;
    realizedPnL?: number;
    weekRealizedPnL?: number;
}

export interface TradovateConnection {
    id: string; // UUID
    name: string; // User-friendly name (e.g., "Take Profit Trader", "Apex Funded")
    token: string;
    /** Optional market-data credential. Device-only, never synced to Supabase. */
    mdToken?: string;
    /**
     * ISO timestamp when the current token expires. Stored only in localStorage —
     * never sent to Supabase (connectionToRow strips it). Drives the auto-renewal
     * scheduler so connections stay live without manual re-auth.
     */
    tokenExpiresAt?: string;
    config: {
        authMode: 'oauth' | 'direct';
        environment: 'demo' | 'live';
        username?: string;
    };
    accounts: TradovateAccount[]; // Tradovate accounts under this connection
    selectedAccountIds?: number[]; // Selected accounts for this connection
    createdAt: string;
    lastSyncedAt?: string;
    /**
     * Soft-removal flag. A "removed" connection is hidden from every list and
     * sync loop but its row is NEVER deleted from the DB — its accounts and
     * trades stay intact (accounts surface as historical). Re-connecting with
     * matching credentials flips this back instead of creating a duplicate.
     */
    removed?: boolean;
    /**
     * User-set retirement flag for dead connections whose credentials no longer
     * work. A disabled connection is skipped by sync and balance fetches, never
     * appears in the expired-connections banner, and retains all its rows.
     * Unlike `removed`, a disabled connection remains visible in Settings so
     * the user can re-enable it if the account is later reinstated.
     */
    disabled?: boolean;
}

interface BrokerSnapshotRead<T> {
    scope: UserOperation;
    token: string;
    environment: TradovateConnection['config']['environment'];
    response: Observable<T>;
}

@Injectable({
    providedIn: 'root'
})
export class TradovateService {
    private liveBaseUrl = 'https://live.tradovateapi.com/v1';
    private demoBaseUrl = 'https://demo.tradovateapi.com/v1';

    // Reporting API URLs
    private liveRptUrl = 'https://rpt.tradovateapi.com/v1';
    private demoRptUrl = 'https://rpt-demo.tradovateapi.com/v1';

    /**
     * Web-only CORS proxy. Tradovate's hosts don't send CORS headers, so browser
     * builds route every REST/auth/reports call through this Cloudflare Worker
     * (see tradovate-proxy/). Electron isn't bound by CORS and calls Tradovate
     * directly. Must match the deployed worker origin (no trailing slash).
     */
    private readonly tradovateProxyOrigin = 'https://tv-proxy.nvzn-journal.com';
    private readonly preliveGateway = inject(USE_PRELIVE_BROKER_GATEWAY);

    private http = inject(HttpClient);
    private auth = inject(AuthService);
    private supabase = inject(SupabaseService).client;
    private tradingAccounts = inject(TradingAccountsService);
    private userSession = inject(UserSessionService);
    private repo = inject(UserDataRepo);
    private access = inject(AccessPolicyService);
    private destroyRef = inject(DestroyRef);
    private connectionScope = signal<UserOperation | null>(null);
    private readonly accountReads = new Map<string, BrokerSnapshotRead<TradovateAccount[]>>();
    private readonly balanceReads = new Map<string, BrokerSnapshotRead<TradovateCashBalance[]>>();

    private captureBroker() {
        this.access.assertAction('connect');
        this.assertConnectionOwner();
        return this.access.capture();
    }

    private hasConnectionOwner(): boolean {
        const scope = this.connectionScope();
        return !!scope && this.userSession.isCurrent(scope) && this.auth.session()?.user.id === scope.userId;
    }

    private assertConnectionOwner(): void {
        if (!this.hasConnectionOwner()) throw new Error('Broker connections are still loading. Please try again.');
    }

    // ── Persistence keys ──────────────────────────────────────────────────
    // CACHE_* mirror the Supabase rows for offline use and are cleared on
    // sign-out. Unowned pre-cloud keys are never automatically imported or
    // removed: ownership cannot be established just from whoever signs in next.
    private static readonly CACHE_CONNECTIONS = 'tj_cache_tradovate_connections';
    private static readonly CACHE_ACTIVE = 'tj_cache_tradovate_active';
    private static readonly CACHE_OWNER = 'tj_cache_tradovate_owner';

    /** The user whose rows are currently loaded; null until a cloud load lands. */
    private loadedForUser: string | null = null;
    /** Per-connection renewal timers. Keyed by connectionId. */
    private renewalTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly pendingRenewals = new Map<string, { connection: TradovateConnection; promise: Promise<void> }>();

    // Multi-account support. allConnections holds EVERY row including
    // soft-removed ones (they must survive locally so pushes never resurrect
    // or drop them); the public `connections` hides removed entries from all
    // consumers — header, settings, sync loops, account fetching.
    private allConnections = signal<TradovateConnection[]>([]);
    /** Non-removed, non-disabled connections — used by sync, balance fetches, and account selectors. */
    connections = computed(() => this.hasConnectionOwner() ? this.allConnections().filter(c => !c.removed && !c.disabled) : []);
    /** Non-removed connections including disabled — used by Settings so the user can re-enable. */
    readonly settingsConnections = computed(() => this.hasConnectionOwner() ? this.allConnections().filter(c => !c.removed) : []);
    activeConnectionId = signal<string | null>(null);

    // Cached accounts for active connection
    private accountCache = signal<TradovateAccount[]>([]);
    readonly accounts = computed(() => this.hasConnectionOwner() ? this.accountCache() : []);

    // Tracks which connection IDs have expired tokens
    expiredConnectionIds = signal<string[]>([]);

    // Computed values
    activeConnection = computed(() => {
        const connId = this.activeConnectionId();
        if (!connId) return null;
        return this.connections().find(c => c.id === connId) || null;
    });

    isConnected = computed(() => this.connections().length > 0);

    allAccounts = computed(() =>
        this.connections().flatMap(c => c.accounts.filter(a => a.active !== false))
    );

    inactiveAccounts = computed(() =>
        this.connections().flatMap(c => c.accounts.filter(a => a.active === false))
    );

    expiredConnections = computed(() => {
        const ids = this.expiredConnectionIds();
        return this.connections().filter(c => ids.includes(c.id));
    });

    hasExpiredConnections = computed(() => this.expiredConnections().length > 0);

    constructor() {
        // Never hydrate credentials before the restored session identifies their owner.
        void this.initCloud();

        const { data: { subscription } } = this.supabase.auth.onAuthStateChange((event, session) => {
            if (event === 'SIGNED_OUT') {
                this.onSignOut();
            } else if (session) {
                if (this.connectionScope()?.userId !== session.user.id) this.resetConnections();
                // Defer out of the auth callback (supabase-js serializes calls
                // made inside onAuthStateChange).
                if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION') {
                    setTimeout(() => { if (!this.destroyRef.destroyed) void this.loadForUser(session.user.id); });
                }
            }
        });

        // Local logout invalidates UserSession immediately, even if remote sign-out fails.
        effect(() => {
            this.userSession.userId();
            const scope = this.connectionScope();
            if (scope && !this.userSession.isCurrent(scope)) untracked(() => this.onSignOut());
        });

        // A failed startup load (offline) left loadedForUser null — retry once
        // connectivity returns.
        const online = () => {
            const session = this.auth.session();
            if (session && !this.loadedForUser) void this.loadForUser(session.user.id);
            this.refreshConnectionsOnWake();
        };
        const visible = () => { if (document.visibilityState === 'visible') this.refreshConnectionsOnWake(); };
        window.addEventListener('online', online);
        window.addEventListener('focus', visible);
        document.addEventListener('visibilitychange', visible);
        this.destroyRef.onDestroy(() => {
            subscription.unsubscribe();
            window.removeEventListener('online', online);
            window.removeEventListener('focus', visible);
            document.removeEventListener('visibilitychange', visible);
            this.resetConnections();
        });
    }

    private async initCloud(): Promise<void> {
        await this.auth.authReady;
        const session = this.auth.session();
        if (session) await this.loadForUser(session.user.id);
    }

    /** Hydrate only a verified owner's cache, before any expiry handling can write it. */
    private loadConnections(): void {
        if (!this.hasConnectionOwner()) return;
        if (localStorage.getItem(TradovateService.CACHE_OWNER) !== this.connectionScope()!.userId) return;
        const raw = localStorage.getItem(TradovateService.CACHE_CONNECTIONS);
        if (!raw) return;

        const connections = this.parseStoredConnections(raw, this.connectionScope()!.userId);
        if (!connections) return;
        this.applyConnections(connections, localStorage.getItem(TradovateService.CACHE_ACTIVE));
        this.scheduleAllRenewals();
    }

    /**
     * Parse + sanitize a stored connections array. Scrubs OAuth client
     * credentials persisted by older versions — the token exchange now runs
     * server-side (tradovate-proxy /oauth/token) and secrets must not live in
     * storage. Returns null on malformed JSON.
     */
    private parseStoredConnections(raw: string, owner: string): TradovateConnection[] | null {
        try {
            const stored = JSON.parse(raw);
            // Older arrays require the matching CACHE_OWNER checked by the caller.
            // New writes bind data and owner atomically, even if tabs interleave writes.
            if (!Array.isArray(stored) && (stored?.version !== 1 || stored.owner !== owner)) return null;
            const connections = (Array.isArray(stored) ? stored : stored.connections) as TradovateConnection[];
            if (!Array.isArray(connections)) return null;
            for (const c of connections) {
                if (c.config && ('apiKey' in c.config || 'apiSecret' in c.config)) {
                    delete (c.config as Record<string, unknown>)['apiKey'];
                    delete (c.config as Record<string, unknown>)['apiSecret'];
                }
            }
            return connections;
        } catch (err) {
            console.error('Failed to load connections:', err);
            return null;
        }
    }

    /**
     * Push a connections list (INCLUDING soft-removed rows) into the signals:
     * sets the list, flags tokenless visible connections as expired, and
     * resolves the active connection id against the visible (non-removed) set.
     */
    private applyConnections(connections: TradovateConnection[], activeId: string | null): void {
        this.allConnections.set(connections);

        const visible = connections.filter(c => !c.removed);
        const expiredIds = visible.filter(c => !c.token).map(c => c.id);
        this.expiredConnectionIds.set(expiredIds);

        if (activeId && visible.find(c => c.id === activeId)) {
            this.activeConnectionId.set(activeId);
        } else if (visible.length > 0) {
            this.activeConnectionId.set(visible[0].id);
        } else {
            this.activeConnectionId.set(null);
        }
    }

    /**
     * Persist connections: mirror to the offline cache AND schedule a cloud
     * push. Used by every mutation that changes non-secret metadata.
     */
    private saveConnections(): void {
        this.writeConnectionsCache();
        this.scheduleCloudPush();
    }

    /** Mirror the current signals to the offline cache only (no cloud write).
     *  Serializes ALL rows including soft-removed ones so re-add matching and
     *  cloud pushes stay correct across reloads. */
    private writeConnectionsCache(): void {
        if (!this.hasConnectionOwner()) return;
        const uid = this.connectionScope()!.userId;
        // Remove the old ownership marker first: a failed/partial cache write must
        // never leave new data labelled as the previous user's credentials.
        localStorage.removeItem(TradovateService.CACHE_OWNER);
        localStorage.setItem(TradovateService.CACHE_CONNECTIONS, JSON.stringify({
            version: 1, owner: uid, connections: this.allConnections(),
        }));
        const active = this.activeConnectionId();
        if (active) localStorage.setItem(TradovateService.CACHE_ACTIVE, active);
        else localStorage.removeItem(TradovateService.CACHE_ACTIVE);
        localStorage.setItem(TradovateService.CACHE_OWNER, uid);
    }

    // ── Cloud (Supabase) persistence ──────────────────────────────────────

    /**
     * Load the signed-in user's connections from Supabase into the signals and
     * mirror them to the cache. Only same-owner offline connections may be
     * uploaded. Failed reads preserve that owner's local state for retry.
     */
    private async loadForUser(userId: string): Promise<void> {
        await this.auth.authReady;
        await this.userSession.ready;
        if (this.destroyRef.destroyed || this.userSession.userId() !== userId || this.auth.session()?.user.id !== userId) return;
        const scope = this.userSession.capture();
        if (!this.hasConnectionOwner()) {
            this.resetConnections();
            this.connectionScope.set(scope);
            this.loadConnections();
        }
        if (this.loadedForUser === userId) return;
        this.loadedForUser = userId;

        try {
            await this.repo.flushQueue();
            this.userSession.assertCurrent(scope);
            if (this.destroyRef.destroyed) return;
            const data = await this.repo.fetchConnections();
            this.userSession.assertCurrent(scope);
            if (this.destroyRef.destroyed) return;

            const rows = (data ?? []) as { connection_id: string; data: Partial<TradovateConnection>; is_active: boolean }[];

            if (rows.length === 0) {
                if (this.allConnections().length === 0) {
                    return;
                }
                this.writeConnectionsCache();
                await this.pushToCloud();
                this.userSession.assertCurrent(scope);
                return;
            }

            // MERGE cloud rows into local state — never treat local absence as
            // deletion. Cloud metadata (including the removed flag) is
            // authoritative per row; tokens are never stored server-side, so
            // reuse the on-device cached token per connection id (a new device
            // loads tokenless → flagged expired → the user re-authenticates).
            // Local-only connections (created offline / push pending) are kept
            // and re-pushed.
            const cachedById = new Map(this.allConnections().map(c => [c.id, c]));
            const cloudIds = new Set(rows.map(r => r.connection_id));
            const conns = rows.map(r => this.rowToConnection(r.connection_id, r.data, cachedById.get(r.connection_id)));
            const localOnly = this.allConnections().filter(c => !cloudIds.has(c.id));
            const merged = [...conns, ...localOnly];

            const activeRowId = rows.find(r => r.is_active)?.connection_id ?? null;
            this.applyConnections(merged, activeRowId);
            this.accountCache.set([]);
            this.writeConnectionsCache();

            // Schedule renewal timers for connections that have a cached token + expiry.
            this.scheduleAllRenewals();

            // Anything the cloud didn't know about yet gets upserted.
            if (localOnly.length > 0) this.scheduleCloudPush();
        } catch (err) {
            if (!this.userSession.isCurrent(scope)) return;
            // Offline / Supabase unreachable — keep the cache-hydrated signals and
            // allow a later retry (online listener / next sign-in) to re-run.
            this.loadedForUser = null;
            if (isDevMode()) { console.warn('[TradovateService] Cloud connections load failed — using local cache.', err); }
        }
    }

    /** Debounced full push of the current connections to Supabase. */
    private scheduleCloudPush(): void {
        if (!this.hasConnectionOwner()) return;
        this.repo.queueConnectionUpserts(this.allConnections().map(c => this.connectionToRow(c, this.activeConnectionId())));
    }

    /**
     * Push the full connections state (INCLUDING soft-removed rows) to
     * Supabase as upserts ONLY. Rows are never deleted from
     * tradovate_connections — removal is the `removed` flag inside `data`;
     * a dedicated Settings flow may offer true deletion later. Best-effort —
     * failures leave the cache authoritative.
     */
    private async pushToCloud(): Promise<void> {
        if (!this.hasConnectionOwner()) return;
        const uid = this.connectionScope()!.userId;
        const scope = this.userSession.capture();

        const conns = this.allConnections();
        if (conns.length === 0) return;

        const activeId = this.activeConnectionId();

        try {
            const rows = conns.map(c => ({ ...this.connectionToRow(c, activeId), user_id: uid }));
            this.repo.queueConnectionUpserts(rows);
            await this.repo.flushQueue();
            this.userSession.assertCurrent(scope);
        } catch (err) {
            if (isDevMode()) { console.warn('[TradovateService] Cloud connections sync failed — cache kept authoritative.', err); }
        }
    }

    /**
     * Serialize a connection to its DB row. The OAuth token is a SECRET and is
     * deliberately stripped — only non-secret metadata is persisted (see the
     * migration's security note).
     */
    private connectionToRow(conn: TradovateConnection, activeId: string | null): Record<string, unknown> {
        // Strip client-only fields — token is a secret; tokenExpiresAt is local state.
        const metadata: Record<string, unknown> = { ...conn };
        delete metadata['token'];
        delete metadata['mdToken'];
        delete metadata['tokenExpiresAt'];
        return {
            connection_id: conn.id,
            data: metadata,
            is_active: conn.id === activeId,
            updated_at: new Date().toISOString()
        };
    }

    /** Rebuild a connection from its DB row, reusing an on-device cached token. */
    private rowToConnection(
        connectionId: string,
        data: Partial<TradovateConnection>,
        cached: TradovateConnection | undefined
    ): TradovateConnection {
        return {
            id: connectionId,
            name: data.name ?? cached?.name ?? 'Tradovate',
            token: cached?.token ?? '', // never stored server-side; empty → expired → re-auth
            mdToken: cached?.mdToken,
            tokenExpiresAt: cached?.tokenExpiresAt, // client-only; restored from cache
            config: data.config ?? cached?.config ?? { authMode: 'oauth', environment: 'demo' },
            accounts: data.accounts ?? cached?.accounts ?? [],
            selectedAccountIds: data.selectedAccountIds ?? cached?.selectedAccountIds,
            createdAt: data.createdAt ?? cached?.createdAt ?? new Date().toISOString(),
            lastSyncedAt: data.lastSyncedAt ?? cached?.lastSyncedAt,
            removed: data.removed ?? false, // cloud metadata is authoritative for soft-removal
            disabled: data.disabled ?? false
        };
    }

    /** Remove only the cloud-mirror cache keys (not the legacy pre-cloud keys). */
    private clearConnectionsCache(): void {
        localStorage.removeItem(TradovateService.CACHE_CONNECTIONS);
        localStorage.removeItem(TradovateService.CACHE_ACTIVE);
        localStorage.removeItem(TradovateService.CACHE_OWNER);
    }

    /** Clear only the signed-out owner's cache; another tab may already have switched users. */
    private onSignOut(): void {
        const owner = this.connectionScope()?.userId;
        if (owner && localStorage.getItem(TradovateService.CACHE_OWNER) === owner) this.clearConnectionsCache();
        this.resetConnections();
    }

    private resetConnections(): void {
        for (const t of this.renewalTimers.values()) clearTimeout(t);
        this.renewalTimers.clear();
        this.pendingRenewals.clear();
        this.connectionScope.set(null);
        this.loadedForUser = null;
        this.applyConnections([], null);
        this.accountCache.set([]);
    }

    /**
     * Generate a unique ID for connections
     */
    private generateId(): string {
        return `conn_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    }

    /**
     * Signing into the same direct broker login (username + environment) reuses
     * its connection ID. Explicitly signing in also revives a closed or removed
     * connection. This keeps its accounts and trade history attached.
     */
    addConnection(name: string, token: string, config: TradovateConnection['config'], tokenExpiresAt?: string, mdToken?: string): string {
        this.assertConnectionOwner();
        const matching = this.allConnections().filter(c => c.config.environment === config.environment &&
            c.config.authMode === config.authMode && (config.authMode === 'direct' && config.username
                ? c.config.username === config.username
                : c.removed && c.name === name));
        const existing = matching.find(c => !c.removed && !c.disabled) ?? matching[0];

        if (existing) {
            this.allConnections.update(conns =>
                conns.map(c => c.id === existing.id
                    ? { ...c, removed: false, disabled: false, name, token, mdToken, config, tokenExpiresAt }
                    : c)
            );
            this.clearExpiredConnection(existing.id);
            this.accountCache.set([]);
            if (this.connections().length === 1) {
                this.activeConnectionId.set(existing.id);
            }
            this.saveConnections();
            this.scheduleRenewal(existing.id);
            return existing.id;
        }

        const newConnection: TradovateConnection = {
            id: this.generateId(),
            name,
            token,
            mdToken,
            ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
            config,
            accounts: [],
            createdAt: new Date().toISOString()
        };

        this.allConnections.update(conns => [...conns, newConnection]);

        // Set as active if it's the only visible connection — before persisting,
        // so the is_active flag is written to the cloud in the same push.
        if (this.connections().length === 1) {
            this.activeConnectionId.set(newConnection.id);
        }

        this.saveConnections();
        if (tokenExpiresAt) this.scheduleRenewal(newConnection.id);
        return newConnection.id;
    }

    /**
     * Update the token for an existing connection in-place (used on re-auth / renewal).
     * Pass tokenExpiresAt to reschedule the renewal timer.
     */
    updateConnectionToken(connectionId: string, token: string, tokenExpiresAt?: string, mdToken?: string): void {
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId
                ? { ...c, token, mdToken, tokenExpiresAt }
                : c)
        );
        this.clearExpiredConnection(connectionId);
        this.accountCache.set([]); // invalidate cached accounts
        // Token-only change: the token is never persisted server-side, so mirror
        // to the offline cache but skip the cloud push (metadata is unchanged).
        this.writeConnectionsCache();
        this.scheduleRenewal(connectionId);
    }

    /**
     * Re-authenticate an expired direct-auth connection using stored username.
     * Password must be supplied by the user (it is never stored).
     */
    reconnectConnection(connectionId: string, password: string): Observable<void> {
        const scope = this.captureBroker();
        const conn = this.connections().find(c => c.id === connectionId);
        if (!conn) return throwError(() => new Error('Connection not found'));
        if (conn.config.authMode !== 'direct' || !conn.config.username) {
            return throwError(() => new Error('Cannot auto-reconnect OAuth connections'));
        }

        const { username, environment = 'demo' } = conn.config;
        const authUrl = this.proxify(environment === 'live'
            ? 'https://tv-live.tradovateapi.com/authorize'
            : 'https://tv-demo.tradovateapi.com/authorize');

        const headers = new HttpHeaders({ 'Content-Type': 'application/json', 'Accept': 'application/json' });

        return this.http.post<TradovateAuthResponse>(authUrl, { locale: 'en', login: username, password }, { headers }).pipe(
            timeout(30_000),
            catchError((err: unknown) => err instanceof BrokerGatewayError ? throwError(() => err) : throwError(() => new Error(
                (err && typeof err === 'object' && 'status' in err && (err.status === 401 || err.status === 403))
                    ? 'Tradovate rejected the sign-in. Check your password and try again.'
                    : 'Could not reach Tradovate. Please try again.'
            ))),
            map(res => {
                this.userSession.assertCurrent(scope);
                this.access.assertAction('connect');
                const current = this.connections().find(c => c.id === connectionId);
                if (!current || !this.sameBrokerCredential(conn, current) || current.config.username !== username) {
                    throw new Error('This connection changed while signing in. Please try again.');
                }
                const token = res.d?.access_token || res.d?.accessToken || res.access_token || res.accessToken;
                if (!token) throw new Error('Tradovate rejected the sign-in. Check your password and try again.');
                this.updateConnectionToken(connectionId, token, this.parseExpiresAt(res), res.d?.mdAccessToken ?? res.mdAccessToken);
            })
        );
    }

    /**
     * Update connection accounts (after fetching from API)
     */
    updateConnectionAccounts(connectionId: string, accounts: TradovateAccount[]): void {
        const current = this.allConnections().find(connection => connection.id === connectionId);
        if (!current || JSON.stringify(current.accounts) === JSON.stringify(accounts)) return;
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId ? { ...c, accounts } : c)
        );
        this.saveConnections();
    }

    /**
     * Update connection last synced time
     */
    updateConnectionSyncTime(connectionId: string): void {
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId ? { ...c, lastSyncedAt: new Date().toISOString() } : c)
        );
        this.saveConnections();
    }

    /**
     * Soft-remove a connection: flag it removed=true and clear the in-memory
     * token. The row is NEVER deleted — it (and its accounts and trades) stays
     * in the DB; the accounts simply surface as historical. Re-connecting with
     * matching credentials revives the same row (see addConnection).
     */
    removeConnection(connectionId: string): void {
        this.access.assertAction('save');
        this.clearRenewalTimer(connectionId);
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId ? { ...c, removed: true, token: '', mdToken: undefined, tokenExpiresAt: undefined } : c)
        );
        this.clearExpiredConnection(connectionId);

        // If we removed the active connection, promote another visible one.
        if (this.activeConnectionId() === connectionId) {
            const remaining = this.connections();
            this.activeConnectionId.set(remaining.length > 0 ? remaining[0].id : null);
        }

        // Persist last: the cloud push UPSERTS the removed flag (no deletes)
        // and writes the new active flag / cache in one go.
        this.saveConnections();
    }

    /**
     * Retire a dead connection whose credentials no longer work.
     * Skipped by sync/balance fetches and never shown in the expired banner.
     * The row and all its accounts/trades stay intact; the connection remains
     * visible in Settings so the user can re-enable it.
     */
    disableConnection(connectionId: string): void {
        this.access.assertAction('save');
        this.clearRenewalTimer(connectionId);
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId ? { ...c, disabled: true } : c)
        );
        this.clearExpiredConnection(connectionId);
        if (this.activeConnectionId() === connectionId) {
            const remaining = this.connections();
            this.activeConnectionId.set(remaining.length > 0 ? remaining[0].id : null);
        }
        this.saveConnections();
    }

    enableConnection(connectionId: string): void {
        this.access.assertAction('connect');
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId ? { ...c, disabled: false } : c)
        );
        this.saveConnections();
        this.scheduleRenewal(connectionId);
    }

    /**
     * Set active connection
     */
    setActiveConnection(connectionId: string): void {
        const exists = this.connections().find(c => c.id === connectionId);
        if (exists) {
            this.activeConnectionId.set(connectionId);
            this.accountCache.set([]); // Invalidate cache on connection switch
            this.saveConnections(); // persist active id (cache) + is_active flags (cloud)
        }
    }

    /**
     * Mark a connection's token as expired (called on 401 responses).
     * Also clears the token from the stored connection so it doesn't survive an app restart.
     */
    markConnectionExpired(connectionId: string): void {
        this.clearRenewalTimer(connectionId);
        this.expiredConnectionIds.update(ids =>
            ids.includes(connectionId) ? ids : [...ids, connectionId]
        );
        // Clear the stale token from storage so the app doesn't try to use it after restart
        this.allConnections.update(conns =>
            conns.map(c => c.id === connectionId ? { ...c, token: '', mdToken: undefined } : c)
        );
        // Token-only change (never stored server-side) — cache mirror only.
        this.writeConnectionsCache();
    }

    /**
     * Clear expired flag for a connection (called after successful re-auth)
     */
    clearExpiredConnection(connectionId: string): void {
        this.expiredConnectionIds.update(ids => ids.filter(id => id !== connectionId));
    }

    // ── Token renewal ──────────────────────────────────────────────────────

    /** Extract an absolute ISO expiry timestamp from an auth response. */
    private parseExpiresAt(res: TradovateAuthResponse): string | undefined {
        // Web auth uses epoch ms; the public API returns an ISO timestamp.
        const expiry = res.d?.expirationTime ?? res.expirationTime;
        const epochMs = typeof expiry === 'string' ? Date.parse(expiry) : expiry;
        if (typeof epochMs === 'number' && Number.isFinite(epochMs) && epochMs > 0) {
            return new Date(epochMs).toISOString();
        }
        // OAuth: expiresIn is seconds from now
        const seconds = res.expiresIn ?? res.expires_in;
        if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
            return new Date(Date.now() + seconds * 1000).toISOString();
        }
        return undefined;
    }

    private clearRenewalTimer(connectionId: string): void {
        const t = this.renewalTimers.get(connectionId);
        if (t !== undefined) { clearTimeout(t); this.renewalTimers.delete(connectionId); }
    }

    /**
     * Schedule renewal before expiry or retry a transient failure while the
     * current token is still valid. Cancels any existing timer for the same id.
     * If the token is already past expiry, marks the connection expired immediately.
     */
    private scheduleRenewal(connectionId: string, retry = false): void {
        this.clearRenewalTimer(connectionId);
        if (!this.hasConnectionOwner()) return;
        const conn = this.connections().find(c => c.id === connectionId);
        if (!conn || !conn.token || !conn.tokenExpiresAt) return;

        const remaining = Date.parse(conn.tokenExpiresAt) - Date.now();
        if (!Number.isFinite(remaining)) return;
        if (remaining <= 0) {
            this.markConnectionExpired(connectionId);
            return;
        }

        // Bound short-lived tokens without a zero-delay loop after renewal.
        const renewIn = retry ? Math.min(TOKEN_RENEWAL_RETRY_MS, remaining)
            : remaining > TOKEN_RENEWAL_LEAD_MS ? remaining - TOKEN_RENEWAL_LEAD_MS
                : Math.max(1_000, Math.min(TOKEN_RENEWAL_RETRY_MS, remaining / 2));
        if (isDevMode()) {
            console.log(`[TradovateService] ${conn.name}: renewal in ${Math.round(renewIn / 60_000)} min`);
        }
        const scope = this.connectionScope()!;
        this.renewalTimers.set(connectionId, setTimeout(() => {
            this.renewalTimers.delete(connectionId);
            if (this.userSession.isCurrent(scope) && this.hasConnectionOwner()) void this.renewToken(connectionId);
        }, renewIn));
    }

    /** Share the renewal across this tab's timer, wake, sync and live stream. */
    private renewToken(connectionId: string): Promise<void> {
        if (!this.hasConnectionOwner() || !this.access.canAct('connect')) return Promise.resolve();
        const conn = this.connections().find(c => c.id === connectionId);
        if (!conn?.token) return Promise.resolve();
        if (conn.tokenExpiresAt && Date.parse(conn.tokenExpiresAt) <= Date.now()) {
            this.markConnectionExpired(connectionId);
            return Promise.resolve();
        }
        const pending = this.pendingRenewals.get(connectionId);
        if (pending && this.sameBrokerCredential(pending.connection, conn)) return pending.promise;
        const promise = this.requestRenewal(conn).finally(() => {
            if (this.pendingRenewals.get(connectionId)?.promise === promise) this.pendingRenewals.delete(connectionId);
        });
        this.pendingRenewals.set(connectionId, { connection: conn, promise });
        return promise;
    }

    private sameBrokerCredential(a: TradovateConnection, b: TradovateConnection): boolean {
        return a.token === b.token && a.tokenExpiresAt === b.tokenExpiresAt && a.config.environment === b.config.environment;
    }

    private async requestRenewal(conn: TradovateConnection): Promise<void> {
        const scope = this.captureBroker();
        const currentConnection = () => {
            if (!this.userSession.isCurrent(scope) || !this.hasConnectionOwner() || this.destroyRef.destroyed) return;
            const current = this.connections().find(c => c.id === conn.id);
            return current && this.sameBrokerCredential(conn, current) ? current : undefined;
        };
        const renewUrl = `${this.getBaseUrlFor(conn)}/auth/renewAccessToken`;
        const headers = new HttpHeaders({ 'Authorization': `Bearer ${conn.token}`, 'Accept': 'application/json' });

        try {
            const res = await firstValueFrom(
                this.http.get<TradovateAuthResponse>(renewUrl, { headers }).pipe(timeout(TOKEN_RENEWAL_TIMEOUT_MS))
            );
            const current = currentConnection();
            if (!current) return;
            const token = res.d?.access_token || res.d?.accessToken || res.access_token || res.accessToken;
            const expiry = this.parseExpiresAt(res);
            if (!token || !expiry || Date.parse(expiry) <= Date.now()) throw new Error('Invalid token renewal response');
            this.updateConnectionToken(conn.id, token, expiry, res.d?.mdAccessToken ?? res.mdAccessToken ?? current.mdToken);
            if (isDevMode()) console.log(`[TradovateService] Token renewed for ${conn.name}`);
        } catch (err) {
            if (!currentConnection()) return;
            const status = (err as { status?: number } | null)?.status;
            if (status === 401 || status === 403) this.markConnectionExpired(conn.id);
            else this.scheduleRenewal(conn.id, true);
            if (isDevMode()) console.warn(`[TradovateService] Token renewal failed for ${conn.name}`, status ?? 'unknown');
        }
    }

    /**
     * Ensure the token for a connection is fresh before long-running work.
     * Renews immediately if the token is approaching expiry.
     */
    async ensureFreshToken(connectionId: string): Promise<void> {
        if (!this.hasConnectionOwner() || !this.access.canAct('connect')) return;
        const conn = this.connections().find(c => c.id === connectionId);
        if (!conn || !conn.token || !conn.tokenExpiresAt) return;

        const remaining = new Date(conn.tokenExpiresAt).getTime() - Date.now();
        if (remaining <= 0) {
            this.markConnectionExpired(connectionId);
            return;
        }
        if (remaining <= TOKEN_RENEWAL_LEAD_MS) {
            await this.renewToken(connectionId);
        }
    }

    private refreshConnectionsOnWake(): void {
        if (!this.hasConnectionOwner() || !this.access.canAct('connect')) return;
        for (const conn of this.connections()) void this.ensureFreshToken(conn.id);
    }

    /** Schedule renewals for all connections that have a valid token + expiry. */
    private scheduleAllRenewals(): void {
        for (const conn of this.connections()) {
            if (conn.token && conn.tokenExpiresAt) this.scheduleRenewal(conn.id);
        }
    }

    /**
     * Get config for active connection (for backward compatibility)
     */
    private getConfig(): any | null {
        const conn = this.activeConnection();
        return conn?.config || null;
    }

    /**
     * Get token for active connection (for backward compatibility)
     */
    private getToken(): string | null {
        const conn = this.activeConnection();
        return conn?.token || null;
    }

    private get isElectron(): boolean {
        return !!(typeof window !== 'undefined' && window.electronAPI?.isElectron);
    }

    /**
     * Route a Tradovate URL through the CORS proxy on web; pass it through
     * unchanged in Electron (which isn't bound by browser CORS). The proxy
     * forwards `https://<worker>/<host>/<path>` to `https://<host>/<path>`.
     */
    private proxify(url: string): string {
        if (this.isElectron) return url;
        const origin = this.preliveGateway ? PRELIVE_GATEWAY_URL : this.tradovateProxyOrigin;
        return `${origin}/${url.replace(/^https?:\/\//, '')}`;
    }

    private getBaseUrl(): string {
        const config = this.getConfig();
        return this.proxify(config?.environment === 'live' ? this.liveBaseUrl : this.demoBaseUrl);
    }

    private getRptUrl(): string {
        const config = this.getConfig();
        return this.proxify(config?.environment === 'live' ? this.liveRptUrl : this.demoRptUrl);
    }

    private getBaseUrlFor(conn: TradovateConnection): string {
        return this.proxify(conn.config.environment === 'live' ? this.liveBaseUrl : this.demoBaseUrl);
    }

    private getRptUrlFor(conn: TradovateConnection): string {
        return this.proxify(conn.config.environment === 'live' ? this.liveRptUrl : this.demoRptUrl);
    }

    private authGetFor<T>(conn: TradovateConnection, endpoint: string, params?: Record<string, string>,
        scope = this.captureBroker()): Observable<T> {
        const headers = new HttpHeaders({ 'Authorization': `Bearer ${conn.token}`, 'Accept': 'application/json' });
        return this.http.get<T>(`${this.getBaseUrlFor(conn)}${endpoint}`, { headers, params }).pipe(
            tap(() => this.userSession.assertCurrent(scope)),
            catchError(err => {
                const current = this.connections().find(c => c.id === conn.id);
                if (this.userSession.isCurrent(scope) && err?.status === 401 && current &&
                    this.sameBrokerCredential(conn, current)) this.markConnectionExpired(conn.id);
                return throwError(() => err);
            })
        );
    }

    /**
     * Get authenticated headers for API requests
     */
    private getAuthHeaders(): HttpHeaders {
        const token = this.getToken();
        return new HttpHeaders({
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json'
        });
    }

    /**
     * Ensure we have a valid token, throws if not connected
     */
    private requireToken(): string {
        this.access.assertAction('sync');
        const token = this.getToken();
        if (!token) {
            throw new Error('Tradovate not connected');
        }
        return token;
    }

    /**
     * Execute an authenticated GET request.
     * Intercepts 401 responses to mark the active connection as expired.
     */
    private authGet<T>(endpoint: string, params?: Record<string, string>): Observable<T> {
        const scope = this.captureBroker();
        try {
            this.requireToken();
        } catch (e) {
            return throwError(() => e);
        }

        return this.http.get<T>(`${this.getBaseUrl()}${endpoint}`, {
            headers: this.getAuthHeaders(),
            params
        }).pipe(
            tap(() => this.userSession.assertCurrent(scope)),
            catchError(err => {
                if (this.userSession.isCurrent(scope) && (err?.status === 401 || err?.error?.errorText?.toLowerCase().includes('expired'))) {
                    const connId = this.activeConnectionId();
                    if (connId) this.markConnectionExpired(connId);
                }
                return throwError(() => err);
            })
        );
    }

    // Exchange OAuth code for an access token (Live/Funded).
    // The exchange always goes through the tradovate-proxy Worker's /oauth/token
    // endpoint — even in Electron, which otherwise calls Tradovate directly —
    // because the Worker injects the OAuth client credentials from its secrets;
    // the client never sees or stores the client_secret.
    exchangeCodeForToken(code: string): Observable<any> {
        if (this.preliveGateway && !this.isElectron) {
            return throwError(() => new Error('Hosted Tradovate sign-in is not enabled. Sign in from Broker connections.'));
        }
        const scope = this.captureBroker();
        const config = this.getConfig();
        if (!config) return throwError(() => new Error('Tradovate configuration not found'));

        const body = {
            code,
            environment: config.environment === 'live' ? 'live' : 'demo',
            redirect_uri: window.location.origin + '/settings/tradovate/callback'
        };

        return this.http.post<TradovateAuthResponse>(`${this.tradovateProxyOrigin}/oauth/token`, body).pipe(
            tap(() => this.userSession.assertCurrent(scope)),
            map(res => {
                if (res.access_token) {
                    return res;
                } else if (res.errorText) {
                    throw new Error(res.errorText);
                } else {
                    throw new Error('No access token received');
                }
            })
        );
    }

    // Simple Login - Just username/password, no API credentials needed
    simpleLogin(username: string, password: string, connectionName: string, environment: 'demo' | 'live' = 'demo'): Observable<{ connectionId: string }> {
        const scope = this.captureBroker();
        const body = {
            locale: 'en',
            login: username,
            password: password
        };

        const authUrl = this.proxify(environment === 'live'
            ? 'https://tv-live.tradovateapi.com/authorize'
            : 'https://tv-demo.tradovateapi.com/authorize');

        const headers = new HttpHeaders({
            'Content-Type': 'application/json',
            'Accept': 'application/json'
        });

        return this.http.post<TradovateAuthResponse>(authUrl, body, { headers }).pipe(
            tap(() => this.userSession.assertCurrent(scope)),
            map(res => {
                const accessToken = res.d?.access_token || res.d?.accessToken || res.access_token || res.accessToken;

                if (accessToken) {
                    const connectionId = this.addConnection(
                        connectionName,
                        accessToken,
                        { authMode: 'direct', environment, username },
                        this.parseExpiresAt(res),
                        res.d?.mdAccessToken ?? res.mdAccessToken
                    );
                    return { connectionId };
                } else if (res.errorText) {
                    throw new Error(res.errorText);
                } else {
                    throw new Error('Login failed: No access token received.');
                }
            }),
            catchError(err => {
                const errorMsg = err.error?.errorText || err.message || 'Login failed. Please check your credentials.';
                return throwError(() => new Error(errorMsg));
            })
        );
    }


    getAccounts(): Observable<TradovateAccount[]> {
        const cached = this.accounts();
        if (cached.length > 0) {
            return of(cached);
        }
        return this.authGet<TradovateAccount[]>('/account/list').pipe(
            tap(accounts => this.accountCache.set(accounts))
        );
    }

    getContract(contractId: number): Observable<any> {
        return this.authGet<any>('/contract/item', { id: contractId.toString() }).pipe(
            catchError(err => {
                console.error('Error fetching contract:', err);
                return throwError(() => err);
            })
        );
    }

    /** Resolve a contract label using the connection that produced a live event. */
    getContractForConnection(connectionId: string, contractId: number): Observable<{ id: number; name: string }> {
        const connection = this.connections().find(item => item.id === connectionId);
        if (!connection) return throwError(() => new Error('Broker connection is unavailable.'));
        return this.authGetFor<{ id: number; name: string }>(connection, '/contract/item', {
            id: contractId.toString(),
        });
    }

    getCashBalances(): Observable<TradovateCashBalance[]> {
        return this.authGet<TradovateCashBalance[]>('/cashBalance/list');
    }

    /** Broker metadata only; do not guess contract multipliers from a symbol prefix. */
    async getLiveInstrument(connectionId: string, contractId: number): Promise<{ valuePerPoint: number; currency: string }> {
        const connection = this.connections().find(item => item.id === connectionId);
        if (!connection) throw new Error('Broker connection is unavailable.');
        const get = <T>(endpoint: string, id: number) => {
            if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid broker metadata.');
            return firstValueFrom(this.authGetFor<T>(connection, endpoint, { id: String(id) }));
        };
        const contract = await get<{ contractMaturityId: number }>('/contract/item', contractId);
        const maturity = await get<{ productId: number }>('/contractMaturity/item', contract.contractMaturityId);
        const product = await get<{ valuePerPoint: number; currencyId: number }>('/product/item', maturity.productId);
        const currency = await get<{ name: string }>('/currency/item', product.currencyId);
        return { valuePerPoint: product.valuePerPoint, currency: currency.name };
    }

    getAccountsForConnection(conn: TradovateConnection): Observable<TradovateAccount[]> {
        return this.readBrokerSnapshot(this.accountReads, conn, '/account/list', accounts => {
            const recorded = this.tradingAccounts.recordAccounts(conn.id, accounts);
            this.updateConnectionAccounts(conn.id, recorded);
            return recorded;
        });
    }

    getCashBalancesForConnection(conn: TradovateConnection): Observable<TradovateCashBalance[]> {
        return this.readBrokerSnapshot(this.balanceReads, conn, '/cashBalance/list', balances => {
            this.tradingAccounts.recordBalances(conn.id, balances);
            return balances;
        });
    }

    /** Share an active read (and its persistence) without caching broker snapshots. */
    private readBrokerSnapshot<T>(reads: Map<string, BrokerSnapshotRead<T>>, conn: TradovateConnection,
        path: string, record: (result: T) => T): Observable<T> {
        const scope = this.captureBroker();
        return defer(() => {
            this.userSession.assertCurrent(scope);
            this.access.assertAction('connect');
            const current = reads.get(conn.id);
            if (current && this.userSession.isCurrent(current.scope) &&
                current.token === conn.token && current.environment === conn.config.environment) {
                return current.response;
            }

            const forget = () => { if (reads.get(conn.id) === read) reads.delete(conn.id); };
            const read: BrokerSnapshotRead<T> = {
                scope, token: conn.token, environment: conn.config.environment,
                response: defer(() => this.authGetFor<T>(conn, path, undefined, scope)).pipe(
                    map(result => {
                        if (reads.get(conn.id) !== read) throw new Error('The broker connection changed. Please try again.');
                        return record(result);
                    }),
                    tap({ error: forget, complete: forget }),
                    finalize(forget),
                    share(),
                ),
            };
            reads.set(conn.id, read);
            return read.response;
        });
    }

    // Account selection management (per-connection)
    getSelectedAccountIds(): number[] {
        const activeConn = this.activeConnection();
        if (!activeConn) return [];

        // Return selected accounts for active connection, or empty array if none selected
        return activeConn.selectedAccountIds || [];
    }

    setSelectedAccountIds(accountIds: number[]): void {
        const activeConnId = this.activeConnectionId();
        if (!activeConnId) return;

        // Update selected accounts for active connection
        this.allConnections.update(conns =>
            conns.map(c => c.id === activeConnId ? { ...c, selectedAccountIds: accountIds } : c)
        );
        this.saveConnections();
    }

    // Check if any accounts are selected, if not, select all by default
    initializeAccountSelection(accounts: TradovateAccount[]): void {
        const selected = this.getSelectedAccountIds();
        if (selected.length === 0 && accounts.length > 0) {
            // Default: select all accounts
            this.setSelectedAccountIds(accounts.map(a => a.id));
        }
    }

    getMarketData(symbol: string, timeframe: string = '15min', barsCount: number = 100): Promise<any> {
        this.access.assertAction('sync');
        const token = this.getToken();
        const wsUrl = 'wss://md.tradovateapi.com/v1/websocket';

        if (isDevMode()) { console.log(`[TradovateWS] Connecting to ${wsUrl} (Raw) for ${symbol} (${timeframe}, ${barsCount} bars)...`); }

        return new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl);
            let messageId = 1;
            let authorized = false;

            const timeout = setTimeout(() => {
                ws.close();
                reject(new Error('Market data request timed out (WebSocket). This is often due to Tradovate accounts lacking a CME Real-Time Market Data subscription.'));
            }, 10000);

            ws.onopen = () => {
                if (isDevMode()) { console.log('[TradovateWS] Connection opened. Authorizing (Raw)...'); }
                ws.send(`authorize\n${messageId++}\n\n${token}`);
            };

            ws.onmessage = (event) => {
                const msg = event.data;
                if (isDevMode()) { console.log(`[TradovateWS] Frame received: ${msg.substring(0, 100)}`); }

                if (msg === 'o' || msg === 'h' || msg.startsWith('c')) return;

                if (msg.startsWith('a')) {
                    try {
                        const data = JSON.parse(msg.substring(1));
                        data.forEach((item: any) => {
                            // Check for Auth success
                            if (!authorized && item.s === 200) {
                                authorized = true;
                                if (isDevMode()) { console.log('[TradovateWS] Authorized. Requesting chart...'); }
                                // Map timeframe to Tradovate chart description
                                const chartDesc = this.getChartDescription(timeframe, barsCount);

                                const chartRequest = {
                                    symbol: symbol,
                                    chartDescription: chartDesc,
                                    timeRange: {
                                        asFarAsTimestamp: new Date().toISOString()
                                    }
                                };
                                ws.send(`md/getchart\n${messageId++}\n\n${JSON.stringify(chartRequest)}`);
                            }
                            // Check for Chart success
                            else if (item.s === 200 && item.d && item.d.bars) {
                                if (isDevMode()) { console.log(`[TradovateWS] Received ${item.d.bars.length} bars.`); }
                                clearTimeout(timeout);
                                const bars = item.d.bars.map((b: any) => ({
                                    timestamp: b.timestamp,
                                    open: b.open,
                                    high: b.high,
                                    low: b.low,
                                    close: b.close,
                                    volume: (b.upVolume || 0) + (b.downVolume || 0)
                                }));
                                ws.close();
                                resolve(bars);
                            }
                            // Check for specific Errors
                            else if (item.s && item.s >= 400) {
                                if (isDevMode()) { console.warn('[TradovateWS] Error frame received:', item); }
                                clearTimeout(timeout);
                                ws.close();
                                reject(new Error(`Tradovate MD Error ${item.s}: ${item.d?.errorText || 'Unknown. Possibly missing MD subscription.'}`));
                            }
                        });
                    } catch (e) {
                        console.error('[TradovateWS] Parse Error', e);
                    }
                }
            };

            ws.onerror = (err) => {
                console.error('[TradovateWS] WebSocket Error', err);
                clearTimeout(timeout);
                reject(new Error('WebSocket connection failed.'));
            };
        });
    }

    /**
     * Format date as MM/DD/YYYY for Tradovate Reports API
     */
    private formatDateForReport(d: Date): string {
        const pad = (n: number) => n.toString().padStart(2, '0');
        return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
    }

    /**
     * Parse response data from the Reports API into fills.
     * The API returns HTML (not raw CSV/JSON) even when representationType='csv' is requested.
     * Detects HTML and routes to the appropriate parser.
     */
    private parseReportCsvResponse(raw: string, accountId: number): any[] {
        if (!raw?.trim()) throw new Error('Empty broker report response. Sync was not completed.');
        const trimmed = raw.trim();
        if (trimmed.startsWith('<') || trimmed.toLowerCase().includes('<table')) {
            return this.parseReportHtml(trimmed, accountId);
        }
        return this.parseFillsCsv(raw, accountId);
    }

    /**
     * Parse an HTML table response from the Reports API.
     * Uses DOMParser (available in browser/Electron) to extract rows.
     */
    private parseReportHtml(html: string, accountId: number): any[] {
        try {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const table = doc.querySelector('table');
            if (!table) {
                if (isDevMode()) { console.warn('[TradovateService] HTML response contained no <table> element. Raw:', html.slice(0, 300)); }
                throw new Error('Unrecognized broker report: no table found.');
            }

            // Build header → column-index map (case-insensitive)
            const headerRow = table.querySelector('thead tr, tr');
            if (!headerRow) throw new Error('Broker report headers are missing.');
            const headers = Array.from(headerRow.querySelectorAll('th, td'))
                .map(el => el.textContent?.trim().toLowerCase() ?? '');

            // col() returns the index of the FIRST header that contains any of the given strings.
            // List more-specific terms first to avoid matching the wrong column.
            // e.g. 'avg fill price' must come before 'price' to avoid matching 'limit price'.
            const col = (names: string[]) => {
                for (const name of names) {
                    const idx = headers.findIndex(h => h.includes(name));
                    if (idx !== -1) return idx;
                }
                return -1;
            };

            const idxId        = col(['order id', 'fill id', 'fillid']);
            const idxSymbol    = col(['contract', 'symbol']);
            const idxAction    = col(['b/s', 'side', 'action', 'buy/sell']);
            const idxFilledQty = col(['filled qty', 'fill qty', 'qty', 'quantity']);
            const idxPrice     = col(['avg fill price', 'fill price', 'price']);
            const idxFillTime  = col(['fill time', 'timestamp', 'date']);
            const idxStatus    = col(['status']);
            const idxAccount   = col(['account']);
            if ([idxId, idxSymbol, idxAction, idxFilledQty, idxPrice, idxFillTime].some(i => i < 0)) {
                throw new Error('Unrecognized broker fill report columns.');
            }

            if (isDevMode()) { console.log('[TradovateService] Report columns:', headers); }

            const val = (cells: NodeListOf<Element>, idx: number) =>
                idx >= 0 ? cells[idx]?.textContent?.trim() ?? '' : '';

            const fills: any[] = [];
            const rows = table.querySelectorAll('tbody tr, tr');
            rows.forEach((row, rowIdx) => {
                if (rowIdx === 0 && row === headerRow) return; // skip header row
                const cells = row.querySelectorAll('td, th');
                if (cells.length === 0) return;

                // Skip header rows
                if (cells[0].tagName.toLowerCase() === 'th') return;

                // Skip unfilled/canceled orders — only process rows that were actually filled
                const status = val(cells, idxStatus).toLowerCase();
                if (status && !status.includes('filled')) return;

                const filledQtyStr = val(cells, idxFilledQty);
                if (!filledQtyStr) return; // no fill quantity = not filled

                const idStr = val(cells, idxId);
                if (!idStr) return;

                let timestamp = val(cells, idxFillTime);
                if (timestamp && !timestamp.includes('T')) {
                    try { timestamp = new Date(timestamp).toISOString(); } catch { /* keep as-is */ }
                }

                const actionRaw = val(cells, idxAction).toLowerCase();
                fills.push({
                    id: idStr,
                    symbol: val(cells, idxSymbol),
                    action: (actionRaw.includes('buy') || actionRaw === 'b' ? 'Buy' : 'Sell') as 'Buy' | 'Sell',
                    qty: parseFloat(filledQtyStr) || 0,
                    price: parseFloat(val(cells, idxPrice)) || 0,
                    timestamp,
                    accountId,
                    accountName: idxAccount >= 0 ? val(cells, idxAccount) : undefined
                });
            });

            if (isDevMode()) { console.log(`[TradovateService] HTML parser extracted ${fills.length} fills from report table`); }
            return fills;
        } catch (err) {
            console.error('[TradovateService] HTML report parsing failed:', err);
            throw err;
        }
    }

    /**
     * Handle p-ticket long-polling for Tradovate Reports API
     */
    private pollWithPTicket(
        url: string,
        body: any,
        ticket: string,
        waitMs: number,
        accountId: number,
        attempt: number = 1
    ): Observable<any[]> {
        if (attempt > 30) {
            if (isDevMode()) { console.warn('[TradovateService] p-ticket polling exceeded 30 attempts'); }
            return throwError(() => new Error('Tradovate report timed out; sync was not completed.'));
        }

        if (isDevMode()) { console.log(`[TradovateService] p-ticket poll #${attempt}, waiting ${waitMs / 1000}s...`); }

        const headers = this.getAuthHeaders()
            .set('Content-Type', 'application/json')
            .set('p-ticket', ticket);

        return timer(waitMs).pipe(
            switchMap(() => this.http.post(url, body, { headers, responseType: 'text' })),
            map((raw: string) => {
                try { return JSON.parse(raw); } catch { return { data: raw }; }
            }),
            switchMap((res: any) => {
                if (res.data && typeof res.data === 'string') {
                    const fills = this.parseReportCsvResponse(res.data, accountId);
                    if (isDevMode()) { console.log(`[TradovateService] Parsed ${fills.length} fills after ${attempt} poll(s)`); }
                    return of(fills);
                }
                if (res['p-ticket']) {
                    const msg: string = res['p-message'] || '';
                    if (msg.toLowerCase().includes('rate limit') || msg.toLowerCase().includes('limit exceeded')) {
                        if (isDevMode()) { console.warn(`[TradovateService] Rate limited by Tradovate: ${msg}`); }
                        return throwError(() => new Error(`Tradovate rate limit exceeded. Please wait before syncing again.`));
                    }
                    const nextWait = Math.max((res['p-time'] || 2) * 1000, 2000);
                    return this.pollWithPTicket(url, body, res['p-ticket'], nextWait, accountId, attempt + 1);
                }
                if (res.errorText) {
                    if (isDevMode()) { console.warn(`[TradovateService] p-ticket error: ${res.errorText}`); }
                    return throwError(() => new Error('Tradovate rejected the report request.'));
                }
                if (isDevMode()) { console.warn('[TradovateService] Unexpected p-ticket response:', res); }
                return throwError(() => new Error('Unexpected Tradovate report response.'));
            }),
            catchError(err => {
                console.error(`[TradovateService] p-ticket poll #${attempt} error:`, err);
                return throwError(() => err);
            })
        );
    }

    /**
     * Get historical fills using the Tradovate Reports API.
     * /fill/list only returns current-day data.
     * The Reports API is the official way to fetch historical fills.
     */
    getHistoricalReportsAPI(startDate: Date, endDate?: Date, accountName?: string): Observable<any[]> {
        try {
            this.requireToken();
        } catch (e) {
            return throwError(() => e);
        }

        const end = endDate || new Date();
        const url = `${this.getRptUrl()}/reports/requestreport`;
        const timezone = -new Date().getTimezoneOffset(); // e.g. -300 for EST

        const params: any[] = [
            { name: 'startDate', value: this.formatDateForReport(startDate) },
            { name: 'endDate',   value: this.formatDateForReport(end) },
            { name: 'startTime', value: '00:00:00' },
            { name: 'endTime',   value: '23:59:59' },
        ];
        if (accountName) {
            params.push({ name: 'account', value: accountName });
        }

        const body: any = {
            name: 'Orders',
            timezone,
            params,
            representationType: 'html'
        };

        if (isDevMode()) { console.log(`[TradovateService] Requesting Fills report: ${startDate.toISOString()} → ${end.toISOString()}${accountName ? ` (${accountName})` : ''}`); }

        const headers = this.getAuthHeaders().set('Content-Type', 'application/json');

        return this.http.post(url, body, { headers, responseType: 'text' }).pipe(
            tap((raw: string) => { if (isDevMode()) { console.log(`[TradovateService] Raw report response (${accountName}):`, raw.slice(0, 500)); } }),
            map((raw: string) => {
                try {
                    return JSON.parse(raw);
                } catch {
                    // Inline HTML/CSV response — wrap so handleReportResponse can process it
                    return { data: raw };
                }
            }),
            switchMap((res: any) => this.handleReportResponse(res, url, body, 0)),
            catchError(err => {
                console.error(`[TradovateService] Reports API error for account ${accountName}:`, err);
                if (err?.status === 401 || err?.error?.errorText?.toLowerCase().includes('expired')) {
                    const connId = this.activeConnectionId();
                    if (connId) this.markConnectionExpired(connId);
                }
                return this.handleReportError(err);
            })
        );
    }

    /**
     * Handle the various response types from the Reports API
     */
    private handleReportResponse(res: any, url: string, body: any, accountId: number): Observable<any[]> {
        // Inline CSV data
        if (res.data && typeof res.data === 'string') {
            const fills = this.parseReportCsvResponse(res.data, accountId);
            if (isDevMode()) { console.log(`[TradovateService] Parsed ${fills.length} fills from inline CSV`); }
            return of(fills);
        }

        // Report ID for polling
        const reportId = res.reportId || res.id;
        if (reportId) {
            if (isDevMode()) { console.log(`[TradovateService] Report queued (ID: ${reportId}). Polling...`); }
            return this.pollReportStatus(reportId).pipe(
                filter((pollRes: any) => typeof pollRes === 'string' && pollRes.length > 0),
                map((csv: string) => this.parseReportCsvResponse(csv, accountId))
            );
        }

        // P-ticket long-polling
        const pTicket = res['p-ticket'];
        if (pTicket) {
            const waitMs = Math.max((res['p-time'] || 2) * 1000, 2000);
            return this.pollWithPTicket(url, body, pTicket, waitMs, accountId);
        }

        // Error response — flag auth errors so callers can bail out immediately
        if (res.errorText) {
            const msg = res.errorText as string;
            const isAuth = msg.toLowerCase().includes('expired') || msg.toLowerCase().includes('unauthorized');
            const err = new Error(`Report API: ${msg}`);
            if (isAuth) {
                const connId = this.activeConnectionId();
                if (connId) this.markConnectionExpired(connId);
                (err as any).isAuthError = true;
            }
            return throwError(() => err);
        }

        if (isDevMode()) { console.warn('[TradovateService] Unexpected response format:', res); }
        return throwError(() => new Error('Unexpected Tradovate report response.'));
    }

    /**
     * Returns true for 401 / expired-token errors — these should stop sync immediately,
     * not trigger per-chunk fallback calls.
     */
    private isAuthError(err: any): boolean {
        if (err?.isAuthError) return true;
        if (err?.status === 401) return true;
        const msg = (err?.error?.errorText || err?.message || '').toLowerCase();
        return msg.includes('expired') || msg.includes('unauthorized') || msg.includes('not authenticated');
    }

    /**
     * Handle errors in report fetching.
     * Auth errors (expired token) are re-thrown immediately — no fallback — so the
     * caller can bail out of remaining chunks rather than hammering the API.
     * A current-day-only fallback cannot satisfy a historical import.
     */
    private handleReportError(err: any, _accountId?: number): Observable<any[]> {
        if (this.isAuthError(err)) {
            if (isDevMode()) { console.warn('[TradovateService] Auth error in Reports API — skipping fallback, token expired.'); }
            return throwError(() => err);
        }

        return throwError(() => err instanceof Error ? err : new Error('Historical report failed. Please retry; your saved trades are unchanged.'));
    }

    private pollReportStatus(reportId: number): Observable<any> {
        try {
            this.requireToken();
        } catch (e) {
            return throwError(() => e);
        }

        const MAX_POLLS = 60; // 1s initial + 60 × 2s = ~2 min max
        let pollCount = 0;

        return timer(1000, 2000).pipe(
            mergeMap(() => {
                if (++pollCount > MAX_POLLS) {
                    return throwError(() => new Error(`Report ${reportId} polling timed out after ${MAX_POLLS} attempts`));
                }
                return this.http.get<any>(
                    `${this.getRptUrl()}/reports/pollreportstatus?reportId=${reportId}`,
                    { headers: this.getAuthHeaders() }
                );
            }),
            tap(status => { if (isDevMode()) { console.log(`[TradovateService] Report ${reportId} status:`, status); } }),
            takeWhile(status => status.status !== 'Complete', true),
            switchMap(status => {
                if (status.status === 'Complete') return this.downloadReport(reportId);
                if (status.status === 'Failed') return throwError(() => new Error('Report failed'));
                return of(null);
            })
        );
    }

    private downloadReport(reportId: number): Observable<string> {
        try {
            this.requireToken();
        } catch (e) {
            return throwError(() => e);
        }

        return this.http.get(`${this.getRptUrl()}/reports/downloadreport?reportId=${reportId}`, {
            headers: this.getAuthHeaders(),
            responseType: 'text'
        });
    }

    /**
     * Split a date range into chunks of maxMonths each.
     * Tradovate Reports API rejects ranges that are "Too long".
     */
    private chunkDateRange(start: Date, end: Date, maxMonths: number = 3): { start: Date; end: Date }[] {
        const chunks: { start: Date; end: Date }[] = [];
        let chunkStart = new Date(start);

        while (chunkStart < end) {
            const chunkEnd = new Date(chunkStart);
            chunkEnd.setMonth(chunkEnd.getMonth() + maxMonths);
            if (chunkEnd > end) chunkEnd.setTime(end.getTime());

            chunks.push({ start: new Date(chunkStart), end: new Date(chunkEnd) });
            chunkStart = new Date(chunkEnd);
        }

        return chunks;
    }

    /**
     * Normalize raw fill data to TradovateFill interface.
     * Tradovate /fill/list returns: id, orderId, contractId, timestamp, tradeDate, action, qty, price, active, finallyPaired
     */
    private normalizeFill(f: any, accountId: number): TradovateFill {
        // Resolve timestamp: prefer ISO string, fall back to tradeDate object
        let timestamp = f.timestamp || f.time;
        if (!timestamp && f.tradeDate) {
            const td = f.tradeDate;
            timestamp = `${td.year}-${String(td.month).padStart(2, '0')}-${String(td.day).padStart(2, '0')}T00:00:00.000Z`;
        }

        return {
            id: f.id || f.fillId || `fill-${Math.random()}`,
            symbol: f.contract || f.symbol || '',
            action: ((f.action || f.side || '').toLowerCase().includes('buy') ? 'Buy' : 'Sell') as 'Buy' | 'Sell',
            qty: f.qty || f.quantity || 0,
            price: f.price || 0,
            timestamp,
            orderId: f.orderId,
            contractId: f.contractId,
            accountId: f.accountId || accountId
        };
    }

    /**
     * Get all fills via the Reports API for the full date range.
     * Account IDs are resolved from the "Account" column in the HTML response.
     */
    getAllFills(startDate: Date | null, endDate?: Date): Observable<TradovateFill[]> {
        try {
            this.requireToken();
        } catch (e) {
            return throwError(() => e);
        }

        const end = endDate || new Date();
        if (isDevMode()) { console.log(`[TradovateService] getAllFills: ${startDate?.toISOString() ?? 'account start'} → ${end.toISOString()}`); }

        return this.getAccounts().pipe(
            switchMap(accounts => {
                if (accounts.length === 0) return of([] as TradovateFill[]);

                const effectiveStart = startDate ?? accounts.reduce<Date>((earliest, a) => {
                    if (!a.timestamp) return earliest;
                    const ts = new Date(a.timestamp);
                    return ts < earliest ? ts : earliest;
                }, new Date());

                const chunks = this.chunkDateRange(effectiveStart, end, 1);
                if (isDevMode()) { console.log(`[TradovateService] ${chunks.length} chunk(s) × ${accounts.length} account(s) via Reports API`); }

                const requests: Observable<TradovateFill[]>[] = [];
                for (const account of accounts) {
                    for (const chunk of chunks) {
                        requests.push(
                            this.getHistoricalReportsAPI(chunk.start, chunk.end, account.name).pipe(
                                map(rawFills => {
                                    if (isDevMode()) { console.log(`[TradovateService] Got ${rawFills.length} fills for ${account.name}`); }
                                    return rawFills.map(f => this.normalizeFill(f, account.id));
                                }),
                                catchError(err => {
                                    if (this.isAuthError(err)) return throwError(() => err);
                                    console.error(`[TradovateService] Failed for account ${account.name}:`, err);
                                    return of([] as TradovateFill[]);
                                })
                            )
                        );
                    }
                }

                return from(requests).pipe(
                    concatMap(req$ => req$),
                    reduce((all, chunk) => [...all, ...chunk], [] as TradovateFill[])
                );
            }),
            catchError(err => {
                if (this.isAuthError(err)) return throwError(() => err);
                if (isDevMode()) { console.warn('[TradovateService] Reports API failed:', err); }
                return of([] as TradovateFill[]);
            })
        );
    }

    /**
     * Parse a P&L string from the Performance report.
     * "$(38.00)" → -38  |  "$106.00" → 106  |  "$1,054.00" → 1054
     */
    private parsePerformancePnl(raw: string): number {
        const isNegative = raw.includes('(');
        const value = parseFloat(raw.replace(/[$(),\s]/g, '')) || 0;
        return isNegative ? -value : value;
    }

    /**
     * Parse the "Trades" table from a Performance report HTML response.
     * Each row is a completed, already-matched trade.
     */
    private parsePerformanceTrades(html: string, accountId: number, accountName: string): any[] {
        try {
            const doc = new DOMParser().parseFromString(html, 'text/html');

            // Find the .performance-chart section whose <h5> says "Trades"
            let tradesTable: Element | null = null;
            doc.querySelectorAll('.performance-chart').forEach(chart => {
                if (chart.querySelector('h5')?.textContent?.trim() === 'Trades') {
                    tradesTable = chart.querySelector('table');
                }
            });

            if (!tradesTable) {
                if (isDevMode()) { console.warn('[TradovateService] Performance report: no Trades table found'); }
                throw new Error('Unrecognized Performance report: no Trades table found.');
            }

            const trades: any[] = [];
            (tradesTable as Element).querySelectorAll('tbody tr').forEach((row) => {
                const cells = row.querySelectorAll('td');
                if (!cells.length) return; // Header-only tables are valid empty results.
                if (cells.length < 8) throw new Error('Incomplete Performance report row.');

                const symbol      = cells[0].textContent?.trim() ?? '';
                const quantity    = parseFloat(cells[1].textContent?.trim() ?? '0') || 0;
                const buyPrice    = parseFloat(cells[2].textContent?.trim() ?? '0') || 0;
                const buyTimeStr  = cells[3].textContent?.trim() ?? '';
                // cells[4] = Duration — skip
                const sellTimeStr = cells[5].textContent?.trim() ?? '';
                const sellPrice   = parseFloat(cells[6].textContent?.trim() ?? '0') || 0;
                const pnl         = this.parsePerformancePnl(cells[7].textContent?.trim() ?? '');
                // cells[8] = Commission/fees (present in Flex.html Performance report)
                const fees        = cells.length > 8
                    ? Math.abs(this.parsePerformancePnl(cells[8].textContent?.trim() ?? ''))
                    : undefined;

                if (!symbol || !quantity || !buyTimeStr || !sellTimeStr) throw new Error('Invalid Performance report row.');

                const buyTime  = new Date(buyTimeStr);
                const sellTime = new Date(sellTimeStr);

                if (isNaN(buyTime.getTime()) || isNaN(sellTime.getTime())) throw new Error('Invalid date in Performance report.');

                // If sell happened before buy → SHORT (sold to enter, bought to cover)
                const isShort    = sellTime < buyTime;
                const entryDate  = (isShort ? sellTime : buyTime).toISOString();
                const exitDate   = (isShort ? buyTime  : sellTime).toISOString();
                const entryPrice = isShort ? sellPrice : buyPrice;
                const exitPrice  = isShort ? buyPrice  : sellPrice;
                const pnlPercent = entryPrice
                    ? ((isShort ? entryPrice - exitPrice : exitPrice - entryPrice) / entryPrice) * 100
                    : 0;

                trades.push({
                    symbol,
                    assetType: 'futures',
                    direction: isShort ? 'short' : 'long',
                    quantity,
                    entryDate,
                    exitDate,
                    entryPrice,
                    exitPrice,
                    pnl,
                    pnlPercent,
                    fees,
                    status: 'closed',
                    accountId: String(accountId),
                    accountName,
                    // The HTML Trades table carries no fill IDs, so disambiguate trades that
                    // share symbol + entry/exit times with a price+pnl composite (see the CSV
                    // parser, which keys on the more-stable fill IDs when available).
                    externalId: `tradovate_perf_${accountId}_${symbol}_${entryDate}_${exitDate}_${entryPrice}_${exitPrice}_${pnl}`
                });
            });

            if (isDevMode()) { console.log(`[TradovateService] Performance parser extracted ${trades.length} trades`); }
            return trades;
        } catch (err) {
            console.error('[TradovateService] Performance report parsing failed:', err);
            throw err;
        }
    }

    /**
     * Request a Performance report for one account/chunk and return parsed trades.
     * Handles p-ticket long-polling (up to 30 attempts).
     */
    getPerformanceTrades(
        startDate: Date,
        endDate: Date,
        accountName?: string,
        accountId?: number,
        attempt: number = 0,
        pTicket?: string,
        conn?: TradovateConnection,
        confirmingEmptyReport: boolean = false
    ): Observable<any[]> {
        const scope = this.captureBroker();
        if (conn) {
            // Per-connection auth path
        } else {
            try { this.requireToken(); } catch (e) { return throwError(() => e); }
        }

        const requestConnection = conn ?? this.activeConnection();
        const token = conn ? conn.token : this.getToken()!;
        const rptUrl = conn ? this.getRptUrlFor(conn) : this.getRptUrl();
        const url = `${rptUrl}/reports/requestreport`;
        const timezone = -new Date().getTimezoneOffset();
        const params: { name: string; value: string }[] = [
            { name: 'startDate', value: this.formatDateForReport(startDate) },
            { name: 'endDate',   value: this.formatDateForReport(endDate) },
            { name: 'startTime', value: '00:00:00' },
            { name: 'endTime',   value: '23:59:59' },
        ];
        if (accountName) params.push({ name: 'account', value: accountName });
        const body = {
            name: 'Performance',
            // Trying CSV: if Tradovate honors it we get clean columnar data instead of
            // DOM-walking Flex.html. If it ignores csv and returns HTML, the response
            // handler below detects that and falls back to the HTML parser — no breakage.
            representationType: 'csv',
            template: 'Flex.html',
            timezone,
            params
        };

        let headers = new HttpHeaders({ 'Authorization': `Bearer ${token}`, 'Accept': 'application/json', 'Content-Type': 'application/json' });
        if (pTicket) headers = headers.set('p-ticket', pTicket);

        const waitMs = pTicket ? 2000 : 0;

        return timer(waitMs).pipe(
            tap(() => this.userSession.assertCurrent(scope)),
            switchMap(() => this.http.post(url, body, { headers, responseType: 'text' })),
            tap(() => this.userSession.assertCurrent(scope)),
            map((raw: string) => {
                try { return JSON.parse(raw); } catch { return { data: raw }; }
            }),
            switchMap((res: any): Observable<any[]> => {
                if (typeof res.data === 'string') {
                    const raw = res.data;
                    // Tradovate returns a successful blank report for brand-new
                    // accounts with no completed trades. Confirm it with a second,
                    // independent request before accepting [] so a single truncated
                    // response cannot advance the historical-sync watermark.
                    if (!raw.trim()) {
                        if (confirmingEmptyReport) {
                            if (isDevMode()) {
                                console.info(`[TradovateService] Confirmed no Performance trades for ${accountName ?? 'account'}`);
                            }
                            return of([]);
                        }
                        if (isDevMode()) {
                            console.info(`[TradovateService] Blank Performance report for ${accountName ?? 'account'}; confirming...`);
                        }
                        return this.getPerformanceTrades(
                            startDate,
                            endDate,
                            accountName,
                            accountId,
                            0,
                            undefined,
                            conn,
                            true
                        );
                    }
                    const looksHtml = raw.trim().startsWith('<') || raw.toLowerCase().includes('<table') || raw.includes('performance-chart');
                    if (looksHtml) {
                        // Fallback: Tradovate ignored csv and rendered the HTML template.
                        return of(this.parsePerformanceTrades(raw, accountId ?? 0, accountName ?? ''));
                    }
                    return of(parsePerformanceCsv(raw, accountId ?? 0, accountName ?? ''));
                }
                if (res['p-ticket']) {
                    if (attempt >= 30) {
                        if (isDevMode()) { console.warn('[TradovateService] Performance report polling timed out'); }
                        return throwError(() => new Error('Tradovate report timed out; sync was not completed.'));
                    }
                    const msg: string = res['p-message'] || '';
                    if (msg.toLowerCase().includes('rate limit')) {
                        return throwError(() => new Error('Tradovate rate limit exceeded'));
                    }
                    const nextWait = Math.max((res['p-time'] || 2) * 1000, 2000);
                    if (isDevMode()) { console.log(`[TradovateService] Performance p-ticket poll #${attempt + 1}, waiting ${nextWait / 1000}s...`); }
                    return timer(nextWait).pipe(
                        switchMap(() => this.getPerformanceTrades(
                            startDate,
                            endDate,
                            accountName,
                            accountId,
                            attempt + 1,
                            res['p-ticket'],
                            conn,
                            confirmingEmptyReport
                        ))
                    );
                }
                if (res.errorText) {
                    const err = new Error(`Performance Report API: ${res.errorText}`);
                    if (this.isAuthError({ message: res.errorText })) {
                        const current = this.connections().find(c => c.id === requestConnection?.id);
                        if (requestConnection && current && this.sameBrokerCredential(requestConnection, current)) {
                            this.markConnectionExpired(current.id);
                        }
                        (err as any).isAuthError = true;
                    }
                    return throwError(() => err);
                }
                if (isDevMode()) { console.warn('[TradovateService] Unexpected Performance report response:', res); }
                return throwError(() => new Error('Unexpected Tradovate report response; sync was not completed.'));
            }),
            catchError(err => {
                if (this.isAuthError(err)) return throwError(() => err);
                console.error(`[TradovateService] Performance report error for ${accountName}:`, err);
                return throwError(() => err);
            })
        );
    }

    /**
     * Get all pre-matched trades from the Performance report for all accounts and the full date range.
     */
    getAllTrades(startDate: Date | null, endDate?: Date): Observable<any[]> {
        // Retain the strict aggregate API for callers that cannot represent partial success.
        return this.getAccountTradeReports(startDate, endDate).pipe(map(reports => {
            const failed = reports.find(report => report.error);
            if (failed) throw new Error(`${failed.accountName}: ${failed.error}`);
            return reports.flatMap(report => report.trades);
        }));
    }

    /** Collect each account independently so one invalid/unavailable report cannot
     * cancel another account. SyncService decides which checkpoints may advance. */
    getAccountTradeReports(startDate: Date | null, endDate?: Date, targets?: readonly BrokerAccountRequest[]): Observable<TradovateAccountReport[]> {
        const scope = this.captureBroker();
        const end = endDate || new Date();
        const conns = this.connections();
        if (conns.length === 0) return of([]);

        const selected = targets ? new Set(targets.map(brokerAccountKey)) : null;
        const renewals = new Map<string, Promise<void>>();
        const requests = conns.flatMap(conn => conn.accounts.filter(a => a.active !== false
            && (!selected || selected.has(brokerAccountKey({ connectionId: conn.id, accountId: a.id })))).map(account => {
            const identity = { connectionId: conn.id, accountId: account.id, accountName: account.name };
            const request = targets?.find(t => brokerAccountKey(t) === brokerAccountKey(identity));
            const requestedStart = request?.fromDate !== undefined ? request.fromDate : startDate;
            const requestedEnd = request?.toDate ?? end;
            const accountStart = account.timestamp ? new Date(account.timestamp) : null;
            const start = accountStart && Number.isFinite(accountStart.getTime()) && (!requestedStart || accountStart > requestedStart)
                ? accountStart
                : (requestedStart ?? new Date('2020-01-01T00:00:00Z'));
            return defer(() => {
                // One renewal per selected connection; a failed/hung renewal is
                // scoped to its accounts, never a barrier for healthy brokers.
                if (!renewals.has(conn.id)) renewals.set(conn.id, this.ensureFreshToken(conn.id));
                return from(renewals.get(conn.id)!);
            }).pipe(
                switchMap(() => {
                    this.userSession.assertCurrent(scope);
                    const current = this.connections().find(c => c.id === conn.id);
                    if (!current || !current.accounts.some(a => a.id === account.id && a.active !== false)) {
                        throw new Error('Account is no longer connected. Saved history was kept.');
                    }
                    return this.getPerformanceTrades(start, requestedEnd, account.name, account.id, 0, undefined, current);
                }),
                // Shorter than the overall sync timeout, so a hung account yields
                // an explicit failure while other completed reports remain usable.
                timeout(120_000),
                map(trades => ({ ...identity, trades: trades.map(t => ({ ...t, connectionId: conn.id })) })),
                catchError((err: unknown) => {
                    // A user switch is NOT an account failure that may be swallowed.
                    this.userSession.assertCurrent(scope);
                    return of({ ...identity, trades: [], error: this.reportFailureMessage(err) });
                })
            );
        }));
        return requests.length ? forkJoin(requests) : of([]);
    }

    private reportFailureMessage(error: unknown): string {
        const status = (error as { status?: number } | null)?.status;
        if (status === 401 || status === 403) return `Broker authorization failed (HTTP ${status}). Reconnect this broker.`;
        if (status === 404) return 'Tradovate report unavailable (HTTP 404). Check report access in Tradovate.';
        if (status === 429) return 'Tradovate rate limit reached. Wait before retrying.';
        if (status === 0) return 'Could not reach the broker report service. Check the connection and retry.';
        if (status) return `Broker report request failed (HTTP ${status}). Retry later.`;
        if (error instanceof Error && error.name === 'TimeoutError') return 'Tradovate report timed out. Retry this account.';
        return error instanceof Error ? error.message : 'Could not read the broker report. Please retry.';
    }

    private getChartDescription(timeframe: string, barsCount: number): any {
        // Map user-friendly timeframe to Tradovate chart description
        const timeframeMap: { [key: string]: any } = {
            '1min': { underlyingType: 'MinuteBar', elementSize: 1, elementSizeUnit: 'UnderlyingUnits' },
            '5min': { underlyingType: 'MinuteBar', elementSize: 5, elementSizeUnit: 'UnderlyingUnits' },
            '15min': { underlyingType: 'MinuteBar', elementSize: 15, elementSizeUnit: 'UnderlyingUnits' },
            '30min': { underlyingType: 'MinuteBar', elementSize: 30, elementSizeUnit: 'UnderlyingUnits' },
            '1hr': { underlyingType: 'MinuteBar', elementSize: 60, elementSizeUnit: 'UnderlyingUnits' },
            '4hr': { underlyingType: 'MinuteBar', elementSize: 240, elementSizeUnit: 'UnderlyingUnits' },
            'Daily': { underlyingType: 'DailyBar', elementSize: 1, elementSizeUnit: 'UnderlyingUnits' }
        };

        const desc = timeframeMap[timeframe] || timeframeMap['15min'];

        return {
            ...desc,
            withHistogram: false,
            asMuchAsElements: barsCount
        };
    }
    private parseFillsCsv(csv: string, accountId: number): any[] {
        const lines = csv.split('\n').filter(l => l.trim().length > 0);
        if (!lines.length) throw new Error('Empty fill report response.');

        const headers = lines[0].split(',').map(h => h.trim().replace(/"/g, ''));
        const map: any = {};
        headers.forEach((h, i) => map[h] = i);
        if (![ ['Fill ID', 'ID'], ['Contract', 'Symbol'], ['B/S', 'Side'], ['Quantity', 'Qty'], ['Price'], ['Timestamp', 'Date'] ]
            .every(aliases => aliases.some(name => headers.includes(name)))) {
            throw new Error('Unrecognized fill report columns.');
        }
        // Helper to get value by column name
        const getVal = (row: string[], colName: string) => {
            const idx = map[colName];
            if (idx === undefined) return '';
            return row[idx]?.replace(/"/g, '') || '';
        };

        const fills: any[] = [];
        for (let i = 1; i < lines.length; i++) {
            const row = lines[i].split(',');
            if (row.length < headers.length) throw new Error('Incomplete fill report row.');

            const fill: any = {
                id: getVal(row, 'Fill ID') || getVal(row, 'ID'),
                orderId: parseInt(getVal(row, 'Order ID') || '0'),
                symbol: getVal(row, 'Contract') || getVal(row, 'Symbol'),
                action: (getVal(row, 'B/S') || getVal(row, 'Side') || '').toLowerCase().includes('b') ? 'Buy' : 'Sell',
                qty: parseFloat(getVal(row, 'Quantity') || getVal(row, 'Qty') || '0'),
                price: parseFloat(getVal(row, 'Price') || '0'),
                timestamp: getVal(row, 'Timestamp') || getVal(row, 'Date'),
                accountId: accountId
            };

            // Normalize timestamp
            if (fill.timestamp && !fill.timestamp.includes('T')) {
                try { fill.timestamp = new Date(fill.timestamp).toISOString(); } catch (e) { }
            }
            if (!fill.id || !fill.symbol || fill.qty <= 0 || !Number.isFinite(fill.qty) ||
                !Number.isFinite(new Date(fill.timestamp).getTime())) throw new Error('Invalid fill report row.');
            fills.push(fill);
        }
        return fills;
    }
}
