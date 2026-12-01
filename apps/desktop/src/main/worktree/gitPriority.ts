import { AsyncLocalStorage } from 'node:async_hooks';

// Async-local flag marking background maintenance scopes (such as worktree
// recycling) whose Git subprocesses should run at below-normal OS priority.
// Kept in a dedicated leaf module so tests mocking `./gitExec` keep working
// unchanged.
const lowPriorityGitStorage = new AsyncLocalStorage<boolean>();

export function runWithLowPriorityGit<T>(fn: () => T): T {
  return lowPriorityGitStorage.run(true, fn);
}

export function isLowPriorityGitScope(): boolean {
  return lowPriorityGitStorage.getStore() === true;
}
