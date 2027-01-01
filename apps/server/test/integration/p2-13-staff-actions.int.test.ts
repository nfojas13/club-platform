import { randomUUID } from 'node:crypto';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { stationActionsRepository } from '../../src/db/station-actions-repository.js';
import { HostSockets } from '../../src/modules/devices/host-sockets.service.js';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/** P2-13: what staff do to a seat. */

const TEMPORARY = 'Vq7#tanglad-ulan';

let harness: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string };
let macs = 0;
let members = 0;
const sockets: WebSocket[] = [];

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
  branch = await newBranch();
});

afterEach(async () => {
  vi.restoreAllMocks();
  sockets.splice(0).forEach((socket) => socket.terminate());
  await harness.query(
    `UPDATE sessions SET status = 'ended', ended_at = greatest(now(), started_at),
       end_reason = 'signed_out' WHERE status <> 'ended'`,
  );
});

afterAll(async () => {
  await harness?.close();
});

async function newBranch() {
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

type Boot = { bootId: string; token: string };

async function newPc(at = branch) {
  const n = ++macs;
  const mac = `02:00:00:13:${(n >> 8).toString(16).padStart(2, '0')}:${(n & 255).toString(16).padStart(2, '0')}`;
  const body = { setupKey: at.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await harness.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const boot = async (bootId: string = randomUUID()): Promise<Boot> => {
    const reply = await harness.request('POST', '/devices/token', { body: { ...body, bootId } });
    expect(reply.status, reply.text).toBe(200);
    return { bootId, token: reply.json?.accessToken as string };
  };
  return {
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    branch: at,
    boot,
  };
}

type Message = { type: string; data: Record<string, unknown> };

/** Opens a socket and sends authenticate; it does not wait for the answer. */
async function dial(boot: Boot) {
  const port = new URL(harness.base).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${HOST_SOCKET_PATH}`);
  sockets.push(socket);
  const messages: Message[] = [];
  socket.on('message', (data) =>
    messages.push(JSON.parse((data as Buffer).toString('utf8')) as Message),
  );
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('open', () => resolve()));
  const send = (message: unknown) => socket.send(JSON.stringify(message));
  send({
    type: 'authenticate',
    accessToken: boot.token,
    bootId: boot.bootId,
    clientVersion: '1.0.0',
  });
  const ready = () =>
    vi.waitFor(() => expect(messages.map((m) => m.type)).toContain('host.seat_state'), {
      timeout: 5_000,
    });
  const seat = () => messages.filter((m) => m.type === 'host.seat_state').at(-1)?.data;
  const commands = () => messages.filter((m) => m.type === 'host.command').map((m) => m.data);
  return { socket, send, messages, ready, seat, commands };
}

async function livePc(at = branch) {
  const pc = await newPc(at);
  const boot = await pc.boot();
  const host = await dial(boot);
  await host.ready();
  return { ...pc, ...boot, host };
}

type Pc = Awaited<ReturnType<typeof livePc>>;

async function disconnect(pc: Pc) {
  pc.host.socket.close();
  await vi.waitFor(() => expect(harness.app.get(LiveHosts).isLive(pc.id, pc.bootId)).toBe(false));
}

async function createMember() {
  const n = ++members;
  const reply = await harness.request('POST', '/customers', {
    token: manager.token,
    body: {
      username: `staff.member${n}`,
      displayName: `Staff Member ${n}`,
      temporaryPassword: TEMPORARY,
      consent: true,
      homeBranchId: branch.id,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  return { id: reply.json?.id as string };
}

interface Options {
  as?: SignedIn;
  key?: string;
}

const post = (path: string, body: unknown, { as = manager, key = randomUUID() }: Options = {}) =>
  harness.request('POST', path, {
    token: as.token,
    body,
    headers: { 'idempotency-key': key },
  });
const seatPath = (pc: { stationId: string; branch: { id: string } }) =>
  `/branches/${pc.branch.id}/stations/${pc.stationId}`;
const start = (pc: Pc, body: object = { kind: 'guest' }, options?: Options) =>
  post(`${seatPath(pc)}/sessions`, body, options);
const signIn = (pc: Pc, member: { id: string }, options?: Options) =>
  start(pc, { kind: 'member', customerId: member.id }, options);
const end = (id: unknown, version: unknown, options?: Options) =>
  post(`/branches/${branch.id}/sessions/${id as string}/end`, { version }, options);
const command = (
  pc: { stationId: string; branch: { id: string } },
  type: string,
  extra: object = {},
  options?: Options,
) => post(`${seatPath(pc)}/commands`, { type, ...extra }, options);
async function serviceState(pc: { stationId: string; branch: { id: string } }, value: string) {
  const [row] = await harness.query(`SELECT version FROM stations WHERE id = $1`, [pc.stationId]);
  return () =>
    post(`${seatPath(pc)}/service-state`, { version: row?.version, serviceState: value });
}

const codeOf = (reply: ApiReply) => [reply.status, reply.json?.code];
const rows = (stationId: string) =>
  harness.query(`SELECT * FROM sessions WHERE station_id = $1 ORDER BY started_at`, [stationId]);
const open = async (stationId: string) =>
  (await rows(stationId)).filter((row) => row.status !== 'ended');
const events = async (sessionId: unknown) =>
  (
    await harness.query(
      `SELECT type FROM session_events WHERE session_id = $1 ORDER BY occurred_at, id`,
      [sessionId],
    )
  ).map((row) => row.type);
const commandsOf = (stationId: string) =>
  harness.query(`SELECT * FROM host_commands WHERE station_id = $1 ORDER BY requested_at`, [
    stationId,
  ]);
const audits = (entityId: unknown) =>
  harness.query(`SELECT * FROM audit_log WHERE entity_id = $1 ORDER BY occurred_at, id`, [
    entityId,
  ]);

async function member(target: { id: string }, action: 'disable' | 'reset-password') {
  const [row] = await harness.query(`SELECT version FROM customers WHERE id = $1`, [target.id]);
  return post(`/customers/${target.id}/${action}`, {
    version: row?.version,
    ...(action === 'disable' ? { reason: 'test' } : { temporaryPassword: TEMPORARY }),
  });
}

async function deviceAction(pc: { id: string }, action: string, extra: object = {}) {
  const [row] = await harness.query(`SELECT version FROM devices WHERE id = $1`, [pc.id]);
  return post(`/branches/${branch.id}/devices/${pc.id}/${action}`, {
    version: row?.version,
    ...extra,
  });
}

/** Until this many statements wait for a lock. */
/** `event` narrows the count to waits of one kind, so that an unrelated wait does not pass for one. */
const waiting = (count: number, event: string | null = null) =>
  vi.waitFor(
    async () => {
      const [row] = await harness.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND ($1::text IS NULL OR wait_event = $1)`,
        [event],
      );
      expect(row?.n).toBeGreaterThanOrEqual(count);
    },
    { timeout: 1_500, interval: 10 },
  );

/** Holds a row lock while `work` runs. */
async function held<T>(sql: string, values: unknown[], work: () => Promise<T>): Promise<T> {
  const holder = new Client({ connectionString: harness.sandbox.superUrl() });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(sql, values);
    return await work().finally(() => holder.query('COMMIT'));
  } finally {
    await holder.end();
  }
}

/**
 * Runs `first` and then `second` while a lock holds `first` back, each only once the one before
 * waits in the database, then releases it: they go through in that order.
 */
async function inOrder<A, B>(
  sql: string,
  values: unknown[],
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  // Behind the member's lock only the advisory waits of the two requests count.
  const event = sql === HOLD_MEMBER ? 'advisory' : null;
  const { a, b } = await held(sql, values, async () => {
    const a = first();
    await waiting(1, event);
    const b = second();
    await waiting(2, event);
    return { a, b };
  });
  return [await a, await b];
}

const HOLD_DEVICE = `SELECT 1 FROM devices WHERE id = $1 FOR UPDATE`;
const HOLD_STATION = `SELECT 1 FROM stations WHERE id = $1 FOR UPDATE`;
const HOLD_MEMBER = `SELECT pg_advisory_xact_lock(hashtextextended('customer:' || $1, 0))`;

describe('staff sign-in and sign-out', () => {
  it('signs a member in to a connected seat, and the PC learns of it', async () => {
    const pc = await livePc();
    const guest = await createMember();
    await harness.query(
      `UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE id = $1`,
      [pc.id],
    );
    const reply = await signIn(pc, guest);
    expect(reply.status, reply.text).toBe(201);
    expect(reply.json).toMatchObject({
      branchId: branch.id,
      stationId: pc.stationId,
      customer: { id: guest.id, kind: 'member' },
      status: 'active',
      startedBy: 'operator',
      version: 1,
    });
    const [session] = await open(pc.stationId);
    expect(session).toMatchObject({ boot_id: pc.bootId, started_by: 'operator' });
    expect(session?.started_by_operator_id).toBe(manager.id);
    // The silence of the PC never predates the session.
    const [device] = await harness.query(
      `SELECT last_seen_at > now() - interval '1 minute' AS fresh FROM devices WHERE id = $1`,
      [pc.id],
    );
    expect(device?.fresh).toBe(true);
    await vi.waitFor(() =>
      expect(pc.host.seat()).toMatchObject({ session: { sessionId: reply.json?.id } }),
    );
    const entries = await audits(reply.json?.id);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({ action: 'session.started', actor_id: manager.id });
    expect(JSON.stringify(entry)).toContain(pc.id);
  });

  it('signs a guest in once for a double submit', async () => {
    const pc = await livePc();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      start(pc, { kind: 'guest' }, { key }),
      start(pc, { kind: 'guest' }, { key }),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.json?.id).toBe(b.json?.id);
    expect(await rows(pc.stationId)).toHaveLength(1);
    expect(await audits(a.json?.id)).toHaveLength(1);
    expect(codeOf(await start(pc, { kind: 'member', customerId: randomUUID() }, { key }))).toEqual([
      422,
      'idempotency_key_reused',
    ]);
  });

  it('refuses a seat that is offline, taken or in maintenance, and a bad body', async () => {
    const pc = await livePc();
    const other = await livePc();
    const someone = await createMember();
    expect((await signIn(pc, someone)).status).toBe(201);
    expect(codeOf(await start(pc))).toEqual([409, 'station_in_use']);
    expect(codeOf(await signIn(pc, someone))).toEqual([409, 'station_in_use']);
    expect(codeOf(await signIn(other, someone))).toEqual([409, 'member_in_use']);
    expect((await (await serviceState(other, 'maintenance'))()).status).toBe(200);
    expect(codeOf(await start(other))).toEqual([409, 'station_unavailable']);
    const off = await livePc();
    await disconnect(off);
    expect(codeOf(await start(off))).toEqual([409, 'station_offline']);
    expect(codeOf(await signIn(off, { id: randomUUID() }))).toEqual([409, 'station_offline']);
    expect((await start(other, { kind: 'member' })).status).toBe(400);
    expect((await start(other, { kind: 'guest', customerId: someone.id })).status).toBe(400);
    const free = await livePc();
    expect((await signIn(free, { id: randomUUID() })).status).toBe(404);
    const disabled = await createMember();
    expect((await member(disabled, 'disable')).status).toBe(200);
    expect(codeOf(await signIn(free, disabled))).toEqual([409, 'member_disabled']);
    expect(await rows(free.stationId)).toHaveLength(0);
  });

  it('refuses a guest where guests are off', async () => {
    const at = await newBranch();
    const pc = await livePc(at);
    await harness.query(
      `INSERT INTO branch_pc_settings (branch_id, guest_sign_in_enabled) VALUES ($1, false)`,
      [at.id],
    );
    expect(codeOf(await start(pc))).toEqual([409, 'guest_sign_in_off']);
  });

  it('ends a pending session of the member elsewhere', async () => {
    const [from, to] = [await livePc(), await livePc()];
    const someone = await createMember();
    const first = await signIn(from, someone);
    await harness.query(
      `UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`,
      [first.json?.id],
    );
    expect((await signIn(to, someone)).status).toBe(201);
    expect((await rows(from.stationId))[0]).toMatchObject({ end_reason: 'signed_in_elsewhere' });
    const ended = (await audits(first.json?.id)).find((row) => row.action === 'session.ended');
    expect(JSON.stringify(ended?.changes)).toContain(from.id);
  });

  it('signs out a session, also a pending one, once', async () => {
    const pc = await livePc();
    const started = await start(pc);
    const id = started.json?.id;
    expect(codeOf(await end(id, 9))).toEqual([409, 'stale_version']);
    await harness.query(
      `UPDATE sessions SET status = 'pending', pending_since = now(), version = 2 WHERE id = $1`,
      [id],
    );
    const key = randomUUID();
    const reply = await end(id, 2, { key });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ status: 'ended', endReason: 'ended_by_operator' });
    expect((await end(id, 2, { key })).json).toEqual(reply.json);
    // Ended: returned unchanged, whatever the version.
    expect((await end(id, 1)).json).toEqual(reply.json);
    expect(await events(id)).toEqual(['started', 'ended']);
    expect((await audits(id)).map((row) => row.action).sort()).toEqual([
      'session.ended',
      'session.started',
    ]);
    await vi.waitFor(() => expect(pc.host.seat()).not.toHaveProperty('session'));
    expect((await end(randomUUID(), 1)).status).toBe(404);
  });
});

describe('commands', () => {
  it('locks and unlocks the seat, which survives a reconnect', async () => {
    const pc = await livePc();
    const locked = await command(pc, 'lock');
    expect(locked.status, locked.text).toBe(200);
    expect(locked.json).toMatchObject({ type: 'lock', status: 'applied' });
    expect(locked.json).not.toHaveProperty('expiresAt');
    await vi.waitFor(() => expect(pc.host.seat()).toMatchObject({ staffLocked: true }));
    await disconnect(pc);
    const again = await dial(pc);
    await again.ready();
    expect(again.seat()).toMatchObject({ staffLocked: true });
    again.socket.close();
    // Also while the PC is away.
    expect((await command(pc, 'unlock')).status).toBe(200);
    await vi.waitFor(() => expect(harness.app.get(LiveHosts).isLive(pc.id, pc.bootId)).toBe(false));
    const back = await dial(pc);
    await back.ready();
    expect(back.seat()).toMatchObject({ staffLocked: false });
    expect(back.seat()).not.toHaveProperty('session');
    expect(back.commands()).toEqual([]);
    expect((await commandsOf(pc.stationId)).map((row) => row.status)).toEqual([
      'applied',
      'applied',
    ]);
  });

  it('sends a message once, and records one result of it', async () => {
    const [pc, stranger] = [await livePc(), await livePc()];
    const key = randomUUID();
    const body = { message: 'Closing soon\nPlease save' };
    const [a, b] = await Promise.all([
      command(pc, 'message', body, { key }),
      command(pc, 'message', body, { key }),
    ]);
    expect(a.status, a.text).toBe(200);
    expect(b.json).toEqual(a.json);
    expect(a.json).toMatchObject({ type: 'message', status: 'sent' });
    await vi.waitFor(() => expect(pc.host.commands()).toHaveLength(1));
    const [sent] = pc.host.commands();
    expect(sent).toMatchObject({
      commandId: a.json?.commandId,
      command: 'message',
      message: body.message,
      expiresInSeconds: 30,
    });
    const [row] = await commandsOf(pc.stationId);
    expect((row?.expires_at as Date).getTime() - (row?.requested_at as Date).getTime()).toBe(
      30_000,
    );
    const report = (host: Pc['host'], outcome: string) =>
      host.send({ type: 'command_result', commandId: a.json?.commandId, outcome });
    // Another seat's PC changes nothing.
    report(stranger.host, 'failed');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'sent' });
    report(pc.host, 'done');
    await vi.waitFor(async () =>
      expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'done' }),
    );
    report(pc.host, 'failed');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'done' });
    expect(pc.host.commands()).toHaveLength(1);
    const entries = await audits(pc.stationId);
    expect(entries.map((row) => row.action)).toEqual(['station.command_sent']);
    expect(JSON.stringify(entries)).toContain(pc.id);
    expect(JSON.stringify(entries)).not.toContain('Closing soon');
    expect(JSON.stringify(harness.capture)).not.toContain('Closing soon');
  });

  it.each([
    ['restart', 'operator_restart'],
    ['shutdown', 'operator_shutdown'],
  ])('%s ends the session first', async (type, reason) => {
    const pc = await livePc();
    const started = await start(pc);
    const reply = await command(pc, type);
    expect(reply.status, reply.text).toBe(200);
    await vi.waitFor(() => expect(pc.host.commands()).toHaveLength(1));
    expect((await rows(pc.stationId))[0]).toMatchObject({ end_reason: reason });
    expect(await events(started.json?.id)).toEqual(['started', 'ended']);
    expect((await audits(started.json?.id)).map((row) => row.action)).toContain('session.ended');
  });

  it('refuses a PC that is away, and keeps nothing for it', async () => {
    const pc = await livePc();
    await start(pc);
    await disconnect(pc);
    const key = randomUUID();
    for (const [type, extra] of [
      ['message', { message: 'hello' }],
      ['restart', {}],
      ['shutdown', {}],
    ] as const) {
      expect(codeOf(await command(pc, type, extra, { key }))).toEqual([409, 'station_offline']);
    }
    expect(await open(pc.stationId)).toHaveLength(1);
    expect(await commandsOf(pc.stationId)).toHaveLength(0);
    const back = await dial(pc);
    await back.ready();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(back.commands()).toEqual([]);
  });

  it('never hands a command to a later socket', async () => {
    const pc = await livePc();
    const hosts = harness.app.get(HostSockets);
    const send = hosts.sendCommand.bind(hosts);
    // As if the PC had reconnected between the commit and the sending: another socket id.
    vi.spyOn(hosts, 'sendCommand').mockImplementationOnce((deviceId, _socketId, data) =>
      send(deviceId, randomUUID(), data),
    );
    await disconnect(pc);
    const later = await dial(pc);
    await later.ready();
    const reply = await command(pc, 'message', { message: 'late' });
    expect(reply.json).toMatchObject({ status: 'expired' });
    expect(later.commands()).toEqual([]);
    expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'expired' });
  });

  it('answers wake, and refuses a bad message', async () => {
    const pc = await livePc();
    expect(codeOf(await command(pc, 'wake'))).toEqual([409, 'wake_unavailable']);
    const [seat] = await harness.query(
      `INSERT INTO stations (id, branch_id, number, name)
       VALUES (uuidv7(), $1, 900, 'Empty') RETURNING id`,
      [branch.id],
    );
    const empty = { stationId: seat?.id as string, branch };
    expect(codeOf(await command(empty, 'wake'))).toEqual([409, 'station_has_no_pc']);
    expect((await command(empty, 'lock')).status).toBe(200);
    for (const message of [
      'a\u0007b',
      'a\u061cb',
      'a\u200eb',
      'a\u202eb',
      'a\tb',
      '',
      'x'.repeat(301),
    ]) {
      expect((await command(pc, 'message', { message })).status, JSON.stringify(message)).toBe(400);
    }
    expect((await command(pc, 'message')).status).toBe(400);
    expect((await command(pc, 'lock', { message: 'no' })).status).toBe(400);
    expect((await command(pc, 'message', { message: '\u{1F600}'.repeat(300) })).status).toBe(200);
  });
});

describe('the life of a command and the key of a PC', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('rule-01 counts the waits for the locks against the 30 s', async () => {
    const pc = await livePc();
    const pending = await held(HOLD_DEVICE, [pc.id], async () => {
      const reply = command(pc, 'message', { message: 'slow' });
      await waiting(1);
      await sleep(2_100);
      return { reply };
    });
    expect((await pending.reply).status).toBe(200);
    await vi.waitFor(() => expect(pc.host.commands()).toHaveLength(1));
    expect(pc.host.commands()[0]?.expiresInSeconds).toBeLessThanOrEqual(28);
    expect(pc.host.commands()[0]?.expiresInSeconds).toBeGreaterThan(20);
  });

  it('rule-01 sends nothing when no life is left, and records it as expired', async () => {
    const pc = await livePc();
    const insert = stationActionsRepository.insertCommand.bind(stationActionsRepository);
    vi.spyOn(stationActionsRepository, 'insertCommand').mockImplementationOnce(async (tx, row) => ({
      ...(await insert(tx, row)),
      remainingMs: 0,
    }));
    const send = vi.spyOn(harness.app.get(HostSockets), 'sendCommand');
    const reply = await command(pc, 'message', { message: 'too late' });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ status: 'expired' });
    expect(send).not.toHaveBeenCalled();
    expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'expired' });
  });

  it('answers expired, replays it without sending, also when storing it fails', async () => {
    const pc = await livePc();
    const send = vi.spyOn(harness.app.get(HostSockets), 'sendCommand').mockReturnValue(false);
    const key = randomUUID();
    const first = await command(pc, 'message', { message: 'lost' }, { key });
    expect(first.status, first.text).toBe(200);
    expect(first.json).toEqual({
      commandId: expect.any(String) as string,
      type: 'message',
      status: 'expired',
      expiresAt: expect.any(String) as string,
    });
    const again = await command(pc, 'message', { message: 'lost' }, { key });
    expect(again.status, again.text).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(send).toHaveBeenCalledTimes(1);

    vi.spyOn(stationActionsRepository, 'recordResult').mockRejectedValueOnce(new Error('down'));
    const unstored = await command(pc, 'message', { message: 'lost' });
    expect(unstored.status, unstored.text).toBe(200);
    expect(unstored.json).toMatchObject({ status: 'expired' });
  });

  it.each([
    ['expired', 'expired'],
    ['done', 'sent'],
  ])('replays a command the PC reported %s as %s, without sending', async (outcome, status) => {
    const pc = await livePc();
    const key = randomUUID();
    const first = await command(pc, 'message', { message: 'hello' }, { key });
    expect(first.json).toMatchObject({ status: 'sent' });
    await vi.waitFor(() => expect(pc.host.commands()).toHaveLength(1));
    pc.host.send({ type: 'command_result', commandId: first.json?.commandId, outcome });
    await vi.waitFor(async () =>
      expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: outcome }),
    );
    const again = await command(pc, 'message', { message: 'hello' }, { key });
    expect(again.json).toEqual({ ...first.json, status });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pc.host.commands()).toHaveLength(1);
  });

  it('keeps the session ended when a restart expires', async () => {
    const pc = await livePc();
    const started = await start(pc);
    vi.spyOn(harness.app.get(HostSockets), 'sendCommand').mockReturnValueOnce(false);
    const key = randomUUID();
    const reply = await command(pc, 'restart', {}, { key });
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ type: 'restart', status: 'expired' });
    expect((await command(pc, 'restart', {}, { key })).json).toEqual(reply.json);
    expect((await rows(pc.stationId))[0]).toMatchObject({ end_reason: 'operator_restart' });
    expect(await events(started.json?.id)).toEqual(['started', 'ended']);
    expect(await commandsOf(pc.stationId)).toHaveLength(1);
    expect(pc.host.commands()).toEqual([]);
  });

  it('rule-10 refuses a PC whose setup key is not live', async () => {
    const pc = await livePc();
    const [key] = await harness.query(
      `INSERT INTO setup_keys (id, branch_id, slot, key_hash, key_id, revoked_at)
       VALUES (uuidv7(), $1, 1, $2, substr(encode(sha256(decode($2, 'hex')), 'hex'), 1, 16), now())
       RETURNING id`,
      [branch.id, randomUUID().replaceAll('-', '').repeat(2)],
    );
    // The socket of a key revoked a moment ago, before the round of the host socket closes it.
    const live = harness.app.get(LiveHosts);
    const socket = live.current(pc.id);
    vi.spyOn(live, 'current').mockReturnValue(
      socket && { ...socket, setupKeyId: key?.id as string },
    );
    expect(codeOf(await start(pc))).toEqual([409, 'station_unavailable']);
    for (const [type, extra] of [
      ['message', { message: 'hello' }],
      ['restart', {}],
      ['shutdown', {}],
    ] as const) {
      expect(codeOf(await command(pc, type, extra))).toEqual([409, 'station_offline']);
    }
    expect(await rows(pc.stationId)).toHaveLength(0);
    expect(await commandsOf(pc.stationId)).toHaveLength(0);
  });

  it('keeps the socket of a PC when its command result cannot be written', async () => {
    const pc = await livePc();
    const failing = vi
      .spyOn(stationActionsRepository, 'recordResult')
      .mockRejectedValueOnce(new Error('no place in the share'));
    pc.host.send({ type: 'command_result', commandId: randomUUID(), outcome: 'done' });
    await vi.waitFor(() => expect(failing).toHaveBeenCalled());
    await sleep(200);
    expect(pc.host.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('rule-11 restarts once for a double submit', async () => {
    const pc = await livePc();
    const started = await start(pc);
    const key = randomUUID();
    const [a, b] = await Promise.all([
      command(pc, 'restart', {}, { key }),
      command(pc, 'restart', {}, { key }),
    ]);
    expect(a.status, a.text).toBe(200);
    expect(b.json).toEqual(a.json);
    await vi.waitFor(() => expect(pc.host.commands()).toHaveLength(1));
    await sleep(300);
    expect(pc.host.commands()).toHaveLength(1);
    expect(await commandsOf(pc.stationId)).toHaveLength(1);
    expect(await events(started.json?.id)).toEqual(['started', 'ended']);
    expect(await audits(started.json?.id)).toHaveLength(2);
    expect(await audits(pc.stationId)).toHaveLength(1);
  });

  it('rule-11 signs out once for a double submit', async () => {
    const pc = await livePc();
    const id = (await start(pc)).json?.id;
    const key = randomUUID();
    const [a, b] = await Promise.all([end(id, 1, { key }), end(id, 1, { key })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.json).toEqual(a.json);
    expect(await events(id)).toEqual(['started', 'ended']);
    expect(await audits(id)).toHaveLength(2);
  });
});

describe('maintenance', () => {
  it('is refused while someone is signed in, and reaches the PC', async () => {
    const pc = await livePc();
    const started = await start(pc);
    expect(codeOf(await (await serviceState(pc, 'maintenance'))())).toEqual([
      409,
      'station_in_use',
    ]);
    await end(started.json?.id, 1);
    const change = await serviceState(pc, 'maintenance');
    const reply = await change();
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ id: pc.stationId, serviceState: 'maintenance' });
    await vi.waitFor(() => expect(pc.host.seat()).toMatchObject({ maintenance: true }));
    expect(codeOf(await change())).toEqual([409, 'stale_version']);
    expect((await (await serviceState(pc, 'in_service'))()).status).toBe(200);
    expect((await audits(pc.stationId)).map((row) => row.action)).toEqual([
      'station.service_state_changed',
      'station.service_state_changed',
    ]);
  });
});

describe('permissions', () => {
  it('rule-10 is checked per operation and per branch', async () => {
    const pc = await livePc();
    const elsewhere = await harness.createBranch();
    const started = await start(pc);
    const calls = (as: SignedIn) => ({
      start: () => start(pc, { kind: 'guest' }, { as }),
      end: () => end(started.json?.id, 1, { as }),
      command: () => command(pc, 'lock', {}, { as }),
      state: () =>
        post(`${seatPath(pc)}/service-state`, { version: 1, serviceState: 'maintenance' }, { as }),
    });
    const without = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'hosts.manage', 'devices.manage'] }],
    });
    const wrongBranch = await harness.signedInOperator({
      assignments: [{ permissions: ['sessions.manage', 'hosts.control'], branchId: elsewhere }],
    });
    for (const call of Object.values(calls(without))) expect((await call()).status).toBe(403);
    for (const call of Object.values(calls(wrongBranch))) expect((await call()).status).toBe(404);
    // A record of another branch named under one the caller may act in.
    const path = `/branches/${elsewhere}/stations/${pc.stationId}`;
    for (const reply of [
      await post(`${path}/sessions`, { kind: 'guest' }, { as: wrongBranch }),
      await post(`${path}/commands`, { type: 'lock' }, { as: wrongBranch }),
      await post(
        `${path}/service-state`,
        { version: 1, serviceState: 'maintenance' },
        { as: wrongBranch },
      ),
      await post(
        `/branches/${elsewhere}/sessions/${started.json?.id as string}/end`,
        { version: 1 },
        { as: wrongBranch },
      ),
    ]) {
      expect(reply.status).toBe(404);
    }
    expect(await open(pc.stationId)).toHaveLength(1);
    expect(await commandsOf(pc.stationId)).toHaveLength(0);
  });
});

describe('races', () => {
  it.each(['disable', 'reset-password'] as const)(
    'rule-01 rule-10 a staff sign-in and a %s leave no session of the old state, in both orders',
    async (action) => {
      for (const signInFirst of [true, false]) {
        const pc = await livePc();
        const someone = await createMember();
        const [first, second] = await inOrder(
          HOLD_MEMBER,
          [someone.id],
          () => (signInFirst ? signIn(pc, someone) : member(someone, action)),
          () => (signInFirst ? member(someone, action) : signIn(pc, someone)),
        );
        const [started, changed] = signInFirst ? [first, second] : [second, first];
        expect(changed.status, changed.text).toBe(200);
        if (signInFirst) {
          expect(started.status, started.text).toBe(201);
          expect(await open(pc.stationId)).toHaveLength(0);
        } else if (action === 'disable') {
          expect(codeOf(started)).toEqual([409, 'member_disabled']);
          expect(await rows(pc.stationId)).toHaveLength(0);
        } else {
          // The reset signs out what was there; a later sign-in by staff is a new one.
          expect(started.status, started.text).toBe(201);
        }
      }
    },
  );

  it.each(['block', 'remove', 'replace'] as const)(
    'rule-10 a staff sign-in and a %s leave no open session on that seat, in both orders',
    async (action) => {
      for (const signInFirst of [true, false]) {
        const pc = await livePc();
        const spare = action === 'replace' ? await livePc() : undefined;
        const act = () =>
          spare === undefined
            ? deviceAction(pc, action)
            : deviceAction(spare, 'replace', { stationId: pc.stationId });
        // Replace locks the new PC first, so that it is the old one both wait for.
        const [first, second] = await inOrder(
          HOLD_DEVICE,
          [pc.id],
          () => (signInFirst ? start(pc) : act()),
          () => (signInFirst ? act() : start(pc)),
        );
        const [started, changed] = signInFirst ? [first, second] : [second, first];
        if (signInFirst) {
          expect(started.status, started.text).toBe(201);
          if (action === 'replace') {
            expect(codeOf(changed)).toEqual([409, 'station_in_use']);
            expect(await open(pc.stationId)).toHaveLength(1);
          } else {
            expect(changed.status, changed.text).toBe(200);
            expect(await open(pc.stationId)).toHaveLength(0);
          }
        } else {
          expect(changed.status, changed.text).toBe(200);
          expect(codeOf(started)).toEqual([409, 'station_unavailable']);
          expect(await open(pc.stationId)).toHaveLength(0);
        }
      }
    },
  );

  const retire = async (pc: Pc) => {
    const [row] = await harness.query(`SELECT version FROM stations WHERE id = $1`, [pc.stationId]);
    return harness.request('DELETE', `${seatPath(pc)}?version=${row?.version as number}`, {
      token: manager.token,
    });
  };
  const retired = async (pc: Pc) =>
    (await harness.query(`SELECT retired FROM stations WHERE id = $1`, [pc.stationId]))[0]?.retired;

  it('rule-10 a staff sign-in and a retirement leave the seat in place, in both orders', async () => {
    for (const signInFirst of [true, false]) {
      const pc = await livePc();
      const [first, second] = await inOrder(
        HOLD_STATION,
        [pc.stationId],
        () => (signInFirst ? start(pc) : retire(pc)),
        () => (signInFirst ? retire(pc) : start(pc)),
      );
      const [started, refused] = signInFirst ? [first, second] : [second, first];
      expect(started.status, started.text).toBe(201);
      // A seat with a PC is refused for that alone, whether or not somebody is signed in.
      expect(codeOf(refused)).toEqual([409, 'station_has_pc']);
      expect(await retired(pc)).toBe(false);
    }
  });

  it('rule-10 refuses to retire a seat with a session that staff started', async () => {
    // Production cannot reach this: a PC leaves its seat only by a removal, which ends the session,
    // or a replace, which is refused while one is open. The PC is taken off by hand, while the
    // sign-in that has passed its checks still holds the seat, so that the retirement waits for it.
    const pc = await livePc();
    const someone = await createMember();
    const replies = await held(HOLD_MEMBER, [someone.id], async () => {
      const started = signIn(pc, someone);
      await waiting(1);
      await harness.query(`DELETE FROM hosts WHERE device_id = $1`, [pc.id]);
      const refused = retire(pc);
      await waiting(2);
      return { started, refused };
    });
    expect((await replies.started).status).toBe(201);
    expect(codeOf(await replies.refused)).toEqual([409, 'station_in_use']);
    expect(await retired(pc)).toBe(false);
    expect(await open(pc.stationId)).toHaveLength(1);
  });

  it('rule-10 maintenance and a sign-in never both happen, in both orders', async () => {
    for (const signInFirst of [true, false]) {
      const pc = await livePc();
      const change = await serviceState(pc, 'maintenance');
      const [first, second] = await inOrder(
        HOLD_STATION,
        [pc.stationId],
        () => (signInFirst ? start(pc) : change()),
        () => (signInFirst ? change() : start(pc)),
      );
      const [started, changed] = signInFirst ? [first, second] : [second, first];
      if (signInFirst) {
        expect(started.status, started.text).toBe(201);
        expect(codeOf(changed)).toEqual([409, 'station_in_use']);
      } else {
        expect(changed.status, changed.text).toBe(200);
        expect(codeOf(started)).toEqual([409, 'station_unavailable']);
      }
    }
  });

  it('rule-01 a staff sign-in just before a new boot id is ended by it', async () => {
    const pc = await livePc();
    const someone = await createMember();
    let after: Awaited<ReturnType<typeof dial>> | undefined;
    const reply = await held(HOLD_MEMBER, [someone.id], async () => {
      const pending = signIn(pc, someone);
      await waiting(1);
      // The sign-in holds the PC's row and has seen the old socket live.
      await disconnect(pc);
      after = await dial(await pc.boot());
      await waiting(2);
      return { pending };
    });
    expect((await reply.pending).status).toBe(201);
    await after?.ready();
    expect((await rows(pc.stationId))[0]).toMatchObject({
      boot_id: pc.bootId,
      end_reason: 'pc_rebooted',
    });
    expect(after?.seat()).not.toHaveProperty('session');
  });

  it('rule-01 a staff sign-in just after a new boot id has that id', async () => {
    const pc = await livePc();
    await disconnect(pc);
    const boot = await pc.boot();
    let after: Awaited<ReturnType<typeof dial>> | undefined;
    const [, reply] = await inOrder(
      HOLD_DEVICE,
      [pc.id],
      async () => (after = await dial(boot)),
      async () => start(pc),
    );
    await after?.ready();
    expect(reply.status, reply.text).toBe(201);
    expect((await open(pc.stationId))[0]).toMatchObject({ boot_id: boot.bootId });
  });

  /** A session whose PC lost contact, about to come back with the same boot id. */
  async function lost() {
    const pc = await livePc();
    const started = await start(pc);
    await disconnect(pc);
    await harness.query(
      `UPDATE sessions SET status = 'pending', pending_since = now(), version = version + 1
       WHERE id = $1`,
      [started.json?.id],
    );
    return { pc, id: started.json?.id as string };
  }

  it('rule-11 a resume before a staff sign-out wins, with one event', async () => {
    const { pc, id } = await lost();
    let back: Awaited<ReturnType<typeof dial>> | undefined;
    const [, reply] = await inOrder(
      HOLD_DEVICE,
      [pc.id],
      async () => (back = await dial(pc)),
      () => end(id, 2),
    );
    await back?.ready();
    expect(codeOf(reply)).toEqual([409, 'stale_version']);
    expect((await open(pc.stationId))[0]).toMatchObject({ status: 'active' });
    expect(await events(id)).toEqual(['started', 'resumed']);
  });

  it('rule-11 a staff sign-out before a resume wins, with one event', async () => {
    const { pc, id } = await lost();
    let back: Awaited<ReturnType<typeof dial>> | undefined;
    const [reply] = await inOrder(
      HOLD_DEVICE,
      [pc.id],
      () => end(id, 2),
      async () => (back = await dial(pc)),
    );
    await back?.ready();
    expect(reply.status, reply.text).toBe(200);
    expect(await open(pc.stationId)).toHaveLength(0);
    expect(await events(id)).toEqual(['started', 'ended']);
    expect(back?.seat()).not.toHaveProperty('session');
  });
});
