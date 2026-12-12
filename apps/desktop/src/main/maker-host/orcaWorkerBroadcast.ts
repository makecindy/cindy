import { BrowserWindow } from 'electron';

import { invalidateWorkersByLeadSingleFlight } from '../localDb/ipc/orcaWorkerListSingleFlight.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';

export interface OrcaWorkerBroadcastWindow {
  isDestroyed(): boolean;
  webContents: {
    send(channel: string, payload: unknown): void;
  };
}

export function broadcastOrcaWorkerChangedToWindows(
  windows: Iterable<OrcaWorkerBroadcastWindow>,
  leadSessionId: string,
): void {
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.ORCA_WORKER_CHANGED, { leadSessionId });
    } catch {
    }
  }
}

export function broadcastOrcaWorkerChanged(leadSessionId: string): void {
  invalidateWorkersByLeadSingleFlight(leadSessionId);
  broadcastOrcaWorkerChangedToWindows(BrowserWindow.getAllWindows(), leadSessionId);
}
