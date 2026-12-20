import type { Logger } from 'pino';

export interface ProcessLike {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  exit(code: number): void;
}

export interface ShutdownOptions {
  /** Stops the application: closes the listener, waits for requests, releases connections. */
  readonly close: () => Promise<void>;
  /** Longest time for the grace period and `close` together. */
  readonly timeoutMs: number;
  /** Runs at once when the first signal arrives, for example to make readiness fail. */
  readonly beforeClose?: () => void;
  /** Wait between `beforeClose` and `close`. Default 0. */
  readonly graceMs?: number;
  readonly logger: Logger;
  readonly proc: ProcessLike;
  readonly signals?: readonly NodeJS.Signals[];
}

/**
 * Stops the process cleanly on SIGTERM or SIGINT: it calls `beforeClose`, waits `graceMs`, calls `close`, waits at most `timeoutMs`,
 * then exits with 0, or with 1 if closing failed or timed out. A second signal while stopping
 * ends the process at once.
 *
 * Nest's `enableShutdownHooks` is not used: it re-sends the signal to the process after closing,
 * which gives an exit code that depends on the platform, and it cannot be tested without killing
 * the test process.
 */
export function installShutdown(options: ShutdownOptions): void {
  const { close, timeoutMs, logger, proc, beforeClose } = options;
  const graceMs = options.graceMs ?? 0;
  let stopping = false;

  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) {
      logger.warn({ signal }, 'second signal while stopping, exiting now');
      proc.exit(1);
      return;
    }
    stopping = true;
    logger.info({ signal }, 'shutdown requested');
    void stop();
  };

  const stop = async (): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      const closing = (async () => {
        beforeClose?.();
        if (graceMs > 0) await new Promise((resolve) => setTimeout(resolve, graceMs));
        await close();
        return 'closed' as const;
      })();
      const outcome = await Promise.race([closing, timeout]);
      if (outcome === 'timeout') {
        logger.error({ timeoutMs }, 'shutdown timed out');
        proc.exit(1);
        return;
      }
      logger.info('shutdown complete');
      proc.exit(0);
    } catch (err) {
      logger.error({ err }, 'shutdown failed');
      proc.exit(1);
    } finally {
      clearTimeout(timer);
    }
  };

  for (const signal of options.signals ?? (['SIGTERM', 'SIGINT'] as const)) {
    proc.on(signal, () => {
      onSignal(signal);
    });
  }
}
