import { createRequire } from 'node:module';

import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from 'node-pty';

const requireFromHere = createRequire(import.meta.url);

let cached: typeof import('node-pty') | null = null;

function loadNodePty(): typeof import('node-pty') {
  if (cached) return cached;
  cached = requireFromHere('node-pty') as typeof import('node-pty');
  return cached;
}

export type PtySpawnFn = (
  command: string,
  args: string[],
  options: IPtyForkOptions | IWindowsPtyForkOptions,
) => IPty;

export const defaultPtySpawn: PtySpawnFn = (command, args, options) => {
  return loadNodePty().spawn(command, args, options);
};

interface WindowsPtySocket {
  destroy(): void;
  destroyed?: boolean;
  listenerCount?: (event: string) => number;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  once?: (event: string, listener: (...args: unknown[]) => void) => void;
}

interface WindowsConoutWorker {
  dispose(): void;
  _onReady?: { _listeners?: unknown[] };
  _drainTimeout?: ReturnType<typeof setTimeout>;
  _worker?: {
    terminate(): Promise<number> | void;
    once?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
}

interface WindowsConptyAgent {
  _useConpty?: boolean;
  _useConptyDll?: boolean;
  _innerPid?: number;
  _connectionTimeout?: ReturnType<typeof setTimeout>;
  _closeTimeout?: ReturnType<typeof setTimeout>;
  exitCode?: number;
  _$onProcessExit?: (exitCode: number) => void;
  inSocket?: WindowsPtySocket;
  outSocket?: WindowsPtySocket;
  _conoutSocketWorker?: WindowsConoutWorker;
}

interface WindowsTerminalPty extends IPty {
  _agent?: WindowsConptyAgent;
  _isReady?: boolean;
  _deferreds?: unknown[];
  emit?: (event: string, ...args: unknown[]) => boolean;
}

interface WindowsPtyLifecycleState {
  released: boolean;
  exitEmitted: boolean;
  datapipeReady: boolean;
  processExited: boolean;
  hasProcessExitHook: boolean;
  workerStopped: boolean;
  killRequested: boolean;
  pendingKill: boolean;
  destroyOutOnReady: boolean;
  outErrorGuarded: boolean;
  outSocketDestroyed: boolean;
  exitSubscription: { dispose(): void } | null;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
  cancelExitDrain: (() => void) | null;
}

const DATAPIPE_READY_FALLBACK_MS = 200;
const DISPOSE_EXIT_FALLBACK_MS = 2000;
const EXIT_DRAIN_IDLE_MS = 1000;
const EXIT_DRAIN_DEADLINE_MS = 3000;

function isWindowsConptyAgent(
  agent: WindowsConptyAgent | undefined,
): agent is WindowsConptyAgent {
  return agent != null && agent._useConpty !== false;
}

const windowsPtyStates = new WeakMap<IPty, WindowsPtyLifecycleState>();

function getWindowsPtyState(pty: IPty): WindowsPtyLifecycleState {
  let state = windowsPtyStates.get(pty);
  if (!state) {
    state = {
      released: false,
      exitEmitted: false,
      datapipeReady: false,
      processExited: false,
      hasProcessExitHook: false,
      workerStopped: false,
      killRequested: false,
      pendingKill: false,
      destroyOutOnReady: false,
      outErrorGuarded: false,
      outSocketDestroyed: false,
      exitSubscription: null,
      fallbackTimer: null,
      cancelExitDrain: null,
    };
    windowsPtyStates.set(pty, state);
  }
  return state;
}

function clearExitTimers(state: WindowsPtyLifecycleState): void {
  if (state.fallbackTimer) {
    clearTimeout(state.fallbackTimer);
    state.fallbackTimer = null;
  }
  state.cancelExitDrain?.();
  state.cancelExitDrain = null;
}

function isOutSocketReady(
  outSocket: WindowsPtySocket | undefined,
  state: WindowsPtyLifecycleState,
): boolean {
  if (state.datapipeReady) return true;
  if (typeof outSocket?.listenerCount === 'function' && outSocket.listenerCount('close') > 0) {
    state.datapipeReady = true;
    return true;
  }
  return false;
}

function destroySocketSafely(socket: WindowsPtySocket | undefined): void {
  if (!socket) return;
  if (
    typeof socket.listenerCount === 'function' &&
    socket.listenerCount('error') === 0 &&
    typeof socket.on === 'function'
  ) {
    socket.on('error', () => {});
  }
  try {
    socket.destroy();
  } catch {
  }
}

function ensureOutSocketErrorGuard(
  outSocket: WindowsPtySocket | undefined,
  state: WindowsPtyLifecycleState,
): void {
  if (!outSocket || state.outErrorGuarded || typeof outSocket.on !== 'function') return;
  state.outErrorGuarded = true;
  outSocket.on('error', () => {});
}

function destroyOutSocketOnce(
  outSocket: WindowsPtySocket | undefined,
  state: WindowsPtyLifecycleState,
): void {
  if (!outSocket || state.outSocketDestroyed) return;
  state.outSocketDestroyed = true;
  ensureOutSocketErrorGuard(outSocket, state);
  try {
    outSocket.destroy();
  } catch {
  }
}

function releaseWindowsConptyResources(pty: IPty): void {
  const agent = (pty as WindowsTerminalPty)._agent;
  if (!isWindowsConptyAgent(agent)) return;
  const state = getWindowsPtyState(pty);
  if (state.released) return;
  state.released = true;
  state.pendingKill = false;
  state.destroyOutOnReady = false;
  clearExitTimers(state);

  try {
    state.exitSubscription?.dispose();
  } catch {
  }
  state.exitSubscription = null;

  if (agent._connectionTimeout) {
    clearTimeout(agent._connectionTimeout);
    agent._connectionTimeout = undefined;
  }
  if (agent._closeTimeout) {
    clearTimeout(agent._closeTimeout);
    agent._closeTimeout = undefined;
  }

  const workerConn = agent._conoutSocketWorker;
  if (Array.isArray(workerConn?._onReady?._listeners)) {
    workerConn._onReady._listeners.length = 0;
  }

  destroySocketSafely(agent.inSocket);
  destroyOutSocketOnce(agent.outSocket, state);

  if (workerConn) {
    try {
      workerConn.dispose();
    } catch {
    }
    if (workerConn._drainTimeout) {
      clearTimeout(workerConn._drainTimeout);
      workerConn._drainTimeout = undefined;
    }
    if (workerConn._worker?.terminate) {
      void Promise.resolve(workerConn._worker.terminate()).catch(() => {});
    }
  }
}

function finalizeWindowsPtyExit(pty: IPty, state: WindowsPtyLifecycleState): void {
  if (state.released) return;
  clearExitTimers(state);
  const terminal = pty as WindowsTerminalPty;
  const agent = terminal._agent;
  const outSocket = agent?.outSocket;
  if (outSocket && isOutSocketReady(outSocket, state)) {
    if (!outSocket.destroyed) destroyOutSocketOnce(outSocket, state);
    return;
  }
  if (state.pendingKill) {
    state.pendingKill = false;
    try {
      pty.kill();
    } catch {
    }
  }
  releaseWindowsConptyResources(pty);
  if (!state.exitEmitted) {
    state.exitEmitted = true;
    try {
      terminal.emit?.('exit', agent?.exitCode);
    } catch {
    }
  }
}

function armFallbackTimer(
  pty: IPty,
  state: WindowsPtyLifecycleState,
  delayMs: number,
): void {
  clearExitTimers(state);
  state.fallbackTimer = setTimeout(() => {
    state.fallbackTimer = null;
    finalizeWindowsPtyExit(pty, state);
  }, delayMs);
}

function drainOutputUntilIdle(pty: IPty, state: WindowsPtyLifecycleState): void {
  if (state.cancelExitDrain) return;
  const idleTimer = setTimeout(() => finalizeWindowsPtyExit(pty, state), EXIT_DRAIN_IDLE_MS);
  const output = pty.onData(() => { idleTimer.refresh(); });
  state.cancelExitDrain = () => {
    clearTimeout(idleTimer);
    output.dispose();
  };
}

function scheduleDestroyOutOnKilled(pty: IPty, state: WindowsPtyLifecycleState): void {
  if (state.released) return;
  const agent = (pty as WindowsTerminalPty)._agent;
  if (isOutSocketReady(agent?.outSocket, state)) {
    clearExitTimers(state);
    queueMicrotask(() => finalizeWindowsPtyExit(pty, state));
    return;
  }
  if (state.workerStopped) {
    clearExitTimers(state);
    queueMicrotask(() => finalizeWindowsPtyExit(pty, state));
    return;
  }
  armFallbackTimer(pty, state, DATAPIPE_READY_FALLBACK_MS);
}

export function releaseWindowsPtyOnExit(pty: IPty): void {
  const agent = (pty as WindowsTerminalPty)._agent;
  if (!isWindowsConptyAgent(agent)) return;
  const state = getWindowsPtyState(pty);
  if (state.released || state.exitSubscription) return;

  const outSocket = agent.outSocket;
  const onProcessExit = () => {
    if (state.processExited || state.released) return;
    state.processExited = true;
    state.pendingKill = false;
    if (state.killRequested) {
      scheduleDestroyOutOnKilled(pty, state);
    } else if (agent._useConptyDll) {
      armFallbackTimer(pty, state, EXIT_DRAIN_DEADLINE_MS);
      if (isOutSocketReady(outSocket, state)) drainOutputUntilIdle(pty, state);
    }
  };

  if (typeof agent._$onProcessExit === 'function') {
    state.hasProcessExitHook = true;
    const originalOnProcessExit = agent._$onProcessExit.bind(agent);
    agent._$onProcessExit = (exitCode: number) => {
      originalOnProcessExit(exitCode);
      onProcessExit();
    };
  }

  const worker = agent._conoutSocketWorker?._worker;
  if (typeof worker?.once === 'function') {
    const onWorkerStopped = () => {
      state.workerStopped = true;
      if (state.killRequested && state.processExited && !state.released && !state.datapipeReady) {
        queueMicrotask(() => finalizeWindowsPtyExit(pty, state));
      }
    };
    worker.once('error', onWorkerStopped);
    worker.once('exit', onWorkerStopped);
  }

  ensureOutSocketErrorGuard(outSocket, state);
  if (!isOutSocketReady(outSocket, state) && typeof outSocket?.once === 'function') {
    outSocket.once('ready_datapipe', () => {
      state.datapipeReady = true;
      if (state.pendingKill && !state.released) {
        state.pendingKill = false;
        try {
          pty.kill();
        } catch {
          scheduleDestroyOutOnKilled(pty, state);
        }
        return;
      }
      if (state.hasProcessExitHook) {
        if (!state.processExited || state.released) return;
        if (state.killRequested) scheduleDestroyOutOnKilled(pty, state);
        else if (agent._useConptyDll) drainOutputUntilIdle(pty, state);
        return;
      }
      if (state.destroyOutOnReady && !state.released) {
        queueMicrotask(() => {
          if (!state.released) destroyOutSocketOnce(outSocket, state);
        });
      }
    });
  }

  state.exitSubscription = pty.onExit(() => {
    state.exitEmitted = true;
    releaseWindowsConptyResources(pty);
  });
  if (state.hasProcessExitHook && agent.exitCode !== undefined) onProcessExit();
}

export function killWindowsPty(pty: IPty, opts?: { emitExit?: boolean }): void {
  const terminal = pty as WindowsTerminalPty;
  const agent = terminal._agent;
  if (isWindowsConptyAgent(agent) && terminal._isReady === false) {
    terminal._isReady = true;
    if (Array.isArray(terminal._deferreds)) {
      terminal._deferreds.length = 0;
    }
  }
  if (!isWindowsConptyAgent(agent)) {
    pty.kill();
    return;
  }
  const state = getWindowsPtyState(pty);
  if (state.released) {
    pty.kill();
    return;
  }
  state.killRequested = true;
  if (state.hasProcessExitHook) {
    if (state.processExited) {
      pty.kill();
      scheduleDestroyOutOnKilled(pty, state);
    } else if (agent._innerPid === 0) {
      state.pendingKill = true;
      if (!state.fallbackTimer) armFallbackTimer(pty, state, DISPOSE_EXIT_FALLBACK_MS);
    } else {
      pty.kill();
    }
    return;
  }
  pty.kill();
  if (!opts?.emitExit) return;
  if (isOutSocketReady(agent.outSocket, state)) {
    destroyOutSocketOnce(agent.outSocket, state);
  } else {
    state.destroyOutOnReady = true;
  }
}

export function releaseWindowsPtyOnDispose(pty: IPty): void {
  const agent = (pty as WindowsTerminalPty)._agent;
  if (!isWindowsConptyAgent(agent)) return;
  const state = getWindowsPtyState(pty);
  if (state.released) return;
  if (state.hasProcessExitHook && state.killRequested && !state.exitEmitted) {
    if (state.processExited) {
      scheduleDestroyOutOnKilled(pty, state);
    } else if (!state.fallbackTimer) {
      armFallbackTimer(pty, state, DISPOSE_EXIT_FALLBACK_MS);
    }
    return;
  }
  releaseWindowsConptyResources(pty);
}

export type CommandPtySpawn = (
  ...args: Parameters<PtySpawnFn>
) => Pick<IPty, 'pid' | 'onData' | 'onExit' | 'kill'>;

export const spawnCommandPty: CommandPtySpawn = (command, args, options) => {
  if (process.platform !== 'win32') return defaultPtySpawn(command, args, options);
  const pty = defaultPtySpawn(command, args, { ...options, useConptyDll: true });
  releaseWindowsPtyOnExit(pty);
  let stopped = false;
  pty.onExit(() => { stopped = true; });
  return {
    get pid() { return pty.pid; },
    onData: pty.onData,
    onExit: pty.onExit,
    kill() {
      if (stopped) return;
      killWindowsPty(pty, { emitExit: true });
      stopped = true;
      releaseWindowsPtyOnDispose(pty);
    },
  };
};
