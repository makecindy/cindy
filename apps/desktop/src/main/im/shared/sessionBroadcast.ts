import { BrowserWindow } from 'electron';

import { tapWindowBroadcast } from '../../device-link/broadcast-tap';
import { emitSessionCreated } from '../../localDb/ipc/sessionCreatedBroadcast';
import { invalidateSessionGetFlight } from '../../localDb/ipc/sessionGetSingleFlight';

export function broadcastSessionCreated(sessionId: string): void {
  emitSessionCreated(sessionId);
}

export function broadcastSessionPatched(sessionId: string, patch: Record<string, unknown>): void {
  invalidateSessionGetFlight(sessionId);
  tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch });
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('local-db:sessions:patched', { sessionId, patch });
    } catch {
    }
  }
}
