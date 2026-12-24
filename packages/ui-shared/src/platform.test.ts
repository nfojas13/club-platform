/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// Lint already refuses DOM globals and react-dom, react-native and expo. This is stricter: shipped
// code may import only its own files and the contract, so nothing platform specific slips in.
it('shipped code imports only itself, @club/contracts and zod', () => {
  const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.ts') && !file.endsWith('.test.ts'),
  );
  const foreign = sources.flatMap((file) =>
    [
      ...readFileSync(path.join(import.meta.dirname, file), 'utf8').matchAll(
        /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"]([^'"]+)['"]/g,
      ),
    ]
      .map((match) => match[1] ?? '')
      .filter(
        (specifier) =>
          !specifier.startsWith('.') && specifier !== '@club/contracts' && specifier !== 'zod',
      )
      .map((specifier) => `${file}: ${specifier}`),
  );
  expect(sources.length).toBeGreaterThan(10);
  expect(foreign).toEqual([]);
});
