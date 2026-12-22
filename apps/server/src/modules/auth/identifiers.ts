import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Secret } from '../../common/secret.js';

/** Lower-cased and trimmed, as the contract says for the throttle and the lookup. */
export const normalizeUsername = (username: string): string => username.trim().toLowerCase();

/**
 * Keyed HMAC-SHA-256 (hex) for `login_attempts.identifier_hash`: a leaked table does not list names.
 * The prefix keeps a username and an operator id from ever colliding.
 */
export function identifierHash(
  key: Secret,
  kind: 'login' | 'password_change',
  value: string,
): string {
  return createHmac('sha256', key.reveal()).update(`${kind}:${value}`).digest('hex');
}

/** 256 random bits, base64url (43 characters). Shown once; only its SHA-256 is stored. */
export const newRefreshToken = (): string => randomBytes(32).toString('base64url');
export const hashRefreshToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

/**
 * The client key for the throttle. An IPv4 address is its own key; an IPv6 address is keyed by its /64
 * network (a single customer holds at least a /64, so per-address keys would give an attacker billions
 * of fresh counters). IPv4-mapped IPv6 in any spelling (`::ffff:1.2.3.4`, `::ffff:102:304`, the long
 * form) is the IPv4 address. Anything unusable, and 0.0.0.0 however written, becomes 0.0.0.1: the
 * address 0.0.0.0 is the unlock marker and must never be a client.
 */
export function normalizeIp(ip: string | undefined): string {
  if (ip === undefined) return UNUSABLE;
  let text = ip.trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const family = isIP(text);
  if (family === 4) return text === '0.0.0.0' ? UNUSABLE : text;
  if (family !== 6) return UNUSABLE;
  const groups = expandIpv6(text);
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const v4 = [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join('.');
    return v4 === '0.0.0.0' ? UNUSABLE : v4;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::`;
}

const UNUSABLE = '0.0.0.1';

/** Eight numeric groups of a valid IPv6 address (an embedded IPv4 tail becomes two groups). */
function expandIpv6(text: string): number[] {
  let t = text;
  const dot = t.lastIndexOf('.');
  if (dot >= 0) {
    const cut = t.lastIndexOf(':');
    const parts = t
      .slice(cut + 1)
      .split('.')
      .map(Number) as [number, number, number, number];
    t = `${t.slice(0, cut + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const [head = '', tail] = t.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const middle = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...middle, ...right].map((g) => Number.parseInt(g || '0', 16));
}
