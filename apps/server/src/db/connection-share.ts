/**
 * No connection of the share became free in time, or too many were waiting already. Nothing was
 * sent to the database.
 */
export class ConnectionShareBusyError extends Error {
  constructor() {
    super('no database connection of this share became free in time');
    this.name = 'ConnectionShareBusyError';
  }
}

/**
 * At most `max` holders at once; a further one waits, up to its `waitMs`, in order of arrival.
 * With `maxWaiting` waiting, one more is refused at once.
 */
export class ConnectionShare {
  #free: number;
  readonly #waiting = new Set<() => void>();

  constructor(
    max: number,
    private readonly maxWaiting = Number.POSITIVE_INFINITY,
  ) {
    this.#free = max;
  }

  /** Resolves with the function that gives the place back. Call it exactly once. */
  async enter(waitMs: number): Promise<() => void> {
    if (this.#free > 0) this.#free -= 1;
    else if (this.#waiting.size >= this.maxWaiting) throw new ConnectionShareBusyError();
    else await this.#wait(waitMs);
    return () => this.#leave();
  }

  #wait(waitMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const take = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#waiting.delete(take);
        reject(new ConnectionShareBusyError());
      }, waitMs);
      this.#waiting.add(take);
    });
  }

  #leave(): void {
    const [next] = this.#waiting;
    if (next === undefined) {
      this.#free += 1;
      return;
    }
    // The place goes straight to the longest waiting one, so that nobody can slip in between.
    this.#waiting.delete(next);
    next();
  }
}
