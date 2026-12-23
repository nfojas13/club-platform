import { describe, expect, it } from 'vitest';
import { PasswordHasher } from './password-hasher.js';

const params = { memoryKib: 19_456, timeCost: 2, parallelism: 1 };

describe('PasswordHasher', () => {
  const hasher = new PasswordHasher(params, 2, 8);

  it('makes Argon2id hashes that record their parameters, with a fresh salt each time', async () => {
    const a = await hasher.hash('correct horse battery');
    const b = await hasher.hash('correct horse battery');
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(a).not.toBe(b);
  });

  it('verifies the right password and refuses a wrong one', async () => {
    const stored = await hasher.hash('correct horse battery');
    expect(await hasher.verify(stored, 'correct horse battery')).toBe(true);
    expect(await hasher.verify(stored, 'correct horse batterz')).toBe(false);
  });

  it('compares after NFKC normalization', async () => {
    const stored = await hasher.hash('ｐａｓｓｗｏｒｄ-full-width');
    expect(await hasher.verify(stored, 'password-full-width')).toBe(true);
  });

  it('answers false, not an error, for a stored value that is not a hash', async () => {
    expect(await hasher.verify('not a hash', 'x')).toBe(false);
  });

  it('flags only hashes that are weaker than the configured cost, and never asks to downgrade', async () => {
    const own = await hasher.hash('abc');
    expect(hasher.needsRehash(own)).toBe(false);
    const stronger = await new PasswordHasher({ ...params, timeCost: 3 }, 1, 1).hash('abc');
    expect(hasher.needsRehash(stronger)).toBe(false);
    const weaker = await new PasswordHasher({ ...params, memoryKib: 16_384 }, 1, 1).hash('abc');
    expect(hasher.needsRehash(weaker)).toBe(true);
    const lessTime = await new PasswordHasher({ ...params, timeCost: 1 }, 1, 1).hash('abc');
    expect(hasher.needsRehash(lessTime)).toBe(true);
    expect(hasher.needsRehash('garbage')).toBe(true);
  });

  it('makes the dummy hash once, at warm-up, with the current parameters', async () => {
    const fresh = new PasswordHasher(params, 1, 1);
    expect(() => fresh.dummyHash()).toThrow(/warmed up/);
    await fresh.warmUp();
    expect(fresh.dummyHash()).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(fresh.dummyHash()).toBe(fresh.dummyHash());
  });

  it('does not wait for a slot when it only tries', async () => {
    const busy = new PasswordHasher(params, 1, 5);
    const slow = busy.hash('first');
    expect(await busy.tryHash('second')).toBeUndefined();
    await slow;
    expect(await busy.tryHash('third')).toMatch(/^\$argon2id\$/);
  });
});
