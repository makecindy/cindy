import {
  isTransientRemoteError,
  refreshRemoteDeviceSessions,
} from '@/features/device-link/refreshRemoteSessions';
import { createLogger } from '@/lib/logger';
import {
  agentCapabilitiesForDevice,
  makerApiForDevice,
  orcaWorkflowsForDevice,
} from '@/lib/makerTransport';
import { extractIpcError } from '@/utils/ipcError';
import {
  createDeferredUiAssignment,
  rememberDeferredUiAssignment,
  type DeferredUiAssignment,
} from './deferredUiAssignment';
import { buildDraftWorkerInitialTask } from './draftWorkerHandoff';
import { hasWorkerProjectFields, RemoteWorkerProjectCapabilityError } from './collaborationErrors';

const log = createLogger('remoteCollabHandoff');

function remoteWorkerPermissionModeUnsupportedError(): Error {
  return new Error(
    '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Orca Team Worker permission mode',
  );
}

function assertWorkerModelGroupCapability(raw: unknown): void {
  if ((raw as { supportsOrcaWorkerModelGroup?: boolean } | null)?.supportsOrcaWorkerModelGroup !== true) {
    throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Worker model groups');
  }
}

type WorkerProjectOptions = Pick<EnableOrcaOptions, 'executionDeviceId' | 'workingDir' | 'projectPath' | 'worktree' | 'workerDialogue'>;

function assertWorkerProjectCapability(raw: unknown, dialogueRequested: boolean): void {
  const caps = raw as { supportsOrcaWorkerProject?: boolean; supportsOrcaWorkerDialogue?: boolean } | null;
  if (caps?.supportsOrcaWorkerProject !== true || (dialogueRequested && caps.supportsOrcaWorkerDialogue !== true))
    throw new RemoteWorkerProjectCapabilityError();
}

async function readWorkerCreationCapabilities(
  deviceId: string,
  agent: EnableOrcaOptions['workerAgent'],
  projectRequested: boolean,
) {
  try {
    return await agentCapabilitiesForDevice(deviceId, agent === 'acp' ? 'claude-code' : agent);
  } catch (error) {
    if (projectRequested) throw new RemoteWorkerProjectCapabilityError(error);
    throw error;
  }
}

export async function assertRemoteWorkerCreationSupported(
  deviceId: string,
  options: WorkerProjectOptions & Pick<EnableOrcaOptions, 'modelGroup' | 'agentDeviceId' | 'workerPermissionMode'>,
  remoteFirstTeam = false,
): Promise<boolean> {
  const projectRequested = hasWorkerProjectFields(options) || options.workerDialogue === true;
  if (remoteFirstTeam) {
    await readRemoteCollabCapabilities(deviceId, { ...options, workerAgent: 'claude-code' });
    return true;
  }
  if (!projectRequested && !options.modelGroup) return false;
  const raw = await readWorkerCreationCapabilities(deviceId, 'claude-code', projectRequested);
  if (projectRequested) assertWorkerProjectCapability(raw, options.workerDialogue === true);
  if (options.modelGroup) assertWorkerModelGroupCapability(raw);
  return true;
}

async function readRemoteCollabCapabilities(
  deviceId: string,
  options: Pick<EnableOrcaOptions, 'workerAgent' | 'agentDeviceId' | 'modelGroup'> & WorkerProjectOptions,
): Promise<{
  supportsOrcaWorkerPermissionMode?: boolean;
  supportsDeferredOrcaUiAssignment?: boolean;
}> {
  const projectRequested = hasWorkerProjectFields(options) || options.workerDialogue === true;
  const probeAgent = projectRequested || options.modelGroup || typeof options.agentDeviceId === 'string' || options.workerAgent === 'acp'
    ? 'claude-code'
    : options.workerAgent;
  const raw = await readWorkerCreationCapabilities(deviceId, probeAgent, projectRequested);
  if (projectRequested) assertWorkerProjectCapability(raw, options.workerDialogue === true);
  if (
    !raw
    || typeof raw !== 'object'
    || Array.isArray(raw)
    || (raw as Record<string, unknown>).supportsOrcaWorkerPermissionMode !== true
  ) {
    throw remoteWorkerPermissionModeUnsupportedError();
  }
  if (options.modelGroup) assertWorkerModelGroupCapability(raw);
  if (
    options.agentDeviceId !== undefined
    && (raw as Record<string, unknown>).supportsOrcaWorkerAgentDevice !== true
  ) {
    throw new Error(
      '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support choosing the Worker agent location',
    );
  }
  return raw;
}

const TIMEOUT_RECOVERY_ATTEMPTS = 6;
const TIMEOUT_RECOVERY_DELAY_MS = 3000;
const TIMEOUT_RECOVERY_DEADLINE_MS = 30_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isAmbiguousTimeout(err: unknown): boolean {
  return extractIpcError(err)?.code === 'DEVICE_LINK_TIMEOUT';
}

async function recoverTimedOutTeam(
  p: RemoteCollabEnableParams,
): Promise<{ focusWorkerSessionId: string } | null> {
  const deadline = Date.now() + TIMEOUT_RECOVERY_DEADLINE_MS;
  for (let attempt = 0; attempt < TIMEOUT_RECOVERY_ATTEMPTS; attempt += 1) {
    if (Date.now() >= deadline) {
      log.warn(`[${p.logTag}] remote team probe hit the overall deadline`, {
        leadSessionId: p.leadSessionId,
        attempt,
      });
      return null;
    }
    if (attempt > 0) await delay(TIMEOUT_RECOVERY_DELAY_MS);
    try {
      const workers = await orcaWorkflowsForDevice(p.deviceId).listWorkersByLead(p.leadSessionId);
      const workerSessionId = workers?.[0]?.sessionId;
      if (workerSessionId) {
        log.info(`[${p.logTag}] remote enableOrca timed out but the team is committed`, {
          leadSessionId: p.leadSessionId,
          attempt,
        });
        return { focusWorkerSessionId: workerSessionId };
      }
    } catch (probeErr) {
      const transient = isTransientRemoteError(
        probeErr instanceof Error ? probeErr.message : String(probeErr),
      );
      log.warn(`[${p.logTag}] probing remote team after timeout failed`, {
        attempt,
        transient,
        error: probeErr,
      });
      if (!transient) return null;
    }
  }
  return null;
}

type EnableOrcaOptions = Parameters<typeof window.electronAPI.maker.enableOrca>[1];

export interface RemoteCollabEnableParams {
  deviceId: string;
  leadSessionId: string;
  options: EnableOrcaOptions;
  pendingLeadInput?: string;
  logTag: string;
}

async function prepareRemoteCollabEnable(p: RemoteCollabEnableParams) {
  const capabilities = await readRemoteCollabCapabilities(p.deviceId, p.options);
  const supportsDeferredAssignment = capabilities.supportsDeferredOrcaUiAssignment === true;
  const deferDelegateTask = p.options.deferDelegateTask === true && supportsDeferredAssignment;
  const options = { ...p.options };
  options.delegateTask = buildDraftWorkerInitialTask(options.delegateTask, p.pendingLeadInput);
  if (!deferDelegateTask) delete options.deferDelegateTask;
  return { options, deferDelegateTask, supportsDeferredAssignment };
}

export async function requestRemoteCollabForSession(
  p: RemoteCollabEnableParams,
  beforeWrite: (supportsDeferredAssignment: boolean) => void | Promise<void>,
  confirmWrite?: () => void,
) {
  const { options, supportsDeferredAssignment } = await prepareRemoteCollabEnable(p);
  await beforeWrite(supportsDeferredAssignment);
  confirmWrite?.();
  return makerApiForDevice(p.deviceId).enableOrca(p.leadSessionId, options);
}

export async function enableRemoteCollabForSession(
  p: RemoteCollabEnableParams,
): Promise<{
  focusWorkerSessionId: string;
  deferredUiAssignment?: DeferredUiAssignment;
  assignmentUnconfirmed?: boolean;
}> {
  const { options: enableOptions, deferDelegateTask } = await prepareRemoteCollabEnable(p);
  const withDeferredAssignment = (
    workerSessionId: string,
    snapshotBeforeMs: number | null,
    assignmentUnconfirmed = false,
  ) => {
    const deferredUiAssignment = deferDelegateTask && snapshotBeforeMs !== null
      ? createDeferredUiAssignment({
            options: p.options,
            workerSessionId,
            snapshotBeforeMs,
            deviceId: p.deviceId,
        })
      : undefined;
    rememberDeferredUiAssignment(p.leadSessionId, deferredUiAssignment);
    return {
      focusWorkerSessionId: workerSessionId,
      ...(deferredUiAssignment ? { deferredUiAssignment } : {}),
      ...(assignmentUnconfirmed ? { assignmentUnconfirmed: true } : {}),
    };
  };
  try {
    const result = await makerApiForDevice(p.deviceId).enableOrca(
      p.leadSessionId,
      enableOptions,
    );
    return withDeferredAssignment(
      result.workerSessionId,
      result.dispatched === false && Number.isFinite(result.uiAssignmentSnapshotBeforeMs)
        ? result.uiAssignmentSnapshotBeforeMs
        : null,
    );
  } catch (err) {
    if (!isAmbiguousTimeout(err)) throw err;
    const recovered = await recoverTimedOutTeam(p);
    if (recovered) {
      return withDeferredAssignment(
        recovered.focusWorkerSessionId,
        null,
        deferDelegateTask,
      );
    }
    throw err;
  } finally {
    void refreshRemoteDeviceSessions(p.deviceId).catch((err) => {
      log.warn(`[${p.logTag}] refresh remote sessions after enableOrca failed`, err);
    });
  }
}

export async function consumePendingRemoteCollab(
  pending: { deviceId: string; options: Record<string, unknown>; pendingLeadInput?: string },
  ctx: {
    leadSessionId: string;
    logTag: string;
    onFailed: (err: unknown) => void;
    onAssignmentUnconfirmed?: () => void;
  },
): Promise<{ ok: boolean; deferredUiAssignment?: DeferredUiAssignment }> {
  try {
    const result = await enableRemoteCollabForSession({
      deviceId: pending.deviceId,
      leadSessionId: ctx.leadSessionId,
      options: pending.options as Parameters<typeof window.electronAPI.maker.enableOrca>[1],
      pendingLeadInput: pending.pendingLeadInput,
      logTag: ctx.logTag,
    });
    if (result.assignmentUnconfirmed) ctx.onAssignmentUnconfirmed?.();
    return { ok: true, deferredUiAssignment: result.deferredUiAssignment };
  } catch (err) {
    log.error(`[${ctx.logTag}] remote enableOrca failed (continuing as single session)`, err);
    ctx.onFailed(err);
    return { ok: false };
  }
}
