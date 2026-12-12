import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { acquireConcurrencySlot, resolveLocalConcurrency, runTs7Typecheck } from '../../../scripts/run-ts7-typecheck.mjs';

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

export async function checkDesktopShard(desktop, tsconfig, env = process.env) {
  const label = 'desktop:' + tsconfig;
  const diagnostics = ['--noEmit', '--extendedDiagnostics'];
  let writer;
  if (resolveLocalConcurrency(env) > 0) {
    const project = path.resolve(fs.realpathSync(desktop), tsconfig);
    const key = createHash('sha256').update(project).digest('hex').slice(0, 24);
    const cache = path.join(desktop, 'node_modules', '.cache', 'cindy-typecheck', key);
    try {
      writer = acquireConcurrencySlot({
        maxSlots: 1,
        lockDir: cache,
        label,
        onWait: () => console.error('[typecheck] 正在等待当前工作树的同一分片完成，以复用增量检查结果…'),
      });
    } catch (error) {
      if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    }
  }
  try {
    const tscArgs = writer
      ? ['--build', tsconfig, '--incremental', ...diagnostics]
      : ['-p', tsconfig, ...diagnostics];
    return await runTs7Typecheck({
      cwd: desktop, tscArgs, env, limitMb: HEAP_LIMIT_MB, label, captureStdout: true,
    });
  } finally {
    writer?.release();
  }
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
  if (run.status === 0 && /^Files:\s+0\s*$/m.test(run.stdout)) {
    console.log(`[typecheck-shard] ${tsconfig}: 输入未变，复用已有类型检查结果`);
  } else if (usedMb !== null) {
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
