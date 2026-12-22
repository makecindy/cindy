import { BrowserWindow } from 'electron';

import { tapWindowBroadcast } from '../../device-link/broadcast-tap';
import { isProvisionalSession } from '../provisionalSessions';

export function emitSessionListChangedLocally(sessionId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('local-db:sessions:created', { sessionId });
    } catch {
    }
  }
}

export interface SessionCreatedBroadcastOptions {
  includeArchived?: boolean;
  silentPendingArchive?: boolean;
}

export function emitSessionCreated(
  sessionId: string,
  options?: SessionCreatedBroadcastOptions,
): void {
  const payload: {
    sessionId: string;
    includeArchived?: true;
    silentPendingArchive?: true;
  } = {
    sessionId,
    ...(options?.includeArchived ? { includeArchived: true as const } : {}),
    ...(options?.silentPendingArchive ? { silentPendingArchive: true as const } : {}),
  };
  if (!isProvisionalSession(sessionId)) tapWindowBroadcast('local-db:sessions:created', payload);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('local-db:sessions:created', payload);
    } catch {
    }
  }
}
