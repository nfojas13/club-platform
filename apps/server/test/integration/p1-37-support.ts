import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { ApiHarness, type ApiReply, type SignedIn, type HarnessOptions } from './api-harness.js';

/** Set-up shared by the P1-37 contract acceptance tests (07-phase-1-tasks.md, ADR 0020). */

export type Item = Record<string, unknown>;

export const TEMPORARY = 'temporary passphrase 4821';

export interface World {
  readonly harness: ApiHarness;
  /** Branch A and branch B, active; and one archived. */
  readonly a: string;
  readonly b: string;
  readonly archived: string;
  readonly ownerSetId: string;
  readonly owner: SignedIn;
}

export async function createWorld(options: HarnessOptions = {}): Promise<World> {
  const harness = await ApiHarness.start(options);
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  const a = await harness.createBranch();
  const b = await harness.createBranch();
  const archived = await harness.createBranch('archived');
  const [row] = await harness.query(`SELECT id FROM permission_sets WHERE system_key = 'owner'`);
  const ownerSetId = row?.id as string;
  const first = await harness.createOperator();
  await assign(harness, first.id, ownerSetId);
  return { harness, a, b, archived, ownerSetId, owner: await harness.signIn(first) };
}

export async function assign(
  harness: ApiHarness,
  operatorId: string,
  setId: string,
  branchId: string | null = null,
): Promise<void> {
  await harness.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
     VALUES (uuidv7(), $1, $2, $3)`,
    [operatorId, setId, branchId],
  );
}

/** `key` left out: a fresh key (from the harness). Empty string: no key. */
export function send(
  world: World,
  method: string,
  path: string,
  as: SignedIn,
  body?: unknown,
  key?: string,
): Promise<ApiReply> {
  return world.harness.request(method, path, {
    token: as.token,
    ...(body === undefined ? {} : { body }),
    ...(key === undefined ? {} : { headers: { 'idempotency-key': key } }),
  });
}

export const get = (world: World, path: string, as: SignedIn) =>
  world.harness.request('GET', path, { token: as.token });

/** Every item of a paged list, following the cursors. */
export async function allPages(
  world: World,
  path: string,
  as: SignedIn,
  limit: number,
): Promise<Item[]> {
  const items: Item[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const next = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
    const reply = await get(world, `${path}?limit=${limit}${next}`, as);
    expect(reply.status, reply.text).toBe(200);
    items.push(...(reply.json?.items as Item[]));
    cursor = (reply.json?.page as { nextCursor?: string }).nextCursor;
    if (++pages > 1000) throw new Error('the cursor never ends');
  } while (cursor !== undefined);
  return items;
}

export const newOperatorBody = (patch: Item = {}) => ({
  username: `u${randomUUID().slice(0, 12)}`,
  displayName: 'Ana Cruz',
  temporaryPassword: TEMPORARY,
  ...patch,
});

export const newName = () => `n${randomUUID().slice(0, 12)}`;

export async function versionOf(
  world: World,
  table: 'operators' | 'permission_sets' | 'branches' | 'organization',
  id?: string,
): Promise<number> {
  const [row] = await world.harness.query(
    `SELECT version FROM ${table}${id === undefined ? '' : ' WHERE id = $1'}`,
    id === undefined ? [] : [id],
  );
  return row?.version as number;
}
