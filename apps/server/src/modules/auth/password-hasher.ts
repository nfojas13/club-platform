import { hash, parseOptions, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { Semaphore } from './semaphore.js';

/**
 * Argon2id parameters. They are written into every hash (PHC string `$argon2id$v=19$m=..,t=..,p=..$`),
 * so a hash made with older settings still verifies and is found by `needsRehash`.
 *
 * Proposed defaults (see auth.config.ts): m = 64 MiB, t = 3, p = 1. This is the second option
 * recommended by RFC 9106 section 4 with one lane, and above the OWASP minimum (19 MiB, t = 2, p = 1).
 * One lane keeps the cost per hash predictable on a small server; the work factor is memory and
 * passes. About 50 to 150 ms on a current CPU. The values are configuration; raising them later
 * upgrades each hash at the operator's next successful login.
 */
export interface Argon2Params {
  readonly memoryKib: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

/** Algorithm and version codes of @node-rs/argon2 (`const enum`s that cannot be imported here). */
const ARGON2ID = 2;
const VERSION_0X13 = 1;

/** Passwords are compared after NFKC normalization, as the password policy counts length. */
export const normalizePassword = (password: string): string => password.normalize('NFKC');

export class PasswordHasher {
  readonly #gate: Semaphore;
  /** One at a time, apart from `#gate`: see `hashAdministrative`. */
  readonly #adminGate: Semaphore;
  readonly #options: { memoryCost: number; timeCost: number; parallelism: number };
  /** One at a time, apart from `#gate`: see `verifyFromDevice`. */
  readonly #deviceGate: Semaphore;
  /** One at a time, apart from `#gate`: see `verifyMember`. */
  readonly #memberGate: Semaphore;
  #dummy: string | undefined;

  constructor(
    readonly params: Argon2Params,
    concurrency: number,
    maxWaiting: number,
  ) {
    this.#gate = new Semaphore(concurrency, maxWaiting);
    this.#adminGate = new Semaphore(1, maxWaiting);
    this.#deviceGate = new Semaphore(1, maxWaiting);
    this.#memberGate = new Semaphore(1, maxWaiting);
    this.#options = optionsOf(params);
  }

  /** Throws QueueFullError when too many hashes already wait. */
  hash(password: string): Promise<string> {
    return this.#gate.run(() => hash(normalizePassword(password), this.#options));
  }

  /**
   * For a password that staff set for someone else. It waits in a lane of its own, one at a time, so
   * that a burst of these cannot fill the queue that sign-in waits in. Throws QueueFullError.
   */
  hashAdministrative(password: string): Promise<string> {
    return this.#adminGate.run(() => hash(normalizePassword(password), this.#options));
  }

  /** False for a wrong password and for a stored value that is not a valid Argon2 hash. */
  verify(storedHash: string, password: string): Promise<boolean> {
    return this.#gate.run(() => matches(storedHash, password));
  }

  /**
   * For a code typed at a PC. It waits in a lane of its own, one at a time, so that PCs cannot fill
   * the queue that sign-in waits in. Throws QueueFullError.
   */
  verifyFromDevice(storedHash: string, code: string): Promise<boolean> {
    return this.#deviceGate.run(() => matches(storedHash, code));
  }

  /**
   * A member's password typed at a PC, checked or replaced. A lane of its own, one at a time, so
   * that members cannot fill the queue that operators sign in through. Throws QueueFullError.
   */
  verifyMember(storedHash: string, password: string): Promise<boolean> {
    return this.#memberGate.run(() => matches(storedHash, password));
  }

  hashMember(password: string): Promise<string> {
    return this.#memberGate.run(() => hash(normalizePassword(password), this.#options));
  }

  /** Hash of a password only if a slot is free right now (the upgrade of an old hash must never wait). */
  tryHash(password: string, params?: Argon2Params): Promise<string | undefined> {
    const options = params === undefined ? this.#options : optionsOf(params);
    return this.#gate
      .tryRun(() => hash(normalizePassword(password), options))
      .catch(() => undefined);
  }

  /** Makes the dummy hash. Call once at start-up, before the first login. */
  async warmUp(): Promise<void> {
    this.#dummy = await this.hash(randomBytes(24).toString('base64url'));
  }

  /**
   * A hash made with the current parameters of a random password nobody knows. Unknown, disabled
   * and expired accounts are checked against it, so that they cost the same as a wrong password.
   */
  dummyHash(): string {
    if (this.#dummy === undefined) throw new Error('the password hasher was not warmed up');
    return this.#dummy;
  }

  /**
   * The parameters an upgraded hash should have, or undefined when the stored hash needs none. The
   * target is the larger of the stored and the configured value in EVERY dimension, so an upgrade
   * never lowers any cost (a hash with high memory and low time is only raised in time), and
   * instances with different settings cannot flip a hash back and forth. A hash that is not
   * Argon2id v19, or cannot be read, gets the configured parameters.
   */
  upgradeTarget(storedHash: string): Argon2Params | undefined {
    try {
      const p = parseOptions(storedHash);
      if ((p.algorithm as number) !== ARGON2ID || (p.version as number) !== VERSION_0X13) {
        return this.params;
      }
      const target = {
        memoryKib: Math.max(p.memoryCost, this.params.memoryKib),
        timeCost: Math.max(p.timeCost, this.params.timeCost),
        parallelism: Math.max(p.parallelism, this.params.parallelism),
      };
      const raised =
        target.memoryKib > p.memoryCost ||
        target.timeCost > p.timeCost ||
        target.parallelism > p.parallelism;
      return raised ? target : undefined;
    } catch {
      return this.params;
    }
  }

  needsRehash(storedHash: string): boolean {
    return this.upgradeTarget(storedHash) !== undefined;
  }
}

async function matches(storedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(storedHash, normalizePassword(password));
  } catch {
    return false;
  }
}

const optionsOf = (p: Argon2Params) => ({
  memoryCost: p.memoryKib,
  timeCost: p.timeCost,
  parallelism: p.parallelism,
});
