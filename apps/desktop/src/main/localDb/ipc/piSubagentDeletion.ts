import path from 'node:path';

import { getUserDataDir } from '../../userDataPath.js';

import { clearPiSubagentDeletedTombstone } from '@cindy/maker-core/pi-subagent-runs';

let cancelImpl: ((sessionId: string) => void) | null = null;

export function bindDeletedPiSubagentCleanupCancel(fn: (sessionId: string) => void): void {
  cancelImpl = fn;
}

export function cancelDeletedPiSubagentCleanup(sessionId: string): void {
  cancelImpl?.(sessionId);
}

export async function retireDeletedPiSubagentState(sessionId: string): Promise<void> {
  cancelDeletedPiSubagentCleanup(sessionId);
  await clearPiSubagentDeletedTombstone(
    path.join(getUserDataDir(), 'pi-agent-home'),
    sessionId,
  );
}
