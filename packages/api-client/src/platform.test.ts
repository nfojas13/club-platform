/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// As in ui-shared: shipped code imports only itself and the contract, so it runs in Hermes too.
it('shipped code imports only itself and @club/contracts', () => {
  const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.startsWith('test'),
  );
  const foreign = sources.flatMap((file) =>
    [
      ...readFileSync(path.join(import.meta.dirname, file), 'utf8').matchAll(
        /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"]([^'"]+)['"]/g,
      ),
    ]
      .map((match) => match[1] ?? '')
      .filter((specifier) => !specifier.startsWith('.') && specifier !== '@club/contracts')
      .map((specifier) => `${file}: ${specifier}`),
  );
  expect(sources.length).toBeGreaterThan(8);
  expect(foreign).toEqual([]);
});
