// 跑 desktop typecheck 的一个分片，并报出它离堆上限还有多远。
//
// 堆上限只在这里定义一次：package.json 的 typecheck 脚本和 CI 都调用本脚本，
// 不再各自写 NODE_OPTIONS。tsc 的堆需求随代码量一路上涨（main 片 2026-11-13
// 实测 8.5 GiB，11-29 到 10.35 GiB，越过了当时的 10240MB 上限），涨到上限附近时
// 先是 GC 反复整理、耗时翻倍，然后随机 OOM。所以每次都带 --extendedDiagnostics
// 读出实际堆用量：超过上限的 WARN_RATIO 就在 CI 上打 warning，下次在 OOM 之前
// 就能看到该拆片了。
//
// 用法：node scripts/typecheck-shard.mjs <tsconfig 文件>
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 公开仓 ubuntu-latest runner 16 GB 内存，每个 typecheck job 只跑一个 tsc；
// 12288MB 堆下单片峰值 RSS 约 10 GB，给系统和 runner 留足余量。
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
    `[typecheck-shard] ${tsconfig}: 堆用量 ${(usedMb / 1024).toFixed(2)} GiB / ` +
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
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const run = spawnSync(
    process.execPath,
    [`--max-old-space-size=${HEAP_LIMIT_MB}`, tsc, '--noEmit', '-p', tsconfig, '--extendedDiagnostics'],
    {
      cwd: desktop,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      // 继承来的 NODE_OPTIONS（CI 全局 8192）会和命令行参数叠加，去掉以免谁覆盖谁说不清。
      env: { ...process.env, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  if (run.error) throw run.error;
  process.stdout.write(run.stdout);

  const usedMb = parseMemoryUsedMb(run.stdout);
  if (usedMb !== null) {
    const { line, overBudget } = memoryReport(tsconfig, usedMb);
    console.log(line);
    if (overBudget && process.env.GITHUB_ACTIONS === 'true') {
      console.log(
        `::warning title=Desktop typecheck 堆用量接近上限::${line}。` +
          '再涨就会 OOM，请拆分 typecheck 分片（见 apps/desktop/tsconfig.main.json 开头说明）。',
      );
    }
  }
  if (run.signal) {
    console.error(`[typecheck-shard] ${tsconfig}: tsc 被信号 ${run.signal} 终止（OOM 时为 SIGABRT）`);
    return 1;
  }
  return run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 等待 stdout 和 stderr 写完，避免管道中的诊断或堆用量报告被截断。
  process.exitCode = main();
}
