import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSION_KEYS } from '@club/contracts';
import { canManageOperator } from '@club/domain';
import {
  AccessControlModule,
  NoPrincipalSource,
  PermissionService,
  RouteAccessError,
} from '../../src/auth/permissions/index.js';
import { TargetOperatorNotFoundError } from '../../src/auth/permissions/permission.service.js';
import { createApiApp } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseModule } from '../../src/db/database.module.js';
import { Controller, Get, Param } from '@nestjs/common';
import { Database, type Transaction } from '../../src/db/database.js';
import { Public, RequirePermission } from '../../src/auth/permissions/index.js';
import {
  HeaderPrincipalSource,
  barrierOf,
  hooks,
  PROBE_CONTRACT,
  ProbeController,
  op,
  probeModule,
  resolverCalls,
} from '../access-probe.module.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-16: the permission guard against a real database. Routes come from test/access-probe.module.ts;
 * the data is written as the superuser, and the application reads it as the application role.
 */

const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
let sandbox: Sandbox;
let admin: Client;
const apps: NestExpressApplication[] = [];

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  admin = await sandbox.superClient();
  await admin.query(`INSERT INTO organization (id, name) VALUES ($1, 'Club')`, [randomUUID()]);
  // A record whose own id is not its branch, for the resolver of type 'thing'.
  await admin.query('CREATE TABLE probe_things (id uuid PRIMARY KEY, branch_id uuid NOT NULL)');
  await admin.query(`GRANT SELECT ON probe_things TO ${sandbox.appRole}`);
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});
afterAll(async () => {
  await admin.end();
  await sandbox.destroy();
});

const config = () => loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() });

async function start(
  options: Partial<Parameters<typeof AccessControlModule.register>[0]> = {},
  probe = probeModule(),
) {
  const { logger } = captureLogger();
  const app = await createApiApp(config(), logger, [DatabaseModule.register(), probe], {
    principalSource: HeaderPrincipalSource,
    contract: PROBE_CONTRACT,
    ...options,
  });
  apps.push(app);
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer() as import('node:net').Server).address() as { port: number };
  started = app;
  return `http://127.0.0.1:${port.port}/api/v1`;
}

let started: NestExpressApplication;
const sessions = new Map<string, string>();
let n = 0;
async function branch(): Promise<string> {
  const id = randomUUID();
  await admin.query(`INSERT INTO branches (id, code, name) VALUES ($1, $2, 'B')`, [id, `BR${++n}`]);
  return id;
}
async function operator(status = 'active'): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO operators (id, username, display_name, password_hash, status, must_change_password)
     VALUES ($1, $2, 'Op', $3, $4, false)`,
    [id, `op${++n}_${id.slice(0, 6)}`, argon, status],
  );
  if (status === 'active') await session(id);
  return id;
}
/** A live session (sliding expiry in an hour, absolute in a day); the guard checks its row. */
async function session(operatorId: string, overrides: { expires?: string } = {}) {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
     VALUES ($1, $2, 'manager_web', $3, now() - interval '2 hours', now() - interval '1 hour', ${overrides.expires ?? "now() + interval '1 hour'"}, now() + interval '1 day')`,
    [id, operatorId, randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')],
  );
  sessions.set(operatorId, id);
  return id;
}
async function permissionSet(keys: string[]): Promise<string> {
  const id = randomUUID();
  await admin.query(`INSERT INTO permission_sets (id, name) VALUES ($1, $2)`, [id, `set${++n}`]);
  for (const key of keys) {
    await admin.query(`INSERT INTO permission_set_items VALUES ($1, $2)`, [id, key]);
  }
  return id;
}
async function assign(operatorId: string, setId: string, branchId: string | null): Promise<void> {
  await admin.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES ($1, $2, $3, $4)`,
    [randomUUID(), operatorId, setId, branchId],
  );
}
async function owner(): Promise<string> {
  const id = await operator();
  const { rows } = await admin.query(`SELECT id FROM permission_sets WHERE system_key = 'owner'`);
  await assign(id, (rows[0] as { id: string }).id, null);
  return id;
}

interface Answer {
  status: number;
  body: unknown;
  text: string;
  contentType: string | null;
}
async function call(
  base: string,
  path: string,
  who?: string,
  options: { method?: string; authVersion?: number } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (who !== undefined) {
    headers['x-test-operator'] = who;
    headers['x-test-session'] = sessions.get(who) ?? 'none';
  }
  if (options.authVersion !== undefined)
    headers['x-test-auth-version'] = String(options.authVersion);
  const res = await fetch(`${base}${path}`, { method: options.method ?? 'GET', headers });
  const text = await res.text();
  return {
    status: res.status,
    text,
    body: JSON.parse(text) as unknown,
    contentType: res.headers.get('content-type'),
  };
}

describe('start-up check', () => {
  @Controller('bad')
  class Unmarked {
    @Get('x')
    x() {
      return 1;
    }
  }
  @Controller('probe')
  class WrongMark {
    @Get('public')
    @RequirePermission('operators.view', 'organization')
    open() {
      return 1;
    }
    @Get('me')
    @Public()
    me() {
      return 1;
    }
  }
  @Controller('probe')
  class WrongScope {
    @Get('org')
    @RequirePermission('operators.view', 'branch-filtered', { list: true })
    org() {
      return 1;
    }
  }
  @Controller('probe')
  class NoResource {
    @Get('branches/:branchId')
    @RequirePermission('branches.view', 'branch-filtered', { list: true })
    read(@Param('branchId') id: string) {
      return id;
    }
  }

  @Controller('probe')
  class PartialCover {
    @Get('branches/:branchId/things/:thingId')
    @RequirePermission('branches.view', 'branch-filtered', {
      resources: [{ type: 'branch', param: 'branchId' }],
    })
    read(@Param('thingId') id: string) {
      return id;
    }
  }

  it('a route with neither a permission nor a public mark prevents start-up, listing the route', async () => {
    const error = await start({}, probeModule([ProbeController, Unmarked])).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RouteAccessError);
    const message = (error as Error).message;
    expect(message).toContain('GET /api/v1/bad/x (Unmarked.x)');
    expect(message).toContain('has no @RequirePermission');
    // The marked routes are not reported.
    expect(message).not.toContain('ProbeController.open');
  });

  it('a route that disagrees with the contract prevents start-up (public vs permission, key, scope)', async () => {
    for (const controller of [WrongMark, WrongScope]) {
      const error = await start({}, probeModule([controller])).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RouteAccessError);
      expect((error as Error).message).toContain('but the contract says');
    }
  });

  it('a route that the contract does not list prevents start-up', async () => {
    const error = await start({ contract: [] }, probeModule([ProbeController])).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toContain('is not an operation of the contract');
  });

  it('a record route that names no resource, or a resource without resolver, prevents start-up', async () => {
    const a = await start({}, probeModule([NoResource])).catch((e: unknown) => e);
    expect((a as Error).message).toContain('names no resource');
    const c = await start({}, probeModule([PartialCover])).catch((e: unknown) => e);
    expect((c as Error).message).toContain('that no resource declaration covers');
    const b = await start({}, probeModule([ProbeController], false)).catch((e: unknown) => e);
    expect((b as Error).message).toContain('needs a BranchResolver for "branch"');
  });

  it('a contract operation without a route prevents start-up only in strict mode', async () => {
    const extra = [...PROBE_CONTRACT, op('GET', '/later', { kind: 'public' })];
    await start({ contract: extra });
    const error = await start({ contract: extra, requireEveryOperation: true }).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toContain('is in the contract but has no route');
  });

  it('the real application starts with the real contract (health routes are public)', async () => {
    const { logger } = captureLogger();
    const app = await createApiApp(config(), logger, [DatabaseModule.register()]);
    apps.push(app);
    // The guard and the verifier come with the API itself, without being named here.
    expect(app.get(PermissionService).available).toBe(true);
  });
});

describe('guard', () => {
  let base: string;
  let b1: string;
  let b2: string;
  beforeAll(async () => {
    b1 = await branch();
    b2 = await branch();
  });

  it('public needs no sign-in; any-operator and permissions need one', async () => {
    base = await start();
    expect((await call(base, '/probe/public')).status).toBe(200);
    for (const path of ['/probe/me', '/probe/org', '/probe/list', `/probe/branches/${b1}`]) {
      const answer = await call(base, path);
      expect(answer.status).toBe(401);
      expect(answer.body).toMatchObject({ code: 'unauthenticated' });
    }
    expect((await call(base, '/probe/me', randomUUID())).status).toBe(401);
  });

  it('allowed, and denied when the key is missing (403)', async () => {
    base = await start();
    const viewer = await operator();
    await assign(viewer, await permissionSet(['operators.view']), null);
    expect((await call(base, '/probe/org', viewer)).status).toBe(200);
    expect((await call(base, '/probe/me', viewer)).status).toBe(200);
    const nobody = await operator();
    const denied = await call(base, '/probe/org', nobody);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'forbidden' });
    expect((await call(base, '/probe/list', nobody)).status).toBe(403);
    expect((await call(base, `/probe/branches/${b1}`, nobody)).status).toBe(403);
  });

  it('organization scope needs an all-branches assignment; a branch assignment is not enough', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['operators.view']), b1);
    expect((await call(base, '/probe/org', op1)).status).toBe(403);
  });

  it('a branch assignment reaches its own branch only; a record of another branch is 404', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), b1);
    const own = await call(base, `/probe/branches/${b1}`, op1);
    expect(own.status).toBe(200);
    expect(own.body).toEqual({ branchId: b1 });
    const other = await call(base, `/probe/branches/${b2}`, op1);
    expect(other.status).toBe(404);
  });

  it('another branch answers exactly like a record that does not exist (body, headers, work done)', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), b1);
    const run = async (id: string) => {
      resolverCalls.count = 0;
      const answer = await call(base, `/probe/branches/${id}`, op1);
      return { answer, resolverCalls: resolverCalls.count };
    };
    const other = await run(b2);
    const missing = await run(randomUUID());
    expect(other.answer.status).toBe(404);
    expect(other.answer.text).toBe(missing.answer.text);
    expect(other.answer.contentType).toBe(missing.answer.contentType);
    // The same work is done in both cases: one lookup, then the permission check in memory.
    expect(other.resolverCalls).toBe(1);
    expect(missing.resolverCalls).toBe(1);
    // A malformed id gets that answer as well.
    expect((await call(base, '/probe/branches/not-a-uuid', op1)).text).toBe(other.answer.text);
    // The body says nothing about the branch or the permission.
    expect(other.answer.text).not.toContain(b2);
    expect(other.answer.text).not.toContain('branches.view');
  });

  it('403 wins over 404: without the key anywhere, every id answers 403 and nothing is learned', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['operators.view']), b1);
    const existing = await call(base, `/probe/branches/${b2}`, op1);
    const missing = await call(base, `/probe/branches/${randomUUID()}`, op1);
    expect(existing.status).toBe(403);
    expect(existing.text).toBe(missing.text);
  });

  it('holding the key in another branch but not this one is 404 for a write as well', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), b1);
    await assign(op1, await permissionSet(['branches.manage']), b2);
    expect((await call(base, `/probe/branches/${b1}`, op1, { method: 'PATCH' })).status).toBe(404);
    expect((await call(base, `/probe/branches/${b2}`, op1, { method: 'PATCH' })).status).toBe(200);
  });

  it('an all-branches assignment reaches every branch, including one created later', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), null);
    expect((await call(base, `/probe/branches/${b1}`, op1)).status).toBe(200);
    expect((await call(base, `/probe/branches/${b2}`, op1)).status).toBe(200);
    expect((await call(base, `/probe/branches/${await branch()}`, op1)).status).toBe(200);
    expect((await call(base, '/probe/list', op1)).body).toEqual({ all: true });
  });

  it('lists are filtered to the permitted branches', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), b1);
    await assign(op1, await permissionSet(['branches.view', 'hosts.view']), b2);
    const body = (await call(base, '/probe/list', op1)).body as {
      all: boolean;
      branchIds: string[];
    };
    expect(body.all).toBe(false);
    expect([...body.branchIds].sort()).toEqual([b1, b2].sort());
  });

  it('the Owner holds every key everywhere, computed (the set has no items)', async () => {
    base = await start();
    const o = await owner();
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM permission_set_items i JOIN permission_sets s ON s.id = i.permission_set_id WHERE s.system_key = 'owner'`,
    );
    expect((rows[0] as { n: number }).n).toBe(0);
    for (const [path, method] of [
      ['/probe/org', 'GET'],
      ['/probe/list', 'GET'],
      [`/probe/branches/${b1}`, 'GET'],
      [`/probe/branches/${b2}`, 'PATCH'],
    ] as const) {
      expect((await call(base, path, o, { method })).status).toBe(200);
    }
    // A nonexistent record is still 404 for the Owner.
    expect((await call(base, `/probe/branches/${randomUUID()}`, o)).status).toBe(404);
  });

  it('a key that is not in the catalogue grants nothing, through the real service', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['bogus.key', 'operators.viewx', 'branches.view']), null);
    const snapshot = await started.get(PermissionService).load(op1);
    expect([...(snapshot?.grants.orgWide ?? [])]).toEqual(['branches.view']);
    expect((await call(base, '/probe/org', op1)).status).toBe(403);
    expect((await call(base, '/probe/list', op1)).status).toBe(200);
  });

  it('removing a permission takes effect on the next request, without a new login', async () => {
    base = await start();
    const op1 = await operator();
    const set = await permissionSet(['operators.view', 'branches.view']);
    await assign(op1, set, null);
    expect((await call(base, '/probe/org', op1)).status).toBe(200);
    expect((await call(base, `/probe/branches/${b1}`, op1)).status).toBe(200);

    await admin.query(
      `DELETE FROM permission_set_items WHERE permission_set_id = $1 AND permission_key = 'operators.view'`,
      [set],
    );
    expect((await call(base, '/probe/org', op1)).status).toBe(403);
    expect((await call(base, `/probe/branches/${b1}`, op1)).status).toBe(200);

    await admin.query(`INSERT INTO permission_set_items VALUES ($1, 'operators.view')`, [set]);
    expect((await call(base, '/probe/org', op1)).status).toBe(200);

    await admin.query(`DELETE FROM operator_assignments WHERE operator_id = $1`, [op1]);
    expect((await call(base, '/probe/org', op1)).status).toBe(403);
    expect((await call(base, '/probe/me', op1)).status).toBe(200);
  });

  it('moving an assignment to another branch takes effect at once', async () => {
    base = await start();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), b1);
    expect((await call(base, `/probe/branches/${b1}`, op1)).status).toBe(200);
    await admin.query(`UPDATE operator_assignments SET branch_id = $2 WHERE operator_id = $1`, [
      op1,
      b2,
    ]);
    expect((await call(base, `/probe/branches/${b1}`, op1)).status).toBe(404);
    expect((await call(base, `/probe/branches/${b2}`, op1)).status).toBe(200);
  });

  it('an Owner who is demoted loses everything at once', async () => {
    base = await start();
    const o = await owner();
    expect((await call(base, '/probe/org', o)).status).toBe(200);
    await admin.query(`DELETE FROM operator_assignments WHERE operator_id = $1`, [o]);
    expect((await call(base, '/probe/org', o)).status).toBe(403);
  });

  it('a disabled operator is signed out on the next request, whatever they hold', async () => {
    base = await start();
    const o = await owner();
    expect((await call(base, '/probe/me', o)).status).toBe(200);
    await admin.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [o]);
    for (const path of ['/probe/me', '/probe/org', `/probe/branches/${b1}`]) {
      expect((await call(base, path, o)).status).toBe(401);
    }
    await admin.query(`UPDATE operators SET status = 'active' WHERE id = $1`, [o]);
    // Re-enabling does not revive the old token: a database trigger raises auth_version when the status changes.
    const { rows } = await admin.query('SELECT auth_version FROM operators WHERE id = $1', [o]);
    const current = (rows[0] as { auth_version: number }).auth_version;
    expect(current).toBeGreaterThan(1);
    expect((await call(base, '/probe/org', o)).status).toBe(401);
    // Disabling also ended every session (trigger), so a new sign-in is needed as well.
    expect((await call(base, '/probe/org', o, { authVersion: current })).status).toBe(401);
    await session(o);
    expect((await call(base, '/probe/org', o, { authVersion: current })).status).toBe(200);
  });

  it('a token issued before the auth_version changed is refused', async () => {
    base = await start();
    const o = await owner();
    expect((await call(base, '/probe/org', o, { authVersion: 1 })).status).toBe(200);
    await admin.query(`UPDATE operators SET auth_version = 2 WHERE id = $1`, [o]);
    expect((await call(base, '/probe/org', o, { authVersion: 1 })).status).toBe(401);
    expect((await call(base, '/probe/org', o, { authVersion: 2 })).status).toBe(200);
  });

  it('PermissionService.load without a version still refuses a disabled or unknown operator', async () => {
    base = await start();
    const service = started.get(PermissionService);
    const o = await owner();
    expect(await service.load(o)).toBeDefined();
    expect(await service.has(o, 'operators.view', null)).toBe(true);
    await admin.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [o]);
    expect(await service.load(o)).toBeUndefined();
    expect(await service.has(o, 'operators.view', null)).toBe(false);
    expect(await service.branchesFor(o, 'branches.view')).toEqual({ all: false, branchIds: [] });
    expect(await service.load(randomUUID())).toBeUndefined();
  });

  it('loadFor needs an integer auth version and a real session id', async () => {
    base = await start();
    const service = started.get(PermissionService);
    const o = await owner();
    const principal = { operatorId: o, sessionId: sessions.get(o) as string, authVersion: 1 };
    expect(await service.loadFor(principal)).toBeDefined();
    for (const bad of [Number.NaN, 1.5, '1' as unknown as number, undefined as unknown as number]) {
      expect(await service.loadFor({ ...principal, authVersion: bad })).toBeUndefined();
    }
    expect(await service.loadFor({ ...principal, sessionId: 'not-a-uuid' })).toBeUndefined();
    expect(await service.loadFor({ ...principal, sessionId: randomUUID() })).toBeUndefined();
  });

  it('a revoked, expired or foreign session is refused even with a valid auth_version', async () => {
    base = await start();
    const o = await owner();
    expect((await call(base, '/probe/org', o)).status).toBe(200);
    // Another operator's live session does not carry this operator.
    const other = await operator();
    sessions.set(o, sessions.get(other) as string);
    expect((await call(base, '/probe/org', o)).status).toBe(401);
    // Expired (sliding expiry in the past).
    await session(o, { expires: "now() - interval '1 minute'" });
    expect((await call(base, '/probe/org', o)).status).toBe(401);
    // Live, then revoked.
    const live = await session(o);
    expect((await call(base, '/probe/org', o)).status).toBe(200);
    await admin.query(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1`,
      [live],
    );
    const answer = await call(base, '/probe/org', o);
    expect(answer.status).toBe(401);
    expect(answer.body).toMatchObject({ code: 'unauthenticated' });
  });

  describe('a password change that is due', () => {
    const versionOf = async (id: string) =>
      (
        (await admin.query('SELECT auth_version FROM operators WHERE id = $1', [id])).rows[0] as {
          auth_version: number;
        }
      ).auth_version;

    it('leaves only the allowed routes open and refuses the rest with password_change_required', async () => {
      base = await start();
      const o = await owner();
      await admin.query('UPDATE operators SET must_change_password = true WHERE id = $1', [o]);
      const authVersion = await versionOf(o);
      const as = (path: string) => call(base, path, o, { authVersion });
      expect((await as('/probe/me-pw')).status).toBe(200);
      for (const path of ['/probe/org', '/probe/me', '/probe/list', `/probe/branches/${b1}`]) {
        const answer = await as(path);
        expect(answer.status, path).toBe(403);
        expect(answer.body).toMatchObject({ code: 'password_change_required' });
      }
      // The check comes before the record lookup: a refused caller costs no lookup.
      resolverCalls.count = 0;
      await as(`/probe/branches/${b2}`);
      expect(resolverCalls.count).toBe(0);
      expect((await call(base, '/probe/public')).status).toBe(200);
      // Once the flag is cleared the operator is normal again.
      await admin.query('UPDATE operators SET must_change_password = false WHERE id = $1', [o]);
      expect((await call(base, '/probe/org', o, { authVersion: await versionOf(o) })).status).toBe(
        200,
      );
    });

    it('refuses everything once the temporary password has expired (temporary_password_expired)', async () => {
      base = await start();
      const o = await owner();
      await admin.query(
        `UPDATE operators SET must_change_password = true, must_change_by = now() + interval '1 hour' WHERE id = $1`,
        [o],
      );
      const authVersion = await versionOf(o);
      expect((await call(base, '/probe/me-pw', o, { authVersion })).status).toBe(200);
      await admin.query(
        `UPDATE operators SET must_change_by = now() - interval '1 second' WHERE id = $1`,
        [o],
      );
      for (const path of ['/probe/me-pw', '/probe/org', '/probe/me']) {
        const answer = await call(base, path, o, { authVersion });
        expect(answer.status, path).toBe(403);
        expect(answer.body).toMatchObject({ code: 'temporary_password_expired' });
      }
    });
  });

  it('an assignment of an archived branch grants nothing', async () => {
    base = await start();
    const b3 = await branch();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), b3);
    await assign(op1, await permissionSet(['branches.manage']), b1);
    expect((await call(base, `/probe/branches/${b3}`, op1)).status).toBe(200);
    await admin.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [b3]);
    // The view key is now held nowhere: 403 on the list and on the record.
    expect((await call(base, '/probe/list', op1)).status).toBe(403);
    expect((await call(base, `/probe/branches/${b3}`, op1)).status).toBe(403);
    // Another branch of the same operator still works.
    expect((await call(base, `/probe/branches/${b1}`, op1, { method: 'PATCH' })).status).toBe(200);
    const snapshot = await started.get(PermissionService).load(op1);
    expect(snapshot?.branchesFor('branches.view')).toEqual({ all: false, branchIds: [] });
  });

  describe('records with their own branch, several parameters, and client-named branches', () => {
    let thingIn1: string;
    let thingIn2: string;
    beforeAll(async () => {
      thingIn1 = randomUUID();
      thingIn2 = randomUUID();
      await admin.query('INSERT INTO probe_things VALUES ($1, $2), ($3, $4)', [
        thingIn1,
        b1,
        thingIn2,
        b2,
      ]);
    });

    it('uses the stored branch of the record, never one sent by the client', async () => {
      base = await start();
      const op1 = await operator();
      await assign(op1, await permissionSet(['branches.view']), b1);
      expect((await call(base, `/probe/things/${thingIn1}`, op1)).body).toEqual({ branchId: b1 });
      // The client claims the allowed branch for a record of a forbidden one: still 404.
      const claimed = await call(base, `/probe/things/${thingIn2}?branchId=${b1}`, op1);
      const plain = await call(base, `/probe/things/${thingIn2}`, op1);
      const missing = await call(base, `/probe/things/${randomUUID()}?branchId=${b1}`, op1);
      expect(claimed.status).toBe(404);
      expect(claimed.text).toBe(plain.text);
      expect(claimed.text).toBe(missing.text);
    });

    it('every record of a nested route must be in one branch the operator may use', async () => {
      base = await start();
      const both = await operator();
      await assign(both, await permissionSet(['branches.view']), null);
      // The child belongs to branch 2, the parent in the path is branch 1: not a pair.
      expect((await call(base, `/probe/branches/${b1}/things/${thingIn2}`, both)).status).toBe(404);
      expect((await call(base, `/probe/branches/${b1}/things/${thingIn1}`, both)).status).toBe(200);
      const only1 = await operator();
      await assign(only1, await permissionSet(['branches.view']), b1);
      expect((await call(base, `/probe/branches/${b1}/things/${thingIn2}`, only1)).status).toBe(
        404,
      );
      expect((await call(base, `/probe/branches/${b2}/things/${thingIn2}`, only1)).status).toBe(
        404,
      );
      expect((await call(base, `/probe/branches/${b1}/things/${thingIn1}`, only1)).status).toBe(
        200,
      );
    });

    it('a branch named in the query or body is authorised like a path record', async () => {
      base = await start();
      const op1 = await operator();
      await assign(op1, await permissionSet(['branches.view', 'branches.manage']), b1);
      expect((await call(base, `/probe/search?branchId=${b1}`, op1)).body).toEqual({
        branchId: b1,
      });
      expect((await call(base, '/probe/search', op1)).body).toEqual({ branchId: null });
      const forbidden = await call(base, `/probe/search?branchId=${b2}`, op1);
      const missing = await call(base, `/probe/search?branchId=${randomUUID()}`, op1);
      expect(forbidden.status).toBe(404);
      expect(forbidden.text).toBe(missing.text);
      expect((await call(base, '/probe/search?branchId=nope', op1)).text).toBe(forbidden.text);

      const post = async (body: unknown, who: string) => {
        const res = await fetch(`${base}/probe/create`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-test-operator': who,
            'x-test-session': sessions.get(who) as string,
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, text: await res.text() };
      };
      expect((await post({ branchId: b1 }, op1)).status).toBe(201);
      const denied = await post({ branchId: b2 }, op1);
      expect(denied.status).toBe(404);
      expect(denied.text).toBe((await post({ branchId: randomUUID() }, op1)).text);
      expect((await post({}, op1)).status).toBe(400);
      const nobody = await operator();
      expect((await post({ branchId: b1 }, nobody)).status).toBe(403);
    });
  });

  it('a permission removed between the guard and the write is refused by the re-check in the transaction', async () => {
    base = await start();
    const service = started.get(PermissionService);
    const database = started.get(Database);
    const op1 = await operator();
    const set = await permissionSet(['operators.view']);
    await assign(op1, set, null);
    const first = await service.load(op1);
    expect(first?.has('operators.view', null)).toBe(true);
    // ...time passes: another administrator removes the permission...
    await admin.query('DELETE FROM permission_set_items WHERE permission_set_id = $1', [set]);
    const inTx = await database.withTransaction({ isolation: 'serializable' }, (tx) =>
      service.loadIn(tx, op1),
    );
    expect(inTx?.has('operators.view', null)).toBe(false);
    // The snapshot taken earlier is stale by design: a write must not reuse it.
    expect(first?.has('operators.view', null)).toBe(true);
  });

  it('with the fail-closed principal source every protected route answers 401, headers or not', async () => {
    base = await start({ principalSource: NoPrincipalSource });
    const o = await owner();
    for (const path of ['/probe/me', '/probe/org', '/probe/list', `/probe/branches/${b1}`]) {
      expect((await call(base, path)).status, path).toBe(401);
      expect((await call(base, path, o)).status, path).toBe(401);
    }
    expect((await call(base, '/probe/public')).status).toBe(200);
  });

  it('tells the handler when the target branch is archived, and does not refuse by itself', async () => {
    base = await start();
    const b3 = await branch();
    const op1 = await operator();
    await assign(op1, await permissionSet(['branches.view']), null);
    expect((await call(base, `/probe/branch-status/${b3}`, op1)).body).toEqual({ archived: false });
    await admin.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [b3]);
    // An all-branches holder still reaches the archived branch; the handler must refuse writes.
    expect((await call(base, `/probe/branch-status/${b3}`, op1)).body).toEqual({ archived: true });
  });

  describe('operator management reads (target loader and write locks)', () => {
    const inTx = <T>(work: (tx: Transaction) => Promise<T>) =>
      started.get(Database).withTransaction({ isolation: 'read committed' }, work);

    it('a disabled Owner is loaded as an Owner, and a non-owner with every key cannot manage it', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const target = await owner();
      await admin.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [target]);
      const caller = await operator();
      await assign(caller, await permissionSet([...PERMISSION_KEYS]), null);
      const { snapshot, loaded } = await inTx(async (tx) => ({
        snapshot: await service.loadForUpdateIn(tx, caller),
        loaded: await service.loadTargetGrantsIn(tx, target),
      }));
      expect(loaded.status).toBe('disabled');
      expect(loaded.grants.isOwner).toBe(true);
      expect(snapshot?.isOwner).toBe(false);
      // The ordinary loader does not see a disabled operator at all; the target loader must.
      expect(await service.load(target)).toBeUndefined();
      expect(
        canManageOperator(snapshot!.grants, loaded.grants, {
          callerId: snapshot!.operatorId,
          targetId: loaded.operatorId,
        }),
      ).toBe(false);
    });

    it('includes assignments of archived branches, which the caller loader leaves out', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const b3 = await branch();
      const target = await operator();
      await assign(target, await permissionSet(['branches.manage']), b3);
      await admin.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [b3]);
      const loaded = await inTx((tx) => service.loadTargetGrantsIn(tx, target));
      expect(loaded.grants.byBranch.get(b3)?.has('branches.manage')).toBe(true);
      expect((await service.load(target))?.grants.byBranch.size).toBe(0);
      const caller = await operator();
      await assign(caller, await permissionSet(['branches.manage']), b1);
      const callerGrants = (await service.load(caller))!.grants;
      expect(
        canManageOperator(callerGrants, loaded.grants, { callerId: caller, targetId: target }),
      ).toBe(false);
    });

    it('a missing target is an error, never "no rights"', async () => {
      base = await start();
      const service = started.get(PermissionService);
      await expect(
        inTx((tx) => service.loadTargetGrantsIn(tx, randomUUID())),
      ).rejects.toBeInstanceOf(TargetOperatorNotFoundError);
    });

    it('locks the target row for the whole transaction', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const target = await operator();
      let state: string | undefined;
      await inTx(async (tx) => {
        await service.loadTargetGrantsIn(tx, target);
        const other = await sandbox.superClient();
        try {
          await other.query('BEGIN');
          state = await sqlStateOfFailure(
            other.query('SELECT id FROM operators WHERE id = $1 FOR UPDATE NOWAIT', [target]),
          );
        } finally {
          await other.end();
        }
      });
      expect(state).toBe('55P03');
    });

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const settled = (promise: Promise<unknown>) =>
      Promise.race([promise.then(() => true), sleep(400).then(() => false)]);

    it('a revoke that starts while the writer holds its checked snapshot waits until the writer ends', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const op1 = await operator();
      const set = await permissionSet(['operators.manage']);
      await assign(op1, set, null);
      const order: string[] = [];
      const revoker = await sandbox.superClient();
      let revoke: Promise<unknown> = Promise.resolve();
      try {
        await inTx(async (tx) => {
          const snapshot = await service.loadForUpdateIn(tx, op1);
          expect(snapshot?.has('operators.manage', null)).toBe(true);
          await revoker.query('BEGIN');
          revoke = revoker
            .query('SELECT id FROM operators WHERE id = $1 FOR UPDATE', [op1])
            .then(() => order.push('revoke got its lock'));
          // The writer is still running: the revoke must not have got through.
          expect(await settled(revoke)).toBe(false);
          order.push('writer wrote');
        });
        await revoke;
        await revoker.query('DELETE FROM operator_assignments WHERE operator_id = $1', [op1]);
        await revoker.query('COMMIT');
      } finally {
        await revoker.end();
      }
      expect(order).toEqual(['writer wrote', 'revoke got its lock']);
      expect(await service.has(op1, 'operators.manage', null)).toBe(false);
    });

    it('a writer that starts while a revoke holds the lock waits for it, then sees the permission gone', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const op1 = await operator();
      await assign(op1, await permissionSet(['operators.manage']), null);
      const revoker = await sandbox.superClient();
      const order: string[] = [];
      try {
        await revoker.query('BEGIN');
        await revoker.query('SELECT id FROM operators WHERE id = $1 FOR UPDATE', [op1]);
        await revoker.query('DELETE FROM operator_assignments WHERE operator_id = $1', [op1]);
        const writer = inTx((tx) => service.loadForUpdateIn(tx, op1)).then((snapshot) => {
          order.push('writer read');
          return snapshot;
        });
        expect(await settled(writer)).toBe(false);
        order.push('revoke committed');
        await revoker.query('COMMIT');
        const snapshot = await writer;
        expect(snapshot?.has('operators.manage', null)).toBe(false);
      } finally {
        await revoker.end();
      }
      expect(order).toEqual(['revoke committed', 'writer read']);
    });
  });

  describe('locks and stale reads (round 3)', () => {
    const inTx = <T>(
      work: (tx: Transaction) => Promise<T>,
      isolation: 'read committed' | 'repeatable read' = 'read committed',
    ) => started.get(Database).withTransaction({ isolation }, work);
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const settled = (promise: Promise<unknown>) =>
      Promise.race([promise.then(() => true), sleep(500).then(() => false)]);

    /** An editor that holds FOR UPDATE on a set and changes its items; `commit()` ends it. */
    async function editor(setId: string, change: (c: Client) => Promise<unknown>) {
      const c = await sandbox.superClient();
      await c.query('BEGIN');
      await c.query('SELECT id FROM permission_sets WHERE id = $1 FOR UPDATE', [setId]);
      await change(c);
      return {
        commit: async () => {
          await c.query('COMMIT');
          await c.end();
        },
      };
    }

    it('the write re-check does not see a key that an editor removed while it waited', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const op1 = await operator();
      const set = await permissionSet(['operators.manage', 'branches.view']);
      await assign(op1, set, null);
      const ed = await editor(set, (c) =>
        c.query(
          `DELETE FROM permission_set_items WHERE permission_set_id = $1 AND permission_key = 'operators.manage'`,
          [set],
        ),
      );
      const writer = inTx((tx) => service.loadForUpdateIn(tx, op1));
      expect(await settled(writer)).toBe(false);
      await ed.commit();
      const snapshot = await writer;
      expect(snapshot?.has('operators.manage', null)).toBe(false);
      expect(snapshot?.has('branches.view', null)).toBe(true);
    });

    it('the target loader waits for a set edit that widens the target, and sees the new keys', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const target = await operator();
      const set = await permissionSet(['branches.view']);
      await assign(target, set, null);
      const ed = await editor(set, (c) =>
        c.query(`INSERT INTO permission_set_items VALUES ($1, 'operators.manage')`, [set]),
      );
      const loading = inTx((tx) => service.loadTargetGrantsIn(tx, target));
      expect(await settled(loading)).toBe(false);
      await ed.commit();
      const loaded = await loading;
      expect(loaded.grants.orgWide.has('operators.manage')).toBe(true);
    });

    it('an assigner waits for a set edit and sees the widened set', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const set = await permissionSet(['branches.view']);
      const ed = await editor(set, (c) =>
        c.query(`INSERT INTO permission_set_items VALUES ($1, 'operators.manage')`, [set]),
      );
      const reading = inTx((tx) => service.loadSetsForGrantIn(tx, [set]));
      expect(await settled(reading)).toBe(false);
      await ed.commit();
      const [loaded] = await reading;
      expect([...(loaded?.keys ?? [])].sort()).toEqual(['branches.view', 'operators.manage']);
      // A set that does not exist is missing from the result, not an empty set.
      expect(await inTx((tx) => service.loadSetsForGrantIn(tx, [randomUUID()]))).toEqual([]);
    });

    it('the write loaders refuse a transaction that is not READ COMMITTED', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const o = await owner();
      for (const work of [
        (tx: Transaction): Promise<unknown> => service.loadForUpdateIn(tx, o),
        (tx: Transaction): Promise<unknown> => service.loadTargetGrantsIn(tx, o),
        (tx: Transaction): Promise<unknown> => service.loadSetsForGrantIn(tx, [randomUUID()]),
      ]) {
        await expect(inTx(work, 'repeatable read')).rejects.toThrow(/READ COMMITTED/);
      }
    });

    it('the same operator written as upper case, braces or without hyphens is the same row, and is self', async () => {
      base = await start();
      const service = started.get(PermissionService);
      const o = await owner();
      const other = await owner();
      const forms = [
        o.toUpperCase(),
        `{${o}}`,
        o.replaceAll('-', ''),
        `{${o.toUpperCase().replaceAll('-', '')}}`,
      ];
      for (const form of forms) {
        const { me, loaded, third } = await inTx(async (tx) => ({
          me: await service.loadForUpdateIn(tx, form),
          loaded: await service.loadTargetGrantsIn(tx, form),
          third: await service.loadTargetGrantsIn(tx, other),
        }));
        expect(loaded.operatorId).toBe(o);
        expect(me?.operatorId).toBe(o);
        // The caller wrote the target differently from how the caller is named: still self.
        expect(
          canManageOperator(me!.grants, loaded.grants, {
            callerId: o,
            targetId: loaded.operatorId,
          }),
        ).toBe(false);
        expect(
          canManageOperator(me!.grants, third.grants, {
            callerId: me!.operatorId,
            targetId: third.operatorId,
          }),
        ).toBe(true);
      }
    });

    it('two owners disabling each other deadlock, one is retried, and exactly one active Owner remains', async () => {
      base = await start();
      const a = await owner();
      const b = await owner();
      hooks.afterCaller = barrierOf(2);
      try {
        const [ra, rb] = await Promise.all([
          call(base, `/probe/disable/${b}`, a, { method: 'POST' }),
          call(base, `/probe/disable/${a}`, b, { method: 'POST' }),
        ]);
        // The winner disables the other; the loser, retried, finds itself disabled: 401, never 500.
        expect([ra.status, rb.status].sort()).toEqual([201, 401]);
      } finally {
        hooks.afterCaller = () => Promise.resolve();
      }
      const { rows } = await admin.query(
        `SELECT count(*)::int AS n FROM operators WHERE id = ANY($1) AND status = 'active'`,
        [[a, b]],
      );
      expect((rows[0] as { n: number }).n).toBe(1);
    });

    it('two editors of one set deadlock on the lock upgrade, are retried, and neither gets a 500', async () => {
      base = await start();
      const set = await permissionSet(['permission_sets.manage']);
      const e1 = await operator();
      const e2 = await operator();
      await assign(e1, set, null);
      await assign(e2, set, null);
      const before = (await admin.query('SELECT version FROM permission_sets WHERE id = $1', [set]))
        .rows[0] as { version: number };
      hooks.afterCaller = barrierOf(2);
      let statuses: number[];
      try {
        statuses = (
          await Promise.all([
            call(base, `/probe/edit-set/${set}`, e1, { method: 'POST' }),
            call(base, `/probe/edit-set/${set}`, e2, { method: 'POST' }),
          ])
        ).map((r) => r.status);
      } finally {
        hooks.afterCaller = () => Promise.resolve();
      }
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
      const after = (await admin.query('SELECT version FROM permission_sets WHERE id = $1', [set]))
        .rows[0] as { version: number };
      expect(after.version - before.version).toBe(statuses.filter((s) => s === 201).length);
      expect(statuses).toContain(201);
    });

    it('a missing target gives the same 404 as a record that cannot be seen', async () => {
      base = await start();
      const o = await owner();
      const missing = await call(base, `/probe/disable/${randomUUID()}`, o, { method: 'POST' });
      const unseen = await call(base, `/probe/branches/${randomUUID()}`, o);
      expect(missing.status).toBe(404);
      expect(missing.text).toBe(unseen.text);
    });
  });
});
