import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { withTransientRemoteRetry } from './remoteRetry';

export interface RemoteSyncRunner {
  run(): Promise<void>;
  isRunning(): boolean;
}

export interface RemoteSyncReopenCoordinator {
  captureVersion(): number;
  reopenAfter(failedAtVersion: number): Promise<void>;
}

export function createRemoteSyncReopenCoordinator(
  reopen: () => Promise<void>,
): RemoteSyncReopenCoordinator {
  let successfulVersion = 0;
  let recovery: {
    coveredFailureVersion: number;
    promise: Promise<void>;
  } | null = null;

  return {
    captureVersion: () => successfulVersion,
    reopenAfter(failedAtVersion): Promise<void> {
      if (recovery && recovery.coveredFailureVersion >= failedAtVersion) {
        return recovery.promise;
      }
      const nextVersion = successfulVersion + 1;
      const attempt = Promise.resolve().then(reopen).then(() => {
        successfulVersion = nextVersion;
      });
      const entry = { coveredFailureVersion: failedAtVersion, promise: attempt };
      recovery = entry;
      void attempt.catch(() => {
        if (recovery === entry) recovery = null;
      });
      return attempt;
    },
  };
}

export function createRemoteSyncRunner(task: () => Promise<void>): RemoteSyncRunner {
  let inFlight: Promise<void> | null = null;
  let runAgain = false;

  async function drain(): Promise<void> {
    let failure: { reason: unknown } | undefined;
    try {
      do {
        runAgain = false;
        try {
          await task();
        } catch (reason) {
          failure ??= { reason };
        }
      } while (runAgain);
      if (failure) throw failure.reason;
    } finally {
      inFlight = null;
    }
  }

  return {
    run(): Promise<void> {
      if (inFlight) {
        runAgain = true;
        return inFlight;
      }
      let resolveFlight!: (result: Promise<void>) => void;
      const flight = new Promise<void>(resolve => { resolveFlight = resolve; });
      inFlight = flight;
      resolveFlight(drain());
      return flight;
    },
    isRunning(): boolean {
      return !!inFlight;
    },
  };
}

export function useRemoteSyncTask(task: () => Promise<void>): () => Promise<void> {
  const taskRef = useRef(task);
  const runnerRef = useRef<RemoteSyncRunner | null>(null);

  useEffect(() => {
    taskRef.current = task;
  }, [task]);

  if (!runnerRef.current) {
    runnerRef.current = createRemoteSyncRunner(() => taskRef.current());
  }

  return useCallback(() => runnerRef.current?.run() ?? Promise.resolve(), []);
}

export interface RemoteSyncRequest {
  reason: string;
  replaceMessages?: boolean;
}

export interface RemoteSyncRun {
  reasons: readonly string[];
  replaceMessages: boolean;
  isStale(): boolean;
  signal: AbortSignal;
  satisfy(reason: string): void;
}

export function waitForRemoteSync<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Remote sync superseded'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('Remote sync superseded'));
    signal.addEventListener('abort', abort, { once: true });
    try {
      operation().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    } catch (error) {
      signal.removeEventListener('abort', abort);
      reject(error);
    }
  });
}

export function retryRemoteSyncRead<T>(run: Pick<RemoteSyncRun, 'signal' | 'isStale'>, read: () => Promise<T>): Promise<T> {
  return waitForRemoteSync(run.signal, () => withTransientRemoteRetry(() => {
    if (run.isStale()) throw new Error('Remote sync superseded');
    return waitForRemoteSync(run.signal, read);
  }));
}

export interface RemoteSyncCoordinator {
  setContext(contextKey: string): void;
  request(request: RemoteSyncRequest): Promise<void>;
  isRunning(): boolean;
}

export async function waitForCachedSubscription(
  run: Pick<RemoteSyncRun, 'signal'>,
  cached: boolean,
  subscription: Promise<unknown>,
  isSubscribed: () => boolean,
): Promise<void> {
  let failed = false;
  const settled = subscription.then(
    () => undefined,
    () => { failed = true; },
  );
  if (!cached) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const deadline = Date.now() + 2000;
  try {
    await waitForRemoteSync(run.signal, () => new Promise<void>(resolve => {
      const check = () => {
        if (stopped) return;
        if (timer !== undefined) clearTimeout(timer);
        if (failed || isSubscribed() || Date.now() >= deadline) {
          stopped = true;
          resolve();
        } else timer = setTimeout(check, Math.min(50, deadline - Date.now()));
      };
      check();
      void settled.then(check);
    }));
  } finally {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface PendingRemoteSync {
  reasons: Set<string>;
  replaceMessages: boolean;
}

function mergeRemoteSyncRequest(
  current: PendingRemoteSync | null,
  request: RemoteSyncRequest,
): PendingRemoteSync {
  const next = current ?? { reasons: new Set<string>(), replaceMessages: false };
  next.reasons.add(request.reason);
  next.replaceMessages = next.replaceMessages || request.replaceMessages === true;
  return next;
}

export function createRemoteSyncCoordinator(
  task: (run: RemoteSyncRun) => Promise<void>,
): RemoteSyncCoordinator {
  let contextKey: string | null = null;
  let generation = 0;
  let pending: PendingRemoteSync | null = null;
  let controller: AbortController | null = null;

  const runner = createRemoteSyncRunner(async () => {
    if (!pending) return;
    const next = pending;
    pending = null;
    const capturedGeneration = ++generation;
    const runController = new AbortController();
    controller = runController;
    try {
      const run: RemoteSyncRun = {
        reasons: [...next.reasons],
        replaceMessages: next.replaceMessages,
        isStale: () => generation !== capturedGeneration || runController.signal.aborted,
        signal: runController.signal,
        satisfy(reason) {
          if (generation !== capturedGeneration || !pending) return;
          pending.reasons.delete(reason);
          if (pending.reasons.size === 0 && !pending.replaceMessages) pending = null;
        },
      };
      const result = task(run);
      void result.catch(() => undefined);
      await waitForRemoteSync(runController.signal, () => result);
    } catch (error) {
      const cancelled = runController.signal.aborted;
      runController.abort();
      if (!cancelled && generation === capturedGeneration) throw error;
    } finally {
      if (controller === runController) controller = null;
    }
  });

  return {
    setContext(nextContextKey: string): void {
      if (contextKey === nextContextKey) return;
      contextKey = nextContextKey;
      generation += 1;
      controller?.abort();
      pending = null;
    },
    request(request: RemoteSyncRequest): Promise<void> {
      if (request.replaceMessages === true) {
        generation += 1;
        controller?.abort();
        pending = null;
      }
      pending = mergeRemoteSyncRequest(pending, request);
      const flight = runner.run();
      void flight.catch(() => undefined);
      return flight;
    },
    isRunning: runner.isRunning,
  };
}

export function useRemoteSyncCoordinator(
  task: (run: RemoteSyncRun) => Promise<void>,
  contextKey: string,
): (request: RemoteSyncRequest) => Promise<void> {
  const taskRef = useRef(task);
  const coordinatorRef = useRef<RemoteSyncCoordinator | null>(null);
  coordinatorRef.current ??= createRemoteSyncCoordinator((run) => taskRef.current(run));
  useLayoutEffect(() => {
    taskRef.current = task;
    coordinatorRef.current?.setContext(contextKey);
  }, [contextKey, task]);
  useEffect(() => () => coordinatorRef.current?.setContext('unmounted'), []);

  return useCallback(
    (request: RemoteSyncRequest) => coordinatorRef.current?.request(request) ?? Promise.resolve(),
    [],
  );
}
