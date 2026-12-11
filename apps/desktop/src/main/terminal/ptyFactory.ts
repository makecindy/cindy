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
  listenerCount?: (event: string) => number;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  once?: (event: string, listener: (...args: unknown[]) => void) => void;
}

interface WindowsConoutWorker {
  dispose(): void;
  _onReady?: { _listeners?: unknown[] };
  _drainTimeout?: ReturnType<typeof setTimeout>;
  _worker?: { terminate(): Promise<number> | void };
}

interface WindowsConptyAgent {
  _useConpty?: boolean;
  _useConptyDll?: boolean;
  _closeTimeout?: ReturnType<typeof setTimeout>;
  inSocket?: WindowsPtySocket;
  outSocket?: WindowsPtySocket;
  _conoutSocketWorker?: WindowsConoutWorker;
}

interface WindowsTerminalPty extends IPty {
  _agent?: WindowsConptyAgent;
  _isReady?: boolean;
  _deferreds?: unknown[];
}

interface WindowsPtyLifecycleState {
  released: boolean;
  datapipeReady: boolean;
  destroyOutOnReady: boolean;
  outSocketDestroyed: boolean;
  exitSubscription: { dispose(): void } | null;
}

const windowsPtyStates = new WeakMap<IPty, WindowsPtyLifecycleState>();

function getWindowsPtyState(pty: IPty): WindowsPtyLifecycleState {
  let state = windowsPtyStates.get(pty);
  if (!state) {
    state = {
      released: false,
      datapipeReady: false,
      destroyOutOnReady: false,
      outSocketDestroyed: false,
      exitSubscription: null,
    };
    windowsPtyStates.set(pty, state);
  }
  return state;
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

function destroyOutSocketOnce(
  outSocket: WindowsPtySocket | undefined,
  state: WindowsPtyLifecycleState,
): void {
  if (!outSocket || state.outSocketDestroyed) return;
  state.outSocketDestroyed = true;
  destroySocketSafely(outSocket);
}

function releaseWindowsConptyResources(pty: IPty): void {
  const agent = (pty as WindowsTerminalPty)._agent;
  if (!agent?._useConpty) return;
  const state = getWindowsPtyState(pty);
  if (state.released) return;
  state.released = true;
  state.destroyOutOnReady = false;

  try {
    state.exitSubscription?.dispose();
  } catch {
  }
  state.exitSubscription = null;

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

export function releaseWindowsPtyOnExit(pty: IPty): void {
  const agent = (pty as WindowsTerminalPty)._agent;
  if (!agent?._useConpty) return;
  const state = getWindowsPtyState(pty);
  if (state.released || state.exitSubscription) return;

  const outSocket = agent.outSocket;
  if (!isOutSocketReady(outSocket, state) && typeof outSocket?.once === 'function') {
    outSocket.once('ready_datapipe', () => {
      state.datapipeReady = true;
      if (state.destroyOutOnReady && !state.released) {
        queueMicrotask(() => {
          if (!state.released) destroyOutSocketOnce(outSocket, state);
        });
      }
    });
  }

  state.exitSubscription = pty.onExit(() => {
    releaseWindowsConptyResources(pty);
  });
}

export function killWindowsPty(pty: IPty, opts?: { emitExit?: boolean }): void {
  const terminal = pty as WindowsTerminalPty;
  const agent = terminal._agent;
  if (agent?._useConpty && terminal._isReady === false) {
    terminal._isReady = true;
    if (Array.isArray(terminal._deferreds)) {
      terminal._deferreds.length = 0;
    }
  }
  pty.kill();
  if (!opts?.emitExit || !agent?._useConpty) return;
  const state = getWindowsPtyState(pty);
  if (state.released) return;
  if (isOutSocketReady(agent.outSocket, state)) {
    destroyOutSocketOnce(agent.outSocket, state);
  } else {
    state.destroyOutOnReady = true;
  }
}

export function releaseWindowsPtyOnDispose(pty: IPty): void {
  releaseWindowsConptyResources(pty);
}
