import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.120.0';
import { isSnapTradePilotBroker, OPTIONS_BROKERS, OptionsImportError, type SnapTradePilotBroker } from './options-brokers.ts';

export const MAX_SAVED_OPTIONS_OFFSET = 100_000;
const PAGE_SIZE = 30;
type HistoryScope = { accountId: string; date: string | null; offset: number };
type BetaMembership = 'new' | 'active' | 'paused';
interface SavedOptionActivity {
    transaction_date: string;
    activity_type: string;
    contract_symbol: string;
    units: string;
    price_per_share: string | null;
    amount: string;
    currency: string | null;
    recorded_fee: string | null;
}

/** Read only the saved ledger, with the server-verified owner in every query. */
export function createSavedOptionsStore(admin: Pick<SupabaseClient, 'from'>) {
    const failed = () => new OptionsImportError('Could not load saved options activity. Try again.', 503);
    return {
        async betaMembership(ownerId: string): Promise<BetaMembership> {
            const { data, error } = await admin.from('robinhood_beta_members').select('invited,erasure_pending')
                .eq('user_id', ownerId).maybeSingle();
            if (error) throw failed();
            return !data ? 'new' : data.invited === true && data.erasure_pending === false ? 'active' : 'paused';
        },
        async listAccounts(ownerId: string, brokers: readonly SnapTradePilotBroker[]) {
            const { data, error } = await admin.from('broker_import_accounts').select('id,broker')
                .eq('user_id', ownerId).eq('provider', 'snaptrade').in('broker', brokers)
                .order('created_at').order('id').limit(100);
            if (error || !data) throw failed();
            // The staging ledger intentionally has no account names/numbers. Keep a stable label without exposing provider IDs.
            const counts = new Map<SnapTradePilotBroker, number>();
            return data.map(({ id, broker }) => {
                if (!isSnapTradePilotBroker(broker)) throw failed();
                const index = (counts.get(broker) ?? 0) + 1;
                counts.set(broker, index);
                return { id, label: `${OPTIONS_BROKERS[broker].name} investment account ${index}` };
            });
        },
        async listActivity(ownerId: string, { accountId, date, offset }: HistoryScope, brokers: readonly SnapTradePilotBroker[]): Promise<{ rows: SavedOptionActivity[]; nextOffset: number | null }> {
            // Text projection preserves exact values; the cash amount is not realized P&L.
            const query = admin.from('broker_option_transactions')
                .select('transaction_date,activity_type,contract_symbol,units::text,price_per_share::text,amount::text,currency,recorded_fee::text,broker_import_accounts!inner()')
                .eq('user_id', ownerId).eq('account_id', accountId)
                .eq('broker_import_accounts.provider', 'snaptrade').in('broker_import_accounts.broker', brokers);
            if (date) query.eq('transaction_date', date);
            const { data, error } = await query.order('transaction_date', { ascending: false })
                .order('provider_transaction_id').range(offset, offset + PAGE_SIZE);
            if (error || !data) throw failed();
            return {
                rows: data.slice(0, PAGE_SIZE).map(row => ({
                    transaction_date: row.transaction_date, activity_type: row.activity_type, contract_symbol: row.contract_symbol,
                    units: row.units, price_per_share: row.price_per_share, amount: row.amount,
                    currency: row.currency, recorded_fee: row.recorded_fee,
                })),
                nextOffset: data.length > PAGE_SIZE && offset + PAGE_SIZE <= MAX_SAVED_OPTIONS_OFFSET ? offset + PAGE_SIZE : null,
            };
        },
    };
}
