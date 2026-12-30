import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/** P2-08: branch PC settings and the staff unlock code (ADR 0026, 0027). */

let harness: ApiHarness;
let manager: SignedIn;
let macs = 0;
const keys = new Map<string, string>();
const CODE = 'blue-otter-2931';

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'hosts.view'] }],
  });
});

afterAll(async () => {
  await harness?.close();
});

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];
const path = (branch: string) => `/branches/${branch}/pc-settings`;
const read = (branch: string, as = manager) =>
  harness.request('GET', path(branch), { token: as.token });
const patch = (branch: string, body: Record<string, unknown>, as = manager) =>
  harness.request('PATCH', path(branch), { token: as.token, body });
const setCode = (branch: string, version: number, staffCode: string, as = manager) =>
  harness.request('PUT', `${path(branch)}/staff-code`, {
    token: as.token,
    body: { version, staffCode },
  });

async function setupKey(branch: string): Promise<string> {
  let key = keys.get(branch);
  if (key === undefined) {
    const made = await harness.request('POST', `/branches/${branch}/setup-codes`, {
      token: manager.token,
    });
    expect(made.status, made.text).toBe(201);
    key = (made.json?.setupCode as string).split(':').pop() ?? '';
    keys.set(branch, key);
  }
  return key;
}

/** A PC of the branch with a token, connected unless said otherwise. */
async function newPc(branch: string, connected = true) {
  const pc = {
    setupKey: await setupKey(branch),
    macAddress: `02:00:00:08:00:${(++macs).toString(16).padStart(2, '0')}`,
    clientVersion: '1.0.0',
  };
  const added = await harness.request('POST', '/devices/hello', { body: pc });
  const bootId = randomUUID();
  const reply = await harness.request('POST', '/devices/token', { body: { ...pc, bootId } });
  expect(reply.status, reply.text).toBe(200);
  const id = added.json?.deviceId as string;
  if (connected) harness.app.get(LiveHosts).connected(id, bootId, 'stand-in');
  return {
    id,
    bootId,
    stationId: added.json?.stationId as string,
    token: reply.json?.accessToken as string,
  };
}

const unlock = (pc: { token: string }, staffCode: string) =>
  harness.request('POST', '/client/staff-unlock', { token: pc.token, body: { staffCode } });

async function branchWithCode() {
  const branch = await harness.createBranch();
  expect((await setCode(branch, 1, CODE)).status).toBe(200);
  return branch;
}

describe('PC settings of a branch', () => {
  it('answers the defaults for a branch without settings', async () => {
    const branch = await harness.createBranch();
    expect((await read(branch)).json).toEqual({
      branchId: branch,
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
      staffCodeSet: false,
      version: 1,
    });
  });

  it('changes what is sent, with a version and an audit entry', async () => {
    const branch = await harness.createBranch();
    const reply = await patch(branch, { version: 1, offlineTimeoutSeconds: 60 });
    expect(reply.json).toMatchObject({
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 60,
      version: 2,
    });
    expect((await patch(branch, { version: 2, guestSignInEnabled: false })).json?.version).toBe(3);
    expect(outcome(await patch(branch, { version: 2, guestSignInEnabled: true }))).toEqual([
      409,
      'stale_version',
    ]);
    // Nothing to change: no new version and no entry.
    expect((await patch(branch, { version: 3, guestSignInEnabled: false })).json?.version).toBe(3);
    const rows = await harness.query(
      `SELECT 1 FROM audit_log WHERE action = 'pc_settings.updated' AND entity_id = $1`,
      [branch],
    );
    expect(rows).toHaveLength(2);
  });

  it.each([59, 601, 90.5, '90'])('refuses an offline timeout of %s', async (value) => {
    const branch = await harness.createBranch();
    expect((await patch(branch, { version: 1, offlineTimeoutSeconds: value })).status).toBe(400);
  });

  it('takes a default host group of the same branch only', async () => {
    const branch = await harness.createBranch();
    const other = await harness.createBranch();
    const group = async (of: string) => {
      const [row] = await harness.query(
        'INSERT INTO host_groups (id, branch_id, name) VALUES (uuidv7(), $1, $2) RETURNING id',
        [of, randomBytes(4).toString('hex')],
      );
      return row?.id as string;
    };
    const foreign = await group(other);
    expect((await patch(branch, { version: 1, defaultHostGroupId: foreign })).status).toBe(400);
    const own = await group(branch);
    expect((await patch(branch, { version: 1, defaultHostGroupId: own })).json).toMatchObject({
      defaultHostGroupId: own,
    });
    const cleared = await patch(branch, { version: 2, defaultHostGroupId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json).not.toHaveProperty('defaultHostGroupId');
  });

  it('rule-10 needs devices.manage to change, in the branch', async () => {
    const branch = await harness.createBranch();
    const other = await harness.createBranch();
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch }],
    });
    expect((await read(branch, viewer)).status).toBe(200);
    expect((await read(other, viewer)).status).toBe(404);
    expect((await patch(branch, { version: 1 }, viewer)).status).toBe(403);
    expect((await setCode(branch, 1, CODE, viewer)).status).toBe(403);
    const local = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage'], branchId: branch }],
    });
    expect((await setCode(other, 1, CODE, local)).status).toBe(404);
  });
});

describe('the staff code', () => {
  it('is at least 8 characters and kept only as an Argon2id hash', async () => {
    const branch = await harness.createBranch();
    expect((await setCode(branch, 1, '1234567')).status).toBe(400);
    expect((await setCode(branch, 1, 'x'.repeat(65))).status).toBe(400);
    const reply = await setCode(branch, 1, CODE);
    expect(reply.json).toMatchObject({ staffCodeSet: true, version: 2 });
    expect(reply.text).not.toContain(CODE);
    expect(reply.text).not.toContain('argon2');
    const [row] = await harness.query(
      'SELECT staff_code_hash AS h FROM branch_pc_settings WHERE branch_id = $1',
      [branch],
    );
    expect(row?.h).toMatch(/^\$argon2id\$/);
    expect(outcome(await setCode(branch, 1, CODE))).toEqual([409, 'stale_version']);
  });

  it('unlocks with the right code only, audited, and never reaches a log or the audit', async () => {
    const from = harness.capture.lines.length;
    const branch = await branchWithCode();
    const pc = await newPc(branch);
    expect(outcome(await unlock(pc, 'wrong-guess-7731'))).toEqual([403, 'invalid_staff_code']);
    expect((await unlock(pc, CODE)).status).toBe(204);
    const rows = await harness.query(
      'SELECT action, actor_type, device_id, app FROM audit_log WHERE entity_id = $1 ORDER BY action COLLATE "C"',
      [pc.stationId],
    );
    const byDevice = { actor_type: 'device', device_id: pc.id, app: 'client' };
    expect(rows).toEqual([
      { action: 'station.staff_unlock_failed', ...byDevice },
      { action: 'station.staff_unlocked', ...byDevice },
    ]);
    const logged = JSON.stringify(harness.capture.lines.slice(from));
    const stored = JSON.stringify([
      await harness.query('SELECT * FROM audit_log'),
      await harness.query('SELECT * FROM login_attempts'),
    ]);
    for (const secret of [CODE, 'wrong-guess-7731', '$argon2id$']) {
      expect(logged).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    expect(logged).toContain('staff_unlock_failed');
  });

  it('needs a connected PC and a code that is set', async () => {
    const branch = await harness.createBranch();
    const pc = await newPc(branch, false);
    expect(outcome(await unlock(pc, CODE))).toEqual([409, 'station_offline']);
    harness.app.get(LiveHosts).connected(pc.id, pc.bootId, 'stand-in');
    expect(outcome(await unlock(pc, CODE))).toEqual([409, 'staff_code_not_set']);
    harness.app.get(LiveHosts).connected(pc.id, randomUUID(), 'stand-in');
    expect(outcome(await unlock(pc, CODE))).toEqual([409, 'duplicate_device']);
  });

  it('stops a PC after 5 wrong tries in 5 minutes, the right code too', async () => {
    const branch = await branchWithCode();
    const pc = await newPc(branch);
    const second = await newPc(branch);
    for (let i = 0; i < 5; i++) expect((await unlock(pc, `wrong-${i}`)).status).toBe(403);
    const reply = await unlock(pc, CODE);
    expect(outcome(reply)).toEqual([429, 'rate_limited']);
    const wait = Number(reply.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(300);
    expect((await unlock(second, CODE)).status).toBe(204);
    await harness.query(
      `UPDATE login_attempts SET attempted_at = attempted_at - interval '301 seconds'
       WHERE device_id = $1`,
      [pc.id],
    );
    expect((await unlock(pc, CODE)).status).toBe(204);
  });

  it('stops a branch after 20 wrong tries over all PCs, and no other branch', async () => {
    const branch = await branchWithCode();
    const other = await branchWithCode();
    for (let p = 0; p < 4; p++) {
      const pc = await newPc(branch);
      for (let i = 0; i < 5; i++) expect((await unlock(pc, 'wrong-code')).status).toBe(403);
    }
    expect((await unlock(await newPc(branch), CODE)).status).toBe(429);
    expect((await unlock(await newPc(other), CODE)).status).toBe(204);
  });

  it('gives parallel guesses no more answers than the limit', async () => {
    const branch = await branchWithCode();
    const pc = await newPc(branch);
    for (let i = 0; i < 4; i++) await unlock(pc, 'wrong-code');
    const replies = await Promise.all(Array.from({ length: 12 }, () => unlock(pc, 'wrong-code')));
    expect(replies.filter((r) => r.status === 403)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 429)).toHaveLength(11);
  });

  it('lets one of four PCs take the last try of a branch, and audits the limit once', async () => {
    const branch = await branchWithCode();
    for (let p = 0; p < 4; p++) {
      const pc = await newPc(branch);
      for (let i = 0; i < (p === 3 ? 4 : 5); i++) {
        expect((await unlock(pc, 'wrong-code')).status).toBe(403);
      }
    }
    const pcs = [];
    for (let p = 0; p < 4; p++) pcs.push(await newPc(branch));
    const replies = await Promise.all(pcs.map((pc) => unlock(pc, 'wrong-code')));
    expect(replies.map((r) => r.status).sort()).toEqual([403, 429, 429, 429]);
    const rows = await harness.query(
      `SELECT 1 FROM audit_log WHERE branch_id = $1 AND action = 'station.staff_unlock_limit_reached'`,
      [branch],
    );
    expect(rows).toHaveLength(1);
  });

  it.each(['12345678', 'password', 'aaaaaaaa', '        ', '87654321', 'abcdefgh', '56789012'])(
    'refuses the weak code "%s"',
    async (weak) => {
      const branch = await harness.createBranch();
      const reply = await setCode(branch, 1, weak);
      expect(reply.status).toBe(400);
      expect(reply.json?.errors).toEqual([{ pointer: '/staffCode', code: 'password_too_weak' }]);
      expect((await read(branch)).json?.staffCodeSet).toBe(false);
    },
  );

  it('opens nothing with the old code after a change', async () => {
    const branch = await branchWithCode();
    const pc = await newPc(branch);
    expect((await setCode(branch, 2, 'green-heron-5520')).status).toBe(200);
    expect(outcome(await unlock(pc, CODE))).toEqual([403, 'invalid_staff_code']);
    expect((await unlock(pc, 'green-heron-5520')).status).toBe(204);
  });

  it('bounds the audit entries of a PC that keeps trying where no code is set', async () => {
    const branch = await harness.createBranch();
    const pc = await newPc(branch);
    const replies = [];
    for (let i = 0; i < 8; i++) replies.push((await unlock(pc, CODE)).status);
    expect(replies).toEqual([409, 409, 409, 409, 409, 429, 429, 429]);
    const rows = await harness.query('SELECT 1 FROM audit_log WHERE entity_id = $1', [
      pc.stationId,
    ]);
    expect(rows).toHaveLength(5);
    // None of it counts once a code is set.
    expect((await setCode(branch, 1, CODE)).status).toBe(200);
    expect((await unlock(pc, CODE)).status).toBe(204);
  });
});
