import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.120.0';
import { OptionsImportError } from './options-brokers.ts';
import type { LockedRobinhoodMember, RobinhoodBetaMember, RobinhoodMemberOperation, WithRobinhoodMember } from './robinhood-beta.ts';

const TABLE = 'robinhood_beta_members';

/** Uses the verified Auth ID for every read and write; no client has grants on this table. */
export function createRobinhoodBetaStore(admin: Pick<SupabaseClient, 'from' | 'rpc'>): WithRobinhoodMember {
    return async <T>(ownerId: string, operation: RobinhoodMemberOperation, work: (member: LockedRobinhoodMember) => Promise<T>) => {
        const forErasure = operation === 'erase';
        if (operation !== 'session') {
            // Erasure must leave a tombstone even if the user never enrolled, so a racing
            // connect can't register a vendor user after the erasure check.
            const { error } = await admin.from(TABLE).upsert({ user_id: ownerId, erasure_pending: forErasure }, {
                onConflict: 'user_id', ignoreDuplicates: true,
            });
            // Backward compatibility on deployments without the beta migration. Do not ignore other errors.
            if (forErasure && (error?.code === 'PGRST205' || error?.code === '42P01')) return null;
            if (error) throw error;
        }
        const token = crypto.randomUUID();
        const { data, error } = await admin.rpc('acquire_robinhood_beta_member', {
            p_user_id: ownerId, p_token: token, p_for_erasure: forErasure,
        }).maybeSingle();
        if (error) throw error;
        if (!data) {
            const { data: member, error: lookupError } = await admin.from(TABLE).select('invited, erasure_pending')
                .eq('user_id', ownerId).maybeSingle();
            if (lookupError) throw lookupError;
            if (!member || (!forErasure && (!member.invited || member.erasure_pending))) return null;
            throw new OptionsImportError('Another Robinhood request is running. Wait a moment and try again.', 409);
        }

        const state = data as RobinhoodBetaMember;
        try {
            return await work({
                state,
                async save(changes) {
                    const { data, error } = await admin.from(TABLE).update(changes)
                        .eq('user_id', ownerId).eq('operation_token', token)
                        .gt('operation_expires_at', new Date().toISOString()).select('user_id').maybeSingle();
                    if (error || !data) throw new OptionsImportError('Robinhood settings were not saved. Refresh and try again.', 503);
                    Object.assign(state, changes);
                },
                async hasPreviouslyImported() {
                    const { data, error } = await admin.from('broker_import_accounts').select('id').eq('user_id', ownerId)
                        .eq('provider', 'snaptrade').eq('broker', 'robinhood').limit(1).maybeSingle();
                    if (error) throw error;
                    return data !== null;
                },
            });
        } finally {
            // An unreachable DB leaves only a bounded lease, never permits a concurrent operation.
            try {
                await admin.from(TABLE).update({ operation_token: null, operation_expires_at: null })
                    .eq('user_id', ownerId).eq('operation_token', token);
            } catch { /* the lease expires */ }
        }
    };
}
