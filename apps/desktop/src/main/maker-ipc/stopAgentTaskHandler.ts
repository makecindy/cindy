import { isIpcError } from '../../shared/ipc-errors.js';
import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

const log = createLogger('maker-ipc:stop-agent-task');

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

      let stage: 'stop-detached' | 'stop-runtime' = 'stop-detached';
      try {
        if (await deps.stopDetachedTask?.(sessionId, taskId)) return { ok: true as const };
        const session = deps.getLiveSession(sessionId);
        if (!session) return { ok: true as const };
        stage = 'stop-runtime';
        await session.stopBackgroundTask(taskId);
      } catch (e) {
        if (isIpcError(e)) throw e;
        const message = e instanceof Error ? e.message : String(e);
        if ((e instanceof Error && e.name === 'NotSupportedError') || /not supported/i.test(message)) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'stopBackgroundTask is not supported for this session');
        }
        if (!(e instanceof Error && e.name === 'AbortError')) {
          log.warn('stop agent task failed %j', { stage, code: extractSafeTransportErrorCode(e) });
        }
        throwIpcError('INTERNAL', `failed to stop background task: ${message}`);
      }
      return { ok: true as const };
    },
  );
}
