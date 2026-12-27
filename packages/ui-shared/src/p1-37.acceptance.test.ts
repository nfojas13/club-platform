/**
 * P1-37, names without invisible characters. The set of refused code points is written here from
 * ADR 0020, not from the exported class, so that a gap in the class is found.
 */
import { NAME_FORBIDDEN_CLASS } from '@club/contracts';
import { describe, expect, it } from 'vitest';
import {
  branchNameSchema,
  createBranchSchema,
  createOperatorSchema,
  organizationSchema,
  permissionSetNameSchema,
  renameOperatorSchema,
  resources,
  validateForm,
} from './index.js';

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
/** Control, bidirectional, default ignorable, line and paragraph separators, annotations, U+2800. */
function forbiddenByAdr(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    (code >= 0x200e && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    (code >= 0xfff0 && code <= 0xfffb) ||
    code === 0x2800 ||
    IGNORABLE.test(String.fromCodePoint(code))
  );
}
const every: number[] = [];
for (let code = 0; code <= 0x10ffff; code += 1) {
  if (code < 0xd800 || code > 0xdfff) every.push(code);
}
const FORBIDDEN = every.filter(forbiddenByAdr);

const FORMS: [string, (name: string) => { ok: boolean }][] = [
  [
    'operator create',
    (displayName) =>
      validateForm(createOperatorSchema, {
        displayName,
        username: 'cora',
        temporaryPassword: 'a long temporary one',
      }),
  ],
  ['operator rename', (displayName) => validateForm(renameOperatorSchema, { displayName })],
  ['permission set', (name) => validateForm(permissionSetNameSchema, { name })],
  ['new branch', (name) => validateForm(createBranchSchema, { code: 'MNL', name })],
  ['branch rename', (name) => validateForm(branchNameSchema, { name })],
  ['organization', (name) => validateForm(organizationSchema, { name, timeZone: 'UTC' })],
];

describe('P1-37 rule-10 ui-shared refuses what ADR 0020 refuses', () => {
  it.each(FORMS)('%s refuses every forbidden code point inside a name', (_form, check) => {
    const accepted = FORBIDDEN.filter((code) => check(`a${String.fromCodePoint(code)}b`).ok);
    expect(accepted.map((code) => code.toString(16))).toEqual([]);
  });

  it('the exported class refuses nothing else', () => {
    const matches = new RegExp(`[${NAME_FORBIDDEN_CLASS}]`, 'u');
    const wrong = every.filter(
      (code) => matches.test(String.fromCodePoint(code)) !== forbiddenByAdr(code),
    );
    expect(wrong.map((code) => code.toString(16))).toEqual([]);
  });

  it.each(FORMS)(
    '%s accepts English and Filipino names, accents and plain emoji',
    (_form, check) => {
      for (const name of [
        'Juan Dela Cruz',
        'Ni\u00f1o Pe\u00f1afrancia',
        'Nin\u0303o (decomposed)',
        'Sto. Ni\u00f1o - Branch #2',
        'Mga Bag\u00f3ng Kahera',
        "O'Brien & Sons",
        'Juan\u2019s Caf\u00e9',
        'Ana \u{1F600}',
        'Club \u{1F3AE}',
        '\u30de\u30cb\u30e9',
      ]) {
        expect(check(name).ok, name).toBe(true);
      }
    },
  );

  it.each(FORMS)('%s refuses emoji built with a joiner or a variation selector', (_form, check) => {
    for (const name of [
      '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}',
      '\u2764\ufe0f',
      '1\ufe0f\u20e3',
    ]) {
      expect(check(`Ana ${name}`).ok, name).toBe(false);
    }
  });

  it('the message is translated in Filipino', () => {
    expect(resources.en.errors.nameCharacters).toBeTruthy();
    expect(resources.fil.errors.nameCharacters).toBeTruthy();
    expect(resources.fil.errors.nameCharacters).not.toBe(resources.en.errors.nameCharacters);
  });
});
