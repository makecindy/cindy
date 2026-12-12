import { throwIpcError } from '../utils/ipcValidate.js';
import { throwOrcaServiceFailure } from './orcaServiceFailure.js';

export type OrcaWorkerControlResult =
  | { ok: true; workerId?: string }
  | { ok: false; errorCode: string; message: string };
type IdleWorkerExpectedStatus = 'done';

export interface OrcaWorkerLifecyclePorts {
  idleWorker(params: { callerLeadSessionId: string; workerId: string; expectedStatus?: IdleWorkerExpectedStatus }): Promise<OrcaWorkerControlResult>;
  archiveWorker(params: { callerLeadSessionId: string; workerId: string }): Promise<OrcaWorkerControlResult>;
  logInfo(message: string, fields?: Record<string, unknown>): void;
}

function readWorkerControlPayload(body: unknown): {
  leadSessionId: string;
  workerId: string;
  expectedStatus?: IdleWorkerExpectedStatus;
} {
  const b = body as Record<string, unknown> | null | undefined;
  if (!b || typeof b.workerId !== 'string') throwIpcError('INVALID_PARAMS', 'workerId required');
  if (typeof b.leadSessionId !== 'string') throwIpcError('INVALID_PARAMS', 'leadSessionId required');
  if (b.expectedStatus !== undefined && b.expectedStatus !== 'done') {
    throwIpcError('INVALID_PARAMS', 'expectedStatus must be done');
  }
  return {
    leadSessionId: b.leadSessionId,
    workerId: b.workerId,
    ...(b.expectedStatus === 'done' ? { expectedStatus: 'done' } : {}),
  };
}

export async function idleOrcaWorker(
  body: unknown,
  idleWorker: OrcaWorkerLifecyclePorts['idleWorker'],
  logger: Pick<OrcaWorkerLifecyclePorts, 'logInfo'>,
  forcedExpectedStatus?: IdleWorkerExpectedStatus,
) {
  const b = readWorkerControlPayload(body);

  let result: Awaited<ReturnType<OrcaWorkerLifecyclePorts['idleWorker']>>;
  try {
    result = await idleWorker({
      callerLeadSessionId: b.leadSessionId,
      workerId: b.workerId,
      ...(forcedExpectedStatus ? { expectedStatus: forcedExpectedStatus } : b.expectedStatus ? { expectedStatus: b.expectedStatus } : {}),
    });
  } catch (err) {
    throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
  }
  if (!result.ok) throwOrcaServiceFailure(result);
  logger.logInfo('idleWorker done', { workerId: b.workerId });
  return result;
}

export function createOrcaWorkerLifecycleCommands(deps: OrcaWorkerLifecyclePorts) {
  async function archive(body: unknown) {
    const b = readWorkerControlPayload(body);

    let result: Awaited<ReturnType<OrcaWorkerLifecyclePorts['archiveWorker']>>;
    try {
      result = await deps.archiveWorker({
        callerLeadSessionId: b.leadSessionId,
        workerId: b.workerId,
      });
    } catch (err) {
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
    if (!result.ok) throwOrcaServiceFailure(result);
    deps.logInfo('archiveWorker done', { workerId: b.workerId });
    return result;
  }
  return {
    acknowledgeDone: (body: unknown) => idleOrcaWorker(body, input => deps.idleWorker(input), deps, 'done'),
    archive,
  };
}
