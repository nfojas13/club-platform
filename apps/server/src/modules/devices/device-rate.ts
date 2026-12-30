import { Inject, Injectable } from '@nestjs/common';
import { AddressBuckets } from '../realtime/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';

/**
 * The rate limit of what one signed-in PC asks, routes and socket together (P2-10). Keyed by the
 * PC of a token whose signature was checked, so it is known without the database and is asked
 * before the database is. Per PC, not per address: a whole club may share one address.
 */
@Injectable()
export class DeviceRate {
  readonly #buckets: AddressBuckets;

  constructor(@Inject(DEVICES_CONFIG) config: DevicesConfig) {
    this.#buckets = new AddressBuckets(config.deviceRequestBurst, config.deviceRequestsPerSecond);
  }

  take(deviceId: string): boolean {
    return this.#buckets.take(deviceId);
  }
}
