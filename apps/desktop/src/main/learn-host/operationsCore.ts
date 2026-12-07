import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import type { LearnRunPublic, LearnStartRequest } from '../../shared/learnTypes.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { LearnError, type LearnController } from './controllerCore.js';

type LearnOperationsController = Pick<LearnController,
  'startLearn' | 'listRuns' | 'getProposalDiff' | 'apply' | 'discard' | 'cancel'>;

/** LearnError.code → IpcErrorCode(同名直传;controller 的 code 集合就是按此设计的)。 */
function rethrow(err: unknown): never {
  if (err instanceof LearnError) {
    // 不强转:LearnError.code 的字面量联合必须是 IpcErrorCode 的子集,新增
    // code 没进枚举会在这里编译报错(规则 13 禁 as 强转绕过)。
    const code: IpcErrorCode = err.code;
    throwIpcError(code, err.message);
  }
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

export function createLearnOperations(deps: {
  getController(): LearnOperationsController | null;
  isEnabled(): boolean;
  warn(...args: unknown[]): void;
}) {
  async function withController<T>(action: (controller: LearnOperationsController) => Promise<T>): Promise<T> {
    try {
      const controller = deps.getController();
      if (!controller) throwIpcError('INTERNAL', 'learn host is not ready');
      return await action(controller);
    } catch (err) {
      rethrow(err);
    }
  }

  return {
    async start(req: LearnStartRequest) {
      if (!deps.isEnabled()) {
        throwIpcError('PERMISSION_DENIED', 'Cindy Learn is disabled in Local Skills.');
      }
      return withController(controller => controller.startLearn(req));
    },

    // Keep the window's readiness check distinct from an empty, loaded store.
    async listRuns(): Promise<{ runs: LearnRunPublic[]; ready: boolean }> {
      try {
        const controller = deps.getController();
        if (!controller) return { runs: [], ready: false };
        return { runs: await controller.listRuns(), ready: true };
      } catch (err) {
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
