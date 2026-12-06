// 跑 desktop typecheck 的一个分片，并报出它离内存上限还有多远。
//
// 底层调用 Side-by-Side 安装的 TypeScript 7 原生 Go 编译器（typescript-7/bin/tsc），
// 保留旧版 typescript 5.x 给仓内直接调用 JS Compiler API 的脚本与测试。
// 内存上限与本机跨 worktree 并发锁由 scripts/run-ts7-typecheck.mjs 统一施加
// （Go 侧走 GOMEMLIMIT，不再靠 NODE_OPTIONS=--max-old-space-size）。每次仍带
// --extendedDiagnostics 读出实际内存用量：超过上限的 WARN_RATIO 就在 CI 上打 warning，
// 下次在 OOM 之前就能看到该拆片了。
//
// 用法：node scripts/typecheck-shard.mjs <tsconfig 文件>
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runTs7Typecheck } from '../../../scripts/run-ts7-typecheck.mjs';

// 公开仓 ubuntu-latest runner 16 GB 内存，每个 typecheck job 只跑一个 tsc；
// 12288 MiB 软上限下单片峰值 RSS 约 6~9 GiB，给系统和 runner 留足余量。
export const HEAP_LIMIT_MB = 12288;
export const WARN_RATIO = 0.85;

/** 从 --extendedDiagnostics 输出里取 `Memory used: 10858093K`，返回 MB；没有则 null。 */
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

function main() {
  const tsconfig = process.argv[2];
  if (!tsconfig) {
    console.error('用法：node scripts/typecheck-shard.mjs <tsconfig 文件>');
    return 2;
  }
  const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const run = runTs7Typecheck({
    cwd: desktop,
    tscArgs: ['--noEmit', '-p', tsconfig, '--extendedDiagnostics'],
    limitMb: HEAP_LIMIT_MB,
    label: `desktop:${tsconfig}`,
    captureStdout: true,
  });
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
  // 等待 stdout 和 stderr 写完，避免管道中的诊断或内存用量报告被截断。
  process.exitCode = main();
}
