/** Raised when too many callers already wait for a slot. */
export class QueueFullError extends Error {
  constructor() {
    super('too many callers are waiting');
    this.name = 'QueueFullError';
  }
}

/**
 * Lets at most `limit` tasks run at once and at most `maxWaiting` wait. Password hashing uses
 * it: each Argon2id run takes tens of megabytes, so unlimited parallel logins would exhaust memory.
 */
export class Semaphore {
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(
    readonly limit: number,
    readonly maxWaiting: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.limit) {
      if (this.#waiting.length >= this.maxWaiting) throw new QueueFullError();
      // The slot is handed over by release(), so #running stays correct.
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#running++;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) this.#running--;
      else next();
    }
  }

  /** Runs the task only when a slot is free right now; undefined when not. Never waits. */
  async tryRun<T>(task: () => Promise<T>): Promise<T | undefined> {
    if (this.#running >= this.limit) return undefined;
    return this.run(task);
  }

  get inFlight(): number {
    return this.#running;
  }
}
