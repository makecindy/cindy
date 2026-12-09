import { normalizeWorkingDirForStorage } from '../../shared/workingDir';

let _lastWorkingDir: string | null = null;
const listeners = new Set<() => void>();

export function setLastWorkingDir(dir: string | null): void {
  _lastWorkingDir = normalizeWorkingDirForStorage(dir);
  for (const l of listeners) l();
}

export function getLastWorkingDir(): string | null {
  return _lastWorkingDir;
}

export function subscribeToLastWorkingDir(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
