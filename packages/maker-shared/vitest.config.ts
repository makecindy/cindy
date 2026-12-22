import { vitestWorkBudget } from '../../scripts/shared/vitest-work-budget.mjs';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [vitestWorkBudget()],
  test: {
    forceRerunTriggers: [
      ...configDefaults.forceRerunTriggers,
      '**/src/__tests__/fingerprints/**',
    ],
  },
});
