import { afterNextRender, Component, computed, DestroyRef, ElementRef, Injector, signal, inject, viewChild } from '@angular/core';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { firstValueFrom, timeout } from 'rxjs';
import { TradovateService, TradovateConnection } from '../../../../core/services/tradovate.service';
import { SyncService } from '../../../../core/services/sync.service';
import { AccountSettingsService } from '../../../../core/services/account-settings.service';
import { DemoModeService } from '../../../../core/services/demo-mode.service';
import { UserSessionService } from '../../../../core/services/user-session.service';
import { BrokerSyncStatusComponent } from '../../sync-status/broker-sync-status.component';
import { BrokerPickerComponent } from '../../broker-picker/broker-picker.component';
import { BrokerId, TRADOVATE_BROKER } from '../../broker-picker/broker-catalog';
import { BrokerReconnectComponent } from '../broker-reconnect/broker-reconnect.component';

@Component({
    selector: 'app-tradovate-settings',
    standalone: true,
    imports: [ReactiveFormsModule, FormsModule, BrokerSyncStatusComponent, BrokerPickerComponent, BrokerReconnectComponent],
    templateUrl: './tradovate-settings.component.html',
    styleUrl: './tradovate-settings.component.scss'
})
export class TradovateSettingsComponent {
    private fb = inject(FormBuilder);
    private demo = inject(DemoModeService);
    tradovateService = inject(TradovateService);
    syncService = inject(SyncService);
    accountSettings = inject(AccountSettingsService);
    private readonly router = inject(Router);
    private session = inject(UserSessionService);
    private readonly injector = inject(Injector);
    private readonly destroyRef = inject(DestroyRef);
    private readonly addButton = viewChild<ElementRef<HTMLButtonElement>>('addButton');
    private readonly formHeading = viewChild<ElementRef<HTMLHeadingElement>>('formHeading');
    readonly selectedBroker = signal<'tradovate' | null>(null);
    readonly tradovateBroker = TRADOVATE_BROKER;

    configForm: FormGroup;
    showSecret = signal(false);
    isConnecting = signal(false);
    showAddConnection = signal(false);

    // Sync state
    syncError = signal<string | null>(null);
    connectionNotice = signal<string | null>(null);
    customFromDate = signal(this.defaultFromDate(30));
    activePreset = signal<number | null | undefined>(30);

    // Expose service signals — settings shows all non-removed connections (including disabled)
    readonly connections = computed(() => [...this.tradovateService.settingsConnections()]
        .sort((a, b) => this.priority(a) - this.priority(b) || (b.createdAt ?? '').localeCompare(a.createdAt ?? '')));
    isSyncing = this.syncService.isSyncing;
    syncLog = this.syncService.syncLog;
    syncProgress = this.syncService.syncProgress;

    constructor() {
        this.configForm = this.fb.group({
            connectionName: ['', Validators.required],
            environment: ['demo'],
            username: ['', Validators.required],
            password: ['', Validators.required]
        });
    }

    private defaultFromDate(daysAgo: number): string {
        return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    }

    setPreset(daysAgo: number | null): void {
        this.activePreset.set(daysAgo);
        if (daysAgo === null) {
            this.customFromDate.set('2020-01-01');
        } else {
            this.customFromDate.set(this.defaultFromDate(daysAgo));
        }
    }

    async startSync(): Promise<void> {
        if (this.isSyncing()) return;
        if (!this.demo.requireAccount('sync')) return;
        this.syncError.set(null);
        this.connectionNotice.set(null);
        const fromDate = new Date(this.customFromDate() + 'T00:00:00');
        try {
            await this.syncService.syncFrom(fromDate);
        } catch (err: any) {
            // SyncService owns the shared result, including targeted retries.
            if (!this.syncService.lastError()) this.syncError.set(err.message || 'Sync failed');
        }
    }

    toggleSecret(): void {
        this.showSecret.update(v => !v);
    }

    toggleAddConnection(): void {
        if (this.isConnecting()) return;
        this.showAddConnection.update(v => !v);
        this.selectedBroker.set(null);
        if (!this.showAddConnection()) {
            this.resetConnectionForm();
            this.focusAddButton();
        }
    }

    selectBroker(broker: BrokerId): void {
        if (this.isConnecting() || !this.showAddConnection()) return;
        if (broker !== 'tradovate') {
            void this.router.navigate(['/account/integrations', broker]);
            return;
        }
        this.selectedBroker.set(broker);
        afterNextRender(() => this.formHeading()?.nativeElement.focus(), { injector: this.injector });
    }

    backToBrokers(): void {
        if (this.isConnecting()) return;
        this.resetConnectionForm();
        this.selectedBroker.set(null);
    }

    private resetConnectionForm(): void {
        this.configForm.reset({ connectionName: '', environment: 'demo', username: '', password: '' });
        this.showSecret.set(false);
    }

    private focusAddButton(): void {
        if (this.destroyRef.destroyed) return;
        afterNextRender(() => this.addButton()?.nativeElement.focus(), { injector: this.injector });
    }

    async connect(): Promise<void> {
        if (this.selectedBroker() !== 'tradovate' || !this.showAddConnection()) return;
        if (!this.demo.requireAccount('connect')) return;
        if (!this.configForm.valid || this.isConnecting()) return;
        const scope = this.session.capture();
        this.isConnecting.set(true);
        this.syncError.set(null);
        this.connectionNotice.set(null);
        const values = this.configForm.value;
        this.configForm.patchValue({ password: '' });
        this.showSecret.set(false);
        let readyToImport: string | undefined;
        try {
            const { connectionId } = await firstValueFrom(this.tradovateService.simpleLogin(
                values.username,
                values.password,
                values.connectionName || 'Tradovate Account',
                values.environment || 'demo'
            ).pipe(timeout(30_000)));
            this.session.assertCurrent(scope);
            const conn = this.tradovateService.connections().find(c => c.id === connectionId);
            if (!conn) throw new Error('Connection changed. Please reconnect.');
            this.showAddConnection.set(false);
            this.selectedBroker.set(null);
            this.resetConnectionForm();
            // Sign-in and discovery are separate: a failed report shouldn't
            // send the trader back through the broker password form.
            const accounts = await firstValueFrom(this.tradovateService.getAccountsForConnection(conn).pipe(timeout(30_000)));
            this.session.assertCurrent(scope);
            if (!accounts.some(account => account.active !== false)) {
                this.connectionNotice.set('Connected, but Tradovate did not return any active accounts. Check the environment or import a statement.');
            } else if (this.isSyncing()) {
                this.connectionNotice.set('Connected. Another import is running. Import trades after it finishes.');
            } else {
                readyToImport = connectionId;
            }
        } catch (err) {
            if (this.session.isCurrent(scope)) this.syncError.set(err instanceof Error ? err.message : 'Connection failed. Please try again.');
        } finally {
            this.isConnecting.set(false);
            if (!this.showAddConnection()) this.focusAddButton();
        }
        if (!readyToImport || !this.session.isCurrent(scope)) return;
        try { await this.syncService.syncConnection(readyToImport); }
        catch (err) {
            if (this.session.isCurrent(scope) && !this.syncService.lastError()) {
                this.syncError.set(err instanceof Error ? err.message : 'Could not start the import. Please try again.');
            }
        }
    }

    disconnectConnection(connectionId: string): void {
        if (confirm('Disconnect this broker? All saved accounts, balances and trades will remain available.')) {
            this.tradovateService.removeConnection(connectionId);
        }
    }

    toggleConnectionDisabled(conn: TradovateConnection): void {
        if (conn.disabled) {
            this.tradovateService.enableConnection(conn.id);
        } else {
            this.tradovateService.disableConnection(conn.id);
        }
    }

    private priority(conn: TradovateConnection): number { return conn.disabled ? 2 : conn.token ? 0 : 1; }

    getConnectionEnvironment(conn: TradovateConnection): string {
        return conn.config.environment === 'live' ? 'Live' : 'Simulation';
    }

    activeAccountCount(conn: TradovateConnection): number {
        return conn.accounts.filter(a => a.active !== false).length;
    }

    formatDate(dateString: string): string {
        return new Date(dateString).toLocaleString();
    }
}
