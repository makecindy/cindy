import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import type { LearnRunPublic, LearnStartRequest } from '../../shared/learnTypes.js';
import { noteUserTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { LearnError, type LearnController } from './controllerCore.js';

type LearnOperationsController = Pick<LearnController,
  'startLearn' | 'listRuns' | 'getProposalDiff' | 'apply' | 'discard' | 'cancel'>;

function rethrow(err: unknown): never {
  if (err instanceof LearnError) {
    const code: IpcErrorCode = err.code;
    throwIpcError(code, err.message);
  }
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

export function createLearnOperations(deps: {
  getController(): LearnOperationsController | null | Promise<LearnOperationsController | null>;
  isEnabled(): boolean;
  readRuns?: () => Promise<{ runs: LearnRunPublic[]; ready: boolean }>;
  preserveError?(error: unknown): boolean;
  warn(...args: unknown[]): void;
}) {
  async function withController<T>(action: (controller: LearnOperationsController) => Promise<T>): Promise<T> {
    try {
      const controller = await deps.getController();
      if (!controller) throwIpcError('INTERNAL', 'learn host is not ready');
      return await action(controller);
    } catch (err) {
      if (deps.preserveError?.(err)) throw err;
      rethrow(err);
    }
  }

  return {
    async start(req: LearnStartRequest) {
      if (!deps.isEnabled()) {
        throwIpcError('PERMISSION_DENIED', 'Cindy Learn is disabled in Local Skills.');
      }
      return withController(controller => {
        noteUserTokenRequest();
        return controller.startLearn(req);
      });
    },

    async listRuns(): Promise<{ runs: LearnRunPublic[]; ready: boolean }> {
      try {
        if (deps.readRuns) return await deps.readRuns();
        const controller = await deps.getController();
        if (!controller) return { runs: [], ready: false };
        return { runs: await controller.listRuns(), ready: true };
      } catch (err) {
        if (deps.preserveError?.(err)) throw err;
        deps.warn('list-runs failed (returning empty):', err);
        return { runs: [], ready: false };
      }
    },

    getProposalDiff(params: { runId: string }) {
      return withController(controller => controller.getProposalDiff(params.runId));
    },

    apply(params: { runId: string }) {
      return withController(controller => controller.apply(params.runId));
    },

    discard(params: { runId: string }) {
      return withController(async controller => {
        await controller.discard(params.runId);
        return { ok: true };
      });
    },

    cancel(params: { runId: string }) {
      return withController(async controller => {
        await controller.cancel(params.runId);
        return { ok: true };
      });
    },
  };
}
