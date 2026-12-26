// Test-only (see sample.module.ts). Controllers that exercise the permission guard.
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Patch,
  Post,
  type DynamicModule,
  type OnModuleInit,
  type Type,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Request } from 'express';
import { canManageOperator } from '@club/domain';
import type { PermissionKey } from '@club/contracts';
import { ProblemException } from '../src/common/errors/problem.js';
import {
  AnyOperator,
  BranchResolverRegistry,
  Caller,
  PermissionService,
  Public,
  RequirePermission,
  type AuthenticatedPrincipal,
  type CallerContext,
  type PrincipalSource,
} from '../src/auth/permissions/index.js';
import type { ContractOperation } from '../src/auth/permissions/contract-operations.js';
import { Database, queryableOf } from '../src/db/database.js';

/**
 * Header-based sign-in, standing in for the access-token step of P1-15. It lives in the test
 * folder only; `testOnly` makes the start-up check refuse it when NODE_ENV is production.
 */
export class HeaderPrincipalSource implements PrincipalSource {
  static readonly testOnly = true;
  principalOf(request: Request): Promise<AuthenticatedPrincipal | undefined> {
    const operatorId = request.header('x-test-operator');
    if (operatorId === undefined) return Promise.resolve(undefined);
    return Promise.resolve({
      operatorId,
      sessionId: request.header('x-test-session') ?? 'none',
      authVersion: Number(request.header('x-test-auth-version') ?? '1'),
    });
  }
}

export const resolverCalls = { count: 0 };

/** Test hook: lets two writers meet after taking their first locks, to force a lock cycle. */
export const hooks = { afterCaller: (): Promise<void> => Promise.resolve() };
export function barrierOf(parties: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return async () => {
    if (++arrived >= parties) open();
    await opened;
  };
}

const BRANCH = { type: 'branch', param: 'branchId' } as const;
const THING = { type: 'thing', param: 'thingId' } as const;

@Controller('probe')
export class ProbeController {
  @Get('public')
  @Public()
  open() {
    return { ok: true };
  }

  @Get('me')
  @AnyOperator()
  me(@Caller() caller: CallerContext) {
    return { operatorId: caller.principal.operatorId };
  }

  @Get('me-pw')
  @AnyOperator({ allowedWhilePasswordChange: true })
  mePw(@Caller() caller: CallerContext) {
    return { operatorId: caller.principal.operatorId };
  }

  @Get('org')
  @RequirePermission('operators.view', 'organization')
  org() {
    return { ok: true };
  }

  @Get('list')
  @RequirePermission('branches.view', 'branch-filtered', { list: true })
  list(@Caller() caller: CallerContext) {
    return caller.permissions.branchesFor('branches.view');
  }

  @Get('branches/:branchId')
  @RequirePermission('branches.view', 'branch-filtered', { resources: [BRANCH] })
  read(@Caller() caller: CallerContext) {
    return { branchId: caller.branchId };
  }

  @Patch('branches/:branchId')
  @RequirePermission('branches.manage', 'branch-filtered', { resources: [BRANCH] })
  change(@Caller() caller: CallerContext) {
    return { branchId: caller.branchId };
  }

  @Get('branch-status/:branchId')
  @RequirePermission('branches.view', 'branch-filtered', { resources: [BRANCH] })
  status(@Caller() caller: CallerContext) {
    return { archived: caller.branchArchived ?? false };
  }

  @Get('things/:thingId')
  @RequirePermission('branches.view', 'branch-filtered', { resources: [THING] })
  thing(@Caller() caller: CallerContext) {
    return { branchId: caller.branchId };
  }

  @Get('branches/:branchId/things/:thingId')
  @RequirePermission('branches.view', 'branch-filtered', { resources: [BRANCH, THING] })
  nested(@Caller() caller: CallerContext) {
    return { branchId: caller.branchId };
  }

  @Get('search')
  @RequirePermission('branches.view', 'branch-filtered', {
    branchFrom: { source: 'query', field: 'branchId', type: 'branch' },
  })
  search(@Caller() caller: CallerContext) {
    return { branchId: caller.branchId ?? null };
  }

  @Post('create')
  @RequirePermission('branches.manage', 'branch-filtered', {
    branchFrom: { source: 'body', field: 'branchId', type: 'branch', required: true },
  })
  create(@Caller() caller: CallerContext, @Body() body: unknown) {
    void body;
    return { branchId: caller.branchId };
  }
}

/**
 * A stand-in for the operator and permission-set management of P1-17 and P1-18: the lock order and
 * checks the README prescribes, so that tests can race them.
 */
@Controller('probe')
export class ManageController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
  ) {}

  @Post('disable/:targetId')
  @RequirePermission('operators.manage', 'organization')
  async disable(@Caller() caller: CallerContext, @Param('targetId') targetId: string) {
    await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const me = await this.permissions.loadForUpdateIn(tx, caller.principal.operatorId);
      if (me === undefined) throw new ProblemException(401, 'unauthenticated');
      await hooks.afterCaller();
      const target = await this.permissions.loadTargetGrantsIn(tx, targetId);
      const ids = { callerId: me.operatorId, targetId: target.operatorId };
      if (!canManageOperator(me.grants, target.grants, ids)) {
        throw new ProblemException(403, 'forbidden');
      }
      await tx.db.execute(
        sql`UPDATE operators SET status = 'disabled' WHERE id = ${target.operatorId}`,
      );
    });
    return { ok: true };
  }

  @Post('edit-set/:setId')
  @RequirePermission('permission_sets.manage', 'organization')
  async editSet(@Caller() caller: CallerContext, @Param('setId') setId: string) {
    await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const me = await this.permissions.loadForUpdateIn(tx, caller.principal.operatorId);
      if (me === undefined) throw new ProblemException(401, 'unauthenticated');
      await hooks.afterCaller();
      await tx.db.execute(sql`SELECT id FROM permission_sets WHERE id = ${setId} FOR UPDATE`);
      await tx.db.execute(
        sql`UPDATE permission_sets SET version = version + 1 WHERE id = ${setId}`,
      );
    });
    return { ok: true };
  }
}

type Access = ContractOperation['access'];
export const pub = (): Access => ({ kind: 'public' });
export const anyOp = (allowedWhilePasswordChange = false): Access => ({
  kind: 'any-operator',
  allowedWhilePasswordChange,
});
export const perm = (
  key: PermissionKey,
  scope: 'organization' | 'branch-filtered',
  allowedWhilePasswordChange = false,
): Access => ({ kind: 'permission', key, scope, allowedWhilePasswordChange });

export function op(method: string, path: string, access: Access): ContractOperation {
  return { method, path: `/api/v1${path}`, operationId: `${method} ${path}`, access };
}

/** The contract the probe routes should match. */
export const PROBE_CONTRACT: ContractOperation[] = [
  op('GET', '/health/live', pub()),
  op('GET', '/health/ready', pub()),
  op('GET', '/status', pub()),
  op('GET', '/probe/public', pub()),
  op('GET', '/probe/me', anyOp()),
  op('GET', '/probe/me-pw', anyOp(true)),
  op('GET', '/probe/org', perm('operators.view', 'organization')),
  op('GET', '/probe/list', perm('branches.view', 'branch-filtered')),
  op('GET', '/probe/branches/{}', perm('branches.view', 'branch-filtered')),
  op('PATCH', '/probe/branches/{}', perm('branches.manage', 'branch-filtered')),
  op('POST', '/probe/disable/{}', perm('operators.manage', 'organization')),
  op('POST', '/probe/edit-set/{}', perm('permission_sets.manage', 'organization')),
  op('GET', '/probe/branch-status/{}', perm('branches.view', 'branch-filtered')),
  op('GET', '/probe/things/{}', perm('branches.view', 'branch-filtered')),
  op('GET', '/probe/branches/{}/things/{}', perm('branches.view', 'branch-filtered')),
  op('GET', '/probe/search', perm('branches.view', 'branch-filtered')),
  op('POST', '/probe/create', perm('branches.manage', 'branch-filtered')),
];

@Injectable()
class BranchResolverRegistration implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(BranchResolverRegistry) private readonly registry: BranchResolverRegistry,
  ) {}

  onModuleInit(): void {
    const lookup = (sql: string) => async (id: string) => {
      resolverCalls.count++;
      const { rows } = await queryableOf(this.database).query(sql, [id]);
      const row = rows[0] as { branch_id: string; archived?: boolean } | undefined;
      if (row === undefined) return undefined;
      return row.archived === undefined
        ? row.branch_id
        : { branchId: row.branch_id, archived: row.archived };
    };
    this.registry.register('branch', {
      branchOf: lookup(
        "SELECT id AS branch_id, status = 'archived' AS archived FROM branches WHERE id = $1",
      ),
    });
    // `probe_things` is created by the integration test: a record whose own id is not its branch.
    this.registry.register('thing', {
      branchOf: lookup('SELECT branch_id FROM probe_things WHERE id = $1'),
    });
  }
}

@Module({})
class ProbeModule {}

export function probeModule(
  controllers: Type[] = [ProbeController, ManageController],
  withResolver = true,
): DynamicModule {
  return {
    module: ProbeModule,
    controllers,
    providers: withResolver ? [BranchResolverRegistration] : [],
  };
}
