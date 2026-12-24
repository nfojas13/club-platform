import { MANAGER_SOCKET_PATH, SOCKET_LIMITS } from '@club/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionService } from '../../src/auth/permissions/index.js';
import { Client, ORIGIN, Stack, refusal, sleep, type Api } from './realtime-acceptance-harness.js';

/**
 * P1-21 acceptance tests of the connection limits (ADR 0019, "Connection limits") with the values
 * of the contract, and of access reads that hang, fail or are slow.
 */

let stack: Stack;
/** Contract limits; one proxy hop is trusted, so X-Forwarded-For names the client. */
let proxied: Api;
/** Contract limits; no proxy is trusted. */
let direct: Api;

beforeAll(async () => {
  stack = await Stack.start();
  proxied = await stack.startApi({ TRUST_PROXY: '1' }, 0, {});
  direct = await stack.startApi({ TRUST_PROXY: 'false' }, 0, {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Client.closeAll();
});
afterAll(async () => {
  await stack?.stop();
});

const from = (address: string) => ({ origin: ORIGIN, 'x-forwarded-for': address });

/** What happens to one more silent socket: its close code, or 'kept'. */
async function oneMore(port: number, headers: Record<string, string>) {
  const client = await Client.open(port, headers);
  const code = await client.closeCodeWithin(700);
  return code === 'still open' ? 'kept' : code;
}

async function hold(port: number, count: number, headers: (i: number) => Record<string, string>) {
  const clients: Client[] = [];
  for (let i = 0; i < count; i++) clients.push(await Client.open(port, headers(i)));
  return clients;
}

async function connectFrom(api: Api, token: string, address: string) {
  const client = await Client.open(api.port, from(address));
  expect((await client.authenticate(token)).type).toBe('connection.authenticated');
  return client;
}

describe('unauthenticated sockets per address', () => {
  it('holds 20 of one address, refuses the 21st and leaves another address alone', async () => {
    expect(SOCKET_LIMITS.maxUnauthenticatedSocketsPerAddress).toBe(20);
    const held = await hold(proxied.port, 20, () => from('192.0.2.1'));
    expect(await oneMore(proxied.port, from('192.0.2.1'))).toBe(1013);
    expect(await oneMore(proxied.port, from('192.0.2.2'))).toBe('kept');
    expect(held.filter((c) => c.closeCode !== undefined)).toEqual([]);
    held[0]?.socket.close();
    await sleep(200);
    expect(await oneMore(proxied.port, from('192.0.2.1'))).toBe('kept');
  });

  it('does not count authenticated sockets against the address', async () => {
    const who = await stack.signIn(proxied);
    const second = await stack.session(proxied, who.operatorId);
    for (let i = 0; i < 20; i++) {
      await connectFrom(proxied, i < 10 ? who.token : second.token, '192.0.2.10');
    }
    const held = await hold(proxied.port, 20, () => from('192.0.2.10'));
    await sleep(300);
    expect(held.filter((c) => c.closeCode !== undefined)).toEqual([]);
    expect(await oneMore(proxied.port, from('192.0.2.10'))).toBe(1013);
  });

  it('counts an IPv6 client by its /64 network', async () => {
    await hold(proxied.port, 20, (i) => from(`2001:db8:1:2::${(i + 1).toString(16)}`));
    expect(await oneMore(proxied.port, from('2001:db8:1:2:ffff:ffff:ffff:ffff'))).toBe(1013);
    expect(await oneMore(proxied.port, from('2001:db8:1:3::1'))).toBe('kept');
  });

  it('counts by the address the proxy added, not by what the client wrote before it', async () => {
    await hold(proxied.port, 20, (i) => from(`203.0.113.${i + 1}, 192.0.2.20`));
    expect(await oneMore(proxied.port, from('198.51.100.9, 192.0.2.20'))).toBe(1013);
  });

  it('ignores X-Forwarded-For when no proxy is trusted', async () => {
    await hold(direct.port, 20, (i) => from(`203.0.113.${i + 1}`));
    expect(await oneMore(direct.port, from('198.51.100.9'))).toBe(1013);
  });

  it('takes a tenth of the overall cap: ten addresses fill the 200, the eleventh is refused', async () => {
    const held: Client[] = [];
    for (let address = 1; address <= 10; address++) {
      held.push(...(await hold(proxied.port, 20, () => from(`198.18.0.${address}`))));
    }
    expect(await oneMore(proxied.port, from('198.18.0.11'))).toBe(1013);
    expect(held.filter((c) => c.closeCode !== undefined)).toEqual([]);
  });
});

describe('upgrade requests per address', () => {
  /** A refused origin: counted, and leaves no socket behind. */
  const knock = (address: string, path: string = MANAGER_SOCKET_PATH) =>
    refusal(proxied.port, path, {
      origin: 'https://evil.example.com',
      'x-forwarded-for': address,
    });

  async function until429(address: string, attempt: () => Promise<unknown>) {
    const started = Date.now();
    let allowed = 0;
    while ((await attempt()) !== 429) {
      allowed += 1;
      expect(allowed).toBeLessThan(200);
    }
    const refilled = ((Date.now() - started) / 1000) * SOCKET_LIMITS.upgradesPerSecondPerAddress;
    expect(allowed, address).toBeGreaterThanOrEqual(SOCKET_LIMITS.upgradeBurstPerAddress);
    expect(allowed, address).toBeLessThanOrEqual(
      SOCKET_LIMITS.upgradeBurstPerAddress + Math.ceil(refilled),
    );
  }

  it('answers 429 after a burst of 60 refused upgrades, only to that address', async () => {
    await until429('192.0.2.100', () => knock('192.0.2.100'));
    // A good request of that address is refused too, before the handshake.
    expect(await refusal(proxied.port, MANAGER_SOCKET_PATH, from('192.0.2.100'))).toBe(429);
    expect(await refusal(proxied.port, MANAGER_SOCKET_PATH, from('192.0.2.101'))).toBe('opened');
    // Refilled at 2 a second.
    await sleep(2_100);
    let again = 0;
    while ((await knock('192.0.2.100')) !== 429 && again < 20) again += 1;
    expect(again).toBeGreaterThanOrEqual(3);
    expect(again).toBeLessThanOrEqual(7);
  });

  it('counts successful upgrades and upgrades with a query string', async () => {
    let n = 0;
    await until429('192.0.2.102', async () => {
      n += 1;
      const result = await refusal(
        proxied.port,
        n % 2 === 0 ? `${MANAGER_SOCKET_PATH}?t=1` : MANAGER_SOCKET_PATH,
        from('192.0.2.102'),
      );
      return result;
    });
  });

  it('cannot be escaped with X-Forwarded-For when no proxy is trusted', async () => {
    // A server of its own: the address of this machine has used part of its budget elsewhere.
    const fresh = await stack.startApi({ TRUST_PROXY: 'false' }, 0, {});
    let n = 0;
    await until429('peer', () => {
      n += 1;
      return refusal(fresh.port, MANAGER_SOCKET_PATH, {
        origin: 'https://evil.example.com',
        'x-forwarded-for': `203.0.113.${n % 250}`,
      });
    });
    await fresh.close();
  });
});

describe('sockets per operator', () => {
  it('holds 20 over all sessions, refuses the 21st and leaves other operators alone', async () => {
    expect(SOCKET_LIMITS.maxSocketsPerOperator).toBe(20);
    const who = await stack.signIn(proxied);
    const sessions = [
      who,
      await stack.session(proxied, who.operatorId),
      await stack.session(proxied, who.operatorId),
    ];
    const held: Client[] = [];
    for (let i = 0; i < 20; i++) {
      held.push(await connectFrom(proxied, sessions[i < 10 ? 0 : 1]!.token, '192.0.2.30'));
    }
    const extra = await Client.open(proxied.port, from('192.0.2.31'));
    extra.send({ type: 'authenticate', accessToken: sessions[2]!.token });
    expect(await extra.closeCodeWithin(3_000)).toBe(1013);
    expect(held.filter((c) => c.closeCode !== undefined)).toEqual([]);
    // A socket that is already in can still renew.
    expect((await held[0]!.authenticate(sessions[0]!.token)).type).toBe('connection.authenticated');
    const other = await stack.signIn(proxied);
    await connectFrom(proxied, other.token, '192.0.2.30');
    held[0]!.socket.close();
    await sleep(300);
    await connectFrom(proxied, sessions[2]!.token, '192.0.2.31');
  });

  it('is not passed by authenticating many sockets at the same moment', async () => {
    const who = await stack.signIn(proxied);
    const tokens = [
      who.token,
      (await stack.session(proxied, who.operatorId)).token,
      (await stack.session(proxied, who.operatorId)).token,
    ];
    const clients = await Promise.all(
      Array.from({ length: 27 }, (_, i) => Client.open(proxied.port, from(`192.0.2.${40 + i}`))),
    );
    clients.forEach((c, i) => c.send({ type: 'authenticate', accessToken: tokens[i % 3] }));
    await sleep(2_000);
    expect(clients.filter((c) => c.closeCode === undefined)).toHaveLength(20);
    expect(clients.filter((c) => c.closeCode === 1013)).toHaveLength(7);
  });
});

// ================================================================ hung, failing and slow reads

describe('an access read that hangs, fails or is slow', () => {
  // A check that was still waiting for a spoiled read must be over before the next test.
  beforeEach(() => sleep(6_000));

  type Fault = 'hang' | 'fail' | number;

  /** From now on the reads of one session misbehave; every other read is the real one. */
  function spoil(api: Api, sessionId: string, fault: Fault) {
    const service = api.app.get(PermissionService, { strict: false });
    const real = service.loadFor.bind(service);
    vi.spyOn(service, 'loadFor').mockImplementation(async (principal) => {
      if (principal.sessionId !== sessionId) return real(principal);
      if (fault === 'hang') return new Promise(() => undefined);
      if (fault === 'fail') throw new Error('injected read failure');
      await sleep(fault);
      return real(principal);
    });
  }

  let staleBefore = 0;

  async function twoSessions() {
    staleBefore = proxied.capture.lines.filter((l) => l.event === 'realtime_check_stale').length;
    const branchId = await stack.branch();
    const bad = await stack.signIn(proxied, ['branches.view']);
    const good = await stack.signIn(proxied);
    const sick = await stack.subscribed(proxied, bad.token, branchId);
    const healthy = await stack.subscribed(proxied, good.token, branchId);
    return { branchId, bad, good, sick, healthy };
  }

  async function stillServed(healthy: Client, token: string, branchId: string) {
    const stale = proxied.capture.lines.filter((l) => l.event === 'realtime_check_stale');
    expect(stale.length, 'the whole access check went stale').toBe(staleBefore);
    expect(healthy.closeCode, 'the healthy session was disconnected').toBeUndefined();
    const response = await stack.rest(proxied, token, 'PATCH', `/branches/${branchId}`, {
      version: await stack.versionOf('branches', branchId),
      name: 'Still here',
    });
    expect(response.status).toBe(200);
    expect((await healthy.next(10_000)).type).toBe('branch.updated');
  }

  it.each(['hang', 'fail'] as const)(
    'in the sweep (%s): closes that session with 1013 and no other',
    async (fault) => {
      const { branchId, bad, good, sick, healthy } = await twoSessions();
      // Away from the start of the API, so that complete checks have happened before.
      await sleep(2_500);
      const started = Date.now();
      spoil(proxied, bad.sessionId, fault);
      expect(await sick.closeCodeWithin(7_000)).toBe(1013);
      expect(Date.now() - started).toBeLessThan(5_000);
      await sleep(5_000);
      await stillServed(healthy, good.token, branchId);
    },
  );

  it('in the sweep: several hangs in a row never disconnect the healthy session', async () => {
    const { branchId, good, healthy } = await twoSessions();
    // Each try starts at another point of the 2 second rhythm of the checks.
    for (const offset of [2_300, 2_900, 3_500]) {
      const bad = await stack.signIn(proxied, ['branches.view']);
      const sick = await stack.connect(proxied, bad.token);
      await sleep(offset);
      spoil(proxied, bad.sessionId, 'hang');
      expect(await sick.closeCodeWithin(7_000)).toBe(1013);
      vi.restoreAllMocks();
      // The closes of one moment arrive one after the other.
      await sleep(300);
      expect(healthy.closeCode, `after offset ${offset}`).toBeUndefined();
    }
    await stillServed(healthy, good.token, branchId);
  });

  it('in the sweep: a slow read within the limit does not disconnect anyone', async () => {
    const { branchId, bad, good, sick, healthy } = await twoSessions();
    await sleep(2_500);
    spoil(proxied, bad.sessionId, 1_500);
    await sleep(9_000);
    expect(sick.closeCode).toBeUndefined();
    await stillServed(healthy, good.token, branchId);
  });

  it('in the sweep: a revocation of another session stays within 5 seconds', async () => {
    const { bad, good, healthy } = await twoSessions();
    spoil(proxied, bad.sessionId, 'hang');
    const started = Date.now();
    await stack.q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
       WHERE id = $1`,
      [good.sessionId],
    );
    expect(await healthy.closeCodeWithin(7_000)).not.toBe('still open');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('in subscribe (slow): closes with 1013 and subscribes nothing', async () => {
    const branchId = await stack.branch();
    const who = await stack.signIn(proxied, ['branches.view']);
    const client = await stack.connect(proxied, who.token);
    spoil(proxied, who.sessionId, 2_300);
    client.send({
      type: 'subscribe',
      requestId: '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c03',
      topics: [`branch:${branchId}`],
    });
    expect(await client.closeCodeWithin(7_000)).toBe(1013);
    expect(client.messages.filter((m) => m.type === 'subscription.updated')).toEqual([]);
  });

  it('in subscribe (hung): no subscription, others are served, and the socket does not stay', async () => {
    const { branchId, good, healthy } = await twoSessions();
    const who = await stack.signIn(proxied, ['branches.view']);
    const client = await stack.connect(proxied, who.token);
    spoil(proxied, who.sessionId, 'hang');
    client.send({
      type: 'subscribe',
      requestId: '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c03',
      topics: [`branch:${branchId}`],
    });
    // The sweep's read of this session hangs as well, and ends the socket.
    expect(await client.closeCodeWithin(7_000)).toBe(1013);
    expect(client.messages.filter((m) => m.type === 'subscription.updated')).toEqual([]);
    vi.restoreAllMocks();
    expect(healthy.closeCode, 'the healthy session was disconnected').toBeUndefined();
    expect(await healthy.ping()).toEqual([]);
    await stillServed(healthy, good.token, branchId);
  });

  it('in subscribe (only that read hangs): others are served and revocation still closes it', async () => {
    const { branchId, good, healthy } = await twoSessions();
    const who = await stack.signIn(proxied, ['branches.view']);
    const client = await stack.connect(proxied, who.token);
    const service = proxied.app.get(PermissionService, { strict: false });
    const real = service.loadFor.bind(service);
    let hangNext = false;
    let checked = () => {};
    const afterCheck = new Promise<void>((resolve) => (checked = resolve));
    vi.spyOn(service, 'loadFor').mockImplementation(async (principal) => {
      if (principal.sessionId !== who.sessionId) return real(principal);
      if (hangNext) {
        hangNext = false;
        return new Promise(() => undefined);
      }
      const snapshot = await real(principal);
      checked();
      return snapshot;
    });
    // Right after a check of the sweep, so that the next read is the one of subscribe.
    await afterCheck;
    hangNext = true;
    client.send({
      type: 'subscribe',
      requestId: '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c03',
      topics: [`branch:${branchId}`],
    });
    await sleep(6_000);
    expect(hangNext).toBe(false);
    expect(client.messages.filter((m) => m.type === 'subscription.updated')).toEqual([]);
    await stillServed(healthy, good.token, branchId);
    const started = Date.now();
    await stack.q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
       WHERE id = $1`,
      [who.sessionId],
    );
    expect(await client.closeCodeWithin(7_000)).toBe(4401);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // ---- the bound of 5 seconds when the reads of the changed session itself misbehave

  const revoke = (sessionId: string) =>
    stack.q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
       WHERE id = $1`,
      [sessionId],
    );

  /** Time from the change until the close; the code must be one of `codes`. */
  async function closedInTime(client: Client, started: number, codes: number[], label: string) {
    const code = await client.closeCodeWithin(8_000);
    const took = Date.now() - started;
    process.stdout.write(`  bound, ${label}: ${took} ms (close ${code})\n`);
    expect(codes, label).toContain(code);
    expect(took, label).toBeLessThan(5_000);
  }

  it.each([
    ['its reads hang', 'hang'],
    ['its reads fail', 'fail'],
    ['its reads take 2.3 s', 2_300],
    ['its reads take 1.9 s', 1_900],
    ['its reads take 1.5 s', 1_500],
    ['its reads take 6 s', 6_000],
  ] as const)(
    'closes a revoked session within 5 seconds when %s, without harm to others',
    async (label, fault) => {
      // Revoked at different points of the rhythm of the reads.
      for (const offset of [300, 1_900]) {
        const { branchId, bad, good, sick, healthy } = await twoSessions();
        spoil(proxied, bad.sessionId, fault);
        await sleep(offset);
        const started = Date.now();
        await revoke(bad.sessionId);
        // It may already be closed because the reads are too slow, which is also in time.
        await closedInTime(sick, started, [4401, 1013], `revoked, ${label}, +${offset}`);
        await stillServed(healthy, good.token, branchId);
        vi.restoreAllMocks();
        await Client.closeAll();
      }
    },
  );

  it.each([2_300, 3_500])(
    'keeps closing a session whose reads stay at %i ms, and no other',
    async (delay) => {
      const { branchId, bad, good, sick, healthy } = await twoSessions();
      const started = Date.now();
      spoil(proxied, bad.sessionId, delay);
      await closedInTime(sick, started, [1013], `reads stay at ${delay} ms`);
      // It does not get back in while its reads stay this slow.
      const again = await Client.open(proxied.port, from('192.0.2.201'));
      again.send({ type: 'authenticate', accessToken: bad.token });
      expect(await again.closeCodeWithin(8_000)).toBe(1013);
      expect(again.messages.map((m) => m.type)).not.toContain('connection.authenticated');
      await stillServed(healthy, good.token, branchId);
    },
  );

  it('removes a permission within 5 seconds while the reads of that session are slow', async () => {
    const branchId = await stack.branch();
    const who = await stack.signIn(proxied, ['branches.view']);
    const client = await stack.subscribed(proxied, who.token, branchId);
    spoil(proxied, who.sessionId, 1_500);
    await sleep(2_500);
    expect(client.closeCode).toBeUndefined();
    const started = Date.now();
    await stack.q('DELETE FROM permission_set_items WHERE permission_set_id = $1', [who.setId]);
    const message = await client.next(7_000);
    process.stdout.write(`  bound, permission removed, reads 1.5 s: ${Date.now() - started} ms\n`);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(message.data).toEqual({
      topics: [],
      refused: [{ topic: `branch:${branchId}`, code: 'topic_unavailable' }],
    });
  });

  it('keeps the healthy session and its 5 second bound while 12 other sessions hang', async () => {
    const { branchId, good, healthy } = await twoSessions();
    const hung: { sessionId: string; client: Client }[] = [];
    for (let i = 0; i < 12; i++) {
      const who = await stack.signIn(proxied, ['branches.view']);
      hung.push({ sessionId: who.sessionId, client: await stack.connect(proxied, who.token) });
    }
    const service = proxied.app.get(PermissionService, { strict: false });
    const real = service.loadFor.bind(service);
    const ids = new Set(hung.map((h) => h.sessionId));
    vi.spyOn(service, 'loadFor').mockImplementation((principal) =>
      ids.has(principal.sessionId) ? new Promise(() => undefined) : real(principal),
    );
    const started = Date.now();
    for (const { client } of hung) await closedInTime(client, started, [1013], 'one of 12 hung');
    await stillServed(healthy, good.token, branchId);
    const revoked = Date.now();
    await revoke(good.sessionId);
    await closedInTime(healthy, revoked, [4401], 'healthy session revoked beside 12 hung');
  });

  it.each([
    ['slow', 2_300, 1013],
    ['failing', 'fail', 1013],
    ['hung', 'hang', 4408],
  ] as const)('in authenticate (%s): never authenticates', async (_name, fault, code) => {
    const who = await stack.signIn(proxied);
    spoil(proxied, who.sessionId, fault);
    const client = await Client.open(proxied.port, from('192.0.2.200'));
    client.send({ type: 'authenticate', accessToken: who.token });
    expect(await client.closeCodeWithin(8_000)).toBe(code);
    expect(client.messages.map((m) => m.type)).not.toContain('connection.authenticated');
  });
});
