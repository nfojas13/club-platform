import { randomUUID } from 'node:crypto';
import type { PermissionKey } from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SignedIn } from './api-harness.js';
import {
  allPages,
  assign,
  createWorld,
  get,
  newName,
  send,
  type Item,
  type World,
} from './p1-37-support.js';

/**
 * P1-37, permission sets (ADR 0020, 07-phase-1-tasks.md): one set by id, who has it, how many have
 * it, and edit and delete with an optional Idempotency-Key.
 */

let world: World;

beforeAll(async () => {
  world = await createWorld();
});

afterAll(async () => {
  await world?.harness.close();
});

const setWith = (keys: PermissionKey[] = []) => world.harness.createPermissionSet(keys);

const holding = (...permissions: PermissionKey[]) =>
  world.harness.signedInOperator({ assignments: [{ permissions }] });

const setRow = (id: string) =>
  world.harness.query(
    `SELECT s.name, s.version,
            (SELECT array_agg(permission_key ORDER BY 1) FROM permission_set_items i
              WHERE i.permission_set_id = s.id) AS keys
       FROM permission_sets s WHERE s.id = $1`,
    [id],
  );

const audits = async (action: string, id: string) =>
  (
    await world.harness.query('SELECT 1 FROM audit_log WHERE action = $1 AND entity_id = $2', [
      action,
      id,
    ])
  ).length;

/** A set used by operators in every way: twice, one branch, archived branch, disabled. */
async function usedSet() {
  const id = await setWith();
  const make = async () => (await world.harness.createOperator()).id;
  const everywhereAndA = await make();
  await assign(world.harness, everywhereAndA, id);
  await assign(world.harness, everywhereAndA, id, world.a);
  const twoBranches = await make();
  await assign(world.harness, twoBranches, id, world.a);
  await assign(world.harness, twoBranches, id, world.b);
  const archivedOnly = await make();
  await assign(world.harness, archivedOnly, id, world.archived);
  const disabled = await make();
  await assign(world.harness, disabled, id);
  await world.harness.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [disabled]);
  const holders = [everywhereAndA, twoBranches, archivedOnly, disabled];
  for (let i = 0; i < 4; i++) {
    const another = await make();
    await assign(world.harness, another, id);
    holders.push(another);
  }
  return { id, holders, everywhereAndA, twoBranches, archivedOnly, disabled };
}

describe('rule-10 GET /permission-sets/{id}', () => {
  it('returns the set as the list does, and 404 once deleted', async () => {
    const id = await setWith(['hosts.view']);
    const one = await get(world, `/permission-sets/${id}`, world.owner);
    expect(one.status, one.text).toBe(200);
    expect(one.json).toMatchObject({ id, permissions: ['hosts.view'], version: 1 });
    const listed = (await allPages(world, '/permission-sets', world.owner, 100)).find(
      (s) => s.id === id,
    );
    expect(one.json).toEqual(listed);
    await send(world, 'DELETE', `/permission-sets/${id}?version=1`, world.owner);
    expect((await get(world, `/permission-sets/${id}`, world.owner)).status).toBe(404);
  });

  it.each(['', '/operators'])(
    'GET /permission-sets/{id}%s: 401, 403 and 404 cases',
    async (suffix) => {
      const id = await setWith();
      const path = `/permission-sets/${id}${suffix}`;
      expect((await world.harness.request('GET', path)).status).toBe(401);
      for (const as of [
        await holding('permission_sets.manage'),
        await holding('operators.manage'),
        await world.harness.signedInOperator(),
        await world.harness.signedInOperator({
          assignments: [{ permissions: ['operators.view'], branchId: world.a }],
        }),
      ]) {
        const reply = await get(world, path, as);
        expect([reply.status, reply.json?.code]).toEqual([403, 'forbidden']);
      }
      // A refused caller learns nothing about whether the set exists.
      const editor = await holding('permission_sets.manage');
      const unknown = `/permission-sets/${randomUUID()}${suffix}`;
      expect((await get(world, unknown, editor)).status).toBe(403);
      expect((await get(world, unknown, world.owner)).status).toBe(404);
      const bad = await get(world, `/permission-sets/not-an-id${suffix}`, world.owner);
      expect([400, 404]).toContain(bad.status);
      expect((await get(world, path, await holding('operators.view'))).status).toBe(200);
    },
  );
});

describe('rule-10 GET /permission-sets/{id}/operators', () => {
  it.each([1, 3, 100])('pages every holder exactly once (limit %i)', async (limit) => {
    const set = await usedSet();
    const viewer = await holding('operators.view');
    const items = await allPages(world, `/permission-sets/${set.id}/operators`, viewer, limit);
    const ids = items.map((i) => i.operatorId as string);
    expect(ids).toHaveLength(set.holders.length);
    expect(new Set(ids)).toEqual(new Set(set.holders));

    const of = (id: string) => items.find((i) => i.operatorId === id) as Item;
    expect(of(set.everywhereAndA)).toMatchObject({ allBranches: true, branchIds: [world.a] });
    expect(of(set.twoBranches).allBranches).toBe(false);
    expect([...(of(set.twoBranches).branchIds as string[])].sort()).toEqual(
      [world.a, world.b].sort(),
    );
    expect(of(set.archivedOnly)).toMatchObject({
      allBranches: false,
      branchIds: [world.archived],
    });
    expect(of(set.disabled).status).toBe('disabled');
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        'allBranches',
        'branchIds',
        'displayName',
        'operatorId',
        'status',
        'username',
      ]);
    }
  });

  it('is empty for an unused set, and refuses a bad page request without a server error', async () => {
    const id = await setWith();
    const path = `/permission-sets/${id}/operators`;
    expect(await allPages(world, path, world.owner, 10)).toEqual([]);
    for (const query of ['limit=0', 'limit=100000', 'limit=x', 'cursor=nonsense', 'cursor=%00']) {
      const reply = await get(world, `${path}?${query}`, world.owner);
      expect([query, reply.status]).toEqual([query, 400]);
    }
  });
});

describe('rule-10 PermissionSet.operatorCount', () => {
  const listed = async (id: string, as: SignedIn) =>
    (await allPages(world, '/permission-sets', as, 100)).find((s) => s.id === id) as Item;
  const one = async (id: string, as: SignedIn) =>
    (await get(world, `/permission-sets/${id}`, as)).json as Item;

  it('counts each operator once and equals the entries of /operators over all pages', async () => {
    const set = await usedSet();
    const unused = await setWith();
    const viewer = await holding('operators.view');
    const entries = await allPages(world, `/permission-sets/${set.id}/operators`, viewer, 2);
    expect(entries).toHaveLength(set.holders.length);
    expect((await listed(set.id, viewer)).operatorCount).toBe(entries.length);
    expect((await one(set.id, viewer)).operatorCount).toBe(entries.length);
    expect((await listed(unused, viewer)).operatorCount).toBe(0);
    for (const item of await allPages(world, '/permission-sets', viewer, 5)) {
      const rows = await allPages(
        world,
        `/permission-sets/${item.id as string}/operators`,
        viewer,
        100,
      );
      expect([item.name, item.operatorCount]).toEqual([item.name, rows.length]);
    }
  }, 120_000);

  it('is absent without operators.view: create, edit, and their replays', async () => {
    const editor = await holding('permission_sets.manage');
    const createKey = randomUUID();
    const body = { name: newName(), permissions: [] };
    const created = await send(world, 'POST', '/permission-sets', editor, body, createKey);
    expect(created.status, created.text).toBe(201);
    const path = `/permission-sets/${created.json?.id as string}`;
    const patchKey = randomUUID();
    const patch = { version: 1, name: newName() };
    const edited = await send(world, 'PATCH', path, editor, patch, patchKey);
    expect(edited.status, edited.text).toBe(200);
    for (const reply of [
      created,
      edited,
      await send(world, 'POST', '/permission-sets', editor, body, createKey),
      await send(world, 'PATCH', path, editor, patch, patchKey),
    ]) {
      expect(reply.json).not.toHaveProperty('operatorCount');
    }
  });

  it('a replay uses the permission held then, never the stored count', async () => {
    const editor = await world.harness.createOperator();
    await assign(world.harness, editor.id, await setWith(['permission_sets.manage']));
    const view = await setWith(['operators.view']);
    await assign(world.harness, editor.id, view);
    const as = await world.harness.signIn(editor);

    const createKey = randomUUID();
    const body = { name: newName(), permissions: [] };
    const created = await send(world, 'POST', '/permission-sets', as, body, createKey);
    expect(created.json?.operatorCount).toBe(0);
    const id = created.json?.id as string;
    const patchKey = randomUUID();
    const patch = { version: 1, name: newName() };
    const edited = await send(world, 'PATCH', `/permission-sets/${id}`, as, patch, patchKey);
    expect(edited.json?.operatorCount).toBe(0);

    // Someone gets the set: a replay counts again.
    await assign(world.harness, (await world.harness.createOperator()).id, id);
    const replayCreate = () => send(world, 'POST', '/permission-sets', as, body, createKey);
    const replayPatch = () => send(world, 'PATCH', `/permission-sets/${id}`, as, patch, patchKey);
    expect((await replayCreate()).json?.operatorCount).toBe(1);
    expect((await replayPatch()).json?.operatorCount).toBe(1);

    await world.harness.query(
      'DELETE FROM operator_assignments WHERE operator_id = $1 AND permission_set_id = $2',
      [editor.id, view],
    );
    for (const reply of [await replayCreate(), await replayPatch()]) {
      expect(reply.status, reply.text).toBeLessThan(300);
      expect(reply.json).not.toHaveProperty('operatorCount');
    }
  });
});

describe('rule-11 PATCH and DELETE of a set with an Idempotency-Key (double submit, retries)', () => {
  const pathOf = (id: string) => `/permission-sets/${id}`;

  it('a repeated PATCH changes and audits once and answers the first response', async () => {
    const id = await setWith();
    const key = randomUUID();
    const body = { version: 1, name: newName(), permissions: ['hosts.view'] };
    const first = await send(world, 'PATCH', pathOf(id), world.owner, body, key);
    expect(first.status, first.text).toBe(200);
    const after = await setRow(id);
    for (let i = 0; i < 3; i++) {
      const again = await send(world, 'PATCH', pathOf(id), world.owner, body, key);
      expect([again.status, again.json]).toEqual([200, first.json]);
    }
    expect(await setRow(id)).toEqual(after);
    expect(await audits('permission_set.updated', id)).toBe(1);

    // A later change does not alter what the key answers, and the replay does not undo it.
    const later = { version: 2, permissions: [] };
    expect((await send(world, 'PATCH', pathOf(id), world.owner, later)).status).toBe(200);
    const old = await send(world, 'PATCH', pathOf(id), world.owner, body, key);
    expect([old.json?.version, old.json?.permissions]).toEqual([2, ['hosts.view']]);
    expect((await setRow(id))[0]?.version).toBe(3);
  });

  it('a repeated DELETE answers 204 and audits once', async () => {
    const id = await setWith();
    const key = randomUUID();
    const path = `${pathOf(id)}?version=1`;
    for (let i = 0; i < 3; i++) {
      expect((await send(world, 'DELETE', path, world.owner, undefined, key)).status).toBe(204);
    }
    expect(await audits('permission_set.deleted', id)).toBe(1);
    expect((await get(world, pathOf(id), world.owner)).status).toBe(404);
  });

  it('the same key with another request is 422, and nothing changes', async () => {
    const id = await setWith();
    const other = await setWith();
    const key = randomUUID();
    const body = { version: 1, name: newName() };
    expect((await send(world, 'PATCH', pathOf(id), world.owner, body, key)).status).toBe(200);
    const before = [await setRow(id), await setRow(other)];
    for (const [method, path, sent] of [
      ['PATCH', pathOf(id), { version: 2, name: newName() }],
      ['PATCH', pathOf(id), { version: 1, permissions: [] }],
      ['PATCH', pathOf(id), { ...body, permissions: ['hosts.view'] }],
    ] as const) {
      const reply = await send(world, method, path, world.owner, sent, key);
      expect([method, path, reply.status, reply.json?.code]).toEqual([
        method,
        path,
        422,
        'idempotency_key_reused',
      ]);
    }
    expect([await setRow(id), await setRow(other)]).toEqual(before);
    // On another set the key never brings back this set's answer.
    const elsewhere = await send(world, 'PATCH', pathOf(other), world.owner, body, key);
    expect(elsewhere.json?.id).not.toBe(id);
    before[1] = await setRow(other);

    const deleteKey = randomUUID();
    const gone = await setWith();
    const path = `${pathOf(gone)}?version=1`;
    expect((await send(world, 'DELETE', path, world.owner, undefined, deleteKey)).status).toBe(204);
    const reused = `${pathOf(gone)}?version=2`;
    const reply = await send(world, 'DELETE', reused, world.owner, undefined, deleteKey);
    expect([reply.status, reply.json?.code]).toEqual([422, 'idempotency_key_reused']);
    expect(await setRow(id)).toEqual(before[0]);
  });

  it('another caller with the same key never gets the first caller’s answer', async () => {
    const id = await setWith();
    const key = randomUUID();
    const body = { version: 1, name: newName() };
    const first = await send(world, 'PATCH', pathOf(id), world.owner, body, key);
    expect(first.status).toBe(200);
    // Without the permission: refused like any other request.
    for (const as of [await world.harness.signedInOperator(), await holding('operators.view')]) {
      const reply = await send(world, 'PATCH', pathOf(id), as, body, key);
      expect([reply.status, reply.json?.code]).toEqual([403, 'forbidden']);
    }
    // With the permission: a request of their own, here with a stale version.
    const editor = await holding('permission_sets.manage');
    const own = await send(world, 'PATCH', pathOf(id), editor, body, key);
    expect(own.status, own.text).toBe(409);
    expect(await audits('permission_set.updated', id)).toBe(1);

    const gone = await setWith();
    const deleteKey = randomUUID();
    const path = `${pathOf(gone)}?version=1`;
    expect((await send(world, 'DELETE', path, world.owner, undefined, deleteKey)).status).toBe(204);
    expect((await send(world, 'DELETE', path, editor, undefined, deleteKey)).status).toBe(404);
    const nobody = await world.harness.signedInOperator();
    expect((await send(world, 'DELETE', path, nobody, undefined, deleteKey)).status).toBe(403);
  });

  it('a caller who lost permission_sets.manage gets 403, not the stored answer', async () => {
    const editor = await world.harness.createOperator();
    const manage = await setWith(['permission_sets.manage']);
    await assign(world.harness, editor.id, manage);
    const as = await world.harness.signIn(editor);
    const id = await setWith();
    const gone = await setWith();
    const patchKey = randomUUID();
    const deleteKey = randomUUID();
    const body = { version: 1, name: newName() };
    const path = `${pathOf(gone)}?version=1`;
    expect((await send(world, 'PATCH', pathOf(id), as, body, patchKey)).status).toBe(200);
    expect((await send(world, 'DELETE', path, as, undefined, deleteKey)).status).toBe(204);
    await world.harness.query('DELETE FROM operator_assignments WHERE operator_id = $1', [
      editor.id,
    ]);
    for (const reply of [
      await send(world, 'PATCH', pathOf(id), as, body, patchKey),
      await send(world, 'DELETE', path, as, undefined, deleteKey),
    ]) {
      expect([reply.status, reply.json?.code]).toEqual([403, 'forbidden']);
      expect(reply.text).not.toContain(body.name);
    }
  });

  it('concurrent double submits change and audit once', async () => {
    const id = await setWith();
    const key = randomUUID();
    const body = { version: 1, permissions: ['hosts.view'] };
    const patches = await Promise.all(
      Array.from({ length: 6 }, () => send(world, 'PATCH', pathOf(id), world.owner, body, key)),
    );
    for (const reply of patches) {
      if (reply.status === 200) expect(reply.json?.version).toBe(2);
      else expect([reply.status, reply.json?.code]).toEqual([409, 'operation_in_progress']);
    }
    expect(patches.some((r) => r.status === 200)).toBe(true);
    expect(await audits('permission_set.updated', id)).toBe(1);

    const deleteKey = randomUUID();
    const path = `${pathOf(id)}?version=2`;
    const deletes = await Promise.all(
      Array.from({ length: 6 }, () =>
        send(world, 'DELETE', path, world.owner, undefined, deleteKey),
      ),
    );
    for (const reply of deletes) {
      if (reply.status !== 204) {
        expect([reply.status, reply.json?.code]).toEqual([409, 'operation_in_progress']);
      }
    }
    expect(deletes.some((r) => r.status === 204)).toBe(true);
    expect(await audits('permission_set.deleted', id)).toBe(1);
  });

  it('without a key they behave as before', async () => {
    const id = await setWith();
    const body = { version: 1, name: newName() };
    expect((await send(world, 'PATCH', pathOf(id), world.owner, body, '')).status).toBe(200);
    expect((await send(world, 'PATCH', pathOf(id), world.owner, body, '')).status).toBe(409);
    const path = `${pathOf(id)}?version=2`;
    expect((await send(world, 'DELETE', path, world.owner, undefined, '')).status).toBe(204);
    expect((await send(world, 'DELETE', path, world.owner, undefined, '')).status).toBe(404);
  });
});
