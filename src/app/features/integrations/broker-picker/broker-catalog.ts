/** Only implemented integrations belong in this catalog. Adding an entry also
 * requires a matching connection flow; roadmap items must not be selectable. */
export const TRADOVATE_BROKER = {
    id: 'tradovate',
    name: 'Tradovate',
    logo: '/brokers/tradovate-icon.png',
} as const;

export const OPTIONS_BROKERS = [
    { id: 'robinhood', name: 'Robinhood', logo: '/brokers/robinhood.svg' },
    { id: 'webull', name: 'Webull US', logo: '/brokers/webull.svg' },
] as const;

export type OptionsBrokerId = (typeof OPTIONS_BROKERS)[number]['id'];
export type BrokerId = typeof TRADOVATE_BROKER.id | OptionsBrokerId;
