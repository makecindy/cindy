import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isCiEnv,
  resolveEffectiveMemBytes,
  resolveLocalConcurrency,
} from '../../../scripts/run-ts7-typecheck.mjs';

export const DESKTOP_TYPECHECK_SHARDS = Object.freeze([
  'tsconfig.renderer.json',
  'tsconfig.renderer-tests.json',
  'tsconfig.renderer-tests-b.json',
  'tsconfig.renderer-tests-c.json',
  'tsconfig.main.json',
  'tsconfig.main-tests.json',
  'tsconfig.main-tests-b.json',
]);

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveTypecheckShardConcurrency({
  env = process.env,
  totalMemBytes = resolveEffectiveMemBytes(),
  shardCount = DESKTOP_TYPECHECK_SHARDS.length,
} = {}) {
  if (isCiEnv(env)) return 1;
  const limit = resolveLocalConcurrency(env, totalMemBytes);
  if (limit === 0) return Math.max(1, shardCount);
  return Math.max(1, Math.min(shardCount, limit));
}

function runNodeScript(
  scriptRelPath,
  args = [],
  { cwd = DESKTOP_ROOT, env = process.env, streamOutput = false } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptRelPath, ...args], {
      cwd,
      env,
      stdio: streamOutput ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    if (!streamOutput) {
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }
    child.once('error', reject);
    child.once('close', (status, signal) => {
      resolve({ status: status ?? 1, signal, stdout, stderr });
    });
  });
}

export async function runDesktopTypecheckShards({
  shards = DESKTOP_TYPECHECK_SHARDS,
  concurrency = resolveTypecheckShardConcurrency(),
  runShard = (tsconfig) =>
    runNodeScript('scripts/typecheck-shard.mjs', [tsconfig], {
      streamOutput: concurrency === 1,
    }),
  onShardComplete = (result) => {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  },
} = {}) {
  const limit = Math.max(1, Math.min(shards.length, Math.floor(concurrency)));
  const results = new Array(shards.length);
  let nextIndex = 0;

  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= shards.length) return;
      const tsconfig = shards[index];
      const result = await runShard(tsconfig, index);
      results[index] = { tsconfig, ...result };
      onShardComplete(results[index]);
    }
  });

  await Promise.all(workers);
  return results;
}

async function main() {
  const check = await runNodeScript('scripts/check-typecheck-shards.mjs', [], {
    streamOutput: true,
  });
  if (check.signal || check.status !== 0) {
    return check.status || 1;
  }

  const concurrency = resolveTypecheckShardConcurrency();
  const results = await runDesktopTypecheckShards({ concurrency });
  const failed = results.find((result) => result.signal || result.status !== 0);
  if (!failed) return 0;
  return failed.status || 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
