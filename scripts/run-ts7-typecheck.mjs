import { acquireLocalWorkBudget, isWorkBudgetCI } from './shared/local-work-budget.mjs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { checkBudgetMb, runGuardedCheck } from './shared/ts7-memory.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_POLL_MS = 250;
const HIGH_MEM_THRESHOLD_BYTES = 48 * 1024 ** 3;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export const isCiEnv = isWorkBudgetCI;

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

const CGROUP_MEMORY_LIMIT_PATHS = [
  '/sys/fs/cgroup/memory.max',
  '/sys/fs/cgroup/memory/memory.limit_in_bytes',
];
const CGROUP_RESERVE_DEFAULT_MB = 4096;
const CGROUP_BUDGET_MIN_MB = 2048;

function readSelfCgroupRelativePaths(readFile = fs.readFileSync) {
  const paths = [];
  try {
    for (const line of readFile('/proc/self/cgroup', 'utf8').split('\n')) {
      const v2 = /^0::(.+)$/.exec(line);
      if (v2) {
        paths.push(v2[1]);
        continue;
      }
      const v1 = /^\d+:([^:]*):(.+)$/.exec(line);
      if (v1 && v1[1].split(',').includes('memory')) paths.push(v1[2]);
    }
  } catch {
  }
  return [...new Set(paths)];
}

export function readCgroupMemoryLimitBytes(readFile = fs.readFileSync) {
  const relatives = readSelfCgroupRelativePaths(readFile);
  const candidates = [];
  for (const relative of relatives) {
    let current = relative;
    while (true) {
      const base = current.replace(/\/+$/, '');
      candidates.push(`/sys/fs/cgroup${base}/memory.max`);
      candidates.push(`/sys/fs/cgroup/memory${base}/memory.limit_in_bytes`);
      const parent = current.replace(/[^/]+\/?$/, '');
      if (parent === current || parent === '/') break;
      current = parent;
    }
  }
  candidates.push(...CGROUP_MEMORY_LIMIT_PATHS);
  let minLimitBytes = null;
  for (const filePath of candidates) {
    try {
      const bytes = Number(readFile(filePath, 'utf8').trim());
      if (Number.isFinite(bytes) && bytes > 0 && bytes < 2 ** 59) {
        minLimitBytes = minLimitBytes === null ? bytes : Math.min(minLimitBytes, bytes);
      }
    } catch {
    }
  }
  return minLimitBytes;
}

export function resolveEffectiveMemBytes(
  totalMemBytes = os.totalmem(),
  cgroupBytes = readCgroupMemoryLimitBytes(),
) {
  if (cgroupBytes === null) return totalMemBytes;
  return Math.max(0, Math.min(totalMemBytes, cgroupBytes));
}

export function capGoMemLimitMb(limitMb, env = process.env, hostMemBytes = null) {
  if (!limitMb || limitMb <= 0) return limitMb;
  if (env.CINDY_TYPECHECK_IGNORE_CGROUP === '1') return limitMb;
  if (!Number.isFinite(hostMemBytes) || hostMemBytes === null || hostMemBytes <= 0) return limitMb;
  const reserveRaw = parseNonNegativeInt(env.CINDY_TYPECHECK_RESERVE_MB);
  const reserveMb = reserveRaw !== null && reserveRaw > 0 ? reserveRaw : CGROUP_RESERVE_DEFAULT_MB;
  const budgetMb = Math.floor(hostMemBytes / (1024 * 1024)) - reserveMb;
  if (!Number.isFinite(budgetMb)) return limitMb;
  return Math.min(limitMb, Math.max(CGROUP_BUDGET_MIN_MB, budgetMb));
}

export function resolveGoMaxProcs(env = process.env, cores = os.availableParallelism()) {
  if (isCiEnv(env)) return undefined;
  if (env.GOMAXPROCS) return undefined;
  const explicit = parseNonNegativeInt(env.CINDY_TYPECHECK_MAX_PROCS);
  if (explicit !== null && explicit > 0) return String(explicit);
  return String(Math.max(2, Math.floor(cores / 2)));
}

export function resolveGoMemLimit(env = process.env, limitMb, hostMemBytes = null) {
  if (env.GOMEMLIMIT) return undefined;
  const explicit = parseNonNegativeInt(env.CINDY_TYPECHECK_MEM_LIMIT_MB);
  const requestedMb = explicit !== null && explicit > 0 ? explicit : limitMb;
  const effectiveMb = capGoMemLimitMb(requestedMb, env, hostMemBytes);
  if (!effectiveMb || effectiveMb <= 0) return undefined;
  return `${effectiveMb}MiB`;
}

export function buildTs7Env(
  baseEnv = process.env,
  { limitMb, cores = os.availableParallelism(), hostMemBytes = null } = {},
) {
  const env = { ...baseEnv, NODE_OPTIONS: '' };
  const memLimit = resolveGoMemLimit(baseEnv, limitMb, hostMemBytes);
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

export async function runDirectTs7Check(tscArgs) {
  if (!checkBudgetMb(tscArgs, process.env, os.totalmem())) return false;
  const run = await runTs7Typecheck({ tscArgs });
  process.exitCode = run.status ?? 1;
  return true;
}

export async function runTs7Typecheck({
  cwd = process.cwd(),
  tscArgs = [],
  limitMb,
  label = 'typecheck',
  env = process.env,
  captureStdout = false,
  lockOptions = {},
} = {}) {
  const tsc = resolveTs7Bin();
  const hostMemBytes = isCiEnv(env) ? null : resolveEffectiveMemBytes();
  const budgetMb = checkBudgetMb(tscArgs, env, hostMemBytes);
  const childEnv = buildTs7Env(env, { limitMb, hostMemBytes });
  if (budgetMb && !env.GOMEMLIMIT) {
    const softMb = Math.max(1, Math.floor(budgetMb * 0.75));
    const requested = Number.parseInt(childEnv.GOMEMLIMIT, 10);
    childEnv.GOMEMLIMIT = `${Math.min(requested || softMb, softMb)}MiB`;
  }
  const maxSlots = lockOptions.maxSlots ?? resolveLocalConcurrency(env, hostMemBytes ?? undefined);
  const slot = acquireConcurrencySlot({ ...lockOptions, maxSlots, label });

  const cleanup = () => slot.release();
  process.once('exit', cleanup);

  let budget;
  try {
    if (maxSlots > 0 && !tscArgs.some(arg => ['--watch', '-w'].includes(arg))) {
      budget = await acquireLocalWorkBudget({
        label: 'typecheck',
        requested: parseNonNegativeInt(childEnv.GOMAXPROCS) || 1,
        env,
        onWait: () => console.error('[typecheck] 正在等待本机其他测试或编译释放并发额度…'),
      });
      if (!env.GOMAXPROCS && !env.CINDY_TYPECHECK_MAX_PROCS) childEnv.GOMAXPROCS = String(budget.workers);
    }
    if (budgetMb) {
      const resolver = pathToFileURL(path.resolve(path.dirname(tsc), '../lib/getExePath.js'));
      const { default: getExePath } = await import(resolver.href);
      return await runGuardedCheck(getExePath(), tscArgs, { cwd, env: childEnv, budgetMb, captureStdout });
    }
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
    await budget?.release();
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

async function main() {
  const { limitMb, label, tscArgs } = parseCliArgs(process.argv.slice(2));
  const run = await runTs7Typecheck({ cwd: process.cwd(), tscArgs, limitMb, label });
  if (run.signal) {
    console.error(`[run-ts7-typecheck] ${label}: tsc 被信号 ${run.signal} 终止（OOM 时为 SIGKILL / SIGABRT）`);
    return 1;
  }
  return run.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
