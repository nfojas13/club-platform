// Acceptance tests of the LAN helper's side of P2-15 (Wake-on-LAN), written from the criteria in
// docs/PLAN.md and ADR 0025, "Wake-on-LAN in detail", not from the builder's tests.
//
// No test sends a broadcast: the helper gets made-up networks and a sender that only records. The
// real sender is used once, to an address of loopback. Discovery listens on 127.0.0.1 only.
import { createSocket, type Socket as Udp } from 'node:dgram';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runLanHelper } from '../../src/lan-helper/run.js';
import {
  openBroadcastSender,
  startWakeServer,
  type PacketSender,
  type WakeServer,
} from '../../src/lan-helper/wake-server.js';
import { loadDevicesConfig } from '../../src/modules/devices/devices.config.js';
import {
  removeHelperBuild,
  socketPath,
  startHelperProcess,
  type Packet,
} from './p2-15-helper-process.js';

const MAC = '02:15:aa:bb:cc:dd';
const MAC_HEX = MAC.replaceAll(':', '');
const MAGIC = 'ff'.repeat(6) + MAC_HEX.repeat(16);

type Networks = Record<string, NetworkInterfaceInfo[]>;

const v4 = (address: string, netmask: string, internal = false) =>
  ({ family: 'IPv4', address, netmask, internal, mac: '00:00:00:00:00:00', cidr: null }) as const;

const ONE_NETWORK: Networks = { eth0: [v4('192.168.1.20', '255.255.255.0')] };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
afterAll(removeHelperBuild);

/** A sender that records and sends nothing. */
function recorder(result: (address: string) => boolean = () => true) {
  const packets: Packet[] = [];
  let opened = 0;
  let closed = 0;
  const openSender = (): Promise<PacketSender> => {
    opened += 1;
    return Promise.resolve({
      send: (packet, port, address) => {
        packets.push({ hex: packet.toString('hex'), port, address });
        return Promise.resolve(result(address));
      },
      close: () => {
        closed += 1;
      },
    });
  };
  return { packets, openSender, opened: () => opened, closed: () => closed };
}

async function helper(
  networks: () => Networks = () => ONE_NETWORK,
  sender = recorder(),
): Promise<{ path: string; server: WakeServer; sender: ReturnType<typeof recorder> }> {
  const path = socketPath();
  const server = await startWakeServer({
    path,
    onError: (err) => expect.unreachable(err.message),
    interfaces: networks,
    openSender: sender.openSender,
  });
  cleanups.push(() => server.close());
  return { path, server, sender };
}

interface Exchange {
  readonly text: string;
  readonly ms: number;
  readonly closedByHelper: boolean;
}

/** Writes, then reads until the helper closes (or 5 s pass). Never ends its side first. */
function ask(path: string, data: string): Promise<Exchange> {
  const from = Date.now();
  return new Promise((resolve) => {
    let text = '';
    const socket: Socket = connect({ path });
    const done = (closedByHelper: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ text, ms: Date.now() - from, closedByHelper });
    };
    const timer = setTimeout(() => done(false), 5_000);
    socket.on('data', (chunk) => (text += String(chunk)));
    socket.on('error', () => undefined);
    socket.on('close', () => done(true));
    if (data !== '') socket.write(data);
  });
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const CHECK = line({ v: 1, op: 'check' });
const wake = (mac: string = MAC) => line({ v: 1, op: 'wake', mac });
const OK = line({ v: 1, ok: true });
const refused = (error: string) => line({ v: 1, ok: false, error });

describe('the local socket answers one line for one line', () => {
  it('rule-10 check answers ok and sends nothing', async () => {
    const { path, sender } = await helper();
    const reply = await ask(path, CHECK);
    expect(reply.text).toBe(OK);
    expect(reply.closedByHelper).toBe(true);
    expect([sender.opened(), sender.packets]).toEqual([0, []]);
  });

  it('wake sends the 102-byte magic packet once, to port 9, from a sender it then closes', async () => {
    const { path, sender } = await helper();
    expect((await ask(path, wake())).text).toBe(OK);
    expect(sender.packets).toEqual([{ hex: MAGIC, port: 9, address: '192.168.1.255' }]);
    expect(MAGIC).toHaveLength(204);
    expect([sender.opened(), sender.closed()]).toEqual([1, 1]);
  });

  it('a request that arrives in pieces is read as one line', async () => {
    const { path, sender } = await helper();
    const socket = connect({ path });
    let text = '';
    socket.on('data', (c) => (text += String(c)));
    const closed = new Promise((resolve) => socket.once('close', resolve));
    const whole = wake();
    for (const part of [whole.slice(0, 7), whole.slice(7, 30), whole.slice(30)]) {
      socket.write(part);
      await sleep(30);
    }
    await closed;
    expect(text).toBe(OK);
    expect(sender.packets).toHaveLength(1);
  });

  it.each([
    ['not JSON', 'wake 02:15:aa:bb:cc:dd\n'],
    ['JSON that is no object', '"check"\n'],
    ['null', 'null\n'],
    ['an empty line', '\n'],
    ['an unknown operation', line({ v: 1, op: 'shutdown' })],
    ['an unknown version', line({ v: 2, op: 'check' })],
    ['no version', line({ op: 'check' })],
    ['an unknown field', line({ v: 1, op: 'check', extra: 1 })],
    ['a wake with a port of its own', line({ v: 1, op: 'wake', mac: MAC, port: 7 })],
    ['a wake with an address of its own', line({ v: 1, op: 'wake', mac: MAC, to: '10.0.0.1' })],
    ['a wake without a MAC', line({ v: 1, op: 'wake' })],
    ['upper case', wake('02:15:AA:BB:CC:DD')],
    ['dashes', wake('02-15-aa-bb-cc-dd')],
    ['five bytes', wake('02:15:aa:bb:cc')],
    ['seven bytes', wake('02:15:aa:bb:cc:dd:ee')],
    ['the zero address', wake('00:00:00:00:00:00')],
    ['the broadcast address', wake('ff:ff:ff:ff:ff:ff')],
    ['a group address', wake('01:00:5e:00:00:01')],
    ['a trailing newline in the MAC', wake(`${MAC}\n`)],
  ])('rule-10 %s is bad_request and sends nothing', async (_name, request) => {
    const { path, sender } = await helper();
    expect((await ask(path, request)).text).toBe(refused('bad_request'));
    expect([sender.opened(), sender.packets]).toEqual([0, []]);
  });

  it('only the first line of a connection is answered', async () => {
    const { path, sender } = await helper();
    expect((await ask(path, CHECK + wake())).text).toBe(OK);
    expect(sender.packets).toEqual([]);
  });

  it('drops a connection after 200 bytes without a line, and sends nothing', async () => {
    const { path, sender } = await helper();
    const reply = await ask(path, wake().slice(0, -1) + ' '.repeat(200) + '\n');
    expect(reply.closedByHelper).toBe(true);
    expect(reply.text).not.toContain('"ok":true');
    expect(reply.ms).toBeLessThan(1_500);
    expect(sender.packets).toEqual([]);
  });

  it('drops a connection after 2 s without a line, also one that keeps trickling', async () => {
    const { path } = await helper();
    const silent = await ask(path, '');
    expect(silent.closedByHelper).toBe(true);
    expect(silent.ms).toBeGreaterThanOrEqual(1_800);
    expect(silent.ms).toBeLessThan(3_500);

    const socket = connect({ path });
    const from = Date.now();
    socket.on('error', () => undefined);
    const closed = new Promise((resolve) => socket.once('close', resolve));
    const drip = setInterval(() => socket.write(' '), 200);
    cleanups.push(() => clearInterval(drip));
    await closed;
    expect(Date.now() - from).toBeLessThan(3_500);
  });

  it('holds at most 256 connections', async () => {
    const { path } = await helper();
    const sockets: Socket[] = [];
    cleanups.push(() => sockets.forEach((s) => s.destroy()));
    for (let i = 0; i < 256; i += 1) {
      const socket = connect({ path });
      socket.on('error', () => undefined);
      sockets.push(socket);
      await new Promise((resolve) => socket.once('connect', resolve));
    }
    await sleep(100);
    const more = await ask(path, CHECK);
    expect(more.text).toBe('');
    sockets.splice(0).forEach((s) => s.destroy());
    await sleep(100);
    expect((await ask(path, CHECK)).text).toBe(OK);
  });
});

describe('the packet goes to the broadcast address of each local network', () => {
  const targets = async (networks: Networks) => {
    const { path, sender } = await helper(() => networks);
    const reply = (await ask(path, wake())).text;
    return { reply, to: sender.packets.map((p) => p.address).sort() };
  };

  it('every IPv4 network once, each with its own netmask', async () => {
    const { reply, to } = await targets({
      eth0: [v4('192.168.1.20', '255.255.255.0'), v4('192.168.1.21', '255.255.255.0')],
      eth1: [v4('10.1.2.3', '255.255.0.0')],
      eth2: [v4('172.16.5.130', '255.255.255.128')],
      br0: [v4('192.168.50.1', '255.255.254.0')],
      'br-lan': [v4('192.168.60.1', '255.255.255.252')],
    });
    expect(reply).toBe(OK);
    expect(to).toEqual([
      '10.1.255.255',
      '172.16.5.255',
      '192.168.1.255',
      '192.168.51.255',
      '192.168.60.3',
    ]);
  });

  it('never loopback, IPv6, /31, /32 or the bridges of Docker, and never 255.255.255.255', async () => {
    const { reply, to } = await targets({
      lo: [v4('127.0.0.1', '255.0.0.0', true)],
      docker0: [v4('172.17.0.1', '255.255.0.0')],
      docker_gwbridge: [v4('172.18.0.1', '255.255.0.0')],
      'br-0123456789ab': [v4('172.19.0.1', '255.255.0.0')],
      ppp0: [v4('10.9.0.1', '255.255.255.255')],
      link: [v4('10.9.1.0', '255.255.255.254')],
      v6: [{ ...v4('fd00::1', 'ffff:ffff:ffff:ffff::'), family: 'IPv6', scopeid: 0 }],
      eth0: [v4('192.168.1.20', '255.255.255.0')],
    });
    expect(reply).toBe(OK);
    expect(to).toEqual(['192.168.1.255']);
  });

  it('only Docker and loopback: no_network for check and wake, nothing opened', async () => {
    const { path, sender } = await helper(() => ({
      lo: [v4('127.0.0.1', '255.0.0.0', true)],
      docker0: [v4('172.17.0.1', '255.255.0.0')],
    }));
    expect((await ask(path, CHECK)).text).toBe(refused('no_network'));
    expect((await ask(path, wake())).text).toBe(refused('no_network'));
    expect([sender.opened(), sender.packets]).toEqual([0, []]);
  });

  it('looks at the networks anew for every request', async () => {
    let networks: Networks = {};
    const { path, sender } = await helper(() => networks);
    expect((await ask(path, CHECK)).text).toBe(refused('no_network'));
    networks = ONE_NETWORK;
    expect((await ask(path, CHECK)).text).toBe(OK);
    networks = { eth0: [v4('10.0.0.5', '255.255.255.0')] };
    await ask(path, wake());
    expect(sender.packets.map((p) => p.address)).toEqual(['10.0.0.255']);
  });

  it('ok when one send of several succeeds, send_failed when none does', async () => {
    const two: Networks = {
      eth0: [v4('192.168.1.20', '255.255.255.0')],
      eth1: [v4('10.0.0.5', '255.255.255.0')],
    };
    const some = await helper(
      () => two,
      recorder((a) => a.startsWith('10.')),
    );
    expect((await ask(some.path, wake())).text).toBe(OK);
    const none = await helper(
      () => two,
      recorder(() => false),
    );
    expect((await ask(none.path, wake())).text).toBe(refused('send_failed'));
    expect(none.sender.closed()).toBe(1);
  });

  it('a sender that cannot be opened is send_failed, and the helper goes on', async () => {
    const path = socketPath();
    const server = await startWakeServer({
      path,
      onError: () => undefined,
      interfaces: () => ONE_NETWORK,
      openSender: () => Promise.reject(new Error('made-up failure')),
    });
    cleanups.push(() => server.close());
    expect((await ask(path, wake())).text).toBe(refused('send_failed'));
    expect((await ask(path, CHECK)).text).toBe(OK);
  });

  it('the real sender delivers the bytes it is given (to loopback only)', async () => {
    const receiver = createSocket('udp4');
    cleanups.push(() => receiver.close());
    await new Promise<void>((resolve) => receiver.bind(0, '127.0.0.1', resolve));
    const got = new Promise<Buffer>((resolve) => receiver.once('message', resolve));
    const sender = await openBroadcastSender();
    cleanups.push(() => sender.close());
    const packet = Buffer.from(MAGIC, 'hex');
    expect(await sender.send(packet, receiver.address().port, '127.0.0.1')).toBe(true);
    expect(await got).toEqual(packet);
  });
});

// ------------------------------------------------------------------ the whole helper process

async function lanHelper(path: string | undefined, port = 0) {
  const sender = recorder();
  const proc = { on: vi.fn(), exit: vi.fn() };
  const running = await runLanHelper({
    env: {
      LAN_HELPER_HTTPS_PORT: '8443',
      LOG_LEVEL: 'fatal',
      ...(path === undefined ? {} : { LAN_HELPER_SOCKET: path }),
    },
    proc,
    listen: { host: '127.0.0.1', port },
    wake: { interfaces: () => ONE_NETWORK, openSender: sender.openSender },
  });
  if (running) cleanups.push(() => running.close().catch(() => undefined));
  return { running: running as NonNullable<typeof running>, sender, proc };
}

async function udp(): Promise<{ socket: Udp; answers: string[] }> {
  const socket = createSocket('udp4');
  const answers: string[] = [];
  socket.on('message', (m) => answers.push(m.toString()));
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  cleanups.push(() => socket.close());
  return { socket, answers };
}

const question = JSON.stringify({ club: 'discover', v: 1, nonce: 'n'.repeat(22) });

async function discovers(port: number): Promise<void> {
  const { socket, answers } = await udp();
  socket.send(question, port, '127.0.0.1');
  await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 3_000 });
  expect(JSON.parse(answers[0] as string)).toMatchObject({ club: 'server', port: 8443 });
}

describe('the helper process', () => {
  it('rule-10 no datagram from the network wakes anything', async () => {
    const { running, sender } = await lanHelper(socketPath());
    const { socket, answers } = await udp();
    for (const datagram of [
      wake(),
      wake().trimEnd(),
      CHECK,
      Buffer.from(MAGIC, 'hex'),
      JSON.stringify({ club: 'discover', v: 1, op: 'wake', mac: MAC }),
      JSON.stringify({ club: 'wake', v: 1, nonce: 'n'.repeat(22), mac: MAC }),
    ]) {
      socket.send(datagram, running.port, '127.0.0.1');
    }
    await sleep(300);
    expect(answers).toEqual([]);
    // A question that also names an operation is a question, no more.
    socket.send(
      JSON.stringify({ ...(JSON.parse(question) as object), op: 'wake', mac: MAC }),
      running.port,
      '127.0.0.1',
    );
    await sleep(300);
    expect([sender.opened(), sender.packets]).toEqual([0, []]);
  });

  it('takes wake requests on LAN_HELPER_SOCKET and answers discovery', async () => {
    const path = socketPath();
    const { running, sender } = await lanHelper(path);
    expect((await ask(path, wake())).text).toBe(OK);
    expect(sender.packets).toHaveLength(1);
    await discovers(running.port);
  });

  it('without the setting it only answers discovery', async () => {
    const { running } = await lanHelper(undefined);
    await discovers(running.port);
  });

  it('a socket it cannot open does not stop discovery', async () => {
    // On Windows a pipe name another server holds; elsewhere a folder that does not exist.
    const path =
      process.platform === 'win32' ? (await helper()).path : '/nonexistent-p215/wake.sock';
    const { running, proc } = await lanHelper(path);
    await discovers(running.port);
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it('a second helper fails on the discovery port and never takes the socket', async () => {
    const path = socketPath();
    const first = await lanHelper(path);
    await expect(lanHelper(path, first.running.port)).rejects.toThrow();
    expect((await ask(path, wake())).text).toBe(OK);
    expect(first.sender.packets).toHaveLength(1);
  });

  it('closing it closes the socket, also with a connection still open', async () => {
    const path = socketPath();
    const { running } = await lanHelper(path);
    const idle = connect({ path });
    idle.on('error', () => undefined);
    await new Promise((resolve) => idle.once('connect', resolve));
    const from = Date.now();
    await running.close();
    expect(Date.now() - from).toBeLessThan(1_000);
    expect((await ask(path, CHECK)).text).toBe('');
  });

  it('a helper that was killed can be started again on the same socket', async () => {
    const path = socketPath();
    const first = await startHelperProcess(path);
    cleanups.push(first.kill);
    expect((await ask(path, CHECK)).text).toBe(OK);
    await first.kill();
    // Linux keeps the file of a killed listener; the next start has to replace it.
    if (process.platform !== 'win32') expect(existsSync(path)).toBe(true);
    expect((await ask(path, CHECK)).text).toBe('');
    const second = await startHelperProcess(path);
    cleanups.push(second.kill);
    expect((await ask(path, wake())).text).toBe(OK);
    await vi.waitFor(() => expect(second.packets).toHaveLength(1));
    expect(second.packets[0]).toEqual({ hex: MAGIC, port: 9, address: '192.0.2.255' });
  }, 30_000);

  // Windows has pipe names, not socket files.
  it.runIf(process.platform !== 'win32')(
    'a file that is not a socket is left alone and is an error, and discovery goes on',
    async () => {
      const path = socketPath();
      writeFileSync(path, 'keep me');
      const { running } = await lanHelper(path);
      expect(lstatSync(path).isFile()).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('keep me');
      await discovers(running.port);
    },
  );
});

describe('LAN_HELPER_SOCKET is an absolute path or a pipe name of at most 107 bytes', () => {
  const pipe = '\\\\.\\pipe\\';
  const good = process.platform === 'win32' ? `${pipe}club` : '/run/club-lan-helper/wake.sock';
  const prefix = process.platform === 'win32' ? pipe : '/';
  const longest = prefix + 'a'.repeat(107 - prefix.length);

  it.each(['wake.sock', './wake.sock', `${longest}a`, '\u0000abstract'])(
    'stops the start of both processes: %j',
    async (bad) => {
      expect(() => loadDevicesConfig({ LAN_HELPER_SOCKET: bad })).toThrow(/LAN_HELPER_SOCKET/);
      const proc = { on: vi.fn(), exit: vi.fn() };
      let message = '';
      const running = await runLanHelper({
        env: { LAN_HELPER_HTTPS_PORT: '8443', LAN_HELPER_SOCKET: bad },
        proc,
        stderr: (text) => (message += text),
        listen: { host: '127.0.0.1', port: 0 },
      });
      expect(running).toBeUndefined();
      expect(proc.exit).toHaveBeenCalledWith(1);
      expect(message).toContain('LAN_HELPER_SOCKET');
    },
  );

  it('accepts a good one and the longest one, and may be left out', () => {
    for (const path of [good, longest]) {
      expect(loadDevicesConfig({ LAN_HELPER_SOCKET: path }).lanHelperSocket).toBe(path);
    }
    expect(loadDevicesConfig({}).lanHelperSocket).toBeUndefined();
    expect(loadDevicesConfig({ LAN_HELPER_SOCKET: '' }).lanHelperSocket).toBeUndefined();
  });
});

describe('the production stack shares the socket between two services only', () => {
  const compose = readFileSync(
    fileURLToPath(new URL('../../../../infra/production/docker-compose.yml', import.meta.url)),
    'utf8',
  )
    .replaceAll('\r', '')
    .split('\n')
    .filter((l) => !/^\s*(#|$)/.test(l));

  /** The blocks of one indentation, by their key. */
  function blocks(lines: string[], indent: number): Map<string, string[]> {
    const found = new Map<string, string[]>();
    let key = '';
    for (const l of lines) {
      const match = new RegExp(`^ {${indent}}([\\w.-]+):(.*)$`).exec(l);
      if (match) {
        key = match[1] as string;
        found.set(key, [(match[2] as string).trim()]);
      } else found.get(key)?.push(l);
    }
    return found;
  }

  const top = blocks(compose, 0);
  const services = blocks(top.get('services') as string[], 2);
  const service = (name: string) => (services.get(name) as string[]).join('\n');

  it('only lan-helper (writable) and server-api (read-only) mount the volume', () => {
    const mounts = [...services].flatMap(([name, lines]) =>
      lines.filter((l) => l.includes('lan_helper_socket')).map((l) => [name, l.trim()]),
    );
    expect(mounts).toEqual([
      ['server-api', '- lan_helper_socket:/run/club-lan-helper:ro'],
      ['lan-helper', '- lan_helper_socket:/run/club-lan-helper'],
    ]);
    // No service takes it over through another one.
    expect(compose.join('\n')).not.toContain('volumes_from');
  });

  it('is in memory, 0700 for uid and gid 1000, 64 KB', () => {
    const volume = (
      blocks(top.get('volumes') as string[], 2).get('lan_helper_socket') ?? []
    ).join();
    expect(volume).toContain('tmpfs');
    for (const option of ['mode=0700', 'uid=1000', 'gid=1000', 'size=64k']) {
      expect(volume).toContain(option);
    }
  });

  it('both name the same socket in that folder', () => {
    for (const name of ['server-api', 'lan-helper']) {
      expect(service(name)).toContain('LAN_HELPER_SOCKET: /run/club-lan-helper/wake.sock');
    }
    expect(service('server-worker')).not.toContain('LAN_HELPER');
  });

  it('both stay non-root, read-only and without capabilities', () => {
    // server-api takes these from the shared block `x-server`.
    const shared = (top.get('x-server') as string[]).join('\n');
    expect(service('server-api')).toContain('<<: *server');
    for (const text of [`${shared}\n${service('server-api')}`, service('lan-helper')]) {
      expect(text).toMatch(/^\s*user: node$/m);
      expect(text).toMatch(/^\s*read_only: true$/m);
      expect(text).toMatch(/cap_drop:\n\s*- ALL$/m);
      expect(text).toContain('no-new-privileges:true');
      expect(text).not.toMatch(/cap_add|privileged|user: (root|'?0)/);
    }
  });

  it('the helper keeps the host network and gets no secret; no service waits for it', () => {
    expect(service('lan-helper')).toContain('network_mode: host');
    expect(service('lan-helper')).not.toMatch(/env_file|PASSWORD|DATABASE_URL|REDIS/);
    expect(service('server-api')).not.toContain('network_mode: host');
    for (const name of services.keys()) {
      expect(service(name)).not.toMatch(/depends_on:[\s\S]*lan-helper:/);
    }
  });
});
