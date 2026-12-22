import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import type { Transaction } from '../db/index.js';
import { OutboxRepository } from '../db/outbox/index.js';
import { OUTBOX_CONSUMER_NAMES } from './consumer.js';
import { newUuidV7 } from './event-id.js';
import { PayloadRuleError, assertPayloadAllowed } from '../common/payload-rules.js';

export const OUTBOX_PUBLISH_CONSUMERS = Symbol('OUTBOX_PUBLISH_CONSUMERS');
export const OUTBOX_CLOCK = Symbol('OUTBOX_CLOCK');

const MAX_PAYLOAD_BYTES = 64 * 1024;

const eventSchema = z.strictObject({
  type: z
    .string()
    .max(100)
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/),
  schemaVersion: z.number().int().min(1).max(10_000).default(1),
  aggregateType: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/),
  aggregateId: z.uuid(),
  payload: z.record(z.string(), z.unknown()),
});

export type OutboxEventInput = z.input<typeof eventSchema>;

/** Thrown for an event that is not valid. The message names the field, never the value. */
export class OutboxEventError extends Error {
  override readonly name = 'OutboxEventError';
}

/**
 * Writes events, in the transaction of the change that caused them (ADR 0006). The event and its
 * deliveries are stored only if that transaction commits; a rollback leaves nothing. Events carry
 * ids and flags, not secrets or personal data: consumers include the WebSocket gateway.
 */
@Injectable()
export class OutboxPublisher {
  constructor(
    @Inject(OutboxRepository) private readonly repository: OutboxRepository,
    @Optional()
    @Inject(OUTBOX_PUBLISH_CONSUMERS)
    private readonly consumers: readonly string[] = OUTBOX_CONSUMER_NAMES,
    @Optional() @Inject(OUTBOX_CLOCK) private readonly now: () => Date = () => new Date(),
  ) {}

  /** Returns the event id. `tx` is the transaction object of `Database.withTransaction`. */
  async publish(tx: Transaction, input: OutboxEventInput): Promise<string> {
    const parsed = eventSchema.safeParse(input);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))];
      throw new OutboxEventError(`invalid outbox event: ${fields.join(', ')}`);
    }
    const event = parsed.data;
    // The size first: the rules below read every character, so a huge payload is refused before that.
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(event.payload), 'utf8');
    } catch {
      throw new OutboxEventError('invalid outbox event: payload is not JSON');
    }
    if (size > MAX_PAYLOAD_BYTES) {
      throw new OutboxEventError('invalid outbox event: payload is too large');
    }
    try {
      assertPayloadAllowed(event.payload);
    } catch (err) {
      if (err instanceof PayloadRuleError) {
        throw new OutboxEventError(`invalid outbox event: payload ${err.message}`);
      }
      throw err;
    }
    const id = newUuidV7();
    await this.repository.insertEvent(tx, { ...event, id, occurredAt: this.now() }, this.consumers);
    return id;
  }
}
