import { spawnSync } from 'node:child_process';

// Node treats arguments after the first test path as test paths, not runner flags.
// Put the forwarded flags before the shared globs and let Node expand the globs on every OS.
const result = spawnSync(process.execPath, [
  '--import', './src/loaders/test-region.mjs',
  '--import', 'tsx',
  '--import', './src/loaders/register-raw.mjs',
  '--test',
  ...process.argv.slice(2),
  'src/**/*.test.mjs',
  'src/**/*.test.ts',
], { stdio: 'inherit' });

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
