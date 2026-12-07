import { isAllowedAppOrigin } from '../cors.ts';
import { OptionsImportError } from './options-brokers.ts';
import { createSnapTradeCredentialVault } from './snaptrade-credential-vault.ts';
import { createSnapTradePilotClient, createSnapTradeUserAdmin, type SnapTradePilotClient } from './snaptrade-pilot-client.ts';

export interface RobinhoodBetaMember {
    provider_client_id: string | null;
    sealed_secret: string | null;
    import_connection_id: string | null;
    disconnect_connection_id: string | null;
    disconnect_queued: boolean;
    erasure_pending: boolean;
    erasure_queued: boolean;
}

export interface LockedRobinhoodMember {
    readonly state: RobinhoodBetaMember;
    save(changes: Partial<RobinhoodBetaMember>): Promise<void>;
    hasPreviouslyImported(): Promise<boolean>;
}

export type RobinhoodMemberOperation = 'session' | 'enroll' | 'erase';
export type WithRobinhoodMember = <T>(
    ownerId: string, operation: RobinhoodMemberOperation, work: (member: LockedRobinhoodMember) => Promise<T>,
) => Promise<T | null>;

export interface RobinhoodBetaSession {
    provider(allowRegistration: boolean): Promise<SnapTradePilotClient | null>;
    readonly pendingConnectionId: string | null;
    readonly disconnectQueued: boolean;
    beginDisconnect(connectionId: string): Promise<void>;
    markDisconnectQueued(): Promise<void>;
    completeDisconnect(): Promise<void>;
    bindImportConnection(connectionId: string): Promise<void>;
}

const providerUserId = (ownerId: string) => `nvzn-robinhood-beta-${ownerId}`;

function commercialKey(env: (name: string) => string | undefined) {
    const clientId = env('SNAPTRADE_CLIENT_ID')?.trim();
    const consumerKey = env('SNAPTRADE_CONSUMER_KEY')?.trim();
    return clientId && clientId.length <= 128 && consumerKey ? { clientId, consumerKey } : null;
}

export function createRobinhoodBetaAccess(env: (name: string) => string | undefined, withMember: WithRobinhoodMember, fetcher = fetch) {
    const origin = env('SNAPTRADE_BETA_ORIGIN');
    // Beta only on an owned Pages preview or localhost, not the public production origin.
    if (env('SNAPTRADE_BETA_ENABLED') !== 'true' || !isAllowedAppOrigin(origin) || origin === env('APP_ORIGIN')) return null;
    const host = new URL(origin).hostname;
    if (host.endsWith('.pages.dev') && host.split('.').length !== 4) return null;
    const key = commercialKey(env);
    const vault = createSnapTradeCredentialVault(env('SNAPTRADE_BETA_KEYRING'));
    if (!key || !vault) return null;
    const vendorUsers = createSnapTradeUserAdmin(key, fetcher);
    const legacyOwner = env('SNAPTRADE_PILOT_OWNER_ID')?.toLowerCase();
    const supportsOwner = (ownerId: string) => ownerId !== legacyOwner;
    const openEnrollment = env('SNAPTRADE_BETA_OPEN_ENROLLMENT') === 'true';

    return {
        origin,
        supportsOwner,
        openEnrollment,
        async withSession<T>(ownerId: string, work: (session: RobinhoodBetaSession) => Promise<T>, enroll = false) {
            // A legacy pilot identity has a different provider user ID. Never create a second identity for it automatically.
            if (!supportsOwner(ownerId)) return null;
            return await withMember(ownerId, openEnrollment && enroll ? 'enroll' : 'session', async member => {
                const userId = providerUserId(ownerId);
                let provider: SnapTradePilotClient | undefined;
                return await work({
                    async provider(allowRegistration) {
                        if (provider) return provider;
                        const state = member.state;
                        if (state.provider_client_id && state.provider_client_id !== key.clientId) {
                            throw new OptionsImportError('This connection belongs to a different SnapTrade key. Contact support.', 409);
                        }
                        let userSecret: string;
                        if (state.sealed_secret) {
                            const credential = await vault.open(state.sealed_secret, ownerId, key.clientId);
                            userSecret = credential.value;
                            if (credential.rotate) await member.save({ sealed_secret: await vault.seal(userSecret, ownerId, key.clientId) });
                        } else {
                            if (state.provider_client_id) {
                                throw new OptionsImportError('Robinhood setup was interrupted. Contact support before trying to register again.', 409);
                            }
                            if (!allowRegistration) return null;
                            if (await member.hasPreviouslyImported()) {
                                throw new OptionsImportError('This account already has options import history. Contact support before connecting it to the beta.', 409);
                            }
                            // SnapTrade only returns the new secret once. Persist a claim before calling it; never blindly retry an ambiguous registration.
                            await member.save({ provider_client_id: key.clientId });
                            userSecret = await vendorUsers.registerUser(userId);
                            await member.save({ sealed_secret: await vault.seal(userSecret, ownerId, key.clientId) });
                        }
                        return provider = createSnapTradePilotClient({ ...key, userId, userSecret }, fetcher);
                    },
                    get pendingConnectionId() { return member.state.disconnect_connection_id; },
                    get disconnectQueued() { return member.state.disconnect_queued; },
                    beginDisconnect: connectionId => member.save({ disconnect_connection_id: connectionId, disconnect_queued: false }),
                    markDisconnectQueued: () => member.save({ disconnect_queued: true }),
                    completeDisconnect: () => member.save({ disconnect_connection_id: null, disconnect_queued: false }),
                    async bindImportConnection(connectionId) {
                        if (member.state.import_connection_id === connectionId) return;
                        if (member.state.import_connection_id || await member.hasPreviouslyImported()) {
                            throw new OptionsImportError('This connection was re-added. Your saved history is safe; contact support before importing to avoid duplicates.', 409);
                        }
                        await member.save({ import_connection_id: connectionId });
                    },
                });
            });
        },
    };
}

/** Whole NVZN account erasure, not the ordinary broker Disconnect action. Safe to retry. */
export async function queueRobinhoodBetaErasure(ownerId: string, env: (name: string) => string | undefined,
    withMember: WithRobinhoodMember, fetcher = fetch): Promise<void> {
    await withMember(ownerId, 'erase', async member => {
        if (member.state.erasure_queued) return;
        await member.save({ erasure_pending: true });
        if (member.state.provider_client_id) {
            const key = commercialKey(env);
            if (!key || key.clientId !== member.state.provider_client_id) {
                throw new OptionsImportError('Could not request Robinhood data removal. Contact support to complete account deletion.', 503);
            }
            // This endpoint authenticates with the commercial key and works even if registration was interrupted.
            await createSnapTradeUserAdmin(key, fetcher).queueUserErasure(providerUserId(ownerId));
        }
        await member.save({ erasure_queued: true, sealed_secret: null });
    });
}
