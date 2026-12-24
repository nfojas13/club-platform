import { Inject, Injectable } from '@nestjs/common';
import { Database } from '../../db/index.js';
import { notifyRealtime } from '../../db/realtime.js';
import {
  OutboxPermanentError,
  type OutboxConsumer,
  type OutboxEventEnvelope,
} from '../../outbox/index.js';
import { branchUpdatedMessage } from './messages.js';

/**
 * The worker side of ADR 0019: turns known events into socket messages and hands them to the API
 * with `pg_notify`. The message id is the event id, so a repeated delivery is the same message.
 */
@Injectable()
export class RealtimeConsumer implements OutboxConsumer {
  readonly name = 'realtime';

  constructor(@Inject(Database) private readonly database: Database) {}

  async handle(event: OutboxEventEnvelope): Promise<void> {
    if (event.type !== 'branch.updated') return;
    const message = branchUpdatedMessage.safeParse({
      id: event.eventId,
      type: event.type,
      v: event.schemaVersion,
      branchId: event.aggregateId,
      occurredAt: event.occurredAt.toISOString(),
      data: event.payload,
    });
    // Retrying cannot repair a stored event.
    if (!message.success) throw new OutboxPermanentError('not a branch.updated event');
    await notifyRealtime(this.database, JSON.stringify(message.data));
  }
}
