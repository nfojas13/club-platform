/**
 * The contract between the outbox and the code that reacts to events (ADR 0006).
 *
 * Delivery is AT LEAST ONCE. A handler can be called again for the same event after a crash, a
 * timeout, a lost lease or a manual retry, and two events can arrive in the wrong order. So a
 * handler must be idempotent: do the work in a way that doing it twice has the same result.
 * `event.eventId` together with the consumer name is the dedupe key: the usual way is a unique
 * constraint on it (`INSERT ... ON CONFLICT DO NOTHING`) in the same transaction as the effect.
 *
 * A handler that throws is tried again after a growing wait, then stops in the failed state
 * (`OutboxService.listFailed`). It should honour `signal`: when it aborts, the delivery has timed
 * out and counts as failed, and a retry may start while the old call is still running.
 */

export interface OutboxEventEnvelope {
  /** UUIDv7. The dedupe key, with the consumer name. */
  readonly eventId: string;
  /** Dotted lower case name, for example `payment.confirmed`. */
  readonly type: string;
  readonly schemaVersion: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Server time of the change, UTC. */
  readonly occurredAt: Date;
  /** 1 for the first try. More than 1 means this event was seen before, or may have been. */
  readonly attempt: number;
}

export interface OutboxConsumer {
  /** Lower case, `^[a-z][a-z0-9_.-]{0,63}$`; one row per event and consumer is stored under it. */
  readonly name: string;
  handle(event: OutboxEventEnvelope, signal: AbortSignal): Promise<void>;
}

/**
 * Throw this when a retry cannot help (the event can never be handled): the delivery goes to the
 * failed state at once. Nothing from the error but its class name is stored.
 */
export class OutboxPermanentError extends Error {
  override readonly name = 'OutboxPermanentError';
}

/**
 * The consumers that exist, by name. The producer fans an event out to exactly these, so a name is
 * added in the same change as its handler: a row for a consumer that nobody runs is never delivered.
 * `realtime` sends events to the manager sockets (ADR 0019).
 */
export const OUTBOX_CONSUMER_NAMES: readonly string[] = ['realtime'];

export const CONSUMER_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
