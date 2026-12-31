import { randomUUID } from 'node:crypto';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { LiveHosts, LostSessions } from '../../src/modules/devices/index.js';
import { ApiHarness, type SignedIn } from './api-harness.js';

/**
 * P2-12: lost connections, resume and the recovery report. Time is moved, never waited for: the
 * server's monotonic clock for its availability, `devices.last_seen_at` for a PC's silence. No
 * timer runs; each round is called.
 */

let now = 0;
let harness: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string };
let macs = 0;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  harness = await ApiHarness.start({
    pcConfig: {
      monotonicNow: () => now,
      lostSessions: { intervalMs: 0, maxGapMs: 15_000 },
    },
  });
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({ assignments: [{ permissions: ['devices.manage'] }] });
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  branch = { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
});

afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.terminate());
  await harness.query(
    `UPDATE sessions SET status = 'ended', ended_at = greatest(now(), started_at),
       end_reason = 'signed_out' WHERE status <> 'ended'`,
  );
});

afterAll(async () => {
  await harness?.close();
});

const job = () => harness.app.get(LostSessions);

/** Listens for this long on the test clock, a round at a time, as the timer would. */
async function listen(ms: number) {
  const made = { pending: [] as string[], ended: [] as string[] };
  const round = async () => {
    const result = await job().runOnce();
    made.pending.push(...result.pending);
    made.ended.push(...result.ended);
  };
  await round();
  for (let left = ms; left > 0; left -= 10_000) {
    now += Math.min(left, 10_000);
    await round();
  }
  return made;
}

/** As after a start of the API: nothing has been listened to yet. */
const restarted = () => {
  now += 3_600_000;
};

async function newPc() {
  const n = ++macs;
  const mac = `02:00:00:12:00:${n.toString(16).padStart(2, '0')}`;
  const body = { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await harness.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const boot = async (bootId: string = randomUUID()) => {
    const reply = await harness.request('POST', '/devices/token', { body: { ...body, bootId } });
    expect(reply.status, reply.text).toBe(200);
    return { bootId, token: reply.json?.accessToken as string };
  };
  const hello = async (computerName?: string) => {
    const reply = await harness.request('POST', '/devices/hello', {
      body: { ...body, ...(computerName === undefined ? {} : { computerName }) },
    });
    expect(reply.status, reply.text).toBe(200);
  };
  return {
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    hello,
    boot,
    ...(await boot()),
  };
}

type Pc = Awaited<ReturnType<typeof newPc>>;

async function connect(pc: Pc, as: { token: string; bootId: string } = pc) {
  const port = new URL(harness.base).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${HOST_SOCKET_PATH}`);
  sockets.push(socket);
  const messages: { type: string; data: Record<string, unknown> }[] = [];
  socket.on('message', (data) =>
    messages.push(JSON.parse((data as Buffer).toString('utf8')) as (typeof messages)[number]),
  );
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('open', () => resolve()));
  const send = (message: unknown) => socket.send(JSON.stringify(message));
  send({
    type: 'authenticate',
    accessToken: as.token,
    bootId: as.bootId,
    clientVersion: '1.0.0',
  });
  await vi.waitFor(() => expect(messages.map((m) => m.type)).toContain('host.seat_state'), {
    timeout: 5_000,
  });
  const seat = () => messages.find((m) => m.type === 'host.seat_state')?.data;
  const close = async () => {
    socket.close();
    await vi.waitFor(() => expect(harness.app.get(LiveHosts).isLive(pc.id, as.bootId)).toBe(false));
    // What the socket reported is written within a second; a test sets the time after that.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
  };
  /** A new token on this socket. */
  const renew = async () => {
    send({
      type: 'authenticate',
      accessToken: (await pc.boot(as.bootId)).token,
      bootId: as.bootId,
      clientVersion: '1.0.0',
    });
    await vi.waitFor(() =>
      expect(messages.filter((m) => m.type === 'host.authenticated')).toHaveLength(2),
    );
  };
  return { send, seat, close, renew };
}

async function sit(pc: Pc) {
  const [customer] = await harness.query(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
    [branch.id],
  );
  const [session] = await harness.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4) RETURNING id`,
    [branch.id, pc.stationId, customer?.id, pc.bootId],
  );
  return session?.id as string;
}

const silent = (pc: Pc, seconds: number) =>
  harness.query(
    `UPDATE devices SET last_seen_at = now() - make_interval(secs => $2) WHERE id = $1`,
    [pc.id, seconds],
  );

async function stateOf(sessionId: string) {
  const [session] = await harness.query(
    `SELECT status, end_reason, pending_since FROM sessions WHERE id = $1`,
    [sessionId],
  );
  const events = await harness.query(
    `SELECT type FROM session_events WHERE session_id = $1 ORDER BY occurred_at, id`,
    [sessionId],
  );
  const audit = await harness.query(
    `SELECT action, actor_type, changes FROM audit_log WHERE entity_id = $1`,
    [sessionId],
  );
  return { ...session, events: events.map((e) => e.type), audit };
}

const recoveries = (pc: Pc) =>
  harness.query(
    `SELECT changes FROM audit_log
     WHERE action = 'station.recovery_code_used' AND device_id = $1`,
    [pc.id],
  );

describe('silence', () => {
  it('rule-11 makes a session pending after 30 s and ends it after the offline timeout', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    restarted();
    await silent(pc, 25);
    await listen(40_000);
    // 25 s on the database clock: not yet, however long the server has been listening.
    expect(await stateOf(session)).toMatchObject({ status: 'active', events: [] });

    await silent(pc, 31);
    await listen(0);
    expect(await stateOf(session)).toMatchObject({ status: 'pending', events: ['pending'] });

    await silent(pc, 181);
    await listen(100_000);
    expect(await stateOf(session)).toMatchObject({ status: 'pending' });
    await listen(40_000);
    const after = await stateOf(session);
    expect(after).toMatchObject({
      status: 'ended',
      end_reason: 'connection_lost',
      events: ['pending', 'ended'],
    });
    expect(after.audit).toEqual([
      expect.objectContaining({ action: 'session.ended', actor_type: 'system' }),
    ]);
  });

  it('rule-11 holds nothing against a PC for the time before the server could hear it', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 7_200);
    restarted();
    expect(await listen(20_000)).toEqual({ pending: [], ended: [] });
    await listen(10_000);
    expect(await stateOf(session)).toMatchObject({ status: 'pending' });
    await listen(140_000);
    expect(await stateOf(session)).toMatchObject({ status: 'pending' });
    // A pause of the process: listening starts again.
    now += 60_000;
    await listen(170_000);
    expect(await stateOf(session)).toMatchObject({ status: 'pending' });
    await listen(20_000);
    expect(await stateOf(session)).toMatchObject({ status: 'ended' });
  });

  it('counts availability again after a round that failed', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 7_200);
    restarted();
    await listen(170_000);
    const config = job() as unknown as { database: { withTransaction: () => Promise<never> } };
    const spy = vi
      .spyOn(config.database, 'withTransaction')
      .mockRejectedValueOnce(new Error('database down'));
    await expect(job().runOnce()).rejects.toThrow('database down');
    spy.mockRestore();
    await listen(170_000);
    expect(await stateOf(session)).toMatchObject({ status: 'pending' });
  });

  it('never calls a PC silent whose socket answers', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await connect(pc);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await silent(pc, 7_200);
    restarted();
    await listen(200_000);
    expect(await stateOf(session)).toMatchObject({ status: 'active', events: [] });
  });

  it('ends a session once when rounds run at the same time', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 7_200);
    restarted();
    await listen(170_000);
    now += 10_000;
    const results = await Promise.all([job().runOnce(), job().runOnce(), job().runOnce()]);
    expect(results.flatMap((r) => r.ended)).toEqual([session]);
    const after = await stateOf(session);
    expect(after.events).toEqual(['pending', 'ended']);
    expect(after.audit).toHaveLength(1);
  });
});

describe('a PC that comes back', () => {
  async function pendingPc(silentSeconds: number) {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 31);
    restarted();
    await listen(30_000);
    expect(await stateOf(session)).toMatchObject({ status: 'pending' });
    await silent(pc, silentSeconds);
    return { pc, session };
  }

  it('rule-11 resumes with the same boot id', async () => {
    const { pc, session } = await pendingPc(600);
    const host = await connect(pc);
    expect(host.seat()).toHaveProperty('session.sessionId', session);
    expect(await stateOf(session)).toMatchObject({
      status: 'active',
      pending_since: null,
      events: ['pending', 'resumed'],
    });
  });

  it('rule-11 does not resume after more than 15 minutes, and is sent no session', async () => {
    const { pc, session } = await pendingPc(901);
    const host = await connect(pc);
    expect(host.seat()).not.toHaveProperty('session');
    const after = await stateOf(session);
    expect(after).toMatchObject({ end_reason: 'connection_lost', events: ['pending', 'ended'] });
    expect(after.audit).toEqual([expect.objectContaining({ actor_type: 'device' })]);
  });

  it('rule-11 ends after 15 minutes also a session nothing made pending', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 901);
    const host = await connect(pc);
    expect(host.seat()).not.toHaveProperty('session');
    expect(await stateOf(session)).toMatchObject({
      end_reason: 'connection_lost',
      events: ['ended'],
    });
  });

  it('resumes nothing with another boot id', async () => {
    const { pc, session } = await pendingPc(60);
    const host = await connect(pc, await pc.boot());
    expect(host.seat()).not.toHaveProperty('session');
    expect(await stateOf(session)).toMatchObject({
      end_reason: 'pc_rebooted',
      events: ['pending', 'ended'],
    });
  });

  it('signs out a resumed session that was signed out offline, and audits it', async () => {
    const { pc, session } = await pendingPc(60);
    await connect(pc);
    const reply = await harness.request('POST', '/client/logout', {
      token: pc.token,
      body: { sessionId: session, signedOutOffline: true },
    });
    expect(reply.status, reply.text).toBe(204);
    const after = await stateOf(session);
    expect(after).toMatchObject({ end_reason: 'signed_out' });
    expect(after.audit).toEqual([
      expect.objectContaining({
        changes: expect.objectContaining({ signedOutOffline: { new: true } }) as unknown,
      }),
    ]);
  });
});

describe('resume against the others', () => {
  /** Holds the PC's row while the socket authenticates, so that the others run first. */
  async function whileHeld(pc: Pc, others: () => Promise<unknown>) {
    const holder = new Client({ connectionString: harness.sandbox.superUrl() });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM devices WHERE id = $1 FOR UPDATE', [pc.id]);
      const host = connect(pc);
      await vi.waitFor(async () => {
        const [row] = await harness.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(row?.n).toBeGreaterThanOrEqual(1);
      });
      await others();
      await holder.query('COMMIT');
      return await host;
    } finally {
      await holder.end();
    }
  }

  /** Pending, silent past the offline timeout, and the server has listened long enough. */
  async function due() {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 600);
    restarted();
    await listen(170_000);
    now += 10_000;
    return { pc, session };
  }

  it('rule-11 the timeout job leaves a PC that is being admitted, which then resumes', async () => {
    const { pc, session } = await due();
    const host = await whileHeld(pc, async () => {
      expect(await job().runOnce()).toEqual({ pending: [], ended: [] });
    });
    expect(host.seat()).toHaveProperty('session.sessionId', session);
    expect((await stateOf(session)).events).toEqual(['pending', 'resumed']);
    expect(await job().runOnce()).toEqual({ pending: [], ended: [] });
  });

  it('rule-11 a session ended while the PC waits to be admitted is not resumed', async () => {
    const { pc, session } = await due();
    const host = await whileHeld(pc, () =>
      // As a disable ends it: the session row only.
      harness.query(
        `UPDATE sessions SET status = 'ended', ended_at = greatest(now(), started_at),
           end_reason = 'member_disabled' WHERE id = $1`,
        [session],
      ),
    );
    expect(host.seat()).not.toHaveProperty('session');
    expect(await stateOf(session)).toMatchObject({
      end_reason: 'member_disabled',
      events: ['pending'],
    });
  });

  it('a refused socket resumes nothing', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 60);
    restarted();
    await listen(30_000);
    const port = new URL(harness.base).port;
    const socket = new WebSocket(`ws://127.0.0.1:${port}${HOST_SOCKET_PATH}`);
    sockets.push(socket);
    const closed = new Promise((resolve) => socket.once('close', resolve));
    await new Promise<void>((resolve) => socket.once('open', () => resolve()));
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        accessToken: pc.token,
        bootId: randomUUID(),
        clientVersion: '1.0.0',
      }),
    );
    await closed;
    expect(await stateOf(session)).toMatchObject({ status: 'pending', events: ['pending'] });
  });
});

describe('a hello says nothing about the silence', () => {
  const lastSeen = async (pc: Pc) =>
    (await harness.query(`SELECT last_seen_at FROM devices WHERE id = $1`, [pc.id]))[0]
      ?.last_seen_at as Date;

  it.each(['never pending', 'pending'])(
    'rule-11 hello, token and socket after 15 minutes of silence end a %s session',
    async (state) => {
      const pc = await newPc();
      const session = await sit(pc);
      await silent(pc, 901);
      if (state === 'pending') {
        restarted();
        await listen(30_000);
      }
      await pc.hello();
      const host = await connect(pc, await pc.boot(pc.bootId));
      expect(host.seat()).not.toHaveProperty('session');
      expect(await stateOf(session)).toMatchObject({ end_reason: 'connection_lost' });
    },
  );

  it.each(['never pending', 'pending'])(
    'rule-11 repeated hellos of a %s session do not keep it alive',
    async (state) => {
      const pc = await newPc();
      const session = await sit(pc);
      await silent(pc, 600);
      restarted();
      if (state === 'pending') await listen(30_000);
      const before = await lastSeen(pc);
      await pc.hello();
      await pc.hello();
      expect(await lastSeen(pc)).toEqual(before);
      await listen(180_000);
      expect(await stateOf(session)).toMatchObject({ end_reason: 'connection_lost' });
    },
  );

  it('rule-10 another caller with the MAC of a PC changes neither its silence nor its session', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await silent(pc, 600);
    const before = { seen: await lastSeen(pc), session: await stateOf(session) };
    await pc.hello('INTRUDER');
    await pc.boot();
    expect({ seen: await lastSeen(pc), session: await stateOf(session) }).toEqual(before);
  });
});

describe('a token renewal', () => {
  it('rule-11 on the socket of the PC ends nothing, whatever the stored silence says', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    const host = await connect(pc);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await silent(pc, 7_200);
    await host.renew();
    expect(await stateOf(session)).toMatchObject({ status: 'active', events: [] });
  });
});

describe('a sign-out reported late', () => {
  it('rule-10 is audited once per session of the own seat, and changes nothing', async () => {
    const [pc, other] = [await newPc(), await newPc()];
    const end = (id: string) =>
      harness.query(
        `UPDATE sessions SET status = 'ended', ended_at = greatest(now(), started_at),
           end_reason = 'connection_lost' WHERE id = $1`,
        [id],
      );
    // A session of the same seat that another run of the client service started.
    const earlier = await sit({ ...pc, bootId: randomUUID() });
    await end(earlier);
    const [mine, theirs] = [await sit(pc), await sit(other)];
    await end(mine);
    await end(theirs);
    await connect(pc);

    const report = async (sessionId: string) => {
      const reply = await harness.request('POST', '/client/logout', {
        token: pc.token,
        body: { sessionId, signedOutOffline: true },
      });
      expect(reply.status, reply.text).toBe(204);
    };
    await report(mine);
    await report(mine);
    await report(theirs);
    await report(earlier);
    await report(randomUUID());
    const audit = await harness.query(
      `SELECT entity_id FROM audit_log
       WHERE action = 'session.offline_sign_out_reported' AND device_id = $1`,
      [pc.id],
    );
    expect(audit).toEqual([{ entity_id: mine }]);
    expect(await stateOf(mine)).toMatchObject({ end_reason: 'connection_lost' });
  });
});

describe('a sign-in from a PC', () => {
  it('rule-11 writes when the PC was heard, so that no silence predates the session', async () => {
    const pc = await newPc();
    await connect(pc);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await silent(pc, 3_600);
    const reply = await harness.request('POST', '/client/guest', { token: pc.token });
    expect(reply.status, reply.text).toBe(200);
    const [device] = await harness.query(
      `SELECT last_seen_at > now() - interval '1 minute' AS fresh FROM devices WHERE id = $1`,
      [pc.id],
    );
    expect(device?.fresh).toBe(true);
  });
});

describe('the recovery code', () => {
  it('rule-10 ends only the named open session of the own seat, and audits once', async () => {
    const [pc, other] = [await newPc(), await newPc()];
    const [mine, theirs] = [await sit(pc), await sit(other)];
    const host = await connect(pc);

    host.send({ type: 'recovery_used' });
    await vi.waitFor(async () => expect(await recoveries(pc)).toHaveLength(1));
    expect(await stateOf(mine)).toMatchObject({ status: 'active' });

    // Repeats, also naming another seat's session, add nothing and end nothing.
    host.send({ type: 'recovery_used' });
    host.send({ type: 'recovery_used', sessionId: theirs });
    host.send({ type: 'recovery_used', sessionId: mine });
    host.send({ type: 'recovery_used', sessionId: mine });
    await vi.waitFor(async () =>
      expect(await stateOf(mine)).toMatchObject({ end_reason: 'recovery_code_used' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await stateOf(theirs)).toMatchObject({ status: 'active' });
    expect((await stateOf(mine)).events).toEqual(['ended']);
    // The first report, and the one that ended the session.
    expect((await recoveries(pc)).map((r) => r.changes)).toEqual(
      expect.arrayContaining([{}, { endedSessionId: { new: mine } }]),
    );
    expect(await recoveries(pc)).toHaveLength(2);
  });
});
