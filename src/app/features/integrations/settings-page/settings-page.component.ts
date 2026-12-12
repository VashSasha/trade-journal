import { Component } from '@angular/core';
import { TradovateSettingsComponent } from '../components/tradovate-settings/tradovate-settings.component';
import { ImportTradesComponent } from '../import-trades/import-trades.component';
import { OptionsBrokerConnectionsComponent } from '../options-broker-connections/options-broker-connections.component';

/** Layout shell for broker connections and statement imports. */
@Component({
    selector: 'app-settings-page',
    standalone: true,
    imports: [TradovateSettingsComponent, OptionsBrokerConnectionsComponent, ImportTradesComponent],
    templateUrl: './settings-page.component.html',
    styleUrl: './settings-page.component.scss'
})
export class SettingsPageComponent {}
