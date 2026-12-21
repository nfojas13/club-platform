import { describe, expect, it } from 'vitest';
import { scramVerifier } from './scram.js';

describe('scramVerifier', () => {
  it('has the form PostgreSQL stores and never contains the password', () => {
    const verifier = scramVerifier('a-long-test-password-1234');
    expect(verifier).toMatch(
      /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/,
    );
    expect(verifier).not.toContain('a-long-test-password');
  });

  it('is the same for the same salt and different for another salt', () => {
    const salt = Buffer.alloc(16, 7);
    expect(scramVerifier('p'.repeat(20), salt)).toBe(scramVerifier('p'.repeat(20), salt));
    expect(scramVerifier('p'.repeat(20))).not.toBe(scramVerifier('p'.repeat(20)));
  });
});
