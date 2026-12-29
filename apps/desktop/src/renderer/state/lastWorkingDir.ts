import { useEffect } from 'react';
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

type SessionWorkingDir = {
  workspaceKind?: string | null;
  workingDir?: string | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
};

export function useLastLocalWorkingDir(
  ownsRoute: boolean,
  session: SessionWorkingDir | null,
  routeDeviceId?: string,
): void {
  const { workspaceKind, workingDir, remoteHostId, deviceLinkDeviceId } = session ?? {};
  const localWorkingDir = workspaceKind === 'project' && !remoteHostId && !deviceLinkDeviceId && !routeDeviceId
    ? workingDir ?? null
    : null;
  useEffect(() => {
    if (ownsRoute) setLastWorkingDir(localWorkingDir);
  }, [ownsRoute, localWorkingDir]);
}
