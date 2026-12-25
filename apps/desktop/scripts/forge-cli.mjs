#!/usr/bin/env node

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { acquireLocalWorkBudget, isWorkBudgetCI } from '../../../scripts/shared/local-work-budget.mjs';
import { packageNodeOptions } from './ci/package-lib.mjs';

const require = createRequire(import.meta.url);
const forgeCli = require.resolve('@electron-forge/cli/dist/electron-forge.js');
const preloadPath = fileURLToPath(
  new URL('./ci/patch-electron-packager-unzip.cjs', import.meta.url),
);
const preloadArgs = [];
if (fs.existsSync(preloadPath)) {
  const { shouldPatchElectronPackagerUnzip } = require(preloadPath);
  if (shouldPatchElectronPackagerUnzip(process.platform, process.versions.node)) {
    preloadArgs.push('-r', preloadPath);
  }
}
const budget = ['make', 'package'].includes(process.argv[2])
  ? await acquireLocalWorkBudget({
    label: 'forge', requested: 4,
    onWait: () => console.error('[forge] 正在等待本机其他测试或编译释放并发额度…'),
  })
  : undefined;
let result;
try {
  result = spawnSync(
    process.execPath,
    [...preloadArgs, forgeCli, ...process.argv.slice(2)],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...(budget && !process.env.GOMAXPROCS && !isWorkBudgetCI()
          ? { GOMAXPROCS: String(budget.workers) } : {}),
        NODE_OPTIONS: packageNodeOptions(process.env),
      },
      stdio: 'inherit',
    },
  );
} finally {
  await budget?.release();
}

if (result.error) {
  console.error(`Failed to start electron-forge: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
