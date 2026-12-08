import path from 'node:path';
import { app } from 'electron';
import { dataOwnerStorageKey, isAppSessionBoundaryPending, peekCommittedAppSession } from '../appSessionState.js';
import { peekCommittedAuthIdentity } from '../authManager.js';
import type { CoreSettingsReadContext } from './readers/core.js';

export function getSettingsReadContext(): CoreSettingsReadContext | null {
  try {
    if (isAppSessionBoundaryPending()) return null;
    const session = peekCommittedAppSession();
    if (!session || (session.mode !== 'local' && session.mode !== 'cloud') || !session.dataOwnerId) return null;
    const auth = session.mode === 'cloud' ? peekCommittedAuthIdentity() : null;
    if (session.mode === 'cloud' && (!auth || !auth.isAuthenticated || auth.userId !== session.dataOwnerId)) return null;
    const userDataPath = app.getPath('userData');
    if (!userDataPath || !path.isAbsolute(userDataPath)) return null;
    const ownerRoot = path.join(userDataPath, 'owners', dataOwnerStorageKey(session.dataOwnerId));
    const latest = peekCommittedAppSession();
    if (isAppSessionBoundaryPending() || !latest || latest.mode !== session.mode
      || latest.dataOwnerId !== session.dataOwnerId || latest.generation !== session.generation) return null;
    return {
      mode: session.mode,
      dataOwnerId: session.dataOwnerId,
      generation: session.generation,
      ownerRoot,
      userDataPath,
      isAuthenticated: auth?.isAuthenticated ?? false,
      membershipKind: auth?.membershipKind ?? null,
      platform: process.platform,
      arch: process.arch,
    };
  } catch {
    return null;
  }
}

export function assertSettingsReadContext(captured: CoreSettingsReadContext): void {
  const current = getSettingsReadContext();
  if (!current || current.mode !== captured.mode || current.dataOwnerId !== captured.dataOwnerId
    || current.generation !== captured.generation || current.userDataPath !== captured.userDataPath
    || current.ownerRoot !== captured.ownerRoot || current.isAuthenticated !== captured.isAuthenticated
    || current.membershipKind !== captured.membershipKind || current.platform !== captured.platform
    || current.arch !== captured.arch) throw new Error('SETTINGS_OWNER_CHANGED');
}
