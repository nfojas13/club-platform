import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Controller, Get, Module, Param } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadContractOperations } from '../../src/auth/permissions/contract-operations.js';
import { AnyOperator } from '../../src/auth/permissions/index.js';
import { PLANNED_OPERATIONS } from '../../src/auth/permissions/planned-operations.js';
import { contractOperations, createWorld, planAccessCases, type World } from './access-matrix.js';
import { ApiHarness, PASSWORD } from './api-harness.js';

/** The harness itself (P1-32): each helper does what it says. */

/** A route that forgot its permission check: any signed-in operator gets the record. */
@Controller('test-only')
class UnguardedController {
  @Get('branches/:branchId')
  @AnyOperator()
  read(@Param('branchId') id: string) {
    return { id };
  }
}
@Module({ controllers: [UnguardedController] })
class UnguardedModule {}

const DAY = 86_400_000;
let world: World;
let h: ApiHarness;

beforeAll(async () => {
  h = await ApiHarness.start({
    extraModules: [UnguardedModule],
    contract: [
      ...loadContractOperations(),
      {
        method: 'GET',
        path: '/api/v1/test-only/branches/{}',
        operationId: 'unguarded',
        access: { kind: 'any-operator', allowedWhilePasswordChange: false },
      },
    ],
  });
  world = await createWorld(h);
});

afterAll(async () => {
  await h?.close();
});

const me = (token: string) => h.request('GET', '/auth/me', { token });

describe('database isolation', () => {
  it('gives every harness a database of its own', async () => {
    const operator = await h.createOperator();
    const second = await ApiHarness.start();
    try {
      expect(second.sandbox.database).not.toBe(h.sandbox.database);
      const reply = await second.request('POST', '/auth/login', {
        body: { username: operator.username, password: PASSWORD },
      });
      expect(reply.status).toBe(401);
      expect(await second.query('SELECT 1 FROM operators')).toEqual([]);
    } finally {
      await second.close();
    }
  });
});

describe('controllable clock', () => {
  afterEach(() => {
    h.clock.set(new Date());
  });

  it('expires an access token when the clock is advanced', async () => {
    const operator = await h.signedInOperator();
    expect((await me(operator.token)).status).toBe(200);
    h.clock.advance(16 * 60_000);
    expect((await me(operator.token)).status).toBe(401);
  });

  it('stamps audit entries with the test time', async () => {
    h.clock.set(new Date('2031-03-05T01:02:03Z'));
    const operator = await h.signedInOperator();
    const rows = await h.query(
      `SELECT occurred_at FROM audit_log WHERE action = 'operator.login_succeeded' AND actor_id = $1`,
      [operator.id],
    );
    expect(rows).toEqual([{ occurred_at: new Date('2031-03-05T01:02:03Z') }]);
  });

  it('expires a session in database time by ageing its rows', async () => {
    const operator = await h.signedInOperator();
    await h.ageSessions(operator.id, 6 * DAY);
    expect((await me(operator.token)).status).toBe(200);
    await h.ageSessions(operator.id, 2 * DAY);
    expect((await me(operator.token)).status).toBe(401);
  });

  it('expires a temporary password', async () => {
    const operator = await h.signedInOperator({ mustChangePassword: true });
    await h.expireTemporaryPassword(operator.id);
    expect((await me(operator.token)).json?.code).toBe('temporary_password_expired');
  });
});

describe('operators with chosen permissions and branches', () => {
  it('holds exactly the chosen keys, for one branch or for all', async () => {
    const operator = await h.signedInOperator({
      assignments: [
        { permissions: ['branches.view'], branchId: world.own },
        { permissions: ['operators.view'] },
      ],
    });
    expect((await h.request('GET', '/operators', operator)).status).toBe(200);
    expect((await h.request('GET', '/organization', operator)).status).toBe(403);
    expect((await h.request('GET', `/branches/${world.own}`, operator)).status).toBe(200);
    expect((await h.request('GET', `/branches/${world.other}`, operator)).status).toBe(404);
  });
});

describe('the access matrix', () => {
  const base = {
    operationId: 'unguarded',
    method: 'GET',
    path: '/test-only/branches/{branchId}',
    isPublic: false,
    allowedWhilePasswordChange: false,
    queryParams: [],
  };

  it('catches a route with a missing permission check: denied and wrong branch fail', async () => {
    const { cases, problems } = planAccessCases(
      [{ ...base, permission: { key: 'branches.view', scope: 'branch-filtered' } }],
      {},
    );
    expect(problems).toEqual([]);
    const failed: string[] = [];
    for (const test of cases) await test.run(world).catch(() => failed.push(test.name));
    expect(failed).toEqual([
      'unguarded: every key except branches.view is 403',
      'unguarded: wrong branch: the record of another branch is 404',
    ]);
  });

  it('fails an operation that is neither covered nor listed with a reason', () => {
    const operations = [
      { ...base, operationId: 'open', isPublic: true },
      { ...base, operationId: 'newParam', path: '/hosts/{hostId}' },
    ];
    expect(planAccessCases(operations, {}).problems).toEqual([
      'open: is public: list it in `notChecked` with the reason',
      'newParam: has no fixture for {hostId}',
    ]);
    expect(
      planAccessCases(operations, { open: ' ', newParam: 'later', gone: 'x' }).problems,
    ).toEqual([
      'open: listed in notChecked without a reason',
      'newParam: listed in notChecked but is not public',
      'gone: listed in notChecked but not in the contract',
    ]);
  });

  it('does not let a protected operation be skipped through notChecked', () => {
    const operation = {
      ...base,
      permission: { key: 'branches.view' as const, scope: 'branch-filtered' },
    };
    expect(planAccessCases([operation], { unguarded: 'skip it' }).problems).toEqual([
      'unguarded: listed in notChecked but is not public',
    ]);
  });

  it('reads every operation of the contract', () => {
    expect(contractOperations()).toHaveLength(loadContractOperations().length);
    // Only the planned operations are left out of the document.
    const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
    const { paths } = JSON.parse(readFileSync(file, 'utf8')) as {
      paths: Record<string, Record<string, { operationId: string }>>;
    };
    const all = Object.values(paths).flatMap((item) => Object.values(item));
    expect(contractOperations().length + PLANNED_OPERATIONS.size).toBe(all.length);
  });
});
