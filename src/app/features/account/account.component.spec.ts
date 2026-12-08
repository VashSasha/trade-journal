import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../core/services/access-policy.service';
import { AuthService } from '../../core/services/auth.service';
import { AccountComponent } from './account.component';
import { AccountService } from './account.service';

@Component({ standalone: true, template: '' })
class SettingsSectionStub {}

afterEach(() => TestBed.resetTestingModule());

it('prioritizes workspace links and keeps the mobile section picker in sync with deep links', async () => {
    TestBed.configureTestingModule({ providers: [
        provideRouter([{ path: 'account', component: AccountComponent, children: [
            { path: 'integrations/webull', component: SettingsSectionStub },
            { path: 'alerts', component: SettingsSectionStub },
        ] }]),
        { provide: AuthService, useValue: { authReady: Promise.resolve() } },
        { provide: AccessPolicyService, useValue: { canOpen: () => true } },
    ] });
    TestBed.overrideComponent(AccountComponent, { set: { providers: [
        { provide: AccountService, useValue: { loadIdentities: vi.fn(async () => undefined) } },
    ] } });
    const harness = await RouterTestingHarness.create('/account/integrations/webull');
    const root = harness.routeNativeElement!;
    const select = root.querySelector<HTMLSelectElement>('[aria-label="Settings section"]')!;
    expect(root.querySelector('nav a')?.textContent?.trim()).toBe('Connections');
    expect(select.value).toBe('integrations');

    select.value = 'alerts';
    select.dispatchEvent(new Event('change'));
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/account/alerts');
    expect(select.value).toBe('alerts');
    await harness.navigateByUrl('/account/integrations/webull');
    expect(select.value).toBe('integrations');
});
