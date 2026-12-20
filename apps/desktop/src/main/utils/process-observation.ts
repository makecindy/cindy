import type { ChildProcess } from 'node:child_process';

export interface ObservedProcess extends Pick<ChildProcess, 'pid' | 'stdin' | 'stdout' | 'stderr'> {
  once(event: 'exit' | 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export type ProcessCompletion =
  | ({ kind: 'close' } & ProcessExit)
  | { kind: 'error'; code: null; spawnError: string }
  | { kind: 'kill-timeout'; code: null };

export type PhysicalProcessCompletion =
  | ({ kind: 'exit' } & ProcessExit)
  | { kind: 'spawn-failure'; error: Error };

export interface ProcessObservationCallbacks {
  onExit?: (exit: ProcessExit) => void;
  onError?: (error: Error, spawnFailed: boolean) => void;
}

export function completionSignal<T>() {
  let value: T | undefined;
  const listeners = new Set<(result: T) => void>();
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {
    promise,
    get value() { return value; },
    get pendingWaiters() { return listeners.size; },
    settle(result: T) {
      if (value !== undefined) return;
      value = result;
      resolve(result);
      for (const listener of listeners) listener(result);
      listeners.clear();
    },
    wait(budgetMs: number): Promise<T | undefined> {
      if (value !== undefined) return Promise.resolve(value);
      return new Promise(done => {
        const finish = (result?: T) => {
          clearTimeout(timer);
          listeners.delete(finish);
          done(result);
        };
        const timer = setTimeout(finish, budgetMs);
        listeners.add(finish);
      });
    },
  };
}

export function observeChildProcess(child: ObservedProcess, callbacks: ProcessObservationCallbacks = {}) {
  let exit: ProcessExit | undefined;
  let close: ProcessExit | undefined;
  let spawnFailed = false;
  let killTimer: NodeJS.Timeout | undefined;
  const completion = completionSignal<ProcessCompletion>();
  const physical = completionSignal<PhysicalProcessCompletion>();
  const output = completionSignal<ProcessCompletion>();
  const settle = (result: ProcessCompletion): void => {
    if (completion.value) return;
    clearTimeout(killTimer);
    killTimer = undefined;
    completion.settle(result);
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exit = { code, signal };
    physical.settle({ kind: 'exit', ...exit });
    callbacks.onExit?.(exit);
  };
  const onError = (error: Error): void => {
    spawnFailed ||= child.pid === undefined && exit === undefined;
    if (spawnFailed) {
      physical.settle({ kind: 'spawn-failure', error });
      const result = { kind: 'error', code: null, spawnError: error.message } as const;
      output.settle(result);
      settle(result);
    }
    callbacks.onError?.(error, spawnFailed);
  };
  child.once('exit', onExit);
  child.on('error', onError);
  child.once('close', (code, signal) => {
    close = { code, signal };
    child.removeListener('exit', onExit);
    child.removeListener('error', onError);
    const result = { kind: 'close', code, signal } as const;
    output.settle(result);
    settle(result);
  });
  const boundCompletion = (waitMs: number, terminate: () => void): void => {
    if (close || spawnFailed || killTimer || (completion.value && exit)) return;
    if (!completion.value) {
      killTimer = setTimeout(() => settle({ kind: 'kill-timeout', code: null }), waitMs);
      killTimer.unref?.();
    }
    terminate();
  };
  return {
    completion: completion.promise,
    physicalCompletion: physical.promise,
    waitForPhysical: physical.wait,
    waitForOutput: output.wait,
    get exit() { return exit; },
    get close() { return close; },
    get spawnFailed() { return spawnFailed; },
    boundCompletion,
  };
}

export interface ProcessOwnerOptions extends ProcessObservationCallbacks {
  terminate: (settled: (confirmed: boolean) => void) => void;
  requireTreeConfirmation?: boolean;
  spawnFailureConfirmsRelease?: boolean;
  scopeEmpty?: () => boolean;
}

export function ownChildProcess(child: ObservedProcess, options: ProcessOwnerOptions) {
  const observation = observeChildProcess(child, options);
  const released = completionSignal<true>();
  let attempt: ReturnType<typeof completionSignal<boolean>> | undefined;
  let confirmed = false;
  let streamsCleaned = false;
  const spawnFailureReleased = () => observation.spawnFailed && options.spawnFailureConfirmsRelease !== false;
  const checkRelease = () => {
    if (spawnFailureReleased() || (observation.spawnFailed && confirmed) ||
        (observation.exit && (!(options.requireTreeConfirmation || options.scopeEmpty) || confirmed))) {
      released.settle(true);
    }
  };
  const confirmTree = () => {
    if (options.scopeEmpty && !spawnFailureReleased()) {
      try { if (!options.scopeEmpty()) return false; } catch { return false; }
    }
    confirmed = true;
    attempt?.settle(true);
    attempt = undefined;
    checkRelease();
    return true;
  };
  const checkScopeRelease = () => {
    if (options.scopeEmpty && observation.exit && !confirmed) confirmTree();
    checkRelease();
  };
  void observation.physicalCompletion.then(checkScopeRelease);
  const terminate = (budgetMs: number): Promise<boolean> => {
    if (confirmed || spawnFailureReleased()) return Promise.resolve(true);
    if (!attempt) {
      const current = completionSignal<boolean>();
      attempt = current;
      const settleAttempt = (result: boolean) => {
        if (attempt !== current) return;
        attempt = undefined;
        current.settle(result && confirmTree());
      };
      try { options.terminate(settleAttempt); } catch { settleAttempt(false); }
      return current.wait(budgetMs).then(result => result === true);
    }
    return attempt.wait(budgetMs).then(result => result === true);
  };
  const cleanupStreams = () => {
    if (streamsCleaned) return;
    streamsCleaned = true;
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  return {
    ...observation,
    get exit() { return observation.exit; },
    get close() { return observation.close; },
    get spawnFailed() { return observation.spawnFailed; },
    get treeConfirmed() { return confirmed || spawnFailureReleased(); },
    ownershipReleased: released.promise,
    waitForRelease: released.wait,
    confirmTree,
    checkScopeRelease,
    terminate,
    cleanupStreams,
    async drain(budgetMs: number) {
      const result = await observation.waitForOutput(budgetMs);
      if (!result) cleanupStreams();
      return result;
    },
  };
}

export type ProcessOwner = ReturnType<typeof ownChildProcess>;
