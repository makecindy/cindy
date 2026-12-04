import { configDefaults, defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { discoverPerformanceNodeTests } from '../../scripts/performance-tests.mjs';

const packagePrefix = 'packages/maker-core/';
// The required performance test job runs these files with Node's test runner.
const performanceNodeTests = discoverPerformanceNodeTests(fileURLToPath(new URL('../../', import.meta.url)))
  .filter(file => file.startsWith(packagePrefix))
  .map(file => file.slice(packagePrefix.length));

export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ...performanceNodeTests] },
});
