import { randomUUID } from 'node:crypto';
import { HOST_SOCKET_PATH, type LiveMap, type LiveStation } from '@club/contracts';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { SocketClient, type Message } from '../socket-client.js';
import { ApiHarness, type SignedIn } from './api-harness.js';

/** P2-14: the live map's REST call and events, with the API alone: no worker runs. */

let harness: ApiHarness;
let manager: SignedIn;
let writer: Client;
let macs = 0;
let numbers = 100;
const hostSockets: WebSocket[] = [];
const managers: SocketClient[] = [];

const EVERY = [
  'devices.manage',
  'hosts.view',
  'hosts.manage',
  'hosts.control',
  'sessions.manage',
  'customers.view',
  'customers.manage',
] as const;

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({ assignments: [{ permissions: [...EVERY] }] });
  writer = new Client({ connectionString: harness.sandbox.superUrl() });
  await writer.connect();
});

afterEach(() => {
  managers.splice(0).forEach((client) => client.socket.terminate());
  hostSockets.splice(0).forEach((socket) => socket.terminate());
});

afterAll(async () => {
  await writer?.end();
  await harness?.close();
});

const port = () => Number(new URL(harness.base).port);

async function newBranch() {
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}
type Branch = Awaited<ReturnType<typeof newBranch>>;

/** A PC added by itself, as a real one does it. */
async function newPc(branch: Branch) {
  const n = ++macs;
  const mac = `02:00:00:14:${(n >> 8).toString(16).padStart(2, '0')}:${(n & 255).toString(16).padStart(2, '0')}`;
  const body = { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await harness.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const connect = async (bootId: string = randomUUID()) => {
    const reply = await harness.request('POST', '/devices/token', { body: { ...body, bootId } });
    expect(reply.status, reply.text).toBe(200);
    const socket = new WebSocket(`ws://127.0.0.1:${port()}${HOST_SOCKET_PATH}`);
    hostSockets.push(socket);
    const seen: string[] = [];
    socket.on('message', (data) =>
      seen.push((JSON.parse((data as Buffer).toString('utf8')) as { type: string }).type),
    );
    socket.on('error', () => undefined);
    await new Promise<void>((resolve) => socket.once('open', () => resolve()));
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        accessToken: reply.json?.accessToken,
        bootId,
        clientVersion: '1.0.0',
      }),
    );
    await vi.waitFor(() => expect(seen).toContain('host.seat_state'), { timeout: 5_000 });
    return socket;
  };
  return {
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    connect,
  };
}

/** A seat written with SQL alone. */
async function newSeat(branchId: string) {
  const [row] = await harness.query(
    `INSERT INTO stations (id, branch_id, number, name)
     VALUES (uuidv7(), $1, $2, 'Seat') RETURNING id`,
    [branchId, ++numbers],
  );
  return row?.id as string;
}

/** A manager socket on the map of a branch. */
async function watch(branchId: string, token = manager.token) {
  const client = await SocketClient.open(port());
  managers.push(client);
  expect((await client.authenticate(token)).type).toBe('connection.authenticated');
  const reply = await client.subscribe(randomUUID(), [`branch:${branchId}:map`]);
  expect(reply.data.refused).toEqual([]);
  return client;
}

type Station = LiveStation & { removed: boolean };
type Event = Message & { occurredAt: string };

/** Reads messages until one matches. */
async function until(client: SocketClient, matches: (m: Event) => boolean, timeoutMs = 5_000) {
  for (;;) {
    const message = (await client.next(timeoutMs)) as Event;
    if (matches(message)) return message;
  }
}
const stationIn = (message: Event): Station | undefined =>
  message.type === 'station.updated'
    ? {
        ...(message.data.station as LiveStation),
        removed: message.data.removed as boolean,
      }
    : undefined;
const seatShows = (stationId: string, check: (s: Station) => boolean) => (message: Event) => {
  const station = stationIn(message);
  return station?.stationId === stationId && check(station);
};
const sessionShows = (sessionId: string, status: string) => (message: Event) =>
  message.type === 'session.updated' &&
  message.data.sessionId === sessionId &&
  message.data.status === status;

/** Commits the statements in one transaction and returns when the COMMIT did. */
async function commit(...statements: [string, unknown[]?][]) {
  await writer.query('BEGIN');
  for (const [text, values] of statements) await writer.query(text, values);
  await writer.query('COMMIT');
  return performance.now();
}

/** The message, which must have come within 1 s of the commit. */
async function within1s(client: SocketClient, since: number, matches: (m: Event) => boolean) {
  const message = await until(client, matches);
  expect(performance.now() - since).toBeLessThan(1_000);
  return message;
}

const map = async (branchId: string, token = manager.token) => {
  const reply = await harness.request('GET', `/branches/${branchId}/live-map`, { token });
  expect(reply.status, reply.text).toBe(200);
  return reply.json as unknown as LiveMap;
};
const seatOf = async (branchId: string, stationId: string) =>
  (await map(branchId)).stations.find((s) => s.stationId === stationId);

const post = (path: string, body: unknown) =>
  harness.request('POST', path, {
    token: manager.token,
    body,
    headers: { 'idempotency-key': randomUUID() },
  });

describe('GET /branches/{branchId}/live-map', () => {
  it('returns every seat that is not retired, with its state and the server time', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const empty = await newSeat(branch.id);
    const retired = await newSeat(branch.id);
    await commit(['UPDATE stations SET retired = true WHERE id = $1', [retired]]);
    await pc.connect();
    await commit([
      `UPDATE stations SET lock_mode = 'lock_off', trial_release_minutes = 5 WHERE id = $1`,
      [pc.stationId],
    ]);
    const before = await map(branch.id);
    expect(before.stations.map((s) => s.stationId).sort()).toEqual([pc.stationId, empty].sort());
    expect(before.stations.find((s) => s.stationId === pc.stationId)).toMatchObject({
      status: 'idle',
      lockMode: 'lock_off',
      trialReleaseMinutes: 5,
      staffLocked: false,
      blocked: false,
      duplicate: false,
      clientVersion: '1.0.0',
    });
    expect(before.stations.find((s) => s.stationId === empty)).toMatchObject({
      status: 'offline',
    });

    const started = await post(`/branches/${branch.id}/stations/${pc.stationId}/sessions`, {
      kind: 'guest',
    });
    expect(started.status, started.text).toBe(201);
    const after = await map(branch.id);
    expect(after.serverTime > before.serverTime).toBe(true);
    const seat = after.stations.find((s) => s.stationId === pc.stationId);
    expect(seat).toMatchObject({
      status: 'in_use',
      session: { id: started.json?.id, customerKind: 'guest', status: 'active', version: 1 },
    });
    expect(Date.parse(seat?.session?.startedAt as string)).not.toBeNaN();
  });

  it('asks the database the same number of times for 1 seat and for 50', async () => {
    const [one, many] = [await newBranch(), await newBranch()];
    await newSeat(one.id);
    for (let i = 0; i < 50; i++) await newSeat(many.id);
    // The reader's own statements: the clock and the seats. Other timers query too.
    const statements = async (branchId: string) => {
      const spy = vi.spyOn(Client.prototype, 'query');
      try {
        await map(branchId);
        return spy.mock.calls
          .map(([query]) => (query as unknown as { text?: string }).text ?? '')
          .filter((text) => /clock_timestamp|FROM stations/.test(text)).length;
      } finally {
        spy.mockRestore();
      }
    };
    expect(await statements(one.id)).toBe(2);
    expect(await statements(many.id)).toBe(2);
  });

  it('needs hosts.view in the branch', async () => {
    const [mine, other] = [await newBranch(), await newBranch()];
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: mine.id }],
    });
    const without = await harness.signedInOperator({
      assignments: [{ permissions: ['branches.view', 'hosts.manage'] }],
    });
    const status = async (branchId: string, token?: string) =>
      (
        await harness.request('GET', `/branches/${branchId}/live-map`, {
          ...(token === undefined ? {} : { token }),
        })
      ).status;
    expect(await status(mine.id, viewer.token)).toBe(200);
    expect(await status(other.id, viewer.token)).toBe(404);
    expect(await status(mine.id, without.token)).toBe(403);
    expect(await status(mine.id)).toBe(401);
    expect(await status(randomUUID(), manager.token)).toBe(404);
  });
});

describe('the topic branch:{id}:map', () => {
  const refusedOf = async (token: string, ...topics: string[]) => {
    const client = await SocketClient.open(port());
    managers.push(client);
    await client.authenticate(token);
    const reply = await client.subscribe(randomUUID(), topics);
    return (reply.data.refused as { topic: string }[]).map((r) => r.topic);
  };

  it('needs hosts.view, not branches.view, and does not come with the branch topic', async () => {
    const [mine, other] = [await newBranch(), await newBranch()];
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: mine.id }],
    });
    const branches = await harness.signedInOperator({
      assignments: [{ permissions: ['branches.view'] }],
    });
    const bad = [`branch:${mine.id}`, `branch:${other.id}:map`, `branch:${randomUUID()}:map`];
    expect(await refusedOf(viewer.token, `branch:${mine.id}:map`, ...bad)).toEqual(bad);
    expect(await refusedOf(branches.token, `branch:${mine.id}:map`)).toEqual([
      `branch:${mine.id}:map`,
    ]);

    const seat = await newSeat(mine.id);
    const onBranch = await SocketClient.open(port());
    managers.push(onBranch);
    await onBranch.authenticate(manager.token);
    await onBranch.subscribe(randomUUID(), [`branch:${mine.id}`]);
    const onMap = await watch(mine.id, viewer.token);
    await commit([`UPDATE stations SET name = 'Renamed' WHERE id = $1`, [seat]]);
    await until(
      onMap,
      seatShows(seat, (s) => s.name === 'Renamed'),
    );
    expect(onBranch.messages.map((m) => m.type)).not.toContain('station.updated');
  });

  it('ends when the permission is removed', async () => {
    const branch = await newBranch();
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch.id }],
    });
    const client = await watch(branch.id, viewer.token);
    await commit(['DELETE FROM operator_assignments WHERE operator_id = $1', [viewer.id]]);
    const reply = await until(client, (m) => m.type === 'subscription.updated', 8_000);
    expect(reply.data.topics).toEqual([]);
  });
});

describe('events within 1 s of the commit, with no worker', () => {
  it('seat changes written with SQL, and nothing for a rollback or a heartbeat', async () => {
    const branch = await newBranch();
    const client = await watch(branch.id);

    let at = await commit([
      `INSERT INTO stations (id, branch_id, number, name)
       VALUES ('0198f2a4-7c1e-7b3a-9d52-000000000001', $1, 1, 'New')`,
      [branch.id],
    ]);
    const seat = '0198f2a4-7c1e-7b3a-9d52-000000000001';
    const first = await within1s(
      client,
      at,
      seatShows(seat, () => true),
    );
    expect(first).toMatchObject({ branchId: branch.id, data: { removed: false } });
    expect(first.occurredAt > (await map(branch.id)).serverTime).toBe(false);

    await writer.query('BEGIN');
    await writer.query(`UPDATE stations SET name = 'Rolled back' WHERE id = $1`, [seat]);
    await writer.query('ROLLBACK');
    at = await commit([`UPDATE stations SET staff_locked = true WHERE id = $1`, [seat]]);
    const next = stationIn((await client.next()) as Event);
    expect(next).toMatchObject({ name: 'New', staffLocked: true });
    expect(performance.now() - at).toBeLessThan(1_000);

    const [group] = await harness.query(
      `INSERT INTO host_groups (id, branch_id, name) VALUES (uuidv7(), $1, 'VIP') RETURNING id`,
      [branch.id],
    );
    const changes: [string, unknown[], (s: Station) => boolean][] = [
      [`UPDATE stations SET name = 'Renamed' WHERE id = $1`, [seat], (s) => s.name === 'Renamed'],
      [`UPDATE stations SET number = 7 WHERE id = $1`, [seat], (s) => s.number === 7],
      [
        `UPDATE stations SET host_group_id = $2 WHERE id = $1`,
        [seat, group?.id],
        (s) => s.hostGroupId === group?.id,
      ],
      [
        `UPDATE stations SET lock_mode = 'lock_off' WHERE id = $1`,
        [seat],
        (s) => s.lockMode === 'lock_off',
      ],
      [
        `UPDATE stations SET trial_release_minutes = 3 WHERE id = $1`,
        [seat],
        (s) => s.trialReleaseMinutes === 3,
      ],
      [
        `UPDATE stations SET service_state = 'maintenance' WHERE id = $1`,
        [seat],
        (s) => s.status === 'maintenance',
      ],
      [`UPDATE stations SET retired = true WHERE id = $1`, [seat], (s) => s.removed],
    ];
    for (const [text, values, shows] of changes) {
      at = await commit([text, values]);
      await within1s(client, at, seatShows(seat, shows));
    }
  });

  it('sessions started, pending, resumed and ended, and the name of the member', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    await pc.connect();
    const client = await watch(branch.id);
    const [guest] = await harness.query(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Ana') RETURNING id`,
      [branch.id],
    );
    const sessionId = '0198f2a4-7c1e-7b3a-9d52-000000000002';
    const seat = pc.stationId;
    const both = async (at: number, session: string, status: string) => {
      const found = new Set<string>();
      await within1s(client, at, (m) => {
        if (sessionShows(sessionId, session)(m)) found.add('session');
        if (seatShows(seat, (s) => s.status === status)(m)) found.add('station');
        return found.size === 2;
      });
    };
    let at = await commit([
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       VALUES ($1, $2, $3, $4, 'pc', uuidv7())`,
      [sessionId, branch.id, seat, guest?.id],
    ]);
    await both(at, 'active', 'in_use');
    at = await commit([`UPDATE customers SET display_name = 'Bea' WHERE id = $1`, [guest?.id]]);
    await within1s(
      client,
      at,
      seatShows(seat, (s) => s.session?.displayName === 'Bea'),
    );
    at = await commit([
      `UPDATE sessions SET status = 'pending', pending_since = now(), version = 2 WHERE id = $1`,
      [sessionId],
    ]);
    await both(at, 'pending', 'connection_lost');
    at = await commit([
      `UPDATE sessions SET status = 'active', pending_since = NULL, version = 3 WHERE id = $1`,
      [sessionId],
    ]);
    await both(at, 'active', 'in_use');
    at = await commit([
      `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = 'signed_out',
         version = 4 WHERE id = $1`,
      [sessionId],
    ]);
    const ended = await within1s(client, at, sessionShows(sessionId, 'ended'));
    expect(ended).toMatchObject({
      branchId: branch.id,
      data: { stationId: seat, endReason: 'signed_out', version: 4, displayName: 'Bea' },
    });
    expect(ended.data.endedAt).toEqual(expect.any(String));
  });

  it('a PC added, blocked, allowed, updated, marked as duplicate and removed', async () => {
    const branch = await newBranch();
    const client = await watch(branch.id);
    // The request includes its commit, so this is the stricter measure.
    const asked = performance.now();
    const pc = await newPc(branch);
    await within1s(
      client,
      asked,
      seatShows(pc.stationId, () => true),
    );
    const seat = pc.stationId;
    const device = (set: string) => commit([`UPDATE devices SET ${set} WHERE id = $1`, [pc.id]]);

    let at = await device(`status = 'blocked'`);
    await within1s(
      client,
      at,
      seatShows(seat, (s) => s.blocked),
    );
    at = await device(`status = 'active'`);
    await within1s(
      client,
      at,
      seatShows(seat, (s) => !s.blocked),
    );
    at = await device(`client_version = '2.3.4'`);
    await within1s(
      client,
      at,
      seatShows(seat, (s) => s.clientVersion === '2.3.4'),
    );
    // A heartbeat sends nothing: the next message is the one of the change after it.
    await device(`last_seen_at = now()`);
    at = await device(`duplicate_seen_at = now() - interval '598 seconds'`);
    const next = stationIn((await client.next()) as Event);
    expect(next).toMatchObject({ stationId: seat, duplicate: true });
    // The mark ends without a commit.
    await until(
      client,
      seatShows(seat, (s) => !s.duplicate),
    );
    expect(performance.now() - at).toBeGreaterThan(1_500);
    at = await commit(['DELETE FROM hosts WHERE station_id = $1', [seat]]);
    await within1s(
      client,
      at,
      seatShows(seat, (s) => s.clientVersion === undefined),
    );
  });

  it('a PC replaced on its seat, and a session moved, which Phase 3 will do', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const spare = await newPc(branch);
    const to = await newSeat(branch.id);
    const [guest] = await harness.query(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Ana') RETURNING id`,
      [branch.id],
    );
    const [session] = await harness.query(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       VALUES (uuidv7(), $1, $2, $3, 'pc', uuidv7()) RETURNING id`,
      [branch.id, pc.stationId, guest?.id],
    );
    await commit(['UPDATE devices SET client_version = $2 WHERE id = $1', [spare.id, '9.0.0']]);
    await commit(['DELETE FROM hosts WHERE station_id = $1', [spare.stationId]]);
    const client = await watch(branch.id);

    let at = await commit([
      'UPDATE hosts SET device_id = $2 WHERE station_id = $1',
      [pc.stationId, spare.id],
    ]);
    await within1s(
      client,
      at,
      seatShows(pc.stationId, (s) => s.clientVersion === '9.0.0'),
    );

    at = await commit([
      'UPDATE sessions SET station_id = $2, version = 2 WHERE id = $1',
      [session?.id, to],
    ]);
    const seen = new Set<string>();
    await within1s(client, at, (m) => {
      if (seatShows(pc.stationId, (s) => s.session === undefined)(m)) seen.add('left');
      if (seatShows(to, (s) => s.session?.id === session?.id)(m)) seen.add('arrived');
      return seen.size === 2;
    });
    await harness.query(
      `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = 'signed_out' WHERE id = $1`,
      [session?.id],
    );
  });

  it('200 seats changed in one commit', async () => {
    const branch = await newBranch();
    await commit([
      `INSERT INTO stations (id, branch_id, number, name)
       SELECT uuidv7(), $1, n, 'Seat' FROM generate_series(1, 200) n`,
      [branch.id],
    ]);
    const client = await watch(branch.id);
    const at = await commit([`UPDATE stations SET name = 'All' WHERE branch_id = $1`, [branch.id]]);
    const seen = new Set<string>();
    await within1s(client, at, (m) => {
      const station = stationIn(m);
      if (station?.name === 'All') seen.add(station.stationId);
      return seen.size === 200;
    });
  });

  it('a PC that goes away although it sends nothing, and one that comes back', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const client = await watch(branch.id);
    const socket = await pc.connect();
    await until(
      client,
      seatShows(pc.stationId, (s) => s.status === 'idle'),
    );
    const at = performance.now();
    socket.close();
    await within1s(
      client,
      at,
      seatShows(pc.stationId, (s) => s.status === 'offline'),
    );
    expect((await seatOf(branch.id, pc.stationId))?.status).toBe('offline');
  });

  it('a member disabled ends the session on the map of the seat, not of the home branch', async () => {
    const [home, away] = [await newBranch(), await newBranch()];
    const pc = await newPc(away);
    await pc.connect();
    const created = await harness.request('POST', '/customers', {
      token: manager.token,
      body: {
        username: 'map.member',
        displayName: 'Map Member',
        temporaryPassword: 'Vq7#tanglad-ulan',
        consent: true,
        homeBranchId: home.id,
      },
    });
    expect(created.status, created.text).toBe(201);
    const started = await post(`/branches/${away.id}/stations/${pc.stationId}/sessions`, {
      kind: 'member',
      customerId: created.json?.id,
    });
    expect(started.status, started.text).toBe(201);
    const [atHome, atSeat] = [await watch(home.id), await watch(away.id)];
    const disabled = await post(`/customers/${created.json?.id as string}/disable`, {
      version: created.json?.version,
      reason: 'test',
    });
    expect(disabled.status, disabled.text).toBe(200);
    const ended = await until(atSeat, sessionShows(started.json?.id as string, 'ended'));
    expect(ended).toMatchObject({ branchId: away.id, data: { endReason: 'member_disabled' } });
    expect(atHome.messages.map((m) => m.type)).not.toContain('session.updated');
  });

  it('closes the sockets when LISTEN is lost, and sends again after it is back', async () => {
    const branch = await newBranch();
    const seat = await newSeat(branch.id);
    const client = await watch(branch.id);
    await harness.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = 'club-server-listen'`,
    );
    expect(await client.closed).toBe(1013);
    expect((await seatOf(branch.id, seat))?.name).toBe('Seat');
    const again = await vi.waitFor(() => watch(branch.id), { timeout: 5_000 });
    const at = await commit([`UPDATE stations SET name = 'Back' WHERE id = $1`, [seat]]);
    await within1s(
      again,
      at,
      seatShows(seat, (s) => s.name === 'Back'),
    );
  });
});

/** Everything about the map that a client received. */
const mapEvents = (client: SocketClient) =>
  client.messages.filter((m) => m.type === 'station.updated' || m.type === 'session.updated');

/** A guest's session on a seat, written with SQL. */
async function guestSession(branchId: string, stationId: string) {
  const [guest] = await harness.query(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', 'Ana') RETURNING id`,
    [branchId],
  );
  const [session] = await harness.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
     VALUES (uuidv7(), $1, $2, $3, 'pc', uuidv7()) RETURNING id`,
    [branchId, stationId, guest?.id],
  );
  return { customerId: guest?.id as string, sessionId: session?.id as string };
}

const rename = (seat: string, name: string) =>
  commit(['UPDATE stations SET name = $2 WHERE id = $1', [seat, name]]);
const notify = (payload: object) =>
  harness.query(`SELECT pg_notify('club_map', $1)`, [JSON.stringify(payload)]);

describe('one branch does not see another, and a lost right ends the map', () => {
  it('sends a subscriber of branch A nothing about seats, sessions or members of B', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const [seatA, seatB] = [await newSeat(a.id), await newSeat(b.id)];
    const [onA, onB] = [await watch(a.id), await watch(b.id)];
    await rename(seatB, 'B1');
    await until(
      onB,
      seatShows(seatB, (s) => s.name === 'B1'),
    );
    const { customerId, sessionId } = await guestSession(b.id, seatB);
    await until(onB, sessionShows(sessionId, 'active'));
    await commit([`UPDATE customers SET display_name = 'Bea' WHERE id = $1`, [customerId]]);
    await until(
      onB,
      seatShows(seatB, (s) => s.session?.displayName === 'Bea'),
    );
    await rename(seatA, 'A1');
    const first = (await onA.next()) as Event;
    expect(stationIn(first)).toMatchObject({ stationId: seatA, name: 'A1' });
    expect(mapEvents(onA)).toHaveLength(1);
  });

  it('delivers nothing to A for a forged signal that pairs A with a seat of B', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const [seatA, seatB] = [await newSeat(a.id), await newSeat(b.id)];
    const { sessionId } = await guestSession(b.id, seatB);
    const [onA, onB] = [await watch(a.id), await watch(b.id)];
    await notify({ branchId: a.id, stationId: seatB, sessionId });
    // It was read and sent: to the seat's own branch.
    await until(onB, sessionShows(sessionId, 'active'));
    await rename(seatA, 'A1');
    const first = (await onA.next()) as Event;
    expect(stationIn(first)).toMatchObject({ stationId: seatA, name: 'A1' });
    expect(mapEvents(onA)).toHaveLength(1);
  });

  it.each([
    [
      'the session is revoked',
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
       WHERE operator_id = $1`,
    ],
    [
      'the operator is disabled',
      `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`,
    ],
  ])('closes a map subscriber when %s', async (_name, sql) => {
    const branch = await newBranch();
    const seat = await newSeat(branch.id);
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch.id }],
    });
    const client = await watch(branch.id, viewer.token);
    const still = await watch(branch.id);
    await commit([sql, [viewer.id]]);
    expect(await client.closed).toBe(4401);
    await rename(seat, 'After');
    await guestSession(branch.id, seat);
    await until(
      still,
      seatShows(seat, (s) => s.session !== undefined),
    );
    expect(mapEvents(client)).toEqual([]);
    const reply = await harness.request('GET', `/branches/${branch.id}/live-map`, {
      token: viewer.token,
    });
    expect(reply.status).toBe(401);
  });

  it('drops the map topic alone when hosts.view is removed', async () => {
    const branch = await newBranch();
    const seat = await newSeat(branch.id);
    const viewer = await harness.signedInOperator({
      assignments: [
        { permissions: ['branches.view'], branchId: branch.id },
        { permissions: ['hosts.view'], branchId: branch.id },
      ],
    });
    const client = await SocketClient.open(port());
    managers.push(client);
    await client.authenticate(viewer.token);
    const topics = [`branch:${branch.id}`, `branch:${branch.id}:map`];
    expect((await client.subscribe(randomUUID(), topics)).data.topics).toEqual(topics);
    const still = await watch(branch.id);
    await commit([
      `DELETE FROM operator_assignments WHERE operator_id = $1 AND permission_set_id IN
         (SELECT permission_set_id FROM permission_set_items WHERE permission_key = 'hosts.view')`,
      [viewer.id],
    ]);
    const reply = await until(client, (m) => m.type === 'subscription.updated', 8_000);
    expect(reply.data.topics).toEqual([`branch:${branch.id}`]);
    await rename(seat, 'After');
    await until(
      still,
      seatShows(seat, (s) => s.name === 'After'),
    );
    client.send({ type: 'heartbeat' });
    expect((await client.next()).type).toBe('connection.heartbeat');
    expect(mapEvents(client)).toEqual([]);
  });

  it('closes with 1013 the map whose signal cannot be served in 3 s, and no other', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const [seatA, seatB] = [await newSeat(a.id), await newSeat(b.id)];
    const [onA, onB] = [await watch(a.id), await watch(b.id)];
    // The reader cannot read seats while this is held.
    await writer.query('BEGIN');
    try {
      await writer.query('LOCK TABLE stations IN ACCESS EXCLUSIVE MODE');
      const at = performance.now();
      await notify({ branchId: a.id, stationId: seatA });
      expect(await onA.closed).toBe(1013);
      expect(performance.now() - at).toBeGreaterThan(2_900);
    } finally {
      await writer.query('ROLLBACK');
    }
    expect(onB.socket.readyState).toBe(onB.socket.OPEN);
    await rename(seatB, 'Open');
    await until(
      onB,
      seatShows(seatB, (s) => s.name === 'Open'),
    );
  });
});
