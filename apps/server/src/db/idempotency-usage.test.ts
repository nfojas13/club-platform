import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : files(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('who writes idempotency_keys', () => {
  const src = join(__dirname, '..');
  const sources = files(src);
  const allowed = ['db/idempotency.ts', 'db/schema/platform.ts'];

  it('finds the source files', () => expect(sources.length).toBeGreaterThan(20));

  it('nothing outside idempotency.ts inserts into the table (no raw SQL, no Drizzle insert)', () => {
    const offenders = sources
      .filter((f) => !allowed.includes(relative(src, f).replaceAll('\\', '/')))
      .filter((f) => {
        const text = readFileSync(f, 'utf8');
        return (
          /insert\s+into\s+(public\.)?"?idempotency_keys/i.test(text) ||
          /\.insert\(\s*idempotencyKeys\b/.test(text)
        );
      });
    expect(offenders).toEqual([]);
  });
  it('the one writer is where it is expected', () => {
    expect(readFileSync(join(src, 'db/idempotency.ts'), 'utf8')).toMatch(
      /INSERT INTO idempotency_keys/,
    );
  });
});
