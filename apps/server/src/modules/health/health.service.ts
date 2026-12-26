import { Injectable, type OnModuleDestroy } from '@nestjs/common';

/**
 * A dependency that must work before the API takes traffic. P1-07 registers the database, and
 * later tasks Redis and the job queue, from their own modules with `HealthService.register`.
 */
export interface ReadinessCheck {
  readonly name: string;
  /** Resolves when the dependency works; rejects or resolves false when it does not. */
  check(): Promise<boolean | void>;
}

export interface ReadinessResult {
  readonly ready: boolean;
  /** Names of the checks that failed. Names only: no messages, they may hold internal detail. */
  readonly failed: readonly string[];
}

const CHECK_TIMEOUT_MS = 2000;

@Injectable()
export class HealthService implements OnModuleDestroy {
  private readonly checks: ReadinessCheck[] = [];
  private draining = false;

  /** A stop signal has arrived. */
  get shuttingDown(): boolean {
    return this.draining;
  }

  register(check: ReadinessCheck): void {
    this.checks.push(check);
  }

  async readiness(): Promise<ReadinessResult> {
    // Not ready from the stop signal until the process closes, so that the proxy stops sending new requests first.
    if (this.draining) return { ready: false, failed: ['shutting_down'] };
    const outcomes = await Promise.all(
      this.checks.map(async (c) => ((await this.passes(c)) ? undefined : c.name)),
    );
    const failed = outcomes.filter((name): name is string => name !== undefined);
    return { ready: failed.length === 0, failed };
  }

  /** Called when a stop signal arrives. From now on readiness fails; the process still serves requests. */
  beginDrain(): void {
    this.draining = true;
  }

  onModuleDestroy(): void {
    this.beginDrain();
  }

  private async passes(check: ReadinessCheck): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), CHECK_TIMEOUT_MS);
      });
      const outcome = await Promise.race([check.check(), timeout]);
      return outcome !== false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
