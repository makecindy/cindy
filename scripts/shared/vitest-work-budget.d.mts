import type { Plugin } from 'vitest/config';
import type { acquireLocalWorkBudget } from './local-work-budget.mjs';

export function vitestWorkBudget(options?: {
  env?: NodeJS.ProcessEnv;
  acquire?: typeof acquireLocalWorkBudget;
}): Plugin;

declare const config: { plugins: Plugin[] };
export default config;
