import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { TradeStats } from '../../../../core/models/trade.model';
import { EquityCurveChartComponent, EquityData } from '../../../../shared/components/equity-curve-chart/equity-curve-chart.component';

@Component({
    selector: 'app-performance-charts',
    standalone: true,
    imports: [EquityCurveChartComponent],
    templateUrl: './performance-charts.component.html',
    styleUrl: './performance-charts.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PerformanceChartsComponent {
    readonly equityData = input.required<EquityData>();
    readonly winLossStats = input.required<TradeStats>();
    readonly breakEven = computed(() => {
        const { closedTrades, winningTrades, losingTrades } = this.winLossStats();
        return closedTrades - winningTrades - losingTrades;
    });
}
