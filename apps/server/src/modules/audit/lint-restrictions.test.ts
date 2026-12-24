import path from 'node:path';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The audit table is written only through AuditService. The ESLint rule that says so is tested
 * here, with the repository's own configuration, on code that would break it.
 */
const root = path.resolve(import.meta.dirname, '../../../../..');
const eslint = new ESLint({
  cwd: root,
  // Same configuration, without the rules that need type information (the code below has no project).
  overrideConfig: [tseslint.configs.disableTypeChecked],
});

async function messages(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === 'no-restricted-imports')
    .map((m) => m.message);
}

// The first lint loads the configuration, its plugins and the parser. That takes many times longer
// than any later one, and seconds when the other packages' checks are running: it gets a hook and
// a timeout of its own, so that the first test is not charged for it.
beforeAll(async () => {
  await messages('apps/server/src/modules/other/thing.ts', 'export const x = 1;\n');
}, 60_000);

describe('imports of the audit table', () => {
  const outside = 'apps/server/src/modules/other/thing.ts';
  it.each([
    "import { auditRepository } from '../../db/audit-repository.js';",
    "import { auditLog } from '../../db/schema/audit.js';",
    "import { auditLog } from '../../db/schema/index.js';",
    "import { auditLog } from '../../db/schema';",
  ])('refuses %s outside the data layer and the audit module', async (code) => {
    expect(await messages(outside, `${code}\nexport const x = 1;\n`)).toHaveLength(1);
  });

  it.each([
    ['apps/server/src/db/thing.ts', "import { auditLog } from './schema/audit.js';"],
    [
      'apps/server/src/modules/audit/thing.ts',
      "import { auditRepository } from '../../db/audit-repository.js';",
    ],
    ['apps/server/test/thing.ts', "import { auditLog } from '../src/db/schema/audit.js';"],
  ])('allows %s', async (file, code) => {
    expect(await messages(file, `${code}\nexport const x = 1;\n`)).toEqual([]);
  });
});
