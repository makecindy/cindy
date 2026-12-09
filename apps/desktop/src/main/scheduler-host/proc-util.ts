import { spawn, type ChildProcess } from 'node:child_process';
import { ownChildProcess, type ProcessOwner, type ProcessOwnerOptions } from '../utils/process-observation';
export type { ProcessCompletion } from '../utils/process-observation';

export function capAppend(current: string, chunk: string, cap: number): string {
  if (current.length >= cap) return current;
  const remain = cap - current.length;
  return chunk.length > remain ? current + chunk.slice(0, remain) : current + chunk;
}

const WIN32_TASKKILL_MAX_ATTEMPTS = 3;
const WIN32_TASKKILL_RETRY_DELAY_MS = 150;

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
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    let attemptFinished = false;
    const onFailure = (): void => {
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

  get hasChildren(): boolean { return this.children.size > 0; }

  run<T>(fn: () => T): T { return processScope.run(this, fn); }

  assertOpen(): void {
    if (this.closed) throw new Error('Scheduler process scope is closed');
  }

  track(process: ProcessOwner & { killTree?: () => void }): void {
    if (this.children.has(process)) return;
    this.children.add(process);
    void process.ownershipReleased.then(() => this.children.delete(process));
    if (this.closed) this.stop(process, 2_000);
  }

  private stop(child: ProcessOwner & { killTree?: () => void }, budgetMs: number): void {
    if (child.killTree) child.killTree();
    else {
      child.boundCompletion(budgetMs, () => {});
      void child.terminate(budgetMs);
    }
  }

  async shutdown(budgetMs = 2_000): Promise<void> {
    this.closed = true;
    const children = [...this.children];
    for (const child of children) this.stop(child, budgetMs);
    await Promise.all(children.map(child => child.waitForRelease(budgetMs)));
  }
}

export function assertSchedulerProcessScopeOpen(): void { processScope.getStore()?.assertOpen(); }

function createProcessOwner(
  child: ChildProcess,
  options: Omit<ProcessOwnerOptions, 'terminate'> & KillProcessTreeOptions = {},
): ProcessOwner {
  return ownChildProcess(child, {
    ...options,
    terminate: settled => {
      killProcessTree(child.pid, child, delivered => {
        // On POSIX the boundary reports signal delivery, not group disappearance.
        settled(process.platform === 'win32' && delivered);
      }, options);
      // The existing identity-bound Windows boundary deliberately does not
      // invoke its callback: direct child termination cannot confirm the tree.
      if (process.platform === 'win32' && options.requireWindowsIdentityBoundTermination) settled(false);
    },
  });
}

export function ownProcess(
  child: ChildProcess,
  options: Omit<ProcessOwnerOptions, 'terminate'> & KillProcessTreeOptions = {},
): ProcessOwner {
  const owner = createProcessOwner(child, options);
  processScope.getStore()?.track(owner);
  return owner;
}

export function observeProcess(child: ChildProcess, killWaitMs: number) {
  const owner = createProcessOwner(child);
  const lifecycle = Object.assign(owner, {
    killTree: () => owner.boundCompletion(killWaitMs, () => { void owner.terminate(killWaitMs); }),
  });
  processScope.getStore()?.track(lifecycle);
  return lifecycle;
}
