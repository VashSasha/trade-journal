import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import type { UserOperation } from '../../../core/services/user-session.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import { OPTIONS_BROKER_CATALOG, type OptionsBrokerId } from '../broker-picker/broker-catalog';
import { type PilotStatus, RobinhoodPilotService } from '../robinhood-pilot/robinhood-pilot.service';

interface OptionsConnection {
    broker: typeof OPTIONS_BROKER_CATALOG[OptionsBrokerId];
    phase: Exclude<PilotStatus['phase'], 'connect'>;
    accountCount: number;
}

@Component({
    selector: 'app-options-broker-connections',
    standalone: true,
    imports: [RouterLink],
    providers: [RobinhoodPilotService],
    templateUrl: './options-broker-connections.component.html',
    styleUrl: './options-broker-connections.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OptionsBrokerConnectionsComponent implements OnInit {
    private readonly api = inject(RobinhoodPilotService);
    private readonly activity = inject(OptionsActivityService);
    private readonly access = inject(AccessPolicyService);
    private readonly lifetime = new AbortController();
    private readonly result = signal<{ scope: UserOperation; rows: OptionsConnection[]; incomplete: boolean } | null>(null);

    readonly loading = signal(false);
    readonly view = computed(() => {
        const result = this.result();
        return result && this.activity.allowed() && this.access.isCurrent(result.scope) ? result : null;
    });
    readonly labels = { connected: 'Connected', reconnect: 'Reconnect needed', disconnecting: 'Disconnecting' } as const;

    constructor() {
        inject(DestroyRef).onDestroy(() => this.lifetime.abort());
    }

    ngOnInit(): void { void this.refresh(); }

    async refresh(): Promise<void> {
        if (this.loading() || !this.activity.allowed() || this.lifetime.signal.aborted) return;
        let scope: UserOperation;
        try { scope = this.access.capture(); } catch { return; }
        const signal = AbortSignal.any([scope.signal, this.lifetime.signal]);
        const current = () => !signal.aborted && this.activity.allowed() && this.access.isCurrent(scope);
        this.loading.set(true);
        const rows: OptionsConnection[] = [];
        let incomplete = false;
        try {
            // Discovery uses the same plan/origin checks as Add broker. Status
            // is independent of whether the user has ever imported trades.
            for (const id of await this.activity.availableBrokers()) {
                if (!current()) return;
                try {
                    // Both providers share a server-side per-user operation lease.
                    const status = await this.api.status(id, signal);
                    if (status.phase !== 'connect') {
                        rows.push({ broker: OPTIONS_BROKER_CATALOG[id], phase: status.phase, accountCount: status.accounts.length });
                    }
                } catch { incomplete = true; }
            }
        } catch { incomplete = true; }
        finally {
            if (current()) this.result.set({ scope, rows, incomplete });
            if (!this.lifetime.signal.aborted) this.loading.set(false);
        }
    }
}
