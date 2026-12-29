// Test-only. A stand-in for a feature service: it changes a table and audits the change in one
// transaction, the way every later service must. Not part of the build.
import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject, Injectable, Module, type DynamicModule } from '@nestjs/common';
import { Public } from '../src/auth/permissions/index.js';
import { sql } from 'drizzle-orm';
import { Database } from '../src/db/index.js';
import { auditRepository } from '../src/db/audit-repository.js';
import {
  AuditContexts,
  AuditService,
  type AuditContext,
  type AuditEntryInput,
} from '../src/modules/audit/index.js';

export const PROBE_ACTION = 'branch.created';

export interface ProbeOptions {
  /** Throw after the audit entry was written, so the whole transaction must roll back. */
  readonly failAfter?: boolean;
  readonly branchId?: string | null;
  /** What to hand to the audit service, over the registered allow-list. */
  readonly changes?: AuditEntryInput['changes'];
  readonly reason?: string | null;
  readonly entry?: Partial<AuditEntryInput>;
  /** Defaults to a verified operator of the manager web app. */
  readonly context?: AuditContext;
  /** Catch the error of `record` and carry on, as a careless service might. */
  readonly swallowAuditErrors?: boolean;
}

@Injectable()
export class ProbeService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    this.audit.registry.register({
      action: PROBE_ACTION,
      entityType: 'branch',
      fields: {
        code: { type: 'string', maxLength: 16 },
        name: { type: 'string', maxLength: 100 },
        status: { type: 'enum', values: ['active', 'archived'] },
        credentialChanged: { type: 'boolean' },
      },
    });
  }

  /** Inserts a branch and its audit entry in one transaction. Returns the branch id. */
  async createBranch(code: string, options: ProbeOptions = {}): Promise<string> {
    const id = randomUUID();
    await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      await tx.db.execute(
        sql`INSERT INTO branches (id, code, name) VALUES (${id}, ${code}, 'Branch')`,
      );
      let context = options.context;
      if (context === undefined) {
        // audit_log.device_id refers to devices: the PC of the entry must exist.
        const deviceId = randomUUID();
        const mac = `02${deviceId.replaceAll('-', '').slice(0, 10)}`;
        await tx.db.execute(
          sql`INSERT INTO devices (id, branch_id, mac_address) VALUES (${deviceId}, ${id}, ${mac})`,
        );
        context = AuditContexts.forPrincipal({
          actorType: 'operator',
          actorId: randomUUID(),
          app: 'manager_web',
          deviceId,
        });
      }
      const record = this.audit.record(tx, context, {
        action: PROBE_ACTION,
        entity: { type: 'branch', id },
        branchId: options.branchId === undefined ? id : options.branchId,
        reason: options.reason ?? 'opening a new club',
        changes: options.changes ?? { code: { new: code }, status: { new: 'active' } },
        ...options.entry,
      });
      if (options.swallowAuditErrors === true) await record.catch(() => undefined);
      else await record;
      if (options.failAfter === true) throw new Error('the business change failed afterwards');
    });
    return id;
  }
}

/** A secret in `changes` that the CHECK refuses: the database error must not leak it. */
export const LEAK_SECRET = 'Zq9-leak-canary-7731';

@Controller('test-only/audit')
class ProbeController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(ProbeService) private readonly probe: ProbeService,
  ) {}

  /** A request whose reason holds a secret: the answer must be a clear 422. */
  @Get('secret-reason')
  @Public()
  async secretReason(): Promise<never> {
    await this.probe.createBranch(`R${Date.now().toString(36).toUpperCase().slice(-8)}`, {
      reason: 'my password is hunter2',
    });
    throw new Error('unreachable');
  }

  @Get('db-failure')
  @Public()
  async dbFailure(): Promise<never> {
    await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      // Skips the service on purpose, so that the constraint is the one that fires.
      await auditRepository.insert(tx, {
        id: randomUUID(),
        actorType: 'system',
        actorId: null,
        action: 'probe.leak',
        entityType: 'probe',
        entityId: randomUUID(),
        branchId: null,
        app: 'server',
        deviceId: null,
        changes: { password: LEAK_SECRET },
        reason: null,
        occurredAt: new Date(),
      });
    });
    throw new Error('unreachable');
  }
}

@Module({})
export class ProbeModule {
  /** `audit` is the same dynamic module the application imports, so that both share one instance. */
  static with(audit: DynamicModule): DynamicModule {
    return {
      module: ProbeModule,
      imports: [audit],
      controllers: [ProbeController],
      providers: [ProbeService],
      exports: [ProbeService],
    };
  }
}
