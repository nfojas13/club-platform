import { createHash, createHmac, randomBytes } from 'node:crypto';
import { DEVICE_PROTOCOL } from '@club/contracts';

/*
 * The written forms of a setup key (ADR 0027). The server keeps only SHA-256(key bytes), as hex;
 * the C# client computes the same values from the key in its image.
 */

const sha256 = (data: Buffer): Buffer => createHash('sha256').update(data).digest();

/** What the server stores for a key, given as unpadded base64url. */
export function setupKeyHash(key: string): string {
  return sha256(Buffer.from(key, 'base64url')).toString('hex');
}

/** The first 16 hex digits of SHA-256 of the stored hash. */
export function setupKeyId(keyHash: string): string {
  return sha256(Buffer.from(keyHash, 'hex')).toString('hex').slice(0, 16);
}

/** HMAC-SHA-256 keyed with the stored hash, over the context, the nonce and the key id. */
export function serverProof(keyHash: string, keyId: string, nonce: string): string {
  return createHmac('sha256', Buffer.from(keyHash, 'hex'))
    .update(`${DEVICE_PROTOCOL.proofContext}\n${nonce}\n${keyId}`, 'utf8')
    .digest('base64url');
}

export function newSetupKey(): { key: string; keyHash: string; keyId: string } {
  const key = randomBytes(32).toString('base64url');
  const keyHash = setupKeyHash(key);
  return { key, keyHash, keyId: setupKeyId(keyHash) };
}

/** `CLUB1:<server name>[:<port>]:<key>`; `server` is the name with its port, if not 443. */
export const setupCodeText = (server: string, key: string): string => `CLUB1:${server}:${key}`;
