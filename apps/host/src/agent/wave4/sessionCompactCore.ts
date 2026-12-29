import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';

export type SessionCompactServices = Pick<SharedWiringServices, 'taskWriteAdmission' | 'inputQueue'>
  & Partial<Pick<SharedWiringServices, 'captureWave4'>>;

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original session compaction writer retired');
}

export function readCompactCall(args: readonly unknown[]): [string, string | undefined] {
  const id = args[0];
  if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'sessionId required');
  const instructions = args[1] ?? undefined;
  if (instructions !== undefined && typeof instructions !== 'string')
    throwIpcError('INVALID_PARAMS', 'instructions must be a string when provided');
  return [id, instructions];
}

export function createSessionCompactExecutor(ports: SessionCompactServices) {
  return async function compactSession(request: HostIpcHandlerContext, args: readonly unknown[]): Promise<unknown> {
    if (getDeviceLinkInvokeContext() || request.caller !== 'local' || !request.callerDocument
        || !request.registerReplyCheck || !request.assertCallerAuthorized)
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    const [id, instructions] = readCompactCall(args);
    const grant = ports.captureWave4?.(request)?.scope;
    const queue = ports.inputQueue;
    if (!grant || typeof queue?.compactControl !== 'function') throwIpcError('PRECONDITION_FAILED', 'Original session compaction writer unavailable');
    const authority = ports.taskWriteAdmission;
    const owner = authority.readOwnerStamp();
    const current = () => {
      grant.assertCurrent();
      if (ports.inputQueue !== queue) retired();
      const now = authority.readOwnerStamp();
      if (!owner || !now || now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration)
        throwIpcError('OWNER_CHANGED', 'Original account retired');
    };
    const writable = async () => {
      current();
      grant.assertBeforeCommit();
      authority.assertWritable();
    };
    current();
    request.registerReplyCheck(() => {
      try { current(); return true; } catch { return false; }
    });
    const result = await queue.compactControl(id, instructions, writable, writable, current);
    current();
    return result ?? null;
  };
}
