import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function deliverPluginUsageHistory<T>(
  signal: AbortSignal, readOwner: () => HostIpcOwnerStamp | null, invoke: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const owner = readOwner();
  if (!owner?.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Plugin usage account is unavailable');
  const result = await invoke();
  signal.throwIfAborted();
  const current = readOwner();
  if (!current || !matchesHostIpcOwnerStamp(owner, current)) throwIpcError('OWNER_CHANGED', 'Plugin usage account changed');
  return result;
}
