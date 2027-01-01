import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { MANAGER_SOCKET_PATH, PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { addressOf } from '../helpers.js';
import { SocketClient } from '../socket-client.js';
import {
  contractOperations,
  createMember,
  createWorld,
  type Operation,
  type World,
} from './access-matrix.js';
import { ApiHarness, PASSWORD, type ApiReply, type SignedIn } from './api-harness.js';
import { rowsOf } from './sandbox.js';

/**
 * P1-33 API acceptance tests, written from the plan, the contract and the ADRs.
 *
 * Every operation of the contract has a successful call here (valid body, effect verified) by an
 * operator who holds only the key the contract asks for. A new operation without one fails
 * `every operation has a successful call`. The denied side of every operation that needs a sign-in
 * is in access-matrix.int.test.ts; public operations have theirs in DENIED below.
 */

const ORIGIN = 'https://manager.example.com';
const WEB = { origin: ORIGIN, 'x-requested-with': 'club-web' };
const NEW_PASSWORD = 'a brand new passphrase 2026';
const TEMPORARY = 'temporary passphrase 4821';
const COOKIE = '__Secure-club_refresh';

// ---------------------------------------------------------------------------- the contract

interface ContractOp {
  readonly operationId: string;
  readonly responses: Record<string, { content?: Record<string, { schema: { $ref?: string } }> }>;
  readonly 'x-audit-action'?: string;
  readonly 'x-internal-only'?: boolean;
}

const document = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@club/contracts/openapi.json'), 'utf8'),
) as { paths: Record<string, Record<string, ContractOp>> };

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');

const operations = contractOperations();
const raw = new Map(
  Object.values(document.paths)
    .flatMap((item) => Object.values(item))
    .filter((op) => op.operationId !== undefined)
    .map((op) => [op.operationId, op]),
);
const internalOnly = operations.filter((op) => raw.get(op.operationId)?.['x-internal-only']);

// ---------------------------------------------------------------------------- set-up

let world: World;
let harness: ApiHarness;

beforeAll(async () => {
  harness = await ApiHarness.start({ authEnv: { AUTH_ALLOWED_ORIGINS: ORIGIN } });
  world = await createWorld(harness);
});

afterAll(async () => {
  await harness?.close();
});

const holding = (...permissions: PermissionKey[]): Promise<SignedIn> =>
  harness.signedInOperator({ assignments: [{ permissions }] });

const holdingAt = (branchId: string, ...permissions: PermissionKey[]): Promise<SignedIn> =>
  harness.signedInOperator({ assignments: [{ permissions, branchId }] });

/** An operator with the built-in Owner set, which the migrations create. */
async function anOwner(): Promise<SignedIn> {
  const operator = await harness.createOperator();
  await harness.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id)
     SELECT uuidv7(), $1, id FROM permission_sets WHERE system_key = 'owner'`,
    [operator.id],
  );
  return harness.signIn(operator);
}

const one = async (text: string, values: unknown[]): Promise<Record<string, unknown>> => {
  const rows = await harness.query(text, values);
  expect(rows).toHaveLength(1);
  return rows[0] as Record<string, unknown>;
};

const operatorRow = (id: string) => one('SELECT * FROM operators WHERE id = $1', [id]);

const liveSessions = async (operatorId: string): Promise<number> =>
  (
    await harness.query(
      'SELECT 1 FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL',
      [operatorId],
    )
  ).length;

const auditCount = async (action: string): Promise<number> =>
  (await harness.query('SELECT 1 FROM audit_log WHERE action = $1', [action])).length;

const loginStatus = async (username: string, password: string): Promise<number> =>
  (await harness.request('POST', '/auth/login', { body: { username, password } })).status;

/** The refresh cookie of a reply, as a `cookie` header. */
function cookieOf(reply: ApiReply): string {
  const found = reply.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`));
  expect(found).toBeDefined();
  return (found as string).split(';')[0] as string;
}

async function loginWith(path: string, username: string): Promise<ApiReply> {
  const reply = await harness.request('POST', path, {
    body: { username, password: PASSWORD },
  });
  expect(reply.status).toBe(200);
  return reply;
}

const phoneOperator = () =>
  harness.createOperator({ assignments: [{ permissions: ['mobile.use'] }] });

type Item = Record<string, unknown>;
const itemsOf = (reply: ApiReply): Item[] => reply.json?.items as Item[];
const idsOf = (reply: ApiReply): unknown[] => itemsOf(reply).map((i) => i.id);

/** Every item of a list, following the cursor from its first page. */
async function allItems(path: string, as: SignedIn, first: ApiReply): Promise<Item[]> {
  const items = itemsOf(first);
  let next = (first.json?.page as { nextCursor?: string }).nextCursor;
  while (next !== undefined) {
    const page = await harness.request('GET', `${path}?cursor=${encodeURIComponent(next)}`, {
      token: as.token,
    });
    expect(page.status).toBe(200);
    items.push(...itemsOf(page));
    next = (page.json?.page as { nextCursor?: string }).nextCursor;
  }
  return items;
}

// ---------------------------------------------------------------------------- allowed

interface Call {
  readonly as?: SignedIn;
  readonly params?: Record<string, string>;
  readonly query?: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly listener?: 'internal';
  /** Checks the effect. The status, body schema and audit row are checked for every call. */
  readonly verify: (reply: ApiReply) => Promise<void> | void;
}

/** Contract: internal answers are not to be cached either. */
function expectNoStore(reply: ApiReply): void {
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(reply.headers.get('pragma')).toBe('no-cache');
}

const health = (): Call => ({
  listener: 'internal',
  verify: (reply) => {
    expect(reply.json).toEqual({ status: 'ok' });
    expectNoStore(reply);
  },
});

async function login(path: string, mobile: boolean): Promise<Call> {
  const operator = mobile ? await phoneOperator() : await harness.createOperator();
  return {
    body: { username: operator.username, password: PASSWORD },
    verify: async (reply) => {
      expect(await liveSessions(operator.id)).toBe(1);
      const me = await harness.request('GET', '/auth/me', {
        token: reply.json?.accessToken as string,
      });
      expect(me.status).toBe(200);
      if (mobile) expect(reply.json?.refreshToken).toBeTypeOf('string');
      else expect(cookieOf(reply)).not.toBe(`${COOKIE}=`);
    },
  };
}

/** Disable and enable: an operator without permissions, so the caller is not outranked. */
async function statusChange(from: 'active' | 'disabled'): Promise<Call> {
  const target = await harness.createOperator();
  if (from === 'disabled') {
    await harness.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [target.id]);
  }
  const to = from === 'active' ? 'disabled' : 'active';
  return {
    as: await holding('operators.manage'),
    params: { operatorId: target.id },
    body: { version: (await operatorRow(target.id)).version, reason: 'acceptance' },
    verify: async () => {
      expect((await operatorRow(target.id)).status).toBe(to);
    },
  };
}

const customerRow = (id: string) => one('SELECT * FROM customers WHERE id = $1', [id]);

/** A member of `world.own`, reached by a holder of the key in the other branch only (ADR 0027). */
async function memberChange(
  body: (version: unknown) => unknown,
  verify: (id: string) => Promise<void>,
  status = 'active',
): Promise<Call> {
  const id = await createMember(world, world.own);
  await harness.query('UPDATE customers SET status = $2 WHERE id = $1', [id, status]);
  return {
    as: await holdingAt(world.other, 'customers.manage'),
    params: { customerId: id },
    body: body((await customerRow(id)).version),
    verify: () => verify(id),
  };
}

/** A made-up setup key, obviously fake: 32 zero bytes. */
const FAKE_KEY = 'A'.repeat(43);
const NONCE = 'A'.repeat(22);

/** A live setup code of a new branch, made through the API. */
async function aSetupCode() {
  const branch = await harness.createBranch();
  const as = await holding('devices.manage');
  const made = await harness.request('POST', `/branches/${branch}/setup-codes`, {
    token: as.token,
  });
  expect(made.status).toBe(201);
  const key = (made.json?.setupCode as string).split(':').pop() as string;
  return { branch, as, key, id: made.json?.id as string, keyId: made.json?.keyId as string };
}

/** A new branch with one host group, station or layout in it, and an operator of that branch. */
async function aPlace(kind: 'host_group' | 'station' | 'layout', key: PermissionKey) {
  const branch = await harness.createBranch();
  const sql = {
    host_group: `INSERT INTO host_groups (id, branch_id, name) VALUES (uuidv7(), $1, 'Zone') RETURNING id`,
    station: `INSERT INTO stations (id, branch_id, number, name) VALUES (uuidv7(), $1, 1, 'PC 1') RETURNING id`,
    layout: `INSERT INTO layouts (id, branch_id, name) VALUES (uuidv7(), $1, 'Floor') RETURNING id`,
  }[kind];
  const id = (await one(sql, [branch])).id as string;
  return { branch, id, as: await holdingAt(branch, key) };
}

/** A PC of a new branch, added with its setup key, as the client does it. */
async function aPc() {
  const code = await aSetupCode();
  const pc = {
    setupKey: code.key,
    macAddress: `02:${randomUUID().slice(0, 8).match(/../g)?.join(':')}:01`,
    clientVersion: '1.0.0',
  };
  const added = await harness.request('POST', '/devices/hello', { body: pc });
  expect(added.status).toBe(200);
  return {
    ...code,
    pc,
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
  };
}

/** A PC with its token, taken for connected with the boot id of that token. */
async function aLivePc() {
  const device = await aPc();
  const bootId = randomUUID();
  const reply = await harness.request('POST', '/devices/token', {
    body: { ...device.pc, bootId },
  });
  harness.app.get(LiveHosts).connected(device.id, bootId, 'stand-in');
  return {
    ...device,
    as: { id: device.id, username: '', token: reply.json?.accessToken as string },
  };
}

/** A member with a temporary password, created by staff. Returns the username. */
async function aPcMember(pc: { branch: string }): Promise<string> {
  const username = `pc.${randomUUID().slice(0, 8)}`;
  const reply = await harness.request('POST', '/customers', {
    token: (await holdingAt(pc.branch, 'customers.manage')).token,
    body: {
      username,
      displayName: username,
      temporaryPassword: TEMPORARY,
      consent: true,
      homeBranchId: pc.branch,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  return username;
}

const deviceRow = (id: string) => one('SELECT * FROM devices WHERE id = $1', [id]);

/** Block, allow again or remove a PC that starts in `from`. */
async function deviceChange(from: 'active' | 'blocked', to: string): Promise<Call> {
  const device = await aPc();
  await harness.query('UPDATE devices SET status = $2 WHERE id = $1', [device.id, from]);
  return {
    as: await holdingAt(device.branch, 'devices.manage'),
    params: { branchId: device.branch, deviceId: device.id },
    body: { version: (await deviceRow(device.id)).version },
    verify: async () => {
      expect((await deviceRow(device.id)).status).toBe(to);
    },
  };
}

const ALLOWED: Record<string, () => Promise<Call>> = {
  createDeviceToken: async () => {
    const device = await aPc();
    return {
      body: { ...device.pc, bootId: randomUUID() },
      verify: (reply) => expect(reply.json?.device).toMatchObject({ deviceId: device.id }),
    };
  },

  getDeviceSelf: async () => {
    const device = await aPc();
    const reply = await harness.request('POST', '/devices/token', {
      body: { ...device.pc, bootId: randomUUID() },
    });
    return {
      as: { id: device.id, username: '', token: reply.json?.accessToken as string },
      verify: (me) => expect(me.json).toMatchObject({ deviceId: device.id }),
    };
  },

  listDevices: async () => {
    const device = await aPc();
    return {
      as: await holdingAt(device.branch, 'hosts.view'),
      params: { branchId: device.branch },
      verify: (reply) => expect(idsOf(reply)).toEqual([device.id]),
    };
  },

  blockDevice: () => deviceChange('active', 'blocked'),
  allowDevice: () => deviceChange('blocked', 'active'),
  removeDevice: () => deviceChange('active', 'removed'),

  replaceDevice: async () => {
    const old = await aPc();
    const added = await harness.request('POST', '/devices/hello', {
      body: { ...old.pc, macAddress: '02:00:00:ac:ce:02' },
    });
    const id = added.json?.deviceId as string;
    return {
      as: await holdingAt(old.branch, 'devices.manage'),
      params: { branchId: old.branch, deviceId: id },
      body: { version: (await deviceRow(id)).version, stationId: old.stationId },
      verify: async () => {
        expect((await deviceRow(old.id)).status).toBe('removed');
        const host = await one('SELECT station_id FROM hosts WHERE device_id = $1', [id]);
        expect(host.station_id).toBe(old.stationId);
      },
    };
  },

  listCustomers: async () => {
    const id = await createMember(world, world.own);
    return {
      as: await holdingAt(world.other, 'customers.view'),
      query: `?q=${(await customerRow(id)).username as string}`,
      verify: (reply) => expect(idsOf(reply)).toEqual([id]),
    };
  },

  getCustomer: async () => {
    const id = await createMember(world, world.own);
    return {
      as: await holdingAt(world.other, 'customers.view'),
      params: { customerId: id },
      verify: (reply) => expect(reply.json).toMatchObject({ id, homeBranchId: world.own }),
    };
  },

  createCustomer: async () => {
    const username = `m-${randomUUID().slice(0, 8)}`;
    return {
      as: await holdingAt(world.own, 'customers.manage'),
      body: {
        username,
        displayName: 'New Member',
        temporaryPassword: TEMPORARY,
        consent: true,
        homeBranchId: world.own,
      },
      verify: async (reply) => {
        const row = await customerRow(reply.json?.id as string);
        expect(row).toMatchObject({ username, kind: 'member', must_change_password: true });
      },
    };
  },

  getServerProof: async () => {
    const code = await aSetupCode();
    return {
      query: `?keyId=${code.keyId}&nonce=${NONCE}`,
      verify: (reply) => expect(reply.json?.proof).toHaveLength(43),
    };
  },

  helloDevice: async () => {
    const code = await aSetupCode();
    return {
      body: { setupKey: code.key, macAddress: '02:00:00:ac:ce:01', clientVersion: '1.0.0' },
      verify: async (reply) => {
        const row = await one('SELECT branch_id FROM devices WHERE id = $1', [
          reply.json?.deviceId,
        ]);
        expect(row.branch_id).toBe(code.branch);
      },
    };
  },

  updateCustomer: () =>
    memberChange(
      (version) => ({ version, displayName: 'Renamed Member' }),
      async (id) => {
        expect((await customerRow(id)).display_name).toBe('Renamed Member');
      },
    ),

  resetCustomerPassword: () =>
    memberChange(
      (version) => ({ version, temporaryPassword: TEMPORARY }),
      async (id) => {
        expect((await customerRow(id)).must_change_password).toBe(true);
      },
    ),

  disableCustomer: () =>
    memberChange(
      (version) => ({ version, reason: 'acceptance' }),
      async (id) => {
        expect((await customerRow(id)).status).toBe('disabled');
      },
    ),

  enableCustomer: () =>
    memberChange(
      (version) => ({ version, reason: 'acceptance' }),
      async (id) => {
        expect((await customerRow(id)).status).toBe('active');
      },
      'disabled',
    ),

  getPcSettings: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'hosts.view'),
      params: { branchId: branch },
      verify: (reply) =>
        expect(reply.json).toMatchObject({ branchId: branch, staffCodeSet: false }),
    };
  },

  updatePcSettings: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'devices.manage'),
      params: { branchId: branch },
      body: { version: 1, offlineTimeoutSeconds: 300 },
      verify: async () => {
        const row = await one(
          'SELECT offline_timeout_seconds FROM branch_pc_settings WHERE branch_id = $1',
          [branch],
        );
        expect(row.offline_timeout_seconds).toBe(300);
      },
    };
  },

  setStaffCode: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'devices.manage'),
      params: { branchId: branch },
      body: { version: 1, staffCode: TEMPORARY },
      verify: (reply) => {
        expect(reply.json).toMatchObject({ staffCodeSet: true, version: 2 });
        expect(reply.text).not.toContain(TEMPORARY);
      },
    };
  },

  clientStaffUnlock: async () => {
    const device = await aPc();
    const set = await harness.request('PUT', `/branches/${device.branch}/pc-settings/staff-code`, {
      token: (await holdingAt(device.branch, 'devices.manage')).token,
      body: { version: 1, staffCode: TEMPORARY },
    });
    expect(set.status).toBe(200);
    const bootId = randomUUID();
    const reply = await harness.request('POST', '/devices/token', {
      body: { ...device.pc, bootId },
    });
    harness.app.get(LiveHosts).connected(device.id, bootId, 'stand-in');
    return {
      as: { id: device.id, username: '', token: reply.json?.accessToken as string },
      body: { staffCode: TEMPORARY },
      verify: (done) => expect(done.status).toBe(204),
    };
  },

  // P2-11: sign-in at a PC. The PC's own token and a stand-in for its live socket.
  clientGuestLogin: async () => {
    const pc = await aLivePc();
    return { as: pc.as, verify: (reply) => expect(reply.json?.customerKind).toBe('guest') };
  },

  clientLogin: async () => {
    const pc = await aLivePc();
    const member = await aPcMember(pc);
    const changed = await harness.request('POST', '/client/change-password', {
      token: pc.as.token,
      body: { username: member, currentPassword: TEMPORARY, newPassword: NEW_PASSWORD },
    });
    expect(changed.status, changed.text).toBe(200);
    const out = await harness.request('POST', '/client/logout', {
      token: pc.as.token,
      body: { sessionId: changed.json?.sessionId },
    });
    expect(out.status).toBe(204);
    return {
      as: pc.as,
      body: { username: member, password: NEW_PASSWORD },
      verify: (reply) => expect(reply.json?.customerKind).toBe('member'),
    };
  },

  clientChangePassword: async () => {
    const pc = await aLivePc();
    const member = await aPcMember(pc);
    return {
      as: pc.as,
      body: { username: member, currentPassword: TEMPORARY, newPassword: NEW_PASSWORD },
      verify: async () =>
        expect(
          await one('SELECT must_change_password FROM customers WHERE username = $1', [member]),
        ).toEqual({ must_change_password: false }),
    };
  },

  getClientSession: async () => {
    const pc = await aLivePc();
    const started = await harness.request('POST', '/client/guest', { token: pc.as.token });
    return {
      as: pc.as,
      verify: (reply) =>
        expect(reply.json?.session).toMatchObject({ sessionId: started.json?.sessionId }),
    };
  },

  clientLogout: async () => {
    const pc = await aLivePc();
    const started = await harness.request('POST', '/client/guest', { token: pc.as.token });
    return {
      as: pc.as,
      body: { sessionId: started.json?.sessionId },
      verify: async () =>
        expect(
          await one('SELECT end_reason FROM sessions WHERE id = $1', [started.json?.sessionId]),
        ).toEqual({ end_reason: 'signed_out' }),
    };
  },

  listSetupCodes: async () => {
    const code = await aSetupCode();
    return {
      as: code.as,
      params: { branchId: code.branch },
      verify: (reply) => {
        expect(idsOf(reply)).toEqual([code.id]);
        expect(reply.text).not.toContain(code.key);
      },
    };
  },

  createSetupCode: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'devices.manage'),
      params: { branchId: branch },
      verify: async (reply) => {
        const row = await one('SELECT branch_id, revoked_at FROM setup_keys WHERE id = $1', [
          reply.json?.id,
        ]);
        expect(row).toEqual({ branch_id: branch, revoked_at: null });
      },
    };
  },

  revokeSetupCode: async () => {
    const code = await aSetupCode();
    return {
      as: code.as,
      params: { branchId: code.branch, setupCodeId: code.id },
      verify: async () => {
        const row = await one('SELECT revoked_at FROM setup_keys WHERE id = $1', [code.id]);
        expect(row.revoked_at).not.toBeNull();
      },
    };
  },

  getHealthLive: () => Promise.resolve(health()),
  getHealthReady: () => Promise.resolve(health()),
  getPublicStatus: () =>
    Promise.resolve({
      verify: (reply) => {
        expectNoStore(reply);
        expect(reply.json).toEqual({ status: 'ok' });
      },
    }),
  getMetrics: async () => {
    const operator = await harness.signedInOperator();
    return {
      listener: 'internal',
      verify: (reply) => {
        expectNoStore(reply);
        expect(reply.headers.get('content-type')).toMatch(/^text\/plain/);
        // Prometheus text: comments, or a name, optional labels and a number.
        for (const line of reply.text.trimEnd().split('\n')) {
          expect(line).toMatch(/^(# (HELP|TYPE) .+|[a-zA-Z_:][\w:]*(\{.*\})? [-+\w.]+)$/);
        }
        // Contract: never personal data or tokens.
        expect(reply.text).not.toContain(operator.username);
        expect(reply.text).not.toContain(operator.token);
      },
    };
  },

  loginOperator: () => login('/auth/login', false),
  loginOperatorMobile: () => login('/auth/mobile/login', true),

  refreshOperatorSession: async () => {
    const operator = await harness.createOperator();
    const old = cookieOf(await loginWith('/auth/login', operator.username));
    return {
      headers: { ...WEB, cookie: old },
      verify: async (reply) => {
        expect(cookieOf(reply)).not.toBe(old);
        const me = await harness.request('GET', '/auth/me', {
          token: reply.json?.accessToken as string,
        });
        expect(me.status).toBe(200);
      },
    };
  },

  refreshOperatorSessionMobile: async () => {
    const operator = await phoneOperator();
    const first = await loginWith('/auth/mobile/login', operator.username);
    const old = first.json?.refreshToken as string;
    return {
      body: { refreshToken: old },
      verify: (reply) => {
        expect(reply.json?.refreshToken).toBeTypeOf('string');
        expect(reply.json?.refreshToken).not.toBe(old);
      },
    };
  },

  logoutOperator: async () => {
    const as = await harness.signedInOperator();
    return {
      as,
      verify: async () => {
        expect(await liveSessions(as.id)).toBe(0);
        expect((await harness.request('GET', '/auth/me', { token: as.token })).status).toBe(401);
      },
    };
  },

  getCurrentOperator: async () => {
    const as = await harness.signedInOperator();
    return {
      as,
      verify: (reply) => {
        expect(reply.text).toContain(as.id);
        expect(reply.text).toContain(as.username);
      },
    };
  },

  changeOwnPassword: async () => {
    const as = await harness.signedInOperator();
    return {
      as,
      body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      verify: async () => {
        expect(await loginStatus(as.username, PASSWORD)).toBe(401);
        expect(await loginStatus(as.username, NEW_PASSWORD)).toBe(200);
      },
    };
  },

  getIdleSignOut: async () => {
    const as = await harness.signedInOperator();
    return {
      as,
      verify: (reply) => {
        expect(reply.json).toMatchObject({ applies: true, timeoutSeconds: 1800 });
      },
    };
  },

  recordOperatorActivity: async () => {
    const as = await harness.signedInOperator();
    await harness.query(
      `UPDATE operator_sessions SET last_activity_at = now() - interval '10 minutes'
       WHERE operator_id = $1`,
      [as.id],
    );
    return {
      as,
      verify: (reply) => {
        expect(reply.json).toEqual({
          applies: true,
          timeoutSeconds: 1800,
          remainingSeconds: 1860,
        });
      },
    };
  },

  listOwnSessions: async () => {
    const as = await harness.signedInOperator();
    await harness.signIn(as);
    return {
      as,
      verify: (reply) => {
        expect(itemsOf(reply)).toHaveLength(2);
        expect(itemsOf(reply).filter((s) => s.current)).toHaveLength(1);
      },
    };
  },

  revokeOwnSession: async () => {
    const as = await harness.signedInOperator();
    const second = await harness.signIn(as);
    const list = await harness.request('GET', '/auth/sessions', { token: as.token });
    const other = itemsOf(list).find((s) => !s.current);
    return {
      as,
      params: { sessionId: other?.id as string },
      verify: async () => {
        expect((await harness.request('GET', '/auth/me', { token: second.token })).status).toBe(
          401,
        );
        expect((await harness.request('GET', '/auth/me', { token: as.token })).status).toBe(200);
      },
    };
  },

  listOperators: async () => {
    const target = await harness.createOperator();
    return {
      as: await holding('operators.view'),
      query: `?q=${target.username}`,
      verify: (reply) => expect(idsOf(reply)).toContain(target.id),
    };
  },

  createOperator: async () => {
    const username = `new-${randomUUID().slice(0, 8)}`;
    return {
      as: await holding('operators.manage'),
      body: { username, displayName: 'New Operator', temporaryPassword: TEMPORARY },
      verify: async (reply) => {
        const row = await operatorRow(reply.json?.id as string);
        expect(row).toMatchObject({ username, must_change_password: true, status: 'active' });
        expect(await loginStatus(username, TEMPORARY)).toBe(200);
      },
    };
  },

  getOperator: async () => {
    const target = await harness.createOperator();
    return {
      as: await holding('operators.view'),
      params: { operatorId: target.id },
      verify: (reply) =>
        expect(reply.json).toMatchObject({ id: target.id, username: target.username }),
    };
  },

  updateOperator: async () => {
    const target = await harness.createOperator();
    return {
      as: await holding('operators.manage'),
      params: { operatorId: target.id },
      body: { version: (await operatorRow(target.id)).version, displayName: 'Renamed Person' },
      verify: async () => {
        expect((await operatorRow(target.id)).display_name).toBe('Renamed Person');
      },
    };
  },

  resetOperatorPassword: async () => {
    const target = await harness.createOperator();
    await harness.signIn(target);
    return {
      as: await holding('operators.manage'),
      params: { operatorId: target.id },
      body: { version: (await operatorRow(target.id)).version, temporaryPassword: TEMPORARY },
      verify: async () => {
        expect(await liveSessions(target.id)).toBe(0);
        expect(await loginStatus(target.username, PASSWORD)).toBe(401);
        expect(await loginStatus(target.username, TEMPORARY)).toBe(200);
      },
    };
  },

  disableOperator: () => statusChange('active'),
  enableOperator: () => statusChange('disabled'),

  unlockOperatorLogin: async () => {
    const target = await harness.createOperator();
    let status = 0;
    for (let i = 0; i < 30 && status !== 429; i++) {
      status = await loginStatus(target.username, 'not the password at all');
    }
    expect(status).toBe(429);
    return {
      // The exception to "only the key": the contract also asks for an owner (403 owner_required).
      as: await anOwner(),
      params: { operatorId: target.id },
      body: { reason: 'locked out at the counter' },
      verify: async () => {
        expect(await loginStatus(target.username, PASSWORD)).toBe(200);
      },
    };
  },

  listOperatorSessions: async () => {
    const target = await harness.signedInOperator();
    return {
      as: await holding('operators.manage'),
      params: { operatorId: target.id },
      verify: (reply) => expect(itemsOf(reply)).toHaveLength(1),
    };
  },

  revokeOperatorSessions: async () => {
    const target = await harness.signedInOperator();
    return {
      as: await holding('operators.manage'),
      params: { operatorId: target.id },
      verify: async () => {
        expect(await liveSessions(target.id)).toBe(0);
        expect((await harness.request('GET', '/auth/me', { token: target.token })).status).toBe(
          401,
        );
      },
    };
  },

  replaceOperatorAssignments: async () => {
    const target = await harness.createOperator();
    const set = await harness.createPermissionSet(['operators.manage']);
    return {
      as: await holding('operators.manage'),
      params: { operatorId: target.id },
      body: {
        version: (await operatorRow(target.id)).version,
        assignments: [{ permissionSetId: set }],
      },
      verify: async () => {
        const row = await one(
          'SELECT permission_set_id, branch_id FROM operator_assignments WHERE operator_id = $1',
          [target.id],
        );
        expect(row).toEqual({ permission_set_id: set, branch_id: null });
      },
    };
  },

  listPermissions: async () => {
    const as = await holding('operators.view');
    return {
      as,
      verify: async (reply) => {
        const text = JSON.stringify(await allItems('/permissions', as, reply));
        for (const key of PERMISSION_KEYS) expect(text).toContain(`"${key}"`);
      },
    };
  },

  listPermissionSets: async () => {
    const set = await harness.createPermissionSet(['hosts.view']);
    const as = await holding('operators.view');
    return {
      as,
      verify: async (reply) => {
        const items = await allItems('/permission-sets', as, reply);
        expect(items.find((i) => i.id === set)?.permissions).toEqual(['hosts.view']);
      },
    };
  },

  getPermissionSet: async () => {
    const set = await harness.createPermissionSet(['hosts.view']);
    return {
      as: await holding('operators.view'),
      params: { permissionSetId: set },
      verify: (reply) => expect(reply.json).toMatchObject({ id: set, permissions: ['hosts.view'] }),
    };
  },

  listPermissionSetOperators: async () => {
    const set = await harness.createPermissionSet([]);
    const holder = await harness.createOperator();
    await harness.query(
      `INSERT INTO operator_assignments (id, operator_id, permission_set_id)
       VALUES (uuidv7(), $1, $2)`,
      [holder.id, set],
    );
    return {
      as: await holding('operators.view'),
      params: { permissionSetId: set },
      verify: (reply) =>
        expect(itemsOf(reply)).toEqual([
          {
            operatorId: holder.id,
            username: holder.username,
            displayName: holder.username,
            status: 'active',
            allBranches: true,
            branchIds: [],
          },
        ]),
    };
  },

  createPermissionSet: async () => {
    const name = `Set ${randomUUID().slice(0, 8)}`;
    return {
      as: await holding('permission_sets.manage'),
      body: { name, permissions: ['permission_sets.manage'] },
      verify: async (reply) => {
        const rows = await harness.query(
          `SELECT s.name, i.permission_key FROM permission_sets s
           JOIN permission_set_items i ON i.permission_set_id = s.id WHERE s.id = $1`,
          [reply.json?.id],
        );
        expect(rows).toEqual([{ name, permission_key: 'permission_sets.manage' }]);
      },
    };
  },

  updatePermissionSet: async () => {
    const set = await harness.createPermissionSet([]);
    const name = `Renamed ${randomUUID().slice(0, 8)}`;
    return {
      as: await holding('permission_sets.manage'),
      params: { permissionSetId: set },
      body: { version: 1, name },
      verify: async () => {
        const row = await one('SELECT name FROM permission_sets WHERE id = $1', [set]);
        expect(row.name).toBe(name);
      },
    };
  },

  deletePermissionSet: async () => {
    const set = await harness.createPermissionSet([]);
    return {
      as: await holding('permission_sets.manage'),
      params: { permissionSetId: set },
      query: '?version=1',
      verify: async () => {
        expect(await harness.query('SELECT 1 FROM permission_sets WHERE id = $1', [set])).toEqual(
          [],
        );
      },
    };
  },

  getOrganization: async () => ({
    as: await holding('organization.view'),
    verify: async (reply) => {
      const [row] = await harness.query('SELECT id, name, currency FROM organization');
      expect(reply.json).toMatchObject(row as Record<string, unknown>);
    },
  }),

  listTimeZones: async () => ({
    as: await holding('organization.view'),
    verify: (reply) =>
      expect(reply.json?.timeZones).toEqual(expect.arrayContaining(['Asia/Manila', 'UTC'])),
  }),

  updateOrganization: async () => {
    const [row] = await harness.query('SELECT version FROM organization');
    return {
      as: await holding('organization.manage'),
      body: { version: row?.version, name: 'Renamed Club', timeZone: 'Europe/London' },
      verify: async () => {
        const [after] = await harness.query('SELECT name, time_zone FROM organization');
        expect(after).toEqual({ name: 'Renamed Club', time_zone: 'Europe/London' });
      },
    };
  },

  listBranches: async () => ({
    as: await holdingAt(world.own, 'branches.view'),
    verify: (reply) => expect(idsOf(reply)).toEqual([world.own]),
  }),

  createBranch: async () => {
    const code = `N${randomUUID().slice(0, 6).toUpperCase()}`;
    return {
      as: await holding('branches.manage'),
      body: { code, name: 'New Branch' },
      verify: async (reply) => {
        const row = await one('SELECT code, name, status FROM branches WHERE id = $1', [
          reply.json?.id,
        ]);
        expect(row).toEqual({ code, name: 'New Branch', status: 'active' });
      },
    };
  },

  getBranch: async () => ({
    as: await holdingAt(world.own, 'branches.view'),
    params: { branchId: world.own },
    verify: (reply) => expect(reply.json?.id).toBe(world.own),
  }),

  updateBranch: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'branches.manage'),
      params: { branchId: branch },
      body: { version: 1, name: 'Renamed Branch' },
      verify: async () => {
        const row = await one('SELECT name FROM branches WHERE id = $1', [branch]);
        expect(row.name).toBe('Renamed Branch');
      },
    };
  },

  archiveBranch: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holding('branches.manage'),
      params: { branchId: branch },
      body: { version: 1, reason: 'closed' },
      verify: async () => {
        const row = await one('SELECT status FROM branches WHERE id = $1', [branch]);
        expect(row.status).toBe('archived');
      },
    };
  },

  listAuditLog: async () => ({
    as: await holdingAt(world.own, 'audit.view'),
    query: `?branchId=${world.own}`,
    verify: (reply) => {
      expect(itemsOf(reply).length).toBeGreaterThan(0);
      for (const item of itemsOf(reply)) expect(item.branchId).toBe(world.own);
    },
  }),
  listHostGroups: async () => {
    const place = await aPlace('host_group', 'hosts.view');
    return {
      as: place.as,
      params: { branchId: place.branch },
      verify: (reply) => expect(idsOf(reply)).toEqual([place.id]),
    };
  },
  createHostGroup: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'hosts.manage'),
      params: { branchId: branch },
      headers: { 'idempotency-key': randomUUID() },
      body: { name: 'New Name' },
      verify: async (reply) => {
        const row = await one('SELECT name FROM host_groups WHERE id = $1', [reply.json?.id]);
        expect(row.name).toBe('New Name');
      },
    };
  },
  updateHostGroup: async () => {
    const place = await aPlace('host_group', 'hosts.manage');
    return {
      as: place.as,
      params: { branchId: place.branch, hostGroupId: place.id },
      body: { version: 1, name: 'Renamed' },
      verify: async () => {
        const rows = await harness.query('SELECT name FROM host_groups WHERE id = $1', [place.id]);
        expect(rows).toEqual([{ name: 'Renamed' }]);
      },
    };
  },
  deleteHostGroup: async () => {
    const place = await aPlace('host_group', 'hosts.manage');
    return {
      as: place.as,
      params: { branchId: place.branch, hostGroupId: place.id },
      query: '?version=1',
      verify: async () => {
        const rows = await harness.query('SELECT name FROM host_groups WHERE id = $1', [place.id]);
        expect(rows).toEqual([]);
      },
    };
  },
  listStations: async () => {
    const place = await aPlace('station', 'hosts.view');
    return {
      as: place.as,
      params: { branchId: place.branch },
      verify: (reply) => expect(idsOf(reply)).toEqual([place.id]),
    };
  },
  updateStation: async () => {
    const place = await aPlace('station', 'hosts.manage');
    return {
      as: place.as,
      params: { branchId: place.branch, stationId: place.id },
      body: { version: 1, name: 'Renamed' },
      verify: async () => {
        const rows = await harness.query('SELECT name FROM stations WHERE id = $1', [place.id]);
        expect(rows).toEqual([{ name: 'Renamed' }]);
      },
    };
  },
  retireStation: async () => {
    const place = await aPlace('station', 'hosts.manage');
    return {
      as: place.as,
      params: { branchId: place.branch, stationId: place.id },
      query: '?version=1',
      verify: async () => {
        const rows = await harness.query('SELECT retired FROM stations WHERE id = $1', [place.id]);
        expect(rows).toEqual([{ retired: true }]);
      },
    };
  },
  listLayouts: async () => {
    const place = await aPlace('layout', 'hosts.view');
    return {
      as: place.as,
      params: { branchId: place.branch },
      verify: (reply) => expect(idsOf(reply)).toEqual([place.id]),
    };
  },
  createLayout: async () => {
    const branch = await harness.createBranch();
    return {
      as: await holdingAt(branch, 'hosts.manage'),
      params: { branchId: branch },
      headers: { 'idempotency-key': randomUUID() },
      body: { name: 'New Name' },
      verify: async (reply) => {
        const row = await one('SELECT name FROM layouts WHERE id = $1', [reply.json?.id]);
        expect(row.name).toBe('New Name');
      },
    };
  },
  updateLayout: async () => {
    const place = await aPlace('layout', 'hosts.manage');
    return {
      as: place.as,
      params: { branchId: place.branch, layoutId: place.id },
      body: { version: 1, name: 'Renamed' },
      verify: async () => {
        const rows = await harness.query('SELECT name FROM layouts WHERE id = $1', [place.id]);
        expect(rows).toEqual([{ name: 'Renamed' }]);
      },
    };
  },
  deleteLayout: async () => {
    const place = await aPlace('layout', 'hosts.manage');
    return {
      as: place.as,
      params: { branchId: place.branch, layoutId: place.id },
      query: '?version=1',
      verify: async () => {
        const rows = await harness.query('SELECT name FROM layouts WHERE id = $1', [place.id]);
        expect(rows).toEqual([]);
      },
    };
  },
  startSession: async () => {
    const device = await aLivePc();
    const as = await holdingAt(device.branch, 'sessions.manage');
    // Staff sign-in checks the setup key of the PC's socket, which the gateway reports.
    const key = await one('SELECT id FROM setup_keys WHERE branch_id = $1', [device.branch]);
    harness.app.get(LiveHosts).renewed(device.id, 'stand-in', key.id as string);
    return {
      as,
      params: { branchId: device.branch, stationId: device.stationId },
      body: { kind: 'guest' },
      verify: async (reply) => {
        const row = await one(
          `SELECT station_id, status, started_by, started_by_operator_id FROM sessions
           WHERE id = $1`,
          [reply.json?.id],
        );
        expect(row).toEqual({
          station_id: device.stationId,
          status: 'active',
          started_by: 'operator',
          started_by_operator_id: as.id,
        });
      },
    };
  },
  endSession: async () => {
    const place = await aPlace('station', 'sessions.manage');
    const guest = await one(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
      [place.branch],
    );
    const session = await one(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       VALUES (uuidv7(), $1, $2, $3, 'pc', uuidv7()) RETURNING id`,
      [place.branch, place.id, guest.id],
    );
    return {
      as: place.as,
      params: { branchId: place.branch, playSessionId: session.id as string },
      body: { version: 1 },
      verify: async () => {
        const row = await one('SELECT status, end_reason FROM sessions WHERE id = $1', [
          session.id,
        ]);
        expect(row).toEqual({ status: 'ended', end_reason: 'ended_by_operator' });
      },
    };
  },
  sendStationCommand: async () => {
    const place = await aPlace('station', 'hosts.control');
    return {
      as: place.as,
      params: { branchId: place.branch, stationId: place.id },
      body: { type: 'lock' },
      verify: async (reply) => {
        expect(reply.json).toMatchObject({ type: 'lock', status: 'applied' });
        const row = await one('SELECT staff_locked FROM stations WHERE id = $1', [place.id]);
        expect(row.staff_locked).toBe(true);
      },
    };
  },
  getLiveMap: async () => {
    const place = await aPlace('station', 'hosts.view');
    return {
      as: place.as,
      params: { branchId: place.branch },
      verify: (reply) =>
        expect(reply.json?.stations).toEqual([
          expect.objectContaining({ stationId: place.id, status: 'offline' }),
        ]),
    };
  },
  setStationServiceState: async () => {
    const place = await aPlace('station', 'hosts.control');
    return {
      as: place.as,
      params: { branchId: place.branch, stationId: place.id },
      body: { version: 1, serviceState: 'maintenance' },
      verify: async () => {
        const row = await one('SELECT service_state FROM stations WHERE id = $1', [place.id]);
        expect(row.service_state).toBe('maintenance');
      },
    };
  },
};

function send(op: Operation, call: Omit<Call, 'verify'>): Promise<ApiReply> {
  const path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = call.params?.[name];
    if (value === undefined) throw new Error(`no value for {${name}}`);
    return value;
  });
  return harness.request(op.method, `${path}${call.query ?? ''}`, {
    ...(call.as === undefined ? {} : { token: call.as.token }),
    ...(call.body === undefined ? {} : { body: call.body }),
    ...(call.headers === undefined ? {} : { headers: call.headers }),
    ...(call.listener === undefined ? {} : { listener: call.listener }),
  });
}

/** The status and body the contract documents for success. */
function expectContractSuccess(op: ContractOp, reply: ApiReply): void {
  const statuses = Object.keys(op.responses).filter((s) => s.startsWith('2'));
  expect(statuses, reply.text).toContain(String(reply.status));
  const content = op.responses[String(reply.status)]?.content;
  if (content === undefined) {
    expect(reply.text).toBe('');
    return;
  }
  const ref = content['application/json']?.schema.$ref;
  if (ref === undefined) return;
  const validate = ajv.getSchema(`api${ref}`);
  expect(validate?.(reply.json), ajv.errorsText(validate?.errors)).toBe(true);
}

describe('every Phase 1 operation has a successful call', () => {
  it('every operation has a successful call, and no entry is left over', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual(operations.map((op) => op.operationId).sort());
  });

  it.each(operations)('$operationId: allowed, and its effect is real', async (op) => {
    const prepare = ALLOWED[op.operationId];
    if (prepare === undefined) throw new Error(`no successful call for ${op.operationId}`);
    const contract = raw.get(op.operationId) as ContractOp;
    const action = contract['x-audit-action'];
    const call = await prepare();
    const entries = () =>
      harness.query('SELECT id, actor_id FROM audit_log WHERE action = $1', [action]);
    const before = new Set(action === undefined ? [] : (await entries()).map((e) => e.id));
    const reply = await send(op, call);
    expectContractSuccess(contract, reply);
    // rule-10: who did it is recorded, under the name the contract gives the action.
    if (action !== undefined) {
      const added = (await entries()).filter((e) => !before.has(e.id));
      expect(added).toHaveLength(1);
      if (call.as !== undefined) expect(added[0]?.actor_id).toBe(call.as.id);
    }
    await call.verify(reply);
  });
});

// ---------------------------------------------------------------------------- denied, public

/** A refused call for each public operation that is reachable from outside. */
const DENIED: Record<string, { call: Omit<Call, 'verify'>; status: number; code: string }> = {
  createDeviceToken: {
    call: {
      body: {
        setupKey: FAKE_KEY,
        macAddress: '02:00:00:00:00:01',
        bootId: '00000000-0000-0000-0000-000000000000',
        clientVersion: '1.0.0',
      },
    },
    status: 401,
    code: 'setup_key_invalid',
  },
  getServerProof: {
    call: { query: `?keyId=${'0'.repeat(16)}&nonce=${NONCE}` },
    status: 401,
    code: 'setup_key_invalid',
  },
  helloDevice: {
    call: { body: { setupKey: FAKE_KEY, macAddress: '02:00:00:00:00:01', clientVersion: '1.0.0' } },
    status: 401,
    code: 'setup_key_invalid',
  },
  loginOperator: {
    call: { body: { username: 'nobody', password: PASSWORD } },
    status: 401,
    code: 'invalid_credentials',
  },
  loginOperatorMobile: {
    call: { body: { username: 'nobody', password: PASSWORD } },
    status: 401,
    code: 'invalid_credentials',
  },
  refreshOperatorSession: {
    call: { headers: { ...WEB, cookie: `${COOKIE}=${'x'.repeat(43)}` } },
    status: 401,
    code: 'refresh_token_invalid',
  },
  refreshOperatorSessionMobile: {
    call: { body: { refreshToken: 'x'.repeat(43) } },
    status: 401,
    code: 'refresh_token_invalid',
  },
};

/**
 * Public operations that take no credential and no input, so there is nothing to get wrong: they are
 * open to everyone by design. Each needs a reason, and only a read can be listed.
 */
const OPEN_BY_DESIGN: Record<string, string> = {
  getPublicStatus: 'ADR 0017, Public status: the sign-in screen shows it before anyone signs in',
};

describe('every Phase 1 operation has a denied case', () => {
  // A non-public operation gets its denied cases from the matrix, which checks its own coverage.
  it('every public operation is refused here, is open by design or is internal only', () => {
    const open = operations.filter((op) => op.isPublic && !internalOnly.includes(op));
    const listed = [...Object.keys(DENIED), ...Object.keys(OPEN_BY_DESIGN)];
    expect(listed.sort()).toEqual(open.map((op) => op.operationId).sort());
  });

  it.each(Object.keys(OPEN_BY_DESIGN))(
    '%s: open by design, a read that takes nothing and answers any caller alike',
    async (id) => {
      const op = operations.find((o) => o.operationId === id) as Operation;
      const contract = raw.get(id) as ContractOp & { parameters?: unknown; requestBody?: unknown };
      expect(op.method).toBe('GET');
      expect(contract.parameters).toBeUndefined();
      expect(contract.requestBody).toBeUndefined();
      expect(contract['x-audit-action']).toBeUndefined();
      const anonymous = await send(op, {});
      const junk = await send(op, { headers: { ...WEB, authorization: 'Bearer junk' } });
      expect([junk.status, junk.text]).toEqual([anonymous.status, anonymous.text]);
    },
  );

  it.each(Object.keys(DENIED))('%s: a wrong credential is refused', async (id) => {
    const { call, status, code } = DENIED[id] as (typeof DENIED)[string];
    const reply = await send(operations.find((op) => op.operationId === id) as Operation, call);
    expect({ status: reply.status, code: reply.json?.code }).toEqual({ status, code });
  });

  // Contract (x-internal-only) and ADR 0017: a separate internal listener serves these, and the
  // public listener answers 404.
  it.each(internalOnly)('$operationId: the public listener answers 404', async (op) => {
    expect((await send(op, {})).status).toBe(404);
  });

  // ADR 0017: the internal listener has no sign-in, so nothing else may be reachable on it.
  it('the internal listener serves no other operation of the contract', async () => {
    const as = await holding(...PERMISSION_KEYS);
    for (const op of operations.filter((o) => !internalOnly.includes(o))) {
      const path = op.path.replace(/\{\w+\}/g, () => randomUUID());
      const reply = await harness.request(op.method, path, {
        token: as.token,
        listener: 'internal',
        headers: WEB,
        ...(op.method === 'GET' ? {} : { body: {} }),
      });
      expect(reply.status, op.operationId).toBe(404);
    }
  });

  it('the internal listener serves no WebSocket', async () => {
    const publicPort = addressOf(harness.app).port;
    const internalPort = addressOf(harness.internalApp).port;
    // Control: the same upgrade opens on the public listener.
    expect(await SocketClient.refusal(publicPort, MANAGER_SOCKET_PATH)).toBe('opened');
    expect(await SocketClient.refusal(internalPort, MANAGER_SOCKET_PATH)).toBe(404);
  });
});

// ---------------------------------------------------------------------------- named rules

describe('rule-10 audit records cannot be changed', () => {
  it('rule-10 audit records cannot be changed', async () => {
    const as = await holding(...PERMISSION_KEYS);
    const created = await harness.request('POST', '/branches', {
      token: as.token,
      body: { code: 'AUDIT10', name: 'Audited' },
    });
    expect(created.status).toBe(201);
    const select = 'SELECT * FROM audit_log WHERE entity_id = $1';
    const before = await harness.query(select, [created.json?.id]);
    expect(before).toHaveLength(1);
    const id = before[0]?.id as string;

    // No operation of the contract writes to the audit log, and the obvious routes do not exist.
    expect(
      operations.filter((op) => op.path.startsWith('/audit-log') && op.method !== 'GET'),
    ).toEqual([]);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['/audit-log', `/audit-log/${id}`]) {
        const reply = await harness.request(method, path, { token: as.token, body: {} });
        expect(reply.status, `${method} ${path}`).toBe(404);
      }
    }

    // The role the server runs as cannot, and the trigger stops even a superuser.
    const changes = [
      `UPDATE audit_log SET reason = 'rewritten'`,
      'DELETE FROM audit_log',
      'TRUNCATE audit_log',
    ];
    for (const text of changes) {
      await expect(
        harness.sandbox.as(harness.sandbox.appUrl(), (c) => rowsOf(c, text)),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        harness.sandbox.as(harness.sandbox.superUrl(), (c) => rowsOf(c, text)),
      ).rejects.toThrow();
    }
    expect(await harness.query(select, [created.json?.id])).toEqual(before);
  });
});

describe('rule-11 double submit acts once (operator commands)', () => {
  interface Command {
    readonly path: string;
    readonly body: unknown;
    readonly action: string;
    readonly success: number;
  }

  async function onTarget(
    command: string,
    action: string,
    body: (version: unknown) => unknown,
    status = 'active',
  ): Promise<Command> {
    const target = await harness.createOperator();
    await harness.query('UPDATE operators SET status = $2 WHERE id = $1', [target.id, status]);
    return {
      path: `/operators/${target.id}/${command}`,
      body: body((await operatorRow(target.id)).version),
      action,
      success: 200,
    };
  }

  const commands: [string, () => Promise<Command>][] = [
    [
      'create operator',
      () =>
        Promise.resolve({
          path: '/operators',
          body: { username: 'doubletap', displayName: 'Once', temporaryPassword: TEMPORARY },
          action: 'operator.created',
          success: 201,
        }),
    ],
    [
      'reset password',
      () =>
        onTarget('reset-password', 'operator.password_reset', (version) => ({
          version,
          temporaryPassword: TEMPORARY,
        })),
    ],
    [
      'disable',
      () => onTarget('disable', 'operator.disabled', (version) => ({ version, reason: 'tap' })),
    ],
    [
      'enable',
      () =>
        onTarget(
          'enable',
          'operator.enabled',
          (version) => ({ version, reason: 'tap' }),
          'disabled',
        ),
    ],
  ];

  it.each(commands)('rule-11 double submit acts once: %s', async (_name, prepare) => {
    const as = await holding('operators.manage');
    const command = await prepare();
    const before = await auditCount(command.action);
    const key = randomUUID();
    const tap = () =>
      harness.request('POST', command.path, {
        token: as.token,
        body: command.body,
        headers: { 'idempotency-key': key },
      });
    const [a, b] = await Promise.all([tap(), tap()]);
    // One wins. The other gets the same response, or is told to retry (409) while the first runs.
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(command.success);
    expect([command.success, 409]).toContain(statuses[1]);
    const retry = await tap();
    expect(retry.status).toBe(command.success);
    expect(retry.text).toBe((a.status === command.success ? a : b).text);
    expect(await auditCount(command.action)).toBe(before + 1);
  });
});

describe('P1-17 the last owner survives two demotions at once', () => {
  // The loser is refused: already demoted, or it would take the last owner (contract of the PUT).
  const refusals = [
    '401 unauthenticated',
    '403 forbidden',
    '403 owner_required',
    '403 target_outranks_caller',
    '403 cannot_grant_permission',
    '409 last_owner_required',
  ];

  it('two owners removing each other at the same moment leave one owner', async () => {
    // Only the two owners made here: an owner left by an earlier case would hide the race.
    const ownerSet = "SELECT id FROM permission_sets WHERE system_key = 'owner'";
    await harness.query(
      `DELETE FROM operator_assignments WHERE permission_set_id IN (${ownerSet})`,
    );
    const owners = () =>
      harness.query(
        `SELECT operator_id FROM operator_assignments WHERE permission_set_id IN (${ownerSet})`,
      );

    let a = await anOwner();
    let b = await anOwner();
    for (let round = 0; round < 6; round++) {
      const demote = async (by: SignedIn, target: SignedIn) =>
        harness.request('PUT', `/operators/${target.id}/assignments`, {
          token: by.token,
          body: { version: (await operatorRow(target.id)).version, assignments: [] },
        });
      const replies = await Promise.all([demote(a, b), demote(b, a)]);
      expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
      const lost = replies.find((r) => r.status !== 200);
      expect(refusals, lost?.text).toContain(`${lost?.status} ${String(lost?.json?.code)}`);
      const left = await owners();
      expect(left).toHaveLength(1);
      a = left[0]?.operator_id === a.id ? a : b;
      b = await anOwner();
    }
  });
});
