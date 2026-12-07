import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../shared/orca-worker-project';
import { remoteAgentLimitErrorKey } from '../../../shared/remoteAgentLimits';
import { sharedTaskRecoveryI18nKey } from '../../../shared/sharedTaskRecovery';
import type { TFunction } from 'i18next';
import type { CreateWorkerForm } from './CreateWorkerPopover';

import { extractIpcError } from '@/utils/ipcError';

export class RemoteWorkerProjectCapabilityError extends Error {
  constructor() {
    super('Could not confirm Worker project capability on the controlled computer');
  }
}

type WorkerProjectOptions = Pick<Parameters<typeof window.electronAPI.maker.enableOrca>[1], 'executionDeviceId' | 'workingDir' | 'projectPath' | 'worktree' | 'workerDialogue'>;

export function hasWorkerProjectFields(options: WorkerProjectOptions): boolean {
  return !options.executionDeviceId && (
    options.workingDir !== undefined || options.projectPath !== undefined || options.worktree !== undefined || options.workerDialogue === true
  );
}

/** The existing host service uses INVALID_PARAMS for both model and project rejections.
 * Match its specific, path-free project reasons, never the broad code alone. */
export function remoteWorkerProjectFailure(err: unknown, options: WorkerProjectOptions): 'directory' | 'branch' | null {
  if (!hasWorkerProjectFields(options)) return null;
  const ipc = extractIpcError(err);
  if (ipc?.code !== 'INVALID_PARAMS') return null;
  // Some IPC adapters preserve the code prefix in the message as well as in err.code.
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
}

const ACTIONABLE_COLLABORATION_ERROR_CODES = new Set([
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'NO_PROVIDER_FOR_AGENT',
  'PROVIDER_ROUTE_UNAVAILABLE',
  'BUDGET_MODEL_REQUIRES_API_MODE',
]);

/**
 * 协同启动错误的 renderer 文案边界。
 * main 只负责返回稳定错误码；UI 文案统一在 i18n 里按错误码映射，避免把 IPC message 当作界面文本。
 */
export function getCollaborationStartErrorMessage(
  err: unknown,
  t: TFunction,
  options: CollaborationStartErrorOptions = {},
): string {
  const ipcError = extractIpcError(err);
  const accessRevoked = ipcError?.code === 'DEVICE_LINK_ACCESS_REVOKED';
  const recoveryKey = sharedTaskRecoveryI18nKey(err);
  const limitKey = remoteAgentLimitErrorKey(err);
  const base = (() => {
    if (accessRevoked) return t('settings.remoteControl.accessRevokedByPeer');
    if (err instanceof RemoteWorkerProjectCapabilityError) return t('orca.workerProject.remoteUnsupported');
    if (recoveryKey) return t(recoveryKey);
    if (limitKey) return t(limitKey);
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
  // 被控端出错时,`_REMOTE` 文案只讲「去那台机器修好再重试」,没说这一条**仍然会发出去**。
  // 用户据此可能以为没发、再提交一次,或在不知情下让首轮脱离协同运行(codex review P2)。
  // remoteDevice 已经占掉了 `_CONTINUE` 后缀那一档,所以用一句独立的补充说明,而不是再
  // 铺一套 `_REMOTE_CONTINUE` 文案 —— 两句都是完整句子,拼接不会产生语法碎片。
  if (options.continueAsSingleSession && (options.remoteDevice || accessRevoked || recoveryKey || limitKey)) {
    return `${base}${t('newChat.collaboration.remoteContinueNotice')}`;
  }
  return base;
}

/**
 * Worker 的 Agent 在另一台电脑或分享来的供应商上运行(远程供应商)时创建失败的具体原因，与任务里
 * 远程 Agent 出错同一套文案；其余错误沿用协同通用文案。
 */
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

/** 运行设备(另一台电脑)创建失败时的具体原因；其余错误沿用协同通用文案。 */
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
      // Older Lead hosts also use INVALID_PARAMS for these exact directory reasons.
      // The same code covers model validation, so a selected directory alone is not evidence.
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

/** Keep the first and subsequent Worker creation errors on the same device-aware path. */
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
