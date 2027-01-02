import type { DbSlimmingScanResult } from '../../shared/localDbMaintenance';
import { extractIpcError } from '@/utils/ipcError';

export function isSlimmingSpaceInsufficient(scan: DbSlimmingScanResult): boolean {
  return scan.databaseVolumeFreeBytes !== null && scan.databaseVolumeFreeBytes < scan.temporaryBytesRequired;
}

const RESTART_WAIT_DEADLINE_MS = 5 * 60_000;
const RESTART_RETRY_FIRST_MS = 250;
const RESTART_RETRY_MAX_MS = 2_000;

export async function awaitSlimmingRestart(attempt: string, isAlive: () => boolean, deadlineMs = RESTART_WAIT_DEADLINE_MS) {
  const until = Date.now() + deadlineMs;
  let delay = RESTART_RETRY_FIRST_MS;
  while (isAlive()) {
    try {
      const reply = await window.electronAPI.localDb.maintenance.restartOutcome(attempt);
      return isAlive() ? reply.outcome : null;
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (code === 'OWNER_CHANGED') return isAlive() ? 'owner-changed' : null;
      if (code !== 'RESULT_UNKNOWN' && code !== 'CONNECTION_TIMEOUT') return null;
    }
    if (Date.now() + delay > until) return null;
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, RESTART_RETRY_MAX_MS);
  }
  return null;
}
