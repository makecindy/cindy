import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export interface StopAgentTaskHandlerDeps {
  getLiveSession(
    sessionId: string,
  ): { stopBackgroundTask(taskId: string): Promise<void> } | undefined;
  stopDetachedTask?(sessionId: string, taskId: string): Promise<boolean>;
}

export function registerStopAgentTaskHandler(
  registry: IpcHandlerRegistry,
  deps: StopAgentTaskHandlerDeps,
): void {
  registry.handle(
    MAKER_INVOKE.STOP_AGENT_TASK,
    async (_event, sessionId: unknown, taskId: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      if (typeof taskId !== 'string' || !taskId) {
        throwIpcError('INVALID_PARAMS', 'taskId required');
      }

      const session = deps.getLiveSession(sessionId);
      try {
        if (await deps.stopDetachedTask?.(sessionId, taskId)) return { ok: true as const };
        if (!session) return { ok: true as const };
        await session.stopBackgroundTask(taskId);
      } catch (e) {
        if (isIpcError(e)) throw e;
        const message = e instanceof Error ? e.message : String(e);
        if ((e instanceof Error && e.name === 'NotSupportedError') || /not supported/i.test(message)) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'stopBackgroundTask is not supported for this session');
        }
        throwIpcError('INTERNAL', `failed to stop background task: ${message}`);
      }
      return { ok: true as const };
    },
  );
}
