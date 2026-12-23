import { describe, expect, it } from 'vitest';
import { normalizeIp } from './identifiers.js';

describe('normalizeIp', () => {
  it('keeps IPv4 per address and unwraps IPv4-mapped IPv6', () => {
    expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });
  it('keys IPv6 by its /64, however it is written', () => {
    const a = normalizeIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(a).toBe('2001:db8:1:2::');
    expect(normalizeIp('2001:0DB8:0001:0002::1')).toBe(a);
    expect(normalizeIp('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(a);
    expect(normalizeIp('2001:db8:1:3::1')).not.toBe(a);
    expect(normalizeIp('::1')).toBe('0:0:0:0::');
    expect(normalizeIp('2001:db8::')).toBe('2001:db8:0:0::');
  });
  it('treats every spelling of an IPv4-mapped address, in any case, as the IPv4 address', () => {
    for (const mapped of [
      '::ffff:1.2.3.4',
      '::FFFF:1.2.3.4',
      '::ffff:102:304',
      '0:0:0:0:0:ffff:102:304',
    ]) {
      expect(normalizeIp(mapped)).toBe('1.2.3.4');
    }
    expect(normalizeIp('::ffff:0.0.0.0')).toBe('0.0.0.1');
    expect(normalizeIp('::ffff:0:0')).toBe('0.0.0.1');
    expect(normalizeIp('0:0:0:0:0:0:0:0')).not.toBe('0.0.0.0');
  });

  it('never returns the unlock marker or throws for junk', () => {
    for (const bad of [undefined, '', 'nope', '0.0.0.0', '1.2.3']) {
      expect(normalizeIp(bad)).toBe('0.0.0.1');
    }
  });
});
