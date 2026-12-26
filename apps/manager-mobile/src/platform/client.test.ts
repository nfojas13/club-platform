import { describe, expect, it } from 'vitest';
import { createClient } from './client';
import { apiBaseUrl } from './config';

const options = {
  auth: {
    platform: 'mobile' as const,
    tokenStore: {
      read: () => Promise.resolve(undefined),
      write: () => Promise.resolve(),
      clear: () => Promise.resolve(),
    },
  },
};

describe('server address', () => {
  it('takes the configured address', () => {
    expect(apiBaseUrl(' https://club.example/api/v1 ', false)).toBe('https://club.example/api/v1');
  });

  it('has a default only in development', () => {
    expect(apiBaseUrl(undefined, true)).toBe('http://localhost:3000/api/v1');
    expect(apiBaseUrl(undefined, false)).toBeUndefined();
    expect(apiBaseUrl('  ', false)).toBeUndefined();
  });
});

describe('client', () => {
  it('allows http on the local network only in development', () => {
    expect(createClient('http://192.168.1.10:3000/api/v1', true, options)).toBeDefined();
    expect(createClient('http://192.168.1.10:3000/api/v1', false, options)).toBeUndefined();
    expect(createClient('https://club.example/api/v1', false, options)).toBeDefined();
  });

  it('gives no client for a missing or malformed address', () => {
    expect(createClient(undefined, false, options)).toBeUndefined();
    expect(createClient('club.example', true, options)).toBeUndefined();
  });
});
