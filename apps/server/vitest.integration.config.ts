import { defineConfig } from 'vitest/config';

// Integration tests need the local PostgreSQL (docker compose up -d --wait). They are never part of
// `pnpm test`, and they fail, not skip, when the database cannot be reached.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.int.test.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // One file at a time: they share one PostgreSQL server and create databases and roles.
    fileParallelism: false,
    // Reported only. Code that a test runs in a child process is not counted.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text'],
      reportsDirectory: 'coverage/integration',
    },
  },
});
