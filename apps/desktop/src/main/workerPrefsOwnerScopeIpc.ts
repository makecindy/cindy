import type { IpcMain } from 'electron';
import { dataOwnerStorageKey } from './dataOwnerPath.js';
import { WORKER_PREFS_OWNER_SCOPE_KEY_CHANNEL } from '../shared/workerPrefsOwnerScope.js';

/** Return only the owner directory's opaque key, never the raw account id. */
export function registerWorkerPrefsOwnerScopeIpc(
  ipc: Pick<IpcMain, 'on'>,
  isTrustedSender: (event: Parameters<Parameters<IpcMain['on']>[1]>[0]) => boolean,
): void {
  ipc.on(WORKER_PREFS_OWNER_SCOPE_KEY_CHANNEL, (event, ownerId: unknown) => {
    event.returnValue = isTrustedSender(event)
      && typeof ownerId === 'string' && ownerId.length > 0 && ownerId.length <= 256
      ? dataOwnerStorageKey(ownerId)
      : null;
  });
}
