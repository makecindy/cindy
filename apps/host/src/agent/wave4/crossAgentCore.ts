import { createCrossAgentOperations, type CrossAgentOperationPorts } from '../../../../desktop/src/main/cross-agent-convert/crossAgentOperationsCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../provisional-session-commit.js';

export type CrossAgentServices = Pick<SharedWiringServices, 'captureWave4' | 'eventHub' | 'taskWriteAdmission'>;
export const CROSS_AGENT_STEP_CHANNEL = 'maker:cross-agent:step';

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original project conversion writer retired');
}

function guarded(check: () => void) {
  try { check(); } catch (error) { if (isIpcError(error)) throw error; retired(); }
}

function failure(error: unknown): never {
  if (isIpcError(error)) throw error;
  const message = error instanceof Error ? error.message : '';
  if (message === '[INVALID_ITEMS]') throwIpcError('INVALID_PARAMS', 'Invalid conversion items');
  if (message === '[UNKNOWN_ITEMS]') throwIpcError('PRECONDITION_FAILED', 'Conversion items were not detected for this window');
  throw error;
}

export function createCrossAgentExecutor(ports: CrossAgentServices, overrides: Pick<CrossAgentOperationPorts, 'detect' | 'convert'> = {}) {
  const authority = ports.taskWriteAdmission;
  const operations = createCrossAgentOperations({
    ...overrides,
    emitStep: (_caller, event) => ports.eventHub.publish({
      type: 'plugin_push', channel: CROSS_AGENT_STEP_CHANNEL, payload: event, ownerStamp: authority.readOwnerStamp(),
    }),
  });

  function admit(request: HostIpcHandlerContext) {
    if (getDeviceLinkInvokeContext() || request.caller !== 'local' || !request.callerDocument || !request.registerReplyCheck)
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    let grant: NonNullable<ReturnType<CrossAgentServices['captureWave4']>>['scope'] | undefined;
    try { grant = ports.captureWave4(request)?.scope; } catch { grant = undefined; }
    if (!grant) retired();
    const scope = grant;
    if (!request.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Active account changed');
    const task = captureHostTaskWriteAdmission(authority, request);
    const current = () => {
      request.signal.throwIfAborted();
      guarded(() => scope.assertCurrent());
      assertHostTaskOwner(authority, request.owner);
    };
    current();
    request.registerReplyCheck(() => {
      try { current(); return true; } catch { return false; }
    });
    return {
      caller: [request.callerDocument, request.owner.dataOwnerId, request.owner.ownerGeneration].join('\u0000'),
      current,
      write() { current(); guarded(() => scope.assertBeforeCommit()); task(); },
    };
  }

  return {
    async detect(request: HostIpcHandlerContext, args: readonly unknown[]) {
      const { caller, current } = admit(request);
      try {
        return await operations.detect({ caller, assertCurrent: current }, args[0], args[1]);
      } catch (error) {
        return failure(error);
      }
    },
    async convert(request: HostIpcHandlerContext, args: readonly unknown[]) {
      const { caller, current, write } = admit(request);
      try {
        return await operations.convert({ caller, assertCurrent: write, assertDeliveryCurrent: current }, args[0]);
      } catch (error) {
        return failure(error);
      }
    },
  };
}
