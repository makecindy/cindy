import { vitestWorkBudget } from '../../scripts/shared/vitest-work-budget.mjs';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  plugins: [vitestWorkBudget()],
  test: { environment: 'node', include: ['src/__tests__/*.test.ts'], testTimeout: 10_000, hookTimeout: 10_000 },
});
