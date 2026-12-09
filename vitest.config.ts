import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'html', 'lcov'],
      include: ['server/**/*.ts', 'lib/**/*.ts'],
      exclude: ['server/index.ts', 'server/worker.ts', '**/*.d.ts'],
    },
  },
});
