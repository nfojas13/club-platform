// Lints code snippets under pretend file names with the real root configuration.
// The snippets are strings, so `pnpm lint` never sees them as files.
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { beforeAll, describe, expect, it } from 'vitest';
import { ALLOWED_IMPORTS } from './boundaries.mjs';

const root = path.resolve(import.meta.dirname, '../..');
// Type-aware rules need files on disk, so they are off here. Everything else is unchanged.
const eslint = new ESLint({ cwd: root, overrideConfig: [tseslint.configs.disableTypeChecked] });

/** @param {string} file @param {string} code */
async function ruleIds(file, code) {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return result?.messages.map((message) => message.ruleId);
}

const IMPORT = 'club/import-boundaries';
const server = 'apps/server/src/modules/billing/a.ts';
const web = 'apps/manager-web/src/a.tsx';
const mobile = 'apps/manager-mobile/src/a.tsx';
const domain = 'packages/domain/src/a.ts';
const ui = 'packages/ui-shared/src/a.ts';
const clientTest = 'apps/server/test/integration/realtime-client.acceptance.int.test.ts';
const apiClient = "export * from '../../../../packages/api-client/src/client.js';";

// The first lint loads the configuration, its plugins and the parser. That takes many times longer
// than any later one, and seconds when the other packages' checks are running: it gets a hook and
// a timeout of its own, so that the first test is not charged for it.
beforeAll(async () => {
  await ruleIds(server, 'export const x = 1;\n');
}, 60_000);

describe('forbidden code fails lint', () => {
  it.each([
    [web, "export * from '@club/domain';", IMPORT],
    [web, "export * from '@club/domain/money';", IMPORT],
    [web, "export * from '../../../packages/domain/src/index.js';", IMPORT],
    [web, "export const load = () => import('@club/domain');", IMPORT],
    [web, 'export const load = () => import(`@club/domain`);', IMPORT],
    [web, "export type Money = import('@club/domain').Money;", IMPORT],
    [web, "import money = require('@club/domain');\nexport { money };", IMPORT],
    ['apps/manager-web/a.cjs', "module.exports = require('@club/domain');", IMPORT],
    [web, "export * from '@club/contracts';", IMPORT],
    [mobile, "export * from '@club/contracts';", IMPORT],
    [mobile, "export * from '@club/domain';", IMPORT],
    [mobile, "export * from '../../../packages/domain/src/index.js';", IMPORT],
    [web, "export * from '@club/server';", IMPORT],
    [web, "export * from '../../server/src/index.js';", IMPORT],
    [server, "export * from '@club/manager-web';", IMPORT],
    [server, "export * from '../../../../manager-mobile/src/a.js';", IMPORT],
    [server, "export * from '@club/ui-shared';", IMPORT],
    [server, "export * from '@club/not-a-package';", IMPORT],
    [server, "export * from '../ledger/post-entry.js';", IMPORT],
    [server, "export * from 'pg';", IMPORT],
    [server, "export * from 'drizzle-orm/node-postgres';", IMPORT],
    ['apps/server/src/common/a.ts', "export * from 'pg-pool';", IMPORT],
    ['packages/api-client/src/a.ts', "export * from '@club/ui-shared';", IMPORT],
    ['packages/contracts/src/a.ts', "export * from '@club/domain';", IMPORT],
    ['tools/simulator/src/a.ts', "export * from '@club/domain';", IMPORT],
    [ui, "export * from '../../domain/src/index.js';", IMPORT],
    [ui, "export * from 'react-dom/client';", IMPORT],
    [ui, "export * from 'react-native';", IMPORT],
    [ui, "export * from 'expo-localization';", IMPORT],
    [ui, 'export const title = document.title;', 'no-restricted-globals'],
    [domain, "export * from '@club/contracts';", IMPORT],
    [domain, "export * from 'node:fs';", IMPORT],
    [domain, "export * from 'fs/promises';", IMPORT],
    [domain, "export * from 'pg';", IMPORT],
    [domain, "export * from 'vitest';", IMPORT],
    [domain, 'export const a = Date.now();', 'no-restricted-properties'],
    [domain, "export const a = Date['now']();", 'no-restricted-properties'],
    [domain, 'export const a = Temporal.Now.instant();', 'no-restricted-properties'],
    [domain, 'export const a = Math.random();', 'no-restricted-properties'],
    [domain, 'export const a = new Date();', 'no-restricted-syntax'],
    [domain, 'export const a = Date();', 'no-restricted-syntax'],
    [domain, 'export const a = crypto.randomUUID();', 'no-restricted-globals'],
    [domain, 'export const a = globalThis.Date;', 'no-restricted-globals'],
    [domain, "export const a = fetch('/');", 'no-restricted-globals'],
    // Case differences resolve to the same folder on Windows.
    [web, "export * from '../../../Packages/Domain/src/index.js';", IMPORT],
    [web, "export * from '@club/Domain';", IMPORT],
    // Vite globs and asset URLs.
    [web, "export const a = import.meta.glob('../../../packages/domain/src/*.ts');", IMPORT],
    [web, "export const a = import.meta.glob(['./*.ts', '../../server/src/*.ts']);", IMPORT],
    [web, "export const a = import.meta.glob('../../../{packages,apps}/*/src/*.ts');", IMPORT],
    [web, "export const a = import.meta.glob('/../../packages/domain/src/*.ts');", IMPORT],
    [web, "export const a = new URL('../../server/src/a.js', import.meta.url);", IMPORT],
    [server, "export * from '@club/server/src/modules/ledger/post-entry.js';", IMPORT],
    [server, "export * from '@club/server/modules/ledger/post-entry.js';", IMPORT],
    ['e2e/web/a.spec.ts', "export * from '@club/domain';", IMPORT],
    ['e2e/web/a.spec.ts', "export * from '../../apps/server/src/index.js';", IMPORT],
    // The one exception for the shared client is one file and one package.
    ['apps/server/test/integration/other.int.test.ts', apiClient, IMPORT],
    ['apps/server/test/integration/realtime-client.int.test.ts', apiClient, IMPORT],
    [
      'apps/server/src/modules/realtime/a.ts',
      "export * from '../../../../../packages/api-client/src/client.js';",
      IMPORT,
    ],
    [clientTest, "export * from '@club/api-client';", IMPORT],
    [clientTest, "export * from '../../../../packages/ui-shared/src/index.js';", IMPORT],
    [clientTest, "export * from '../../../manager-web/src/a.js';", IMPORT],
    // Only test and config files get the test tools, and nothing else.
    [domain, "export * from 'fast-check';", IMPORT],
    [domain, "export * from './test/clock.js';", IMPORT],
    [domain, "export * from '../test/helpers.js';", IMPORT],
    [domain, "export * from './money.test.js';", IMPORT],
    [domain, "export * from '../vitest.config.js';", IMPORT],
    [domain, "export * from 'vitest/config';", IMPORT],
    ['packages/domain/src/a.test.ts', "export * from 'pg';", IMPORT],
    ['packages/domain/src/a.test.ts', "export * from '@club/contracts';", IMPORT],
    ['packages/domain/vitest.config.ts', "export * from '@club/server';", IMPORT],
  ])('%s: %s', async (file, code, rule) => {
    expect(await ruleIds(file, code)).toContain(rule);
  });
});

describe('domain source may not read the local time zone or locale', () => {
  it.each([
    'export const a = (d: Date) => d.getHours();',
    'export const a = (d: Date) => d.getDay();',
    'export const a = (d: Date) => d.getFullYear();',
    "export const a = (d: Date) => d['getMonth']();",
    'export const a = (d: Date) => d.setMilliseconds(0);',
    'export const a = (d: Date) => d.setDate(1);',
    'export const a = (d: Date) => d.getTimezoneOffset();',
    'export const a = (d: Date) => d.toDateString();',
    'export const a = (d: Date) => d.toLocaleString();',
    "export const a = (d: Date) => d.toLocaleDateString('en-PH');",
    'export const a = (d: Date) => d.toLocaleTimeString();',
    'export const a = new Date(2026, 0, 1);',
    'export const a = (p: [number, number]) => new Date(...p);',
    "export const a = new Date('2026-01-01T00:00:00');",
    "export const a = new Date('2026-01-01 00:00');",
    "export const a = new Date('2026-1-1');",
    "export const a = new Date('2026/01/01');",
    "export const a = new Date('December 20, 2026');",
    "export const a = Date.parse('2026-01-01T00:00:00.000');",
    'export const a = (f: Intl.DateTimeFormat) => f.format();',
    'export const a = (f: Intl.DateTimeFormat) => f.format(undefined);',
    'export const a = (f: Intl.DateTimeFormat) => f.formatToParts();',
    'export const a = new Intl.DateTimeFormat();',
    "export const a = Intl.DateTimeFormat('en-PH');",
    'export const a = Intl.DateTimeFormat().resolvedOptions().timeZone;',
    "export const a = new Intl.DateTimeFormat('en-PH', { hour: 'numeric' });",
    "export const a = new Intl.DateTimeFormat('en-PH', { timeZone: undefined });",
    "const o = { hour: 'numeric' } as const;\nexport const a = new Intl.DateTimeFormat('en-PH', o);",
  ])('%s', async (code) => {
    expect(await ruleIds(domain, code)).toEqual([
      expect.stringMatching(/^(no-restricted-syntax|club\/explicit-time-zone)$/),
    ]);
  });
});

describe('allowed code passes lint', () => {
  it.each([
    [web, "export * from '@club/ui-shared';"],
    [web, "export * from '@club/api-client';"],
    [web, "export * from 'react-dom/client';"],
    [web, "export * from './domain/a.js';"],
    [mobile, "export * from '@club/api-client';"],
    [server, "export * from '@club/domain';"],
    [server, "export * from '@club/contracts';"],
    [server, "export * from 'node:fs';"],
    ['apps/server/src/db/a.ts', "export * from 'pg';"],
    ['apps/server/src/db/roles/a.ts', "export * from 'drizzle-orm/node-postgres';"],
    ['apps/server/test/integration/a.ts', "export * from 'pg';"],
    [server, "export * from './pgn/a.js';"],
    [server, "export * from './rates/table.js';"],
    [server, "export * from '../ledger/index.js';"],
    [ui, "export * from '@club/contracts';"],
    [domain, "export * from './money.js';"],
    [domain, 'export const epoch = new Date(0);'],
    [domain, "export const a = new Date('2026-01-01');"],
    [domain, "export const a = new Date('2026-01-01T00:00:00Z');"],
    [domain, "export const a = Date.parse('2026-01-01T00:00:00+08:00');"],
    [
      domain,
      "export const a = (l: Intl.DateTimeFormatOptions[]) => {\n  for (const o of l) new Intl.DateTimeFormat('en', o);\n};",
    ],
    [domain, 'export const a = (d: Date) => d.getUTCHours() + d.getTime();'],
    [domain, 'export const a = (d: Date) => d.setUTCDate(1);'],
    [domain, 'export const a = new Date(Date.UTC(2026, 0, 1));'],
    [domain, "export const a = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Manila' });"],
    [domain, "export const a = (timeZone: string) => new Intl.DateTimeFormat('en', { timeZone });"],
    [domain, "const o = { timeZone: 'UTC' };\nexport const a = new Intl.DateTimeFormat('en', o);"],
    [
      domain,
      "export const a = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en', o);",
    ],
    [domain, 'export const a = (f: Intl.DateTimeFormat, d: Date) => f.formatToParts(d);'],
    [domain, "export const a = new Intl.NumberFormat('en-PH').format(1);"],
    ['packages/domain/src/a.test.ts', "export * from 'vitest';"],
    ['packages/domain/src/a.spec.ts', "export * from 'fast-check';"],
    ['packages/domain/test/helpers.ts', "export * from 'fast-check';"],
    ['packages/domain/src/a.test.ts', "export * from '../test/helpers.js';"],
    ['packages/domain/src/a.test.ts', 'export const a = new Date(2026, 0, 1).getHours();'],
    ['packages/domain/vitest.config.ts', "export * from 'vitest/config';"],
    [web, "export const a = import.meta.glob('./**/*.ts');"],
    [web, "export const a = new URL('./logo.svg', import.meta.url);"],
    [web, "export const a = new URL('logo.svg', import.meta.url);"],
    [server, "export * from '@club/server/src/modules/ledger/index.js';"],
    ['e2e/web/a.spec.ts', "export * from '@club/contracts';"],
    [clientTest, apiClient],
  ])('%s: %s', async (file, code) => {
    expect(await ruleIds(file, code)).toEqual([]);
  });
});

/**
 * @param {string} folder
 * @param {{ name?: string, scripts?: Record<string, string>, dependencies?: object, devDependencies?: object }} manifest
 */
function manifestProblems(folder, manifest) {
  const [top, base] = folder.split('/');
  // `@club/web` would say nothing about being a test suite, so e2e packages carry a prefix.
  const name = top === 'e2e' ? `@club/e2e-${base}` : `@club/${base}`;
  const allowed = ALLOWED_IMPORTS[top === 'e2e' ? 'e2e' : folder];
  const allowedNames = allowed?.map((to) => `@club/${path.posix.basename(to)}`);
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };

  return [
    ...(manifest.name === name ? [] : [`name must be ${name}`]),
    ...(allowed ? [] : ['folder is missing from ALLOWED_IMPORTS']),
    ...['lint', 'typecheck', 'test']
      .filter((script) => !manifest.scripts?.[script])
      .map((script) => `script ${script} is missing`),
    ...Object.keys(dependencies)
      .filter((key) => key.startsWith('@club/') && !allowedNames?.includes(key))
      .map((key) => `may not depend on ${key}`),
  ];
}

describe('workspace packages', () => {
  const folders = globSync('{apps,packages,tools,e2e}/*', { cwd: root })
    .map((folder) => folder.replaceAll('\\', '/'))
    .filter((folder) => existsSync(path.join(root, folder, 'package.json')));

  it.each(folders)('%s follows the naming, script and dependency rules', (folder) => {
    const manifest = JSON.parse(readFileSync(path.join(root, folder, 'package.json'), 'utf8'));
    expect(manifestProblems(folder, manifest)).toEqual([]);
  });

  // The tests above switch type-aware linting off, so they cannot notice a file it would refuse.
  it.each(folders.filter((folder) => folder !== 'tools/eslint'))(
    '%s type-checks and lints its tests and config files',
    (folder) => {
      const tsconfig = JSON.parse(readFileSync(path.join(root, folder, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.include).toEqual(expect.arrayContaining(['src', 'test', '*.config.ts']));
    },
  );

  const scripts = { lint: 'x', typecheck: 'x', test: 'x' };

  it('accepts a correct e2e package', () => {
    const dependencies = { '@club/contracts': 'workspace:*' };
    const manifest = { name: '@club/e2e-web', scripts, dependencies };
    expect(manifestProblems('e2e/web', manifest)).toEqual([]);
  });

  it('reports every kind of problem', () => {
    const manifest = {
      name: '@club/web',
      scripts: { lint: 'x' },
      dependencies: { '@club/domain': '' },
    };
    expect(manifestProblems('e2e/web', manifest)).toEqual([
      'name must be @club/e2e-web',
      'script typecheck is missing',
      'script test is missing',
      'may not depend on @club/domain',
    ]);
  });
});
