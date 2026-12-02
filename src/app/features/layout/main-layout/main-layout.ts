import { Component, computed, DestroyRef, effect, inject, signal } from '@angular/core';
import { CdkScrollable } from '@angular/cdk/scrolling';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { Sidebar } from '../sidebar/sidebar';
import { MobileNavComponent } from '../mobile-nav/mobile-nav.component';
import { Header } from '../header/header';
import { TradovateService } from '../../../core/services/tradovate.service';
import { SyncNoticeComponent } from '../../../shared/components/sync-notice/sync-notice.component';
import { DemoModeService } from '../../../core/services/demo-mode.service';
import { DemoBannerComponent } from '../../demo/demo-banner/demo-banner.component';
import { OnboardingDialogComponent } from '../../onboarding/onboarding-dialog.component';
import { UpgradePromptComponent } from '../../demo/upgrade-prompt/upgrade-prompt.component';
import { PerformanceAlertToastComponent } from '../../alerts/performance-alert-toast.component';
import { MarketAwarenessDrawerComponent } from '../../market-events/market-awareness-drawer.component';
import { LiveCoachService } from '../../live-coach/live-coach.service';
import { LiveCoachWidgetComponent } from '../../live-coach/live-coach-widget.component';
import { SessionAlertsService } from '../../alerts/session-alerts.service';

@Component({
  selector: 'app-main-layout',
  standalone: true,
  imports: [RouterOutlet, RouterLink, CdkScrollable, Sidebar, MobileNavComponent, Header, SyncNoticeComponent, DemoBannerComponent, OnboardingDialogComponent, UpgradePromptComponent, PerformanceAlertToastComponent, MarketAwarenessDrawerComponent, LiveCoachWidgetComponent],
  templateUrl: './main-layout.html',
  styleUrl: './main-layout.scss'
})
export class MainLayoutComponent {
    readonly coachExpanded = signal(false);
    readonly tradovate = inject(TradovateService);
    readonly demo = inject(DemoModeService);
    readonly access = inject(AccessPolicyService);
    private router = inject(Router);
    private url = toSignal(this.router.events.pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        map(event => event.urlAfterRedirects)
    ), { initialValue: this.router.url });
    readonly pageAllowed = computed(() => {
        const feature = this.access.featureForUrl(this.url());
        return !feature || this.access.canOpen(feature);
    });
    private readonly dismissedBrokers = signal<ReadonlySet<string>>(new Set());
    private readonly brokersNeedingAttention = computed(() => this.tradovate.expiredConnections()
        .filter(conn => !this.dismissedBrokers().has(conn.id)));
    readonly showBrokerNotice = computed(() => this.access.canOpen('broker') && !this.demo.active() &&
        this.access.featureForUrl(this.url()) !== 'broker' && this.brokersNeedingAttention().length > 0);

    constructor() {
        // Keep session bells alive across pages, independently of Settings UI.
        inject(SessionAlertsService).attach(inject(DestroyRef));
        // Construct once for the authenticated shell so coaching survives route changes.
        inject(LiveCoachService);
        effect(() => {
            if (this.demo.transitioning() || this.pageAllowed()) return;
            void this.router.navigate(['/upgrade'], {
                queryParams: { feature: this.access.featureForUrl(this.url()) }, replaceUrl: true
            });
        });
    }

    dismissBrokerNotice(): void {
        this.dismissedBrokers.update(ids => new Set([...ids, ...this.brokersNeedingAttention().map(conn => conn.id)]));
    }
}
