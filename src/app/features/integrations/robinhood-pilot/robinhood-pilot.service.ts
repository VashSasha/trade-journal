import { Injectable, computed, inject, signal } from '@angular/core';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { SupabaseService } from '../../../core/services/supabase.service';
import type { UserOperation } from '../../../core/services/user-session.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import { OPTIONS_BROKERS, OPTIONS_BROKER_CATALOG, type OptionsBrokerId } from '../broker-picker/broker-catalog';

export interface PilotAccount {
    id: string;
    label: string;
    syncedThrough: string | null;
    firstTransactionDate: string | null;
}

export interface PilotStatus {
    phase: 'connect' | 'reconnect' | 'connected' | 'disconnecting';
    termsVersion: string;
    accounts: PilotAccount[];
    canDisconnect?: boolean;
}

export interface PilotImport {
    scannedCount: number;
    optionEventCount: number;
    insertedCount: number;
    sample: Array<{
        transaction_date: string;
        transaction_at: string | null;
        activity_type: string;
        contract_symbol: string;
        units: string;
        price_per_share: string | null;
        amount: string;
        currency: string | null;
        recorded_fee: string | null;
    }>;
}

const CONNECTION_TTL_MS = 60_000;
const REFRESH_RETRY_MS = 15_000;

interface ConnectionSummary {
    broker: OptionsBrokerId;
    phase: PilotStatus['phase'] | null;
    accountCount: number;
}

interface CachedStatus {
    phase: PilotStatus['phase'];
    accountCount: number;
    expiresAt: number;
}

interface ConnectionOverview {
    scope: UserOperation;
    statuses: Partial<Record<OptionsBrokerId, CachedStatus>>;
    brokers: OptionsBrokerId[] | null;
    expiresAt: number;
    incomplete: boolean;
    retryAt: number;
}

type ScopedRequest<T> = { scope: UserOperation; request: Promise<T> };

class BrokerRequestError extends Error {
    constructor(message: string, readonly status?: number) { super(message); }
}

@Injectable({ providedIn: 'root' })
export class RobinhoodPilotService {
    private readonly supabase = inject(SupabaseService).client;
    private readonly history = inject(OptionsActivityService);
    private readonly access = inject(AccessPolicyService);
    private readonly overview = signal<ConnectionOverview | null>(null);
    private readonly overviewRequest = signal<ScopedRequest<void> | null>(null);
    private readonly statusRequests = new Map<OptionsBrokerId, ScopedRequest<PilotStatus>>();
    private brokerQueue?: ScopedRequest<void>;

    private readonly currentOverview = computed(() => {
        const overview = this.overview();
        return overview && this.isCurrent(overview.scope) ? overview : null;
    });
    readonly connectionView = computed(() => {
        const overview = this.currentOverview();
        if (!overview) return null;
        const rows = OPTIONS_BROKERS.flatMap(broker => {
            const status = overview.statuses[broker.id];
            return status && status.phase !== 'connect' ? [{ broker, phase: status.phase, accountCount: status.accountCount }] : [];
        });
        return { rows, available: !!overview.brokers?.length, incomplete: overview.incomplete };
    });
    readonly refreshingConnections = computed(() => {
        const pending = this.overviewRequest();
        return pending !== null && this.isCurrent(pending.scope);
    });

    loadConnections(force = false): Promise<void> {
        if (!this.history.canDiscoverBrokers()) return Promise.resolve();
        const pending = this.overviewRequest();
        if (pending && this.isCurrent(pending.scope)) return pending.request;
        const cached = this.currentOverview();
        const now = Date.now();
        if (!force && cached && (cached.retryAt > now || (cached.expiresAt > now && !cached.incomplete &&
            cached.brokers?.every(id => (cached.statuses[id]?.expiresAt ?? 0) > now)))) return Promise.resolve();
        let scope: UserOperation;
        try { scope = this.access.capture(); } catch { return Promise.resolve(); }
        const request = this.refreshConnections(scope).finally(() => {
            if (this.overviewRequest()?.request === request) this.overviewRequest.set(null);
        });
        this.overviewRequest.set({ scope, request });
        return request;
    }

    private async refreshConnections(scope: UserOperation): Promise<void> {
        try {
            await this.invoke<ConnectionSummary[]>(scope, null, { action: 'connection-overview' }, 45_000,
                rows => this.rememberConnections(scope, rows));
        } catch (error) {
            this.updateOverview(scope, overview => {
                const status = error instanceof BrokerRequestError ? error.status : undefined;
                const now = Date.now();
                if (status === 404) return { ...overview, brokers: [], statuses: {}, incomplete: false, expiresAt: now + CONNECTION_TTL_MS, retryAt: 0 };
                const revoked = status === 401 || status === 403;
                return { ...overview, ...(revoked ? { brokers: null, statuses: {} } : {}), incomplete: true, retryAt: now + REFRESH_RETRY_MS };
            });
        }
    }

    private rememberConnections(scope: UserOperation, rows: ConnectionSummary[]): void {
        if (!Array.isArray(rows)) throw new Error('Unexpected connection summary.');
        const now = Date.now();
        const expiresAt = now + CONNECTION_TTL_MS;
        const incomplete = rows.some(row => row.phase === null);
        this.updateOverview(scope, overview => ({
            ...overview, incomplete, expiresAt, retryAt: incomplete ? now + REFRESH_RETRY_MS : 0,
            brokers: rows.map(row => row.broker),
            statuses: Object.fromEntries(rows.map(({ broker, phase, accountCount }) => [broker, phase === null ? overview.statuses[broker] : {
                phase, accountCount, expiresAt: phase === 'disconnecting' ? now + REFRESH_RETRY_MS : expiresAt,
            }])),
        }));
    }

    status(broker: OptionsBrokerId, scope = this.access.capture()): Promise<PilotStatus> {
        const pending = this.statusRequests.get(broker);
        if (pending && this.isCurrent(pending.scope) && this.isCurrent(scope)) return pending.request;
        const request = this.invoke<PilotStatus>(scope, broker, { action: 'status' }, 25_000,
            status => this.rememberStatus(scope, broker, status));
        const clear = () => {
            if (this.statusRequests.get(broker)?.request === request) this.statusRequests.delete(broker);
        };
        this.statusRequests.set(broker, { scope, request });
        void request.then(clear, clear);
        return request;
    }

    private rememberStatus(scope: UserOperation, broker: OptionsBrokerId, status: PilotStatus): void {
        this.updateOverview(scope, overview => ({
            ...overview, retryAt: 0,
            statuses: { ...overview.statuses, [broker]: {
                phase: status.phase, accountCount: status.accounts.length,
                // Unlinks are asynchronous. Verify completion on the next visit.
                expiresAt: Date.now() + (status.phase === 'disconnecting' ? 0 : CONNECTION_TTL_MS),
            } },
        }));
    }

    private updateOverview(scope: UserOperation, update: (overview: ConnectionOverview) => ConnectionOverview): void {
        if (!this.isCurrent(scope)) return;
        this.overview.set(update(this.currentOverview() ?? { scope, statuses: {}, brokers: null, expiresAt: 0, incomplete: false, retryAt: 0 }));
    }

    private isCurrent(scope: UserOperation): boolean {
        return this.history.allowed() && this.access.isCurrent(scope);
    }

    private assertCurrent(scope: UserOperation): void {
        if (!this.isCurrent(scope)) throw new Error('The session changed. Please try again.');
    }

    async connect(broker: OptionsBrokerId, termsVersion: string) {
        const scope = this.access.capture();
        this.statusRequests.delete(broker);
        const { url } = await this.invoke<{ url: string | null }>(scope, broker, { action: 'connect', agreeToTerms: true, termsVersion });
        this.assertCurrent(scope);
        if (url === null) return null;
        // Guard navigation here as well as on the server.
        const next = new URL(url);
        if (next.origin !== 'https://app.snaptrade.com' || next.pathname !== '/snapTrade/redeemToken' ||
            next.username || next.password || next.hash || !next.searchParams.get('token')) {
            throw new Error(`Could not open the ${OPTIONS_BROKER_CATALOG[broker].name} connection page.`);
        }
        // Returning from the portal verifies the status live. A restored page
        // also rechecks rather than relying on the pre-portal status.
        this.updateOverview(scope, overview => {
            const status = overview.statuses[broker];
            return status ? { ...overview, retryAt: 0, statuses: { ...overview.statuses, [broker]: { ...status, expiresAt: 0 } } } : overview;
        });
        return next.href;
    }

    importWindow(broker: OptionsBrokerId, accountId: string, startDate: string, endDate: string) {
        return this.invoke<PilotImport>(this.access.capture(), broker, { action: 'import', accountId, startDate, endDate },
            75_000, () => this.history.invalidateAccounts());
    }

    disconnect(broker: OptionsBrokerId) {
        const scope = this.access.capture();
        this.statusRequests.delete(broker);
        return this.invoke<PilotStatus>(scope, broker, { action: 'disconnect', confirmed: true }, 25_000,
            status => this.rememberStatus(scope, broker, status));
    }

    private async invoke<T>(scope: UserOperation, broker: OptionsBrokerId | null, body: Record<string, string | boolean>,
        timeout = 25_000, onSuccess?: (data: T) => void): Promise<T> {
        // SnapTrade operations hold a server-side lease per user. A background
        // check and a visit to Manage must not race one another for that lease.
        const execute = async () => {
            this.assertCurrent(scope);
            const data = await this.call<T>(broker, body, timeout, scope.signal);
            this.assertCurrent(scope);
            onSuccess?.(data);
            return data;
        };
        const pending = this.brokerQueue;
        const operation = pending && this.isCurrent(pending.scope) ? pending.request.then(execute) : execute();
        const request = operation.then(() => undefined, () => undefined);
        this.brokerQueue = { scope, request };
        try {
            return await operation;
        } finally {
            if (this.brokerQueue?.request === request) this.brokerQueue = undefined;
            // A queued result or broker error can outlive the session that started it.
            this.assertCurrent(scope);
        }
    }

    private async call<T>(broker: OptionsBrokerId | null, body: Record<string, string | boolean>, timeout: number, signal: AbortSignal): Promise<T> {
        const subject = broker ? `${OPTIONS_BROKER_CATALOG[broker].name} connection` : 'options connections';
        const request = broker === 'webull' ? { ...body, broker } : body;
        const { data, error } = await this.supabase.functions.invoke<T>('robinhood-pilot', { body: request, timeout, signal });
        if (error) {
            const response = (error as { context?: Response }).context;
            const payload = await response?.json?.().catch(() => null);
            const status = response?.status;
            if (typeof payload?.error === 'string') throw new BrokerRequestError(payload.error, status);
            if (status === 404) throw new BrokerRequestError(`Broker access is not available on this account or site.`, status);
            if (status === 401) throw new BrokerRequestError(`Sign in again to manage your ${subject}.`, status);
            throw new BrokerRequestError(`Couldn’t check your ${subject}. Try again.`, status);
        }
        if (!data) throw new Error(`Couldn’t check your ${subject}. Try again.`);
        return data;
    }
}
