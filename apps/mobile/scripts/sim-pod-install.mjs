// 有界 pod install:sim-rebuild.mjs 的 pod 执行层,独立成模块以便单测。
//
// 为什么不是"总时长超时":fresh worktree 的 pod install 可能要下载 ~90MB 的
// RN prebuilt 产物,慢网络(实测 ~70KB/s)下合法耗时 20 分钟以上,按总时长杀会
// 误杀慢但在推进的下载。挂死(实测过 CDN 连接停在 CLOSE_WAIT 干等 20 分钟)的
// 特征是"没有任何输出":curl 下载、CocoaPods 安装日志都会持续产生 stdout/stderr。
// 所以这里用**输出空转看门狗**——连续 idleTimeoutMs 无任何输出才 SIGKILL,
// 把"无限等"变成"分钟级失败",同时不影响慢速但健康的下载。
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export const COCOAPODS_SETUP_HINT = '已查过当前 PATH 和用户 gem 目录（Gem.user_dir/bin）。pod=missing 才表示未安装，请按 docs/dev-rules/environment-setup.md 的 iOS 工具链说明准备 CocoaPods：已有 Homebrew 可用 brew install cocoapods，否则使用独立 Ruby 的 gem install cocoapods --user-install。pod=failed 或 timeout 表示已找到但运行失败，先修复现有安装。';

const probeOptions = (env) => ({
  env: { ...env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
  killSignal: 'SIGKILL',
});

// `gem install --user-install` 把 pod 放进用户 gem 目录,但 Agent 子进程的 PATH 通常不含它,
// 只看 PATH 会把已装好的 CocoaPods 误判成未安装。只读探测;追加到 PATH 末尾,不遮蔽已有命令。
/** @param {{ env?: NodeJS.ProcessEnv, run?: typeof execFileSync, exists?: (path: string) => boolean }} options */
export function withUserGemPodOnPath({ env = process.env, run = execFileSync, exists = existsSync } = {}) {
  try {
    run('pod', ['--version'], probeOptions(env));
    return env;
  } catch (error) {
    if (error.code !== 'ENOENT') return env;
  }
  let userDir;
  try {
    userDir = run('ruby', ['-r', 'rubygems', '-e', 'puts Gem.user_dir'], probeOptions(env)).trim();
  } catch {
    return env;
  }
  if (!userDir) return env;
  const binDir = join(userDir, 'bin');
  if (!exists(join(binDir, 'pod'))) return env;
  return { ...env, PATH: env.PATH ? `${env.PATH}${delimiter}${binDir}` : binDir };
}

// Agent 子进程的 PATH 常不含 ~/.cargo/bin（rustup 默认安装位置），导致 prebuild 期
// packages/agent-net-native/build-ios.mjs 找不到 cargo。只读探测；追加到 PATH 末尾，
// 不遮蔽已有命令，也不改写显式传入的 CARGO。
/** @param {{ env?: NodeJS.ProcessEnv, run?: typeof execFileSync, exists?: (path: string) => boolean, homeDir?: string, platform?: NodeJS.Platform }} options */
export function withUserCargoOnPath({
  env = process.env,
  run = execFileSync,
  exists = existsSync,
  homeDir = homedir(),
  platform = process.platform,
} = {}) {
  if (env.CARGO?.trim()) return env;
  try {
    run('cargo', ['--version'], probeOptions(env));
    return env;
  } catch (error) {
    if (error.code !== 'ENOENT') return env;
  }
  const cargoHome = env.CARGO_HOME?.trim() || (homeDir ? join(homeDir, '.cargo') : '');
  if (!cargoHome) return env;
  const binDir = join(cargoHome, 'bin');
  const cargoBin = join(binDir, platform === 'win32' ? 'cargo.exe' : 'cargo');
  if (!exists(cargoBin)) return env;
  return { ...env, PATH: env.PATH ? `${env.PATH}${delimiter}${binDir}` : binDir };
}

// Only call after a cache miss: installing a compatible cached app does not need CocoaPods.
// Version/SDK probes are read-only; never install tools or accept Xcode licenses here.
/** @param {{ env?: NodeJS.ProcessEnv, run?: (command: string, args: string[], options: import('node:child_process').ExecFileSyncOptionsWithStringEncoding) => string }} options */
export function inspectIOSBuildTools({ env = process.env, run = execFileSync } = {}) {
  const checks = [
    ['xcodebuild', ['-version']],
    ['xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']],
    ['pod', ['--version']],
  ].map(([tool, args]) => {
    try {
      run(tool, args, probeOptions(env));
      return { tool, healthy: true, code: 'ready' };
    } catch (error) {
      // Do not return arbitrary child output or environment values in the receipt.
      return { tool, healthy: false, code: error.code === 'ENOENT' ? 'missing'
        : error.code === 'ETIMEDOUT' ? 'timeout' : 'failed' };
    }
  });
  return { healthy: checks.every((check) => check.healthy), checks };
}

// 连续无输出判挂死的窗口。CocoaPods 有静默阶段(依赖解析、Generating Pods
// project),实测在分钟级以内;5 分钟静默基本只剩死连接一种解释。
export const POD_IDLE_TIMEOUT_MS = 5 * 60_000;

// 跨 worktree 串行化 pod install：CocoaPods 的 Downloader::Cache#ensure_matching_version
// 会无锁截断并重写 ~/Library/Caches/CocoaPods/Pods/VERSION，多 worktree 并发跑
// pod install 时另一进程可能读到空 VERSION 并误删整个共享缓存目录。
export const POD_LOCK_TIMEOUT_MS = 20 * 60_000;
export const POD_LOCK_POLL_INTERVAL_MS = 500;
export const POD_LOCK_STALE_GRACE_MS = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

export function defaultPodInstallLockDir(env = process.env) {
  const home = env.HOME?.trim() || homedir();
  return join(home, 'Library/Caches/xdt-maker/pod-install.lock');
}

function readLockOwner(lockDir) {
  try {
    const raw = readFileSync(join(lockDir, 'owner.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      typeof parsed?.token === 'string' &&
      parsed.token.length > 0
    ) {
      return parsed;
    }
  } catch {
    // Lock dir may have just been created or already removed.
  }
  return null;
}

function writeLockOwner(lockDir, owner) {
  writeFileSync(join(lockDir, 'owner.json'), `${JSON.stringify(owner)}\n`);
}

function lockDirAgeMs(dir) {
  try {
    return Date.now() - statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

function tryReclaimStaleLock(lockDir, expectedToken, staleGraceMs, isPidAlive) {
  const reclaimDir = `${lockDir}.reclaim`;
  try {
    mkdirSync(reclaimDir);
  } catch (error) {
    if (error?.code === 'EEXIST' && lockDirAgeMs(reclaimDir) >= staleGraceMs) {
      rmSync(reclaimDir, { recursive: true, force: true });
    }
    return false;
  }
  try {
    const currentOwner = readLockOwner(lockDir);
    if (expectedToken !== null) {
      if (currentOwner?.token !== expectedToken || isPidAlive(currentOwner.pid)) {
        return false;
      }
    } else if (currentOwner !== null || lockDirAgeMs(lockDir) < staleGraceMs) {
      return false;
    }
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(reclaimDir, { recursive: true, force: true });
  }
}

/**
 * 串行化跨 worktree 的 pod install，避免并发读写 CocoaPods 共享缓存。
 * 持锁进程异常退出（含 SIGKILL）时按 PID 存活检测自动回收陈旧锁。
 *
 * @template T
 * @param {(context: { setProcessPid: (pid: number) => void }) => Promise<T>} fn
 * @param {{
 *   lockDir?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   iosDir?: string,
 *   log?: { log?: (message: string) => void, warn?: (message: string) => void },
 *   timeoutMs?: number,
 *   pollIntervalMs?: number,
 *   staleGraceMs?: number,
 *   isPidAlive?: (pid: number) => boolean,
 * }} [options]
 * @returns {Promise<T>}
 */
export async function withPodInstallLock(fn, {
  lockDir,
  env = process.env,
  iosDir = '',
  log = console,
  timeoutMs = POD_LOCK_TIMEOUT_MS,
  pollIntervalMs = POD_LOCK_POLL_INTERVAL_MS,
  staleGraceMs = POD_LOCK_STALE_GRACE_MS,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const targetDir = lockDir === undefined ? defaultPodInstallLockDir(env) : lockDir;
  const noOpContext = { setProcessPid() {} };
  if (!targetDir) return await fn(noOpContext);

  try {
    mkdirSync(dirname(targetDir), { recursive: true });
  } catch (error) {
    log.warn?.(`  无法创建 CocoaPods 锁目录(${error.code ?? error.message})，跳过并发互斥直接执行。`);
    return await fn(noOpContext);
  }

  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let announcedWait = false;
  let lastOwner = null;

  while (true) {
    let acquired = false;
    try {
      mkdirSync(targetDir);
      acquired = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        log.warn?.(`  无法获取 CocoaPods 缓存锁(${error.code ?? error.message})，跳过并发互斥直接执行。`);
        return await fn(noOpContext);
      }
    }

    if (acquired) {
      const owner = {
        pid: process.pid,
        token,
        iosDir,
        startedAt: new Date().toISOString(),
      };
      try {
        writeLockOwner(targetDir, owner);
        return await fn({
          setProcessPid(pid) {
            if (!Number.isInteger(pid) || pid <= 0) return;
            owner.pid = pid;
            writeLockOwner(targetDir, owner);
          },
        });
      } finally {
        const current = readLockOwner(targetDir);
        if (!current || current.token === token) {
          rmSync(targetDir, { recursive: true, force: true });
        }
      }
    }

    const owner = readLockOwner(targetDir);
    if (owner) {
      lastOwner = owner;
      if (!isPidAlive(owner.pid)) {
        if (tryReclaimStaleLock(targetDir, owner.token, staleGraceMs, isPidAlive)) {
          continue;
        }
      }
    } else if (existsSync(targetDir) && lockDirAgeMs(targetDir) >= staleGraceMs) {
      if (tryReclaimStaleLock(targetDir, null, staleGraceMs, isPidAlive)) {
        continue;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const holder = lastOwner ? `（持有者 PID ${lastOwner.pid}）` : '';
      throw new Error(`等待 CocoaPods 缓存锁超时(${Math.round(timeoutMs / 1000)}s)${holder}`);
    }
    if (!announcedWait) {
      const holder = owner ? `（PID ${owner.pid}）` : '';
      log.log?.(`  另一个任务正在运行 pod install${holder}，等待释放 CocoaPods 缓存锁…`);
      announcedWait = true;
    }
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}

/**
 * 跑一次 `pod install [args]`,带输出空转看门狗。
 * 输出透传到 stdout/stderr(可注入,便于测试);任何 stdout/stderr 活动都会
 * 重置看门狗。空转超时 SIGKILL 并 reject(error.idleKilled = true)。
 *
 * @param {{
 *   iosDir: string,
 *   args?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   idleTimeoutMs?: number,
 *   podBin?: string,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 * }} input
 * @returns {Promise<void>}
 */
export function runPodInstallOnce({
  iosDir,
  args = [],
  env = process.env,
  idleTimeoutMs = POD_IDLE_TIMEOUT_MS,
  podBin = 'pod',
  stdout = process.stdout,
  stderr = process.stderr,
  onSpawn,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    // detached:让 pod 拿到自己的进程组。pod(ruby)会 spawn curl 等子进程下载
    // 产物,挂死时只 SIGKILL ruby 会留下持有 stdout/stderr 管道的孤儿 curl,
    // 既没杀干净又让 'close' 事件永不触发(CI 实测卡到测试超时)。组杀 + 按
    // 'exit'(进程终止即触发,不等管道)结算,孤儿进程无法阻塞收尾。
    const detached = process.platform !== 'win32';
    const child = spawn(podBin, ['install', ...args], {
      cwd: iosDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached,
    });
    onSpawn?.(child.pid);
    let lastActivityAt = Date.now();
    let idleKilled = false;
    let terminatedBySignal = null;
    let settled = false;
    child.stdout.on('data', (chunk) => {
      lastActivityAt = Date.now();
      stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      lastActivityAt = Date.now();
      stderr.write(chunk);
    });
    const killWholeGroup = () => {
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // 进程组可能已消失;退回单进程 kill。
        }
      }
      child.kill('SIGKILL');
    };
    const signalHandlers = [];
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const handler = () => {
        terminatedBySignal = signal;
        killWholeGroup();
      };
      signalHandlers.push([signal, handler]);
      process.once(signal, handler);
    }
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivityAt >= idleTimeoutMs) {
        idleKilled = true;
        killWholeGroup();
      }
    }, Math.max(50, Math.min(10_000, Math.floor(idleTimeoutMs / 4))));
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      for (const [signal, handler] of signalHandlers) {
        process.removeListener(signal, handler);
      }
      child.stdout.destroy();
      child.stderr.destroy();
      fn();
    };
    child.on('error', (error) => {
      settle(() => rejectPromise(error));
    });
    child.on('exit', (code, signal) => {
      settle(() => {
        if (code === 0) {
          resolvePromise();
          return;
        }
        const label = `pod install${args.length ? ` ${args.join(' ')}` : ''}`;
        const error = new Error(idleKilled
          ? `${label} 连续 ${Math.round(idleTimeoutMs / 1000)}s 无输出,按挂死处理(已 SIGKILL 进程组)`
          : `${label} 失败(${signal ?? `exit ${code}`})`);
        error.idleKilled = idleKilled;
        error.cancelled = Boolean(terminatedBySignal);
        error.terminationSignal = terminatedBySignal;
        rejectPromise(error);
      });
    });
  });
}

/**
 * sim-rebuild 用的完整 pod install 策略:
 * 1. 先不带 --repo-update 用本地 specs(绝大多数情况足够,也不打 CDN 的 repo 更新);
 * 2. 失败(含空转挂死)再带 --repo-update 重试一次;
 * 两次都在空转看门狗下运行。LANG/LC_ALL 显式给 UTF-8:agent 终端里 LANG 常为空,
 * CocoaPods 的 unicode_normalize 会抛 Encoding::CompatibilityError。
 * `pod` 不存在时抛 error.podMissing = true,调用方给安装指引。
 *
 * @param {{
 *   iosDir: string,
 *   env?: NodeJS.ProcessEnv,
 *   idleTimeoutMs?: number,
 *   podBin?: string,
 *   log?: { log?: (message: string) => void, warn?: (message: string) => void },
 *   lockDir?: string | null,
 *   lockTimeoutMs?: number,
 *   lockPollIntervalMs?: number,
 *   lockStaleGraceMs?: number,
 *   isPidAlive?: (pid: number) => boolean,
 * }} input
 * @returns {Promise<void>}
 */
export async function podInstallBounded({
  iosDir,
  env = process.env,
  idleTimeoutMs,
  podBin,
  log = console,
  lockDir,
  lockTimeoutMs,
  lockPollIntervalMs,
  lockStaleGraceMs,
  isPidAlive,
}) {
  const podEnv = { ...env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  const once = (args, setProcessPid) => runPodInstallOnce({
    iosDir, args, env: podEnv, idleTimeoutMs, podBin, onSpawn: setProcessPid,
  });
  await withPodInstallLock(async ({ setProcessPid }) => {
    try {
      await once([], setProcessPid);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const missing = new Error(`找不到 pod（CocoaPods）。${COCOAPODS_SETUP_HINT}`);
        missing.podMissing = true;
        missing.cause = error;
        throw missing;
      }
      if (error.cancelled) throw error;
      log.warn?.(`  pod install(本地 specs)失败:${error.message}\n  带 --repo-update 重试一次…`);
    }
    await once(['--repo-update'], setProcessPid);
  }, {
    lockDir,
    env: podEnv,
    iosDir,
    log,
    timeoutMs: lockTimeoutMs,
    pollIntervalMs: lockPollIntervalMs,
    staleGraceMs: lockStaleGraceMs,
    isPidAlive,
  });
}
