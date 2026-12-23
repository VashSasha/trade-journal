// Same read-only paths and parameter shapes as the staged authenticated gateway.
// Keep the existing web client URL contract until a coordinated gateway rollout.
import { readJson, RequestError } from '../supabase/functions/_shared/request-body';

type RouteKind = 'login' | 'renew' | 'snapshot' | 'report' | 'report-result';
type Route = { kind: RouteKind; target: URL };

function routeFor(url: URL, method: string): Route {
    if (method !== 'GET' && method !== 'POST') throw new RequestError('Method not allowed.', 405);
    if (url.search.length > 512) throw new RequestError('Invalid broker query.', 414);
    const path = url.pathname.slice(1);
    const login = /^(tv-live|tv-demo)\.tradovateapi\.com\/authorize$/.test(path);
    const renew = /^(live|demo)\.tradovateapi\.com\/v1\/auth\/renewAccessToken$/.test(path);
    const list = /^(live|demo)\.tradovateapi\.com\/v1\/(account|cashBalance)\/list$/.test(path);
    const item = /^(live|demo)\.tradovateapi\.com\/v1\/(contract|contractMaturity|product|currency)\/item$/.test(path);
    const report = /^(rpt|rpt-demo)\.tradovateapi\.com\/v1\/reports\/requestreport$/.test(path);
    const result = /^(rpt|rpt-demo)\.tradovateapi\.com\/v1\/reports\/(pollreportstatus|downloadreport)$/.test(path);
    const kind = method === 'POST' ? login ? 'login' : report ? 'report' : null
        : renew ? 'renew' : list || item ? 'snapshot' : result ? 'report-result' : null;
    if (!kind) throw new RequestError('Broker route not allowed.', 403);

    const entries = [...url.searchParams];
    const key = item ? 'id' : result ? 'reportId' : null;
    const target = new URL(`https://${path}`);
    if (key && entries.length === 1 && entries[0][0] === key && /^\d{1,20}$/.test(entries[0][1])) {
        target.searchParams.set(key, entries[0][1]);
    } else if (key || entries.length || url.search) {
        throw new RequestError('Invalid broker query.');
    }
    return { kind, target };
}

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function reportBody(body: Record<string, unknown>): object {
    const performance = body.name === 'Performance' && body.representationType === 'csv' && body.template === 'Flex.html';
    const orders = body.name === 'Orders' && body.representationType === 'html' && body.template === undefined;
    if ((!performance && !orders) || typeof body.timezone !== 'number' || !Number.isInteger(body.timezone)
        || Math.abs(body.timezone) > 840 || !Array.isArray(body.params) || body.params.length > 5) {
        throw new RequestError('Only supported journal trade reports can be requested.');
    }
    const params = new Map<string, string>();
    for (const entry of body.params) {
        if (!record(entry) || typeof entry.name !== 'string' || typeof entry.value !== 'string' || params.has(entry.name)) {
            throw new RequestError('Invalid report parameters.');
        }
        const pattern = entry.name === 'account' ? /^[^\u0000-\u001f\u007f]{1,160}$/
            : entry.name === 'startDate' || entry.name === 'endDate' ? /^\d{1,2}\/\d{1,2}\/\d{4}$/
            : entry.name === 'startTime' || entry.name === 'endTime' ? /^\d{2}:\d{2}:\d{2}$/ : null;
        if (!pattern?.test(entry.value)) throw new RequestError('Invalid report parameters.');
        params.set(entry.name, entry.value);
    }
    if (['startDate', 'endDate', 'startTime', 'endTime'].some(key => !params.has(key))) {
        throw new RequestError('A report date range is required.');
    }
    return { name: body.name, representationType: body.representationType, timezone: body.timezone,
        ...(performance ? { template: 'Flex.html' } : {}), params: [...params].map(([name, value]) => ({ name, value })) };
}

async function requestBody(request: Request, kind: 'login' | 'report'): Promise<string> {
    const body = await readJson(request, kind === 'login' ? 8192 : 65_536);
    if (!record(body)) throw new RequestError('A JSON object is required.');
    if (kind === 'report') return JSON.stringify(reportBody(body));
    const { login, password } = body;
    if (typeof login !== 'string' || !login.trim() || login.length > 256 || typeof password !== 'string' || !password || password.length > 1024) {
        throw new RequestError('Tradovate username and password are required.');
    }
    return JSON.stringify({ locale: 'en', login, password });
}

export { routeFor, requestBody, RequestError };
