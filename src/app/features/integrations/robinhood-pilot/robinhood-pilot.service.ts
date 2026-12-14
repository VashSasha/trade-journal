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
}

type ScopedRequest<T> = { scope: UserOperation; request: Promise<T> };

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
        return { rows, incomplete: overview.incomplete };
    });
    readonly refreshingConnections = computed(() => {
        const pending = this.overviewRequest();
        return pending !== null && this.isCurrent(pending.scope);
    });

    loadConnections(force = false): Promise<void> {
        if (!this.history.allowed()) return Promise.resolve();
        const pending = this.overviewRequest();
        if (pending && this.isCurrent(pending.scope)) return pending.request;
        const cached = this.currentOverview();
        const now = Date.now();
        if (!force && cached && !cached.incomplete && cached.expiresAt > now &&
            cached.brokers?.every(id => (cached.statuses[id]?.expiresAt ?? 0) > now)) return Promise.resolve();
        let scope: UserOperation;
        try { scope = this.access.capture(); } catch { return Promise.resolve(); }
        const request = this.refreshConnections(scope, force).finally(() => {
            if (this.overviewRequest()?.request === request) this.overviewRequest.set(null);
        });
        this.overviewRequest.set({ scope, request });
        return request;
    }

    private async refreshConnections(scope: UserOperation, force: boolean): Promise<void> {
        let brokers: OptionsBrokerId[] | undefined;
        let incomplete = false;
        try {
            brokers = await this.history.availableBrokers();
            for (const broker of brokers) {
                if (!this.isCurrent(scope)) return;
                const cached = this.currentOverview()?.statuses[broker];
                if (!force && cached && cached.expiresAt > Date.now()) continue;
                try { await this.status(broker, scope); }
                catch { incomplete = true; }
            }
        } catch { incomplete = true; }
        this.updateOverview(scope, overview => ({
            ...overview, incomplete, expiresAt: Date.now() + CONNECTION_TTL_MS, brokers: brokers ?? overview.brokers,
            statuses: brokers ? Object.fromEntries(brokers.map(broker => [broker, overview.statuses[broker]])) : overview.statuses,
        }));
    }

    status(broker: OptionsBrokerId, scope = this.access.capture()): Promise<PilotStatus> {
        const pending = this.statusRequests.get(broker);
        if (pending && this.isCurrent(pending.scope) && this.isCurrent(scope)) return pending.request;
        const request = this.invoke<PilotStatus>(scope, broker, { action: 'status' }, 25_000,
            status => this.rememberStatus(scope, broker, status)).finally(() => {
            if (this.statusRequests.get(broker)?.request === request) this.statusRequests.delete(broker);
        });
        this.statusRequests.set(broker, { scope, request });
        return request;
    }

    private rememberStatus(scope: UserOperation, broker: OptionsBrokerId, status: PilotStatus): void {
        this.updateOverview(scope, overview => ({
            ...overview,
            statuses: { ...overview.statuses, [broker]: {
                phase: status.phase, accountCount: status.accounts.length,
                // Unlinks are asynchronous. Verify completion on the next visit.
                expiresAt: Date.now() + (status.phase === 'disconnecting' ? 0 : CONNECTION_TTL_MS),
            } },
        }));
    }

    private updateOverview(scope: UserOperation, update: (overview: ConnectionOverview) => ConnectionOverview): void {
        if (!this.isCurrent(scope)) return;
        this.overview.set(update(this.currentOverview() ?? { scope, statuses: {}, brokers: null, expiresAt: 0, incomplete: false }));
    }

    private isCurrent(scope: UserOperation): boolean {
        return this.history.allowed() && this.access.isCurrent(scope);
    }

    async connect(broker: OptionsBrokerId, termsVersion: string) {
        const scope = this.access.capture();
        this.statusRequests.delete(broker);
        const { url } = await this.invoke<{ url: string | null }>(scope, broker, { action: 'connect', agreeToTerms: true, termsVersion });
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
            return status ? { ...overview, statuses: { ...overview.statuses, [broker]: { ...status, expiresAt: 0 } } } : overview;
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

    private invoke<T>(scope: UserOperation, broker: OptionsBrokerId, body: Record<string, string | boolean>,
        timeout = 25_000, onSuccess?: (data: T) => void): Promise<T> {
        // SnapTrade operations hold a server-side lease per user. A background
        // check and a visit to Manage must not race one another for that lease.
        const execute = async () => {
            if (!this.isCurrent(scope)) throw new Error('The session changed. Please try again.');
            const data = await this.call<T>(broker, body, timeout, scope.signal);
            if (!this.isCurrent(scope)) throw new Error('The session changed. Please try again.');
            onSuccess?.(data);
            return data;
        };
        const pending = this.brokerQueue;
        const operation = pending && this.isCurrent(pending.scope) ? pending.request.then(execute) : execute();
        const request = operation.then(() => undefined, () => undefined);
        this.brokerQueue = { scope, request };
        void request.then(() => { if (this.brokerQueue?.request === request) this.brokerQueue = undefined; });
        return operation;
    }

    private async call<T>(broker: OptionsBrokerId, body: Record<string, string | boolean>, timeout: number, signal: AbortSignal): Promise<T> {
        const brokerName = OPTIONS_BROKER_CATALOG[broker].name;
        const request = broker === 'robinhood' ? body : { ...body, broker };
        const { data, error } = await this.supabase.functions.invoke<T>('robinhood-pilot', { body: request, timeout, signal });
        if (error) {
            const response = (error as { context?: Response }).context;
            const payload = await response?.json?.().catch(() => null);
            if (typeof payload?.error === 'string') throw new Error(payload.error);
            if (response?.status === 404) throw new Error(`${brokerName} connections are not available on this account or site.`);
            if (response?.status === 401) throw new Error(`Sign in again to manage your ${brokerName} connection.`);
            throw new Error(`Couldn’t reach ${brokerName}. Try again.`);
        }
        if (!data) throw new Error(`Couldn’t check your ${brokerName} connection. Try again.`);
        return data;
    }
}
