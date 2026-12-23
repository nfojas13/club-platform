import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { NoPrincipalSource, isProductionPrincipalSource } from '../../auth/permissions/index.js';
import { Secret } from '../../common/secret.js';
import { AccessTokenPrincipalSource } from './access-token-principal.source.js';
import { AccessTokenService } from './access-token.js';

const NOW = new Date('2026-03-01T10:00:00Z');
const tokens = new AccessTokenService(
  new Secret('Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa'),
  'k1',
  900,
);
const source = new AccessTokenPrincipalSource(tokens, () => NOW);
const ids = {
  sub: '0198a000-0000-7000-8000-000000000001',
  sid: '0198a000-0000-7000-8000-000000000002',
};
const request = (headers: Record<string, string>) => ({ headers }) as unknown as Request;

describe('AccessTokenPrincipalSource', () => {
  it('takes the identity from the verified token only', async () => {
    const { token } = tokens.sign({ ...ids, av: 4 }, NOW);
    expect(
      await source.principalOf(
        request({ authorization: `Bearer ${token}`, 'x-operator-id': 'someone-else' }),
      ),
    ).toEqual({ operatorId: ids.sub, sessionId: ids.sid, authVersion: 4 });
  });

  it('gives nobody for a missing, malformed, expired or unsigned token', async () => {
    const expired = tokens.sign({ ...ids, av: 1 }, new Date(NOW.getTime() - 3600_000)).token;
    const [h, p] = tokens.sign({ ...ids, av: 1 }, NOW).token.split('.') as [string, string];
    for (const authorization of [
      undefined,
      '',
      'Basic abc',
      'Bearer',
      'Bearer not-a-token',
      `Bearer ${expired}`,
      `Bearer ${h}.${p}.`,
    ]) {
      expect(
        await source.principalOf(request(authorization === undefined ? {} : { authorization })),
      ).toBeUndefined();
    }
  });

  it('is on the production allow-list; an arbitrary class is not', () => {
    expect(isProductionPrincipalSource(AccessTokenPrincipalSource)).toBe(true);
    expect(isProductionPrincipalSource(NoPrincipalSource)).toBe(true);
    expect(isProductionPrincipalSource(class Header {})).toBe(false);
  });
});
