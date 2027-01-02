import type { ProviderGroupCommandResult } from '../../../shared/providerGroup';
import type { ProviderGroupManagementCommand, ProviderShareManagementCommand } from '../../../shared/providerManagement';
import type { ProviderShareCommandResult } from '../../../shared/providerShare';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';

export function providerGroupManagementCommand<C extends ProviderGroupManagementCommand>(
  command: C, deviceId?: string,
): Promise<ProviderGroupCommandResult<C>> {
  return deviceId
    ? window.electronAPI.providerGroup.command({ action: 'remote-manage', deviceId, request: { action: 'manage-group', command } }) as Promise<ProviderGroupCommandResult<C>>
    : window.electronAPI.providerGroup.command(command);
}

export function providerShareManagementCommand<C extends ProviderShareManagementCommand>(
  command: C, deviceId?: string,
): Promise<ProviderShareCommandResult[C['action']]> {
  return deviceId
    ? window.electronAPI.providerGroup.command({ action: 'remote-manage', deviceId, request: { action: 'manage-share', command } })
    : window.electronAPI.providerShare.command(command);
}

export function isProviderManagementOutdated(error: unknown): boolean {
  return extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY';
}

export function providerManagementErrorKey(error: unknown, remote: boolean): string {
  const ipc = extractIpcError(error);
  if (remote && ipc?.code === 'UNSUPPORTED_CAPABILITY') return 'providerGroup.management.unsupported';
  if (
    ipc?.code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
    && ipc.message.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim() === 'PROVIDER_SHARE_CUSTODY_LEGACY_DISABLED'
  ) {
    return 'providerShare.custody.legacyDisabledError';
  }
  if (ipc?.code === 'SHARE_READ_FAILED') {
    return 'providerShare.custody.unavailable';
  }
  return mapIpcErrorToI18nKey(error);
}
