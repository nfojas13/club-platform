import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A setting changed for the whole session (is_local false) would stay on a pooled connection and
 * could switch off a guard for the next request (club.keep_session, club.app_role). Server source
 * may call set_config only with a literal true as the third argument.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(ts|sql)$/.test(name) && !name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('set_config usage in server source', () => {
  const root = join(__dirname, '..', '..');
  const files = [...sourceFiles(join(root, 'src')), ...sourceFiles(join(root, 'migrations'))];

  it('finds the source files', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('never calls set_config with is_local other than the literal true', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/set_config\s*\(([^)]*)\)/gi)) {
        const args = (m[1] ?? '').split(',').map((a) => a.trim());
        if (args.length !== 3 || args[2] !== 'true') offenders.push(`${file}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('does not use SET without LOCAL in server source', () => {
    const offenders: string[] = [];
    for (const file of files.filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/['"`]\s*SET\s+(?!LOCAL\b)(SESSION\s+)?\w+\s*(=|TO)\b/g)) {
        offenders.push(`${file}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
