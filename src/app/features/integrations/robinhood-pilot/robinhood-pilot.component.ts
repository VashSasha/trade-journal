import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { OPTIONS_BROKER_CATALOG } from '../broker-picker/broker-catalog';
import { type PilotImport, type PilotStatus, RobinhoodPilotService } from './robinhood-pilot.service';

@Component({
    selector: 'app-robinhood-pilot',
    standalone: true,
    providers: [RobinhoodPilotService],
    imports: [RouterLink],
    templateUrl: './robinhood-pilot.component.html',
    styleUrl: './robinhood-pilot.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RobinhoodPilotComponent implements OnInit {
    private readonly api = inject(RobinhoodPilotService);
    private readonly document = inject(DOCUMENT);
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    private readonly broker = this.route.snapshot.data['optionsBroker'] === 'webull' ? 'webull' : 'robinhood';

    readonly workspaceUrl = '/account/integrations';
    readonly brokerName = OPTIONS_BROKER_CATALOG[this.broker].name;
    readonly status = signal<PilotStatus | null>(null);
    readonly busy = signal<'status' | 'connect' | 'import' | 'disconnect' | null>(null);
    readonly error = signal<string | null>(null);
    readonly agreed = signal(false);
    readonly confirmDisconnect = signal(false);
    readonly selectedId = signal('');
    readonly startDate = signal('');
    readonly endDate = signal('');
    readonly report = signal<PilotImport | null>(null);
    readonly account = computed(() => this.status()?.accounts.find(account => account.id === this.selectedId()));
    readonly canImport = computed(() => {
        const max = this.account()?.syncedThrough;
        const start = this.startDate();
        const end = this.endDate();
        return this.status()?.phase === 'connected' && !!max && !!start && !!end && start <= end && end <= max &&
            Date.parse(end) - Date.parse(start) < 31 * 86_400_000;
    });

    ngOnInit(): void {
        // Portal query params are not proof of ownership or even of a completed link.
        if (['status', 'connection_id', 'status_code', 'error_code'].some(key => this.route.snapshot.queryParamMap.has(key))) {
            void this.router.navigate([], { relativeTo: this.route, queryParams: {}, replaceUrl: true });
        }
        void this.refresh();
    }

    async refresh(): Promise<void> {
        await this.run('status', () => this.loadStatus());
    }

    async connect(): Promise<void> {
        const terms = this.status()?.termsVersion;
        if (!terms || !this.agreed()) return;
        await this.run('connect', async () => {
            const url = await this.api.connect(this.broker, terms);
            this.agreed.set(false);
            if (url) this.document.location.assign(url);
            else await this.loadStatus();
        });
    }

    select(id: string): void {
        this.selectedId.set(id);
        this.report.set(null);
        const syncedThrough = this.account()?.syncedThrough;
        this.endDate.set(syncedThrough ?? '');
        if (!syncedThrough) { this.startDate.set(''); return; }
        const start = new Date(`${syncedThrough}T00:00:00Z`);
        start.setUTCDate(start.getUTCDate() - 29);
        const earliest = this.account()?.firstTransactionDate;
        const suggested = start.toISOString().slice(0, 10);
        this.startDate.set(earliest && earliest > suggested && earliest <= syncedThrough ? earliest : suggested);
    }

    async importWindow(): Promise<void> {
        if (!this.canImport()) return;
        await this.run('import', async () => {
            this.report.set(null);
            this.report.set(await this.api.importWindow(this.broker, this.selectedId(), this.startDate(), this.endDate()));
        });
    }

    async disconnect(): Promise<void> {
        if (!this.status()?.canDisconnect || !this.confirmDisconnect()) return;
        await this.run('disconnect', async () => {
            this.status.set(await this.api.disconnect(this.broker));
            this.confirmDisconnect.set(false);
            this.select('');
        });
    }

    private async loadStatus(): Promise<void> {
        const status = await this.api.status(this.broker);
        const previous = this.account();
        const keep = status.accounts.find(account => account.id === this.selectedId());
        this.confirmDisconnect.set(false);
        this.status.set(status);
        if (!keep || keep.syncedThrough !== previous?.syncedThrough) this.select(keep?.id ?? status.accounts[0]?.id ?? '');
    }

    private async run(action: NonNullable<ReturnType<typeof this.busy>>, callback: () => Promise<void>): Promise<void> {
        if (this.busy()) return;
        this.error.set(null);
        this.busy.set(action);
        try { await callback(); }
        catch (err) {
            if (action === 'status') { this.status.set(null); this.select(''); this.agreed.set(false); }
            this.error.set(err instanceof Error ? err.message : `Couldn’t check your ${this.brokerName} connection.`);
        }
        finally { this.busy.set(null); }
    }
}
