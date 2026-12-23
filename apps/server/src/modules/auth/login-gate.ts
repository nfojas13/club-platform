import { RateLimitedError } from './auth-errors.js';

/**
 * Cheap, in-memory limits that run before any database or hashing work (one process; behind several
 * instances each has its own, and the proxy's rate limit is the shared one, see the README):
 * - at most `ipMaxInFlight` login requests of one client key in progress at once;
 * - at most `ipMaxDelayed` requests of one client key asleep in a delay band, and at most
 *   `maxDelayed` over all clients.
 * A request that is over a limit gets 429 at once instead of queueing, except as described in `delay`.
 */
export class LoginGate {
  readonly #perIp = new Map<string, number>();
  readonly #sleepingPerIp = new Map<string, number>();
  #delayed = 0;

  constructor(
    private readonly ipMaxInFlight: number,
    private readonly maxDelayed: number,
    private readonly ipMaxDelayed: number,
  ) {}

  /** Returns the function that gives the slot back. */
  enter(ip: string): () => void {
    const current = this.#perIp.get(ip) ?? 0;
    if (current >= this.ipMaxInFlight) throw new RateLimitedError(1);
    this.#perIp.set(ip, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#perIp.get(ip) ?? 1) - 1;
      if (left <= 0) this.#perIp.delete(ip);
      else this.#perIp.set(ip, left);
    };
  }

  /**
   * Sleeps through `wait`. A delay must never turn into a refusal of a correct password for someone
   * who did nothing wrong: when the client has no failures of its own and a limit is full, the delay is
   * skipped (the band fails open for it). A client that has failures and is over its own cap, or the
   * global cap, is refused with 429 (Retry-After is the delay). Returns whether it slept.
   */
  async delay(
    ip: string,
    ms: number,
    wait: (ms: number) => Promise<void>,
    clientHasFailures: boolean,
  ): Promise<boolean> {
    const own = this.#sleepingPerIp.get(ip) ?? 0;
    if (own >= this.ipMaxDelayed || this.#delayed >= this.maxDelayed) {
      if (clientHasFailures) throw new RateLimitedError(Math.max(1, Math.ceil(ms / 1000)));
      return false;
    }
    this.#delayed++;
    this.#sleepingPerIp.set(ip, own + 1);
    try {
      await wait(ms);
      return true;
    } finally {
      this.#delayed--;
      const left = (this.#sleepingPerIp.get(ip) ?? 1) - 1;
      if (left <= 0) this.#sleepingPerIp.delete(ip);
      else this.#sleepingPerIp.set(ip, left);
    }
  }

  get delayedCount(): number {
    return this.#delayed;
  }
}
