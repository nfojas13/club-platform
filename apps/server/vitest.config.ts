import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Need the local PostgreSQL: run them with `pnpm test:integration`.
    exclude: ['test/integration/**', '**/node_modules/**'],
  },
});
