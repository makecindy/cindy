import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Worktree concurrency governance (Electron-free, shared by Desktop & Node Host).
 *
 * Lock hierarchy (strictly ordered to prevent deadlocks):
 *   1. Per-session precreated operation queue (WorktreeManager)
 *   2. Per-repo worktree creation queue (`withRepoWorktreeQueue`)
 *   3. Per-worktree physical resource lock (`withWorktreeResourceLock`)
 *   4. Process-wide heavy Multibox clone queue (`withMultiboxHeavyOpQueue`,
 *      per-repo concurrency = 1, cross-repo concurrency = 2)
 *
 * Lightweight non-Multibox `git worktree add --no-checkout` across different repos
 * never enters the Multibox queue and continues to run concurrently without regression.
 */

export const MULTIBOX_MAX_CONCURRENCY = 2;

interface QueueWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface HeavyWaiter extends QueueWaiter {
  repoKey?: string;
}

interface RepoQueueState {
  active: boolean;
  waiters: QueueWaiter[];
}

const repoQueues = new Map<string, RepoQueueState>();

interface HeavyQueue {
  limit: number;
  active: number;
  activeRepos: Set<string>;
  waiters: HeavyWaiter[];
}

function createHeavyQueue(limit: number): HeavyQueue {
  return { limit, active: 0, activeRepos: new Set(), waiters: [] };
}

const multibox = createHeavyQueue(MULTIBOX_MAX_CONCURRENCY);
const checkout = createHeavyQueue(2);

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason.trim() ? reason : 'Worktree creation aborted');
}

function normalizeRepoKeyString(resolvedPath: string): string {
  const normalized = path.resolve(resolvedPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Canonical repository key using `fs.realpath` (with `path.resolve` fallback) and
 * Windows case-folding so symlinked or differently-cased paths to the same repo
 * serialize properly.
 */
export async function canonicalRepoKey(repoPath: string): Promise<string> {
  try {
    return normalizeRepoKeyString(await fs.realpath(repoPath));
  } catch {
    return normalizeRepoKeyString(repoPath);
  }
}

export interface WorktreeQueueOptions {
  signal?: AbortSignal;
  onQueueWaitStart?: () => void;
  onQueueAcquired?: () => void;
}

/**
 * Serialize worktree creation per canonical base repository with FIFO ordering
 * and abortable queue waiting. Calling `releaseQueue()` early releases the repo
 * slot once metadata creation completes (matching PR #13203).
 */
export async function withRepoWorktreeQueue<T>(
  baseRepo: string,
  fn: (releaseQueue: () => void) => Promise<T>,
  options?: WorktreeQueueOptions,
): Promise<T> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const key = await canonicalRepoKey(baseRepo);
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  let state = repoQueues.get(key);
  if (!state) {
    state = { active: true, waiters: [] };
    repoQueues.set(key, state);
  } else if (!state.active) {
    state.active = true;
  } else {
    options?.onQueueWaitStart?.();
    await new Promise<void>((resolve, reject) => {
      const waiter: QueueWaiter = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = state!.waiters.indexOf(waiter);
          if (idx !== -1) state!.waiters.splice(idx, 1);
          reject(createAbortError(signal.reason));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      state!.waiters.push(waiter);
    });
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const current = repoQueues.get(key);
    if (!current) return;
    const next = current.waiters.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      next.resolve();
    } else {
      current.active = false;
      repoQueues.delete(key);
    }
  };

  if (signal?.aborted) {
    release();
    throw createAbortError(signal.reason);
  }

  options?.onQueueAcquired?.();
  try {
    return await fn(release);
  } finally {
    release();
  }
}

export interface MultiboxQueueOptions extends WorktreeQueueOptions {
  /**
   * Canonical base repository path. When provided, at most one Multibox
   * operation runs per repository while distinct repositories may overlap up
   * to `MULTIBOX_MAX_CONCURRENCY`, avoiding cross-repo head-of-line blocking.
   */
  baseRepo?: string;
}

/**
 * Process-wide concurrency cap for heavy Multibox clones (`git multibox add`
 * during both creation and restoration). Enforces at most 1 active clone per
 * canonical repository and up to `MULTIBOX_MAX_CONCURRENCY` across distinct
 * repositories. Acquire strictly as a leaf lock inside per-repo / per-worktree locks.
 */
export async function withMultiboxHeavyOpQueue<T>(
  fn: () => Promise<T>,
  options?: MultiboxQueueOptions,
): Promise<T> {
  return withHeavyQueue(multibox, fn, options);
}

/** The native checkout budget is independent of Multibox and has no per-repo restriction. */
export function withCheckoutQueue<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
  onQueueWaitStart?: () => void,
): Promise<T> {
  return withHeavyQueue(checkout, fn, { signal, onQueueWaitStart });
}

async function withHeavyQueue<T>(
  queue: HeavyQueue,
  fn: () => Promise<T>,
  options?: MultiboxQueueOptions,
): Promise<T> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const repoKey = options?.baseRepo ? await canonicalRepoKey(options.baseRepo) : undefined;
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const canAcquire =
    queue.active < queue.limit && (!repoKey || !queue.activeRepos.has(repoKey));

  if (canAcquire) {
    queue.active += 1;
    if (repoKey) queue.activeRepos.add(repoKey);
  } else {
    options?.onQueueWaitStart?.();
    if (signal?.aborted) throw createAbortError(signal.reason);
    await new Promise<void>((resolve, reject) => {
      const waiter: HeavyWaiter = { resolve, reject, signal, repoKey };
      if (signal) {
        const onAbort = () => {
          const idx = queue.waiters.indexOf(waiter);
          if (idx !== -1) queue.waiters.splice(idx, 1);
          reject(createAbortError(signal.reason));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      queue.waiters.push(waiter);
    });
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (repoKey) queue.activeRepos.delete(repoKey);
    queue.active = Math.max(0, queue.active - 1);
    // Wake eligible waiters in FIFO order, skipping waiters whose repository is
    // still held by another active slot so distinct repos never starve behind it.
    while (queue.active < queue.limit) {
      const idx = queue.waiters.findIndex(
        (waiter) => !waiter.repoKey || !queue.activeRepos.has(waiter.repoKey),
      );
      if (idx === -1) break;
      const [next] = queue.waiters.splice(idx, 1);
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      queue.active += 1;
      if (next.repoKey) queue.activeRepos.add(next.repoKey);
      next.resolve();
    }
  };

  if (signal?.aborted) {
    release();
    throw createAbortError(signal.reason);
  }

  try {
    options?.onQueueAcquired?.();
    return await fn();
  } finally {
    release();
  }
}

/** Whether the canonical repository already has an active worktree creation holding its queue. */
export async function isRepoWorktreeQueueBusy(baseRepo: string): Promise<boolean> {
  const key = await canonicalRepoKey(baseRepo);
  return repoQueues.get(key)?.active === true;
}

/** Whether any heavy Multibox operation is currently active in this process. */
export function hasActiveMultiboxHeavyOp(): boolean {
  return multibox.active > 0;
}

/** Whether all process-wide Multibox heavy-op slots are currently saturated. */
export function isMultiboxHeavyOpQueueBusy(): boolean {
  return multibox.active >= multibox.limit;
}

/**
 * Whether a new worktree creation for `baseRepo` would have to wait behind an
 * already-running operation. Callers use this to yield immediately into async
 * provisioning instead of burning a fast-wait budget while queued.
 */
export async function isWorktreeCreationQueueBusy(
  baseRepo: string,
  useMultibox: boolean,
): Promise<boolean> {
  if (useMultibox && isMultiboxHeavyOpQueueBusy()) return true;
  const key = await canonicalRepoKey(baseRepo);
  if (useMultibox && multibox.activeRepos.has(key)) return true;
  return repoQueues.get(key)?.active === true;
}

/** Test-only reset to ensure clean isolation between unit tests. */
export function resetWorktreeConcurrencyForTest(limit = MULTIBOX_MAX_CONCURRENCY): void {
  repoQueues.clear();
  multibox.activeRepos.clear();
  multibox.waiters.length = 0;
  multibox.active = 0;
  multibox.limit = limit;
}
