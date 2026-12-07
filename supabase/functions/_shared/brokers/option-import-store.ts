import { type OptionLedgerEvent, OptionsImportError, type StageOptionWindow, UUID_PATTERN, type VerifiedOptionAccount } from './options-brokers.ts';

type StageOptionsRpc = (
    name: 'stage_broker_option_transactions',
    args: {
        p_user_id: string;
        p_provider: VerifiedOptionAccount['provider'];
        p_broker: VerifiedOptionAccount['broker'];
        p_provider_account_id: string;
        p_events: readonly OptionLedgerEvent[];
    },
) => PromiseLike<{ data: unknown; error: unknown }>;

/** Pass a bound RPC from a server-only Supabase client. Never use a browser client. */
export function createOptionImportStore(rpc: StageOptionsRpc): StageOptionWindow {
    return async (account, events) => {
        let response: Awaited<ReturnType<StageOptionsRpc>>;
        try {
            response = await rpc('stage_broker_option_transactions', {
                p_user_id: account.userId,
                p_provider: account.provider,
                p_broker: account.broker,
                p_provider_account_id: account.providerAccountId,
                p_events: events,
            });
        } catch {
            throw new OptionsImportError('Could not stage the options import.', 503);
        }
        const { data, error } = response;
        if (error) {
            // A corrected provider record requires reconciliation, not an unnoticed overwrite.
            if (typeof error === 'object' && 'code' in error && error.code === 'NV001') {
                throw new OptionsImportError('A previously imported option transaction changed; review the import before retrying.', 409);
            }
            throw new OptionsImportError('Could not stage the options import.', 503);
        }
        const result = Array.isArray(data) && data.length === 1 ? data[0] : null;
        const accountId: unknown = result?.account_id;
        const insertedCount: unknown = result?.inserted_count;
        if (typeof accountId !== 'string' || !UUID_PATTERN.test(accountId) || typeof insertedCount !== 'number' ||
            !Number.isSafeInteger(insertedCount) || insertedCount < 0 || insertedCount > events.length) {
            throw new OptionsImportError('Invalid options import result.', 503);
        }
        return { accountId, insertedCount };
    };
}
