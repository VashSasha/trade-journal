import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../../../core/services/supabase.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import { OPTIONS_BROKER_CATALOG, type OptionsBrokerId } from '../broker-picker/broker-catalog';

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

@Injectable()
export class RobinhoodPilotService {
    private readonly supabase = inject(SupabaseService).client;
    private readonly history = inject(OptionsActivityService);

    status(broker: OptionsBrokerId, signal?: AbortSignal) {
        return this.invoke<PilotStatus>(broker, { action: 'status' }, 25_000, signal);
    }

    async connect(broker: OptionsBrokerId, termsVersion: string) {
        const { url } = await this.invoke<{ url: string | null }>(broker, { action: 'connect', agreeToTerms: true, termsVersion });
        if (url === null) return null;
        // Guard navigation here as well as on the server.
        const next = new URL(url);
        if (next.origin !== 'https://app.snaptrade.com' || next.pathname !== '/snapTrade/redeemToken' ||
            next.username || next.password || next.hash || !next.searchParams.get('token')) {
            throw new Error(`Could not open the ${OPTIONS_BROKER_CATALOG[broker].name} connection page.`);
        }
        return next.href;
    }

    async importWindow(broker: OptionsBrokerId, accountId: string, startDate: string, endDate: string) {
        const result = await this.invoke<PilotImport>(broker, { action: 'import', accountId, startDate, endDate }, 75_000);
        this.history.invalidateAccounts();
        return result;
    }

    disconnect(broker: OptionsBrokerId) { return this.invoke<PilotStatus>(broker, { action: 'disconnect', confirmed: true }); }

    private async invoke<T>(broker: OptionsBrokerId, body: Record<string, string | boolean>, timeout = 25_000, signal?: AbortSignal): Promise<T> {
        const brokerName = OPTIONS_BROKER_CATALOG[broker].name;
        const request = broker === 'robinhood' ? body : { ...body, broker };
        const { data, error } = await this.supabase.functions.invoke<T>('robinhood-pilot', { body: request, timeout, ...(signal && { signal }) });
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
