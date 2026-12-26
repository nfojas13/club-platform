/// <reference types="node" />
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LANGUAGES,
  NAMESPACES,
  fieldProblemMessageKey,
  problemMessageKey,
  resolveLanguage,
  resources,
} from './index.js';

type Tree = { readonly [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  return new Map(
    Object.entries(tree).flatMap(([key, value]) =>
      typeof value === 'string'
        ? [[prefix + key, value] as const]
        : [...flatten(value, `${prefix}${key}.`)],
    ),
  );
}

const placeholders = (text: string) =>
  [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();

/** Missing and extra keys, empty strings, placeholder differences and malformed braces. */
function problems(reference: Tree, other: Tree): string[] {
  const expected = flatten(reference);
  const actual = flatten(other);
  const found = [
    ...[...expected.keys()].filter((key) => !actual.has(key)).map((key) => `missing ${key}`),
    ...[...actual.keys()].filter((key) => !expected.has(key)).map((key) => `extra ${key}`),
  ];
  for (const [key, text] of actual) {
    if (text.trim() === '') found.push(`empty ${key}`);
    if (/[{}]/.test(text.replace(/\{\{\w+\}\}/g, ''))) found.push(`braces ${key}`);
    const reference = expected.get(key);
    if (reference !== undefined && placeholders(reference).join() !== placeholders(text).join()) {
      found.push(`placeholders ${key}`);
    }
  }
  return found;
}

describe('strings', () => {
  it.each(LANGUAGES)('%s is complete and matches English', (language) => {
    expect(problems(resources.en, resources[language])).toEqual([]);
  });

  it('the check reports every kind of problem', () => {
    const reference = { a: 'x {{name}}', b: 'y', c: { d: 'z' } };
    const other = { a: 'x {name}', b: ' ', e: 'extra' };
    expect(problems(reference, other)).toEqual([
      'missing c.d',
      'extra e',
      'braces a',
      'placeholders a',
      'empty b',
    ]);
  });

  it.each(LANGUAGES)('%s registers every feature file', (language) => {
    const folder = path.join(import.meta.dirname, 'locales', language);
    const files = readdirSync(folder)
      .filter((file) => file !== 'index.ts')
      .map((file) => file.replace(/\.ts$/, ''));
    expect(files.sort()).toEqual([...NAMESPACES].sort());
    expect(Object.keys(resources[language]).sort()).toEqual(files);
  });

  it('has no i18next separators inside a key', () => {
    const keys = (tree: Tree): string[] =>
      Object.entries(tree).flatMap(([key, value]) => [
        key,
        ...(typeof value === 'string' ? [] : keys(value)),
      ]);
    expect(keys(resources.en).filter((key) => /[.:]/.test(key))).toEqual([]);
  });

  it('keeps the months in calendar order', () => {
    expect(Object.keys(resources.en.format.month).join()).toBe(
      'jan,feb,mar,apr,may,jun,jul,aug,sep,oct,nov,dec',
    );
    expect(Object.keys(resources.fil.format.month)).toEqual(Object.keys(resources.en.format.month));
  });

  it('keeps the mobile tabs in the order of the spec', () => {
    expect(Object.keys(resources.en.tabs).join()).toBe('map,pos,customers,reports,more');
  });
});

describe('helpers', () => {
  it.each([
    ['fil', 'fil'],
    ['fil-PH', 'fil'],
    ['tl_PH', 'fil'],
    ['en-PH', 'en'],
    ['ja', 'en'],
    [undefined, 'en'],
  ])('resolves %s to %s', (locale, language) => {
    expect(resolveLanguage(locale)).toBe(language);
  });

  it('maps API codes to keys, with a fallback', () => {
    expect(problemMessageKey('stale_version')).toBe('errors:problem.stale_version');
    expect(problemMessageKey('something_new')).toBe('errors:unknown');
    expect(problemMessageKey('toString')).toBe('errors:unknown');
    expect(fieldProblemMessageKey('too_big')).toBe('errors:field.too_big');
    expect(fieldProblemMessageKey('something_new')).toBe('errors:unknownField');
  });
});
