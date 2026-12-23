import {
  GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV, GHOST_HARNESS_HOST_MODEL_ID_ENV,
  GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV, GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV,
  GHOST_HARNESS_HOST_MODEL_PROFILE_DIR_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV, GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV,
} from '@cindy/plugin-protocol';
import { applyMacOsPkillGuardEnv } from '@cindy/maker-core/macos-pkill-guard';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeWorkerProcess, NodeWorkerStartupObservation, NodeWorkerStartupState } from './nodeRuntimeBroker.js';
export interface PluginNodeProcess extends Pick<NodeJS.EventEmitter, 'on' | 'removeListener'> {
  stdout: NodeWorkerProcess['stdout'] | null;
  stderr: NodeWorkerProcess['stderr'] | null;
  pid?: number;
  postMessage(message: unknown): void;
  kill(): boolean;
}
const HOST_MODEL_ENV_NAMES = new Set<string>([
  GHOST_HARNESS_HOST_MODEL_CONTEXT_WINDOW_ENV, GHOST_HARNESS_HOST_MODEL_ID_ENV,
  GHOST_HARNESS_HOST_MODEL_MAX_OUTPUT_TOKENS_ENV, GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV,
  GHOST_HARNESS_HOST_MODEL_PROFILE_DIR_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV, GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV,
]);

let pluginProcessCwd: string | null = null;
let pluginProcessCwdExitRegistered = false;

export function cleanupPluginProcessCwd(): void {
  if (pluginProcessCwdExitRegistered) {
    process.removeListener('exit', cleanupPluginProcessCwd);
    pluginProcessCwdExitRegistered = false;
  }
  const dir = pluginProcessCwd;
  pluginProcessCwd = null;
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}

export function resolvePluginProcessCwd(): string {
  if (pluginProcessCwd) {
    try {
      if (fs.statSync(pluginProcessCwd).isDirectory()) return pluginProcessCwd;
    } catch {
    }
    pluginProcessCwd = null;
  }
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-cwd-'));
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
    }
    pluginProcessCwd = dir;
    if (!pluginProcessCwdExitRegistered) {
      pluginProcessCwdExitRegistered = true;
      process.once('exit', cleanupPluginProcessCwd);
    }
    return dir;
  } catch {
    return os.tmpdir();
  }
}

function applyHarnessModelEnv(env: NodeJS.ProcessEnv, overrideEnv: Readonly<Record<string, string>>): void {
  for (const name of Object.keys(env)) {
    if (HOST_MODEL_ENV_NAMES.has(name.toUpperCase())) delete env[name];
  }
  Object.assign(env, overrideEnv);
}

export function applyHarnessChildEnv(env: NodeJS.ProcessEnv, overrideEnv?: Readonly<Record<string, string>>): void {
  if (overrideEnv === undefined) return;
  applyHarnessModelEnv(env, overrideEnv);
  applyMacOsPkillGuardEnv(env, { mode: 'path-only' });
}

export function pluginNodeEnvironment(
  ghostId: string,
  inherited: NodeJS.ProcessEnv = process.env,
  inheritEnv = false,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (inheritEnv) return { ...inherited, CINDY_GHOST_ID: ghostId };
  const inheritedKeys = [
    'PATH',
    'PATHEXT',
    'ComSpec',
    'SystemRoot',
    'SystemDrive',
    'ProgramData',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'GH_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'XDG_RUNTIME_DIR',
    'XDG_SESSION_TYPE',
    'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_DESKTOP',
    'DESKTOP_SESSION',
    'DBUS_SESSION_BUS_ADDRESS',
  ] as const;
  const env: NodeJS.ProcessEnv = {
    CINDY_GHOST_ID: ghostId,
  };
  for (const key of inheritedKeys) {
    const value = readInheritedEnv(inherited, key, platform);
    if (value !== undefined) env[key] = value;
  }

return env;
}

export function mergeMissingEnv(
  env: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!extraEnv) return env;
  const entries = Object.entries(extraEnv);
  if (entries.length === 0) return env;
  const existingUpper = platform === 'win32'
    ? new Set(Object.keys(env).filter((k) => env[k] !== undefined).map((k) => k.toUpperCase()))
    : null;
  for (const [key, value] of entries) {
    if (existingUpper) {
      const upper = key.toUpperCase();
      if (existingUpper.has(upper)) continue;
      env[key] = value;
      existingUpper.add(upper);
    } else if (env[key] === undefined) {
      env[key] = value;
    }
  }
  return env;
}

function readInheritedEnv(
  inherited: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const exact = inherited[key];
  if (exact !== undefined || platform !== 'win32') return exact;
  const lowered = key.toLowerCase();
  for (const candidate of Object.keys(inherited)) {
    if (candidate.toLowerCase() === lowered) {
      const value = inherited[candidate];
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

export function adaptPluginNodeProcess(
  child: PluginNodeProcess,
  isChild: boolean,
  probeProcess: (pid: number, signal: 0) => unknown = (pid, signal) => process.kill(pid, signal),
  signalProcess: (pid: number, signal: NodeJS.Signals) => unknown = (pid, signal) => process.kill(pid, signal),
  platform?: NodeJS.Platform,
): NodeWorkerProcess {
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdout || !stderr) {
    child.kill();
    throw new Error('Node utilityProcess 没有可用的 stdout/stderr');
  }

  const events = new EventEmitter();
  const controlListeners = new Set<(message: unknown) => void>();
  const startupObservationListeners = new Set<
    (observation: NodeWorkerStartupObservation) => void
  >();
  let nativeSpawnObservation: NodeWorkerStartupObservation | null = null;
  let destroyed = false;
  let exited = false;
  let killed = false;
  let ready = false;
  let messageCount = 0;
  let readySeen = false;
  const readNativePid = (): number | undefined => {
    try {
      const value = child.pid;
      return typeof value === 'number' && Number.isInteger(value) && value > 0
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  };
  let processPid = readNativePid();
  const publishNativeSpawnObservation = (pid = readNativePid()): void => {
    try {
      if (nativeSpawnObservation) return;
      const observation: NodeWorkerStartupObservation = {
        stage: 'utility-process-spawned',
        ...(pid !== undefined ? { pid } : {}),
      };
      nativeSpawnObservation = observation;
      for (const listener of startupObservationListeners) {
        try {
          listener(observation);
        } catch {
        }
      }
    } catch {
    }
  };
  const onMessage = (message: unknown) => {
    if (exited) return;
    messageCount += 1;
    if (
      !ready &&
      message &&
      typeof message === 'object' &&
      !Array.isArray(message) &&
      (message as Record<string, unknown>).type === 'ready'
    ) {
      ready = true;
      readySeen = true;
      events.emit('spawn');
      if (isChild) child.removeListener('message', onMessage);
      return;
    }
    if (ready && !isChild) {
      controlListeners.forEach((listener) => listener(message));
    }
  };
  try {
    child.on('spawn', () => {
      processPid ??= readNativePid();
      publishNativeSpawnObservation();
    });
  } catch {
  }
  try {
    const initialPid = readNativePid();
    if (initialPid !== undefined) publishNativeSpawnObservation(initialPid);
  } catch {
  }
  child.on('message', onMessage);
  const settleExit = (code: number | null): void => {
    if (exited) return;
    exited = true;
    destroyed = true;
    killed = true;
    events.emit('exit', code, null);
  };
  child.on('exit', settleExit);
  child.on('error', (type, location) => {
    if (exited) return;
    events.emit('error', new Error(`Node utilityProcess ${type} at ${location}`));
  });

  const adapter = {
    stdin: {
      get destroyed() {
        return destroyed;
      },
      write(chunk: string): boolean {
        if (destroyed) return false;
        child.postMessage(isChild ? { type: 'stdin-b64', chunk } : { type: 'stdin', chunk });
        return true;
      },
    },
    stdout,
    stderr,
    readStartupState(): NodeWorkerStartupState {
      return { messageCount, readySeen, adapterReady: ready };
    },
    onStartupObservation(listener: (observation: NodeWorkerStartupObservation) => void): void {
      if (nativeSpawnObservation) {
        try {
          listener(nativeSpawnObservation);
        } catch {
        }
      }
      startupObservationListeners.add(listener);
    },
    onControl(listener: (message: unknown) => void): void {
      controlListeners.add(listener);
    },
    sendControl(message: unknown): boolean {
      if (destroyed) return false;
      child.postMessage(message);
      return true;
    },
    get pid() {
      return child.pid;
    },
    get killed() {
      return killed;
    },
    reconcileExit(): boolean {
      processPid ??= readNativePid();
      if (!exited && processPid !== undefined) {
        try {
          probeProcess(processPid, 0);
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
            settleExit(null);
          }
        }
      }
      return exited;
    },
    on(event: 'exit' | 'error', listener: (...args: unknown[]) => void) {
      events.on(event, listener);
      return adapter;
    },
    once(event: 'spawn' | 'exit' | 'error', listener: (...args: unknown[]) => void) {
      events.once(event, listener);
      return adapter;
    },
    off(event: 'exit', listener: (code: number | null, signal: string | null) => void) {
      events.off(event, listener);
      return adapter;
    },
    kill(signal?: NodeJS.Signals): boolean {
      if (exited) return false;
      destroyed = true;
      killed = true;
      const pid = readNativePid();
      const activePlatform = platform ?? process.platform;
      const targetSignal: NodeJS.Signals | null =
        signal === 'SIGKILL'
          ? 'SIGKILL'
          : activePlatform !== 'win32'
            ? (signal ?? 'SIGTERM')
            : null;
      if (targetSignal !== null && pid !== undefined) {
        try {
          signalProcess(pid, targetSignal);
          return true;
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') {
            return false;
          }
        }
      }
      return child.kill();
    },
  };
  return adapter as NodeWorkerProcess;
}
