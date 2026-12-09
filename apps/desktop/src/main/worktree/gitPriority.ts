import { AsyncLocalStorage } from 'node:async_hooks';

const lowPriorityGitStorage = new AsyncLocalStorage<boolean>();

export function runWithLowPriorityGit<T>(fn: () => T): T {
  return lowPriorityGitStorage.run(true, fn);
}

export function isLowPriorityGitScope(): boolean {
  return lowPriorityGitStorage.getStore() === true;
}
