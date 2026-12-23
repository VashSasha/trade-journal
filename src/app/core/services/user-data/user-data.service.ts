import { Injectable, inject, signal } from '@angular/core';
import { AuthService } from '../auth.service';
import { SupabaseService } from '../supabase.service';
import { TradeService } from '../trade.service';
import { DailyJournalService } from '../daily-journal.service';
import { AccountSettingsService } from '../account-settings.service';
import { TradingAccountsService } from '../trading-accounts.service';
import { UserDataRepo, UserDataTable } from './user-data.repo';
import { UserSessionService, UserOperation } from '../user-session.service';
import { Trade } from '../../models/trade.model';
import { GoalService } from '../goal.service';
import { AccessPolicyService } from '../access-policy.service';
import { DailyNote, JournalTemplate } from '../../models/daily-journal.model';
import {
    CACHE_KEYS, LEGACY_KEYS,
    readCache, clearUserCache, clearLegacyData, isCacheSuspended
} from './user-data.cache';

/**
 * Orchestrates the localStorage → Postgres data flow around auth events.
 *
 * On login / session restore: runs the one-time legacy import if it hasn't
 * happened for this user, then pulls all rows into the existing service
 * signals (which mirror them back to the cache). If the fetch fails
 * (offline), the signals keep whatever the cache hydrated at construction.
 *
 * On sign-out: clears the visible cache but retains the owner's durable outbox
 * and any still-unimported legacy data.
 *
 * Constructed eagerly via provideAppInitializer in app.config.ts.
 */
@Injectable({ providedIn: 'root' })
export class UserDataService {
    private auth = inject(AuthService);
    private supabase = inject(SupabaseService).client;
    private repo = inject(UserDataRepo);
    private userSession = inject(UserSessionService);
    private tradeService = inject(TradeService);
    private journalService = inject(DailyJournalService);
    private settingsService = inject(AccountSettingsService);
    private tradingAccounts = inject(TradingAccountsService);
    private goals = inject(GoalService);
    private access = inject(AccessPolicyService);

    /** True while the one-time legacy upload runs — drives the sync notice. */
    readonly importing = signal(false);

    /** Flips to true once the first cloud fetch for the current user completes. */
    readonly dataLoaded = signal(false);

    private loadedForUser: string | null = null;
    private importedAt: string | null = null;

    constructor() {
        void this.initialize();

        this.supabase.auth.onAuthStateChange((event, session) => {
            if (event === 'SIGNED_OUT') {
                this.onSignOut();
            } else if (event === 'SIGNED_IN' && session) {
                // Defer out of the auth callback (supabase-js serializes calls
                // made inside onAuthStateChange).
                setTimeout(() => void this.loadForUser(session.user.id));
            }
        });

        // A failed startup load (offline) left loadedForUser null — retry the
        // full fetch once connectivity returns.
        window.addEventListener('online', () => {
            const session = this.auth.session();
            if (session && !this.loadedForUser) void this.loadForUser(session.user.id);
        });
    }

    private async initialize(): Promise<void> {
        await this.auth.authReady;
        const session = this.auth.session();
        if (session) await this.loadForUser(session.user.id);
    }

    /** Allow DemoModeService to trigger a fresh cloud fetch after demo exit. */
    async reload(): Promise<void> {
        const session = this.auth.session();
        if (!session) return;
        this.loadedForUser = null;
        await this.loadForUser(session.user.id);
    }

    private async loadForUser(userId: string): Promise<void> {
        await this.userSession.ready;
        if (this.userSession.userId() !== userId) return;
        const scope = this.access.capture();
        if (isCacheSuspended()) return;
        if (this.loadedForUser === userId) return;
        this.loadedForUser = userId;
        this.dataLoaded.set(false);

        // The cache belongs to whoever signed in last. A different user means
        // stale foreign data: wipe it before anything can read it.
        if (readCache<string>(CACHE_KEYS.owner) !== userId) {
            clearUserCache();
            this.repo.clearQueue();
            this.resetSignals();
            this.claimCache(userId);
        }

        try {
            // Normal cloud users do not wait for a settings request before the
            // history fetch. Only owner-proven legacy data needs this check first.
            const legacyTrades = readCache<Trade[]>(LEGACY_KEYS.trades);
            if (legacyTrades?.length && legacyTrades.every(t => t.userId === userId)) {
                await this.repo.flushQueue();
                this.userSession.assertCurrent(scope);
                const settings = await this.repo.fetchSettings();
                this.userSession.assertCurrent(scope);
                this.importedAt = settings?.importedAt ?? null;
                if (!this.importedAt) await this.runLegacyImport(scope);
            }

            const reads = [
                this.snapshot('user_settings', () => this.repo.fetchSettings(), settings => {
                    this.importedAt = settings?.importedAt ?? null;
                    if (settings) {
                        this.settingsService.hydrate(settings);
                        this.journalService.hydrateRules(settings.customRules);
                    }
                }),
                this.snapshot('trades', () => this.repo.fetchTrades(), trades => this.tradeService.hydrate(trades)),
                this.snapshot('journal_entries', () => this.repo.fetchNotes(), notes => this.journalService.hydrateNotes(notes)),
                this.snapshot('journal_templates', () => this.repo.fetchTemplates(), templates => this.journalService.hydrateTemplates(templates)),
                this.snapshot('trading_accounts', () => this.repo.fetchTradingAccounts(), accounts => this.tradingAccounts.hydrate(accounts)),
                this.snapshot('goals', () => this.repo.fetchGoals(), goals => this.goals.hydrate(goals, userId)),
            ];
            for (;;) {
                // Remember which writes this flush covers. A new edit queued
                // during the flush or any read invalidates only its own table.
                const versions = reads.map(read => this.repo.writeVersion(read.table));
                await this.repo.flushQueue();
                this.userSession.assertCurrent(scope);
                await Promise.all(reads.map((read, index) => read.refresh(versions[index])));
                this.userSession.assertCurrent(scope);
                if (!reads.every(read => read.isReady())) continue;
                for (const read of reads) read.apply();
                break;
            }

            // Now that we're demonstrably online, retry anything queued.
            await this.repo.flushQueue();
            this.userSession.assertCurrent(scope);
            this.dataLoaded.set(true);
        } catch (err) {
            if (!this.userSession.isCurrent(scope)) return;
            // Offline (or Supabase unreachable) — the cache-hydrated signals
            // keep the app usable; queued writes retry automatically.
            this.loadedForUser = null; // allow a later retry to re-run the load
            console.warn('Cloud data load failed — running from local cache.', err);
        }
    }

    private claimCache(userId: string): void {
        // The repo already migrated owner-known writes at startup. Leaving an
        // unclaimed queue beside a new owner would replay it as them on restart.
        const legacy = localStorage.getItem(CACHE_KEYS.queue);
        if (legacy !== null) {
            try {
                localStorage.setItem(`${CACHE_KEYS.queue}:unowned:${crypto.randomUUID()}`, legacy);
                localStorage.removeItem(CACHE_KEYS.queue);
            } catch {
                // Keep the original for manual recovery and leave the cache unowned.
                return;
            }
        }
        localStorage.setItem(CACHE_KEYS.owner, JSON.stringify(userId));
    }

    /** Keep only this startup's complete snapshots, never a shared stale-value cache. */
    private snapshot<T>(table: UserDataTable, fetch: () => Promise<T>, hydrate: (data: T) => void) {
        let loaded: { version: number; apply: () => void } | undefined;
        return {
            table,
            refresh: async (version: number) => {
                if (loaded?.version === version || version !== this.repo.writeVersion(table)) return;
                const data = await fetch();
                loaded = { version, apply: () => hydrate(data) };
            },
            isReady: () => loaded?.version === this.repo.writeVersion(table),
            apply: () => loaded!.apply(),
        };
    }

    /**
     * One-time upload of the pre-backend localStorage data. imported_at is
     * only set after every upload succeeded, so a failure (partial or not)
     * simply re-runs on the next login — upserts make that idempotent. The
     * legacy keys are never deleted here.
     */
    private async runLegacyImport(scope: UserOperation): Promise<void> {
        this.importing.set(true);
        try {
            const trades = readCache<Trade[]>(LEGACY_KEYS.trades) ?? [];
            const notes = readCache<DailyNote[]>(LEGACY_KEYS.notes) ?? [];
            const rules = readCache<string[]>(LEGACY_KEYS.rules);
            const templates = readCache<JournalTemplate[]>(LEGACY_KEYS.templates) ?? [];
            const rawBalance = localStorage.getItem(LEGACY_KEYS.startingBalance);
            const rawCommission = localStorage.getItem(LEGACY_KEYS.commission);

            await this.repo.importTrades(trades);
            this.userSession.assertCurrent(scope);
            await this.repo.importNotes(notes);
            this.userSession.assertCurrent(scope);
            await this.repo.importTemplates(templates);
            this.userSession.assertCurrent(scope);

            const settings = {
                startingBalance: rawBalance ? Number(rawBalance) : 25000,
                commissionPerContract: rawCommission ? Number(rawCommission) : 0.25,
                customRules: rules,
                importedAt: new Date().toISOString()
            };
            await this.repo.importSettings(settings);
            this.userSession.assertCurrent(scope);

            this.importedAt = settings.importedAt;
            this.settingsService.hydrate(settings);
            this.journalService.hydrateRules(rules);
        } finally {
            if (this.userSession.isCurrent(scope)) this.importing.set(false);
        }
    }

    private onSignOut(): void {
        if (isCacheSuspended()) return; // demo mode active — don't wipe demo data
        this.dataLoaded.set(false);
        clearUserCache();
        this.repo.clearQueue();
        // Once the legacy data lives in this user's account, the local copy is
        // redundant — and leaving it would let the NEXT user's import absorb it.
        // If the import never ran, it stays untouched.
        if (this.importedAt) clearLegacyData();
        this.loadedForUser = null;
        this.importedAt = null;
        this.importing.set(false);
        this.resetSignals();
    }

    private resetSignals(): void {
        this.tradeService.hydrate([]);
        this.journalService.hydrateNotes([]);
        this.journalService.hydrateRules(null);
        this.journalService.hydrateTemplates([]);
        this.settingsService.hydrate(null);
        this.tradingAccounts.hydrate([]);
        this.goals.hydrate([], null);
    }
}
