import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.js';
import { handleCloseSessionRequest } from '../../../desktop/src/main/maker-ipc/closeSessionRequest.js';
import type { IpcHandler } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { registerStopSessionBackgroundTasksHandler } from '../../../desktop/src/main/maker-ipc/stopSessionBackgroundTasksHandler.js';

interface LiveTask {
  isTurnRunning(): boolean;
  listBackgroundTasks(): readonly unknown[];
}

interface HostCloseMaker {
  getSession(sessionId: string): LiveTask | null | undefined;
  closeSession(sessionId: string): Promise<void>;
}

export interface HostTaskBusyPorts {
  readonly maker: () => Pick<HostCloseMaker, 'getSession'> | null | undefined;
  readonly queue: {
    isTurnRunning(sessionId: string): boolean;
    isTurnRecovering(sessionId: string): boolean;
    isTurnSettling(sessionId: string): boolean;
    isTurnContinuationPending(sessionId: string): boolean;
    hasPendingQueuedWork(sessionId: string): boolean;
    hasQueuedItems(sessionId: string): boolean;
    hasActiveTurn?(sessionId: string): boolean;
  };
  readonly isProvisional: (sessionId: string) => boolean;
  readonly hasPendingInteraction: (sessionId: string) => boolean;
  readonly hasBackgroundActivity: (sessionId: string) => boolean;
}

export function createHostTaskBusy(ports: HostTaskBusyPorts) {
  const forArchive = (sessionId: string): boolean => {
    const maker = ports.maker();
    const live = maker?.getSession(sessionId);
    return !maker
      || ports.queue.isTurnRunning(sessionId)
      || ports.queue.isTurnRecovering(sessionId)
      || ports.queue.isTurnSettling(sessionId)
      || ports.queue.isTurnContinuationPending(sessionId)
      || Boolean(ports.queue.hasActiveTurn?.(sessionId))
      || Boolean(live?.isTurnRunning())
      || (live?.listBackgroundTasks().length ?? 0) > 0
      || ports.isProvisional(sessionId);
  };
  const hasQueueWork = (sessionId: string): boolean => ports.queue.isTurnSettling(sessionId)
    || ports.queue.isTurnContinuationPending(sessionId)
    || ports.queue.hasPendingQueuedWork(sessionId)
    || ports.queue.hasQueuedItems(sessionId);
  const forIdleClose = (sessionId: string): boolean => forArchive(sessionId)
    || hasQueueWork(sessionId)
    || ports.hasBackgroundActivity(sessionId)
    || ports.hasPendingInteraction(sessionId);
  const forDraftDiscard = (sessionId: string): boolean => ports.queue.isTurnRunning(sessionId)
    || ports.queue.isTurnRecovering(sessionId)
    || hasQueueWork(sessionId);
  return { forArchive, forIdleClose, forDraftDiscard };
}

export interface HostSessionClosePorts {
  readonly maker: () => Pick<HostCloseMaker, 'closeSession'> | null | undefined;
  readonly captureCurrent: () => () => void;
  readonly isBusyForIdleClose: (sessionId: string) => boolean;
  readonly captureInteractionCleanup: (sessionId: string) => () => void;
}

export function createHostSessionClose(ports: HostSessionClosePorts) {
  const underLock = async (sessionId: string, rawOpts: unknown, assertCurrent: () => void): Promise<boolean> => {
    assertCurrent();
    const cleanupInteractions = ports.captureInteractionCleanup(sessionId);
    let closed = false;
    await handleCloseSessionRequest({
      closeSession: async id => {
        assertCurrent();
        const maker = ports.maker();
        if (maker) { await maker.closeSession(id); closed = true; }
      },
      withRehydrateCloseSuppressed,
      cleanupPendingInteractions: cleanupInteractions,
      isBusyForIdleClose: ports.isBusyForIdleClose,
    }, sessionId, rawOpts);
    return closed;
  };
  const close = (sessionId: string, rawOpts: unknown, assertAuthority?: () => void): Promise<void> => {
    const assertCurrent = ports.captureCurrent();
    return withSendToSessionLock(sessionId, async () => {
      await underLock(sessionId, rawOpts, () => { assertAuthority?.(); assertCurrent(); });
    });
  };
  return Object.assign(close, { underLock });
}

export interface HostBackgroundTasksStopPorts {
  readonly closeSession: (sessionId: string, assertAuthority: () => void) => Promise<void>;
  readonly resetAutoResume: (sessionId: string) => void;
  readonly pauseGoal: (sessionId: string) => Promise<void> | undefined;
  readonly clearBackgroundActivity: (sessionId: string) => void;
}

export function createHostBackgroundTasksStop(ports: HostBackgroundTasksStopPorts) {
  return (sessionId: unknown, assertAuthority: () => void): Promise<{ ok: true }> => {
    let handler: IpcHandler | undefined;
    registerStopSessionBackgroundTasksHandler({ handle: (_channel, registered) => { handler = registered; } }, {
      closeSession: id => ports.closeSession(id, assertAuthority),
      clearBackgroundActivity: ports.clearBackgroundActivity,
      noteSessionReset: id => {
        assertAuthority();
        ports.resetAutoResume(id);
      },
      notifyGoalStop: ports.pauseGoal,
    });
    return Promise.resolve(handler!(undefined, sessionId)) as Promise<{ ok: true }>;
  };
}
