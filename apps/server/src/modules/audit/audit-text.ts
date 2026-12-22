import { looksLikeSecret } from './audit-rules.js';

/**
 * Free-text scan. The database CHECK only looks at a whole value that starts like a secret; a
 * reason such as "my password is hunter2" or "token=abc123" passes it. This scan looks at every
 * word, after removing characters that hide a prefix (zero-width spaces, soft hyphens, bidi marks).
 *
 * Rule for the allow-list: string fields are names, codes and enums, not free text. A value that
 * fails the scan is withheld; a `reason` that fails it is refused.
 */

// The class lists invisible and combining characters on purpose, so the rule against combined characters does not apply.
/* eslint-disable no-misleading-character-class */
const INVISIBLE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/gu;
/* eslint-enable no-misleading-character-class */
const TAGS = /[\u{E0000}-\u{E007F}]/gu;
const SPLIT = /[\s=:,;"'()[\]{}<>]+/u;
const PREFIXED =
  /^((sk|pk|rk|whsec)_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|xox[abpr]-[A-Za-z0-9-]{10,})$/i;
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./;
const BEARER = /\bbearer\s+\S+/i;
const BASIC = /\b[Bb]asic\s+(?=\S*[A-Z])(?=\S*[a-z])[A-Za-z0-9+/=_-]{8,}/;
const LONG_HEX = /^[0-9a-fA-F]{32,}$/;
const LONG_BASE64 = /^[A-Za-z0-9+/_-]{40,}={0,2}$/;
const BASE32 = /^[A-Z2-7]{16,}=*$/;
const CONTEXT_WORD =
  /\b(password|passwd|pwd|passphrase|pass|token|secret|pin|otp|totp|2fa|key|apikey|api[-_ ]key|seed|credential)s?\b/i;
// A word that names a secret, optionally "is", "=" or ":", then a value of four or more characters
// that holds a digit or a symbol ("password hunter2", "pw: hunter2", "token=abc123", "pin 4821").
// A plain word after the noun does not count, so "OTP is expired", "Token is invalid" and
// "Wrong password is entered 3 times" pass. The scanner is best-effort, not a guarantee.
const VALUE = String.raw`(?=\S*[\d!@#$%^&*_+=/\\|~])\S{4,}`;
const SEPARATOR = String.raw`\s*(?:(?:is|was|=|:)\s*)?`;
const NOUN_THEN_VALUE = new RegExp(
  String.raw`\b(?:password|passwort|passwd|pwd|pw|passphrase|passcode|token|secret|otp|totp|pin|key|apikey|api[-_ ]key|seed|credential|pass)s?\b` +
    SEPARATOR +
    VALUE,
  'i',
);
const RECOVERY_THEN_VALUE = new RegExp(
  String.raw`\b(?:recovery|backup|verification|security|auth|authenticator|2fa|one[- ]time)\s+(?:code|key|phrase)s?\b` +
    SEPARATOR +
    VALUE,
  'i',
);
const CODE_DIGITS = /\b(?:otp|totp|passcode|code)\b\s*(?:(?:is|was|=|:)\s*)?\d{6,}\b/i;
const URL_USERINFO = /:\/\/[^\s/:@]+:[^\s/@]+@/;
/** Letters of other alphabets that look like Latin ones, so that "раssword" is read as "password". */
const CONFUSABLES: Readonly<Record<string, string>> = {
  а: 'a',
  е: 'e',
  о: 'o',
  р: 'p',
  с: 'c',
  х: 'x',
  у: 'y',
  і: 'i',
  ѕ: 's',
  ԁ: 'd',
  ӏ: 'l',
  ο: 'o',
  ν: 'v',
  α: 'a',
  ρ: 'p',
  τ: 't',
  ι: 'i',
  κ: 'k',
};

/** Invisible characters removed and compatibility forms folded (full-width letters, ligatures). */
export function normalizeForScan(text: string): string {
  const folded = text.normalize('NFKC').replace(INVISIBLE, '').replace(TAGS, '');
  return Array.from(folded, (ch) => CONFUSABLES[ch.toLowerCase()] ?? ch).join('');
}

export function containsSecret(raw: string): boolean {
  const text = normalizeForScan(raw);
  if (looksLikeSecret(text) || looksLikeSecret(raw)) return true;
  if (
    JWT.test(text) ||
    BEARER.test(text) ||
    BASIC.test(text) ||
    NOUN_THEN_VALUE.test(text) ||
    RECOVERY_THEN_VALUE.test(text) ||
    CODE_DIGITS.test(text) ||
    URL_USERINFO.test(text)
  ) {
    return true;
  }
  const hasContext = CONTEXT_WORD.test(text);
  for (const word of text.split(SPLIT)) {
    if (word === '') continue;
    if (
      PREFIXED.test(word) ||
      LONG_HEX.test(word) ||
      (LONG_BASE64.test(word) && /\d/.test(word) && /[A-Za-z]/.test(word)) ||
      looksLikeSecret(word) ||
      (hasContext && BASE32.test(word))
    ) {
      return true;
    }
  }
  return false;
}
