import { HttpClient, HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { vi } from 'vitest';
import { SupabaseService } from '../services/supabase.service';
import { UserOperation, UserSessionService } from '../services/user-session.service';
import { GATEWAY_ERROR_HEADER, JOURNAL_AUTH_HEADER } from './broker-gateway.contract';
import { BrokerGatewayError, PRELIVE_GATEWAY_URL, tradovateGatewayInterceptor, USE_PRELIVE_BROKER_GATEWAY } from './tradovate-gateway.interceptor';

const route = `${PRELIVE_GATEWAY_URL}/demo.tradovateapi.com/v1/auth/renewAccessToken`;

function setup(enabled = true) {
    const owner = signal<string | null>('A');
    let controller = new AbortController();
    const valid = (scope: UserOperation) => !scope.signal.aborted && owner() === scope.userId;
    const getSession = vi.fn(async () => ({ data: { session: { access_token: 'nvzn-fixture', user: { id: 'A' } } }, error: null }));
    TestBed.configureTestingModule({ providers: [
        provideHttpClient(withInterceptors([tradovateGatewayInterceptor])), provideHttpClientTesting(),
        { provide: USE_PRELIVE_BROKER_GATEWAY, useValue: enabled },
        { provide: SupabaseService, useValue: { client: { auth: { getSession } } } },
        { provide: UserSessionService, useValue: {
            userId: owner, capture: () => ({ userId: owner(), signal: controller.signal }), isCurrent: valid,
            assertCurrent: (scope: UserOperation) => { if (!valid(scope)) throw new Error('Session changed'); },
        } },
    ] });
    return { client: TestBed.inject(HttpClient), http: TestBed.inject(HttpTestingController), getSession, owner,
        switchOwner(id: string) { controller.abort(); controller = new AbortController(); owner.set(id); } };
}

const outbound = (http: HttpTestingController) => vi.waitFor(() => http.expectOne(route), { interval: 1, timeout: 250 });

describe('Tradovate prelive HTTP', () => {
    afterEach(() => TestBed.resetTestingModule());

    it('sends the fresh journal credential only to the versioned prelive gateway', async () => {
        const { client, http, getSession } = setup();
        const result = firstValueFrom(client.get(route, { headers: { Authorization: 'Bearer broker-fixture' } }));
        const req = await outbound(http);
        expect(req.request.headers.get('Authorization')).toBe('Bearer broker-fixture');
        expect(req.request.headers.get(JOURNAL_AUTH_HEADER)).toBe('Bearer nvzn-fixture');
        expect(req.request.redirect).toBe('error');
        expect(req.request.credentials).toBe('omit');
        req.flush({ accessToken: 'renewed-broker-fixture' });
        await expect(result).resolves.toEqual({ accessToken: 'renewed-broker-fixture' });

        for (const url of ['https://tv-proxy.nvzn-journal.com/demo.tradovateapi.com/v1/account/list',
            'https://tv-proxy-prelive.nvzn-journal.com/health', 'https://external.test/v2/data']) {
            const other = firstValueFrom(client.get(url));
            const untouched = http.expectOne(url);
            expect(untouched.request.headers.has(JOURNAL_AUTH_HEADER)).toBe(false);
            untouched.flush([]); await other;
        }
        expect(getSession).toHaveBeenCalledOnce();
        http.verify();
    });

    it('does not attach a journal token unless the preview build opts in', async () => {
        const { client, http, getSession } = setup(false);
        const result = firstValueFrom(client.get(route));
        const req = http.expectOne(route);
        expect(req.request.headers.has(JOURNAL_AUTH_HEADER)).toBe(false);
        expect(getSession).not.toHaveBeenCalled();
        req.flush({}); await result;
        http.verify();
    });

    it('distinguishes a stale NVZN login from an expired broker token', async () => {
        const { client, http } = setup();
        const gateway = firstValueFrom(client.get(route)).catch((error: unknown) => error);
        (await outbound(http)).flush({}, { status: 401, statusText: 'Unauthorized', headers: { [GATEWAY_ERROR_HEADER]: 'proxy_auth_required' } });
        const gatewayFailure = await gateway;
        expect(gatewayFailure).toMatchObject({ name: 'BrokerGatewayError', code: 'proxy_auth_required' });
        expect(gatewayFailure).not.toHaveProperty('status');

        const broker = firstValueFrom(client.get(route)).catch((error: unknown) => error);
        (await outbound(http)).flush({}, { status: 401, statusText: 'Unauthorized' });
        expect(await broker).toBeInstanceOf(HttpErrorResponse);
    });

    it('cancels on user switch and refuses a token for a different owner', async () => {
        const { client, http, switchOwner } = setup();
        const active = firstValueFrom(client.get(route)).catch((error: unknown) => error);
        const sent = await outbound(http);
        switchOwner('B');
        expect(await active).toMatchObject({ message: 'The session changed. Please try again.' });
        expect(sent.cancelled).toBe(true);
        await expect(firstValueFrom(client.get(route))).rejects.toMatchObject({ code: 'proxy_auth_required' });
        http.expectNone(route);
    });

    it('does not call the gateway if the journal session is missing', async () => {
        const { client, http, owner, getSession } = setup();
        owner.set(null);
        await expect(firstValueFrom(client.get(route))).rejects.toBeInstanceOf(BrokerGatewayError);
        http.expectNone(route);
        expect(getSession).not.toHaveBeenCalled();
    });
});
