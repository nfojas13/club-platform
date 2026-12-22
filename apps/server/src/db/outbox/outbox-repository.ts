import { and, desc, eq, sql } from 'drizzle-orm';
import { Inject, Injectable } from '@nestjs/common';
import { Database, type Transaction } from '../database.js';
import { outboxDeliveries, outboxEvents } from '../schema/index.js';

/** An event as it is stored. `payload` is a JSON object; the caller has validated it. */
export interface StoredOutboxEvent {
  readonly id: string;
  readonly type: string;
  readonly schemaVersion: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: Date;
}

/** A delivery that this worker holds the lease of. `attempts` counts this one. */
export interface ClaimedDelivery {
  readonly event: StoredOutboxEvent;
  readonly consumer: string;
  readonly attempts: number;
  readonly leaseToken: string;
}

export interface ClaimOptions {
  readonly consumer: string;
  readonly batchSize: number;
  readonly leaseMs: number;
  /** Deliveries that have had this many tries are not claimed again; see `failExhausted`. */
  readonly maxAttempts: number;
  /** A fresh random UUID: it identifies this claim, so that only its holder can finish it. */
  readonly leaseToken: string;
}

/** Deliveries that are due for one consumer. */
export interface PendingLag {
  readonly consumer: string;
  readonly pending: number;
  readonly oldestAgeMs: number;
}

export interface FailedDelivery {
  readonly eventId: string;
  readonly consumer: string;
  readonly eventType: string;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly failedAt: Date;
}

type ClaimRow = {
  event_id: string;
  attempts: number;
};

/**
 * The outbox tables (ADR 0006). Time is the database's own clock, so that workers on several
 * machines agree on when a lease ends. Nothing here knows what an event means.
 */
@Injectable()
export class OutboxRepository {
  constructor(@Inject(Database) private readonly database: Database) {}

  /**
   * Stores the event and one pending delivery per consumer, in the caller's transaction: if the
   * transaction rolls back, nothing remains. The event id must be unique (UUIDv7).
   */
  async insertEvent(
    tx: Transaction,
    event: StoredOutboxEvent,
    consumers: readonly string[],
  ): Promise<void> {
    await tx.db.insert(outboxEvents).values({
      id: event.id,
      type: event.type,
      schemaVersion: event.schemaVersion,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      payload: event.payload,
      occurredAt: event.occurredAt,
    });
    if (consumers.length > 0) {
      await tx.db
        .insert(outboxDeliveries)
        .values(consumers.map((consumer) => ({ eventId: event.id, consumer })));
    }
  }

  /**
   * Takes the due deliveries of one consumer: pending, not waiting for a retry time, and not under
   * a live lease. `FOR UPDATE SKIP LOCKED` lets two workers claim different rows at once, and the
   * lease keeps the claim after this short transaction commits. A lease that ran out (the worker
   * died) makes the row due again. Deliveries that ran out of tries are first moved to failed.
   */
  async claim(options: ClaimOptions): Promise<ClaimedDelivery[]> {
    const { consumer, batchSize, leaseMs, maxAttempts, leaseToken } = options;
    return this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      await tx.db.execute(sql`
        UPDATE outbox_deliveries
        SET status = 'failed', failed_at = now(), lease_token = NULL, leased_until = NULL,
            last_error = 'LeaseExpired'
        WHERE consumer = ${consumer} AND status = 'pending' AND leased_until <= now()
          AND attempts >= ${maxAttempts}`);
      const claimed = await tx.db.execute<ClaimRow>(sql`
        WITH due AS (
          SELECT event_id FROM outbox_deliveries
          WHERE consumer = ${consumer} AND status = 'pending' AND next_attempt_at <= now()
            AND (leased_until IS NULL OR leased_until <= now()) AND attempts < ${maxAttempts}
          ORDER BY next_attempt_at, event_id
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED)
        UPDATE outbox_deliveries d
        SET attempts = d.attempts + 1, lease_token = ${leaseToken}::uuid,
            leased_until = now() + make_interval(secs => ${leaseMs / 1000})
        FROM due
        WHERE d.consumer = ${consumer} AND d.event_id = due.event_id
        RETURNING d.event_id, d.attempts`);
      if (claimed.rows.length === 0) return [];
      const attemptsOf = new Map(claimed.rows.map((row) => [row.event_id, row.attempts]));
      const events = await tx.db
        .select()
        .from(outboxEvents)
        .where(
          sql`${outboxEvents.id} IN (${sql.join(
            claimed.rows.map((row) => sql`${row.event_id}::uuid`),
            sql`, `,
          )})`,
        );
      return events.map((row) => ({
        event: {
          id: row.id,
          type: row.type,
          schemaVersion: row.schemaVersion,
          aggregateType: row.aggregateType,
          aggregateId: row.aggregateId,
          payload: row.payload as Record<string, unknown>,
          occurredAt: row.occurredAt,
        },
        consumer,
        attempts: attemptsOf.get(row.id) ?? 0,
        leaseToken,
      }));
    });
  }

  /** True when this lease was still current and the delivery is now marked delivered. */
  async markDelivered(delivery: ClaimedDelivery): Promise<boolean> {
    return this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const result = await tx.db.execute(sql`
        UPDATE outbox_deliveries
        SET status = 'delivered', delivered_at = now(), lease_token = NULL, leased_until = NULL,
            last_error = NULL
        WHERE event_id = ${delivery.event.id}::uuid AND consumer = ${delivery.consumer}
          AND status = 'pending' AND lease_token = ${delivery.leaseToken}::uuid`);
      return result.rowCount === 1;
    });
  }

  /**
   * Ends the attempt with a failure: the delivery is tried again after `retryInMs`, or, when
   * `retryInMs` is null, stops in the failed state. `reason` is stored as it is, so the caller
   * passes a sanitised text (see outbox/error-summary.ts). False when the lease was lost.
   */
  async markFailed(
    delivery: ClaimedDelivery,
    reason: string,
    retryInMs: number | null,
  ): Promise<boolean> {
    return this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const terminal = retryInMs === null;
      const result = await tx.db.execute(sql`
        UPDATE outbox_deliveries
        SET lease_token = NULL, leased_until = NULL, last_error = ${reason},
            status = ${terminal ? 'failed' : 'pending'},
            failed_at = ${terminal ? sql`now()` : sql`NULL`},
            next_attempt_at = ${terminal ? sql`next_attempt_at` : sql`now() + make_interval(secs => ${(retryInMs ?? 0) / 1000})`}
        WHERE event_id = ${delivery.event.id}::uuid AND consumer = ${delivery.consumer}
          AND status = 'pending' AND lease_token = ${delivery.leaseToken}::uuid`);
      return result.rowCount === 1;
    });
  }

  /** Failed deliveries, newest first, for a person to look at. No payload: it may hold personal data. */
  async listFailed(options: { consumer?: string; limit: number }): Promise<FailedDelivery[]> {
    return this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => {
        const rows = await tx.db
          .select({
            eventId: outboxDeliveries.eventId,
            consumer: outboxDeliveries.consumer,
            eventType: outboxEvents.type,
            attempts: outboxDeliveries.attempts,
            lastError: outboxDeliveries.lastError,
            failedAt: outboxDeliveries.failedAt,
          })
          .from(outboxDeliveries)
          .innerJoin(outboxEvents, eq(outboxEvents.id, outboxDeliveries.eventId))
          .where(
            and(
              eq(outboxDeliveries.status, 'failed'),
              options.consumer === undefined
                ? undefined
                : eq(outboxDeliveries.consumer, options.consumer),
            ),
          )
          .orderBy(desc(outboxDeliveries.failedAt), outboxDeliveries.eventId)
          .limit(options.limit);
        return rows.map((row) => ({ ...row, failedAt: row.failedAt as Date }));
      },
    );
  }

  /**
   * Puts one failed delivery back to pending with a fresh set of tries, due now. False when it is
   * not failed (it is then left alone). `last_error` stays until the next result.
   */
  async retryFailed(selector: { eventId: string; consumer: string }): Promise<boolean> {
    return this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const result = await tx.db.execute(sql`
        UPDATE outbox_deliveries
        SET status = 'pending', attempts = 0, failed_at = NULL, next_attempt_at = now(),
            lease_token = NULL, leased_until = NULL
        WHERE event_id = ${selector.eventId}::uuid AND consumer = ${selector.consumer}
          AND status = 'failed'`);
      return result.rowCount === 1;
    });
  }

  /** Like `retryFailed` for the oldest `limit` failed deliveries of one consumer; returns how many. */
  async retryFailedOfConsumer(consumer: string, limit: number): Promise<number> {
    return this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const result = await tx.db.execute(sql`
        UPDATE outbox_deliveries d
        SET status = 'pending', attempts = 0, failed_at = NULL, next_attempt_at = now(),
            lease_token = NULL, leased_until = NULL
        WHERE d.consumer = ${consumer} AND d.status = 'failed' AND d.event_id IN (
          SELECT event_id FROM outbox_deliveries
          WHERE consumer = ${consumer} AND status = 'failed'
          ORDER BY failed_at, event_id LIMIT ${limit} FOR UPDATE SKIP LOCKED)`);
      return result.rowCount ?? 0;
    });
  }

  /**
   * Per consumer: how many deliveries are due (and not leased to a worker) and how long the oldest has
   * been due. No payload. Feeds the lag alert.
   */
  async pendingLag(): Promise<PendingLag[]> {
    const result = await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      tx.db.execute(sql`
        SELECT consumer, count(*)::int AS pending,
               (extract(epoch FROM (now() - min(next_attempt_at))) * 1000)::float8 AS oldest_age_ms
        FROM outbox_deliveries
        WHERE status = 'pending' AND next_attempt_at <= now()
          AND (leased_until IS NULL OR leased_until <= now())
        GROUP BY consumer
        ORDER BY consumer`),
    );
    return (result.rows as { consumer: string; pending: number; oldest_age_ms: number }[]).map(
      (r) => ({ consumer: r.consumer, pending: r.pending, oldestAgeMs: Number(r.oldest_age_ms) }),
    );
  }

  /**
   * One batch of purge_outbox_2: deletes up to `batchLimit` delivered deliveries older than
   * `retentionDays` (database floor: 7) and the events they leave empty, and events that never had a
   * delivery once they are older than `emptyEventRetentionDays` (database floor: 30). Never a pending or
   * failed delivery. Returns the rows removed; call again until it returns 0 (see `purgeAll`).
   */
  async purge(options: {
    retentionDays: number;
    emptyEventRetentionDays: number;
    batchLimit: number;
  }): Promise<number> {
    const result = await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      tx.db.execute(
        sql`SELECT purge_outbox_2(make_interval(days => ${options.retentionDays}),
                                 make_interval(days => ${options.emptyEventRetentionDays}),
                                 ${options.batchLimit}::int) AS removed`,
      ),
    );
    return Number((result.rows[0] as { removed: number | string }).removed);
  }
}
