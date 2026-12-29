import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadDevicesConfig } from './devices.config.js';
import { serverProof, setupKeyHash, setupKeyId } from './setup-key.js';

describe('settings of adding PCs', () => {
  it('has the limits of the contract by default and no server name', () => {
    expect(loadDevicesConfig({})).toMatchObject({
      serverName: undefined,
      maxActivePerBranch: 500,
      maxNewPerBranch: 250,
      newWindowSeconds: 600,
    });
  });

  it.each([
    [{ PC_SERVER_NAME: 'Club.Example.Test' }, 'club.example.test'],
    [{ PC_SERVER_NAME: 'club.example.test:443' }, 'club.example.test'],
    [{ PC_SERVER_NAME: 'club.example.test:8443' }, 'club.example.test:8443'],
    [{ AUTH_ALLOWED_ORIGINS: 'https://club.example.test:8443' }, 'club.example.test:8443'],
    [{ AUTH_ALLOWED_ORIGINS: 'http://localhost:5173' }, undefined],
    [{ AUTH_ALLOWED_ORIGINS: 'https://a.example.test,https://b.example.test' }, undefined],
  ])('takes the server name from %o', (env, name) => {
    expect(loadDevicesConfig(env).serverName).toBe(name);
  });

  it.each(['https://club.example.test', 'club example', 'club:70000'])(
    'refuses %s as the server name',
    (name) => {
      expect(() => loadDevicesConfig({ PC_SERVER_NAME: name })).toThrow(/PC_SERVER_NAME/);
    },
  );
});

describe('written forms of a setup key (ADR 0027)', () => {
  it('hashes the key bytes, names the hash and proves it', () => {
    // 43 letters A: 32 zero bytes.
    const hash = setupKeyHash('A'.repeat(43));
    expect(hash).toBe(createHash('sha256').update(Buffer.alloc(32)).digest('hex'));
    expect(setupKeyId(hash)).toMatch(/^[0-9a-f]{16}$/);
    expect(serverProof(hash, setupKeyId(hash), 'A'.repeat(22))).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
