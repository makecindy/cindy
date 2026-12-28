import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';

function stripIpcCodePrefix(message: string): string {
  return message.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();
}

export function mapIpcErrorToIpcAwareKey(error: unknown, action: 'enable' | 'disable'): string {
  const ipc = extractIpcError(error);
  if (!ipc) {
    return action === 'enable' ? 'providerShare.custody.enableFailed' : 'providerShare.custody.disableFailed';
  }
  const detail = stripIpcCodePrefix(ipc.message);
  if (ipc.code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED') {
    return 'providerShare.custody.legacyDisabledError';
  }
  if (ipc.code === 'PROVIDER_SHARE_NOT_HOST_DEVICE' || detail === 'DESKTOP_DEVICE_REQUIRED') {
    return 'providerShare.custody.desktopDeviceRequired';
  }
  if (ipc.code === 'SHARE_UNAVAILABLE' || detail === 'FEATURE_DISABLED') {
    return 'providerShare.custody.featureDisabled';
  }
  if (ipc.code === 'PRECONDITION_FAILED' && detail === 'CUSTODY_STOPPED') {
    return 'providerShare.custody.alreadyStopped';
  }
  if (ipc.code === 'PRECONDITION_FAILED' && detail === 'RATE_LIMITED') {
    return 'providerShare.custody.rateLimited';
  }
  if (ipc.code === 'PERMISSION_DENIED') {
    return 'providerShare.custody.permissionDenied';
  }
  if (ipc.code === 'SHARE_READ_FAILED') {
    return 'providerShare.custody.unavailable';
  }
  if (ipc.code === 'PRECONDITION_FAILED' || ipc.code === 'DEVICE_LINK_NOT_CONNECTED') {
    return mapIpcErrorToI18nKey(error);
  }
  return action === 'enable' ? 'providerShare.custody.enableFailed' : 'providerShare.custody.disableFailed';
}
