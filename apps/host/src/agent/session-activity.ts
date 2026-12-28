import { writeSessionListActivity } from '../../../desktop/src/main/localDb/sessionActivityWrite.js';
import { isEndedWriteSuppressed } from '../../../desktop/src/main/localDb/sessionActiveTurn.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';

const log = createLogger('localDb/sessions');

export function createHostSessionActivity(deps: {
  getOwner: () => CurrentDbClientSnapshot | null;
  publish: (event: { type: 'session_changed'; sessionId: string; patch: Record<string, string | null> }) => void;
}): (sessionId: string, atMs?: number, skipActiveGoal?: boolean, cause?: 'automatic-input') => Promise<void> {
  return async (id, atMs = Date.now(), skipActiveGoal = false, cause) => {
    if (isEndedWriteSuppressed()) return;
    const owner = deps.getOwner();
    if (!owner) return;
    try {
      const updated = await writeSessionListActivity(owner.client, id, atMs, skipActiveGoal, cause);
      if (updated[0]?.lastActivityAt != null && deps.getOwner() === owner) {
        deps.publish({ type: 'session_changed', sessionId: id, patch: {
          lastActivityAt: new Date(updated[0].lastActivityAt).toISOString(),
          updatedAt: new Date(updated[0].updatedAt).toISOString(),
          ...(updated[0].source === 'scheduler' ? { lastUserMessageOrigin: updated[0].lastUserMessageOrigin ?? null } : {}),
        } });
      }
    } catch (error) {
      log.warn('Failed to persist session list activity', { sessionId: id, error: String(error) });
    }
  };
}
