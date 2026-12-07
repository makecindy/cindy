#!/usr/bin/env node

import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

import { packageNodeOptions } from './ci/package-lib.mjs';

const require = createRequire(import.meta.url);
const forgeCli = require.resolve('@electron-forge/cli/dist/electron-forge.js');
const result = spawnSync(
  process.execPath,
  [forgeCli, ...process.argv.slice(2)],
  {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_OPTIONS: packageNodeOptions(process.env),
    },
    stdio: 'inherit',
  },
);

if (result.error) {
  console.error(`Failed to start electron-forge: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
