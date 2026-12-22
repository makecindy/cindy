import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { createBotPermissionSync } from './botPermissionSyncCore.js';

const sync = createBotPermissionSync({
  getMakerIfReady: () => getMakerIfReady(),
  broadcastSessionPatched: (sessionId, patch) => broadcastSessionPatched(sessionId, patch),
});

export async function syncBotLanePermission(sessionId: string): Promise<void> {
  return sync.syncBotLanePermission(sessionId);
}

export async function syncBotLinkedLanePermissions(canonicalSessionId: string): Promise<void> {
  return sync.syncBotLinkedLanePermissions(canonicalSessionId);
}

export async function syncBotPermissionsByBotId(botId: string, excludedSessionId = ''): Promise<void> {
  return sync.syncBotPermissionsByBotId(botId, excludedSessionId);
}
