/** Rate limit of one socket: a bucket of `size` messages that refills at `perSecond`. */
export class TokenBucket {
  #tokens: number;
  #at: number;

  constructor(
    private readonly size: number,
    private readonly perSecond: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.#tokens = size;
    this.#at = now();
  }

  /** Nothing taken is outstanding: the bucket is the same as a new one. */
  get full(): boolean {
    this.#refill();
    return this.#tokens >= this.size;
  }

  /** False when the message is one too many. */
  take(): boolean {
    this.#refill();
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }

  #refill(): void {
    const now = this.now();
    this.#tokens = Math.min(this.size, this.#tokens + ((now - this.#at) / 1000) * this.perSecond);
    this.#at = now;
  }
}

const MAX_ADDRESSES = 10_000;

/** One bucket per client address. Bounded: full buckets are dropped, and beyond that the oldest. */
export class AddressBuckets {
  readonly #buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly size: number,
    private readonly perSecond: number,
    private readonly max: number = MAX_ADDRESSES,
    private readonly now?: () => number,
  ) {}

  get count(): number {
    return this.#buckets.size;
  }

  take(address: string): boolean {
    let bucket = this.#buckets.get(address);
    if (bucket === undefined) {
      // Evicting, not refusing: a flood of addresses must not lock a new one out.
      const oldest = this.#buckets.keys().next();
      if (this.#buckets.size >= this.max && !oldest.done) this.#buckets.delete(oldest.value);
      bucket = new TokenBucket(this.size, this.perSecond, this.now);
      this.#buckets.set(address, bucket);
    }
    return bucket.take();
  }

  prune(): void {
    for (const [address, bucket] of this.#buckets) {
      if (bucket.full) this.#buckets.delete(address);
    }
  }
}
