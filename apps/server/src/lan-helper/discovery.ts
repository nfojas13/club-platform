/**
 * The written form of the discovery question and answer (contracts: DiscoveryQuestion and
 * DiscoveryAnswer; ADR 0027). Everything that arrives here comes from the club network and is
 * not trusted.
 */
import { DEVICE_PROTOCOL, type DiscoveryAnswer, type DiscoveryQuestion } from '@club/contracts';

/** ProtocolNonce of the contract. */
const NONCE = /^[A-Za-z0-9_-]{22,43}$/;

// A byte order mark is left in place, so that JSON.parse refuses it.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The nonce of a discovery question, or `undefined` for anything else. Never throws. Fields that
 * the contract does not name are ignored, so that a newer client is still answered (ADR 0027).
 */
export function readDiscoveryQuestion(datagram: Uint8Array): string | undefined {
  if (datagram.byteLength > DEVICE_PROTOCOL.maxDiscoveryBytes) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(datagram));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { club, v, nonce } = value as Partial<Record<keyof DiscoveryQuestion, unknown>>;
  if (club !== 'discover' || v !== 1) return undefined;
  return typeof nonce === 'string' && NONCE.test(nonce) ? nonce : undefined;
}

export function discoveryAnswer(nonce: string, httpsPort: number): Buffer {
  const answer: DiscoveryAnswer = { club: 'server', v: 1, nonce, port: httpsPort };
  return Buffer.from(JSON.stringify(answer));
}
