import { describe, expect, it } from 'vitest';
import { parseTrustProxy } from './trust-proxy.js';

describe('parseTrustProxy', () => {
  it.each([undefined, '', 'false', ' FALSE '])('treats %j as the peer address', (v) => {
    expect(parseTrustProxy(v)).toEqual({ ok: true, value: false });
  });
  it('accepts a hop count and a list of addresses', () => {
    expect(parseTrustProxy('1')).toEqual({ ok: true, value: 1 });
    expect(parseTrustProxy('10.0.0.0/8, 127.0.0.1,::1')).toEqual({
      ok: true,
      value: ['10.0.0.0/8', '127.0.0.1', '::1'],
    });
  });
  it.each(['true', '0', '11', 'loopback', '0.0.0.0/0', '10.0.0.1/33', '1.2.3', '::/0'])(
    'refuses %j without echoing it',
    (v) => {
      const r = parseTrustProxy(v);
      expect(r.ok).toBe(false);
      if (v.length > 3) expect(JSON.stringify(r)).not.toContain(v);
    },
  );
});
