import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import type { CollabDispatchOutcome } from '../../../main/maker-ipc/collabSendOutcome';
import type { IpcErrorCode } from '../../../shared/ipc-errors';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { getSessionOnDevice, orcaWorkflowsFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';
import * as sessionService from '@/lib/sessionService';
import { extractIpcError } from '@/utils/ipcError';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isRemoteSessionWriteBlocked } from './lib/remoteSessionWriteGuard';
import { RemoteWorkerProjectCapabilityError } from './collaborationErrors';
import type { CreateWorkerForm } from './CreateWorkerPopover';
import {
  assertRemoteWorkerCreationSupported,
  enableRemoteCollabForSession,
  requestRemoteCollabForSession,
} from './remoteCollabHandoff';

export interface OrcaMemberCreationError {
  code:
    | 'DUPLICATE_LABEL'
    | 'WORKER_CREATION_IN_PROGRESS'
    | 'NOT_FOUND'
    | 'WORKER_LIMIT_HARD_EXCEEDED'
    | 'BUSY'
    | 'CANCELLED'
    | 'DEVICE_UNAVAILABLE'
    | 'OTHER';
  cause: unknown;
  ipcCode?: IpcErrorCode;
}

interface OrcaMemberCreationFailure {
  status: 'not-created' | 'uncertain';
  leadSessionId: string | null;
  error: OrcaMemberCreationError;
}

export type OrcaMemberCreationResult =
  | {
      status: 'created';
      leadSessionId: string;
      workerId: string;
      workerSessionId: string;
      label: string;
      dispatched: boolean | undefined;
      dispatchOutcome?: CollabDispatchOutcome;
      softLimitExceeded?: boolean;
      uiAssignmentSnapshotBeforeMs?: number;
    }
  | OrcaMemberCreationFailure;

type CreationStage = 'preflight' | 'local-write' | 'remote-write';

class OrcaCreationCancelled extends Error {}

function assertCreationMayProceed(shouldProceed: (() => boolean) | undefined) {
  if (shouldProceed?.() === false) throw new OrcaCreationCancelled('Orca creation cancelled before writing');
}

function failedCreation(
  cause: unknown,
  leadSessionId: string | null,
  stage: CreationStage,
): OrcaMemberCreationFailure {
  if (cause instanceof OrcaCreationCancelled) {
    return { status: 'not-created', leadSessionId, error: { code: 'CANCELLED', cause } };
  }
  const ipcCode = extractIpcError(
    cause instanceof RemoteWorkerProjectCapabilityError ? cause.cause : cause,
  )?.code;
  const beforeWrite = stage === 'preflight';
  const failure = (status: OrcaMemberCreationFailure['status'], code: OrcaMemberCreationError['code']): OrcaMemberCreationFailure => ({
    status,
    leadSessionId,
    error: { code, cause, ...(ipcCode && ipcCode !== code ? { ipcCode } : {}) },
  });
  switch (ipcCode) {
    case 'DUPLICATE_LABEL':
    case 'WORKER_CREATION_IN_PROGRESS':
    case 'WORKER_LIMIT_HARD_EXCEEDED':
      return failure('not-created', ipcCode);
    case 'NOT_FOUND':
      return failure(stage === 'remote-write' ? 'uncertain' : 'not-created', ipcCode);
    case 'SESSION_RUNNING':
      return failure('not-created', 'BUSY');
    case 'REMOTE_AGENT_DEVICE_UNREACHABLE':
    case 'UNSUPPORTED_CAPABILITY':
    case 'DEVICE_LINK_CHANNEL_NOT_ALLOWED':
    case 'DEVICE_LINK_CONTROL_DISABLED':
    case 'DEVICE_LINK_VERSION_MISMATCH':
      return failure('not-created', 'DEVICE_UNAVAILABLE');
    case 'DEVICE_LINK_REMOTE_DISABLED':
      return failure(stage === 'remote-write' ? 'uncertain' : 'not-created', 'DEVICE_UNAVAILABLE');
    case 'DEVICE_LINK_ACCESS_REVOKED':
      return failure(beforeWrite ? 'not-created' : 'uncertain', 'DEVICE_UNAVAILABLE');
    case 'DEVICE_LINK_TIMEOUT':
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'DEVICE_LINK_DEVICE_OFFLINE':
    case 'DEVICE_LINK_DEVICE_UNRESPONSIVE':
    case 'DEVICE_LINK_UNAVAILABLE':
      return beforeWrite ? failure('not-created', 'DEVICE_UNAVAILABLE') : failure('uncertain', 'OTHER');
    case 'INVALID_PARAMS':
    case 'PRECONDITION_FAILED':
    case 'ALREADY_EXISTS':
    case 'PERMISSION_DENIED':
    case 'NO_PROVIDER_FOR_AGENT':
    case 'PROVIDER_ROUTE_UNAVAILABLE':
    case 'BUDGET_MODEL_REQUIRES_API_MODE':
    case 'REMOTE_WORKDIR_NOT_FOUND':
    case 'REMOTE_WORKDIR_NOT_DIRECTORY':
    case 'REMOTE_WORKDIR_INVALID':
    case 'REMOTE_WORKDIR_UNAVAILABLE':
      return failure('not-created', 'OTHER');
    default:
      return failure(
        beforeWrite ? 'not-created' : 'uncertain',
        cause instanceof RemoteWorkerProjectCapabilityError ? 'DEVICE_UNAVAILABLE' : 'OTHER',
      );
  }
}

function creationReceipt(
  raw: unknown,
  leadSessionId: string,
  label: string,
): OrcaMemberCreationResult {
  const receipt = raw as {
    ok?: boolean;
    workerId?: string;
    workerSessionId?: string;
    label?: string;
    dispatched?: boolean;
    dispatchOutcome?: CollabDispatchOutcome;
    softLimitExceeded?: boolean;
    uiAssignmentSnapshotBeforeMs?: number;
  } | undefined;
  if (receipt?.ok === false || typeof receipt?.workerId !== 'string' || !receipt.workerId
      || typeof receipt.workerSessionId !== 'string' || !receipt.workerSessionId) {
    return failedCreation(new Error('Missing Orca member creation receipt'), leadSessionId, 'local-write');
  }
  const reportedLabel = typeof receipt.label === 'string' ? normalizeOrcaWorkerLabel(receipt.label) : undefined;
  const normalizedLabel = reportedLabel?.ok ? reportedLabel : normalizeOrcaWorkerLabel(label);
  return {
    status: 'created',
    leadSessionId,
    workerId: receipt.workerId,
    workerSessionId: receipt.workerSessionId,
    label: normalizedLabel.ok ? normalizedLabel.value : label,
    dispatched: typeof receipt.dispatched === 'boolean' ? receipt.dispatched : undefined,
    ...(receipt.dispatchOutcome ? { dispatchOutcome: receipt.dispatchOutcome } : {}),
    ...(typeof receipt.softLimitExceeded === 'boolean' ? { softLimitExceeded: receipt.softLimitExceeded } : {}),
    ...(receipt.dispatched === false && typeof receipt.uiAssignmentSnapshotBeforeMs === 'number'
      && Number.isFinite(receipt.uiAssignmentSnapshotBeforeMs)
      ? { uiAssignmentSnapshotBeforeMs: receipt.uiAssignmentSnapshotBeforeMs } : {}),
  };
}

interface OrcaMemberInput {
  leadSessionId: string;
  deviceId?: string | null;
  form: CreateWorkerForm;
  label: string;
  shouldProceed?: () => boolean;
  remoteFirstTeam?: boolean;
}

interface OrcaAppendMemberInput extends OrcaMemberInput {
  confirmTeamAfterRemotePreflight?: () => Promise<boolean>;
}

function workerProjectAndModelFields(form: CreateWorkerForm) {
  return {
    role: form.role,
    ...(form.botId ? { botId: form.botId } : {}),
    model: form.model,
    ...(form.modelGroup ? { modelGroup: form.modelGroup } : {}),
    ...(form.modelGroup && form.routeTaskEffort !== undefined ? { routeTaskEffort: form.routeTaskEffort } : {}),
    fast: form.fast,
    providerId: form.providerId ?? undefined,
    workerPermissionMode: form.workerPermissionMode,
    ...(form.executionDeviceId ? { executionDeviceId: form.executionDeviceId } : {}),
    ...(form.workingDir !== undefined ? { workingDir: form.workingDir } : {}),
    ...(form.worktree ? { worktree: form.worktree } : {}),
    ...(form.projectPath ? { projectPath: form.projectPath } : {}),
    ...(form.workerDialogue === true ? { workerDialogue: true as const } : {}),
    ...(form.agentDeviceId !== undefined ? { agentDeviceId: form.agentDeviceId } : {}),
  };
}

export function invokeCreateOrcaMember(
  { leadSessionId, deviceId, form, label }: OrcaMemberInput,
  mode: 'single' | 'team',
): Promise<unknown> {
  const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : orcaWorkflowsFor(leadSessionId);
  return workflows.createWorker({
    ...workerProjectAndModelFields(form),
    leadSessionId,
    label,
    agent: form.agent,
    effort: form.effort,
    initialTask: form.initialTask || undefined,
    ...(mode === 'team' && form.followsWorkerPermissionDefault
      ? { followsWorkerPermissionDefault: true }
      : {}),
  });
}

export async function requestCreateOrcaMember(
  input: OrcaAppendMemberInput,
  mode: 'single' | 'team' = 'team',
): Promise<OrcaMemberCreationResult> {
  const { leadSessionId, form, label } = input;
  const deviceId = input.remoteFirstTeam ? input.deviceId : (input.deviceId ?? getSessionDeviceId(leadSessionId));
  let stage: CreationStage = 'preflight';
  try {
    if (input.remoteFirstTeam && (!deviceId || isSharedTaskPeer(deviceId) || window.electronAPI.hostClientMode)) {
      throw new OrcaCreationCancelled('Remote Lead route unavailable');
    }
    if (deviceId && await assertRemoteWorkerCreationSupported(deviceId, form, input.remoteFirstTeam) && input.confirmTeamAfterRemotePreflight) {
      assertCreationMayProceed(input.shouldProceed);
      if (!await input.confirmTeamAfterRemotePreflight()) {
        throw new OrcaCreationCancelled('Could not confirm the active Orca team before writing');
      }
    }
    assertCreationMayProceed(input.shouldProceed);
    stage = deviceId ? 'remote-write' : 'local-write';
    return creationReceipt(await invokeCreateOrcaMember({ ...input, deviceId }, mode), leadSessionId, label);
  } catch (cause) {
    return failedCreation(cause, leadSessionId, stage);
  }
}

interface CompanionLaunch {
  botId: string;
  defaultContinueTask: string;
  fallbackTitle: string;
  latestTopic?: string | null;
  sourceSession?: Session | null;
}

interface OrcaEnableMemberInput extends OrcaMemberInput {
  companion?: CompanionLaunch;
  deferredLeadInput?: string;
  onRemoteDeferredAssignmentSupport?: (supported: boolean) => void;
}

function createCompanionLead(form: CreateWorkerForm, companion: CompanionLaunch) {
  const { sourceSession: session, defaultContinueTask, fallbackTitle, latestTopic } = companion;
  const trimmedTask = form.initialTask.trim();
  const title =
    (trimmedTask && trimmedTask !== defaultContinueTask
      ? trimmedTask.replace(/\s+/g, ' ').slice(0, 48)
      : latestTopic) || fallbackTitle;
  const workspace = !form.executionDeviceId && form.workingDir
    ? { workingDir: form.workingDir, workspaceKind: 'project' as const }
    : {
        ...(session?.workingDir ? { workingDir: session.workingDir } : {}),
        workspaceKind:
          session?.workspaceKind === 'project'
          || Boolean(session?.workingDir && teammateFolderOfProjectPath(session.workingDir))
            ? 'project' as const
            : 'dialogue' as const,
      };
  return sessionService.create({
    title,
    ...workspace,
    agentKind: session?.agentKind,
    model: session?.model,
    effort: session?.effort,
    permissionMode: session?.permissionMode,
    fastMode: session?.fastMode,
    providerId: session?.providerId ?? undefined,
    agentDeviceId: session?.agentDeviceId ?? undefined,
  });
}

export type SingleEnableResult = { status: 'single-complete'; leadSessionId: string } | OrcaMemberCreationFailure;

export function createOrcaEnableRequest() {
  let enabling = false;

  async function request(input: OrcaEnableMemberInput): Promise<OrcaMemberCreationResult>;
  async function request(input: OrcaEnableMemberInput, beforeSingleRequest: () => void): Promise<SingleEnableResult>;
  async function request(
    input: OrcaEnableMemberInput,
    beforeSingleRequest?: () => void,
  ): Promise<OrcaMemberCreationResult | SingleEnableResult> {
    const { leadSessionId: sourceSessionId, deviceId, form, label, companion } = input;
    const shouldProceed = beforeSingleRequest ? undefined : input.shouldProceed;
    let leadSessionId = companion ? null : sourceSessionId;
    let stage: CreationStage = 'preflight';
    if (input.remoteFirstTeam && (!deviceId || companion || isSharedTaskPeer(deviceId) || window.electronAPI.hostClientMode)) {
      return { status: 'not-created', leadSessionId, error: { code: 'CANCELLED', cause: new OrcaCreationCancelled('Remote Lead route unavailable') } };
    }
    if (enabling) {
      return { status: 'not-created', leadSessionId, error: { code: 'BUSY', cause: new Error('Orca enable is in progress') } };
    }

    enabling = true;
    try {
      beforeSingleRequest?.();
      const options: Parameters<typeof window.electronAPI.maker.enableOrca>[1] = {
        ...workerProjectAndModelFields(form),
        workerAgent: form.agent,
        label,
        effort: form.effort as Parameters<typeof window.electronAPI.maker.enableOrca>[1]['effort'],
        delegateTask: form.initialTask || undefined,
        ...(input.deferredLeadInput !== undefined && form.initialTask.trim() ? { deferDelegateTask: true as const } : {}),
      };
      if (companion) {
        assertCreationMayProceed(shouldProceed);
        stage = 'local-write';
      }
      const targetLeadId = companion ? (await createCompanionLead(form, companion)).id : sourceSessionId;
      leadSessionId = targetLeadId;
      if (companion) {
        options.leadBotId = companion.botId;
        options.sourceSessionId = sourceSessionId;
        options.carrySourceContext = form.carrySourceContext !== false;
      }

      if (deviceId && !companion) {
        const remote = {
          deviceId, leadSessionId: targetLeadId, options,
          pendingLeadInput: input.deferredLeadInput,
          logTag: 'session enable collab',
        };
        if (beforeSingleRequest) {
          stage = 'remote-write';
          await enableRemoteCollabForSession(remote);
          return { status: 'single-complete', leadSessionId: targetLeadId };
        }
        const receipt = await requestRemoteCollabForSession(remote, async (supportsDeferredAssignment) => {
          assertCreationMayProceed(shouldProceed);
          if (input.remoteFirstTeam) {
            const lead = await getSessionOnDevice(targetLeadId, deviceId);
            if (lead.id !== targetLeadId || lead.status !== 'active' || lead.orcaRole || lead.orcaRemoteLead
              || lead.remoteHostId || lead.source === 'shared' || lead.source === 'bot' || isRemoteSessionWriteBlocked(lead)
              || (lead.workspaceKind !== 'project' && lead.workspaceKind !== 'dialogue')
              || (lead.deviceLinkDeviceId && lead.deviceLinkDeviceId !== deviceId)) {
              throw new OrcaCreationCancelled('Remote Lead is no longer eligible for first team creation');
            }
            assertCreationMayProceed(shouldProceed);
          }
          input.onRemoteDeferredAssignmentSupport?.(supportsDeferredAssignment);
          stage = 'remote-write';
        }, () => assertCreationMayProceed(shouldProceed));
        return creationReceipt(receipt, targetLeadId, label);
      }

      assertCreationMayProceed(shouldProceed);
      stage = 'local-write';
      const receipt = await window.electronAPI.maker.enableOrca(targetLeadId, options);
      if (beforeSingleRequest) return { status: 'single-complete', leadSessionId: targetLeadId };
      return creationReceipt(receipt, targetLeadId, label);
    } catch (cause) {
      const failure = failedCreation(cause, leadSessionId, stage);
      if (companion && leadSessionId && (
        beforeSingleRequest || (
          failure.status === 'not-created' && failure.error.code !== 'CANCELLED' && shouldProceed?.() !== false
        )
      )) {
        const archive = beforeSingleRequest
          ? sessionService.setStatus(leadSessionId, 'archived')
          : sessionService.setStatus(leadSessionId, 'archived', { kind: 'local' });
        await archive.catch(() => undefined);
      }
      return failure;
    } finally {
      enabling = false;
    }
  }

  return request;
}
