import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ApiHarness, type SignedIn } from './api-harness.js';

/** P2-39: the state of its seat and its settings are sent to the PC. */

let harness: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string };
let macs = 0;
let members = 0;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [
      {
        permissions: [
          'devices.manage',
          'hosts.view',
          'hosts.manage',
          'customers.view',
          'customers.manage',
        ],
      },
    ],
  });
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  branch = { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
});

afterEach(() => sockets.splice(0).forEach((socket) => socket.terminate()));

afterAll(async () => {
  await harness?.close();
});

async function newPc() {
  const n = ++macs;
  const mac = `02:00:00:39:00:${n.toString(16).padStart(2, '0')}`;
  const body = { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await harness.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const boot = async (bootId: string = randomUUID()) => {
    const reply = await harness.request('POST', '/devices/token', { body: { ...body, bootId } });
    expect(reply.status, reply.text).toBe(200);
    return { bootId, token: reply.json?.accessToken as string };
  };
  return {
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    boot,
  };
}

type Boot = { bootId: string; token: string };
type Message = { type: string; branchId?: string; data: Record<string, unknown> };

async function connect(boot: Boot) {
  const port = new URL(harness.base).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${HOST_SOCKET_PATH}`);
  sockets.push(socket);
  const messages: Message[] = [];
  socket.on('message', (data) =>
    messages.push(JSON.parse((data as Buffer).toString('utf8')) as Message),
  );
  socket.on('error', () => undefined);
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  await new Promise<void>((resolve) => socket.once('open', () => resolve()));
  const authenticate = (next: Boot = boot) =>
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        accessToken: next.token,
        bootId: next.bootId,
        clientVersion: '1.0.0',
      }),
    );
  authenticate();
  const all = (type: string) => messages.filter((m) => m.type === type).map((m) => m.data);
  await vi.waitFor(() => expect(all('host.seat_state')).toHaveLength(1), { timeout: 5_000 });
  return {
    socket,
    messages,
    closed,
    authenticate,
    all,
    state: () => all('host.seat_state').at(-1),
    config: () => all('host.config').at(-1),
  };
}

/** The limit of the acceptance criteria. */
const within1s = (check: () => void) => vi.waitFor(check, { timeout: 1_000, interval: 20 });

async function createMember() {
  const n = ++members;
  const reply = await harness.request('POST', '/customers', {
    token: manager.token,
    body: {
      username: `seat.member${n}`,
      displayName: `Seat Member ${n}`,
      temporaryPassword: 'Vq7#tanglad-ulan',
      consent: true,
      homeBranchId: branch.id,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  return { id: reply.json?.id as string, version: reply.json?.version as number, n };
}

/** A session as P2-11 will start one: there is no operation for it yet. */
async function seat(stationId: string, bootId: string, customerId: string) {
  const [session] = await harness.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4) RETURNING id`,
    [branch.id, stationId, customerId, bootId],
  );
  return session?.id as string;
}

async function stationVersion(stationId: string): Promise<number> {
  const [row] = await harness.query(`SELECT version FROM stations WHERE id = $1`, [stationId]);
  return row?.version as number;
}

async function changeDevice(id: string, action: string, body: Record<string, unknown> = {}) {
  const [row] = await harness.query(`SELECT version FROM devices WHERE id = $1`, [id]);
  const reply = await harness.request('POST', `/branches/${branch.id}/devices/${id}/${action}`, {
    token: manager.token,
    body: { version: row?.version as number, ...body },
  });
  expect(reply.status, reply.text).toBe(200);
}

describe('seat state and settings sent to the PC', () => {
  it('rule-01 sends the settings and the state after each authenticate, and only changes later', async () => {
    const pc = await newPc();
    const boot = await pc.boot();
    const host = await connect(boot);
    expect(host.messages.map((m) => m.type)).toEqual([
      'host.authenticated',
      'host.config',
      'host.seat_state',
    ]);
    expect(host.messages.slice(1).map((m) => m.branchId)).toEqual([branch.id, branch.id]);
    expect(host.config()).toEqual({
      stationId: pc.stationId,
      stationNumber: expect.any(Number) as number,
      stationName: expect.any(String) as string,
      lockMode: 'follow_image',
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
    });
    expect(host.state()).toEqual({
      serverTime: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/) as string,
      staffLocked: false,
      maintenance: false,
    });

    await sleep(1_500);
    expect(host.messages).toHaveLength(3);

    host.authenticate(await pc.boot(boot.bootId));
    await vi.waitFor(() => expect(host.messages).toHaveLength(6));
  });

  it('rule-01 sends a session of this boot id, with staff lock, maintenance and a new name', async () => {
    const pc = await newPc();
    const boot = await pc.boot();
    const host = await connect(boot);
    const member = await createMember();
    const sessionId = await seat(pc.stationId, boot.bootId, member.id);
    await within1s(() =>
      expect(host.state()?.session).toEqual({
        sessionId,
        customerKind: 'member',
        displayName: `Seat Member ${member.n}`,
        startedAt: expect.stringMatching(/Z$/) as string,
      }),
    );

    await harness.query(
      `UPDATE stations SET staff_locked = true, service_state = 'maintenance' WHERE id = $1`,
      [pc.stationId],
    );
    await within1s(() =>
      expect(host.state()).toMatchObject({ staffLocked: true, maintenance: true }),
    );

    await harness.query(`UPDATE customers SET display_name = 'Renamed' WHERE id = $1`, [member.id]);
    await within1s(() => expect(host.state()?.session).toMatchObject({ displayName: 'Renamed' }));
  });

  it('reports a seat that is out of order as in maintenance', async () => {
    const pc = await newPc();
    const host = await connect(await pc.boot());
    await harness.query(`UPDATE stations SET service_state = 'out_of_order' WHERE id = $1`, [
      pc.stationId,
    ]);
    await within1s(() => expect(host.state()).toMatchObject({ maintenance: true }));
  });

  it('rule-01 never sends a session that another boot id started', async () => {
    const pc = await newPc();
    const old = await pc.boot();
    const member = await createMember();
    await seat(pc.stationId, old.bootId, member.id);
    // The restart: the old session ends at this authenticate and is never shown.
    const boot = await pc.boot();
    const host = await connect(boot);
    expect(host.state()?.session).toBeUndefined();

    // One that appears under the old id afterwards is left out too.
    await seat(pc.stationId, old.bootId, (await createMember()).id);
    await sleep(1_200);
    expect(host.all('host.seat_state')).toHaveLength(1);
    host.authenticate(await pc.boot(boot.bootId));
    await vi.waitFor(() => expect(host.all('host.seat_state').length).toBeGreaterThan(1));
    expect(host.all('host.seat_state').filter((s) => s.session !== undefined)).toEqual([]);
  });

  it.each([
    ['disable', { reason: 'rule break' }],
    ['reset-password', { temporaryPassword: 'Jk4!bagong-araw' }],
  ])('rule-01 locks the PC within 1 s of a %s', async (action, extra) => {
    const pc = await newPc();
    const boot = await pc.boot();
    const member = await createMember();
    await seat(pc.stationId, boot.bootId, member.id);
    const host = await connect(boot);
    expect(host.state()?.session).toBeDefined();

    const reply = await harness.request('POST', `/customers/${member.id}/${action}`, {
      token: manager.token,
      body: { version: member.version, ...extra },
    });
    expect(reply.status, reply.text).toBe(200);
    await within1s(() => expect(host.all('host.seat_state')).toHaveLength(2));
    expect(host.state()?.session).toBeUndefined();
  });

  it('pushes a lock switch, a trial release and the branch settings', async () => {
    const pc = await newPc();
    const host = await connect(await pc.boot());
    const station = async (body: Record<string, unknown>) => {
      const reply = await harness.request(
        'PATCH',
        `/branches/${branch.id}/stations/${pc.stationId}`,
        {
          token: manager.token,
          body: { version: await stationVersion(pc.stationId), ...body },
        },
      );
      expect(reply.status, reply.text).toBe(200);
    };
    await station({ lockMode: 'lock_off', trialReleaseMinutes: 15 });
    await within1s(() =>
      expect(host.config()).toMatchObject({ lockMode: 'lock_off', trialReleaseMinutes: 15 }),
    );
    await station({ trialReleaseMinutes: null });
    await within1s(() => expect(host.config()).not.toHaveProperty('trialReleaseMinutes'));

    const current = await harness.request('GET', `/branches/${branch.id}/pc-settings`, {
      token: manager.token,
    });
    const reply = await harness.request('PATCH', `/branches/${branch.id}/pc-settings`, {
      token: manager.token,
      body: {
        version: current.json?.version as number,
        guestSignInEnabled: false,
        offlineTimeoutSeconds: 240,
      },
    });
    expect(reply.status, reply.text).toBe(200);
    await within1s(() =>
      expect(host.config()).toMatchObject({
        guestSignInEnabled: false,
        offlineTimeoutSeconds: 240,
      }),
    );
    // Only what changed was sent again.
    expect(host.all('host.seat_state')).toHaveLength(1);
  });

  it('sends nothing for a change that was rolled back', async () => {
    const pc = await newPc();
    const host = await connect(await pc.boot());
    await harness.query(
      `DO $$ BEGIN
         UPDATE stations SET staff_locked = true WHERE id = '${pc.stationId}';
         RAISE EXCEPTION 'undo';
       EXCEPTION WHEN OTHERS THEN NULL; END $$`,
    );
    await sleep(1_200);
    expect(host.messages).toHaveLength(3);
  });

  it.each(['block', 'remove'])('rule-10 closes the socket of a PC on %s', async (action) => {
    const pc = await newPc();
    const host = await connect(await pc.boot());
    await changeDevice(pc.id, action);
    expect(await host.closed).toBe(4410);
  });

  it('rule-10 closes both PCs of a replace; the new one then learns its seat', async () => {
    const [old, next] = [await newPc(), await newPc()];
    const oldHost = await connect(await old.boot());
    const boot = await next.boot();
    const nextHost = await connect(boot);
    await changeDevice(next.id, 'replace', { stationId: old.stationId });
    expect(await oldHost.closed).toBe(4410);
    expect(await nextHost.closed).toBe(1013);
    // It was never told of the other seat on the old socket.
    expect(nextHost.all('host.config')).toHaveLength(1);
    const again = await connect(boot);
    expect(again.config()).toMatchObject({ stationId: old.stationId });
  });
});
