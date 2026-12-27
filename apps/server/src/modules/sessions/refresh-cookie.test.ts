import { describe, expect, it } from 'vitest';
import {
  clearedRefreshCookie,
  csrfPasses,
  normalizeOrigin,
  readRefreshCookie,
  refreshCookie,
} from './refresh-cookie.js';

const TOKEN = 'A'.repeat(43);

describe('refresh cookie', () => {
  it('has every flag of the contract and no Domain', () => {
    const value = refreshCookie(TOKEN);
    expect(value).toBe(
      `__Secure-club_refresh=${TOKEN}; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`,
    );
    expect(value).not.toMatch(/Domain/i);
  });

  it('is cleared with the same name, path and flags', () => {
    expect(clearedRefreshCookie()).toBe(
      '__Secure-club_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth; Max-Age=0',
    );
  });

  it('is a session cookie: no Max-Age and no Expires, so closing the browser drops it', () => {
    expect(refreshCookie(TOKEN)).not.toMatch(/Max-Age|Expires/i);
  });

  it('is read from a Cookie header, and a duplicate is refused', () => {
    expect(readRefreshCookie(`a=b; __Secure-club_refresh=${TOKEN}; c=d`)).toBe(TOKEN);
    expect(readRefreshCookie('a=b')).toBeUndefined();
    expect(readRefreshCookie(undefined)).toBeUndefined();
    expect(readRefreshCookie('__Secure-club_refresh=')).toBeUndefined();
    expect(
      readRefreshCookie(`__Secure-club_refresh=${TOKEN}; __Secure-club_refresh=${TOKEN}`),
    ).toBeUndefined();
    expect(readRefreshCookie(`x__Secure-club_refresh=${TOKEN}`)).toBeUndefined();
  });
});

describe('csrf check', () => {
  const allowed = ['https://manager.example.com'];
  const ok = { origin: 'https://manager.example.com', requestedWith: 'club-web' };

  it('passes only with an allowed Origin and X-Requested-With: club-web', () => {
    expect(csrfPasses(ok, allowed)).toBe(true);
    expect(csrfPasses({ ...ok, origin: 'https://evil.example.com' }, allowed)).toBe(false);
    expect(csrfPasses({ ...ok, origin: 'https://manager.example.com.evil.com' }, allowed)).toBe(
      false,
    );
    expect(csrfPasses({ ...ok, origin: 'null' }, allowed)).toBe(false);
    expect(csrfPasses({ ...ok, origin: undefined }, allowed)).toBe(false);
    expect(csrfPasses({ ...ok, requestedWith: undefined }, allowed)).toBe(false);
    expect(csrfPasses({ ...ok, requestedWith: 'XMLHttpRequest' }, allowed)).toBe(false);
  });

  it('refuses everything when no origin is configured', () => {
    expect(csrfPasses(ok, [])).toBe(false);
  });

  it('normalizes configured origins and refuses anything that is not a bare origin', () => {
    expect(normalizeOrigin('https://Manager.Example.com')).toBe('https://manager.example.com');
    for (const bad of [
      'manager.example.com',
      'https://a.com/path',
      'https://u:p@a.com',
      'ftp://a.com',
      'https://a.com?x=1',
    ]) {
      expect(() => normalizeOrigin(bad)).toThrow();
    }
  });
});
