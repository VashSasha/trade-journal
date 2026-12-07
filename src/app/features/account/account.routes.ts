import { Routes } from '@angular/router';
import { planGuard } from '../../core/guards/plan.guard';

/** Route-backed settings sections stay directly linkable as the list grows. */
export const ACCOUNT_ROUTES: Routes = [
    {
        path: '',
        loadComponent: () => import('./account.component').then(m => m.AccountComponent),
        children: [
            { path: '', redirectTo: 'profile', pathMatch: 'full' },
            {
                path: 'getting-started',
                loadComponent: () => import('../onboarding/getting-started.component')
                    .then(m => m.GettingStartedComponent)
            },
            {
                path: 'profile',
                loadComponent: () => import('./sections/account-profile/account-profile.component')
                    .then(m => m.AccountProfileComponent)
            },
            {
                path: 'sign-in',
                loadComponent: () => import('./sections/account-connections/account-connections.component')
                    .then(m => m.AccountConnectionsComponent)
            },
            {
                path: 'plan',
                loadComponent: () => import('./sections/account-plan/account-plan.component')
                    .then(m => m.AccountPlanComponent)
            },
            {
                path: 'integrations',
                pathMatch: 'full',
                canActivate: [planGuard('broker')],
                loadComponent: () => import('../integrations/settings-page/settings-page.component')
                    .then(m => m.SettingsPageComponent)
            },
            // Intentionally unlisted. The server also checks the preview origin and broker plan.
            ...(['robinhood', 'webull'] as const).map(optionsBroker => ({
                path: `integrations/${optionsBroker}`,
                data: { optionsBroker },
                canActivate: [planGuard('broker')],
                loadComponent: () => import('../integrations/robinhood-pilot/robinhood-pilot.component')
                    .then(m => m.RobinhoodPilotComponent)
            })),
            {
                path: 'alerts',
                loadComponent: () => import('./sections/account-alerts/account-alerts.component')
                    .then(m => m.AccountAlertsComponent)
            },
            {
                path: 'ai',
                loadComponent: () => import('../ai-settings/ai-settings.component').then(m => m.AiSettingsComponent)
            },
            {
                path: 'appearance',
                loadComponent: () => import('./sections/account-appearance/account-appearance.component')
                    .then(m => m.AccountAppearanceComponent)
            },
            {
                path: 'data',
                loadComponent: () => import('./sections/account-danger/account-danger.component')
                    .then(m => m.AccountDangerComponent)
            }
        ]
    }
];
