import { constants as fsConstants, existsSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { createLogger } from '../logger.js';
import {
  MAC_OLLAMA_APP_PATH,
  MAC_OPEN_BIN,
  type LocalRuntimeStatus,
} from '../../shared/localModelRuntime.js';
import { fetchOllamaVersion, OllamaHttpError, type OllamaFetch } from './ollamaClient.js';
import { supportsManagedOllamaInstall } from './ollamaRelease.js';
import { findInstalledSidecarBinary, spawnManagedSidecar } from './ollamaSidecar.js';

const execFileAsync = promisify(execFile);
const log = createLogger('local-model-runtime');

export const OLLAMA_START_TIMEOUT_MS = 15_000;
export const OLLAMA_START_POLL_MS = 400;

export interface OllamaRuntimeDeps {
  platform: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  fetchImpl: OllamaFetch;
  userDataDir?: string;
  env?: NodeJS.ProcessEnv;
  appExists?: (path: string) => boolean;
  openApp?: () => Promise<void>;
  spawnSidecar?: (binary: string) => ChildProcess | void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Defaults to OLLAMA_START_TIMEOUT_MS. */
  startTimeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function sleepUntilAborted(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) throw new Error('aborted');
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(ms),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function macOllamaAppInstalled(
  platform: NodeJS.Platform,
  appExists: (path: string) => boolean = existsSync,
): boolean {
  return platform === 'darwin' && appExists(MAC_OLLAMA_APP_PATH);
}

export function windowsOfficialOllamaBinaries(env: NodeJS.ProcessEnv = process.env): string[] {
  const binaries: string[] = [];
  if (env.LOCALAPPDATA) {
    binaries.push(path.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe'));
  }
  if (env.ProgramFiles) {
    binaries.push(path.join(env.ProgramFiles, 'Ollama', 'ollama.exe'));
  }
  return binaries;
}

export function windowsOfficialOllamaBinary(
  env: NodeJS.ProcessEnv = process.env,
  appExists: (filePath: string) => boolean = existsSync,
): string | null {
  return windowsOfficialOllamaBinaries(env).find((filePath) => appExists(filePath)) ?? null;
}

const LINUX_STANDARD_OLLAMA_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'] as const;
const MAX_LINUX_PATH_ENTRIES = 64;

export function linuxOfficialOllamaBinaries(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  if (env.HOME && path.posix.isAbsolute(env.HOME)) {
    dirs.push(path.posix.join(env.HOME, '.local', 'bin'));
  }
  dirs.push(...LINUX_STANDARD_OLLAMA_DIRS);
  if (env.PATH) {
    let added = 0;
    for (const entry of env.PATH.split(':')) {
      const trimmed = entry.trim();
      if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
      dirs.push(trimmed);
      added += 1;
      if (added >= MAX_LINUX_PATH_ENTRIES) break;
    }
  }
  const seen = new Set<string>();
  const binaries: string[] = [];
  for (const dir of dirs) {
    const candidate = path.posix.join(dir, 'ollama');
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    binaries.push(candidate);
  }
  return binaries;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findLinuxOfficialOllamaBinary(
  env: NodeJS.ProcessEnv = process.env,
  appExists?: (filePath: string) => boolean,
): Promise<string | null> {
  const candidates = linuxOfficialOllamaBinaries(env);
  if (appExists) {
    return candidates.find((filePath) => appExists(filePath)) ?? null;
  }
  for (const filePath of candidates) {
    if (await isExecutableFile(filePath)) return filePath;
  }
  return null;
}

async function officialRuntimeInstalled(deps: OllamaRuntimeDeps): Promise<boolean> {
  const appExists = deps.appExists ?? existsSync;
  if (macOllamaAppInstalled(deps.platform, appExists)) return true;
  if (deps.platform === 'win32') {
    return windowsOfficialOllamaBinary(deps.env ?? process.env, appExists) !== null;
  }
  if (deps.platform === 'linux') {
    return (await findLinuxOfficialOllamaBinary(deps.env ?? process.env, deps.appExists)) !== null;
  }
  return false;
}

async function canInstall(deps: OllamaRuntimeDeps): Promise<boolean> {
  return (
    supportsManagedOllamaInstall(deps.platform, deps.arch ?? process.arch) &&
    !(await officialRuntimeInstalled(deps))
  );
}

export async function defaultOpenOfficialOllamaApp(): Promise<void> {
  await execFileAsync(MAC_OPEN_BIN, ['-g', '-j', MAC_OLLAMA_APP_PATH, '--args', 'hidden'], {
    timeout: 5_000,
  });
}

export async function probeOllamaStatus(deps: OllamaRuntimeDeps): Promise<LocalRuntimeStatus> {
  deps.signal?.throwIfAborted();
  const officialInstalled = await officialRuntimeInstalled(deps);
  deps.signal?.throwIfAborted();
  const appInstalled =
    officialInstalled || Boolean(deps.userDataDir && findInstalledSidecarBinary(deps.userDataDir));
  const canInstallRuntime =
    supportsManagedOllamaInstall(deps.platform, deps.arch ?? process.arch) && !officialInstalled;
  try {
    const info = await fetchOllamaVersion((url, init) => deps.fetchImpl(url, {
      ...init,
      // Keep the probe timeout while allowing only this caller's HTTP request
      // to be interrupted. Cancellation never stops the shared Ollama process.
      signal: deps.signal ? AbortSignal.any([init.signal, deps.signal]) : init.signal,
    }));
    deps.signal?.throwIfAborted();
    return {
      runtime: 'ollama',
      kind: 'ready',
      appInstalled,
      canInstallRuntime,
      version: info.version,
    };
  } catch (error) {
    deps.signal?.throwIfAborted();
    if (error instanceof OllamaHttpError) {
      if (error.kind === 'conflict') {
        return {
          runtime: 'ollama',
          kind: 'port-conflict',
          appInstalled,
          canInstallRuntime,
          message: error.message,
        };
      }
      if (error.kind === 'timeout') {
        return {
          runtime: 'ollama',
          kind: appInstalled ? 'stopped' : 'absent',
          appInstalled,
          canInstallRuntime,
          message: error.message,
        };
      }
      return {
        runtime: 'ollama',
        kind: appInstalled ? 'stopped' : 'absent',
        appInstalled,
        canInstallRuntime,
      };
    }
    log.warn('ollama probe failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      runtime: 'ollama',
      kind: 'error',
      appInstalled,
      canInstallRuntime,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function startOfficialOllamaApp(deps: OllamaRuntimeDeps): Promise<LocalRuntimeStatus> {
  const current = await probeOllamaStatus(deps);
  deps.signal?.throwIfAborted();
  if (
    current.kind === 'ready' ||
    current.kind === 'port-conflict' ||
    current.kind === 'incompatible'
  ) {
    return current;
  }
  const spawnSidecar = deps.spawnSidecar ?? spawnManagedSidecar;
  let sidecar: ChildProcess | void = undefined;
  let sidecarBinary: string | undefined;
  let retriedExitedSidecar = false;
  if (macOllamaAppInstalled(deps.platform, deps.appExists ?? existsSync)) {
    const openApp = deps.openApp ?? defaultOpenOfficialOllamaApp;
    try {
      await openApp();
    } catch (error) {
      return {
        runtime: 'ollama',
        kind: 'error',
        appInstalled: true,
        canInstallRuntime: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  } else {
    const officialBinary =
      deps.platform === 'win32'
        ? windowsOfficialOllamaBinary(deps.env ?? process.env, deps.appExists ?? existsSync)
        : deps.platform === 'linux'
          ? await findLinuxOfficialOllamaBinary(deps.env ?? process.env, deps.appExists)
          : null;
    deps.signal?.throwIfAborted();
    const binary =
      officialBinary ?? (deps.userDataDir ? findInstalledSidecarBinary(deps.userDataDir) : null);
    if (!binary) {
      return {
        runtime: 'ollama',
        kind: 'absent',
        appInstalled: false,
        canInstallRuntime: await canInstall(deps),
      };
    }
    try {
      sidecarBinary = binary;
      sidecar = spawnSidecar(binary);
    } catch (error) {
      return {
        runtime: 'ollama',
        kind: 'error',
        appInstalled: true,
        canInstallRuntime: await canInstall(deps),
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.startTimeoutMs ?? OLLAMA_START_TIMEOUT_MS);
  while (now() < deadline) {
    if (deps.signal?.aborted) throw new Error('aborted');
    await sleepUntilAborted(sleep, OLLAMA_START_POLL_MS, deps.signal);
    if (deps.signal?.aborted) throw new Error('aborted');
    const next = await probeOllamaStatus(deps);
    if (next.kind === 'ready' || next.kind === 'port-conflict') return next;
    // A reused process may finish exiting after the initial failed probe.
    // Recover once within this caller's original budget, without replacing a
    // live child, undoing an explicit stop, or creating an unbounded crash loop.
    deps.signal?.throwIfAborted();
    if (
      !retriedExitedSidecar && sidecar && sidecarBinary && !sidecar.killed
      && (sidecar.exitCode !== null || sidecar.signalCode !== null)
      && now() < deadline
    ) {
      retriedExitedSidecar = true;
      try {
        sidecar = spawnSidecar(sidecarBinary);
      } catch (error) {
        return {
          runtime: 'ollama', kind: 'error', appInstalled: true,
          canInstallRuntime: await canInstall(deps),
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }
  return {
    runtime: 'ollama',
    kind: 'stopped',
    appInstalled: true,
    message: 'Ollama did not become ready in time',
  };
}
