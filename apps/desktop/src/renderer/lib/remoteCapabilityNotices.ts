import { deviceDisplayName } from '@cindy/maker-shared/device-list';
import { remoteCreateEngineFailureReason } from '@cindy/maker-shared/device-link-contract';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';

export type GoalActionChannel =
  | 'maker:goal:set'
  | 'maker:goal:update'
  | 'maker:goal:pause'
  | 'maker:goal:resume'
  | 'maker:goal:clear';

export function getRemoteCreateEngineErrorMessage(
  error: unknown,
  t: (key: string, values?: { deviceName: string }) => string,
  deviceId?: string | null,
  requestedDeviceName?: string | null,
): string | null {
  const ipc = extractIpcError(error);
  if (!ipc) return null;
  const reason = remoteCreateEngineFailureReason(ipc.message, ipc.code);
  if (!reason) return null;
  const deviceName = deviceId ? deviceDisplayName(deviceId, requestedDeviceName, '') : '';
  if (reason === 'pi_selection_invalid') {
    return deviceName ? t('logic.errors.remotePiSelectionInvalidOnDevice', { deviceName })
      : t('logic.errors.remotePiSelectionInvalid');
  }
  return deviceName ? t('logic.errors.remoteEngineMissingOnDevice', { deviceName })
    : t('logic.errors.remoteEngineMissing');
}

export function isRemoteGoalUnsupported(
  error: unknown,
  channel: GoalActionChannel = 'maker:goal:set',
): boolean {
  const ipc = extractIpcError(error);
  if (!ipc) return false;
  if (ipc.code === 'UNSUPPORTED_CAPABILITY') return true;
  const message = ipc.message.replace(/^\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]\s*/, '').trim();
  return (ipc.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' && message === `channel '${channel}' not allowed remotely`)
    || (ipc.code === 'NOT_FOUND' && message === `no local IPC handler for channel '${channel}'`);
}

/**
 * 将 Goal IPC 失败解析为用户可读的本地化文案。
 * 先用 `exists(key)` 确认条目存在再翻译，避免未收录的 `ipcError.<CODE>` 落入
 * `i18n/index.ts` 的 `parseMissingKeyHandler`（它会优先于 `defaultValue` 返回
 * `ipcError.INTERNAL`）而吞掉具体场景的 `fallbackKey`。
 */
export function resolveGoalIpcErrorMessage(
  error: unknown,
  options: {
    channel: GoalActionChannel;
    fallbackKey: string;
    remote?: boolean;
    preservePlainError?: boolean;
    t: (key: string) => string;
    exists: (key: string) => boolean;
  },
): string {
  const { channel, fallbackKey, remote = false, preservePlainError = false, t, exists } = options;
  if (isRemoteGoalUnsupported(error, channel)) {
    return t('logic.errors.remoteCapabilityUnavailable');
  }
  if (remote) {
    return t(fallbackKey);
  }
  const ipc = extractIpcError(error);
  if (ipc) {
    const key = mapIpcErrorToI18nKey(error, { fallback: fallbackKey });
    return exists(key) ? t(key) : t(fallbackKey);
  }
  if (preservePlainError && error instanceof Error) {
    return error.message;
  }
  return t(fallbackKey);
}
