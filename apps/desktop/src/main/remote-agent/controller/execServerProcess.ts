import type { ChildProcess } from 'node:child_process';

const FORCE_AFTER_MS = 1_000;
const GIVE_UP_AFTER_MS = 2_000;

function kill(child: ChildProcess, signal?: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
  }
}

export function isExecServerRunning(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

export function stopExecServer(child: ChildProcess, force: boolean): Promise<boolean> {
  if (!isExecServerRunning(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const forceTimer = force ? setTimeout(() => kill(child, 'SIGKILL'), FORCE_AFTER_MS) : undefined;
    const giveUpTimer = setTimeout(() => resolve(false), GIVE_UP_AFTER_MS);
    child.once('exit', () => {
      clearTimeout(forceTimer);
      clearTimeout(giveUpTimer);
      resolve(true);
    });
    try {
      child.stdin?.end();
    } catch {
    }
    if (force || process.platform !== 'win32') kill(child);
  });
}
