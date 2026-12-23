import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTs7Typecheck } from '../../../scripts/run-ts7-typecheck.mjs';

export const HEAP_LIMIT_MB = 12288;
export const WARN_RATIO = 0.85;

export function parseMemoryUsedMb(output) {
  const match = /^Memory used:\s+(\d+)K\s*$/m.exec(output);
  return match ? Number(match[1]) / 1024 : null;
}

export function memoryReport(tsconfig, usedMb, limitMb = HEAP_LIMIT_MB) {
  const ratio = usedMb / limitMb;
  const line =
    `[typecheck-shard] ${tsconfig}: 内存用量 ${(usedMb / 1024).toFixed(2)} GiB / ` +
    `上限 ${(limitMb / 1024).toFixed(0)} GiB（${(ratio * 100).toFixed(0)}%）`;
  return { line, overBudget: ratio > WARN_RATIO };
}

export function checkDesktopShard(desktop, tsconfig, env = process.env) {
  return runTs7Typecheck({
    cwd: desktop,
    tscArgs: ['--noEmit', '-p', tsconfig, '--extendedDiagnostics'],
    env,
    limitMb: HEAP_LIMIT_MB,
    label: `desktop:${tsconfig}`,
    captureStdout: true,
  });
}

async function main() {
  const tsconfig = process.argv[2];
  if (!tsconfig) {
    console.error('用法：node scripts/typecheck-shard.mjs <tsconfig 文件>');
    return 2;
  }
  const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const run = await checkDesktopShard(desktop, tsconfig);
  process.stdout.write(run.stdout);

  const usedMb = parseMemoryUsedMb(run.stdout);
  if (usedMb !== null) {
    const { line, overBudget } = memoryReport(tsconfig, usedMb);
    console.log(line);
    if (overBudget && process.env.GITHUB_ACTIONS === 'true') {
      console.log(
        `::warning title=Desktop typecheck 内存用量接近上限::${line}。` +
          '再涨就会 OOM，请拆分 typecheck 分片（见 apps/desktop/tsconfig.main.json 开头说明）。',
      );
    }
  }
  if (run.signal) {
    console.error(`[typecheck-shard] ${tsconfig}: tsc 被信号 ${run.signal} 终止（OOM 时为 SIGKILL / SIGABRT）`);
    return 1;
  }
  return run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
