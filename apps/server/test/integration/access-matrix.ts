import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import { isOrganizationLevel } from '@club/domain';
import { expect } from 'vitest';
import { PLANNED_OPERATIONS } from '../../src/auth/permissions/planned-operations.js';
import type { ApiHarness, ApiReply, SignedIn } from './api-harness.js';

/**
 * Runs every operation of the contract as signed out, denied and wrong-branch. The list comes from
 * the generated OpenAPI document, read here on its own (not through the server's reader), so a new
 * operation is tested without anyone editing a list, or reported as a problem.
 *
 * Expected answers (ADR 0007, 0017; 06 section 1): no sign-in 401; the key not held 403; an
 * organization operation with the key for one branch only 403; a branch-filtered operation on
 * another branch 404, and its lists leave the other branch out. Each permission operation also has
 * an `allowed` control, without which a route that answers 404 to everyone would pass. A GET must
 * answer 2xx there. A write is sent an empty body, so its control only shows that the guard let the
 * request through, not that the operation works.
 */

export interface Operation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly isPublic: boolean;
  /** For a PC only (`x-device`): no operator token may pass. */
  readonly isDevice?: boolean;
  /** Set when the operation needs a permission. */
  readonly permission?: { readonly key: PermissionKey; readonly scope: string };
  readonly allowedWhilePasswordChange: boolean;
  readonly queryParams: readonly string[];
}

interface OpenApi {
  readonly paths: Record<string, Record<string, Record<string, unknown>>>;
  readonly components: { readonly parameters: Record<string, { name: string; in: string }> };
}

export function contractOperations(): Operation[] {
  const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
  const document = JSON.parse(readFileSync(file, 'utf8')) as OpenApi;
  return Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
      // No route yet; planned-operations.ts says why and who removes the line.
      .filter(([, op]) => !PLANNED_OPERATIONS.has(op.operationId as string))
      .map(([method, op]) => {
        const parameters = ((op.parameters ?? []) as Record<string, string>[]).map((p) =>
          p.$ref === undefined ? p : document.components.parameters[p.$ref.split('/').pop() ?? ''],
        );
        const key = op['x-required-permission'] as PermissionKey | undefined;
        return {
          operationId: op.operationId as string,
          method: method.toUpperCase(),
          path,
          isPublic: op['x-public'] === true,
          isDevice: op['x-device'] === true,
          ...(key === undefined
            ? {}
            : { permission: { key, scope: op['x-permission-scope'] as string } }),
          allowedWhilePasswordChange: op['x-allowed-while-password-change'] === true,
          queryParams: parameters.filter((p) => p?.in === 'query').map((p) => p?.name as string),
        };
      }),
  );
}

/** Two branches, each with something a branch-filtered list shows. */
export interface World {
  readonly harness: ApiHarness;
  readonly own: string;
  readonly other: string;
  /** A live device token of a PC of `own`. */
  readonly deviceToken: string;
}

export async function createWorld(harness: ApiHarness): Promise<World> {
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  const own = await harness.createBranch();
  const other = await harness.createBranch();
  for (const branch of [own, other]) {
    await harness.query(
      `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, branch_id, app, occurred_at)
       VALUES (uuidv7(), 'system', 'branch.updated', 'branch', $1, $1, 'server', now())`,
      [branch],
    );
  }
  return { harness, own, other, deviceToken: await createDeviceToken(harness, own) };
}

/** A PC added and signed in as the client does it: hello, then a token. */
async function createDeviceToken(harness: ApiHarness, branch: string): Promise<string> {
  const setupKey = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(Buffer.from(setupKey, 'base64url')).digest('hex');
  await harness.query(
    `INSERT INTO setup_keys (id, branch_id, slot, key_hash, key_id)
     VALUES (uuidv7(), $1, 2, $2, substr(encode(sha256(decode($2, 'hex')), 'hex'), 1, 16))`,
    [branch, hash],
  );
  const pc = { setupKey, macAddress: '02:aa:aa:aa:aa:aa', clientVersion: '1.0.0' };
  await harness.request('POST', '/devices/hello', { body: pc });
  const reply = await harness.request('POST', '/devices/token', {
    body: { ...pc, bootId: randomUUID() },
  });
  if (reply.status !== 200) throw new Error(`no device token: ${reply.status} ${reply.text}`);
  return reply.json?.accessToken as string;
}

/**
 * ADR 0027: members belong to the club, so for these the permission held in any branch reaches every
 * member, and there is no "other branch is 404 or left out". Written out here on its own: an
 * operation is added only by a decision of the human. Creating a member is not one of them.
 */
const ANY_BRANCH: ReadonlySet<string> = new Set([
  'listCustomers',
  'getCustomer',
  'updateCustomer',
  'resetCustomerPassword',
  'disableCustomer',
  'enableCustomer',
]);
/** Creates that name their branch in the body: the field that names it. */
const BODY_BRANCH: Readonly<Record<string, string>> = { createCustomer: 'homeBranchId' };

export async function createMember({ harness }: World, branch: string): Promise<string> {
  const [row] = await harness.query(
    `INSERT INTO customers (id, home_branch_id, kind, username, display_name, password_hash, consent_at)
     VALUES (uuidv7(), $1, 'member', 'm' || substr(md5(random()::text), 1, 12), 'Member',
             '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$aGFzaGhhc2g', now())
     RETURNING id`,
    [branch],
  );
  return row?.id as string;
}

/** A real record for each path parameter, in the given branch when records of it have one. */
const FIXTURES: Record<string, (world: World, branch: string) => Promise<string>> = {
  branchId: (_world, branch) => Promise.resolve(branch),
  operatorId: async ({ harness }) => (await harness.createOperator()).id,
  permissionSetId: ({ harness }) => harness.createPermissionSet([]),
  sessionId: () => Promise.resolve(randomUUID()),
  customerId: createMember,
  hostGroupId: async ({ harness }, branch) => {
    const [row] = await harness.query(
      `INSERT INTO host_groups (id, branch_id, name)
       VALUES (uuidv7(), $1, 'g' || substr(md5(random()::text), 1, 12)) RETURNING id`,
      [branch],
    );
    return row?.id as string;
  },
  stationId: async ({ harness }, branch) => {
    const [row] = await harness.query(
      `INSERT INTO stations (id, branch_id, number, name)
       SELECT uuidv7(), $1, coalesce(max(number), 0) + 1, 'Seat' FROM stations WHERE branch_id = $1
       RETURNING id`,
      [branch],
    );
    return row?.id as string;
  },
  playSessionId: async ({ harness }, branch) => {
    const [row] = await harness.query(
      `WITH st AS (
         INSERT INTO stations (id, branch_id, number, name)
         SELECT uuidv7(), $1, coalesce(max(number), 0) + 1, 'Seat' FROM stations
         WHERE branch_id = $1 RETURNING id
       ), c AS (
         INSERT INTO customers (id, home_branch_id, kind, display_name)
         VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id
       )
       INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       SELECT uuidv7(), $1, st.id, c.id, 'pc', uuidv7() FROM st, c RETURNING id`,
      [branch],
    );
    return row?.id as string;
  },
  layoutId: async ({ harness }, branch) => {
    const [row] = await harness.query(
      `INSERT INTO layouts (id, branch_id, name)
       VALUES (uuidv7(), $1, 'l' || substr(md5(random()::text), 1, 12)) RETURNING id`,
      [branch],
    );
    return row?.id as string;
  },
  deviceId: async ({ harness }, branch) => {
    const mac = `02:${randomBytes(5).toString('hex').match(/../g)?.join(':')}`;
    const [row] = await harness.query(
      'INSERT INTO devices (id, branch_id, mac_address) VALUES (uuidv7(), $1, $2) RETURNING id',
      [branch, mac],
    );
    return row?.id as string;
  },
  // Revoked, so that the fixtures never fill the two live places of a branch.
  setupCodeId: async ({ harness }, branch) => {
    const hash = randomBytes(32).toString('hex');
    const [row] = await harness.query(
      `INSERT INTO setup_keys (id, branch_id, slot, key_hash, key_id, revoked_at)
       VALUES (uuidv7(), $1, 1, $2, substr(encode(sha256(decode($2, 'hex')), 'hex'), 1, 16), now())
       RETURNING id`,
      [branch, hash],
    );
    return row?.id as string;
  },
};
/** Path parameters whose record belongs to a branch. */
const BRANCH_PARAMS = new Set([
  'branchId',
  'setupCodeId',
  'deviceId',
  'hostGroupId',
  'stationId',
  'layoutId',
  'playSessionId',
]);

const paramsOf = (path: string): string[] =>
  [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string);

async function send(
  world: World,
  op: Operation,
  options: { as?: SignedIn; branch?: string; query?: string } = {},
): Promise<ApiReply> {
  let path = op.path;
  for (const name of paramsOf(op.path)) {
    const fixture = FIXTURES[name];
    if (fixture === undefined) throw new Error(`no fixture for {${name}}`);
    path = path.replace(`{${name}}`, await fixture(world, options.branch ?? world.own));
  }
  return world.harness.request(op.method, `${path}${options.query ?? ''}`, {
    ...(options.as === undefined ? {} : { token: options.as.token }),
    // Empty on purpose: a request the guard lets through by mistake fails validation, changes
    // nothing and still does not look like a refusal.
    ...(['GET', 'DELETE'].includes(op.method) ? {} : { body: bodyOf(world, op, options.branch) }),
  });
}

function bodyOf(world: World, op: Operation, branch?: string): Record<string, string> {
  const field = BODY_BRANCH[op.operationId];
  return field === undefined ? {} : { [field]: branch ?? world.own };
}

function refused(reply: ApiReply, status: number, code: string): void {
  expect({ status: reply.status, code: reply.json?.code }).toEqual({ status, code });
}

/** Not refused, not hidden and not broken. */
function letThrough(reply: ApiReply): void {
  expect([401, 403, 404]).not.toContain(reply.status);
  expect(reply.status).toBeLessThan(500);
}

export interface AccessCase {
  readonly name: string;
  readonly run: (world: World) => Promise<void>;
}

const everyKey = PERMISSION_KEYS as readonly PermissionKey[];
const branchKeys = everyKey.filter((key) => !isOrganizationLevel(key));

/** The PC of the world, sending its token where an operator would send theirs. */
const deviceCaller = (world: World): SignedIn => ({
  id: '',
  username: '',
  token: world.deviceToken,
});

function casesFor(op: Operation): AccessCase[] {
  const named = (check: string, run: AccessCase['run']): AccessCase => ({
    name: `${op.operationId}: ${check}`,
    run,
  });
  const signedOut = named('signed out is 401', async (world) => {
    expect((await send(world, op)).status).toBe(401);
  });
  if (op.isDevice === true) {
    return [
      signedOut,
      named('a device token is let through', async (world) => {
        letThrough(await send(world, op, { as: deviceCaller(world) }));
      }),
      named('an operator with every key is 401', async (world) => {
        const as = await world.harness.signedInOperator({
          assignments: [{ permissions: everyKey }],
        });
        expect((await send(world, op, { as })).status).toBe(401);
      }),
    ];
  }
  const cases = [
    signedOut,
    named('a device token is 401', async (world) => {
      expect((await send(world, op, { as: deviceCaller(world) })).status).toBe(401);
    }),
    named(
      op.allowedWhilePasswordChange
        ? 'stays open while a password change is due'
        : 'is 403 while a password change is due',
      async (world) => {
        const as = await world.harness.signedInOperator({
          mustChangePassword: true,
          assignments: [{ permissions: everyKey }],
        });
        const reply = await send(world, op, { as });
        if (op.allowedWhilePasswordChange) letThrough(reply);
        else refused(reply, 403, 'password_change_required');
      },
    ),
  ];
  if (op.permission === undefined) return cases;
  const { key, scope } = op.permission;

  cases.push(
    named(`every key except ${key} is 403`, async (world) => {
      const as = await world.harness.signedInOperator({
        assignments: [{ permissions: everyKey.filter((k) => k !== key) }],
      });
      refused(await send(world, op, { as }), 403, 'forbidden');
    }),
  );

  const filtered = scope === 'branch-filtered';
  // The key in one branch, and every other branch key in the other one, so that a check of the
  // wrong key lets the request through there.
  const holder = (world: World) =>
    world.harness.signedInOperator({
      assignments: filtered
        ? [
            { permissions: [key], branchId: world.own },
            { permissions: branchKeys.filter((k) => k !== key), branchId: world.other },
          ]
        : [{ permissions: [key] }],
    });

  cases.push(
    named(`${key} is allowed`, async (world) => {
      const reply = await send(world, op, { as: await holder(world) });
      letThrough(reply);
      if (op.method === 'GET') expect(reply.status).toBeLessThan(300);
    }),
  );

  if (!filtered) {
    cases.push(
      named(`wrong branch: ${key} held for one branch only is 403`, async (world) => {
        const as = await world.harness.signedInOperator({
          assignments: [{ permissions: [key], branchId: world.own }],
        });
        refused(await send(world, op, { as }), 403, 'forbidden');
      }),
    );
    return cases;
  }
  if (ANY_BRANCH.has(op.operationId)) {
    cases.push(
      named('staff of another branch are allowed (ADR 0027)', async (world) => {
        // A member of the other branch, reached by the holder of the key in one branch only.
        const as = await holder(world);
        const theirs = await createMember(world, world.other);
        // A list is searched for this member, so that it does not matter how many there are.
        const [row] = await world.harness.query('SELECT username FROM customers WHERE id = $1', [
          theirs,
        ]);
        const search = op.queryParams.includes('q') ? `?q=${row?.username as string}` : '';
        const path = `${op.path.replace('{customerId}', theirs)}${search}`;
        const reply = await world.harness.request(op.method, path, {
          token: as.token,
          ...(op.method === 'GET' ? {} : { body: {} }),
        });
        letThrough(reply);
        if (op.method === 'GET') expect(reply.text).toContain(theirs);
      }),
    );
  } else if (BODY_BRANCH[op.operationId] !== undefined) {
    cases.push(
      named('wrong branch: creating in another branch is 404', async (world) => {
        const as = await holder(world);
        expect((await send(world, op, { as, branch: world.other })).status).toBe(404);
      }),
    );
  } else if (paramsOf(op.path).some((p) => BRANCH_PARAMS.has(p))) {
    cases.push(
      named('wrong branch: the record of another branch is 404', async (world) => {
        const as = await holder(world);
        expect((await send(world, op, { as, branch: world.other })).status).toBe(404);
      }),
    );
  } else {
    if (op.queryParams.includes('branchId')) {
      cases.push(
        named('wrong branch: filtering on another branch is 404', async (world) => {
          const as = await holder(world);
          const reply = await send(world, op, { as, query: `?branchId=${world.other}` });
          expect(reply.status).toBe(404);
        }),
      );
    }
    cases.push(
      named('wrong branch: the list leaves other branches out', async (world) => {
        const reply = await send(world, op, { as: await holder(world) });
        expect(reply.status).toBe(200);
        expect(reply.text).toContain(world.own);
        expect(reply.text).not.toContain(world.other);
      }),
    );
  }
  return cases;
}

/** Why the matrix cannot test an operation, or undefined when it can. */
function problemWith(op: Operation): string | undefined {
  if (op.isPublic) return 'is public: list it in `notChecked` with the reason';
  const unknown = paramsOf(op.path).filter((p) => !(p in FIXTURES));
  if (unknown.length > 0) return `has no fixture for {${unknown.join('}, {')}}`;
  if (op.permission?.scope !== 'branch-filtered') return undefined;
  if (ANY_BRANCH.has(op.operationId) || op.operationId in BODY_BRANCH) return undefined;
  const params = paramsOf(op.path);
  if (params.some((p) => !BRANCH_PARAMS.has(p))) {
    return 'has a branch-filtered record whose fixture does not place it in a branch';
  }
  return op.method !== 'GET' && params.length === 0
    ? 'is a branch-filtered write whose branch the matrix cannot set'
    : undefined;
}

/**
 * The test cases for all operations, and the operations (or `notChecked` entries) that are wrong.
 * `problems` must be empty: an operation is either covered or listed with a reason.
 */
export function planAccessCases(
  operations: readonly Operation[],
  notChecked: Readonly<Record<string, string>>,
): { cases: AccessCase[]; problems: string[] } {
  const cases: AccessCase[] = [];
  const problems: string[] = [];
  const byId = new Map(operations.map((op) => [op.operationId, op]));
  for (const [id, reason] of Object.entries(notChecked)) {
    const op = byId.get(id);
    if (op === undefined) problems.push(`${id}: listed in notChecked but not in the contract`);
    else if (!op.isPublic) problems.push(`${id}: listed in notChecked but is not public`);
    if (reason.trim() === '') problems.push(`${id}: listed in notChecked without a reason`);
  }
  for (const op of operations) {
    if (op.operationId in notChecked) continue;
    const problem = problemWith(op);
    if (problem === undefined) cases.push(...casesFor(op));
    else problems.push(`${op.operationId}: ${problem}`);
  }
  return { cases, problems };
}
