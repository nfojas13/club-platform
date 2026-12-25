import { defineConfig } from 'vitest/config';

// Coverage is reported only; there are no thresholds here.
export default defineConfig({
  test: {
    coverage: { provider: 'v8', include: ['src/**/*.ts', 'scripts/**/*.ts'], reporter: ['text'] },
  },
});
