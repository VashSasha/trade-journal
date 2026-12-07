import { OptionsImportError } from './options-brokers.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const keyId = /^[a-zA-Z0-9_-]{1,32}$/;
const toBase64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
function fromBase64(value: string) {
    const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
    if (toBase64(bytes) !== value) throw new Error('Invalid base64');
    return bytes;
}

const aad = (ownerId: string, clientId: string) => encoder.encode(JSON.stringify(['nvzn-robinhood-beta-v1', ownerId, clientId]));

/** JSON { active, keys }, with base64 AES-256 keys in Edge Function secrets only. */
export function createSnapTradeCredentialVault(config?: string) {
    if (!config || config.length > 4096) return null;
    const keyRing = new Map<string, Uint8Array<ArrayBuffer>>();
    let active: string;
    try {
        const parsed: unknown = JSON.parse(config);
        if (!parsed || typeof parsed !== 'object' || !('active' in parsed) || !('keys' in parsed) ||
            typeof parsed.active !== 'string' || !keyId.test(parsed.active) || !parsed.keys ||
            typeof parsed.keys !== 'object' || Array.isArray(parsed.keys)) return null;
        active = parsed.active;
        for (const [id, key] of Object.entries(parsed.keys)) {
            if (!keyId.test(id) || typeof key !== 'string' || key.length !== 44 || keyRing.size >= 8) return null;
            const bytes = fromBase64(key);
            if (bytes.byteLength !== 32) return null;
            keyRing.set(id, bytes);
        }
        if (!keyRing.has(active)) return null;
    } catch { return null; }

    const load = (id: string) => crypto.subtle.importKey('raw', keyRing.get(id)!, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const unavailable = () => new OptionsImportError('Robinhood credentials need review. Contact support to restore access.', 503);
    return {
        async seal(value: string, ownerId: string, clientId: string): Promise<string> {
            if (!value.trim() || value.length > 512) throw unavailable();
            const iv = crypto.getRandomValues(new Uint8Array(12));
            try {
                const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(ownerId, clientId) }, await load(active), encoder.encode(value));
                return `v1.${active}.${toBase64(iv)}.${toBase64(new Uint8Array(encrypted))}`;
            } catch { throw unavailable(); }
        },
        async open(envelope: string, ownerId: string, clientId: string): Promise<{ value: string; rotate: boolean }> {
            try {
                const [version, id, nonce, payload, extra] = envelope.split('.');
                if (envelope.length > 2048 || version !== 'v1' || !keyRing.has(id) || !nonce || !payload || extra !== undefined) throw new Error();
                const iv = fromBase64(nonce);
                if (iv.length !== 12) throw new Error();
                const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(ownerId, clientId) }, await load(id), fromBase64(payload));
                const value = decoder.decode(decrypted);
                if (!value.trim() || value.length > 512) throw new Error();
                return { value, rotate: id !== active };
            } catch { throw unavailable(); }
        },
    };
}
