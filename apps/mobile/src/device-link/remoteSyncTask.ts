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
    do {
      runAgain = false;
      await task();
    } while (runAgain);
  }

  return {
    run(): Promise<void> {
      if (inFlight) {
        runAgain = true;
        return inFlight;
      }
      inFlight = drain().finally(() => {
        inFlight = null;
      });
      return inFlight;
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
  cached: boolean | (() => boolean),
  subscription: Promise<unknown>,
  isSubscribed: () => boolean,
  onSlow?: () => void,
  subscribeChanged?: (listener: () => void) => () => void,
): Promise<void> {
  let failed = false;
  const settled = subscription.then(
    () => undefined,
    () => { failed = true; },
  );
  const shouldWait = typeof cached === 'function' ? cached : () => cached;
  if (!shouldWait()) return;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopped = false;
  const startedAt = Date.now();
  const deadline = startedAt + 2000;
  const clearTimers = () => {
    if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined; }
    if (slowTimer !== undefined) { clearTimeout(slowTimer); slowTimer = undefined; }
    if (deadlineTimer !== undefined) { clearTimeout(deadlineTimer); deadlineTimer = undefined; }
    if (unsubscribe) {
      const release = unsubscribe;
      unsubscribe = undefined;
      release();
    }
  };
  try {
    await waitForRemoteSync(run.signal, () => new Promise<void>((resolve, reject) => {
      const finish = () => {
        if (stopped || run.signal.aborted) return;
        stopped = true;
        clearTimers();
        resolve();
      };
      const triggerSlow = () => {
        if (!onSlow || stopped || run.signal.aborted) return;
        const notify = onSlow;
        onSlow = undefined;
        if (slowTimer !== undefined) { clearTimeout(slowTimer); slowTimer = undefined; }
        try { notify(); } catch (error) { stopped = true; clearTimers(); reject(error); }
      };
      const armSlowTimer = () => {
        if (!onSlow || stopped || run.signal.aborted) return;
        const remaining = 500 - (Date.now() - startedAt);
        if (remaining <= 0) { triggerSlow(); return; }
        slowTimer = setTimeout(() => {
          slowTimer = undefined;
          if (stopped || run.signal.aborted) return;
          if (Date.now() - startedAt >= 500) triggerSlow();
          else armSlowTimer();
        }, remaining);
      };
      const armDeadlineTimer = () => {
        if (stopped || run.signal.aborted) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) { finish(); return; }
        deadlineTimer = setTimeout(() => {
          deadlineTimer = undefined;
          if (stopped || run.signal.aborted) return;
          if (failed || isSubscribed() || !shouldWait() || Date.now() >= deadline) finish();
          else armDeadlineTimer();
        }, remaining);
      };
      const check = () => {
        if (stopped || run.signal.aborted) return;
        if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined; }
        if (failed || isSubscribed() || !shouldWait() || Date.now() >= deadline) {
          finish();
          return;
        }
        if (onSlow && Date.now() - startedAt >= 500) {
          triggerSlow();
          if (stopped) return;
        }
        if (!subscribeChanged) {
          pollTimer = setTimeout(check, Math.min(50, Math.max(0, deadline - Date.now())));
        }
      };
      check();
      if (stopped) return;
      if (subscribeChanged) {
        unsubscribe = subscribeChanged(check);
        armSlowTimer();
        armDeadlineTimer();
        check();
      }
      void settled.then(check);
    }));
  } finally {
    stopped = true;
    clearTimers();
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
  let inFlight: Promise<void> | null = null;
  let pending: PendingRemoteSync | null = null;
  let controller: AbortController | null = null;

  const drain = async (): Promise<void> => {
    let firstError: unknown = null;
    while (pending) {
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
        if (!cancelled && generation === capturedGeneration) firstError ??= error;
      } finally {
        if (controller === runController) controller = null;
      }
    }
    if (firstError !== null) throw firstError;
  };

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
      if (inFlight) return inFlight;
      inFlight = drain().finally(() => {
        inFlight = null;
      });
      void inFlight.catch(() => undefined);
      return inFlight;
    },
    isRunning(): boolean {
      return inFlight !== null;
    },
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
