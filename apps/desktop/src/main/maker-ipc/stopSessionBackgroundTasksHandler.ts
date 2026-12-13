import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export interface StopSessionBackgroundTasksHandlerDeps {
  closeSession(sessionId: string): Promise<void>;
  clearBackgroundActivity(sessionId: string): void;
  noteSessionReset(sessionId: string): void;
  notifyGoalStop(sessionId: string): void | Promise<void>;
}

export function registerStopSessionBackgroundTasksHandler(
  registry: IpcHandlerRegistry,
  deps: StopSessionBackgroundTasksHandlerDeps,
): void {
  registry.handle(
    MAKER_INVOKE.STOP_SESSION_BACKGROUND_TASKS,
    async (_event, sessionId: unknown) => {
      if (typeof sessionId !== 'string') {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }

      deps.noteSessionReset(sessionId);
      let goalPause: Promise<void>;
      try {
        goalPause = Promise.resolve(deps.notifyGoalStop(sessionId));
      } catch (error) {
        goalPause = Promise.reject(error);
      }
      const [closeResult, goalPauseResult] = await Promise.allSettled([
        deps.closeSession(sessionId),
        goalPause,
      ]);
      if (closeResult.status === 'fulfilled') {
        deps.clearBackgroundActivity(sessionId);
      }
      if (closeResult.status === 'rejected') throw closeResult.reason;
      if (goalPauseResult.status === 'rejected') throw goalPauseResult.reason;
      return { ok: true as const };
    },
  );
}
