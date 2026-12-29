import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { RateLimitedError, normalizeIp } from '../auth/index.js';
import { AddressBuckets } from '../realtime/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';

/**
 * The rate limit of the public PC routes: one bucket per route and client address, in this process.
 * A guard, so that a request is counted before its input is looked at.
 */
@Injectable()
export class PcRateGuard implements CanActivate {
  readonly #buckets = new Map<string, AddressBuckets>();

  constructor(@Inject(DEVICES_CONFIG) private readonly config: DevicesConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const route = context.getHandler().name;
    let buckets = this.#buckets.get(route);
    if (buckets === undefined) {
      buckets = new AddressBuckets(this.config.requestBurst, this.config.requestsPerSecond);
      this.#buckets.set(route, buckets);
    }
    const request = context.switchToHttp().getRequest<Request>();
    // `req.ip` follows TRUST_PROXY; nothing here reads X-Forwarded-For.
    if (!buckets.take(normalizeIp(request.ip))) {
      throw new RateLimitedError(Math.max(1, Math.ceil(1 / this.config.requestsPerSecond)));
    }
    return true;
  }
}
