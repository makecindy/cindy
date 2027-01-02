import fs from 'node:fs';

export function tryAcquireLock(lockPath: string): number | null {
  try {
    return fs.openSync(lockPath, 'wx');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return null;
    throw err;
  }
}

export function releaseLock(lockPath: string, handle: number | null): void {
  if (handle == null) return;
  try {
    fs.closeSync(handle);
  } catch {
    void 0;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    void 0;
  }
}

export function lockHeldHint(lockPath: string): string {
  return `If no other project-context instance is running, delete the lock file manually: ${lockPath}`;
}
