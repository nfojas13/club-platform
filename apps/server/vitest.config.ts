import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Need the local PostgreSQL: run them with `pnpm test:integration`.
    exclude: ['test/integration/**', '**/node_modules/**'],
    // Unit tests alone; most of the server is covered by the integration run.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text'],
      reportsDirectory: 'coverage/unit',
    },
  },
});
