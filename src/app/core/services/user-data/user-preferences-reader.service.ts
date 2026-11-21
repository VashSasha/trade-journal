import { inject, Injectable } from '@angular/core';
import { SupabaseService } from '../supabase.service';
import { UserOperation, UserSessionService } from '../user-session.service';

type PreferencesRow = { prefs: Record<string, unknown> | null };

/** Shares simultaneous reads of the same user's preferences across features. */
@Injectable({ providedIn: 'root' })
export class UserPreferencesReader {
    private readonly client = inject(SupabaseService).client;
    private readonly session = inject(UserSessionService);
    private pending?: { owner: UserOperation; result: Promise<PreferencesRow | null> };

    async read(scope: UserOperation): Promise<PreferencesRow | null> {
        this.session.assertCurrent(scope);
        // Use the user session for the shared fetch. A single caller leaving its
        // workspace must not cancel the fetch for other, still valid callers.
        if (!this.pending || !this.session.isCurrent(this.pending.owner)) {
            const owner = this.session.capture();
            const request = this.client.from('user_settings').select('prefs')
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
