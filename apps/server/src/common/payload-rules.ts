/**
 * What an outbox event or a job may carry (ADR 0006, ADR 0018): ids, flags, statuses, integer minor
 * units and timestamps. Every consumer sees the payload, among them the WebSocket gateway, so a
 * secret, a personal detail or a value that cannot be stored exactly must never get in.
 *
 * This is a pure function with no I/O. It is the baseline of the audit-log key rules
 * (club_audit_changes_ok_3, migration 0005), without the exemptions: an event key that names a secret
 * is refused whatever its last word. Over-refusing is accepted; the producer renames the key.
 */

const MAX_DEPTH = 8;

/** Whole words that name a secret, whatever the rest of the key says. */
const SECRET_WORDS = new Set([
  'pin',
  'otp',
  'cvc',
  'cvv',
  'hmac',
  'bearer',
  'seed',
  'mnemonic',
  'signing',
  'pwd',
  'password',
  'passwd',
  'passphrase',
  'secret',
  'secrets',
  'token',
  'tokens',
  'authorization',
  'hash',
  'hashes',
  'jwt',
  'cookie',
  'credential',
  'credentials',
]);

/** Words of a key joined, so that `accessKey`, `access_key` and `accesskey` all match. */
const SECRET_JOINED =
  /(password|passwd|passphrase|secret|token|hash|apikey|privatekey|signingkey|masterkey|accesskey|encryptionkey|secretkey|hmac|credential|authorization|cookie|mnemonic|bearer)/;

/** Keys that name personal data; an event carries the id of the person, not the detail. */
const PII_JOINED =
  /(email|phone|mobile|gcash|fullname|playername|nickname|username|birthdate|dateofbirth|birthday|address|firstname|lastname|sessionid|msisdn)/;

/** Whole words of payment-instrument keys (`cardNumber`, `iban`, `account_number`). */
const PII_WORDS = new Set(['card', 'iban', 'msisdn', 'tel', 'dob', 'birthday']);

/** `refreshHash` -> ['refresh', 'hash']; `new_pin` -> ['new', 'pin']; `X-Api-Key` -> ['x', 'api', 'key']. */
export function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}

/** A key is plain ASCII after NFKC: look-alike letters (full-width, ligatures) cannot dodge the word rules. */
const PLAIN_KEY = /^[A-Za-z0-9_.-]{1,64}$/;

/** Why a key is refused, or undefined. */
export function forbiddenKeyReason(key: string): 'secret' | 'personal' | 'form' | undefined {
  // Refused as written and as NFKC folds it: a full-width or ligature look-alike is not plain ASCII.
  if (!PLAIN_KEY.test(key) || !PLAIN_KEY.test(key.normalize('NFKC'))) return 'form';
  const words = keyWords(key);
  const joined = words.join('');
  // A bare `key` is the value of some key or secret; say which key it is.
  if (joined === 'key') return 'secret';
  if (words.some((w) => SECRET_WORDS.has(w)) || SECRET_JOINED.test(joined)) return 'secret';
  if (
    joined === 'name' || // a bare `name` is a person's; `eventName` and `queueName` are not refused
    words.some((w) => PII_WORDS.has(w)) ||
    PII_JOINED.test(joined) ||
    /accountnumber/.test(joined)
  ) {
    return 'personal';
  }
  return undefined;
}

/** A string shaped like a secret: a password hash, a long hex key, a bearer header, a JWT, a long token. */
export function looksLikeSecret(value: string): boolean {
  const v = value.trim();
  return (
    v.startsWith('$argon2') ||
    /^[0-9a-fA-F]{64,}$/.test(v) ||
    /^(bearer|basic)\s+\S/i.test(v) ||
    /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(v) ||
    // A long run of base64 characters with letters and digits. A UUID (our ids) is not one.
    (!UUID.test(v) && /^[A-Za-z0-9+/_-]{32,}={0,2}$/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v))
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A string shaped like personal data or a card: an e-mail address, a phone number, a 13 to 19 digit number. */
export function looksLikePersonal(value: string): boolean {
  const v = value.trim();
  // Bounded parts: an unbounded `[^\s@]+` rescans a long string from every start (quadratic).
  if (v.includes('@') && /[^\s@]{1,64}@[^\s@]{1,255}\.[A-Za-z]{2,}/.test(v)) return true;
  if (!/^\+?[\d\s().-]+$/.test(v) || UUID.test(v)) return false;
  const digits = v.replace(/\D/g, '').length;
  // 10 to 15 digits is a phone number (E.164 allows 15); 13 to 19 is a card number. A date has 8.
  return digits >= 10 && digits <= 19;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE.test(value);
}

/** Thrown for the first problem; the message names the key or the kind of value, never the value. */
export class PayloadRuleError extends Error {
  override readonly name = 'PayloadRuleError';
}

function check(value: unknown, depth: number, where: string): void {
  if (depth > MAX_DEPTH) throw new PayloadRuleError('is nested too deeply');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new PayloadRuleError(`has a number that is not finite (${where})`);
    if (!Number.isSafeInteger(value)) {
      throw new PayloadRuleError(
        `has a number that is not a safe integer (${where}); use integer minor units`,
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (value.includes('\u0000')) throw new PayloadRuleError(`has a NUL character (${where})`);
    if (hasLoneSurrogate(value))
      throw new PayloadRuleError(`has text that is not valid Unicode (${where})`);
    if (looksLikeSecret(value))
      throw new PayloadRuleError(`has a value that looks like a secret (${where})`);
    if (looksLikePersonal(value)) {
      throw new PayloadRuleError(
        `has a value that looks like personal data or a card number (${where})`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => check(item, depth + 1, where));
    return;
  }
  if (typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new PayloadRuleError(`has an object that is not plain (${where})`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (key.includes('\u0000') || hasLoneSurrogate(key)) {
        throw new PayloadRuleError('has a key that is not valid text');
      }
      const reason = forbiddenKeyReason(key);
      if (reason === 'secret') throw new PayloadRuleError(`key '${key}' names a secret`);
      if (reason === 'personal') throw new PayloadRuleError(`key '${key}' names personal data`);
      if (reason === 'form') {
        throw new PayloadRuleError(
          'has a key that is not plain ASCII letters, digits, _ . - (1 to 64)',
        );
      }
      check(item, depth + 1, key);
    }
    return;
  }
  // undefined, function, symbol, bigint: not JSON.
  throw new PayloadRuleError(`has a value that is not JSON (${where})`);
}

/** Throws PayloadRuleError for the first problem in `value` (objects, arrays and scalars of any depth). */
export function assertPayloadAllowed(value: unknown): void {
  check(value, 0, '(root)');
}
