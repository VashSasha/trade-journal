export const JOURNAL_AUTH_HEADER = 'X-NVZN-Authorization';
export const GATEWAY_ERROR_HEADER = 'X-NVZN-Proxy-Error';
export const GATEWAY_PREFIX = '/v2/';

export const GATEWAY_ERRORS = {
    auth: 'Sign in to NVZN Journal again before syncing.',
    brokerAuth: 'Reconnect Tradovate in Broker connections and try again.',
    limited: 'Too many broker requests. Wait a minute and try again.',
    unavailable: 'Broker gateway is temporarily unavailable. Try again shortly.',
} as const;
