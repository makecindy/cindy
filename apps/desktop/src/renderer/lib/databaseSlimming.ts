import type { DbSlimmingScanResult } from '../../shared/localDbMaintenance';
import { extractIpcError } from '@/utils/ipcError';

export function isSlimmingSpaceInsufficient(scan: DbSlimmingScanResult): boolean {
  return scan.databaseVolumeFreeBytes !== null && scan.databaseVolumeFreeBytes < scan.temporaryBytesRequired;
}

export async function awaitSlimmingRestart(attempt: string, isAlive: () => boolean) {
  for (;;) {
    if (!isAlive()) return null;
    try {
      const reply = await window.electronAPI.localDb.maintenance.restartOutcome(attempt);
      return isAlive() ? reply.outcome : null;
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (code === 'OWNER_CHANGED') return isAlive() ? 'owner-changed' : null;
      if (code !== 'RESULT_UNKNOWN' && code !== 'CONNECTION_TIMEOUT') return null;
    }
  }
}
