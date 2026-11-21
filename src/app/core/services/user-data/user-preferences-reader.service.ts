import { inject, Injectable } from '@angular/core';
import { SupabaseService } from '../supabase.service';
import { UserOperation, UserSessionService } from '../user-session.service';

type PreferencesRow = Record<string, unknown> & { prefs: Record<string, unknown> | null };

const SETTINGS_COLUMNS = 'starting_balance,commission_per_contract,custom_rules,imported_at,prefs';

/** Shares in-flight settings reads across startup and feature preferences; no stale-value cache. */
@Injectable({ providedIn: 'root' })
export class UserPreferencesReader {
    private readonly client = inject(SupabaseService).client;
    private readonly session = inject(UserSessionService);
    private pending?: { owner: UserOperation; result: Promise<PreferencesRow | null> };

    /** A completed write must not make a later caller join a pre-write read. */
    invalidate(scope: UserOperation): void {
        this.session.assertCurrent(scope);
        this.pending = undefined;
    }

    async read(scope: UserOperation): Promise<PreferencesRow | null> {
        this.session.assertCurrent(scope);
        // Use the user session for the shared fetch. A single caller leaving its
        // workspace must not cancel the fetch for other, still valid callers.
        if (!this.pending || !this.session.isCurrent(this.pending.owner)) {
            const owner = this.session.capture();
            const request = this.client.from('user_settings').select(SETTINGS_COLUMNS)
                .eq('user_id', owner.userId).abortSignal(owner.signal).maybeSingle<PreferencesRow>();
            const result = Promise.resolve(request).then(({ data, error }) => {
                this.session.assertCurrent(owner);
                if (error) throw error;
                return data;
            }).finally(() => {
                if (this.pending?.result === result) this.pending = undefined;
            });
            this.pending = { owner, result };
        }
        const data = await this.pending.result;
        this.session.assertCurrent(scope);
        return data;
    }
}
