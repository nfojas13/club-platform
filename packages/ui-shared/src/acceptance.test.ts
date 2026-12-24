// P1-22 acceptance tests, written from docs/PLAN.md, CLAUDE.md, ADR 0017 and the contract.
// Only the public exports of the package are used.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PermissionGrant, PermissionKey } from './index.js';
import {
  LANGUAGES,
  NAMESPACES,
  PERMISSION_KEYS,
  can,
  fieldProblemMessageKey,
  formatDate,
  formatDateTime,
  formatMoney,
  formatTime,
  problemMessageKey,
  resolveLanguage,
  resources,
} from './index.js';

const SRC = import.meta.dirname;
const PACKAGE = join(SRC, '..');

interface Schema {
  $defs: Record<string, { enum?: string[] }>;
}

function contractEnum(file: string, name: string): string[] {
  const path = join(PACKAGE, '..', 'contracts', 'schemas', file);
  const values = (JSON.parse(readFileSync(path, 'utf8')) as Schema).$defs[name]?.enum;
  if (!values?.length) throw new Error(`No enum ${name} in ${file}`);
  return values;
}

function flatten(value: unknown, prefix = ''): [string, unknown][] {
  if (typeof value !== 'object' || value === null) return [[prefix, value]];
  return Object.entries(value).flatMap(([key, child]) =>
    flatten(child, prefix ? `${prefix}.${key}` : key),
  );
}

/** The string behind an i18next key `namespace:a.b`, or undefined. */
function lookup(language: 'en' | 'fil', key: string): unknown {
  const [namespace = '', path = ''] = key.split(':');
  return [namespace, ...path.split('.')].reduce<unknown>(
    (node, part) =>
      typeof node === 'object' && node !== null && Object.hasOwn(node, part)
        ? (node as Record<string, unknown>)[part]
        : undefined,
    resources[language],
  );
}

/** Deterministic 32-bit generator, so a failure repeats. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('i18n: English and Filipino strings', () => {
  const en = flatten(resources.en);
  const fil = flatten(resources.fil);

  it('offers exactly English and Filipino', () => {
    expect([...LANGUAGES].sort()).toEqual(['en', 'fil']);
    expect(Object.keys(resources).sort()).toEqual(['en', 'fil']);
  });

  it('has the same namespaces in both languages, all listed in NAMESPACES', () => {
    expect(Object.keys(resources.en).sort()).toEqual([...NAMESPACES].sort());
    expect(Object.keys(resources.fil).sort()).toEqual([...NAMESPACES].sort());
  });

  it('has the same keys in both languages', () => {
    expect(fil.map(([key]) => key).sort()).toEqual(en.map(([key]) => key).sort());
  });

  it('has no empty, blank or non-string value', () => {
    const bad = [...en, ...fil].filter(([, v]) => typeof v !== 'string' || v.trim() === '');
    expect(bad).toEqual([]);
  });

  it('uses the same placeholders in both languages', () => {
    const placeholders = (text: unknown) =>
      (String(text).match(/\{\{[^}]*\}\}|\$t\([^)]*\)/g) ?? []).sort();
    const other = new Map(fil);
    for (const [key, value] of en) {
      expect(placeholders(other.get(key)), key).toEqual(placeholders(value));
    }
  });

  it('has no unbalanced placeholder braces', () => {
    for (const [key, value] of [...en, ...fil]) {
      expect(String(value).replace(/\{\{\w+\}\}/g, ''), key).not.toMatch(/[{}]/);
    }
  });

  it('keeps one file per feature, the same set in both languages', () => {
    const files = (language: string) => readdirSync(join(SRC, 'i18n', 'locales', language)).sort();
    expect(files('fil')).toEqual(files('en'));
    expect(files('en').filter((f) => f !== 'index.ts')).toEqual(
      [...NAMESPACES].map((n) => `${n}.ts`).sort(),
    );
  });
});

describe('i18n: contract problem codes', () => {
  const cases = [
    ['KnownProblemCode', problemMessageKey, 'errors:unknown'],
    ['KnownFieldProblemCode', fieldProblemMessageKey, 'errors:unknownField'],
  ] as const;

  for (const [name, messageKey, fallback] of cases) {
    it(`has its own message in both languages for every ${name}`, () => {
      for (const code of contractEnum('common.schema.json', name)) {
        const key: string = messageKey(code);
        expect(key, code).not.toBe(fallback);
        for (const language of ['en', 'fil'] as const) {
          expect(lookup(language, key), `${language} ${code}`).toEqual(expect.any(String));
        }
      }
    });

    it(`gives the general message for a code outside ${name}, such as a newer server's`, () => {
      const unknown = [
        'brand_new_code',
        '',
        'NOT_FOUND',
        'constructor',
        'toString',
        'hasOwnProperty',
        '__proto__',
        'problem.not_found',
      ];
      for (const code of unknown) expect(messageKey(code), code).toBe(fallback);
      for (const language of ['en', 'fil'] as const) {
        expect(lookup(language, fallback)).toEqual(expect.any(String));
      }
    });
  }
});

describe('i18n: resolveLanguage', () => {
  it.each([
    ['en', 'en'],
    ['en-PH', 'en'],
    ['en-US', 'en'],
    ['fil', 'fil'],
    ['fil-PH', 'fil'],
    ['fi', 'en'],
    ['fi-FI', 'en'],
    ['zh-CN', 'en'],
    ['', 'en'],
    [undefined, 'en'],
    ['constructor', 'en'],
  ])('maps %s to %s', (locale, language) => {
    expect(resolveLanguage(locale)).toBe(language);
  });
});

describe('permissions: can()', () => {
  const HERE = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const KEY: PermissionKey = 'branches.manage';
  const everywhere: PermissionGrant[] = [{ permission: KEY, allBranches: true }];
  const oneBranch: PermissionGrant[] = [{ permission: KEY, allBranches: false, branchIds: [HERE] }];
  const scopes = ['organization', 'any-branch', { branchId: HERE }] as const;

  it('exposes the permission keys of the contract enum, no more and no less', () => {
    expect([...PERMISSION_KEYS].sort()).toEqual(
      contractEnum('identity.schema.json', 'PermissionKey').sort(),
    );
  });

  it('refuses a key that is not in the enum at compile time', () => {
    // @ts-expect-error not a PermissionKey (checked by `pnpm typecheck`)
    expect(can(everywhere, 'branches.destroy', 'organization')).toBe(false);
  });

  it('allows every scope to an all-branches assignment, for every key', () => {
    for (const permission of PERMISSION_KEYS) {
      const grants: PermissionGrant[] = [{ permission, allBranches: true }];
      for (const scope of scopes) expect(can(grants, permission, scope)).toBe(true);
    }
  });

  it('allows a branch assignment its own branch and any-branch', () => {
    expect(can(oneBranch, KEY, { branchId: HERE })).toBe(true);
    expect(can(oneBranch, KEY, 'any-branch')).toBe(true);
  });

  it('refuses organization scope to a branch assignment', () => {
    expect(can(oneBranch, KEY, 'organization')).toBe(false);
  });

  it('refuses organization scope even when the assignment lists every branch', () => {
    const grants: PermissionGrant[] = [
      { permission: KEY, allBranches: false, branchIds: [HERE, OTHER] },
    ];
    expect(can(grants, KEY, 'organization')).toBe(false);
  });

  it('refuses another branch, including an empty or partial id', () => {
    for (const branchId of [OTHER, '', HERE.slice(0, 8), `${HERE}0`]) {
      expect(can(oneBranch, KEY, { branchId }), branchId).toBe(false);
    }
  });

  it('refuses everything to a branch assignment with no branches', () => {
    for (const grants of [
      [{ permission: KEY, allBranches: false, branchIds: [] }],
      [{ permission: KEY, allBranches: false }],
    ] satisfies PermissionGrant[][]) {
      for (const scope of scopes) expect(can(grants, KEY, scope)).toBe(false);
    }
  });

  it('refuses a permission the operator does not hold', () => {
    for (const scope of scopes) {
      expect(can(everywhere, 'branches.view', scope)).toBe(false);
      expect(can([], KEY, scope)).toBe(false);
    }
  });

  it('refuses everything while the profile is loading', () => {
    for (const scope of scopes) expect(can(undefined, KEY, scope)).toBe(false);
  });

  it('ignores a permission name from a newer server', () => {
    const grants: PermissionGrant[] = [{ permission: 'future.thing', allBranches: true }];
    expect(can(grants, KEY, 'any-branch')).toBe(false);
    expect(can([...grants, ...oneBranch], KEY, 'any-branch')).toBe(true);
  });

  it('does not change the grants it reads', () => {
    const before = structuredClone(oneBranch);
    for (const scope of scopes) can(oneBranch, KEY, scope);
    expect(oneBranch).toEqual(before);
  });
});

describe('money: formatMoney takes integer minor units', () => {
  const php = (amountMinor: number) => ({ amountMinor, currency: 'PHP' });

  it.each([
    [0, '₱0.00'],
    [-0, '₱0.00'],
    [1, '₱0.01'],
    [-1, '-₱0.01'],
    [-5, '-₱0.05'],
    [99, '₱0.99'],
    [100, '₱1.00'],
    [99999, '₱999.99'],
    [100000, '₱1,000.00'],
    [-123456, '-₱1,234.56'],
    [100000000, '₱1,000,000.00'],
    [Number.MAX_SAFE_INTEGER, '₱90,071,992,547,409.91'],
    [Number.MIN_SAFE_INTEGER, '-₱90,071,992,547,409.91'],
    [Number.MAX_SAFE_INTEGER - 1, '₱90,071,992,547,409.90'],
  ])('formats %s centavos as %s', (amountMinor, text) => {
    expect(formatMoney(php(amountMinor))).toBe(text);
  });

  it('can leave out the symbol and keeps the sign', () => {
    expect(formatMoney(php(-123450), { symbol: false })).toBe('-1,234.50');
    expect(formatMoney(php(0), { symbol: false })).toBe('0.00');
    expect(formatMoney(php(5), { symbol: true })).toBe('₱0.05');
  });

  it('loses no digit for any safe integer (seeded)', () => {
    const random = seeded(1922);
    for (let i = 0; i < 5000; i++) {
      const size = 10 ** Math.floor(random() * 16);
      const amount = Math.min(Math.floor(random() * size), Number.MAX_SAFE_INTEGER);
      const signed = random() < 0.5 ? -amount : amount;
      const text = formatMoney(php(signed));
      expect(text).toMatch(/^-?₱\d{1,3}(,\d{3})*\.\d{2}$/);
      expect(Number(text.replace(/[₱,.]/g, ''))).toBe(signed === 0 ? 0 : signed);
    }
  });

  it.each([
    0.5,
    -0.1,
    100.000001,
    Number.MAX_SAFE_INTEGER + 1,
    -Number.MAX_SAFE_INTEGER - 1,
    1e21,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ])('refuses the amount %s instead of rounding it', (amountMinor) => {
    expect(() => formatMoney(php(amountMinor))).toThrow(RangeError);
  });

  it.each([['100'], [null], [undefined], [100n]])(
    'refuses a non-number amount %s from a broken payload',
    (amountMinor) => {
      expect(() => formatMoney(php(amountMinor as unknown as number))).toThrow();
    },
  );

  it.each(['USD', 'JPY', 'php', 'Php', '', 'PHP ', 'toString', 'constructor', '__proto__'])(
    'refuses the unsupported currency "%s"',
    (currency) => {
      expect(() => formatMoney({ amountMinor: 100, currency })).toThrow(RangeError);
    },
  );
});

describe('dates: UTC in, organization time zone out (default Asia/Manila)', () => {
  const formatters = [formatDate, formatTime, formatDateTime];
  const originalZone = process.env.TZ;
  afterEach(() => {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  });

  it.each([
    ['2026-12-23T06:05:00Z', 'Dec 23, 2026', '2:05 PM'],
    ['2026-12-23T15:59:59.999999Z', 'Dec 23, 2026', '11:59 PM'],
    ['2026-12-23T16:00:00Z', 'Dec 24, 2026', '12:00 AM'],
    ['2026-12-23T04:00:00Z', 'Dec 23, 2026', '12:00 PM'],
    ['2026-12-23T03:59:00.123Z', 'Dec 23, 2026', '11:59 AM'],
    ['2026-12-31T15:59:59Z', 'Dec 31, 2026', '11:59 PM'],
    ['2026-12-31T16:00:00Z', 'Jan 1, 2027', '12:00 AM'],
    ['2028-02-28T16:00:00Z', 'Feb 29, 2028', '12:00 AM'],
  ])('shows %s in Manila as %s %s', (utc, date, time) => {
    expect(formatDate(utc)).toBe(date);
    expect(formatTime(utc)).toBe(time);
    expect(formatDateTime(utc)).toBe(`${date}, ${time}`);
    expect(formatDateTime(new Date(utc))).toBe(`${date}, ${time}`);
  });

  it('does not depend on the time zone of the device', () => {
    for (const zone of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
      process.env.TZ = zone;
      expect(formatDateTime('2026-12-31T16:00:00Z'), zone).toBe('Jan 1, 2027, 12:00 AM');
    }
  });

  it('writes Filipino month names', () => {
    const months = ['Ene', 'Peb', 'Mar', 'Abr', 'May', 'Hun', 'Hul', 'Ago', 'Set', 'Okt', 'Nob'];
    [...months, 'Dis'].forEach((month, index) => {
      const utc = new Date(Date.UTC(2026, index, 15, 4));
      expect(formatDate(utc, { language: 'fil' })).toBe(`${month} 15, 2026`);
    });
  });

  it.each([
    ['America/New_York', '2026-03-08T06:59:59Z', 'Mar 8, 2026, 1:59 AM'],
    ['America/New_York', '2026-03-08T07:00:00Z', 'Mar 8, 2026, 3:00 AM'],
    ['America/New_York', '2026-11-01T05:30:00Z', 'Nov 1, 2026, 1:30 AM'],
    ['America/New_York', '2026-11-01T06:30:00Z', 'Nov 1, 2026, 1:30 AM'],
    ['Europe/London', '2026-03-29T01:00:00Z', 'Mar 29, 2026, 2:00 AM'],
    ['Australia/Sydney', '2026-12-31T13:00:00Z', 'Jan 1, 2027, 12:00 AM'],
    ['Asia/Kolkata', '2026-12-23T18:30:00Z', 'Dec 24, 2026, 12:00 AM'],
    ['Asia/Kathmandu', '2026-12-23T18:15:00Z', 'Dec 24, 2026, 12:00 AM'],
    ['UTC', '2026-12-31T23:59:59Z', 'Dec 31, 2026, 11:59 PM'],
    ['America/Los_Angeles', '2027-01-01T07:59:00Z', 'Dec 31, 2026, 11:59 PM'],
  ])('shows %s at %s as %s', (timeZone, utc, text) => {
    expect(formatDateTime(utc, { timeZone })).toBe(text);
  });

  it('agrees with the runtime calendar across zones and years (seeded)', () => {
    const zones = ['Asia/Manila', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe'];
    const random = seeded(32);
    const from = Date.UTC(2020, 0, 1);
    const span = Date.UTC(2040, 0, 1) - from;
    for (let i = 0; i < 2000; i++) {
      const at = new Date(from + Math.floor(random() * span));
      const timeZone = zones[i % zones.length]!;
      const expected = new Intl.DateTimeFormat('en-US', {
        timeZone,
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hourCycle: 'h12',
      }).formatToParts(at);
      const part = (type: string) => expected.find((p) => p.type === type)?.value;
      expect(
        formatDateTime(at.toISOString(), { timeZone }),
        `${at.toISOString()} ${timeZone}`,
      ).toBe(
        `${part('month')} ${part('day')}, ${part('year')}, ${part('hour')}:${part('minute')} ${part('dayPeriod')}`,
      );
    }
  });

  it.each(['', 'not a date', '2026-13-01T00:00:00Z', '2026-12-23T25:00:00Z', 'Z'])(
    'refuses the invalid input "%s"',
    (value) => {
      for (const format of formatters) expect(() => format(value)).toThrow();
    },
  );

  it('refuses an invalid Date', () => {
    for (const format of formatters) expect(() => format(new Date(Number.NaN))).toThrow();
  });

  it.each(['2026-02-30T00:00:00Z', '2027-02-29T00:00:00Z', '2026-04-31T00:00:00Z'])(
    'refuses the day that does not exist, "%s", instead of showing another day',
    (value) => {
      for (const format of formatters) expect(() => format(value)).toThrow();
    },
  );

  it.each([
    '2026-12-23T10:00:00',
    '2026-12-23T10:00',
    '2026-12-23 10:00:00',
    '2026-12-23',
    'Dec 23, 2026',
  ])('refuses "%s", which has no time zone and would be read as device time', (value) => {
    for (const format of formatters) expect(() => format(value)).toThrow();
  });

  it('refuses a time zone that does not exist instead of using another one', () => {
    for (const format of formatters) {
      expect(() => format('2026-12-23T00:00:00Z', { timeZone: 'Mars/Olympus' })).toThrow();
    }
  });
});

describe('platform: no DOM or React Native imports', () => {
  const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f))
    .map((f) => join(SRC, f));

  it('imports only its own files, the contracts package and zod', () => {
    expect(sources.length).toBeGreaterThan(5);
    for (const file of sources) {
      const code = readFileSync(file, 'utf8');
      const specifiers = [
        ...code.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g),
      ].map((m) => m[1]!);
      for (const specifier of specifiers) {
        expect(specifier, relative(SRC, file)).toMatch(/^(\.{1,2}\/|@club\/contracts$|zod$)/);
      }
    }
  });

  it('declares no dependency other than the contracts package and zod', () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(['@club/contracts', 'zod']);
    expect(manifest.peerDependencies).toBeUndefined();
  });

  it('runs without a DOM', () => {
    expect('window' in globalThis).toBe(false);
    expect('document' in globalThis).toBe(false);
  });
});
