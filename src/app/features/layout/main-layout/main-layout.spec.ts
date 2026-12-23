import { Component, NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterLink, RouterOutlet } from '@angular/router';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { DemoModeService } from '../../../core/services/demo-mode.service';
import { TradovateService } from '../../../core/services/tradovate.service';
import { SessionAlertsService } from '../../alerts/session-alerts.service';
import { RecentTradesComponent } from '../../dashboard/components/recent-trades/recent-trades.component';
import { LiveCoachService } from '../../live-coach/live-coach.service';
import { MainLayoutComponent } from './main-layout';

@Component({ template: '', standalone: true })
class Destination {}

describe('workspace navigation', () => {
    beforeEach(() => {
        TestBed.configureTestingModule({ providers: [
            provideRouter([
                { path: 'dashboard', component: Destination },
                { path: 'journal/trades', component: Destination },
            ]),
            { provide: AccessPolicyService, useValue: { featureForUrl: () => null, canOpen: () => false } },
            { provide: DemoModeService, useValue: { active: () => false, transitioning: () => false } },
            { provide: TradovateService, useValue: {} },
            { provide: SessionAlertsService, useValue: { attach: () => undefined } },
            { provide: LiveCoachService, useValue: {} },
        ] }).overrideComponent(MainLayoutComponent, {
            set: { imports: [RouterLink, RouterOutlet], schemas: [NO_ERRORS_SCHEMA] },
        });
    });

    it('links from Recent Trades to the entire trade list, not the default daily view', () => {
        const fixture = TestBed.createComponent(RecentTradesComponent);
        fixture.componentRef.setInput('trades', []);
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.recent-trades__view-all').getAttribute('href')).toBe('/journal/trades');
    });

    it('starts a new page at the top but preserves the scroll position during filtering', async () => {
        const fixture = TestBed.createComponent(MainLayoutComponent);
        fixture.detectChanges();
        const router = TestBed.inject(Router);
        const content: HTMLElement = fixture.nativeElement.querySelector('main');
        await router.navigateByUrl('/dashboard');
        content.scrollTop = 1165;
        await router.navigateByUrl('/journal/trades');
        expect(content.scrollTop).toBe(0);
        content.scrollTop = 320;
        await router.navigateByUrl('/journal/trades?asset=futures');
        expect(content.scrollTop).toBe(320);
    });
});
