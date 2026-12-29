import { throwIpcError } from '../utils/ipcValidate.js';
import { SESSION_REWIND_INPUT_LOCK_ID, type AgentInputCoordinator } from './agent-input-coordinator.js';

const STOP_TIMEOUT_MS = 15_000;

export function createSessionRewindStop(ports: {
  coordinator(): Pick<AgentInputCoordinator, 'ensureQueueRestored' | 'isQueueRestored' | 'setInteractionLock'
    | 'hasActiveTurnForRewind' | 'pausePendingQueueForRewind' | 'waitForRewindBoundaryIdle' | 'releaseRewindLockWhenIdle'> | null;
  stop(sessionId: string): Promise<unknown>;
  onReleaseError(sessionId: string, error: unknown): void;
}) {
  const active = new Set<string>();
  return {
    isActive: (sessionId: string) => active.has(sessionId),
    async run<T>(sessionId: string, action: () => Promise<T>, stop = ports.stop): Promise<T> {
      const coordinator = ports.coordinator();
      if (!coordinator) throwIpcError('INTERNAL', 'Agent input coordinator is not initialized');
      if (active.has(sessionId)) throwIpcError('SESSION_RUNNING', 'A rewind is already in progress for this session');
      let releaseOnExit = true;
      active.add(sessionId);
      try {
        await coordinator.ensureQueueRestored(sessionId).catch(() => undefined);
        if (!coordinator.isQueueRestored(sessionId)) throwIpcError('INTERNAL', 'Failed to restore queued input before rewind');
        coordinator.setInteractionLock(sessionId, SESSION_REWIND_INPUT_LOCK_ID, true, { preserveOnStop: true });
        if (coordinator.hasActiveTurnForRewind(sessionId)) await stop(sessionId);
        else coordinator.pausePendingQueueForRewind(sessionId);
        if (!await coordinator.waitForRewindBoundaryIdle(sessionId, STOP_TIMEOUT_MS)) {
          releaseOnExit = false;
          void coordinator.releaseRewindLockWhenIdle(sessionId, SESSION_REWIND_INPUT_LOCK_ID)
            .then(() => active.delete(sessionId))
            .catch(error => ports.onReleaseError(sessionId, error));
          throwIpcError('SESSION_RUNNING', 'Timed out waiting for the session to stop before rewind');
        }
        return await action();
      } finally {
        coordinator.pausePendingQueueForRewind(sessionId);
        if (releaseOnExit) {
          coordinator.setInteractionLock(sessionId, SESSION_REWIND_INPUT_LOCK_ID, false);
          active.delete(sessionId);
        }
      }
    },
  };
}
