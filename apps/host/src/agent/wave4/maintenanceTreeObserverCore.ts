import { execFileSync, spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { prepareTreeObservation } from '../../maintenance-observer.js';
import {
  DARWIN_TREE_OBSERVER_C_SOURCE,
  LINUX_TREE_OBSERVER_C_SOURCE,
} from './maintenanceTreeObserverSource.js';

type Observation = ReturnType<typeof prepareTreeObservation>;

export const HOST_TREE_OBSERVER_BIN_ENV = 'CINDY_HOST_TREE_OBSERVER_BIN';
const OBSERVER_CTRL_FD_ENV = 'CINDY_TREE_OBSERVER_CTRL_FD';

export interface ObservedRootExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface ObservedSpawnedChild {
  readonly hostPid: number;
  readonly child: ChildProcess;
  readonly helperPid: number | null;
  onBound(observation: Observation): void;
  killHelper(signal?: NodeJS.Signals): void;
  dispose(): void;
}

export interface MaintenanceTreeObserverBackend {
  readonly kind: 'darwin-mach-exception-tree' | 'linux-subreaper-tree' | 'external-helper' | 'custom';
  spawnObserved(input: {
    command: string;
    args: readonly string[];
    spawnOptions: SpawnOptions;
    observation: Observation;
    timeoutMs: number;
    onRootExit: (exit: ObservedRootExit) => void;
    onObservationLost?: (reason: string) => void;
  }): Promise<ObservedSpawnedChild>;
}

const SIGNAL_BY_NUMBER = new Map<number, NodeJS.Signals>();
for (const [name, num] of Object.entries(os.constants.signals)) {
  if (typeof num === 'number' && !SIGNAL_BY_NUMBER.has(num)) {
    SIGNAL_BY_NUMBER.set(num, name as NodeJS.Signals);
  }
}

function decodeSignal(raw: unknown): NodeJS.Signals | null {
  if (typeof raw === 'string' && raw.startsWith('SIG')) return raw as NodeJS.Signals;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return SIGNAL_BY_NUMBER.get(raw) ?? null;
  }
  return null;
}

function compileCSourceHelper(
  cacheDir: string,
  platform: 'darwin' | 'linux',
  source: string,
): string | null {
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const binDir = path.join(cacheDir, '.tree-observers');
  const binPath = path.join(binDir, `cindy-tree-observer-${platform}-${digest}`);
  if (fs.existsSync(binPath)) {
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
      return binPath;
    } catch {
    }
  }
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const srcPath = path.join(binDir, `observer-${suffix}.c`);
  const tmpBinPath = `${binPath}.${suffix}.tmp`;
  try {
    fs.writeFileSync(srcPath, source, { mode: 0o600 });
    const ccArgs = platform === 'darwin'
      ? ['-O2', '-pthread', srcPath, '-o', tmpBinPath]
      : ['-O2', srcPath, '-o', tmpBinPath];
    execFileSync('cc', ccArgs, { stdio: 'ignore', timeout: 30_000 });
    fs.chmodSync(tmpBinPath, 0o700);
    fs.renameSync(tmpBinPath, binPath);
    return binPath;
  } catch {
    try {
      fs.rmSync(tmpBinPath, { force: true });
    } catch {
    }
    if (fs.existsSync(binPath)) {
      try {
        fs.accessSync(binPath, fs.constants.X_OK);
        return binPath;
      } catch {
      }
    }
    return null;
  } finally {
    try {
      fs.rmSync(srcPath, { force: true });
    } catch {
    }
  }
}

function createHelperProcessProxy(
  helper: ChildProcess,
  hostPid: number,
  rootExitEmitter: EventEmitter,
  readExitState: () => { exitCode: number | null; signalCode: NodeJS.Signals | null },
): ChildProcess {
  const proxy = new EventEmitter();
  helper.on('message', (message, sendHandle) => {
    proxy.emit('message', message, sendHandle);
  });
  helper.on('disconnect', () => {
    proxy.emit('disconnect');
  });
  helper.on('error', (error) => {
    proxy.emit('error', error);
  });
  rootExitEmitter.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    proxy.emit('exit', code, signal);
    proxy.emit('close', code, signal);
  });
  return Object.defineProperties(
    proxy,
    Object.getOwnPropertyDescriptors({
      get pid() {
        return hostPid;
      },
      get connected() {
        return helper.connected;
      },
      get exitCode() {
        return readExitState().exitCode;
      },
      get signalCode() {
        return readExitState().signalCode;
      },
      get killed() {
        return helper.killed;
      },
      get stdin() {
        return helper.stdin;
      },
      get stdout() {
        return helper.stdout;
      },
      get stderr() {
        return helper.stderr;
      },
      get stdio() {
        return helper.stdio;
      },
      send(message: Parameters<ChildProcess['send']>[0], ...rest: unknown[]) {
        return (helper.send as (...args: unknown[]) => boolean)(message, ...rest);
      },
      disconnect() {
        if (helper.connected) helper.disconnect();
      },
      kill(signal?: NodeJS.Signals | number) {
        const state = readExitState();
        if (state.exitCode !== null || state.signalCode !== null) return true;
        try {
          process.kill(hostPid, signal ?? 'SIGTERM');
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      },
      unref() {
        helper.unref();
      },
      ref() {
        helper.ref();
      },
    }),
  ) as unknown as ChildProcess;
}

const HELPER_EXIT_DRAIN_MS = 5_000;

export function createHelperBinaryTreeObserver(
  helperBin: string,
  kind: MaintenanceTreeObserverBackend['kind'],
  timing: { readonly exitDrainMs?: number } = {},
): MaintenanceTreeObserverBackend {
  const exitDrainMs = timing.exitDrainMs ?? HELPER_EXIT_DRAIN_MS;
  return {
    kind,
    async spawnObserved(input) {
      const baseStdio: Extract<StdioOptions, readonly unknown[]> = Array.isArray(input.spawnOptions.stdio)
        ? input.spawnOptions.stdio
        : ['ignore', 'ignore', 'ignore'];
      const helperEnv: NodeJS.ProcessEnv = {
        ...(input.spawnOptions.env ?? {}),
        [OBSERVER_CTRL_FD_ENV]: '4',
      };
      const helper = spawn(helperBin, [input.command, ...input.args], {
        ...input.spawnOptions,
        env: helperEnv,
        stdio: [baseStdio[0] ?? 'ignore', baseStdio[1] ?? 'ignore', baseStdio[2] ?? 'ignore', 'ipc', 'pipe'],
      });
      const abandonUnreleasedHost = () => {
        if (!helper.connected) return;
        try {
          helper.disconnect();
        } catch {
        }
      };
      const ctrlStream = helper.stdio[4] as Readable | null;
      if (!ctrlStream) {
        abandonUnreleasedHost();
        try {
          helper.kill('SIGKILL');
        } catch {
        }
        throw new Error('Tree observer control pipe unavailable');
      }

      const spawned = Promise.withResolvers<number>();
      const rootExitEmitter = new EventEmitter();
      let hostPid = -1;
      let boundObservation: Observation | null = null;
      let armedDelivered = false;
      let rootExited = false;
      let treeEmpty = false;
      let lost = false;
      let rootExitState: { exitCode: number | null; signalCode: NodeJS.Signals | null } = {
        exitCode: null,
        signalCode: null,
      };
      let rootExitDelivered = false;
      let treeEmptyDelivered = false;
      let lineBuffer = '';
      let exitDrainHandle: ReturnType<typeof setTimeout> | undefined;
      const stopExitDrain = () => {
        if (exitDrainHandle === undefined) return;
        clearTimeout(exitDrainHandle);
        exitDrainHandle = undefined;
      };

      const markLost = (reason: string) => {
        if (lost || treeEmpty) return;
        stopExitDrain();
        lost = true;
        input.observation.lost();
        input.onObservationLost?.(reason);
        if (hostPid <= 0) {
          spawned.reject(new Error(`Continuous process-tree observation lost before spawn: ${reason}`));
        }
      };

      const deliverToObservation = () => {
        if (!boundObservation || lost) return;
        if (!armedDelivered) {
          armedDelivered = true;
          if (!boundObservation.receive({ sequence: 1, type: 'created', parent: 0, member: 1 })) {
            markLost('created_rejected');
            return;
          }
        }
        if (rootExited && !rootExitDelivered) {
          rootExitDelivered = true;
          if (!boundObservation.receive({ sequence: 2, type: 'exited', member: 0 })) {
            markLost('root_exit_rejected');
            return;
          }
        }
        if (treeEmpty && !treeEmptyDelivered) {
          treeEmptyDelivered = true;
          if (!boundObservation.receive({ sequence: 3, type: 'exited', member: 1 })) {
            markLost('tree_exit_rejected');
            return;
          }
          if (!boundObservation.receive({ sequence: 4, type: 'sealed' })) {
            markLost('seal_rejected');
          }
        }
      };

      const handleLine = (raw: string) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          markLost('malformed_observer_event');
          return;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          markLost('malformed_observer_event');
          return;
        }
        const event = parsed.event;
        if (event === 'spawned') {
          const pid = parsed.pid;
          if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || hostPid > 0) {
            markLost('invalid_spawned_pid');
            return;
          }
          hostPid = pid;
          spawned.resolve(pid);
          return;
        }
        if (event === 'root_exited') {
          if (rootExited || hostPid <= 0) {
            markLost('duplicate_or_early_root_exit');
            return;
          }
          rootExited = true;
          const code = typeof parsed.code === 'number' && Number.isSafeInteger(parsed.code) ? parsed.code : null;
          const signal = decodeSignal(parsed.signal);
          rootExitState = { exitCode: code, signalCode: signal };
          deliverToObservation();
          rootExitEmitter.emit('exit', code, signal);
          input.onRootExit({ code, signal });
          return;
        }
        if (event === 'tree_empty') {
          if (!rootExited || treeEmpty) {
            markLost('tree_empty_out_of_order');
            return;
          }
          treeEmpty = true;
          stopExitDrain();
          deliverToObservation();
          return;
        }
        if (event === 'lost') {
          markLost(typeof parsed.reason === 'string' ? parsed.reason : 'observer_reported_loss');
          return;
        }
        markLost(`unknown_observer_event:${String(event)}`);
      };

      ctrlStream.setEncoding('utf8');
      ctrlStream.on('data', (chunk: string) => {
        lineBuffer += chunk;
        let idx = lineBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = lineBuffer.slice(0, idx).trim();
          lineBuffer = lineBuffer.slice(idx + 1);
          if (line) handleLine(line);
          idx = lineBuffer.indexOf('\n');
        }
      });
      ctrlStream.on('end', () => {
        stopExitDrain();
        const tail = lineBuffer.trim();
        lineBuffer = '';
        if (tail) markLost('observer_incomplete_final_record');
        if (!treeEmpty) markLost('observer_pipe_closed_before_tree_empty');
      });
      ctrlStream.on('error', () => {
        markLost('observer_pipe_error');
      });
      helper.once('error', (error) => {
        markLost(`helper_spawn_error:${error.message}`);
      });
      helper.once('exit', (code, signal) => {
        if (treeEmpty || lost || ctrlStream.readableEnded) return;
        exitDrainHandle = setTimeout(() => {
          exitDrainHandle = undefined;
          markLost(`helper_exited_without_closing_observer_pipe:${code ?? signal ?? 'unknown'}`);
        }, exitDrainMs);
      });

      const timer = new AbortController();
      const timeoutHandle = setTimeout(() => {
        timer.abort();
        markLost('observer_spawn_timeout');
      }, Math.min(input.timeoutMs, 30_000));
      timeoutHandle.unref?.();
      try {
        await spawned.promise;
      } catch (error) {
        abandonUnreleasedHost();
        try {
          helper.kill('SIGKILL');
        } catch {
        }
        throw error;
      } finally {
        clearTimeout(timeoutHandle);
      }

      const proxy = createHelperProcessProxy(helper, hostPid, rootExitEmitter, () => rootExitState);
      return {
        hostPid,
        child: proxy,
        helperPid: helper.pid ?? null,
        onBound(observation) {
          boundObservation = observation;
          if (lost) {
            observation.lost();
            return;
          }
          deliverToObservation();
        },
        killHelper(signal = 'SIGKILL') {
          if (helper.exitCode === null && helper.signalCode === null) {
            try {
              helper.kill(signal);
            } catch {
            }
          }
        },
        dispose() {
          if (helper.exitCode === null && helper.signalCode === null) {
            try {
              helper.kill('SIGTERM');
            } catch {
            }
          }
        },
      };
    },
  };
}

export function resolvePlatformMaintenanceTreeObserver(options: {
  readonly cacheDir: string;
  readonly env?: NodeJS.ProcessEnv;
}): MaintenanceTreeObserverBackend | null {
  const configured = (options.env ?? process.env)[HOST_TREE_OBSERVER_BIN_ENV]?.trim();
  if (configured) {
    if (!path.isAbsolute(configured)) return null;
    try {
      fs.accessSync(configured, fs.constants.X_OK);
      return createHelperBinaryTreeObserver(configured, 'external-helper');
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const bin = compileCSourceHelper(options.cacheDir, 'darwin', DARWIN_TREE_OBSERVER_C_SOURCE);
    return bin ? createHelperBinaryTreeObserver(bin, 'darwin-mach-exception-tree') : null;
  }
  if (process.platform === 'linux') {
    const bin = compileCSourceHelper(options.cacheDir, 'linux', LINUX_TREE_OBSERVER_C_SOURCE);
    return bin ? createHelperBinaryTreeObserver(bin, 'linux-subreaper-tree') : null;
  }
  return null;
}
