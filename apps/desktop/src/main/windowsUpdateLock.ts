import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ATTACHED_CLIENT_DATA_PARENT } from './attachedClientDataCore.js';

const LOCK_VALID_MS = 30 * 60_000;

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isHeld(lock: string): boolean {
  try {
    const pid = Number(/^updating (\d+)$/.exec(readFileSync(lock, 'utf8'))?.[1]);
    return pid > 0 && Date.now() - statSync(lock).mtimeMs < LOCK_VALID_MS && isProcessRunning(pid);
  } catch {
    return false;
  }
}

function attachedClientDirectories(appData: string, region: string): string[] {
  const parent = join(appData, ATTACHED_CLIENT_DATA_PARENT);
  try {
    return readdirSync(parent).filter(name => name.startsWith(`${region}-`)).map(name => join(parent, name));
  } catch {
    return [];
  }
}

export function isWindowsUpdateRunning(input: { source: string; appData: string; region: string }): boolean {
  return [input.source, ...attachedClientDirectories(input.appData, input.region)]
    .some(directory => isHeld(join(directory, 'updates', '.updating')));
}
