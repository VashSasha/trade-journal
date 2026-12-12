/** Only implemented integrations belong in this catalog. Adding an entry also
 * requires a matching connection flow; roadmap items must not be selectable. */
export const TRADOVATE_BROKER = {
    id: 'tradovate',
    name: 'Tradovate',
    logo: '/brokers/tradovate-icon.png',
} as const;

export const OPTIONS_BROKER_CATALOG = {
    robinhood: { id: 'robinhood', name: 'Robinhood', logo: '/brokers/robinhood.svg' },
    webull: { id: 'webull', name: 'Webull US', logo: '/brokers/webull.svg' },
} as const;

export const OPTIONS_BROKERS = Object.values(OPTIONS_BROKER_CATALOG);
export type OptionsBrokerId = keyof typeof OPTIONS_BROKER_CATALOG;
export type BrokerId = typeof TRADOVATE_BROKER.id | OptionsBrokerId;
