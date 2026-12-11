import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../utils/ipcValidate.js';

export function isCloudDirectoryRead(channel: string): boolean {
  return channel === 'cloud-settings-client:instance-access' || channel === 'cloud-settings-client:instance-list'
    || channel === 'cloud-settings-client:instance-read';
}

export async function deliverCloudDirectoryRead<T>(
  signal: AbortSignal, readOwner: () => HostIpcOwnerStamp | null, realm: () => string, invoke: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const owner = readOwner();
  const originalRealm = realm();
  if (!owner?.dataOwnerId) throwIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'Cloud instance account unavailable');
  const result = await invoke();
  signal.throwIfAborted();
  const current = readOwner();
  if (!current || !matchesHostIpcOwnerStamp(owner, current) || originalRealm !== realm())
    throwIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'Cloud instance account changed');
  return result;
}
