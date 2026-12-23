import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import path from 'node:path';

const current = new AsyncLocalStorage<OperationBudget>();
type GitDirectoryCleanupProbe = () => boolean | Promise<boolean>;
const uncertainGitDirectories = new Map<string, Set<GitDirectoryCleanupProbe | undefined>>();
const directoryKey = (dir: string) =>
  process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);

export function quarantineGitDirectory(dir: string, cleanupProbe?: GitDirectoryCleanupProbe): void {
  const key = directoryKey(dir);
  const probes = uncertainGitDirectories.get(key) ?? new Set<GitDirectoryCleanupProbe | undefined>();
  probes.add(cleanupProbe);
  uncertainGitDirectories.set(key, probes);
}

export function assertGitDirectoryReady(dir: string): void {
  if (uncertainGitDirectories.has(directoryKey(dir))) {
    throw new Error('Git process cleanup unconfirmed; repository writes disabled until cleanup is verified');
  }
}

export async function ensureGitDirectoryReady(dir: string): Promise<void> {
  const key = directoryKey(dir);
  const probes = uncertainGitDirectories.get(key);
  if (probes) {
    for (const cleanupProbe of probes) {
      if (!cleanupProbe) continue;
      try {
        if (await cleanupProbe()) probes.delete(cleanupProbe);
      } catch {
        continue;
      }
    }
    if (probes.size === 0 && uncertainGitDirectories.get(key) === probes) {
      uncertainGitDirectories.delete(key);
    }
  }
  assertGitDirectoryReady(dir);
}

export class SnapshotOperationDeadlineError extends Error {
  constructor(message = 'Snapshot operation deadline exceeded', options?: ErrorOptions) {
    super(message, options);
    this.name = 'SnapshotOperationDeadlineError';
  }
}

export class SnapshotDispatchIntentDeadlineError extends SnapshotOperationDeadlineError {
  constructor(cause: SnapshotOperationDeadlineError) {
    super(
      '[SNAPSHOT_DISPATCH_INTENT_TIMEOUT] Snapshot operation deadline exceeded before confirming the send record. The message was not sent.',
      { cause },
    );
  }
}

export class OperationBudget {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly deadlineAtMs: number;
  private readonly children = new Set<Promise<unknown>>();

  constructor(readonly timeoutMs: number) {
    this.deadlineAtMs = performance.now() + timeoutMs;
  }

  cancel(reason: unknown = new Error('Snapshot cancelled')): void {
    this.controller.abort(reason);
  }

  check(): void {
    if (!this.signal.aborted && performance.now() >= this.deadlineAtMs) {
      this.cancel(new SnapshotOperationDeadlineError());
    }
    this.signal.throwIfAborted();
  }

  track<T>(promise: Promise<T>): Promise<T> {
    this.children.add(promise);
    void promise.finally(() => this.children.delete(promise)).catch(() => {});
    return promise;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.children]);
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const abort = () => this.cancel(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(
      () => this.cancel(new SnapshotOperationDeadlineError()),
      this.timeoutMs,
    );
    try {
      return await current.run(this, async () => {
        this.check();
        try {
          return await operationWait(Promise.resolve().then(task));
        } finally {
          await this.drain();
        }
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}

export function currentOperationBudget(): OperationBudget | undefined {
  return current.getStore();
}

export function operationCheckpoint(): void {
  current.getStore()?.check();
}

export async function operationWait<T>(promise: T | PromiseLike<T>): Promise<T> {
  const scope = current.getStore();
  if (!scope) return promise;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(scope.signal.reason);
    scope.signal.addEventListener('abort', abort, { once: true });
    if (scope.signal.aborted) abort();
  });
  try {
    const value = await Promise.race([promise, cancelled]);
    scope.check();
    return value;
  } finally {
    scope.signal.removeEventListener('abort', abort);
  }
}

export async function operationYield(index: number): Promise<void> {
  operationCheckpoint();
  if (current.getStore() && index % 256 === 0) {
    await setImmediate();
    operationCheckpoint();
  }
}
