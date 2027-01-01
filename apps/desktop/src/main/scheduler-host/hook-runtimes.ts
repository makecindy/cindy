import { spawn } from 'node:child_process';
import os from 'node:os';
import { workdirProbeHostClient } from '../workdir-probe-host/index.js';
import { resolveHookNodeEnv } from './pre-run-hook.js';
import { killProcessTree } from './proc-util.js';

const PROBE_TIMEOUT_MS = 5_000;
const RESOLVE_ENV_TIMEOUT_MS = 2_000;
const CWD_STAT_TIMEOUT_MS = 1_000;
const CACHE_TTL_MS = 5 * 60_000;

let cached: { value: boolean; at: number } | null = null;
const inFlightLookups = new Map<string, Promise<unknown>>();

export interface HasSystemNodeOptions {
  forceProbe?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fallbackDirs?: readonly string[];
  timeoutMs?: number;
}

function resolveEnvKey(env: NodeJS.ProcessEnv, canonicalKey: 'PATH' | 'PATHEXT'): string {
  if (typeof env[canonicalKey] === 'string' && Object.prototype.hasOwnProperty.call(env, canonicalKey)) {
    return canonicalKey;
  }
  if (process.platform === 'win32') {
    const matched = Object.keys(env).find(
      (key) => key.toUpperCase() === canonicalKey && typeof env[key] === 'string',
    );
    if (matched) return matched;
  } else if (canonicalKey === 'PATH' && typeof env.Path === 'string' && Object.prototype.hasOwnProperty.call(env, 'Path')) {
    return 'Path';
  }
  return canonicalKey;
}

function envProbeKey(
  env: NodeJS.ProcessEnv,
  fallbackDirs: readonly string[] | undefined,
): string {
  const pathVal = env[resolveEnvKey(env, 'PATH')] ?? '';
  const pathExt = env[resolveEnvKey(env, 'PATHEXT')] ?? '';
  const home = env.HOME ?? '';
  const fallbacks = fallbackDirs ? fallbackDirs.join('\0') : '*';
  return `hook-runtime-node-env:${process.versions.electron ? 'electron' : 'node'}\0${pathVal}\0${pathExt}\0${home}\0${fallbacks}`;
}

async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  void work.catch(() => undefined);
  if (timeoutMs <= 0) return onTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getOrStartDeduplicatedLookup<T>(
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const existing = inFlightLookups.get(key);
  if (existing) return existing as Promise<T>;
  const pending = Promise.resolve()
    .then(work)
    .finally(() => {
      if (inFlightLookups.get(key) === pending) {
        inFlightLookups.delete(key);
      }
    });
  void pending.catch(() => undefined);
  inFlightLookups.set(key, pending);
  return pending;
}

async function resolveNodeEnvBounded(
  baseEnv: NodeJS.ProcessEnv,
  options: { fallbackDirs?: readonly string[]; timeoutMs: number },
): Promise<NodeJS.ProcessEnv> {
  if (options.timeoutMs <= 0) return baseEnv;
  const probeKey = envProbeKey(baseEnv, options.fallbackDirs);
  const shared = getOrStartDeduplicatedLookup(probeKey, () =>
    resolveHookNodeEnv(baseEnv, {
      fallbackDirs: options.fallbackDirs,
      skipCache: true,
    }),
  );
  try {
    const resolved = await raceWithTimeout(shared, options.timeoutMs, () => ({ env: baseEnv }));
    if (resolved.env === baseEnv) return baseEnv;
    const resolvedPathKey = resolveEnvKey(resolved.env, 'PATH');
    const resolvedPath = resolved.env[resolvedPathKey];
    const basePathKey = resolveEnvKey(baseEnv, 'PATH');
    if (resolvedPath === undefined || resolvedPath === baseEnv[basePathKey]) return baseEnv;
    return { ...baseEnv, [basePathKey]: resolvedPath };
  } catch {
    return baseEnv;
  }
}

async function resolveProbeCwd(cwd: string | undefined, timeoutMs: number): Promise<string | null> {
  const target = (cwd?.trim() ? cwd : undefined) ?? os.homedir();
  if (!target || timeoutMs <= 0) return null;
  try {
    const result = await workdirProbeHostClient.probe(target, target, timeoutMs, 'probe');
    return result.ok && result.isDirectory ? target : null;
  } catch {
    return null;
  }
}

function createWorkdirUnavailableError(): Error {
  return Object.assign(
    new Error('Working directory is unavailable or timed out while checking Node.js availability.'),
    { code: 'HOOK_WORKDIR_UNAVAILABLE' },
  );
}

function probeCommand(
  command: string,
  options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number },
): Promise<boolean> {
  if (options.timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    let child: ReturnType<typeof spawn> | undefined;
    const timer = setTimeout(() => {
      if (child) killProcessTree(child.pid, child);
      settle(false);
    }, options.timeoutMs);
    timer.unref?.();
    try {
      child = spawn(command, {
        shell: true,
        windowsHide: true,
        stdio: 'ignore',
        env: options.env,
        cwd: options.cwd,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EACCES' || code === 'ENOENT' || code === 'ENOTDIR') {
        fail(createWorkdirUnavailableError());
      } else {
        settle(false);
      }
      return;
    }
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EACCES' || error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        fail(createWorkdirUnavailableError());
        return;
      }
      settle(false);
    });
    child.on('close', (code) => settle(code === 0));
  });
}

export async function hasSystemNode(opts?: HasSystemNodeOptions): Promise<boolean> {
  const usesDefaultScope =
    opts?.env === undefined &&
    opts?.fallbackDirs === undefined &&
    !opts?.cwd?.trim() &&
    opts?.timeoutMs === undefined;
  const now = Date.now();
  if (usesDefaultScope && !opts?.forceProbe && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  const totalBudgetMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : PROBE_TIMEOUT_MS;
  const deadline = now + totalBudgetMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  const baseEnv = opts?.env ?? process.env;
  const resolveBudgetMs = Math.min(RESOLVE_ENV_TIMEOUT_MS, Math.max(1, Math.floor(totalBudgetMs / 2)));
  const resolvedEnv = await resolveNodeEnvBounded(baseEnv, {
    fallbackDirs: opts?.fallbackDirs,
    timeoutMs: Math.min(resolveBudgetMs, remaining()),
  });
  const probeCwd = await resolveProbeCwd(opts?.cwd, Math.min(CWD_STAT_TIMEOUT_MS, remaining()));
  if (!probeCwd) {
    throw createWorkdirUnavailableError();
  }
  const value = await probeCommand('node --version', {
    env: resolvedEnv,
    cwd: probeCwd,
    timeoutMs: remaining(),
  });
  if (usesDefaultScope) {
    cached = { value, at: Date.now() };
  }
  return value;
}

export function __resetHookRuntimeCacheForTest(): void {
  cached = null;
}
