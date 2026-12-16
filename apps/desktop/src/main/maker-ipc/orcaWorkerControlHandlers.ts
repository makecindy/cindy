import { createOrcaWorkerLifecycleCommands, idleOrcaWorker, type OrcaWorkerLifecyclePorts, type OrcaWorkerControlResult } from './orcaWorkerLifecycleCore.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { throwOrcaServiceFailure } from './orcaServiceFailure.js';

export interface OrcaWorkerControlHandlerDeps extends OrcaWorkerLifecyclePorts {
  updateWorker(params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }): Promise<OrcaWorkerControlResult>;
}

export function registerOrcaWorkerControlHandlers(
  registry: IpcHandlerRegistry,
  deps: OrcaWorkerControlHandlerDeps,
): void {
  const commands = createOrcaWorkerLifecycleCommands(deps);
  const handleIdle = (body: unknown) => idleOrcaWorker(body, input => deps.idleWorker(input), deps);
  registry.handle(MAKER_INVOKE.WORKER_IDLE, (_event, body) => handleIdle(body));
  registry.handle(MAKER_INVOKE.WORKER_ACKNOWLEDGE_DONE, (_event, body) => commands.acknowledgeDone(body));
  registry.handle(MAKER_INVOKE.WORKER_ARCHIVE, (_event, body) => commands.archive(body));

  registry.handle(MAKER_INVOKE.WORKER_UPDATE, async (_e, body: unknown) => {
    const b = readWorkerUpdatePayload(body);
    let result: Awaited<ReturnType<OrcaWorkerControlHandlerDeps['updateWorker']>>;
    try {
      result = await deps.updateWorker({
        callerLeadSessionId: b.leadSessionId,
        workerId: b.workerId,
        ...(b.role !== undefined ? { role: b.role } : {}),
        ...(b.label !== undefined ? { label: b.label } : {}),
      });
    } catch (err) {
      if (isIpcError(err)) throw err;
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
    if (!result.ok) throwOrcaServiceFailure(result);
    deps.logInfo('updateWorker done', { workerId: b.workerId });
    return result;
  });
}

export function readWorkerUpdatePayload(body: unknown): {
  leadSessionId: string;
  workerId: string;
  role?: string;
  label?: string;
} {
  const b = body as Record<string, unknown> | null | undefined;
  if (!b || typeof b.workerId !== 'string') throwIpcError('INVALID_PARAMS', 'workerId required');
  if (typeof b.leadSessionId !== 'string') throwIpcError('INVALID_PARAMS', 'leadSessionId required');
  if (b.role !== undefined && typeof b.role !== 'string') {
    throwIpcError('INVALID_PARAMS', 'role must be a string');
  }
  if (b.label !== undefined && typeof b.label !== 'string') {
    throwIpcError('INVALID_PARAMS', 'label must be a string');
  }
  if (b.role === undefined && b.label === undefined) {
    throwIpcError('INVALID_PARAMS', 'role or label required');
  }
  return {
    leadSessionId: b.leadSessionId,
    workerId: b.workerId,
    ...(typeof b.role === 'string' ? { role: b.role } : {}),
    ...(typeof b.label === 'string' ? { label: b.label } : {}),
  };
}
