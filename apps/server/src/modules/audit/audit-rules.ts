/**
 * The rules of `club_audit_changes_ok_3` (migration 0005, ADR 0018), written again in TypeScript
 * so that a bad entry is refused with a clear error before the INSERT, and never by the CHECK
 * (whose error is a bare 23514). The integration test `audit.int.test.ts` runs both against the
 * same inputs. Where the two could differ, this side is the stricter one.
 *
 * Recorded field names are fixed by the allow-list, so they are plain ASCII; values are the part
 * that can be anything.
 */

const SECRET_NAMES =
  /(password|passwd|passphrase|secret|token|hash|apikey|privatekey|signingkey|hmac|credential|authorization|cookie|bearer)/;
const SECRET_WORDS: ReadonlySet<string> = new Set(['pin', 'otp', 'jwt', 'cvv']);
const EXEMPT_LAST_WORDS: ReadonlySet<string> = new Set([
  'failures',
  'count',
  'at',
  'by',
  'changed',
  'required',
  'enabled',
]);

/** camelCase and snake_case split into lower-case letter words; digits and punctuation dropped. */
export function keyWords(key: string): string[] {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim();
  return spaced === '' ? [] : spaced.split(' ');
}

export interface KeyVerdict {
  /** The key names a secret. */
  readonly secret: boolean;
  /** The name says it is a flag or a counter (`credentialChanged`), not the secret itself. */
  readonly exempt: boolean;
}

export function classifyKey(key: string): KeyVerdict {
  const words = keyWords(key);
  const joined = words.join('');
  return {
    secret: SECRET_NAMES.test(joined) || words.some((w) => SECRET_WORDS.has(w)),
    exempt: joined === 'mustchangepassword' || EXEMPT_LAST_WORDS.has(words[words.length - 1] ?? ''),
  };
}

const STRICT_VALUE =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$/;

/** A string that looks like a secret whatever its key says (hash, token, Bearer value, JWT). */
export function looksLikeSecret(raw: string): boolean {
  const v = raw.trim();
  return (
    v.startsWith('$argon2') ||
    /^[0-9a-fA-F]{64,}$/.test(v) ||
    /^bearer\s/i.test(v) ||
    /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(v) ||
    (/^[A-Za-z0-9+/_-]{40,}={0,2}$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v))
  );
}

/** What replaces a value that looks like a secret. It shows that a value was there. */
export const WITHHELD = '[withheld]';

/**
 * Whether the database would accept this `changes` document. Mirrors the CHECK, including the
 * "strict" rule: below a key that names a secret but is exempt by its last word, only boolean,
 * number, null or a timestamp string are allowed.
 */
export function auditChangesAcceptable(changes: unknown): boolean {
  const walk = (node: unknown, strict: boolean): boolean => {
    if (typeof node === 'string') {
      return !looksLikeSecret(node) && !(strict && !STRICT_VALUE.test(node.trim()));
    }
    if (Array.isArray(node)) return node.every((item) => walk(item, strict));
    if (typeof node === 'object' && node !== null) {
      return Object.entries(node).every(([key, child]) => {
        const verdict = classifyKey(key);
        if (verdict.secret && !verdict.exempt) return false;
        return walk(child, strict || verdict.secret);
      });
    }
    return true;
  };
  return walk(changes, false);
}
