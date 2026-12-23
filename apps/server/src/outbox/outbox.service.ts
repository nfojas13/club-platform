import { Inject, Injectable } from '@nestjs/common';
import { OutboxRepository, type FailedDelivery } from '../db/outbox/index.js';
import { CONSUMER_NAME } from './consumer.js';

const MAX_LIMIT = 500;

/**
 * What an operator tool needs from the outbox: see the deliveries that gave up and put them back.
 * There is no HTTP endpoint yet. When one is added it needs a permission and an audit record
 * (P1-11), because a retry makes a consumer act again.
 */
@Injectable()
export class OutboxService {
  constructor(@Inject(OutboxRepository) private readonly repository: OutboxRepository) {}

  /** Failed deliveries, newest first, without payloads. */
  listFailed(options: { consumer?: string; limit?: number } = {}): Promise<FailedDelivery[]> {
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new RangeError(`limit must be 1 to ${MAX_LIMIT}`);
    }
    if (options.consumer !== undefined) assertConsumer(options.consumer);
    return this.repository.listFailed({
      limit,
      ...(options.consumer === undefined ? {} : { consumer: options.consumer }),
    });
  }

  /** Gives one failed delivery a fresh set of tries. False when it is not failed. */
  retryFailed(eventId: string, consumer: string): Promise<boolean> {
    assertConsumer(consumer);
    return this.repository.retryFailed({ eventId, consumer });
  }

  /** Retries the oldest `limit` failed deliveries of a consumer; returns how many. */
  retryAllFailed(consumer: string, limit = 100): Promise<number> {
    assertConsumer(consumer);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new RangeError(`limit must be 1 to ${MAX_LIMIT}`);
    }
    return this.repository.retryFailedOfConsumer(consumer, limit);
  }
}

function assertConsumer(name: string): void {
  if (!CONSUMER_NAME.test(name)) throw new RangeError('invalid consumer name');
}
