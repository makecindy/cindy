import { remoteAppNotRunningI18nKey } from '../../../shared/remoteAppNotRunning';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../shared/orca-worker-project';
import { remoteAgentLimitErrorKey } from '../../../shared/remoteAgentLimits';
import { sharedTaskRecoveryI18nKey } from '../../../shared/sharedTaskRecovery';
import type { TFunction } from 'i18next';
import type { CreateWorkerForm } from './CreateWorkerPopover';

import { extractIpcError } from '@/utils/ipcError';

export class RemoteWorkerProjectCapabilityError extends Error {
  constructor(cause?: unknown) {
    super('Could not confirm Worker project capability on the controlled computer', { cause });
  }
}

type WorkerProjectOptions = Pick<Parameters<typeof window.electronAPI.maker.enableOrca>[1], 'executionDeviceId' | 'workingDir' | 'projectPath' | 'worktree' | 'workerDialogue'>;

export function hasWorkerProjectFields(options: WorkerProjectOptions): boolean {
  return !options.executionDeviceId && (
    options.workingDir !== undefined || options.projectPath !== undefined || options.worktree !== undefined || options.workerDialogue === true
  );
}

export function remoteWorkerProjectFailure(err: unknown, options: WorkerProjectOptions): 'directory' | 'branch' | null {
  if (!hasWorkerProjectFields(options)) return null;
  const ipc = extractIpcError(err);
  if (ipc?.code !== 'INVALID_PARAMS') return null;
  const prefix = '[INVALID_PARAMS] ';
  const message = ipc.message.startsWith(prefix) ? ipc.message.slice(prefix.length) : ipc.message;
  if (message === ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable
    || message === ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirInvalid
    || (options.worktree && message === ORCA_WORKER_PROJECT_REJECTION_MESSAGES.worktreeDirectoryMissing)) return 'directory';
  if (options.worktree && message === ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing) return 'branch';
  return null;
}

interface CollaborationStartErrorOptions {
  continueAsSingleSession?: boolean;
  remoteDevice?: boolean;
  executionDeviceName?: string;
}

const ACTIONABLE_COLLABORATION_ERROR_CODES = new Set([
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'NO_PROVIDER_FOR_AGENT',
  'PROVIDER_ROUTE_UNAVAILABLE',
  'BUDGET_MODEL_REQUIRES_API_MODE',
]);

export function getCollaborationStartErrorMessage(
  err: unknown,
  t: TFunction,
  options: CollaborationStartErrorOptions = {},
): string {
  const ipcError = extractIpcError(err);
  const accessRevoked = ipcError?.code === 'DEVICE_LINK_ACCESS_REVOKED';
  const recoveryKey = sharedTaskRecoveryI18nKey(err);
  const limitKey = remoteAgentLimitErrorKey(err);
  const appNotRunningKey = remoteAppNotRunningI18nKey(err);
  const workdirError = ipcError?.code.startsWith('REMOTE_WORKDIR_')
    ? executionDeviceErrorMessage(err, t, options.executionDeviceName, undefined)
    : null;
  const base = (() => {
    if (workdirError) return workdirError;
    if (accessRevoked) return t('settings.remoteControl.accessRevokedByPeer');
    if (err instanceof RemoteWorkerProjectCapabilityError) return t('orca.workerProject.remoteUnsupported');
    if (recoveryKey) return t(recoveryKey);
    if (limitKey) return t(limitKey);
    if (appNotRunningKey) return t(appNotRunningKey);
    if (options.remoteDevice && ipcError?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      return t('newChat.collaboration.unsupportedRemoteHint');
    }
    if (ipcError && ACTIONABLE_COLLABORATION_ERROR_CODES.has(ipcError.code)) {
      const suffix = options.remoteDevice
        ? '_REMOTE'
        : options.continueAsSingleSession
          ? '_CONTINUE'
          : '';
      return t(`newChat.collaboration.errors.${ipcError.code}${suffix}`);
    }
    return t(
      options.continueAsSingleSession
        ? 'newChat.collaboration.startFailedContinue'
        : 'newChat.collaboration.startFailed',
    );
  })();
  if (options.continueAsSingleSession && (options.remoteDevice || accessRevoked || recoveryKey || limitKey || workdirError)) {
    return `${base}${t('newChat.collaboration.remoteContinueNotice')}`;
  }
  return base;
}

export function workerAgentDeviceErrorMessage(err: unknown, t: TFunction): string | null {
  const code = extractIpcError(err)?.code;
  switch (code) {
    case 'REMOTE_AGENT_DEVICE_UNREACHABLE':
      return t('chat.remoteError.REMOTE_AGENT_UNAVAILABLE');
    case 'REMOTE_AGENT_SHARE_PAUSED':
    case 'REMOTE_AGENT_SHARE_REMOVED':
    case 'REMOTE_AGENT_SHARE_UNAVAILABLE':
    case 'REMOTE_AGENT_SHARE_LEGACY_DISABLED':
      return t(`chat.remoteError.${code}`);
    default:
      return null;
  }
}

export function executionDeviceErrorMessage(
  err: unknown,
  t: TFunction,
  deviceName: string | undefined,
  workingDir: string | undefined,
): string | null {
  const device = deviceName || t('orca.rolePill.unknownDevice');
  const ipc = extractIpcError(err);
  switch (ipc?.code) {
    case 'REMOTE_AGENT_DEVICE_UNREACHABLE':
      return t('orca.createWorker.errors.deviceUnreachable', { device });
    case 'UNSUPPORTED_CAPABILITY':
      return t('orca.createWorker.errors.deviceOutdated', { device });
    case 'REMOTE_WORKDIR_NOT_FOUND':
    case 'REMOTE_WORKDIR_NOT_DIRECTORY':
    case 'REMOTE_WORKDIR_INVALID':
      return t('orca.createWorker.errors.dirRejected', { device });
    case 'REMOTE_WORKDIR_UNAVAILABLE':
      return t('orca.createWorker.errors.dirUnavailable', { device });
    case 'INVALID_PARAMS': {
      if (!workingDir) return null;
      const message = ipc.message;
      const legacyRejected = deviceName && message === `${deviceName} 上找不到这个目录或不允许使用：${workingDir}。Worker 没有创建。`;
      return message === 'working_dir must be an absolute directory on the execution device' || legacyRejected
        ? t('orca.createWorker.errors.dirRejected', { device })
        : null;
    }
    default:
      return null;
  }
}

export function getWorkerCreationErrorMessage(
  err: unknown,
  t: TFunction,
  form: Pick<CreateWorkerForm, 'executionDeviceId' | 'executionDeviceName' | 'workingDir' | 'agentDeviceId'>,
  remoteDevice: boolean,
): string {
  return (form.executionDeviceId && executionDeviceErrorMessage(err, t, form.executionDeviceName, form.workingDir))
    || (form.agentDeviceId && workerAgentDeviceErrorMessage(err, t))
    || getCollaborationStartErrorMessage(err, t, { remoteDevice });
}
