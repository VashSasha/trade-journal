import { isAllowedAppOrigin } from '../cors.ts';
import { OptionsImportError, type SnapTradePilotBroker } from './options-brokers.ts';
import { createSnapTradeCredentialVault } from './snaptrade-credential-vault.ts';
import { createSnapTradePilotClient, createSnapTradeUserAdmin, type SnapTradePilotClient } from './snaptrade-pilot-client.ts';

interface BrokerLinkState {
    import_connection_id: string | null;
    disconnect_connection_id: string | null;
    disconnect_queued: boolean;
}

const EMPTY_LINK: Readonly<BrokerLinkState> = {
    import_connection_id: null,
    disconnect_connection_id: null,
    disconnect_queued: false,
};

export interface RobinhoodBetaMember extends BrokerLinkState {
    provider_client_id: string | null;
    sealed_secret: string | null;
    broker_links: Partial<Record<SnapTradePilotBroker, BrokerLinkState>>;
    erasure_pending: boolean;
    erasure_queued: boolean;
}

export interface LockedRobinhoodMember {
    readonly state: RobinhoodBetaMember;
    save(changes: Partial<RobinhoodBetaMember>): Promise<void>;
    hasPreviouslyImported(broker: SnapTradePilotBroker): Promise<boolean>;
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
    if (env('SNAPTRADE_BETA_ENABLED') !== 'true') return null;
    const origins = new Set<string>();
    // Keep the existing exact preview origin. Extra origins may only be local
    // dev URLs or exact owned previews, never the public site or a wildcard.
    const configured = [env('SNAPTRADE_BETA_ORIGIN') ?? '', ...(env('SNAPTRADE_BETA_EXTRA_ORIGINS') ?? '').split(',')];
    for (const entry of configured) {
        const origin = entry.trim();
        if (!isAllowedAppOrigin(origin) || origin === env('APP_ORIGIN')) continue;
        const host = new URL(origin).hostname;
        if (!host.endsWith('.pages.dev') || host.split('.').length === 4) origins.add(origin);
    }
    if (!origins.size) return null;
    const key = commercialKey(env);
    const vault = createSnapTradeCredentialVault(env('SNAPTRADE_BETA_KEYRING'));
    if (!key || !vault) return null;
    const vendorUsers = createSnapTradeUserAdmin(key, fetcher);
    const legacyOwner = env('SNAPTRADE_PILOT_OWNER_ID')?.toLowerCase();
    // Only the dedicated legacy identity may import Robinhood for its owner. Webull can use the managed identity.
    const webullEnabled = env('SNAPTRADE_WEBULL_ENABLED') === 'true';
    const supportsOwner = (ownerId: string, broker: SnapTradePilotBroker) => broker === 'webull' ? webullEnabled : ownerId !== legacyOwner;
    const openEnrollment = env('SNAPTRADE_BETA_OPEN_ENROLLMENT') === 'true';

    const withSessions = async <T>(ownerId: string, brokers: readonly SnapTradePilotBroker[],
        work: (sessionFor: (broker: SnapTradePilotBroker) => RobinhoodBetaSession) => Promise<T>, enroll = false) => {
        if (!brokers.length || brokers.some(broker => !supportsOwner(ownerId, broker))) return null;
        return await withMember(ownerId, openEnrollment && enroll ? 'enroll' : 'session', async member => {
            const userId = providerUserId(ownerId);
            let provider: SnapTradePilotClient | undefined;
            return await work(broker => {
                if (!brokers.includes(broker)) throw new OptionsImportError('This broker is not available on this account.', 404);
                if (broker !== 'robinhood' && !member.state.broker_links) {
                    throw new OptionsImportError('This broker connection is temporarily unavailable. Try again.', 503);
                }
                const link = () => broker === 'robinhood' ? member.state : member.state.broker_links[broker] ?? EMPTY_LINK;
                const saveLink = (changes: Partial<BrokerLinkState>) => broker === 'robinhood' ? member.save(changes) :
                    member.save({ broker_links: { ...member.state.broker_links, [broker]: { ...link(), ...changes } } });
                return {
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
                                throw new OptionsImportError('SnapTrade setup was interrupted. Contact support before trying to register again.', 409);
                            }
                            if (!allowRegistration) return null;
                            if (await member.hasPreviouslyImported(broker)) {
                                throw new OptionsImportError('This account already has options import history. Contact support before connecting it to the beta.', 409);
                            }
                            // SnapTrade only returns the new secret once. Persist a claim before calling it; never blindly retry an ambiguous registration.
                            await member.save({ provider_client_id: key.clientId });
                            userSecret = await vendorUsers.registerUser(userId);
                            await member.save({ sealed_secret: await vault.seal(userSecret, ownerId, key.clientId) });
                        }
                        return provider = createSnapTradePilotClient({ ...key, userId, userSecret }, fetcher);
                    },
                    get pendingConnectionId() { return link().disconnect_connection_id; },
                    get disconnectQueued() { return link().disconnect_queued; },
                    beginDisconnect: connectionId => saveLink({ disconnect_connection_id: connectionId, disconnect_queued: false }),
                    markDisconnectQueued: () => saveLink({ disconnect_queued: true }),
                    completeDisconnect: () => saveLink({ disconnect_connection_id: null, disconnect_queued: false }),
                    async bindImportConnection(connectionId) {
                        if (link().import_connection_id === connectionId) return;
                        if (link().import_connection_id || await member.hasPreviouslyImported(broker)) {
                            throw new OptionsImportError('This connection was re-added. Your saved history is safe; contact support before importing to avoid duplicates.', 409);
                        }
                        await saveLink({ import_connection_id: connectionId });
                    },
                };
            });
        });
    };

    return {
        allowsOrigin: (origin: string) => origins.has(origin),
        supportsOwner,
        openEnrollment,
        withSession<T>(ownerId: string, broker: SnapTradePilotBroker, work: (session: RobinhoodBetaSession) => Promise<T>, enroll = false) {
            return withSessions(ownerId, [broker], sessionFor => work(sessionFor(broker)), enroll);
        },
        // The overview holds one per-user lease, with no provision to enroll a new member.
        withStatusSessions<T>(ownerId: string, brokers: readonly SnapTradePilotBroker[],
            work: (sessionFor: (broker: SnapTradePilotBroker) => RobinhoodBetaSession) => Promise<T>) {
            return withSessions(ownerId, brokers, work);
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
                throw new OptionsImportError('Could not request SnapTrade data removal. Contact support to complete account deletion.', 503);
            }
            // This endpoint authenticates with the commercial key and works even if registration was interrupted.
            await createSnapTradeUserAdmin(key, fetcher).queueUserErasure(providerUserId(ownerId));
        }
        await member.save({ erasure_queued: true, sealed_secret: null });
    });
}
