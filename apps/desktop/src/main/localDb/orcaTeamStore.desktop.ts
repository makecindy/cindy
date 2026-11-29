import { BrowserWindow } from 'electron';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { notifyAgentIslandSessionPatch } from './agentIslandSessionPatch.js';
import { bindOrcaTeamStoreOutput } from './orcaTeamStore.js';
import { compactSessionToolResultsBestEffort } from './toolResultCompaction.js';

bindOrcaTeamStoreOutput({ broadcastSessionPatch, compactSessionToolResults: compactSessionToolResultsBestEffort });

function broadcastSessionPatch(sessionId: string, patch: Record<string, unknown>): void {
  notifyAgentIslandSessionPatch(sessionId, patch);
  tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch });
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('local-db:sessions:patched', { sessionId, patch });
    } catch {
      // best effort only
    }
  }
}
