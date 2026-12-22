import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runApi } from '../../bootstrap/run.js';
import { validEnv } from '../../../test/helpers.js';

const keys = {
  AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
  AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
};

const attempt = async (env: Record<string, string>) => {
  const exits: number[] = [];
  const stderr: string[] = [];
  await runApi({
    env,
    proc: { on: () => undefined, exit: (code) => void exits.push(code) },
    withDatabase: false,
    withAuth: true,
    stderr: (t) => void stderr.push(t),
  });
  return { exits, text: stderr.join('') };
};

describe('API start-up with sign-in', () => {
  it('stops with exit code 1 when the signing keys are missing, naming them without values', async () => {
    const r = await attempt({ ...validEnv });
    expect(r.exits).toEqual([1]);
    expect(r.text).toContain('AUTH_JWT_SIGNING_KEY: is required but not set');
    expect(r.text).toContain('AUTH_IDENTIFIER_HMAC_KEY: is required but not set');
  });

  it('stops in production when TRUST_PROXY is not stated', async () => {
    // Production also needs the idempotency key (P1-12); a valid one, so that only TRUST_PROXY is missing.
    const idempotency = { IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64') };
    const r = await attempt({ ...validEnv, ...keys, ...idempotency, NODE_ENV: 'production' });
    expect(r.exits).toEqual([1]);
    expect(r.text).toContain('TRUST_PROXY: must be set in production');
    expect(r.text).not.toContain(keys.AUTH_JWT_SIGNING_KEY);
  });
});
