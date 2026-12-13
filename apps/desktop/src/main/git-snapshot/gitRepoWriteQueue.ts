import {
  currentOperationBudget,
  ensureGitDirectoryReady,
  operationCheckpoint,
  operationWait,
} from '../utils/operationBudget';

export interface GitRepoWriteQueueTiming {
  queueWaitMs: number;
  revalidateMs: number;
  runMs: number;
  drainMs: number;
  totalMs: number;
  queuedBehindActive: boolean;
  failedStage?: 'queue-wait' | 'revalidate' | 'task' | 'drain';
}

export interface EnqueueGitRepoWriteOptions {
  onEntered?: (
    timing: Pick<GitRepoWriteQueueTiming, 'queueWaitMs' | 'revalidateMs' | 'queuedBehindActive'>,
  ) => void;
  onTiming?: (timing: GitRepoWriteQueueTiming) => void;
}

const repoQueues = new Map<string, Promise<unknown>>();

export function enqueueGitRepoWrite<T>(
  repoRoot: string,
  task: () => Promise<T>,
  options?: EnqueueGitRepoWriteOptions,
): Promise<T> {
  const enqueuedAt = performance.now();
  const queuedBehindActive = repoQueues.has(repoRoot);
  let acquiredAt: number | undefined;
  let revalidateStartedAt: number | undefined;
  let revalidateDoneAt: number | undefined;
  let taskStartedAt: number | undefined;
  let drainStartedAt: number | undefined;
  let drainDoneAt: number | undefined;
  let timingReported = false;
  const buildTiming = (
    now: number,
    failedStage?: GitRepoWriteQueueTiming['failedStage'],
  ): GitRepoWriteQueueTiming => ({
    queueWaitMs: Math.max(0, Math.round((acquiredAt ?? now) - enqueuedAt)),
    revalidateMs:
      revalidateStartedAt !== undefined
        ? Math.max(0, Math.round((revalidateDoneAt ?? now) - revalidateStartedAt))
        : 0,
    runMs:
      taskStartedAt !== undefined
        ? Math.max(0, Math.round((drainStartedAt ?? now) - taskStartedAt))
        : 0,
    drainMs:
      drainStartedAt !== undefined
        ? Math.max(0, Math.round((drainDoneAt ?? now) - drainStartedAt))
        : 0,
    totalMs: Math.max(0, Math.round(now - enqueuedAt)),
    queuedBehindActive,
    ...(failedStage ? { failedStage } : {}),
  });
  const currentStage = (): GitRepoWriteQueueTiming['failedStage'] => {
    if (drainStartedAt !== undefined) return 'drain';
    if (taskStartedAt !== undefined) return 'task';
    if (revalidateStartedAt !== undefined) return 'revalidate';
    return 'queue-wait';
  };
  const emitTiming = (timing: GitRepoWriteQueueTiming) => {
    if (timingReported) return;
    timingReported = true;
    try {
      options?.onTiming?.(timing);
    } catch {
    }
  };
  const prev = repoQueues.get(repoRoot) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    acquiredAt = performance.now();
    let failedStage: GitRepoWriteQueueTiming['failedStage'];
    try {
      operationCheckpoint();
      revalidateStartedAt = performance.now();
      await ensureGitDirectoryReady(repoRoot);
      revalidateDoneAt = performance.now();
      try {
        options?.onEntered?.({
          queueWaitMs: Math.max(0, Math.round(acquiredAt - enqueuedAt)),
          revalidateMs: Math.max(0, Math.round(revalidateDoneAt - revalidateStartedAt)),
          queuedBehindActive,
        });
      } catch {
      }
      taskStartedAt = performance.now();
      try {
        return await task();
      } catch (error) {
        failedStage = 'task';
        throw error;
      } finally {
        drainStartedAt = performance.now();
        await currentOperationBudget()?.drain();
        drainDoneAt = performance.now();
      }
    } catch (error) {
      failedStage ??= currentStage();
      throw error;
    } finally {
      emitTiming(buildTiming(performance.now(), failedStage));
    }
  });
  const tail = run.catch(() => undefined);
  repoQueues.set(repoRoot, tail);
  void tail.finally(() => {
    if (repoQueues.get(repoRoot) === tail) repoQueues.delete(repoRoot);
  });
  return operationWait(run).catch((error) => {
    emitTiming(buildTiming(performance.now(), currentStage()));
    throw error;
  });
}
