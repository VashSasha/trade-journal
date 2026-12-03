import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject, InjectionToken } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { SupabaseService } from '../services/supabase.service';
import { UserSessionService } from '../services/user-session.service';
import { GATEWAY_ERROR_HEADER, GATEWAY_ERRORS, GATEWAY_PREFIX, JOURNAL_AUTH_HEADER } from './broker-gateway.contract';

const PRELIVE_ORIGIN = 'https://tv-proxy-prelive.nvzn-journal.com';
export const PRELIVE_GATEWAY_URL = PRELIVE_ORIGIN + GATEWAY_PREFIX.slice(0, -1);
export const USE_PRELIVE_BROKER_GATEWAY = new InjectionToken<boolean>('Use prelive broker gateway', {
    factory: () => environment.brokerGatewayPreview,
});

const SAFE_MESSAGES: Readonly<Record<string, string>> = {
    proxy_auth_required: GATEWAY_ERRORS.auth,
    proxy_broker_auth_required: GATEWAY_ERRORS.brokerAuth,
    proxy_rate_limit: GATEWAY_ERRORS.limited,
    proxy_unavailable: GATEWAY_ERRORS.unavailable,
    proxy_upstream: 'Tradovate is not responding. Please try again.',
    proxy_redirect: 'Tradovate returned an unexpected response. Please try again.',
};

export class BrokerGatewayError extends Error {
    readonly isAuthError: boolean;
    constructor(readonly code: string, message: string) {
        super(message);
        this.name = 'BrokerGatewayError';
        this.isAuthError = code === 'proxy_auth_required' || code === 'proxy_broker_auth_required';
    }
}

function proxyFailure(error: unknown): unknown {
    if (!(error instanceof HttpErrorResponse)) return error;
    const code = error.headers.get(GATEWAY_ERROR_HEADER);
    // Real broker errors keep their original HTTP status. A gateway 401 must
    // not look like a rejected Tradovate token to reconnect/renewal logic.
    if (!code?.startsWith('proxy_')) return error;
    return new BrokerGatewayError(code, SAFE_MESSAGES[code] ?? 'Broker gateway request failed. Please try again.');
}

export const tradovateGatewayInterceptor: HttpInterceptorFn = (request, next) => {
    if (!inject(USE_PRELIVE_BROKER_GATEWAY)) return next(request);
    let url: URL;
    try { url = new URL(request.url); } catch { return next(request); }
    if (url.origin !== PRELIVE_ORIGIN || !url.pathname.startsWith(GATEWAY_PREFIX) || url.username || url.password) {
        return next(request);
    }

    const client = inject(SupabaseService).client;
    const users = inject(UserSessionService);
    return new Observable(subscriber => {
        if (!users.userId()) {
            subscriber.error(new BrokerGatewayError('proxy_auth_required', GATEWAY_ERRORS.auth));
            return;
        }
        const owner = users.capture();
        const changed = () => subscriber.error(new Error('The session changed. Please try again.'));
        owner.signal.addEventListener('abort', changed, { once: true });
        void (async () => {
            const { data: { session }, error } = await client.auth.getSession().catch(() => {
                throw new BrokerGatewayError('proxy_unavailable', GATEWAY_ERRORS.unavailable);
            });
            if (subscriber.closed) return;
            users.assertCurrent(owner);
            if (error?.status === 0 || (error?.status ?? 0) >= 500) {
                throw new BrokerGatewayError('proxy_unavailable', GATEWAY_ERRORS.unavailable);
            }
            if (error || !session?.access_token || session.user.id !== owner.userId) {
                throw new BrokerGatewayError('proxy_auth_required', GATEWAY_ERRORS.auth);
            }
            const authorized = request.clone({ redirect: 'error', credentials: 'omit',
                setHeaders: { [JOURNAL_AUTH_HEADER]: `Bearer ${session.access_token}` } });
            subscriber.add(next(authorized).subscribe({
                next: event => { if (users.isCurrent(owner)) subscriber.next(event); else changed(); },
                error: error => subscriber.error(proxyFailure(error)),
                complete: () => subscriber.complete(),
            }));
        })().catch(error => subscriber.error(error));
        return () => owner.signal.removeEventListener('abort', changed);
    });
};
