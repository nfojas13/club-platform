import { isIP } from 'node:net';

/** What Express `trust proxy` receives: false (the peer address), a hop count or a list of proxy addresses. */
export type TrustProxy = false | number | readonly string[];

const CIDR = /^[0-9a-fA-F:.]+(\/\d{1,3})?$/;

/**
 * Parses TRUST_PROXY: `false` or unset (use the address of the peer), a whole number of proxy hops
 * from 1 to 10, or a comma list of proxy addresses or CIDR ranges. `true` is refused because it
 * trusts every client's X-Forwarded-For. Returns a problem text, never the value.
 */
export function parseTrustProxy(
  value: string | undefined,
): { ok: true; value: TrustProxy } | { ok: false; problem: string } {
  const text = value?.trim() ?? '';
  if (text === '' || text.toLowerCase() === 'false') return { ok: true, value: false };
  if (/^\d{1,2}$/.test(text)) {
    const hops = Number(text);
    return hops >= 1 && hops <= 10
      ? { ok: true, value: hops }
      : { ok: false, problem: 'must be false, a hop count from 1 to 10, or proxy addresses' };
  }
  const parts = text.split(',').map((p) => p.trim());
  const valid = parts.every((part) => {
    if (!CIDR.test(part)) return false;
    const [address, bits] = part.split('/') as [string, string | undefined];
    const family = isIP(address);
    if (family === 0) return false;
    return bits === undefined || Number(bits) <= (family === 4 ? 32 : 128);
  });
  // A range that covers everything is the same as "true".
  const everything = parts.some((p) => /\/0$/.test(p));
  return valid && !everything
    ? { ok: true, value: parts }
    : { ok: false, problem: 'must be false, a hop count from 1 to 10, or proxy addresses' };
}
