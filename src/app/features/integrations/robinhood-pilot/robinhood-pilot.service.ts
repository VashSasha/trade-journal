import { Injectable, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { SupabaseService } from '../../../core/services/supabase.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';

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
    readonly broker = inject(ActivatedRoute).snapshot.data['optionsBroker'] === 'webull' ? 'webull' : 'robinhood';
    readonly brokerName = this.broker === 'webull' ? 'Webull US' : 'Robinhood';

    status() { return this.invoke<PilotStatus>({ action: 'status' }); }

    async connect(termsVersion: string) {
        const { url } = await this.invoke<{ url: string | null }>({ action: 'connect', agreeToTerms: true, termsVersion });
        if (url === null) return null;
        // Guard navigation here as well as on the server.
        const next = new URL(url);
        if (next.origin !== 'https://app.snaptrade.com' || next.pathname !== '/snapTrade/redeemToken' ||
            next.username || next.password || next.hash || !next.searchParams.get('token')) {
            throw new Error(`Could not open the ${this.brokerName} connection page.`);
        }
        return next.href;
    }

    async importWindow(accountId: string, startDate: string, endDate: string) {
        const result = await this.invoke<PilotImport>({ action: 'import', accountId, startDate, endDate }, 75_000);
        this.history.invalidateAccounts();
        return result;
    }

    disconnect() { return this.invoke<PilotStatus>({ action: 'disconnect', confirmed: true }); }

    private async invoke<T>(body: Record<string, string | boolean>, timeout = 25_000): Promise<T> {
        const request = this.broker === 'robinhood' ? body : { ...body, broker: this.broker };
        const { data, error } = await this.supabase.functions.invoke<T>('robinhood-pilot', { body: request, timeout });
        if (error) {
            const response = (error as { context?: Response }).context;
            const payload = await response?.json?.().catch(() => null);
            if (typeof payload?.error === 'string') throw new Error(payload.error);
            if (response?.status === 404) throw new Error(`The ${this.brokerName} preview is not available on this account or site.`);
            if (response?.status === 401) throw new Error(`Sign in again to use the ${this.brokerName} preview.`);
            throw new Error(`Could not reach the ${this.brokerName} preview. Try again.`);
        }
        if (!data) throw new Error(`The ${this.brokerName} preview returned no data. Try again.`);
        return data;
    }
}
