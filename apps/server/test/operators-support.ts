// Test-only. Stand-ins for the parts of other tasks that P1-17 codes against (audit, idempotency,
// authentication). They write to the real tables, so the database's own CHECKs and triggers are
// the ones that are tested. Replace with the real services when P1-11, 12 and 15 are merged.
import { createHmac, randomBytes } from 'node:crypto';
import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import { ProblemException } from '../src/common/errors/problem.js';
import type { Database, Transaction } from '../src/db/index.js';
import type {
  AuditActionDefinition,
  AuditEntry,
  IdempotencyPort,
  OperatorsAudit,
} from '../src/modules/operators/index.js';

export class TestAudit implements OperatorsAudit {
  readonly definitions = new Map<string, AuditActionDefinition>();

  register(...definitions: readonly AuditActionDefinition[]): void {
    for (const d of definitions) this.definitions.set(d.action, d);
  }

  /** Keeps only listed fields, like the real service, and inserts into the real table. */
  async record(tx: Transaction, entry: AuditEntry): Promise<void> {
    const definition = this.definitions.get(entry.action);
    if (definition === undefined) throw new Error(`audit action ${entry.action} is not registered`);
    const changes: Record<string, unknown> = {};
    for (const field of Object.keys(definition.fields)) {
      const change = entry.changes?.[field];
      if (change !== undefined) changes[field] = change;
    }
    await tx.db.execute(
      sql`INSERT INTO audit_log (id, actor_type, actor_id, action, entity_type, entity_id, branch_id,
                                 app, changes, reason, occurred_at)
          VALUES (uuidv7(), ${entry.actor.type}, ${entry.actor.id}::uuid, ${entry.action},
                  ${entry.entity.type}, ${entry.entity.id}::uuid, ${entry.branchId ?? null}::uuid,
                  ${entry.app}, ${JSON.stringify(changes)}::jsonb, ${entry.reason ?? null}, now())`,
    );
  }
}

const KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    typeof x === 'object' && x !== null && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );

/** The contract of `IdempotencyPort`, in the shape of P1-12: keyed digest, scope, same transaction. */
export class TestIdempotency implements IdempotencyPort {
  readonly hmacKey = randomBytes(32);
  constructor(private readonly database: () => Database) {}

  parseKey(header: unknown): string {
    if (header === undefined || header === '') {
      throw new ProblemException(400, 'idempotency_key_missing', 'Idempotency-Key is required.');
    }
    if (typeof header !== 'string' || !KEY.test(header)) {
      throw new ProblemException(400, 'bad_request', 'Idempotency-Key must be a lower-case UUID.');
    }
    return header;
  }

  run: IdempotencyPort['run'] = async (call, operation) => {
    const scope = `operator:${call.actorId}:${call.method}:${call.path}`;
    const hash = createHmac('sha256', this.hmacKey)
      .update(`${call.method}\n${call.path}\n${canonical(call.request)}`)
      .digest('hex');
    return this.database().withTransaction({ isolation: 'read committed' }, async (tx) => {
      await tx.db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`idem:${scope}\u001f${call.key}`}, 0))`,
      );
      const found = await tx.db.execute<{
        request_hash: string;
        response_status: number;
        response_body: { operatorId: string };
      }>(
        sql`SELECT request_hash, response_status, response_body FROM idempotency_keys
            WHERE scope = ${scope} AND key = ${call.key}`,
      );
      const stored = found.rows[0];
      if (stored !== undefined) {
        if (stored.request_hash !== hash) {
          throw new ProblemException(
            422,
            'idempotency_key_reused',
            'Key used with another request.',
          );
        }
        return { status: stored.response_status, body: stored.response_body, replayed: true };
      }
      const result = await operation(tx);
      await tx.db.execute(
        sql`INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body)
            VALUES (${scope}, ${call.key}, ${hash}, ${result.status}, ${JSON.stringify(result.body)}::jsonb)`,
      );
      return { ...result, replayed: false };
    });
  };
}

/** Authentication stand-in (P1-15): the header names the caller. No header, no principal: 401. */
@Module({})
export class TestAuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply((req: Request, _res: Response, next: NextFunction) => {
        const id = req.headers['x-test-operator'];
        if (typeof id === 'string') {
          const app =
            req.headers['x-test-app'] === 'manager_mobile' ? 'manager_mobile' : 'manager_web';
          (req as unknown as Record<string, unknown>).principal = {
            operatorId: id,
            sessionId: '00000000-0000-4000-8000-000000000000',
            app,
          };
        }
        next();
      })
      .forRoutes('*');
  }
}
