import { ChangeDetectionStrategy, Component, inject, OnInit } from '@angular/core';
import { RouterLink } from '@angular/router';
import { RobinhoodPilotService } from '../robinhood-pilot/robinhood-pilot.service';

@Component({
    selector: 'app-options-broker-connections',
    standalone: true,
    imports: [RouterLink],
    templateUrl: './options-broker-connections.component.html',
    styleUrl: './options-broker-connections.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OptionsBrokerConnectionsComponent implements OnInit {
    private readonly api = inject(RobinhoodPilotService);
    readonly loading = this.api.refreshingConnections;
    readonly view = this.api.connectionView;
    readonly labels = { connected: 'Connected', reconnect: 'Reconnect needed', disconnecting: 'Disconnecting' } as const;

    ngOnInit(): void { void this.api.loadConnections(); }

    refresh(): void { void this.api.loadConnections(true); }
}
