import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { createOptionImportStore } from '../_shared/brokers/option-import-store.ts';
import { createRobinhoodPilotHandler, readRobinhoodPilotSettings } from '../_shared/brokers/robinhood-pilot.ts';
import { createSnapTradePilotClient } from '../_shared/brokers/snaptrade-pilot-client.ts';
import { createRobinhoodBetaAccess } from '../_shared/brokers/robinhood-beta.ts';
import { createRobinhoodBetaStore } from '../_shared/brokers/robinhood-beta-store.ts';
import { createSavedOptionsStore } from '../_shared/brokers/saved-options-store.ts';

const config = readRobinhoodPilotSettings(name => Deno.env.get(name));
const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SB_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
});

Deno.serve(createRobinhoodPilotHandler({
    appOrigin: Deno.env.get('APP_ORIGIN'),
    pilot: config && { ownerId: config.ownerId, origin: config.origin, provider: createSnapTradePilotClient(config.credentials) },
    beta: createRobinhoodBetaAccess(name => Deno.env.get(name), createRobinhoodBetaStore(admin)),
    history: createSavedOptionsStore(admin),
    async authenticate(jwt) {
        const { data, error } = await admin.auth.getUser(jwt);
        return error || data.user?.is_anonymous ? null : data.user?.id ?? null;
    },
    async effectivePlan(ownerId) {
        const { data, error } = await admin.rpc('effective_user_plan', { p_user_id: ownerId });
        if (error) throw error;
        return typeof data === 'string' ? data : null;
    },
    async hasConsent(user_id, terms_version) {
        const { data, error } = await admin.from('broker_pilot_consents').select('accepted_at')
            .eq('user_id', user_id).eq('terms_version', terms_version).maybeSingle();
        if (error) throw error;
        return data !== null;
    },
    async recordConsent(user_id, terms_version) {
        const { error } = await admin.from('broker_pilot_consents').upsert({ user_id, terms_version }, {
            onConflict: 'user_id,terms_version', ignoreDuplicates: true,
        });
        if (error) throw error;
    },
    stage: createOptionImportStore(admin.rpc.bind(admin)),
}));
