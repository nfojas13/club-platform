import { defineConfig } from 'vitest/config';

// Plain logic only, so the tests need no React Native runtime, emulator or Android SDK.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    coverage: { include: ['src/**/*.ts'] },
  },
});
