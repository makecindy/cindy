import { deviceDisplayName } from '@cindy/maker-shared/device-list';
import { remoteCreateEngineFailureReason } from '@cindy/maker-shared/device-link-contract';
import { extractIpcError } from '@/utils/ipcError';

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

export function isRemoteGoalUnsupported(error: unknown): boolean {
  const ipc = extractIpcError(error);
  if (!ipc) return false;
  if (ipc.code === 'UNSUPPORTED_CAPABILITY') return true;
  const message = ipc.message.replace(/^\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]\s*/, '').trim();
  return (ipc.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' && message === "channel 'maker:goal:set' not allowed remotely")
    || (ipc.code === 'NOT_FOUND' && message === "no local IPC handler for channel 'maker:goal:set'");
}
