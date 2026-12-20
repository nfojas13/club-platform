import { inspect } from 'node:util';

const MASK = '[redacted]';

/**
 * Wraps a secret value so that logging, JSON.stringify, string templates and util.inspect all
 * print a mask. The only way to the value is `reveal()`, which is easy to search for in review.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}
