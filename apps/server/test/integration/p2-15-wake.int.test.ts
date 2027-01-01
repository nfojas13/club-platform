import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { networkInterfaces } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { magicPacket } from '../../src/lan-helper/magic-packet.js';
import { startWakeServer, type WakeServer } from '../../src/lan-helper/wake-server.js';
import { LanHelperClient } from '../../src/modules/devices/lan-helper.client.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/**
 * P2-15: the wake command, with the helper's socket server in this process. Its networks and its
 * UDP sender are stand-ins, so no packet leaves the machine.
 */

const folder = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'clw-'));
const path =
  folder === undefined ? `\\\\.\\pipe\\club-test-${randomUUID()}` : join(folder, 'wake.sock');

let harness: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string };
let helper: WakeServer | undefined;
let sent: [string, number, string][] = [];
let sends = true;
let n = 0;

const startHelper = async (): Promise<void> => {
  helper = await startWakeServer({
    path,
    onError: () => {},
    interfaces: () =>
      ({
        eth0: [
          { family: 'IPv4', address: '192.168.50.2', netmask: '255.255.255.0', internal: false },
        ],
      }) as unknown as ReturnType<typeof networkInterfaces>,
    openSender: () =>
      Promise.resolve({
        send: (packet, port, address) => {
          sent.push([packet.toString('hex'), port, address]);
          return Promise.resolve(sends);
        },
        close: () => {},
      }),
  });
};
const stopHelper = async (): Promise<void> => {
  await helper?.close();
  helper = undefined;
};

beforeAll(async () => {
  harness = await ApiHarness.start({ pcConfig: { lanHelperSocket: path } });
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'hosts.control'] }],
  });
  branch = await newBranch();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  sent = [];
  sends = true;
  if (helper === undefined) await startHelper();
});

afterAll(async () => {
  await stopHelper();
  await harness?.close();
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
});

async function newBranch() {
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

/** A PC that is off: added, never connected. */
async function newPc(at = branch) {
  const mac = `02:00:00:15:00:${(++n).toString(16).padStart(2, '0')}`;
  const reply = await harness.request('POST', '/devices/hello', {
    body: { setupKey: at.key, macAddress: mac, clientVersion: '1.0.0' },
  });
  expect(reply.status, reply.text).toBe(200);
  return {
    mac,
    id: reply.json?.deviceId as string,
    stationId: reply.json?.stationId as string,
    branchId: at.id,
  };
}

async function emptySeat(retired = false) {
  const [seat] = await harness.query(
    `INSERT INTO stations (id, branch_id, number, name, retired)
     VALUES (uuidv7(), $1, $2, 'Empty', $3) RETURNING id`,
    [branch.id, 800 + ++n, retired],
  );
  return { stationId: seat?.id as string, branchId: branch.id };
}

const wake = (
  seat: { stationId: string; branchId: string },
  key: string = randomUUID(),
  token = manager.token,
) =>
  harness.request('POST', `/branches/${seat.branchId}/stations/${seat.stationId}/commands`, {
    token,
    body: { type: 'wake' },
    headers: { 'idempotency-key': key },
  });

const codeOf = (reply: ApiReply) => [reply.status, reply.json?.code];
const commandsOf = (stationId: string) =>
  harness.query(`SELECT * FROM host_commands WHERE station_id = $1 ORDER BY requested_at`, [
    stationId,
  ]);
const auditsOf = (stationId: string) =>
  harness.query(`SELECT * FROM audit_log WHERE entity_id = $1`, [stationId]);

describe('P2-15 wake', () => {
  it('rule-10 sends the station MAC once, audited without it, and answers sent', async () => {
    const pc = await newPc();
    const key = randomUUID();
    const reply = await wake(pc, key);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toEqual({
      commandId: expect.any(String) as string,
      type: 'wake',
      status: 'sent',
    });
    expect(sent).toEqual([[magicPacket(pc.mac).toString('hex'), 9, '192.168.50.255']]);
    const [row, ...more] = await commandsOf(pc.stationId);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ status: 'sent', expires_at: null, result_at: null });
    const [entry, ...others] = await auditsOf(pc.stationId);
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ action: 'station.command_sent' });
    expect(JSON.stringify(entry)).toContain(pc.id);
    expect(JSON.stringify(entry)).not.toContain(pc.mac);

    // A replay answers the same and sends nothing, also without the helper.
    expect((await wake(pc, key)).json).toEqual(reply.json);
    await stopHelper();
    expect((await wake(pc, key)).json).toEqual(reply.json);
    expect(sent).toHaveLength(1);
    expect(await commandsOf(pc.stationId)).toHaveLength(1);
  });

  it('records nothing without a helper, and the same key works once it is back', async () => {
    const pc = await newPc();
    const key = randomUUID();
    await stopHelper();
    expect(codeOf(await wake(pc, key))).toEqual([409, 'wake_unavailable']);
    expect(await commandsOf(pc.stationId)).toEqual([]);
    expect(await auditsOf(pc.stationId)).toEqual([]);
    await startHelper();
    expect((await wake(pc, key)).json).toMatchObject({ status: 'sent' });
    expect(sent).toHaveLength(1);
  });

  it('refuses the seat before the helper: retired, archived, no PC', async () => {
    const other = await newBranch();
    const archivedPc = await newPc(other);
    await harness.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [other.id]);
    const retiredSeat = await emptySeat(true);
    const bare = await emptySeat();
    await stopHelper();
    expect(codeOf(await wake(retiredSeat))).toEqual([409, 'station_retired']);
    expect(codeOf(await wake(archivedPc))).toEqual([409, 'branch_already_archived']);
    expect(codeOf(await wake(bare))).toEqual([409, 'station_has_no_pc']);
    expect((await wake({ stationId: randomUUID(), branchId: branch.id })).status).toBe(404);
  });

  it('wakes a blocked PC in maintenance, which stays blocked', async () => {
    const pc = await newPc();
    await harness.query(`UPDATE devices SET status = 'blocked' WHERE id = $1`, [pc.id]);
    await harness.query(`UPDATE stations SET service_state = 'maintenance' WHERE id = $1`, [
      pc.stationId,
    ]);
    const version = () =>
      harness.query(`SELECT version FROM stations WHERE id = $1`, [pc.stationId]);
    const before = await version();
    expect((await wake(pc)).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(await version()).toEqual(before);
  });

  it('marks the command failed when the send fails after the commit', async () => {
    const pc = await newPc();
    sends = false;
    const reply = await wake(pc);
    expect(reply.json).toMatchObject({ status: 'sent' });
    expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'failed' });
    expect(harness.capture.raw.join()).toContain('host_wake_not_sent');
    expect(harness.capture.raw.join()).not.toContain(pc.mac);
  });

  it('still answers sent when the helper fails after the check', async () => {
    const pc = await newPc();
    const client = harness.app.get(LanHelperClient);
    const original = client.wake.bind(client);
    vi.spyOn(client, 'wake').mockImplementationOnce(async (mac) => {
      await stopHelper();
      return original(mac);
    });
    const key = randomUUID();
    const reply = await wake(pc, key);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ status: 'sent' });
    expect((await commandsOf(pc.stationId))[0]).toMatchObject({ status: 'failed' });
    expect((await wake(pc, key)).json).toEqual(reply.json);
    expect(sent).toEqual([]);
  });

  it('asks the helper for the packet only after the command is committed', async () => {
    const pc = await newPc();
    const client = harness.app.get(LanHelperClient);
    const original = client.wake.bind(client);
    let committed = 0;
    vi.spyOn(client, 'wake').mockImplementation(async (mac) => {
      // Another connection sees only what is committed.
      committed = (await commandsOf(pc.stationId)).length;
      return original(mac);
    });
    await wake(pc);
    expect(committed).toBe(1);
  });

  it('rule-10 is refused without hosts.control, and nothing is sent', async () => {
    const pc = await newPc();
    const other = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage'] }],
    });
    expect((await wake(pc, randomUUID(), other.token)).status).toBe(403);
    expect(sent).toEqual([]);
    expect(await commandsOf(pc.stationId)).toEqual([]);
  });
});
