import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import { broadcastTargets, magicPacket } from './magic-packet.js';

const ipv4 = (address: string, netmask: string, internal = false): NetworkInterfaceInfo => ({
  family: 'IPv4',
  address,
  netmask,
  internal,
  mac: '00:00:00:00:00:00',
  cidr: null,
});

describe('magicPacket', () => {
  it('is six ff bytes and the address 16 times', () => {
    const packet = magicPacket('00:11:22:aa:bb:cc');
    expect(packet).toHaveLength(102);
    expect(packet.toString('hex')).toBe('ff'.repeat(6) + '001122aabbcc'.repeat(16));
  });
});

describe('broadcastTargets', () => {
  it('names the directed broadcast address of every network, each once', () => {
    expect(
      broadcastTargets({
        eth0: [ipv4('192.168.1.10', '255.255.255.0'), ipv4('192.168.1.11', '255.255.255.0')],
        eth1: [ipv4('10.20.30.40', '255.255.0.0')],
        eth2: [ipv4('172.16.5.130', '255.255.255.128')],
        eth3: [ipv4('203.0.113.9', '255.255.255.252')],
      }),
    ).toEqual(['192.168.1.255', '10.20.255.255', '172.16.5.255', '203.0.113.11']);
  });

  it('leaves out loopback, /31, /32, IPv6 and Docker bridges, not other bridges', () => {
    const lan = ipv4('192.168.1.10', '255.255.255.0');
    expect(
      broadcastTargets({
        lo: [ipv4('127.0.0.1', '255.0.0.0', true)],
        ptp: [ipv4('10.0.0.1', '255.255.255.254'), ipv4('10.0.0.5', '255.255.255.255')],
        eth0: [{ ...lan, family: 'IPv6', address: 'fe80::1', scopeid: 1 }],
        docker0: [ipv4('172.17.0.1', '255.255.0.0')],
        docker_gwbridge: [ipv4('172.18.0.1', '255.255.0.0')],
        'br-0123456789ab': [ipv4('172.19.0.1', '255.255.0.0')],
        none: undefined,
      }),
    ).toEqual([]);
    expect(broadcastTargets({ br0: [lan], 'br-lan': [lan] })).toEqual(['192.168.1.255']);
  });
});
