import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import type { CollabDispatchOutcome } from '../../../main/maker-ipc/collabSendOutcome';
import type { Session } from '@/lib/ccAgent.types';
import { orcaWorkflowsFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';
import * as sessionService from '@/lib/sessionService';
import { extractIpcError } from '@/utils/ipcError';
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
    | 'DEVICE_UNAVAILABLE'
    | 'OTHER';
  cause: unknown;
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
    }
  | OrcaMemberCreationFailure;

function failedCreation(cause: unknown, leadSessionId: string | null): OrcaMemberCreationFailure {
  if (cause instanceof RemoteWorkerProjectCapabilityError && cause.cause === undefined) {
    return { status: 'not-created', leadSessionId, error: { code: 'DEVICE_UNAVAILABLE', cause } };
  }
  const code = extractIpcError(
    cause instanceof RemoteWorkerProjectCapabilityError ? cause.cause : cause,
  )?.code;
  switch (code) {
    case 'DUPLICATE_LABEL':
    case 'WORKER_CREATION_IN_PROGRESS':
    case 'WORKER_LIMIT_HARD_EXCEEDED':
    case 'NOT_FOUND':
      return { status: 'not-created', leadSessionId, error: { code, cause } };
    case 'REMOTE_AGENT_DEVICE_UNREACHABLE':
    case 'UNSUPPORTED_CAPABILITY':
    case 'DEVICE_LINK_CHANNEL_NOT_ALLOWED':
    case 'DEVICE_LINK_REMOTE_DISABLED':
    case 'DEVICE_LINK_VERSION_MISMATCH':
      return { status: 'not-created', leadSessionId, error: { code: 'DEVICE_UNAVAILABLE', cause } };
    case 'DEVICE_LINK_ACCESS_REVOKED':
      return { status: 'uncertain', leadSessionId, error: { code: 'DEVICE_UNAVAILABLE', cause } };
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
      return { status: 'not-created', leadSessionId, error: { code: 'OTHER', cause } };
    default:
      return { status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause } };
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
    dispatched?: boolean;
    dispatchOutcome?: CollabDispatchOutcome;
    softLimitExceeded?: boolean;
  } | undefined;
  if (receipt?.ok === false || typeof receipt?.workerId !== 'string' || !receipt.workerId
      || typeof receipt.workerSessionId !== 'string' || !receipt.workerSessionId) {
    return failedCreation(new Error('Missing Orca member creation receipt'), leadSessionId);
  }
  const normalizedLabel = normalizeOrcaWorkerLabel(label);
  return {
    status: 'created',
    leadSessionId,
    workerId: receipt.workerId,
    workerSessionId: receipt.workerSessionId,
    label: normalizedLabel.ok ? normalizedLabel.value : label,
    dispatched: typeof receipt.dispatched === 'boolean' ? receipt.dispatched : undefined,
    ...(receipt.dispatchOutcome ? { dispatchOutcome: receipt.dispatchOutcome } : {}),
    ...(typeof receipt.softLimitExceeded === 'boolean' ? { softLimitExceeded: receipt.softLimitExceeded } : {}),
  };
}

interface OrcaMemberInput {
  leadSessionId: string;
  deviceId?: string | null;
  form: CreateWorkerForm;
  label: string;
}

function workerProjectAndModelFields(form: CreateWorkerForm) {
  return {
    role: form.role,
    ...(form.botId ? { botId: form.botId } : {}),
    model: form.model,
    ...(form.modelGroup ? { modelGroup: form.modelGroup } : {}),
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

export async function requestCreateOrcaMember(input: OrcaMemberInput): Promise<OrcaMemberCreationResult> {
  const { leadSessionId, deviceId, form, label } = input;
  try {
    if (deviceId) await assertRemoteWorkerCreationSupported(deviceId, form);
    return creationReceipt(await invokeCreateOrcaMember(input, 'team'), leadSessionId, label);
  } catch (cause) {
    return failedCreation(cause, leadSessionId);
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

type SingleEnableResult = { status: 'single-complete'; leadSessionId: string } | OrcaMemberCreationFailure;

export function createOrcaEnableRequest() {
  let enabling = false;

  async function request(input: OrcaEnableMemberInput): Promise<OrcaMemberCreationResult>;
  async function request(input: OrcaEnableMemberInput, beforeSingleRequest: () => void): Promise<SingleEnableResult>;
  async function request(
    input: OrcaEnableMemberInput,
    beforeSingleRequest?: () => void,
  ): Promise<OrcaMemberCreationResult | SingleEnableResult> {
    const { leadSessionId: sourceSessionId, deviceId, form, label, companion } = input;
    let leadSessionId = companion ? null : sourceSessionId;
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
      };
      const targetLeadId = companion ? (await createCompanionLead(form, companion)).id : sourceSessionId;
      leadSessionId = targetLeadId;
      if (companion) {
        options.leadBotId = companion.botId;
        options.sourceSessionId = sourceSessionId;
        options.carrySourceContext = form.carrySourceContext !== false;
      }

      if (deviceId && !companion) {
        const remote = { deviceId, leadSessionId: targetLeadId, options, logTag: 'session enable collab' };
        if (beforeSingleRequest) {
          await enableRemoteCollabForSession(remote);
          return { status: 'single-complete', leadSessionId: targetLeadId };
        }
        return creationReceipt(await requestRemoteCollabForSession(remote), targetLeadId, label);
      }

      const receipt = await window.electronAPI.maker.enableOrca(targetLeadId, options);
      if (beforeSingleRequest) return { status: 'single-complete', leadSessionId: targetLeadId };
      return creationReceipt(receipt, targetLeadId, label);
    } catch (cause) {
      const failure = failedCreation(cause, leadSessionId);
      if (companion && leadSessionId && (beforeSingleRequest || failure.status === 'not-created')) {
        await sessionService.setStatus(leadSessionId, 'archived').catch(() => undefined);
      }
      return failure;
    } finally {
      enabling = false;
    }
  }

  return request;
}
