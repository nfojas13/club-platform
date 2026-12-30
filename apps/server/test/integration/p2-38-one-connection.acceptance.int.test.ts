// Acceptance tests of P2-38 (one live connection per PC, and boot ids), written from its criteria,
// the spec, the contract and ADRs 0023, 0024 and 0027, not from the builder's code. The seat state
// and settings sent to the PC (P2-39) are not built, so nothing here expects them.
//
// Real sockets on 127.0.0.1. The server trusts one proxy, so each socket has an address of its own.
// Whether a socket is live is seen from outside: a token request for another boot id answers 409
// `duplicate_device` while it is, and 200 when it is not (ADR 0027).
//
// Where a test must be past the 30 s limit at once, the process's monotonic clock (`performance.now`,
// which `LiveHosts` reads) is moved forward. It only ever moves forward. One test waits in real time.
import { randomUUID } from 'node:crypto';
import { HOST_SOCKET_CLOSE, HOST_SOCKET_PATH } from '@club/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { addressOf } from '../helpers.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Longer than the server takes to write what PCs report about themselves (about 1 s). */
const REPORTS_WRITTEN_MS = 1_800;

interface Frame {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

const sockets = new Set<WebSocket>();

class Host {
  readonly frames: Frame[] = [];
  closeCode: number | undefined;
  readonly closed: Promise<number>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      this.frames.push(JSON.parse((data as Buffer).toString('utf8')) as Frame);
    });
    socket.on('error', () => undefined);
    this.closed = new Promise((resolve) =>
      socket.once('close', (code) => {
        this.closeCode = code;
        sockets.delete(socket);
        resolve(code);
      }),
    );
  }

  static open(): Promise<Host> {
    const socket = new WebSocket(`ws://127.0.0.1:${addressOf(api.app).port}${HOST_SOCKET_PATH}`, {
      headers: { 'x-forwarded-for': nextIp() },
    });
    const host = new Host(socket);
    sockets.add(socket);
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(host));
      socket.once('error', reject);
    });
  }

  send(message: unknown): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(message), () => undefined);
  }

  find(type: string, from = 0): Frame | undefined {
    return this.frames.slice(from).find((f) => f.type === type);
  }

  /** The first frame of the type at or after `from`; throws when the socket closes without one. */
  async wait(type: string, from = 0, ms = 8_000): Promise<Frame> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.find(type, from);
      if (found) return found;
      if (this.closeCode !== undefined) {
        throw new Error(`closed ${this.closeCode} before ${type}: ${JSON.stringify(this.frames)}`);
      }
      if (Date.now() > until) throw new Error(`no ${type}: ${JSON.stringify(this.frames)}`);
      await sleep(10);
    }
  }

  /** The close code, or 'open' when still open after `ms`. */
  async closeWithin(ms: number): Promise<number | 'open'> {
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      this.closed,
      new Promise<'open'>((resolve) => (timer = setTimeout(() => resolve('open'), ms))),
    ]);
    clearTimeout(timer);
    return result;
  }

  get errorCode(): unknown {
    return this.find('connection.error')?.data.code;
  }

  /** A half-open connection: nothing more is read, so no ping is answered and no close is seen. */
  goDeaf(): void {
    this.socket.pause();
  }
}

interface Pc {
  readonly id: string;
  readonly stationId: string;
  readonly mac: string;
  readonly bootId: string;
  token: string;
}

let api: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string; codeId: string };
let macs = 0;
let addresses = 0;

const nextIp = (): string => {
  const n = ++addresses;
  return `10.30.${n >> 8}.${n & 255}`;
};

/** Time added to the monotonic clock so far. */
let clockAhead = 0;
const realNow = performance.now.bind(performance);
const passMonotonic = (ms: number): void => {
  clockAhead += ms;
};

async function newBranch() {
  const id = await api.createBranch();
  const reply = await api.request('POST', `/branches/${id}/setup-codes`, { token: manager.token });
  expect(reply.status, reply.text).toBe(201);
  const key = (reply.json?.setupCode as string).split(':').pop() as string;
  return { id, key, codeId: reply.json?.id as string };
}

const tokenReply = (mac: string, bootId: string, setupKey = branch.key): Promise<ApiReply> =>
  api.request('POST', '/devices/token', {
    body: { setupKey, macAddress: mac, bootId, clientVersion: '1.0.0' },
  });

async function token(mac: string, bootId: string, setupKey = branch.key): Promise<string> {
  const reply = await tokenReply(mac, bootId, setupKey);
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.accessToken as string;
}

async function newPc(at = branch): Promise<Pc> {
  const n = ++macs;
  const mac = `02:dd:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
  const added = await api.request('POST', '/devices/hello', {
    body: { setupKey: at.key, macAddress: mac, clientVersion: '1.0.0' },
  });
  expect(added.status, added.text).toBe(200);
  const bootId = randomUUID();
  return {
    mac,
    bootId,
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    token: await token(mac, bootId, at.key),
  };
}

/** The same PC after a new start of its client service: a new boot id and a token for it. */
async function rebooted(pc: Pc): Promise<Pc> {
  const bootId = randomUUID();
  return { ...pc, bootId, token: await token(pc.mac, bootId) };
}

const authenticate = (pc: Pc, over: object = {}) => ({
  type: 'authenticate',
  accessToken: pc.token,
  bootId: pc.bootId,
  clientVersion: '1.0.0',
  ...over,
});

const heartbeat = (pc: Pc, over: object = {}) => ({
  type: 'heartbeat',
  bootId: pc.bootId,
  clientVersion: '1.0.0',
  ...over,
});

async function connect(pc: Pc): Promise<Host> {
  const host = await Host.open();
  host.send(authenticate(pc));
  await host.wait('host.authenticated');
  return host;
}

/** As `connect`, trying again for a moment: the server may not have seen an old socket close yet. */
async function connectAgain(pc: Pc): Promise<Host> {
  return vi.waitFor(() => connect(pc), { timeout: 4_000, interval: 100 });
}

async function hangUp(host: Host): Promise<void> {
  host.socket.close();
  await host.closed;
}

/** Sends a heartbeat and waits for its answer: the server has then handled all sent before it. */
async function beat(host: Host, pc: Pc, over: object = {}): Promise<void> {
  const from = host.frames.length;
  host.send(heartbeat(pc, over));
  await host.wait('connection.heartbeat', from);
}

/** The server's refusal: the `connection.error` code and the close code. */
async function refusal(host: Host, ms = 8_000): Promise<[unknown, number | 'open']> {
  const code = await host.closeWithin(ms);
  return [host.errorCode, code];
}

async function refused(message: unknown): Promise<[unknown, number | 'open']> {
  const host = await Host.open();
  host.send(message);
  return refusal(host);
}

const DUPLICATE = ['duplicate_device', HOST_SOCKET_CLOSE.duplicateDevice];

/** Whether the PC has a live socket with another boot id, as a token request sees it. */
async function otherBootToken(pc: Pc, bootId: string = randomUUID()) {
  const reply = await tokenReply(pc.mac, bootId);
  return [reply.status, reply.json?.code] as const;
}

async function duplicateFlag(pc: Pc): Promise<unknown> {
  const reply = await api.request('GET', `/branches/${branch.id}/devices`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(200);
  return (reply.json?.items as Record<string, unknown>[]).find((d) => d.id === pc.id)?.duplicate;
}

async function sit(pc: Pc, status: 'active' | 'pending' = 'active', startsInSeconds = 0) {
  const [customer] = await api.query(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
    [branch.id],
  );
  const [session] = await api.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, started_at)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4, now() + make_interval(secs => $5)) RETURNING id`,
    [branch.id, pc.stationId, customer?.id, pc.bootId, startsInSeconds],
  );
  if (status === 'pending') {
    await api.query(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      session?.id,
    ]);
  }
  return session?.id as string;
}

async function sessionRow(id: string) {
  const [row] = await api.query(
    `SELECT status, end_reason, boot_id::text AS boot_id, version,
            ended_at >= started_at AS ordered
     FROM sessions WHERE id = $1`,
    [id],
  );
  return row;
}

const eventsOf = (session: string) =>
  api.query(
    `SELECT e.type, e.end_reason, e.station_id::text AS station_id,
            e.host_group_id IS NOT DISTINCT FROM st.host_group_id AS group_of_seat
     FROM session_events e JOIN stations st ON st.id = e.station_id
     WHERE e.session_id = $1 ORDER BY e.occurred_at`,
    [session],
  );

/** Audit entries with the PC as source that speak of this session or of a reboot. */
const rebootAudit = (pc: Pc, session: string) =>
  api.query(
    `SELECT to_jsonb(a)::text AS entry FROM audit_log a
     WHERE actor_type = 'device' AND actor_id = $1
       AND (to_jsonb(a)::text LIKE '%' || $2 || '%' OR to_jsonb(a)::text LIKE '%pc_rebooted%')`,
    [pc.id, session],
  );

async function expectEndedByReboot(session: string, pc: Pc): Promise<void> {
  expect(await sessionRow(session)).toMatchObject({
    status: 'ended',
    end_reason: 'pc_rebooted',
    ordered: true,
  });
  expect(await eventsOf(session)).toEqual([
    { type: 'ended', end_reason: 'pc_rebooted', station_id: pc.stationId, group_of_seat: true },
  ]);
  const audit = await rebootAudit(pc, session);
  expect(audit, 'one audit entry with the PC as source').toHaveLength(1);
  expect(audit[0]?.entry).toContain(session);
  expect(audit[0]?.entry).toContain('pc_rebooted');
}

async function expectUntouched(session: string, pc: Pc, status = 'active'): Promise<void> {
  expect(await sessionRow(session)).toMatchObject({
    status,
    end_reason: null,
    boot_id: pc.bootId,
  });
  expect(await eventsOf(session)).toEqual([]);
  expect(await rebootAudit(pc, session)).toEqual([]);
}

async function reportedRow(pc: Pc) {
  const [row] = await api.query(
    `SELECT computer_name, client_version, host(ip_address) AS ip, last_seen_at::text AS seen
     FROM devices WHERE id = $1`,
    [pc.id],
  );
  return row;
}

/** Moves `last_seen_at` a day back, so that any write of it shows. */
async function ageLastSeen(pc: Pc) {
  await sleep(REPORTS_WRITTEN_MS);
  await api.query(`UPDATE devices SET last_seen_at = now() - interval '1 day' WHERE id = $1`, [
    pc.id,
  ]);
  return reportedRow(pc);
}

/** Holds the row lock of the PC, as a session start does (P2-11), while `work` runs. */
async function holdingDeviceRow(
  pc: Pc,
  work: (query: (text: string, values?: unknown[]) => Promise<unknown>) => Promise<void>,
): Promise<void> {
  const client = await api.sandbox.superClient();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM devices WHERE id = $1 FOR UPDATE', [pc.id]);
    await work((text, values) => client.query(text, values));
    await client.query('COMMIT');
  } finally {
    await client.end().catch(() => undefined);
  }
}

beforeAll(async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + clockAhead);
  api = await ApiHarness.start({
    authEnv: { TRUST_PROXY: '1' },
    pcConfig: { requestBurst: 100_000, maxNewPerBranch: 2_000, minClientVersion: '1.0.0' },
  });
  await api.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await api.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'hosts.view'] }],
  });
  branch = await newBranch();
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await api?.close();
});

afterEach(() => {
  for (const socket of sockets) socket.terminate();
  sockets.clear();
});

describe('one live connection per PC', () => {
  for (const which of ['the same boot id', 'another boot id'] as const) {
    it(`rule-10 refuses a second connection with ${which} while the first answers, and flags the seat`, async () => {
      const pc = await newPc();
      const second = which === 'the same boot id' ? pc : await rebooted(pc);
      const session = await sit(pc);
      expect(await duplicateFlag(pc)).toBe(false);
      const first = await connect(pc);

      expect(await refused(authenticate(second))).toEqual(DUPLICATE);

      expect(await duplicateFlag(pc)).toBe(true);
      expect(await first.closeWithin(500)).toBe('open');
      await beat(first, pc);
      await expectUntouched(session, pc);
    });
  }

  it('rule-10 lets the first socket authenticate again without counting as a second one', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    const host = await connect(pc);
    pc.token = await token(pc.mac, pc.bootId);
    const from = host.frames.length;
    host.send(authenticate(pc));
    await host.wait('host.authenticated', from);
    await beat(host, pc);
    expect(await duplicateFlag(pc)).toBe(false);
    expect(await otherBootToken(pc)).toEqual([409, 'duplicate_device']);
    await expectUntouched(session, pc);
  });

  it('rule-10 one PC being connected does not keep another one out', async () => {
    const [one, two] = [await newPc(), await newPc()];
    const a = await connect(one);
    const b = await connect(two);
    await beat(a, one);
    await beat(b, two);
    expect(await duplicateFlag(one)).toBe(false);
  });

  it('rule-10 a connected PC gets no token and no device route for another boot id', async () => {
    const pc = await newPc();
    const other = await rebooted(pc);
    await connect(pc);
    expect(await otherBootToken(pc)).toEqual([409, 'duplicate_device']);
    const me = await api.request('GET', '/devices/me', { token: other.token });
    expect([me.status, me.json?.code]).toEqual([409, 'duplicate_device']);
    expect((await api.request('GET', '/devices/me', { token: pc.token })).status).toBe(200);
    expect((await tokenReply(pc.mac, pc.bootId)).status).toBe(200);
    expect(await duplicateFlag(pc)).toBe(true);
  });

  it('rule-11 a PC whose socket closed is back at once with a new boot id', async () => {
    const pc = await newPc();
    const host = await connect(pc);
    expect(await otherBootToken(pc)).toEqual([409, 'duplicate_device']);
    await hangUp(host);
    await vi.waitFor(async () => expect((await otherBootToken(pc))[0]).toBe(200), {
      timeout: 3_000,
    });
    await connectAgain(await rebooted(pc));
  });
});

describe('the boot id of the token', () => {
  it('rule-10 refuses an authenticate that names another boot id than the token, and changes nothing', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    const before = await ageLastSeen(pc);
    expect(await refused(authenticate(pc, { bootId: randomUUID() }))).toEqual([
      'bad_message',
      HOST_SOCKET_CLOSE.badMessage,
    ]);
    await sleep(REPORTS_WRITTEN_MS);
    expect(await reportedRow(pc)).toEqual(before);
    await expectUntouched(session, pc);
    expect((await otherBootToken(pc))[0], 'a refused socket is not live').toBe(200);
  });

  it('rule-10 closes a socket whose heartbeat names another boot id, and stores nothing of it', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    const host = await connect(pc);
    const before = await ageLastSeen(pc);
    host.send(heartbeat(pc, { bootId: randomUUID(), computerName: 'WRONG-BOOT' }));
    expect(await host.closeWithin(5_000)).not.toBe('open');
    expect(host.find('connection.heartbeat')).toBeUndefined();
    await sleep(REPORTS_WRITTEN_MS);
    expect(await reportedRow(pc)).toEqual(before);
    await expectUntouched(session, pc);
  });
});

describe('a new boot id ends the old session', () => {
  for (const status of ['active', 'pending'] as const) {
    it(`rule-11 ends a ${status} session with pc_rebooted before the PC is answered, audited once`, async () => {
      const pc = await newPc();
      const session = await sit(pc, status);
      const neighbour = await newPc();
      const other = await sit(neighbour);
      const again = await rebooted(pc);

      const host = await connect(again);

      // Already so when `host.authenticated` arrives: seat state (P2-39) comes after it.
      await expectEndedByReboot(session, pc);
      await expectUntouched(other, neighbour);

      // Once: not again when the same boot reconnects.
      await hangUp(host);
      await connectAgain(again);
      expect(await eventsOf(session)).toHaveLength(1);
      expect(await rebootAudit(pc, session)).toHaveLength(1);
    });

    it(`rule-11 keeps a ${status} session open when the same boot id connects`, async () => {
      const pc = await newPc();
      const session = await sit(pc, status);
      const host = await connect(pc);
      await beat(host, pc);
      expect((await sessionRow(session))?.status).not.toBe('ended');
      expect((await eventsOf(session)).filter((e) => e.type === 'ended')).toEqual([]);
      expect(await rebootAudit(pc, session)).toEqual([]);
    });
  }

  it('rule-11 a token request for a new boot id ends nothing', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    await rebooted(pc);
    await expectUntouched(session, pc);
  });

  it('rule-11 ends a session whose start lies ahead of the clock', async () => {
    const pc = await newPc();
    const session = await sit(pc, 'active', 3_600);
    await connect(await rebooted(pc));
    expect(await sessionRow(session)).toMatchObject({
      status: 'ended',
      end_reason: 'pc_rebooted',
      ordered: true,
    });
  });

  it('rule-11 authenticate waits for the row lock of the PC and sees a session started under it', async () => {
    const pc = await newPc();
    const again = await rebooted(pc);
    const host = await Host.open();
    let session = '';
    await holdingDeviceRow(pc, async (query) => {
      host.send(authenticate(again));
      await sleep(1_000);
      expect(host.find('host.authenticated'), 'authenticate did not take the lock').toBeUndefined();
      const customer = randomUUID();
      session = randomUUID();
      await query(
        `INSERT INTO customers (id, home_branch_id, kind, display_name)
         VALUES ($1, $2, 'guest', 'Guest')`,
        [customer, branch.id],
      );
      await query(
        `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
         VALUES ($1, $2, $3, $4, 'pc', $5)`,
        [session, branch.id, pc.stationId, customer, pc.bootId],
      );
    });
    await host.wait('host.authenticated');
    await expectEndedByReboot(session, pc);
  });

  it('rule-11 a session that cannot be ended means the PC is not let in', async () => {
    const pc = await newPc();
    const session = await sit(pc);
    const again = await rebooted(pc);
    await api.query(
      `CREATE FUNCTION p2_38_fail() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'p2-38 test failure'; END $$`,
    );
    await api.query(
      `CREATE TRIGGER p2_38_fail BEFORE INSERT ON session_events
       FOR EACH ROW EXECUTE FUNCTION p2_38_fail()`,
    );
    try {
      const host = await Host.open();
      host.send(authenticate(again));
      expect(await host.closeWithin(8_000)).not.toBe('open');
      expect(host.find('host.authenticated')).toBeUndefined();
      await expectUntouched(session, pc);
    } finally {
      await api.query('DROP TRIGGER p2_38_fail ON session_events');
      await api.query('DROP FUNCTION p2_38_fail()');
    }
    await connectAgain(again);
    await expectEndedByReboot(session, pc);
  });

  it('rule-11 a connection that dies during or right after authenticate leaves no half-ended session', async () => {
    for (const delay of [0, 5, 25, 'answered'] as const) {
      const pc = await newPc();
      const session = await sit(pc);
      const again = await rebooted(pc);
      const host = await Host.open();
      host.send(authenticate(again));
      if (delay === 'answered') await host.wait('host.authenticated');
      else await sleep(delay);
      host.socket.terminate();
      await sleep(500);
      const ended = (await sessionRow(session))?.status === 'ended';
      expect(await eventsOf(session), `${delay}`).toHaveLength(ended ? 1 : 0);
      expect(await rebootAudit(pc, session), `${delay}`).toHaveLength(ended ? 1 : 0);
      if (delay === 'answered') expect(ended).toBe(true);
      // The PC comes back: whatever happened, the old session is now ended exactly once.
      await connectAgain(again);
      await expectEndedByReboot(session, pc);
    }
  });
});

describe('a refused or replaced socket changes nothing', () => {
  it('rule-10 messages already on their way from a refused second socket are not used', async () => {
    const pc = await newPc();
    const other = await rebooted(pc);
    const session = await sit(pc);
    const first = await connect(pc);
    const before = await ageLastSeen(pc);
    const second = await Host.open();
    second.send(authenticate(other, { clientVersion: '6.6.6' }));
    second.send(heartbeat(other, { computerName: 'INTRUDER', clientVersion: '6.6.6' }));
    second.send(heartbeat(other, { computerName: 'INTRUDER', clientVersion: '6.6.6' }));
    second.send({ type: 'recovery_used', sessionId: session });
    expect(await refusal(second)).toEqual(DUPLICATE);
    expect(second.find('host.authenticated')).toBeUndefined();
    expect(second.find('connection.heartbeat')).toBeUndefined();
    await sleep(REPORTS_WRITTEN_MS);
    expect(await reportedRow(pc)).toEqual(before);
    await expectUntouched(session, pc);
    await beat(first, pc);
  });

  for (const [why, over, code] of [
    ['a client that is too old', { clientVersion: '0.9.0' }, 'client_too_old'],
    ['a changed token', { accessToken: 'not-a-token' }, 'unauthenticated'],
  ] as const) {
    it(`rule-10 ${why} with a new boot id ends no session`, async () => {
      const pc = await newPc();
      const session = await sit(pc);
      const before = await ageLastSeen(pc);
      expect((await refused(authenticate(await rebooted(pc), over)))[0]).toBe(code);
      await sleep(REPORTS_WRITTEN_MS);
      expect(await reportedRow(pc)).toEqual(before);
      await expectUntouched(session, pc);
    });
  }

  it('rule-10 a revoked key with a new boot id ends no session', async () => {
    const own = await newBranch();
    const n = ++macs;
    const mac = `02:dd:01:00:00:${n.toString(16).padStart(2, '0')}`;
    const added = await api.request('POST', '/devices/hello', {
      body: { setupKey: own.key, macAddress: mac, clientVersion: '1.0.0' },
    });
    expect(added.status, added.text).toBe(200);
    const bootId = randomUUID();
    const pc: Pc = {
      mac,
      bootId: randomUUID(),
      id: added.json?.deviceId as string,
      stationId: added.json?.stationId as string,
      token: '',
    };
    const [customer] = await api.query(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
      [own.id],
    );
    const [session] = await api.query(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       VALUES (uuidv7(), $1, $2, $3, 'pc', $4) RETURNING id`,
      [own.id, pc.stationId, customer?.id, pc.bootId],
    );
    const accessToken = await token(mac, bootId, own.key);
    const revoked = await api.request(
      'POST',
      `/branches/${own.id}/setup-codes/${own.codeId}/revoke`,
      { token: manager.token },
    );
    expect(revoked.status, revoked.text).toBe(200);
    expect((await refused(authenticate({ ...pc, bootId, token: accessToken })))[1]).not.toBe(
      'open',
    );
    await expectUntouched(session?.id as string, pc);
  });

  it('rule-11 a replaced socket: its late heartbeat and close change nothing', async () => {
    const pc = await newPc();
    const again = await rebooted(pc);
    const session = await sit(pc);
    const old = await connect(pc);
    await beat(old, pc, { computerName: 'PC-OLD' });
    await sleep(REPORTS_WRITTEN_MS);
    old.goDeaf();
    passMonotonic(31_000);

    const fresh = await connect(again);
    // Still on its way: the old socket writes although it reads nothing.
    old.send(heartbeat(pc, { computerName: 'STALE', clientVersion: '6.6.6' }));
    await expectEndedByReboot(session, pc);
    await beat(fresh, again, { computerName: 'PC-NEW' });
    const next = await sit(again);
    old.send(heartbeat(pc, { computerName: 'STALE', clientVersion: '6.6.6' }));
    await sleep(REPORTS_WRITTEN_MS);
    expect(await reportedRow(pc)).toMatchObject({
      computer_name: 'PC-NEW',
      client_version: '1.0.0',
    });

    old.socket.resume();
    expect(await old.closeWithin(5_000), 'the replaced socket is closed').not.toBe('open');
    await sleep(500);
    expect(await otherBootToken(pc), 'the new socket is still live').toEqual([
      409,
      'duplicate_device',
    ]);
    await beat(fresh, again);
    expect((await sessionRow(next))?.status).toBe('active');
  });
});

describe('two sockets of one PC at the same moment', () => {
  it('rule-11 accepts exactly one, and that one is the live one', async () => {
    for (let round = 0; round < 6; round += 1) {
      const pc = await newPc();
      const session = await sit(pc);
      const pair = [await rebooted(pc), await rebooted(pc)] as const;
      const hosts = [await Host.open(), await Host.open()] as const;
      for (const i of round % 2 === 0 ? [0, 1] : [1, 0]) {
        hosts[i]!.send(authenticate(pair[i]!));
      }
      await vi.waitFor(
        () => expect(hosts.filter((h) => h.closeCode !== undefined)).toHaveLength(1),
        { timeout: 5_000 },
      );
      const lost = hosts[0].closeCode === undefined ? 1 : 0;
      const winner = lost === 0 ? 1 : 0;
      expect(await refusal(hosts[lost]), `round ${round}`).toEqual(DUPLICATE);
      expect(hosts[lost].find('host.authenticated')).toBeUndefined();
      await hosts[winner].wait('host.authenticated');
      await beat(hosts[winner], pair[winner]);
      expect((await tokenReply(pc.mac, pair[winner].bootId)).status, `round ${round}`).toBe(200);
      expect((await otherBootToken(pc, pair[lost].bootId))[0], `round ${round}`).toBe(409);
      await expectEndedByReboot(session, pc);
    }
  });

  it('rule-11 also when both waited for the same lock, one of them with the boot id of the session', async () => {
    for (let round = 0; round < 3; round += 1) {
      const pc = await newPc();
      const again = await rebooted(pc);
      const session = await sit(pc);
      const hosts = [await Host.open(), await Host.open()] as const;
      await holdingDeviceRow(pc, async () => {
        hosts[0].send(authenticate(pc));
        await sleep(round * 50);
        hosts[1].send(authenticate(again));
        await sleep(500);
      });
      await vi.waitFor(
        () => expect(hosts.filter((h) => h.closeCode !== undefined)).toHaveLength(1),
        { timeout: 5_000 },
      );
      const oldWon = hosts[0].closeCode === undefined;
      const winner = oldWon ? hosts[0] : hosts[1];
      await winner.wait('host.authenticated');
      expect((await refusal(oldWon ? hosts[1] : hosts[0]))[1]).toBe(
        HOST_SOCKET_CLOSE.duplicateDevice,
      );
      if (oldWon) await expectUntouched(session, pc);
      else await expectEndedByReboot(session, pc);
    }
  });

  it('rule-11 a socket that dies while it authenticates is not left live', async () => {
    const pc = await newPc();
    const host = await Host.open();
    await holdingDeviceRow(pc, async () => {
      host.send(authenticate(pc));
      await sleep(500);
      host.socket.terminate();
      await sleep(300);
    });
    await sleep(500);
    expect((await otherBootToken(pc))[0]).toBe(200);
    await connect(await rebooted(pc));
  });
});

describe('a socket is live only while it was heard from within 30 s', () => {
  it('rule-11 a half-open socket stops keeping its PC out after 30 s; one that beats does not', async () => {
    const [dead, alive] = [await newPc(), await newPc()];
    const deadAgain = await rebooted(dead);
    const aliveAgain = await rebooted(alive);
    const session = await sit(dead);
    const kept = await sit(alive);
    const halfOpen = await connect(dead);
    const beating = await connect(alive);
    halfOpen.goDeaf();
    const from = Date.now();

    expect(await otherBootToken(dead)).toEqual([409, 'duplicate_device']);
    for (let i = 0; i < 3; i += 1) {
      await sleep(10_000);
      await beat(beating, alive);
    }
    await sleep(Math.max(0, 31_500 - (Date.now() - from)));

    expect((await otherBootToken(dead, deadAgain.bootId))[0]).toBe(200);
    const fresh = await connect(deadAgain);
    await beat(fresh, deadAgain);
    await expectEndedByReboot(session, dead);

    expect(await otherBootToken(alive)).toEqual([409, 'duplicate_device']);
    expect(await refused(authenticate(aliveAgain))).toEqual(DUPLICATE);
    await beat(beating, alive);
    await expectUntouched(kept, alive);
  });
});
