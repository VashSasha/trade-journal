import { isAllowedAppOrigin } from '../supabase/functions/_shared/cors';
import { readJson, RequestError } from '../supabase/functions/_shared/request-body';
import { GATEWAY_ERROR_HEADER, GATEWAY_ERRORS, GATEWAY_PREFIX, JOURNAL_AUTH_HEADER } from '../src/app/core/http/broker-gateway.contract';

class GatewayError extends Error {
    constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

function responseHeaders(origin: string | null): Headers {
    const headers = new Headers({
        'Cache-Control': 'no-store',
        'Vary': 'Origin',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': `Content-Type, Authorization, Accept, p-ticket, ${JOURNAL_AUTH_HEADER}`,
        'Access-Control-Expose-Headers': `${GATEWAY_ERROR_HEADER}, Retry-After, p-ticket, p-time`,
        'Access-Control-Max-Age': '600',
    });
    // This Worker is only for owned Pages previews and local development.
    if (isAllowedAppOrigin(origin)) headers.set('Access-Control-Allow-Origin', origin);
    return headers;
}

type RouteKind = 'login' | 'renew' | 'snapshot' | 'report' | 'report-result';
type Route = { kind: RouteKind; target: URL };

function routeFor(url: URL, method: string): Route {
    if (!url.pathname.startsWith(GATEWAY_PREFIX)) {
        throw new GatewayError('proxy_upgrade_required', 'Use the authenticated broker gateway.', 426);
    }
    if (method !== 'GET' && method !== 'POST') throw new GatewayError('proxy_method', 'Method not allowed.', 405);
    if (url.search.length > 512) throw new GatewayError('proxy_query', 'Invalid broker query.', 414);
    const path = url.pathname.slice(GATEWAY_PREFIX.length);
    const login = /^(tv-live|tv-demo)\.tradovateapi\.com\/authorize$/.test(path);
    const renew = /^(live|demo)\.tradovateapi\.com\/v1\/auth\/renewAccessToken$/.test(path);
    const list = /^(live|demo)\.tradovateapi\.com\/v1\/(account|cashBalance)\/list$/.test(path);
    const item = /^(live|demo)\.tradovateapi\.com\/v1\/(contract|contractMaturity|product|currency)\/item$/.test(path);
    const report = /^(rpt|rpt-demo)\.tradovateapi\.com\/v1\/reports\/requestreport$/.test(path);
    const result = /^(rpt|rpt-demo)\.tradovateapi\.com\/v1\/reports\/(pollreportstatus|downloadreport)$/.test(path);
    const kind = method === 'POST' ? login ? 'login' : report ? 'report' : null
        : renew ? 'renew' : list || item ? 'snapshot' : result ? 'report-result' : null;
    if (!kind) throw new GatewayError('proxy_route', 'Broker route not allowed.', 403);

    const entries = [...url.searchParams];
    const key = item ? 'id' : result ? 'reportId' : null;
    const target = new URL(`https://${path}`);
    if (key && entries.length === 1 && entries[0][0] === key && /^\d{1,20}$/.test(entries[0][1])) {
        target.searchParams.set(key, entries[0][1]);
    } else if (key || entries.length || url.search) {
        throw new GatewayError('proxy_query', 'Invalid broker query.');
    }
    return { kind, target };
}

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function limit(binding: RateLimit, key: string): Promise<void> {
    let success: boolean;
    try { ({ success } = await binding.limit({ key })); }
    catch { throw new GatewayError('proxy_unavailable', GATEWAY_ERRORS.unavailable, 503); }
    if (success !== true) throw new GatewayError('proxy_rate_limit', GATEWAY_ERRORS.limited, 429);
}

function bearer(value: string | null): value is string {
    return !!value && value.length <= 8192 && /^Bearer [A-Za-z0-9._~-]+$/.test(value);
}

async function authenticatedUser(request: Request, env: Env): Promise<string> {
    const token = request.headers.get(JOURNAL_AUTH_HEADER);
    if (!bearer(token)) throw new GatewayError('proxy_auth_required', GATEWAY_ERRORS.auth, 401);
    try {
        const response = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
            headers: { Authorization: token, apikey: env.SUPABASE_PUBLISHABLE_KEY },
            redirect: 'manual', cache: 'no-store', signal: AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
        });
        if (!response.ok) {
            await response.body?.cancel();
            if (response.status === 401 || response.status === 403) {
                throw new GatewayError('proxy_auth_required', GATEWAY_ERRORS.auth, 401);
            }
            throw new Error('Auth unavailable');
        }
        const user = await readJson(response, 65_536);
        if (!record(user) || user.is_anonymous === true || user.aud !== 'authenticated' || typeof user.id !== 'string'
            || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(user.id)) {
            throw new GatewayError('proxy_auth_required', GATEWAY_ERRORS.auth, 401);
        }
        return user.id;
    } catch (error) {
        if (error instanceof GatewayError) throw error;
        throw new GatewayError('proxy_unavailable', GATEWAY_ERRORS.unavailable, 503);
    }
}

function reportBody(body: Record<string, unknown>): object {
    const performance = body.name === 'Performance' && body.representationType === 'csv' && body.template === 'Flex.html';
    const orders = body.name === 'Orders' && body.representationType === 'html' && body.template === undefined;
    if ((!performance && !orders) || typeof body.timezone !== 'number' || !Number.isInteger(body.timezone)
        || Math.abs(body.timezone) > 840 || !Array.isArray(body.params) || body.params.length > 5) {
        throw new GatewayError('proxy_body', 'Only supported journal trade reports can be requested.');
    }
    const params = new Map<string, string>();
    for (const entry of body.params) {
        if (!record(entry) || typeof entry.name !== 'string' || typeof entry.value !== 'string' || params.has(entry.name)) {
            throw new GatewayError('proxy_body', 'Invalid report parameters.');
        }
        const pattern = entry.name === 'account' ? /^[^\u0000-\u001f\u007f]{1,160}$/
            : entry.name === 'startDate' || entry.name === 'endDate' ? /^\d{1,2}\/\d{1,2}\/\d{4}$/
            : entry.name === 'startTime' || entry.name === 'endTime' ? /^\d{2}:\d{2}:\d{2}$/ : null;
        if (!pattern?.test(entry.value)) throw new GatewayError('proxy_body', 'Invalid report parameters.');
        params.set(entry.name, entry.value);
    }
    if (['startDate', 'endDate', 'startTime', 'endTime'].some(key => !params.has(key))) {
        throw new GatewayError('proxy_body', 'A report date range is required.');
    }
    return { name: body.name, representationType: body.representationType, timezone: body.timezone,
        ...(performance ? { template: 'Flex.html' } : {}), params: [...params].map(([name, value]) => ({ name, value })) };
}

async function requestBody(request: Request, kind: 'login' | 'report'): Promise<string> {
    const body = await readJson(request, kind === 'login' ? 8192 : 65_536);
    if (!record(body)) throw new GatewayError('proxy_body', 'A JSON object is required.');
    if (kind === 'report') return JSON.stringify(reportBody(body));
    const { login, password } = body;
    if (typeof login !== 'string' || !login.trim() || login.length > 256 || typeof password !== 'string' || !password || password.length > 1024) {
        throw new GatewayError('proxy_body', 'Tradovate username and password are required.');
    }
    return JSON.stringify({ locale: 'en', login, password });
}

async function forward(target: URL, init: RequestInit, headers: Headers, signal: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    let deadline = setTimeout(abort, 20_000);
    const cleanup = () => { clearTimeout(deadline); signal.removeEventListener('abort', abort); };
    let upstream: Response;
    try {
        upstream = await fetch(target, { ...init, redirect: 'manual', cache: 'no-store', signal: controller.signal });
        if (upstream.status >= 300 && upstream.status < 400) {
            await upstream.body?.cancel();
            throw new GatewayError('proxy_redirect', 'Broker returned an unsupported redirect. Try again.', 502);
        }
    } catch (error) {
        cleanup();
        if (error instanceof GatewayError) throw error;
        throw new GatewayError('proxy_upstream', controller.signal.aborted ? 'Broker request timed out. Try again.' : 'Broker is unavailable. Try again.',
            controller.signal.aborted ? 504 : 502);
    }
    for (const name of ['content-type', 'retry-after', 'p-ticket', 'p-time']) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
    }
    if (!upstream.body) { cleanup(); return new Response(null, { status: upstream.status, headers }); }
    const reader = upstream.body.getReader();
    clearTimeout(deadline);
    // No full report buffering. The deadline also covers clients that stop reading.
    deadline = setTimeout(() => { abort(); void reader.cancel().catch(() => undefined); }, 120_000);
    const body = new ReadableStream<Uint8Array>({
        async pull(output) {
            try {
                const { done, value } = await reader.read();
                if (controller.signal.aborted) throw new Error('Broker stream interrupted.');
                if (done) { cleanup(); reader.releaseLock(); output.close(); }
                else output.enqueue(value);
            } catch {
                cleanup(); abort();
                void reader.cancel().catch(() => undefined);
                output.error(new Error('Broker stream interrupted.'));
            }
        },
        async cancel(reason) { cleanup(); abort(); await reader.cancel(reason); },
    });
    return new Response(body, { status: upstream.status, headers });
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const origin = request.headers.get('Origin');
        const headers = responseHeaders(origin);
        try {
            if (origin !== null && !isAllowedAppOrigin(origin)) throw new GatewayError('proxy_origin', 'Origin not allowed.', 403);
            if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
            const { target, kind } = routeFor(new URL(request.url), request.method);
            // Only the trusted edge IP is used. Never key by forwarded request headers.
            await limit(env.IP_LIMIT, request.headers.get('CF-Connecting-IP') ?? 'unknown');
            const userId = await authenticatedUser(request, env);
            await limit(env.USER_LIMIT, userId);
            if (kind === 'login') await limit(env.LOGIN_LIMIT, userId);

            const upstream = new Headers({ Accept: 'application/json' });
            let body: string | undefined;
            if (kind === 'login' || kind === 'report') {
                body = await requestBody(request, kind);
                upstream.set('Content-Type', 'application/json');
            }
            if (kind !== 'login') {
                const token = request.headers.get('Authorization');
                if (!bearer(token)) throw new GatewayError('proxy_broker_auth_required', GATEWAY_ERRORS.brokerAuth, 401);
                upstream.set('Authorization', token);
            }
            const ticket = kind === 'report' && request.headers.get('p-ticket');
            if (ticket) {
                if (ticket.length > 8192) throw new GatewayError('proxy_headers', 'Broker ticket is too large.', 431);
                upstream.set('p-ticket', ticket);
            }
            return await forward(target, { method: request.method, headers: upstream, body }, headers, request.signal);
        } catch (error) {
            const status = error instanceof GatewayError || error instanceof RequestError ? error.status : 503;
            const code = error instanceof GatewayError ? error.code : error instanceof RequestError ? 'proxy_body' : 'proxy_unavailable';
            headers.set(GATEWAY_ERROR_HEADER, code);
            if (status === 429) headers.set('Retry-After', '60');
            if (status >= 500) console.warn(JSON.stringify({ event: 'broker_gateway_error', code, status }));
            return Response.json({ code, error: error instanceof GatewayError || error instanceof RequestError
                ? error.message : GATEWAY_ERRORS.unavailable }, { status, headers });
        }
    },
} satisfies ExportedHandler<Env>;
