import { Component, input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { AccountSettingsService } from '../../../../core/services/account-settings.service';
import { EquityCurveChartComponent, EquityData } from '../../../../shared/components/equity-curve-chart/equity-curve-chart.component';
import { PerformanceChartsComponent } from './performance-charts.component';

@Component({ selector: 'app-equity-curve-chart', standalone: true, template: '' })
class CurveProbe {
    readonly equityData = input.required<EquityData>();
    readonly baseline = input.required<number>();
}

describe('Dashboard performance', () => {
    function setup() {
        TestBed.configureTestingModule({ providers: [
            { provide: AccountSettingsService, useValue: { startingBalance: () => 25_000 } },
        ] }).overrideComponent(PerformanceChartsComponent, {
            remove: { imports: [EquityCurveChartComponent] }, add: { imports: [CurveProbe] },
        });
        const fixture = TestBed.createComponent(PerformanceChartsComponent);
        fixture.componentRef.setInput('equityData', { labels: ['Start', 'Now'], values: [54_000, 53_999] });
        fixture.componentRef.setInput('winLossStats', { closedTrades: 4, winningTrades: 2, losingTrades: 1, openTrades: 2 });
        fixture.detectChanges();
        return fixture;
    }

    it('colors the curve from the displayed window, including after changing accounts', () => {
        const fixture = setup();
        const curve: CurveProbe = fixture.debugElement.query(By.directive(CurveProbe)).componentInstance;
        expect(curve.baseline()).toBe(54_000);
        fixture.componentRef.setInput('equityData', { labels: ['Start'], values: [0] });
        fixture.detectChanges();
        expect(curve.baseline()).toBe(0);
    });

    it('shows counts for all closed outcomes, including break-even, and an explicit empty state', () => {
        const fixture = setup();
        const text = () => (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
        expect(text()).toMatch(/Wins\s*2/);
        expect(text()).toMatch(/Losses\s*1/);
        expect(text()).toMatch(/Break-even\s*1/);
        fixture.componentRef.setInput('winLossStats', { closedTrades: 0, winningTrades: 0, losingTrades: 0 });
        fixture.detectChanges();
        expect(text()).toContain('No closed trades');
        expect(text()).not.toContain('Wins');
    });
});
