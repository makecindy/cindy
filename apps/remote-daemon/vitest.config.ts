import { vitestWorkBudget } from '../../scripts/shared/vitest-work-budget.mjs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [vitestWorkBudget()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.e2e.test.ts'],
  },
});
