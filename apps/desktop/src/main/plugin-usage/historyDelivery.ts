import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../utils/ipcValidate.js';

export function isAccountScopedPluginRead(channel: string): boolean {
  return channel === 'ghosts:reusable-accounts'
    || channel === 'ghosts:background-tasks:list' || channel === 'ghosts:usage-history' || channel === 'ghosts:usage-history-summary';
}

export async function deliverPluginRead<T>(
  signal: AbortSignal, readOwner: () => HostIpcOwnerStamp | null, invoke: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const owner = readOwner();
  if (!owner?.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Plugin account is unavailable');
  const result = await invoke();
  signal.throwIfAborted();
  const current = readOwner();
  if (!current || !matchesHostIpcOwnerStamp(owner, current)) throwIpcError('OWNER_CHANGED', 'Plugin account changed');
  return result;
}
