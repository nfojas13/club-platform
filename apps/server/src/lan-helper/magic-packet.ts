/** The Wake-on-LAN packet and where it goes (ADR 0025). Nothing here sends or is configurable. */
import type { NetworkInterfaceInfo } from 'node:os';

export const WAKE_UDP_PORT = 9;

/**
 * Docker's own bridges. A packet sent there reaches no PC, and they would make "sent" true with
 * the network cable out.
 */
const DOCKER_INTERFACE = /^(docker0|docker_gwbridge|br-[0-9a-f]{12})$/;

/** Six `ff` bytes, then the address 16 times. `mac` is six hex pairs with colons. */
export function magicPacket(mac: string): Buffer {
  const address = Buffer.from(mac.replaceAll(':', ''), 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => address)]);
}

const toNumber = (ip: string): number =>
  ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);

const toAddress = (n: number): string => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/** The directed broadcast address of every IPv4 network of the machine, each one once. */
export function broadcastTargets(
  interfaces: Readonly<Record<string, NetworkInterfaceInfo[] | undefined>>,
): string[] {
  const targets = new Set<string>();
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (DOCKER_INTERFACE.test(name)) continue;
    for (const { family, internal, address, netmask } of addresses ?? []) {
      if (family !== 'IPv4' || internal) continue;
      const mask = toNumber(netmask);
      // /31 and /32 have no broadcast address.
      if (mask >= 0xfffffffe) continue;
      targets.add(toAddress((toNumber(address) | ~mask) >>> 0));
    }
  }
  return [...targets];
}
