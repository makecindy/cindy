import { activeOwnerScopeKey, getActiveAppSession } from '../appSessionState.js';
import { codexAccountHome } from './codex-account-auth.desktop.js';
import { getCodexHome } from './codex-home-path.js';
import { locateChildRollout, readCodexThreadStorageForArchiveAsync, prepareExternalCodexSessionForResume } from './codex-local-sessions.js';
import { CodexThreadLocations } from './codex-thread-locations.js';
import { desktopCodexLocalSessions } from './codexLocalSessions.desktop.js';
import { createCodexThreadStorage } from './codexThreadStorageCore.js';

const storage = createCodexThreadStorage({
  activeOwnerScopeKey: (...args) => activeOwnerScopeKey(...args),
  getActiveAppSession: (...args) => getActiveAppSession(...args),
  codexAccountHome: (...args) => codexAccountHome(...args),
  getCodexHome: (...args) => getCodexHome(...args),
  CodexThreadLocations,
  locateDamagedCodexIndex: desktopCodexLocalSessions.locateDamagedCodexIndex,
  readCodexThreadStorageForArchiveAsync: (...args) => readCodexThreadStorageForArchiveAsync(...args),
  prepareCodexRolloutForResume: (...args) => desktopCodexLocalSessions.prepareCodexRolloutForResume(...args),
  prepareExternalCodexSessionForResume: (...args) => prepareExternalCodexSessionForResume(...args),
});

export function ownerCodexThreadLocations(): CodexThreadLocations {
  return storage.ownerCodexThreadLocations();
}

export async function readCodexThreadStorageReadOnly(threadId: string): Promise<
  { historyHome: string; sqliteHome: string; rolloutPath?: string } | undefined
> {
  return storage.readCodexThreadStorageReadOnly(threadId);
}

export async function locateCodexChild(parent: string, child: string) {
  const storage = await readCodexThreadStorageReadOnly(parent);
  return storage && locateChildRollout(storage, child);
}

export async function prepareCodexResumeSession(
  threadId: string, context?: Parameters<typeof storage.prepareCodexResumeSession>[1],
): Promise<string | undefined> {
  return storage.prepareCodexResumeSession(threadId, context);
}

export async function resolveCodexThreadStorage(threadId: string, options?: Parameters<typeof storage.resolveCodexThreadStorage>[1]) {
  return storage.resolveCodexThreadStorage(threadId, options);
}

export async function recordCodexThreadLocation(threadId: string, storageHome: string, rolloutPath?: string): Promise<void> {
  return storage.recordCodexThreadLocation(threadId, storageHome, rolloutPath);
}
