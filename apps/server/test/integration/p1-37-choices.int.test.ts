import { randomUUID } from 'node:crypto';
import {
  NAME_FORBIDDEN_CHARACTERS,
  OWNER_ONLY_PERMISSION_KEYS,
  PERMISSION_KEYS,
  type PermissionKey,
} from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordHasher } from '../../src/modules/auth/index.js';
import { QueueFullError } from '../../src/modules/auth/semaphore.js';
import { fieldProblem } from '../../src/setup/first-owner.js';
import { ApiHarness, PASSWORD, type ApiReply, type SignedIn } from './api-harness.js';

/** The server side of the P1-37 contract items (ADR 0020). */

const TEMPORARY = 'temporary passphrase 4821';
const NONE = {
  rename: false,
  reset: false,
  changeStatus: false,
  replaceAssignments: false,
  revokeSessions: false,
  unlockLogin: false,
};

let harness: ApiHarness;
let own: string;
let other: string;
let owner: SignedIn;

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  own = await harness.createBranch();
  other = await harness.createBranch();
  const first = await harness.createOperator();
  await harness.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id)
     SELECT uuidv7(), $1, id FROM permission_sets WHERE system_key = 'owner'`,
    [first.id],
  );
  owner = await harness.signIn(first);
});

afterAll(async () => {
  await harness?.close();
});

type Item = Record<string, unknown>;

const get = (path: string, as: SignedIn) => harness.request('GET', path, { token: as.token });

const send = (method: string, path: string, as: SignedIn, body?: unknown, key?: string) =>
  harness.request(method, path, {
    token: as.token,
    ...(body === undefined ? {} : { body }),
    // An empty header counts as none, on the operations where the key is optional.
    ...(key === undefined ? {} : { headers: { 'idempotency-key': key } }),
  });

const count = async (sql: string, values: unknown[] = []): Promise<number> =>
  (await harness.query(sql, values)).length;

const operatorBody = (patch: Item = {}) => ({
  username: `u${randomUUID().slice(0, 12)}`,
  displayName: 'Ana Cruz',
  temporaryPassword: TEMPORARY,
  ...patch,
});

async function assign(operatorId: string, setId: string, branchId: string | null = null) {
  await harness.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
     VALUES (uuidv7(), $1, $2, $3)`,
    [operatorId, setId, branchId],
  );
}

const setOf = async (id: string, as: SignedIn): Promise<Item> =>
  (await get(`/permission-sets/${id}`, as)).json as Item;

describe('time zones', () => {
  it('offers the current names, and PATCH accepts every one of them and no other', async () => {
    const reply = await get('/time-zones', owner);
    expect(reply.status).toBe(200);
    const zones = reply.json?.timeZones as string[];
    expect(zones).toEqual([...zones].sort());
    expect(zones).toEqual(expect.arrayContaining(['UTC', 'Asia/Manila', 'Asia/Kolkata']));
    for (const old of ['Asia/Calcutta', 'America/Coral_Harbour', 'America/Montreal']) {
      expect(zones).not.toContain(old);
    }

    let version = (await get('/organization', owner)).json?.version as number;
    const refused: string[] = [];
    for (const timeZone of zones) {
      const patched = await send('PATCH', '/organization', owner, { version, timeZone });
      if (patched.status !== 200) refused.push(timeZone);
      else version = patched.json?.version as number;
    }
    expect(refused).toEqual([]);

    for (const timeZone of ['Asia/Calcutta', 'America/Coral_Harbour', 'Etc/Zulu', 'asia/manila']) {
      const patched = await send('PATCH', '/organization', owner, { version, timeZone });
      expect([timeZone, patched.status]).toEqual([timeZone, 400]);
      expect(patched.json?.errors).toEqual([{ pointer: '/timeZone', code: 'invalid_value' }]);
    }
  }, 120_000);

  it('keeps a stored unlisted zone through other changes', async () => {
    await harness.query(`UPDATE organization SET time_zone = 'Asia/Calcutta'`);
    const version = (await get('/organization', owner)).json?.version;
    const reply = await send('PATCH', '/organization', owner, {
      version,
      timeZone: 'Asia/Calcutta',
      name: 'Renamed Club',
    });
    expect([reply.status, reply.json?.timeZone]).toEqual([200, 'Asia/Calcutta']);
  });

  it('refuses the same names in create-owner', () => {
    expect(fieldProblem.timeZone('Asia/Calcutta')).toBeDefined();
    expect(fieldProblem.timeZone('Asia/Kolkata')).toBeUndefined();
    expect(fieldProblem.displayName('Ana\u034fCruz')).toBeDefined();
    expect(fieldProblem.organizationName('Club\u2800')).toBeDefined();
  });
});

describe('callerAccess', () => {
  it('matches what the server then allows, for operators', async () => {
    const manager = await harness.signedInOperator({
      assignments: [{ permissions: ['operators.manage', 'operators.view', 'hosts.view'] }],
    });
    const weak = await harness.createOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: own }],
    });
    const strong = await harness.createOperator({
      assignments: [{ permissions: ['audit.view'], branchId: own }],
    });
    const listed = (await get('/operators?limit=200', manager)).json?.items as Item[];
    const access = (id: string) => listed.find((o) => o.id === id)?.callerAccess;

    expect(access(weak.id)).toEqual({
      rename: true,
      reset: true,
      changeStatus: true,
      replaceAssignments: true,
      revokeSessions: true,
      unlockLogin: false,
    });
    expect(access(strong.id)).toEqual(NONE);
    expect(access(owner.id)).toEqual(NONE);
    expect(access(manager.id)).toEqual({ ...NONE, rename: true, revokeSessions: true });
    expect(listed.every((o) => o.callerAccess !== undefined)).toBe(true);

    for (const [target, refused] of [
      [weak.id, false],
      [strong.id, true],
    ] as const) {
      const rename = await send('PATCH', `/operators/${target}`, manager, {
        version: 1,
        displayName: 'Renamed',
      });
      const revoke = await send('DELETE', `/operators/${target}/sessions`, manager);
      expect([rename.status === 403, revoke.status === 403]).toEqual([refused, refused]);
    }

    const byOwner = await get(`/operators/${weak.id}`, owner);
    expect((byOwner.json?.callerAccess as Item).unlockLogin).toBe(true);
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['operators.view'] }],
    });
    expect((await get(`/operators/${weak.id}`, viewer)).json?.callerAccess).toEqual(NONE);
  });

  it('matches the grant rule for sets and branches', async () => {
    const hostSet = await harness.createPermissionSet(['hosts.view']);
    const orgSet = await harness.createPermissionSet(['operators.view']);
    const archived = await harness.createBranch('archived');
    const manager = await harness.signedInOperator({
      assignments: [
        { permissions: ['operators.manage', 'operators.view'] },
        { permissions: ['hosts.view'], branchId: own },
      ],
    });
    const items = (await get('/permission-sets?limit=200', manager)).json?.items as Item[];
    const access = (id: string) => items.find((s) => s.id === id)?.callerAccess;
    expect(access(hostSet)).toEqual({ grantAllBranches: false, grantBranchIds: [own] });
    expect(access(orgSet)).toEqual({ grantAllBranches: true, grantBranchIds: [] });
    expect((await setOf(hostSet, manager)).callerAccess).toEqual(access(hostSet));

    const target = await harness.createOperator();
    let version = 1;
    for (const [assignment, status] of [
      [{ permissionSetId: hostSet }, 403],
      [{ permissionSetId: hostSet, branchId: other }, 403],
      [{ permissionSetId: hostSet, branchId: own }, 200],
    ] as const) {
      const reply = await send('PUT', `/operators/${target.id}/assignments`, manager, {
        version,
        assignments: [assignment],
      });
      expect(reply.status).toBe(status);
      if (reply.status === 200) version = reply.json?.version as number;
    }

    const byOwner = (await setOf(hostSet, owner)).callerAccess as Item;
    expect(byOwner.grantAllBranches).toBe(true);
    expect(byOwner.grantBranchIds).toEqual(expect.arrayContaining([own, other]));
    expect(byOwner.grantBranchIds).not.toContain(archived);

    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['operators.view'] }],
    });
    expect((await setOf(hostSet, viewer)).callerAccess).toEqual({
      grantAllBranches: false,
      grantBranchIds: [],
    });
  });

  it('is computed again for a replayed create, and never audited', async () => {
    const creator = await harness.signedInOperator({
      assignments: [{ permissions: ['operators.manage', 'operators.view'] }],
    });
    const key = randomUUID();
    const body = operatorBody();
    const first = await send('POST', '/operators', creator, body, key);
    expect([first.status, first.json?.mustChangeExpired]).toEqual([201, false]);
    expect((first.json?.callerAccess as Item).rename).toBe(true);

    const id = first.json?.id as string;
    await assign(id, await harness.createPermissionSet(['audit.view']));
    await harness.expireTemporaryPassword(id);
    const again = await send('POST', '/operators', creator, body, key);
    expect(again.status).toBe(201);
    expect(again.json?.callerAccess).toEqual(NONE);
    // The stored deadline is the one of the first response, which has not passed.
    expect(again.json?.mustChangeBy).toBe(first.json?.mustChangeBy);
    expect(again.json?.mustChangeExpired).toBe(false);
    expect(await count(`SELECT 1 FROM audit_log WHERE changes::text ILIKE '%callerAccess%'`)).toBe(
      0,
    );
  });
});

describe('mustChangeExpired', () => {
  it('follows the database clock and comes only with mustChangeBy', async () => {
    const key = randomUUID();
    const body = operatorBody();
    const created = await send('POST', '/operators', owner, body, key);
    const id = created.json?.id as string;
    expect(created.json?.mustChangeExpired).toBe(false);
    expect((await get(`/operators/${id}`, owner)).json?.mustChangeExpired).toBe(false);
    await harness.expireTemporaryPassword(id);
    expect((await get(`/operators/${id}`, owner)).json?.mustChangeExpired).toBe(true);
    const login = await harness.request('POST', '/auth/login', {
      body: { username: body.username, password: TEMPORARY },
    });
    expect(login.status).toBe(401);
    const none = (await get(`/operators/${owner.id}`, owner)).json as Item;
    expect(none).not.toHaveProperty('mustChangeBy');
    expect(none).not.toHaveProperty('mustChangeExpired');
  });
});

describe('names without invisible characters', () => {
  const ODD = [0xad, 0x34f, 0x200b, 0x200c, 0x200d, 0x2800, 0xfe0f, 0xfff9, 0x1d173, 0xe0100];

  it.each(ODD)('refuses U+%i everywhere a name is written', async (code) => {
    const name = `Ab${String.fromCodePoint(code)}cd`;
    expect(NAME_FORBIDDEN_CHARACTERS.test(name)).toBe(true);
    const target = await harness.createOperator();
    const set = await harness.createPermissionSet([]);
    const version = (await get('/organization', owner)).json?.version;
    const replies: ApiReply[] = [
      await send('POST', '/operators', owner, operatorBody({ displayName: name })),
      await send('PATCH', `/operators/${target.id}`, owner, { version: 1, displayName: name }),
      await send('POST', '/permission-sets', owner, { name, permissions: [] }),
      await send('PATCH', `/permission-sets/${set}`, owner, { version: 1, name }),
      await send('POST', '/branches', owner, { code: 'ODD', name }),
      await send('PATCH', `/branches/${own}`, owner, { version: 1, name }),
      await send('PATCH', '/organization', owner, { version, name }),
    ];
    for (const reply of replies) {
      expect([reply.status, reply.json?.code]).toEqual([400, 'validation_failed']);
    }
  });

  it('still signs in a device label that holds one, and cleans it', async () => {
    const operator = await harness.createOperator({
      assignments: [{ permissions: ['mobile.use'] }],
    });
    const reply = await harness.request('POST', '/auth/mobile/login', {
      body: { username: operator.username, password: PASSWORD, deviceLabel: 'My\u2800Phone' },
    });
    expect(reply.status).toBe(200);
    const [row] = await harness.query(
      'SELECT device_label FROM operator_sessions WHERE operator_id = $1',
      [operator.id],
    );
    expect(row?.device_label).toBe('MyPhone');
  });
});

describe('who has a permission set', () => {
  it('pages every holder exactly once, disabled ones and archived branches included', async () => {
    const set = await harness.createPermissionSet([]);
    const archived = await harness.createBranch('archived');
    const both = await harness.createOperator();
    await assign(both.id, set);
    await assign(both.id, set, own);
    const gone = await harness.createOperator();
    await assign(gone.id, set, archived);
    await harness.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [gone.id]);

    const seen: Item[] = [];
    let cursor: string | undefined;
    do {
      const query = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const reply = await get(`/permission-sets/${set}/operators?limit=1${query}`, owner);
      expect(reply.status).toBe(200);
      seen.push(...(reply.json?.items as Item[]));
      cursor = (reply.json?.page as { nextCursor?: string }).nextCursor;
    } while (cursor !== undefined);
    expect(seen.map((i) => [i.operatorId, i.status, i.allBranches, i.branchIds])).toEqual([
      [both.id, 'active', true, [own]],
      [gone.id, 'disabled', false, [archived]],
    ]);
  });

  it('answers 404 for an unknown set and 403 without operators.view', async () => {
    const unknown = await get(`/permission-sets/${randomUUID()}/operators`, owner);
    expect(unknown.status).toBe(404);
    const set = await harness.createPermissionSet([]);
    const editor = await harness.signedInOperator({
      assignments: [{ permissions: ['permission_sets.manage'] }],
    });
    expect((await get(`/permission-sets/${set}/operators`, editor)).status).toBe(403);
    expect((await get(`/permission-sets/${set}`, editor)).status).toBe(403);
  });

  it('shows the Owner set with every key but the owner-only ones', async () => {
    const [row] = await harness.query(`SELECT id FROM permission_sets WHERE system_key = 'owner'`);
    const shown = await setOf(row?.id as string, owner);
    expect(shown.permissions).toEqual(
      (PERMISSION_KEYS as readonly PermissionKey[]).filter(
        (key) => !(OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(key),
      ),
    );
  });
});

describe('operatorCount', () => {
  const listed = async (id: string, as: SignedIn) =>
    ((await get('/permission-sets?limit=200', as)).json?.items as Item[]).find((s) => s.id === id);

  it('counts each operator once, disabled ones and archived branches included', async () => {
    const set = await harness.createPermissionSet([]);
    const unused = await harness.createPermissionSet([]);
    const archived = await harness.createBranch('archived');
    const both = await harness.createOperator();
    await assign(both.id, set);
    await assign(both.id, set, own);
    const gone = await harness.createOperator();
    await assign(gone.id, set, archived);
    await harness.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [gone.id]);

    expect((await listed(set, owner))?.operatorCount).toBe(2);
    expect((await listed(unused, owner))?.operatorCount).toBe(0);
    expect((await setOf(set, owner)).operatorCount).toBe(2);
    const holders = await get(`/permission-sets/${set}/operators`, owner);
    expect(holders.json?.items).toHaveLength(2);
  });

  it('is absent without operators.view, and a replay follows the permission held then', async () => {
    const editor = await harness.signedInOperator({
      assignments: [{ permissions: ['permission_sets.manage'] }],
    });
    const body = { name: `n${randomUUID().slice(0, 8)}`, permissions: [] };
    const key = randomUUID();
    const without = await send('POST', '/permission-sets', editor, body, key);
    expect(without.status).toBe(201);
    expect(without.json).not.toHaveProperty('operatorCount');

    // Gain operators.view: the replay has the count. Lose it again: the replay has none.
    const viewSet = await harness.createPermissionSet(['operators.view']);
    await assign(editor.id, viewSet);
    const gained = await send('POST', '/permission-sets', editor, body, key);
    expect(gained.json?.operatorCount).toBe(0);
    const patch = { version: 1, name: `n${randomUUID().slice(0, 8)}` };
    const patchKey = randomUUID();
    const path = `/permission-sets/${without.json?.id as string}`;
    const edited = await send('PATCH', path, editor, patch, patchKey);
    expect(edited.json?.operatorCount).toBe(0);
    const [stored] = await harness.query(
      'SELECT response_body FROM idempotency_keys WHERE key = $1',
      [patchKey],
    );
    expect(stored?.response_body).not.toHaveProperty('operatorCount');
    expect((await send('PATCH', path, editor, patch, patchKey)).text).toBe(edited.text);

    await harness.query(
      'DELETE FROM operator_assignments WHERE operator_id = $1 AND permission_set_id = $2',
      [editor.id, viewSet],
    );
    const lost = await send('PATCH', path, editor, patch, patchKey);
    expect(lost.status).toBe(200);
    expect(lost.json).not.toHaveProperty('operatorCount');
  });
});

describe('rule-11 editing and deleting a set with a key', () => {
  const audits = (action: string, id: string) =>
    count('SELECT 1 FROM audit_log WHERE action = $1 AND entity_id = $2', [action, id]);

  it('changes and audits once, and answers the first response', async () => {
    const set = await harness.createPermissionSet([]);
    const key = randomUUID();
    const body = { version: 1, permissions: ['hosts.view'] };
    const first = await send('PATCH', `/permission-sets/${set}`, owner, body, key);
    await send('PATCH', `/permission-sets/${set}`, owner, { version: 2, name: 'Later' });
    const again = await send('PATCH', `/permission-sets/${set}`, owner, body, key);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.json).toEqual(first.json);
    expect(again.json?.version).toBe(2);
    expect(await audits('permission_set.updated', set)).toBe(2);

    const reused = await send('PATCH', `/permission-sets/${set}`, owner, { version: 3 }, key);
    expect([reused.status, reused.json?.code]).toEqual([422, 'idempotency_key_reused']);

    const deleteKey = randomUUID();
    const path = `/permission-sets/${set}?version=3`;
    expect((await send('DELETE', path, owner, undefined, deleteKey)).status).toBe(204);
    expect((await send('DELETE', path, owner, undefined, deleteKey)).status).toBe(204);
    expect(await audits('permission_set.deleted', set)).toBe(1);
    const otherRequest = await send(
      'DELETE',
      `/permission-sets/${set}?version=4`,
      owner,
      undefined,
      deleteKey,
    );
    expect(otherRequest.status).toBe(422);
    expect((await get(`/permission-sets/${set}`, owner)).status).toBe(404);
  });

  it('behaves as before without a key', async () => {
    const set = await harness.createPermissionSet([]);
    const body = { version: 1, name: `n${randomUUID().slice(0, 8)}` };
    expect((await send('PATCH', `/permission-sets/${set}`, owner, body, '')).status).toBe(200);
    expect((await send('PATCH', `/permission-sets/${set}`, owner, body, '')).status).toBe(409);
    const path = `/permission-sets/${set}?version=2`;
    expect((await send('DELETE', path, owner, undefined, '')).status).toBe(204);
    expect((await send('DELETE', path, owner, undefined, '')).status).toBe(404);
  });

  it('refuses a key that is not a UUID', async () => {
    const set = await harness.createPermissionSet([]);
    const reply = await send('DELETE', `/permission-sets/${set}?version=1`, owner, undefined, 'x');
    expect([reply.status, reply.json?.code]).toEqual([400, 'bad_request']);
  });
});

describe('full password hashing queue', () => {
  it('answers 429 with Retry-After, changes nothing, and the same key works afterwards', async () => {
    const hasher = harness.app.get(PasswordHasher);
    const target = await harness.createOperator();
    const calls = [
      { path: '/operators', body: operatorBody(), status: 201 },
      {
        path: `/operators/${target.id}/reset-password`,
        body: { version: 1, temporaryPassword: TEMPORARY },
        status: 200,
      },
    ];
    for (const { path, body, status } of calls) {
      const key = randomUUID();
      const snapshot = () =>
        harness.query('SELECT id, password_hash, version FROM operators ORDER BY id');
      const before = await snapshot();
      const spy = vi.spyOn(hasher, 'hash').mockRejectedValueOnce(new QueueFullError());
      const full = await send('POST', path, owner, body, key);
      spy.mockRestore();
      expect([full.status, full.json?.code]).toEqual([429, 'rate_limited']);
      expect(full.headers.get('retry-after')).toBe('1');
      expect(await snapshot()).toEqual(before);
      expect((await send('POST', path, owner, body, key)).status).toBe(status);
    }
  });
});
