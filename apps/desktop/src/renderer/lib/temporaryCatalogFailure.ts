import { isProviderAccessDeniedError } from '@cindy/device-link';
import { isDeviceUnresponsiveRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';

import { extractIpcError } from '@/utils/ipcError';

export function isCatalogAuthorizationPending(error: string | null | undefined): boolean {
  return !!error && error.includes('[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_authorization] [SHARED_TASK_STAGE_owner]');
}

export function isCatalogQueueBusy(error: string | null | undefined): boolean {
  if (!error) return false;
  const code = extractIpcError(new Error(error))?.code;
  return code === 'DEVICE_LINK_BUSY' || error.includes('[BACKPRESSURE]');
}

export function isTemporaryCatalogFailure(error: string | null | undefined): boolean {
  if (!error) return false;
  if (extractIpcError(new Error(error))?.code === 'MODEL_VISIBILITY_NOT_READY') return false;
  if (isProviderAccessDeniedError(error)) return false;
  return isCatalogAuthorizationPending(error) || isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error);
}
