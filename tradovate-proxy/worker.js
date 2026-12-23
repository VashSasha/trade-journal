/** Web-only CORS bridge. Electron uses direct broker REST calls.
 * Origin validation is not authentication. Keep the authenticated gateway
 * rollout separate: current clients only send the Tradovate bearer token.
 */
import { isAllowedAppOrigin } from '../supabase/functions/_shared/cors';
import { routeFor, requestBody, RequestError } from './contract';

const APP_ORIGIN = 'https://nvzn-journal.com';

export default {
    async fetch(request) {
        const origin = request.headers.get('Origin');
        const headers = new Headers({
            'Vary': 'Origin',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
            'X-Content-Type-Options': 'nosniff',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept, p-ticket',
            'Access-Control-Expose-Headers': 'Retry-After, p-ticket, p-time',
            'Access-Control-Max-Age': '600',
        });
        const fail = (error, status) => Response.json({ error }, { status, headers });

        if (!isAllowedAppOrigin(origin, APP_ORIGIN)) return fail('Origin not allowed.', 403);
        headers.set('Access-Control-Allow-Origin', origin);
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

        try {
            const { kind, target } = routeFor(new URL(request.url), request.method);
            const upstream = new Headers({ Accept: 'application/json' });
            if (kind !== 'login') {
                const auth = request.headers.get('Authorization');
                if (!auth || auth.length > 8192 || !/^Bearer \S+$/i.test(auth)) {
                    return fail('Broker authorization required.', 401);
                }
                upstream.set('Authorization', auth);
            }
            const ticket = kind === 'report' && request.headers.get('p-ticket');
            if (ticket) {
                if (ticket.length > 8192) return fail('Broker ticket too large.', 431);
                upstream.set('p-ticket', ticket);
            }
            let body;
            if (kind === 'login' || kind === 'report') {
                body = await requestBody(request, kind);
                upstream.set('Content-Type', 'application/json');
            }
            // Bound time to headers, not the download of a large historical report.
            const controller = new AbortController();
            const deadline = setTimeout(() => controller.abort(), 20_000);
            let response;
            try {
                response = await fetch(target.toString(), {
                    method: request.method, headers: upstream, body,
                    redirect: 'manual', signal: controller.signal,
                });
            } finally {
                clearTimeout(deadline);
            }
            if (response.status >= 300 && response.status < 400) {
                await response.body?.cancel();
                return fail('Broker returned an unsupported redirect.', 502);
            }
            for (const name of ['content-type', 'retry-after', 'p-ticket', 'p-time']) {
                const value = response.headers.get(name);
                if (value) headers.set(name, value);
            }
            return new Response(response.body, { status: response.status, headers });
        } catch (error) {
            if (error instanceof RequestError) return fail(error.message, error.status);
            if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return fail('Broker timed out.', 504);
            return fail('Broker request failed.', 502);
        }
    },
};
