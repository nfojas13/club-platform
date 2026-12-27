import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `clearLoginThrottleIn` lifts a sign-in lock without checking or auditing anything, so only the
 * owner unlock and the owner recovery command, which do both, may use it.
 */
describe('who may call clearLoginThrottleIn', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return files(full);
      return full.endsWith('.ts') && !full.endsWith('.test.ts') ? [full] : [];
    });

  it('only the unlock service and the recovery command use it', () => {
    const users = files(root)
      .filter((file) => /\bclearLoginThrottleIn\b/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .sort();
    expect(users).toEqual([
      'modules/auth/index.ts',
      'modules/auth/unlock.service.ts',
      'setup/recover-owner.ts',
    ]);
  });
});
