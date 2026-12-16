import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { SupabaseService } from '../../../core/services/supabase.service';
import type { UserOperation } from '../../../core/services/user-session.service';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import type { OptionsBrokerId } from '../broker-picker/broker-catalog';
import { TradovateSettingsComponent } from '../components/tradovate-settings/tradovate-settings.component';
import { ImportTradesComponent } from '../import-trades/import-trades.component';
import { RobinhoodPilotComponent } from '../robinhood-pilot/robinhood-pilot.component';
import { type PilotStatus, RobinhoodPilotService } from '../robinhood-pilot/robinhood-pilot.service';
import { SettingsPageComponent } from './settings-page.component';

@Component({ selector: 'app-tradovate-settings', standalone: true, template: '<h2>Connections</h2><p>Tradovate fixture</p>' })
class TradovateSettingsStub {}
@Component({ selector: 'app-import-trades', standalone: true, template: '' })
class ImportTradesStub {}
@Component({ standalone: true, template: '' })
class OtherPageStub {}

const integrations = 'account/integrations';
const connected: PilotStatus = { phase: 'connected', termsVersion: 'test', accounts: [] };
type StatusResult = { data: PilotStatus | null; error: object | null };
const ok = (data: PilotStatus) => ({ data, error: null });

function setup(
    readStatus: (broker: OptionsBrokerId, action: string) => StatusResult | Promise<StatusResult>,
    available: OptionsBrokerId[] = ['robinhood', 'webull'],
    canDiscover = true,
    overviewError: () => Response | undefined = () => undefined,
) {
    const owner = signal('trader');
    let session = new AbortController();
    const invoke = vi.fn(async (name: string, options: { body: { action: string; broker?: OptionsBrokerId }; signal?: AbortSignal }) => {
        expect(name).toBe('robinhood-pilot');
        if (options.body.action === 'connection-overview') {
            const error = overviewError();
            if (error) return { data: null, error: { context: error } };
            const data = await Promise.all(available.map(async broker => {
                const { data: status } = await readStatus(broker, 'status');
                return { broker, phase: status?.phase ?? null, accountCount: status?.accounts.length ?? 0 };
            }));
            return { data, error: null };
        }
        return await readStatus(options.body.broker ?? 'robinhood', options.body.action);
    });
    TestBed.configureTestingModule({ providers: [
        provideRouter([
            { path: integrations, component: SettingsPageComponent },
            { path: `${integrations}/robinhood`, component: RobinhoodPilotComponent },
            { path: `${integrations}/webull`, component: RobinhoodPilotComponent, data: { optionsBroker: 'webull' } },
            { path: 'other', component: OtherPageStub },
        ]),
        { provide: AccessPolicyService, useValue: {
            capture: () => ({ userId: owner(), signal: session.signal }),
            isCurrent: (scope: UserOperation) => scope.userId === owner() && !scope.signal.aborted,
        } },
        { provide: OptionsActivityService, useValue: { allowed: () => true, canDiscoverBrokers: () => canDiscover } },
        { provide: SupabaseService, useValue: { client: { functions: { invoke } } } },
    ] });
    TestBed.overrideComponent(SettingsPageComponent, {
        remove: { imports: [TradovateSettingsComponent, ImportTradesComponent] },
        add: { imports: [TradovateSettingsStub, ImportTradesStub] },
    });
    return { invoke, switchSession: () => { session.abort(); session = new AbortController(); owner.set('next-trader'); } };
}

const manage = (harness: RouterTestingHarness, name: string) => harness.routeNativeElement?.querySelector<HTMLAnchorElement>(`a[aria-label="Manage ${name}"]`);

afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });

describe('broker connections overview', () => {
    it('shows both linked brokers on return to Connections, even before any account history is available', async () => {
        const { invoke } = setup(() => ok(connected));
        const harness = await RouterTestingHarness.create(`/${integrations}/robinhood`);
        harness.routeNativeElement!.querySelector<HTMLAnchorElement>('a')!.click();
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(manage(harness, 'Robinhood')?.getAttribute('href')).toBe(`/${integrations}/robinhood`);
            expect(manage(harness, 'Webull US')?.getAttribute('href')).toBe(`/${integrations}/webull`);
        });
        expect(harness.routeNativeElement?.textContent).toContain('Tradovate fixture');
        expect(harness.routeNativeElement?.textContent).toContain('Waiting for accounts');
        expect(invoke.mock.calls.map(([, { body }]) => body)).toEqual([
            { action: 'status' }, { action: 'connection-overview' },
        ]);
    });

    it('keeps the section visible from the first check through a confirmed empty state', async () => {
        let finish!: (result: StatusResult) => void;
        const read = new Promise<StatusResult>(resolve => { finish = resolve; });
        const { invoke } = setup(broker => broker === 'webull' ? read : ok({ ...connected, phase: 'connect' }));
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        const section = harness.routeNativeElement?.querySelector('.options-connections');
        expect(section?.querySelector('h3')?.textContent).toBe('Options connections');
        expect(section?.textContent).toContain('Checking options connections…');
        expect(section?.textContent).not.toContain('No options brokers connected');
        expect(invoke.mock.calls.map(([, { body }]) => body)).toEqual([{ action: 'connection-overview' }]);
        finish(ok({ ...connected, phase: 'connect' }));
        await TestBed.inject(RobinhoodPilotService).loadConnections();
        harness.detectChanges();
        expect(harness.routeNativeElement?.querySelector('.options-connections')).toBe(section);
        expect(section?.getAttribute('aria-busy')).toBe('false');
        expect(section?.textContent).toContain('No options brokers connected');
    });

    it('reuses fresh summaries, then keeps them visible while coalescing a stale refresh', async () => {
        let now = Date.now();
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let read = () => Promise.resolve(ok(connected));
        const { invoke } = setup(() => read(), ['webull']);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        const service = TestBed.inject(RobinhoodPilotService);
        await service.loadConnections();
        expect(invoke).toHaveBeenCalledOnce();

        now += 59_999;
        await harness.navigateByUrl('/other');
        await harness.navigateByUrl(`/${integrations}`);
        expect(manage(harness, 'Webull US')).not.toBeNull();
        expect(invoke).toHaveBeenCalledOnce();

        now += 1;
        let finish!: (result: ReturnType<typeof ok>) => void;
        const waiting = new Promise<ReturnType<typeof ok>>(resolve => { finish = resolve; });
        read = () => waiting;
        await harness.navigateByUrl('/other');
        await harness.navigateByUrl(`/${integrations}`);
        const refresh = service.loadConnections();
        expect(service.loadConnections()).toBe(refresh);
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(manage(harness, 'Webull US')).not.toBeNull();
        expect(harness.routeNativeElement?.querySelector('.options-connections')?.getAttribute('aria-busy')).toBe('true');
        finish(ok({ ...connected, phase: 'reconnect' }));
        await refresh;
        harness.detectChanges();
        expect(harness.routeNativeElement?.textContent).toContain('Reconnect needed');
        expect(invoke).toHaveBeenCalledTimes(2);
    });

    it.each(['connect', 'reconnect'] as const)('shows a verified %s immediately on return from the portal', async phase => {
        let remoteStatus: PilotStatus = { ...connected, phase };
        const { invoke } = setup(() => ok(remoteStatus), ['webull']);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        const service = TestBed.inject(RobinhoodPilotService);
        await service.loadConnections();

        remoteStatus = connected;
        const page = await harness.navigateByUrl(`/${integrations}/webull?status=SUCCESS`, RobinhoodPilotComponent);
        await vi.waitFor(() => expect(page.status()?.phase).toBe('connected'));
        await harness.navigateByUrl(`/${integrations}`);
        expect(manage(harness, 'Webull US')).not.toBeNull();
        expect(harness.routeNativeElement?.textContent).toContain('Connected');
        expect(harness.routeNativeElement?.textContent).not.toContain('Reconnect needed');
        expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('immediately shows disconnecting and removes the row on the next verified status', async () => {
        let finish!: (result: StatusResult) => void;
        let pendingStatus: Promise<StatusResult> | undefined;
        const { invoke } = setup((_broker, action) => action === 'disconnect'
            ? ok({ ...connected, phase: 'disconnecting' }) : pendingStatus ?? ok({ ...connected, canDisconnect: true }), ['webull']);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        const service = TestBed.inject(RobinhoodPilotService);
        await service.loadConnections();
        const page = await harness.navigateByUrl(`/${integrations}/webull`, RobinhoodPilotComponent);
        await vi.waitFor(() => expect(page.status()?.canDisconnect).toBe(true));
        page.confirmDisconnect.set(true);
        await page.disconnect();
        pendingStatus = new Promise(resolve => { finish = resolve; });
        await harness.navigateByUrl(`/${integrations}`);
        const refresh = service.loadConnections();
        expect(harness.routeNativeElement?.textContent).toContain('Disconnecting');
        expect(invoke.mock.calls.at(-1)?.[1].body.action).toBe('connection-overview');
        finish(ok({ ...connected, phase: 'connect' }));
        await refresh;
        harness.detectChanges();
        expect(manage(harness, 'Webull US')).toBeNull();
        expect(harness.routeNativeElement?.textContent).toContain('No options brokers connected');
    });

    it('keeps reconnect links visible but skips brokers that were never linked', async () => {
        setup(broker => ok({ ...connected, phase: broker === 'robinhood' ? 'reconnect' : 'connect' }));
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(harness.routeNativeElement?.textContent).toContain('Reconnect needed');
        });
        expect(manage(harness, 'Robinhood')).not.toBeNull();
        expect(manage(harness, 'Webull US')).toBeNull();
    });

    it('keeps successful results when another broker fails and allows a retry', async () => {
        let webullAvailable = false;
        const { invoke } = setup(broker => broker === 'webull' && !webullAvailable
            ? { data: null, error: { message: 'preview unavailable' } } : ok(connected));
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(harness.routeNativeElement?.textContent).toContain('Some connections couldn’t be checked.');
        });
        expect(manage(harness, 'Robinhood')).not.toBeNull();
        expect(manage(harness, 'Webull US')).toBeNull();
        await harness.navigateByUrl('/other');
        await harness.navigateByUrl(`/${integrations}`);
        expect(invoke).toHaveBeenCalledOnce();
        webullAvailable = true;
        harness.routeNativeElement!.querySelector<HTMLButtonElement>('.options-connections__notice button')!.click();
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(manage(harness, 'Webull US')).not.toBeNull();
            expect(harness.routeNativeElement?.textContent).not.toContain('Some connections couldn’t be checked.');
        });
        expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('makes no discovery request outside preview hosts', async () => {
        const { invoke } = setup(() => ok(connected), [], false);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        await harness.fixture.whenStable();
        expect(invoke).not.toHaveBeenCalled();
        expect(harness.routeNativeElement?.querySelector('.options-connections')).toBeNull();
    });

    it('hides the section only after confirming no eligible brokers', async () => {
        const { invoke } = setup(() => ok(connected), []);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        await TestBed.inject(RobinhoodPilotService).loadConnections();
        harness.detectChanges();
        expect(invoke).toHaveBeenCalledOnce();
        expect(harness.routeNativeElement?.querySelector('.options-connections')).toBeNull();
    });

    it.each([401, 403])('clears stale connections when status returns %i', async status => {
        let denied = false;
        setup(() => ok(connected), ['webull'], true, () => denied ? new Response(null, { status }) : undefined);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        const api = TestBed.inject(RobinhoodPilotService);
        await api.loadConnections();
        harness.detectChanges();
        expect(manage(harness, 'Webull US')).not.toBeNull();
        denied = true;
        await api.loadConnections(true);
        harness.detectChanges();
        expect(manage(harness, 'Webull US')).toBeNull();
        expect(harness.routeNativeElement?.textContent).toContain('Couldn’t check your options connections.');
        expect(harness.routeNativeElement?.textContent).not.toContain('No options brokers connected');
    });

    it('aborts and ignores overview results from a previous session', async () => {
        let finish!: (result: StatusResult) => void;
        const pending = new Promise<StatusResult>(resolve => { finish = resolve; });
        const { invoke, switchSession } = setup(() => pending);
        const harness = await RouterTestingHarness.create(`/${integrations}`);
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
        switchSession();
        expect(invoke.mock.calls[0][1].signal?.aborted).toBe(true);
        finish(ok(connected));
        await vi.waitFor(() => {
            harness.detectChanges();
            expect(harness.routeNativeElement?.textContent).not.toContain('Checking options connections…');
        });
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(manage(harness, 'Robinhood')).toBeNull();
    });
});
