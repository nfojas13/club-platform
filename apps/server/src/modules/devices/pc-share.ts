import { Inject, Injectable } from '@nestjs/common';
import { ConnectionShareBusyError, Database, DatabaseQueryError } from '../../db/index.js';
import { RateLimitedError } from '../auth/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';

/**
 * PCs hold at most this many database connections together, and the rest wait in memory: a whole
 * club booting at once cannot use up the pool that staff need. How many wait, and how long, is
 * bounded too (the settings).
 */
const PC_CONNECTIONS = 4;
/** When a PC that was turned away for being too many at once may ask again. */
const BUSY_RETRY_SECONDS = 2;

/** The one share of the pool for everything a PC asks: proof, hello, tokens and its requests. */
@Injectable()
export class PcShare {
  readonly #share: <T>(waitMs: number, work: () => Promise<T>) => Promise<T>;

  constructor(
    @Inject(Database) database: Database,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
  ) {
    this.#share = database.connectionShare(PC_CONNECTIONS, config.maxWaiting);
  }

  /**
   * Runs PC work in the share. Too many waiting, a wait that took too long and a lock held too long
   * are 429 with Retry-After: the PC tries again, and takes it for a busy server, not a false one.
   */
  async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await this.#share(this.config.waitMs, work);
    } catch (err) {
      if (
        err instanceof ConnectionShareBusyError ||
        (err instanceof DatabaseQueryError && err.code === '55P03')
      ) {
        throw new RateLimitedError(BUSY_RETRY_SECONDS);
      }
      throw err;
    }
  }
}
