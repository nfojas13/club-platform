export const REDACTED = '[redacted]';

/** Words that mark a key as sensitive, wherever they appear in it. Over-masking is accepted. */
const KEY_WORDS =
  'pass(?:word|wd|phrase)?|secret|token|authorization|auth(?!or|en)|cookie|api[-_]?key|private[-_]?key|credential|signature|jwt|dsn|connection[-_]?string|session[-_]?id|cvv|setup[-_]?key|setup[-_]?code|staff[-_]?code|recovery[-_]?code';

/**
 * Keys whose values are never logged, however they are cased or separated (`apiKey`, `api_key`,
 * `X-Api-Key`, `Set-Cookie`, `newPassword`, `x-auth`).
 */
const SENSITIVE_KEY = new RegExp(
  `${KEY_WORDS}|raw[-_]?body|\\botp\\b|\\bpin\\b|card|iban|account[-_]?number`,
  'i',
);

/** Everything between `scheme://` and the last `@` of the word: user, password (even with @ in it). */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)\S*@/gi;
const BEARER = /\b(Bearer|Basic)\s+\S+/gi;
/** `password=abc`, `token: abc`, `?access_token=abc&x=1`, `"secret":"abc"`; the value may be quoted. */
const KEY_VALUE = new RegExp(
  `([A-Za-z0-9_.-]*(?:${KEY_WORDS})[A-Za-z0-9_.-]*)["']?\\s*[=:]\\s*(?:"[^"]*"|'[^']*'|[^\\s,;&"']+)`,
  'gi',
);

const MAX_DEPTH = 8;

/** A setup code (`CLUB1:<server>:<key>`), or what is left of one, wherever it stands. */
const SETUP_CODE = /CLUB1:[^\s"'<>,;)\]}]+/gi;

export function redactString(value: string): string {
  return value
    .replace(SETUP_CODE, REDACTED)
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(KEY_VALUE, `$1=${REDACTED}`);
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** Returns a copy of `value` that is safe to write to a log. Never changes its argument. */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  // Bytes can hold anything (a request body holds its password): never written, not even as numbers.
  if (ArrayBuffer.isView(value)) return '[binary]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (value instanceof Error) {
    // The stack is kept for operators, with credentials masked. It is never sent to a client.
    return {
      type: value.name,
      ...('code' in value && typeof value.code === 'string' ? { code: value.code } : {}),
      message: redactString(value.message),
      ...(value.stack === undefined ? {} : { stack: redactString(value.stack) }),
    };
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1, seen));
  if (value instanceof Date) return value.toISOString();

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redact(item, depth + 1, seen);
  }
  return out;
}
