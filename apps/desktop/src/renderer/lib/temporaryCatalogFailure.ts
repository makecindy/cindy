import { isDeviceUnresponsiveRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';

import { extractIpcError } from '@/utils/ipcError';

export function isTemporaryCatalogFailure(error: string | null | undefined): boolean {
  if (!error) return false;
  if (extractIpcError(new Error(error))?.code === 'MODEL_VISIBILITY_NOT_READY') return false;
  return isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error);
}
