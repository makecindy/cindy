import { ensureGitDirectoryReady, currentOperationBudget, operationCheckpoint, operationWait } from '../utils/operationBudget';

const repoQueues = new Map<string, Promise<unknown>>();

export function enqueueGitRepoWrite<T>(repoRoot: string, task: () => Promise<T>): Promise<T> {
  const prev = repoQueues.get(repoRoot) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(async () => {
    operationCheckpoint();
    await ensureGitDirectoryReady(repoRoot);
    try {
      return await task();
    } finally {
      await currentOperationBudget()?.drain();
    }
  });
  const tail = run.catch(() => undefined);
  repoQueues.set(repoRoot, tail);
  void tail.finally(() => {
    if (repoQueues.get(repoRoot) === tail) repoQueues.delete(repoRoot);
  });
  return operationWait(run);
}
