import { spawn, type ChildProcess } from 'node:child_process';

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

export type ProcessCompletion =
  | { kind: 'close'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'error'; code: null; spawnError: string }
  | { kind: 'kill-timeout'; code: null };

export function observeProcess(child: ChildProcess, killWaitMs: number) {
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;
  let resolveCompletion!: (result: ProcessCompletion) => void;
  const completion = new Promise<ProcessCompletion>(resolve => { resolveCompletion = resolve; });
  const settle = (result: ProcessCompletion): void => {
    if (settled) return;
    settled = true;
    clearTimeout(killTimer);
    resolveCompletion(result);
  };
  const onError = (error: Error) => settle({ kind: 'error', code: null, spawnError: error.message });
  child.on('error', onError);
  child.once('close', (code, signal) => {
    child.removeListener('error', onError);
    settle({ kind: 'close', code, signal });
  });
  const killTree = (): void => {
    if (settled || killTimer) return;
    killTimer = setTimeout(() => settle({ kind: 'kill-timeout', code: null }), killWaitMs);
    killTimer.unref?.();
    killProcessTree(child.pid, child);
  };
  return { completion, killTree };
}
