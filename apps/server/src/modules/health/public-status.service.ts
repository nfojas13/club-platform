import { Inject, Injectable, Optional } from '@nestjs/common';
import { HealthService } from './health.service.js';

/** How long a finished check answers for, good or bad (ADR 0017, "Public status"). */
export const PUBLIC_STATUS_REUSE_MS = 5000;

/** Monotonic milliseconds. Tests replace it. */
export const PUBLIC_STATUS_CLOCK = Symbol('PUBLIC_STATUS_CLOCK');

/**
 * Readiness for anonymous callers. It bounds what they can cost: at most one dependency check at a
 * time in this process, and none for 5 s after one finishes. The internal `/health/ready` does not
 * use this and stays uncached.
 */
@Injectable()
export class PublicStatusService {
  private running: Promise<boolean> | undefined;
  private last: { readonly ready: boolean; readonly at: number } | undefined;

  constructor(
    @Inject(HealthService) private readonly health: HealthService,
    @Optional()
    @Inject(PUBLIC_STATUS_CLOCK)
    private readonly now: () => number = () => performance.now(),
  ) {}

  async isReady(): Promise<boolean> {
    // First, on every request: shutting down never waits and is never hidden by a cached answer.
    if (this.health.shuttingDown) return false;
    if (this.last !== undefined && this.now() - this.last.at < PUBLIC_STATUS_REUSE_MS) {
      return this.last.ready;
    }
    this.running ??= this.check();
    const ready = await this.running;
    // The stop signal may have arrived while the check ran.
    return ready && !this.health.shuttingDown;
  }

  private async check(): Promise<boolean> {
    let ready = false;
    try {
      ready = (await this.health.readiness()).ready;
    } catch {
      // A check that cannot be run is a failed one, and is reused like any other failure.
    }
    this.last = { ready, at: this.now() };
    this.running = undefined;
    return ready;
  }
}
