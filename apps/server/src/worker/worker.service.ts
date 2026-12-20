import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Logger } from 'pino';
import { LOGGER } from '../common/tokens.js';

const IDLE_TICK_MS = 5000;

/**
 * Skeleton of the job runner. It keeps the process alive and stops it cleanly. The billing tick,
 * expiries and season reset (each idempotent and able to catch up after downtime) are added by
 * their own tasks, on top of the job queue from P1-07.
 */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;

  constructor(@Inject(LOGGER) private readonly logger: Logger) {}

  onApplicationBootstrap(): void {
    // A referenced timer is what keeps the Node process running while it waits for work.
    this.timer = setInterval(() => {
      this.logger.trace('worker idle');
    }, IDLE_TICK_MS);
    this.logger.info('worker started');
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.logger.info('worker stopping');
  }
}
