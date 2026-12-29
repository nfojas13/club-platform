import { isUsableMacAddress } from '@club/domain';
import { z } from 'zod';

/* The contract's written forms (places.schema.json). The values are never echoed or logged. */

const SETUP_KEY = /^[A-Za-z0-9_-]{43}$/;
const CLIENT_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,5})?$/;
const COMPUTER_NAME = /^[A-Za-z0-9._-]{1,63}$/;

export const helloBody = z.strictObject({
  setupKey: z.string().regex(SETUP_KEY),
  // Not the written form, all zero, broadcast or multicast: `invalid_value` (contract).
  macAddress: z.string().refine(isUsableMacAddress),
  clientVersion: z.string().regex(CLIENT_VERSION),
  computerName: z.string().regex(COMPUTER_NAME).optional(),
});

export const proofQuery = z.strictObject({
  keyId: z.string().regex(/^[0-9a-f]{16}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,43}$/),
});
