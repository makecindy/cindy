import { restartBotRuntime } from '../../../../desktop/src/main/maker-ipc/botRuntimeRestart.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export interface CompanionRestartQueue {
  isTurnRunning(sessionId: string): boolean;
  isTurnRecovering(sessionId: string): boolean;
  hasPendingQueuedWork(sessionId: string): boolean;
  rebuildCompanionContext(sessionId: string, assertCurrent: () => void): Promise<unknown>;
}

export function restartHostCompanion(queue: CompanionRestartQueue, sessionId: string, assertOwnerCurrent: () => void) {
  return restartBotRuntime(sessionId, assertOwnerCurrent, {
    stopInput(id) {
      if (queue.isTurnRunning(id) || queue.isTurnRecovering(id) || queue.hasPendingQueuedWork(id))
        throwIpcError('PRECONDITION_FAILED', 'Companion is busy; restart it after its current and queued work');
    },
    withSessionLock: (_id, run) => run(),
    async rebuild(id, assertCurrent) {
      if (await queue.rebuildCompanionContext(id, assertCurrent) !== 'rebuilt')
        throwIpcError('PRECONDITION_FAILED', 'Companion became busy before its context was rebuilt');
    },
    onClosed() {},
  });
}
