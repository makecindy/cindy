// These tool regressions use node:test, including real temporary-file/process
// boundaries. Keep them out of Vitest while running the complete set in CI.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
export const performanceTestDirectories = [
  'apps/desktop/scripts/performance-benchmark',
  'packages/maker-core/scripts/performance',
];

export function discoverPerformanceNodeTests(repoRoot = root) {
  return performanceTestDirectories.flatMap(directory =>
    readdirSync(path.join(repoRoot, directory), { recursive: true })
      .filter(file => file.endsWith('.test.mjs'))
      .filter(file => /\bfrom\s*['"]node:test['"]/.test(readFileSync(path.join(repoRoot, directory, file), 'utf8')))
      .map(file => path.join(directory, file).replaceAll('\\', '/')),
  ).sort();
}

export function runPerformanceTests(repoRoot = root) {
  const files = discoverPerformanceNodeTests(repoRoot);
  if (!files.length) throw new Error('No performance Node tests discovered');
  // tsx resolves production TypeScript extensionless imports on Node 22.
  // One child at a time bounds process/browser fixtures independently of CPU count.
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', ...files], {
    cwd: repoRoot, stdio: 'inherit', windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runPerformanceTests();
}
