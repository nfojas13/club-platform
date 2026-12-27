import { NAME_FORBIDDEN_CHARACTERS } from '@club/contracts';

/** No control or bidirectional-control characters (reasons and search text; names are stricter). */
export function hasForbiddenCharacter(text: string): boolean {
  for (const char of text) {
    const c = char.codePointAt(0) ?? 0;
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

export const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/*
 * The name rules of the contract (ADR 0020: `NAME_FORBIDDEN_CHARACTERS`, control, bidirectional and
 * invisible characters), plus the white space rules the database enforces on every name column
 * (migrations 0002 to 0004): without them a padded name would be a 500. The character rule is
 * stricter than the database's, so no stored name is refused by it.
 */
const SPACE = String.raw`[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]`;
const PADDED = new RegExp(`^${SPACE}|${SPACE}$`, 'u');
const DOUBLE_SPACE = /[\s\u00a0]{2}/u;

/** True when the database stores this as a name: 1 to 100 code points, clean on every rule. */
export function isStorableName(text: string): boolean {
  const length = [...text].length;
  return (
    length >= 1 &&
    length <= 100 &&
    !NAME_FORBIDDEN_CHARACTERS.test(text) &&
    !LONE_SURROGATE.test(text) &&
    !PADDED.test(text) &&
    !DOUBLE_SPACE.test(text)
  );
}
