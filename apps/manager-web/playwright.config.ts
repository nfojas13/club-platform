/// <reference types="node" />
import { defineConfig, devices } from '@playwright/test';

// End-to-end tests of the built app against a real API, worker and database of their own (P1-34).
// They need the local PostgreSQL and a build: `pnpm test:e2e` at the repository root. Never part of
// `pnpm test`. See README.md.
const ci = process.env.CI !== undefined;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  globalSetup: './e2e/global-setup.ts',
  // One database and one client address for all tests.
  workers: 1,
  retries: 0,
  forbidOnly: ci,
  timeout: 90_000,
  // The whole run, so that a hang ends with a report and not with the CI job's limit.
  globalTimeout: 15 * 60_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  outputDir: './test-results',
  // The address is set by global setup; the workers, which read this file again, inherit it.
  // A trace holds passwords and tokens (of a throwaway database): kept locally, never made in CI.
  use: { baseURL: process.env.E2E_BASE_URL, trace: ci ? 'off' : 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    // 360 x 740, with touch.
    // The seed guard is a command, not a screen: once is enough.
    { name: 'phone', use: { ...devices['Galaxy S8'] }, testIgnore: '**/seed-guard.e2e.ts' },
  ],
});
