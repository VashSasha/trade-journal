import { computed, DOCUMENT, inject, Injectable, signal } from '@angular/core';
import { AccessPolicyService } from '../../core/services/access-policy.service';
import { SupabaseService } from '../../core/services/supabase.service';
import type { UserOperation } from '../../core/services/user-session.service';

export interface SavedOptionsAccount { id: string; label: string; }
export interface SavedOptionActivity {
    transaction_date: string;
    activity_type: string;
    contract_symbol: string;
    units: string;
    price_per_share: string | null;
    amount: string;
    currency: string | null;
    recorded_fee: string | null;
}
export interface OptionsActivityPage { rows: SavedOptionActivity[]; nextOffset: number | null; }

@Injectable({ providedIn: 'root' })
export class OptionsActivityService {
    private readonly supabase = inject(SupabaseService).client;
    private readonly access = inject(AccessPolicyService);
    private readonly location = inject(DOCUMENT).location;
    private readonly cache = signal<{ scope: UserOperation; value: SavedOptionsAccount[] | null; expiresAt: number } | null>(null);
    private pending?: { scope: UserOperation; request: Promise<void> };

    readonly allowed = computed(() => this.access.canOpen('broker'));
    readonly accounts = computed(() => {
        const cached = this.cache();
        return this.allowed() && cached && this.access.isCurrent(cached.scope) ? cached.value : null;
    });

    /** No extra account-list requests when production users open the balance picker. */
    discoverInPicker(): boolean {
        if (!this.allowed()) return false;
        return this.accounts() !== null || this.location?.hostname === 'localhost' || this.location?.hostname === '127.0.0.1' ||
            /\.(?:trade-journal-2go|nvzn-journal)\.pages\.dev$/.test(this.location?.hostname ?? '');
    }

    async loadAccounts(): Promise<void> {
        if (!this.allowed()) return;
        const cached = this.cache();
        if (cached && this.access.isCurrent(cached.scope) && cached.expiresAt > Date.now()) return;
        if (this.pending && this.access.isCurrent(this.pending.scope)) return this.pending.request;
        const scope = this.access.capture();
        const request = this.invoke<SavedOptionsAccount[]>(scope, { action: 'saved-accounts' }).then(value => {
            if (this.pending?.request !== request) return;
            this.cache.set({ scope, value, expiresAt: Date.now() + 60_000 });
        }).finally(() => {
            if (this.pending?.request === request) this.pending = undefined;
        });
        this.pending = { scope, request };
        return request;
    }

    invalidateAccounts(): void { this.pending = undefined; this.cache.set(null); }

    async readPage(accountId: string, date: string | null, offset: number): Promise<OptionsActivityPage> {
        if (!this.accounts()?.some(account => account.id === accountId)) throw new Error('Choose an imported options account.');
        const scope = this.access.capture();
        const page = await this.invoke<OptionsActivityPage>(scope, { action: 'saved-activity', accountId, date, offset });
        if (!page) {
            this.invalidateAccounts();
            throw new Error('Options activity is no longer available in this workspace.');
        }
        return page;
    }

    private async invoke<T>(scope: UserOperation, body: Record<string, string | number | null>): Promise<T | null> {
        const { data, error } = await this.supabase.functions.invoke<T>('robinhood-pilot', { body, signal: scope.signal, timeout: 15_000 });
        this.access.assertCurrent(scope);
        if (error && (error as { context?: Response }).context?.status === 404) return null;
        if (error || data === null) throw new Error('Could not load saved options activity.');
        return data;
    }
}
