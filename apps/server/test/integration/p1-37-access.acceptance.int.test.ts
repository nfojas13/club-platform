import { randomUUID } from 'node:crypto';
import type { PermissionKey } from '@club/contracts';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ApiReply, Assignment, SignedIn } from './api-harness.js';
import {
  TEMPORARY,
  allPages,
  assign,
  createWorld,
  get,
  newName,
  newOperatorBody,
  send,
  versionOf,
  type Item,
  type World,
} from './p1-37-support.js';

/**
 * P1-37, caller access (ADR 0020, 07-phase-1-tasks.md): "for each flag and branch, true means the
 * matching request is not refused with 403 and false means it is; all false or empty without
 * operators.manage". Every hint is compared here with what the server then really answers.
 */

let world: World;

beforeAll(async () => {
  world = await createWorld();
});

afterAll(async () => {
  await world?.harness.close();
});

const FLAGS = [
  'rename',
  'reset',
  'changeStatus',
  'replaceAssignments',
  'revokeSessions',
  'unlockLogin',
] as const;
type Flag = (typeof FLAGS)[number];
const NONE = Object.fromEntries(FLAGS.map((f) => [f, false]));

const MANAGER: PermissionKey[] = ['operators.manage', 'operators.view'];

/** Who asks. `world` is read lazily: it exists only once the tests run. */
const CALLERS: Record<string, () => Assignment[] | 'owner'> = {
  owner: () => 'owner',
  'manager with hosts.view everywhere': () => [{ permissions: [...MANAGER, 'hosts.view'] }],
  'manager with hosts.view in branch A only': () => [
    { permissions: MANAGER },
    { permissions: ['hosts.view'], branchId: world.a },
  ],
  'manager with nothing else': () => [{ permissions: MANAGER }],
  viewer: () => [{ permissions: ['operators.view'] }],
  'permission-set editor who views': () => [
    { permissions: ['operators.view', 'permission_sets.manage', 'hosts.view'] },
  ],
  'operators.manage for branch A only, viewer everywhere': () => [
    { permissions: ['operators.view'] },
    { permissions: ['operators.manage', 'hosts.view'], branchId: world.a },
  ],
};

/** Who is acted on. */
const TARGETS: Record<string, () => Assignment[] | 'owner'> = {
  'another owner': () => 'owner',
  'no assignments': () => [],
  'hosts.view in branch A': () => [{ permissions: ['hosts.view'], branchId: world.a }],
  'hosts.view in branch B': () => [{ permissions: ['hosts.view'], branchId: world.b }],
  'hosts.view everywhere': () => [{ permissions: ['hosts.view'] }],
  'hosts.view in an archived branch': () => [
    { permissions: ['hosts.view'], branchId: world.archived },
  ],
  'audit.view everywhere': () => [{ permissions: ['audit.view'] }],
};

async function operatorWith(spec: Assignment[] | 'owner') {
  if (spec !== 'owner') return world.harness.createOperator({ assignments: spec });
  const operator = await world.harness.createOperator();
  await assign(world.harness, operator.id, world.ownerSetId);
  return operator;
}

/** The request each flag stands for. */
const REQUESTS: Record<Flag, (as: SignedIn, id: string) => Promise<ApiReply[]>> = {
  rename: async (as, id) => [
    await send(world, 'PATCH', `/operators/${id}`, as, {
      version: await versionOf(world, 'operators', id),
      displayName: 'Renamed Person',
    }),
  ],
  reset: async (as, id) => [
    await send(world, 'POST', `/operators/${id}/reset-password`, as, {
      version: await versionOf(world, 'operators', id),
      temporaryPassword: TEMPORARY,
    }),
  ],
  // Disable, then enable: the flag stands for both.
  changeStatus: async (as, id) => {
    const replies: ApiReply[] = [];
    for (const [action, status] of [
      ['disable', 'active'],
      ['enable', 'disabled'],
    ] as const) {
      if (id !== as.id) {
        await world.harness.query('UPDATE operators SET status = $2 WHERE id = $1', [id, status]);
      }
      replies.push(
        await send(world, 'POST', `/operators/${id}/${action}`, as, {
          version: await versionOf(world, 'operators', id),
          reason: 'test',
        }),
      );
    }
    return replies;
  },
  replaceAssignments: async (as, id) => [
    await send(world, 'PUT', `/operators/${id}/assignments`, as, {
      version: await versionOf(world, 'operators', id),
      assignments: [],
    }),
  ],
  revokeSessions: async (as, id) => [await send(world, 'DELETE', `/operators/${id}/sessions`, as)],
  unlockLogin: async (as, id) => [
    await send(world, 'POST', `/operators/${id}/unlock-login`, as, { reason: 'test' }),
  ],
};

/** The hint as the caller reads it, or undefined when the caller cannot read operators at all. */
async function hint(as: SignedIn, id: string): Promise<Item | undefined> {
  const reply = await get(world, `/operators/${id}`, as);
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.callerAccess as Item | undefined;
}

describe('rule-10 Operator.callerAccess agrees with what the API allows', () => {
  const pairs = Object.keys(CALLERS).flatMap((caller) =>
    [...Object.keys(TARGETS), 'the caller themselves'].map((target) => [caller, target] as const),
  );

  it.each(pairs)(
    '%s acting on %s',
    async (callerName, targetName) => {
      const wrong: string[] = [];
      for (const flag of FLAGS) {
        // A fresh caller and target per action: the action may change either of them.
        const spec = (CALLERS[callerName] as () => Assignment[] | 'owner')();
        const as = await world.harness.signIn(await operatorWith(spec));
        const id =
          targetName === 'the caller themselves'
            ? as.id
            : (await operatorWith((TARGETS[targetName] as () => Assignment[] | 'owner')())).id;
        const access = await hint(as, id);
        expect(access, 'callerAccess is on every Operator').toBeDefined();
        expect(Object.keys(access ?? {}).sort()).toEqual([...FLAGS].sort());
        for (const reply of await REQUESTS[flag](as, id)) {
          const allowed = reply.status !== 403;
          if (access?.[flag] !== allowed || reply.status >= 500) {
            wrong.push(`${flag}=${String(access?.[flag])} but ${reply.status} ${reply.text}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
    120_000,
  );

  it('is all false without operators.manage, on every operator of the list', async () => {
    for (const name of ['viewer', 'permission-set editor who views']) {
      const as = await world.harness.signIn(
        await operatorWith((CALLERS[name] as () => Assignment[])()),
      );
      const items = await allPages(world, '/operators', as, 50);
      expect(items.length).toBeGreaterThan(1);
      for (const item of items) expect(item.callerAccess).toEqual(NONE);
    }
  });

  it('is on every Operator the server returns, and the same in the list as by id', async () => {
    const as = await world.harness.signIn(
      await operatorWith((CALLERS['manager with hosts.view in branch A only'] as () => [])()),
    );
    const listed = await allPages(world, '/operators', as, 7);
    for (const item of listed) {
      expect(item.callerAccess).toEqual(await hint(as, item.id as string));
    }

    const created = await send(world, 'POST', '/operators', as, newOperatorBody());
    expect(created.status, created.text).toBe(201);
    const id = created.json?.id as string;
    const replies = [created];
    const step = async (method: string, path: string, body: Item) => {
      const reply = await send(world, method, path, as, {
        version: await versionOf(world, 'operators', id),
        ...body,
      });
      expect(reply.status, `${path} ${reply.text}`).toBe(200);
      replies.push(reply);
    };
    await step('PATCH', `/operators/${id}`, { displayName: 'Other Name' });
    await step('POST', `/operators/${id}/reset-password`, { temporaryPassword: TEMPORARY });
    await step('POST', `/operators/${id}/disable`, { reason: 'test' });
    await step('POST', `/operators/${id}/enable`, { reason: 'test' });
    await step('PUT', `/operators/${id}/assignments`, { assignments: [] });
    for (const reply of replies) {
      expect(reply.json?.callerAccess).toEqual({
        rename: true,
        reset: true,
        changeStatus: true,
        replaceAssignments: true,
        revokeSessions: true,
        unlockLogin: false,
      });
    }
  });

  it('a replayed create answers by what the caller holds now, never by the stored answer', async () => {
    const creator = await world.harness.signedInOperator({
      assignments: [{ permissions: MANAGER }],
    });
    const key = randomUUID();
    const body = newOperatorBody();
    const first = await send(world, 'POST', '/operators', creator, body, key);
    expect(first.status, first.text).toBe(201);
    expect((first.json?.callerAccess as Item).rename).toBe(true);

    // The new operator now holds more than the creator does.
    await assign(
      world.harness,
      first.json?.id as string,
      await world.harness.createPermissionSet(['audit.view']),
    );
    const again = await send(world, 'POST', '/operators', creator, body, key);
    expect(again.status).toBe(201);
    expect(again.json?.id).toBe(first.json?.id);
    // "An idempotent replay computes them again or leaves them out" (ADR 0020).
    if (again.json?.callerAccess !== undefined) expect(again.json.callerAccess).toEqual(NONE);
  });

  it('neither hint nor count is ever written to the audit log', async () => {
    await send(world, 'POST', '/permission-sets', world.owner, {
      name: newName(),
      permissions: [],
    });
    await send(world, 'POST', '/operators', world.owner, newOperatorBody());
    const rows = await world.harness.query(
      `SELECT action FROM audit_log a
        WHERE a::text ~* 'callerAccess|caller_access|grantBranchIds|grantAllBranches|operatorCount|mustChangeExpired'`,
    );
    expect(rows).toEqual([]);
  });
});

describe('rule-10 PermissionSet.callerAccess agrees with the grant rule of PUT assignments', () => {
  const SETS: Record<string, { keys: PermissionKey[] | 'owner'; orgOnly: boolean }> = {
    'an empty set': { keys: [], orgOnly: false },
    'a branch-level set': { keys: ['hosts.view'], orgOnly: false },
    'a set with an organization-level key': { keys: ['operators.view'], orgOnly: true },
    'a mixed set': { keys: ['hosts.view', 'operators.manage'], orgOnly: true },
    'a set nobody but the owner holds': { keys: ['audit.view'], orgOnly: false },
    'the Owner set': { keys: 'owner', orgOnly: true },
  };

  const cases = Object.keys(CALLERS).flatMap((caller) =>
    Object.keys(SETS).map((set) => [caller, set] as const),
  );

  it.each(cases)(
    '%s giving %s',
    async (callerName, setName) => {
      const { keys, orgOnly } = SETS[setName] as (typeof SETS)[string];
      const setId =
        keys === 'owner' ? world.ownerSetId : await world.harness.createPermissionSet(keys);
      const as = await world.harness.signIn(
        await operatorWith((CALLERS[callerName] as () => Assignment[] | 'owner')()),
      );
      const reply = await get(world, `/permission-sets/${setId}`, as);
      expect(reply.status, reply.text).toBe(200);
      const access = reply.json?.callerAccess as {
        grantAllBranches: boolean;
        grantBranchIds: string[];
      };
      expect(access, 'callerAccess is on every PermissionSet').toBeDefined();

      // The list says the same as the single set.
      const listed = (await allPages(world, '/permission-sets', as, 100)).find(
        (s) => s.id === setId,
      );
      expect(listed?.callerAccess).toEqual(access);

      const put = async (assignment: Item) => {
        const target = await world.harness.createOperator();
        return send(world, 'PUT', `/operators/${target.id}/assignments`, as, {
          version: 1,
          assignments: [assignment],
        });
      };
      const everywhere = await put({ permissionSetId: setId });
      expect(everywhere.status, everywhere.text).toBeLessThan(500);
      expect([everywhere.status !== 403, everywhere.text]).toEqual([
        access.grantAllBranches,
        everywhere.text,
      ]);

      expect(access.grantBranchIds).not.toContain(world.archived);
      if (orgOnly) {
        expect(access.grantBranchIds).toEqual([]);
        return;
      }
      for (const branchId of [world.a, world.b]) {
        const one = await put({ permissionSetId: setId, branchId });
        expect(one.status, one.text).toBeLessThan(500);
        expect([branchId, one.status !== 403]).toEqual([
          branchId,
          access.grantBranchIds.includes(branchId),
        ]);
      }
    },
    60_000,
  );

  it('is empty without operators.manage', async () => {
    const viewer = await world.harness.signedInOperator({
      assignments: [{ permissions: ['operators.view', 'permission_sets.manage', 'hosts.view'] }],
    });
    const items = await allPages(world, '/permission-sets', viewer, 100);
    expect(items.length).toBeGreaterThan(1);
    for (const item of items) {
      expect(item.callerAccess).toEqual({ grantAllBranches: false, grantBranchIds: [] });
    }
  });

  it('is on created, edited and replayed sets, by the permissions held at the time', async () => {
    const editor = await world.harness.createOperator();
    const manage = await world.harness.createPermissionSet(MANAGER);
    await assign(world.harness, editor.id, manage);
    await assign(
      world.harness,
      editor.id,
      await world.harness.createPermissionSet(['permission_sets.manage']),
    );
    const as = await world.harness.signIn(editor);
    const none = { grantAllBranches: false, grantBranchIds: [] };

    const createKey = randomUUID();
    const body = { name: newName(), permissions: [] };
    const created = await send(world, 'POST', '/permission-sets', as, body, createKey);
    expect(created.status, created.text).toBe(201);
    expect((created.json?.callerAccess as Item).grantAllBranches).toBe(true);

    const path = `/permission-sets/${created.json?.id as string}`;
    const patchKey = randomUUID();
    const patch = { version: 1, name: newName() };
    const edited = await send(world, 'PATCH', path, as, patch, patchKey);
    expect((edited.json?.callerAccess as Item).grantAllBranches).toBe(true);

    await world.harness.query(
      'DELETE FROM operator_assignments WHERE operator_id = $1 AND permission_set_id = $2',
      [editor.id, manage],
    );
    for (const replay of [
      await send(world, 'POST', '/permission-sets', as, body, createKey),
      await send(world, 'PATCH', path, as, patch, patchKey),
    ]) {
      expect(replay.status, replay.text).toBeLessThan(300);
      if (replay.json?.callerAccess !== undefined) expect(replay.json.callerAccess).toEqual(none);
    }
  });
});

describe('a page takes no query per row (ADR 0020)', () => {
  /**
   * The statements the server sends while it answers one request. The spy sees every connection of
   * the process, also the health pings that the realtime gateway and its LISTEN connection send on
   * timers, whether or not a request is running. Those are exactly `SELECT 1`, which no request
   * sends, so they are left out.
   */
  async function statements(path: string): Promise<number> {
    const spy = vi.spyOn(Client.prototype, 'query');
    try {
      const reply = await get(world, path, world.owner);
      expect(reply.status, reply.text).toBe(200);
      const sent = spy.mock.calls as unknown as [string | { text: string }][];
      return sent.filter(([q]) => (typeof q === 'string' ? q : q.text) !== 'SELECT 1').length;
    } finally {
      spy.mockRestore();
    }
  }

  it.each(['/operators', '/permission-sets'])('%s', async (path) => {
    for (let i = 0; i < 12; i++) {
      await world.harness.createOperator({
        assignments: [{ permissions: ['hosts.view'], branchId: world.a }],
      });
    }
    const few = await statements(`${path}?limit=2`);
    const many = await statements(`${path}?limit=50`);
    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  });
});
