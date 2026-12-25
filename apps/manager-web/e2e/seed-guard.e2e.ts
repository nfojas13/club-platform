// The demo data is loaded by a script in the tests, and the command a person runs still insists on a
// person. Runs in one project only (playwright.config.ts).
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

test('db:seed still refuses when nobody is at a terminal', () => {
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const run = spawnSync(
    process.execPath,
    [path.resolve(app, '../server/dist/setup/seed.main.js')],
    {
      env: { ...process.env, NODE_ENV: 'test' },
      input: 'E2E Club\n',
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('interactive terminal');
});
