// 使用 Side-by-Side 安装的 TypeScript 7 原生 Go 编译器（typescript-7/bin/tsc）执行
// typecheck，并统一管理两项资源保护：
//   1. Go 内存软上限（GOMEMLIMIT）与非 CI 本地并发核数（GOMAXPROCS），避免单个 Go
//      编译器吃满全核或内存无界膨胀；
//   2. 本机跨 worktree 并发槽位锁（os.tmpdir()/cindy-typecheck-locks），防止多个并行
//      Agent 会话同时拉起 6~10 个 typecheck 把本机内存打满换页（CI 上默认关闭）。
//
// 环境变量覆写：
//   - CINDY_TYPECHECK_CONCURRENCY: 本机并发槽位数（0 = 禁用锁；默认 ≥48 GiB 内存为 2，否则 1）
//   - CINDY_TYPECHECK_MAX_PROCS:   本机非 CI 时的 GOMAXPROCS（默认向下取整半核，至少 2；用户显式设 GOMAXPROCS 时优先）
//   - CINDY_TYPECHECK_MEM_LIMIT_MB: 覆盖 --mem-limit-mb 指定的 GOMEMLIMIT（用户显式设 GOMEMLIMIT 时优先）
//
// CLI 用法：
//   node scripts/run-ts7-typecheck.mjs [--mem-limit-mb <MB>] [--label <名称>] [-- <tsc 参数...>]
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_POLL_MS = 250;
const HIGH_MEM_THRESHOLD_BYTES = 48 * 1024 ** 3;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function isCiEnv(env = process.env) {
  return env.CI === 'true' || env.GITHUB_ACTIONS === 'true';
}

function parseNonNegativeInt(raw) {
  if (raw === undefined || raw === '') return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : null;
}

export function resolveLocalConcurrency(env = process.env, totalMemBytes = os.totalmem()) {
  if (isCiEnv(env)) return 0;
  const explicit = parseNonNegativeInt(env.CINDY_TYPECHECK_CONCURRENCY);
  if (explicit !== null) return explicit;
  return totalMemBytes >= HIGH_MEM_THRESHOLD_BYTES ? 2 : 1;
}

export function resolveGoMaxProcs(env = process.env, cores = os.availableParallelism()) {
  if (isCiEnv(env)) return undefined;
  if (env.GOMAXPROCS) return undefined;
  const explicit = parseNonNegativeInt(env.CINDY_TYPECHECK_MAX_PROCS);
  if (explicit !== null && explicit > 0) return String(explicit);
  return String(Math.max(2, Math.floor(cores / 2)));
}

export function resolveGoMemLimit(env = process.env, limitMb) {
  if (env.GOMEMLIMIT) return undefined;
  const explicit = parseNonNegativeInt(env.CINDY_TYPECHECK_MEM_LIMIT_MB);
  const effectiveMb = explicit !== null && explicit > 0 ? explicit : limitMb;
  if (!effectiveMb || effectiveMb <= 0) return undefined;
  return `${effectiveMb}MiB`;
}

export function buildTs7Env(
  baseEnv = process.env,
  { limitMb, cores = os.availableParallelism() } = {},
) {
  // 继承来的 NODE_OPTIONS（CI 全局 8192）对 Go 二进制无意义，反而可能干扰 Node shim 启动。
  const env = { ...baseEnv, NODE_OPTIONS: '' };
  const memLimit = resolveGoMemLimit(baseEnv, limitMb);
  if (memLimit) env.GOMEMLIMIT = memLimit;
  const maxProcs = resolveGoMaxProcs(baseEnv, cores);
  if (maxProcs) env.GOMAXPROCS = maxProcs;
  return env;
}

export function resolveTs7Bin(fromUrl = import.meta.url) {
  const pkgPath = createRequire(fromUrl).resolve('typescript-7/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const relBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.tsc;
  if (!relBin) throw new Error(`typescript-7 package.json 缺少 bin.tsc 字段：${pkgPath}`);
  return path.resolve(path.dirname(pkgPath), relBin);
}

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程存在但当前用户无权限发信号；ESRCH 说明进程已退出。
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function removeEmptySlot(slotPath) {
  try {
    fs.rmdirSync(slotPath);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err?.code)) throw err;
  }
}

function releaseSlotOwner(slotPath, owner) {
  fs.rmSync(path.join(slotPath, owner), { force: true });
  removeEmptySlot(slotPath);
}

function reclaimSlot(slotPath, isPidAlive) {
  let owners;
  try {
    owners = fs.readdirSync(slotPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (owners.length === 0) {
    removeEmptySlot(slotPath);
    return;
  }
  const [owner] = owners;
  const ownerPid = Number(/^([0-9]+)-/.exec(owner)?.[1]);
  if (owners.length === 1 && Number.isSafeInteger(ownerPid) && !isPidAlive(ownerPid)) {
    releaseSlotOwner(slotPath, owner);
  }
}

export function acquireConcurrencySlot({
  maxSlots = resolveLocalConcurrency(),
  lockDir = path.join(os.tmpdir(), 'cindy-typecheck-locks'),
  label = 'typecheck',
  pid = process.pid,
  isPidAlive = defaultIsPidAlive,
  now = Date.now,
  pollMs = DEFAULT_POLL_MS,
  sleep = sleepSync,
  onWait = (msg) => console.error(msg),
} = {}) {
  if (!maxSlots || maxSlots <= 0) {
    return { slotPath: null, release() {} };
  }

  fs.mkdirSync(lockDir, { recursive: true });
  const prepared = fs.mkdtempSync(path.join(lockDir, 'claim-'));
  const owner = `${pid}-${randomUUID()}`;
  const waitStart = now();
  let loggedWait = false;
  let acquired = false;

  try {
    fs.writeFileSync(path.join(prepared, owner), '');
    while (true) {
      for (let index = 0; index < maxSlots; index++) {
        const slotPath = path.join(lockDir, `slot-${index}.lockdir`);
        reclaimSlot(slotPath, isPidAlive);
        try {
          fs.renameSync(prepared, slotPath);
        } catch (err) {
          if (['ENOTEMPTY', 'EEXIST'].includes(err?.code)) continue;
          if (process.platform === 'win32' && ['EACCES', 'EPERM'].includes(err?.code)) continue;
          throw err;
        }
        acquired = true;
        return { slotPath, release: () => releaseSlotOwner(slotPath, owner) };
      }

      if (!loggedWait && now() - waitStart >= 1000) {
        loggedWait = true;
        onWait(
          `[typecheck-lock] ${label}: 本机已有 ${maxSlots} 个 typecheck 在运行，排队等待槽位释放` +
            '（可用 CINDY_TYPECHECK_CONCURRENCY 调整并发上限）…',
        );
      }
      sleep(pollMs);
    }
  } finally {
    if (!acquired) fs.rmSync(prepared, { recursive: true, force: true });
  }
}

export function runTs7Typecheck({
  cwd = process.cwd(),
  tscArgs = [],
  limitMb,
  label = 'typecheck',
  env = process.env,
  captureStdout = false,
  lockOptions = {},
} = {}) {
  const tsc = resolveTs7Bin();
  const childEnv = buildTs7Env(env, { limitMb });
  const maxSlots = lockOptions.maxSlots ?? resolveLocalConcurrency(env);
  const slot = acquireConcurrencySlot({ ...lockOptions, maxSlots, label });

  const cleanup = () => slot.release();
  process.once('exit', cleanup);

  try {
    const run = spawnSync(process.execPath, [tsc, ...tscArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: childEnv,
      stdio: captureStdout ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'],
    });
    if (run.error) throw run.error;
    return run;
  } finally {
    process.off('exit', cleanup);
    slot.release();
  }
}

export function parseCliArgs(argv) {
  let limitMb;
  let label = 'typecheck';
  const tscArgs = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (passthrough) {
      tscArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }
    if (arg === '--mem-limit-mb') {
      const next = argv[++i];
      const parsed = parseNonNegativeInt(next);
      if (parsed === null || parsed <= 0) {
        throw new Error(`无效的 --mem-limit-mb 参数：${next ?? '(缺失)'}`);
      }
      limitMb = parsed;
      continue;
    }
    if (arg === '--label') {
      label = argv[++i] || label;
      continue;
    }
    tscArgs.push(arg);
  }

  return { limitMb, label, tscArgs };
}

function main() {
  const { limitMb, label, tscArgs } = parseCliArgs(process.argv.slice(2));
  const run = runTs7Typecheck({ cwd: process.cwd(), tscArgs, limitMb, label });
  if (run.signal) {
    console.error(`[run-ts7-typecheck] ${label}: tsc 被信号 ${run.signal} 终止（OOM 时为 SIGKILL / SIGABRT）`);
    return 1;
  }
  return run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
