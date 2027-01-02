import { spawn, type ChildProcess } from 'node:child_process';
import { ownChildProcess, type ObservedProcess, type ProcessOwner, type ProcessOwnerOptions } from '../utils/process-observation';
export type { ProcessCompletion } from '../utils/process-observation';

export function capAppend(current: string, chunk: string, cap: number): string {
  if (current.length >= cap) return current;
  const remain = cap - current.length;
  return chunk.length > remain ? current + chunk.slice(0, remain) : current + chunk;
}

const WIN32_TASKKILL_MAX_ATTEMPTS = 3;
const WIN32_TASKKILL_RETRY_DELAY_MS = 150;
const WIN32_TASKKILL_ATTEMPT_TIMEOUT_MS = 2_000;

export interface KillProcessTreeOptions {
  requireWindowsIdentityBoundTermination?: boolean;
}

function childExited(child: ChildProcess): boolean {
  return typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
}

function killDirectChild(child: ChildProcess): void {
  try {
    child.kill('SIGKILL');
  } catch {
  }
}

function killWindowsTreeBestEffort(
  pid: number,
  child: ChildProcess,
  attempt: number,
  onSettled?: (treeTerminated: boolean) => void,
): void {
  if (childExited(child)) {
    onSettled?.(false);
    return;
  }
  try {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.unref?.();
    let attemptFinished = false;
    const clearAttemptTimeout = (): void => {
      clearTimeout(attemptTimer);
    };
    const onTimeout = (): void => {
      if (attemptFinished) return;
      attemptFinished = true;
      try {
        killer.kill?.('SIGKILL');
      } catch {
      }
      if (!childExited(child)) killDirectChild(child);
      onSettled?.(false);
    };
    const attemptTimer = setTimeout(onTimeout, WIN32_TASKKILL_ATTEMPT_TIMEOUT_MS);
    attemptTimer.unref?.();
    const onFailure = (): void => {
      clearAttemptTimeout();
      if (attemptFinished) return;
      attemptFinished = true;
      if (childExited(child)) {
        onSettled?.(false);
        return;
      }
      if (attempt < WIN32_TASKKILL_MAX_ATTEMPTS) {
        setTimeout(
          () => killWindowsTreeBestEffort(pid, child, attempt + 1, onSettled),
          WIN32_TASKKILL_RETRY_DELAY_MS,
        ).unref?.();
      } else {
        killDirectChild(child);
        onSettled?.(false);
      }
    };
    killer.on('exit', (code) => {
      clearAttemptTimeout();
      if (code !== 0) {
        onFailure();
        return;
      }
      if (attemptFinished) return;
      attemptFinished = true;
      onSettled?.(true);
    });
    killer.on('error', onFailure);
  } catch {
    killDirectChild(child);
    onSettled?.(false);
  }
}

function killWindowsIdentityBoundFailClosed(child: ChildProcess): void {
  if (!childExited(child)) killDirectChild(child);
}

export function killProcessTree(
  pid: number | undefined,
  child: ChildProcess,
  onSettled?: (treeTerminated: boolean) => void,
  options: KillProcessTreeOptions = {},
): void {
  if (process.platform === 'win32' && pid) {
    if (options.requireWindowsIdentityBoundTermination) {
      killWindowsIdentityBoundFailClosed(child);
    } else {
      killWindowsTreeBestEffort(pid, child, 1, onSettled);
    }
    return;
  }
  if (process.platform !== 'win32' && pid) {
    try {
      process.kill(-pid, 'SIGKILL');
      onSettled?.(true);
      return;
    } catch {
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
  }
  onSettled?.(false);
}

import { AsyncLocalStorage } from 'node:async_hooks';

const processScope = new AsyncLocalStorage<SchedulerProcessScope>();

export class SchedulerProcessScope {
  private closed = false;
  private readonly children = new Set<ProcessOwner & { killTree?: () => void }>();

  constructor(
    private readonly onLateTrack?: (scope: SchedulerProcessScope) => void,
    private readonly parent?: SchedulerProcessScope,
    private readonly onChildrenChanged?: (scope: SchedulerProcessScope) => void,
  ) {}

  get hasChildren(): boolean { return this.children.size > 0; }

  run<T>(fn: () => T): T { return processScope.run(this, fn); }

  assertOpen(): void {
    this.parent?.assertOpen();
    if (this.closed) throw new Error('Scheduler process scope is closed');
  }

  track(process: ProcessOwner & { killTree?: () => void }): void {
    if (this.children.has(process)) return;
    this.children.add(process);
    this.onChildrenChanged?.(this);
    this.parent?.track(process);
    void process.ownershipReleased.then(() => {
      this.children.delete(process);
      this.onChildrenChanged?.(this);
    });
    if (this.closed) {
      this.onLateTrack?.(this);
      this.stop(process, 2_000);
    }
  }

  private stop(child: ProcessOwner & { killTree?: () => void }, budgetMs: number): void {
    child.boundCompletion(budgetMs, () => {});
    void child.terminate(budgetMs);
  }

  async shutdown(budgetMs = 2_000): Promise<boolean> {
    this.closed = true;
    const children = [...this.children];
    for (const child of children) this.stop(child, budgetMs);
    await Promise.all(children.map(child => child.waitForRelease(budgetMs)));
    return !this.hasChildren;
  }
}

export function assertSchedulerProcessScopeOpen(): void { processScope.getStore()?.assertOpen(); }

export interface SchedulerProcessHandle {
  child: ObservedProcess;
  scopeEmpty: () => boolean;
  terminate: (settled: (confirmed: boolean) => void) => void;
  abandon?: () => void;
}

export type SchedulerOwnerOptions = Omit<ProcessOwnerOptions, 'terminate'> & KillProcessTreeOptions & {
  scoped?: boolean;
};

function createProcessOwner(child: ObservedProcess, options: SchedulerOwnerOptions = {}, handle?: SchedulerProcessHandle): ProcessOwner {
  const scopeEmpty = handle?.scopeEmpty ?? options.scopeEmpty ?? (options.scoped && process.platform !== 'win32' && child.pid
    ? () => {
      try { process.kill(-child.pid!, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    }
    : undefined);
  let budget = 2_000;
  const owner = ownChildProcess(child, {
    ...options,
    scopeEmpty,
    terminate: settled => {
      let finished = false;
      let pollTimer: NodeJS.Timeout | undefined;
      const finish = (confirmed: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearTimeout(pollTimer);
        settled(confirmed);
      };
      const deadline = setTimeout(() => finish(false), budget);
      deadline.unref?.();
      const terminate = handle?.terminate ?? ((done: (confirmed: boolean) => void) => {
        const confirmScope = () => {
          try { if (scopeEmpty?.()) { done(true); return; } } catch {}
          if (!finished) {
            pollTimer = setTimeout(confirmScope, 100);
            pollTimer.unref?.();
          }
        };
        if (scopeEmpty && process.platform !== 'win32') {
          try { if (scopeEmpty()) { done(true); return; } } catch {}
          killDirectChild(child as ChildProcess);
          confirmScope();
        } else if (process.platform !== 'win32') {
          killDirectChild(child as ChildProcess);
          done(false);
        } else {
          killProcessTree(child.pid, child as ChildProcess, delivered => done(delivered), options);
          if (options.requireWindowsIdentityBoundTermination) done(false);
        }
      });
      try { terminate(finish); } catch { finish(false); }
    },
  });
  if (scopeEmpty) {
    void owner.physicalCompletion.then(() => {
      const poll = () => {
        owner.checkScopeRelease();
        if (!owner.treeConfirmed) {
          const timer = setTimeout(poll, 100);
          timer.unref?.();
        }
      };
      poll();
    });
  }
  const originalTerminate = owner.terminate;
  return Object.assign(owner, {
    terminate: (budgetMs: number) => {
      budget = budgetMs;
      return originalTerminate(budgetMs);
    },
  });
}

export function ownProcess(
  child: ChildProcess | SchedulerProcessHandle,
  options: SchedulerOwnerOptions = {},
): ProcessOwner {
  const handle = 'child' in child ? child : undefined;
  const owner = createProcessOwner(handle?.child ?? child as ChildProcess, options, handle);
  processScope.getStore()?.track(owner);
  return owner;
}

export function observeProcess(child: ChildProcess, killWaitMs: number, options: SchedulerOwnerOptions = {}) {
  const owner = createProcessOwner(child, options);
  const lifecycle = Object.assign(owner, {
    killTree: () => owner.boundCompletion(killWaitMs, () => { void owner.terminate(killWaitMs); }),
  });
  processScope.getStore()?.track(lifecycle);
  return lifecycle;
}
