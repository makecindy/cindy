import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readOwnerCachedImage, readOwnerPreviewSize } from './ownerCachedImage.js';

export function readCachedImage(params: { url: string }, profile: string) {
  return withCurrentImage(params, profile, readOwnerCachedImage);
}

export function readPreviewSize(params: { url: string }, profile: string) {
  return withCurrentImage(params, profile, readOwnerPreviewSize);
}

async function withCurrentImage<T>(
  params: { url: string }, profile: string, read: (...args: Parameters<typeof readOwnerCachedImage>) => Promise<T>,
) {
  const owner = getActiveDataOwnerPushStamp();
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throwIpcError('PRECONDITION_FAILED', 'Media storage is not ready');
  function check() {
    const current = getActiveDataOwnerPushStamp();
    if (!owner.dataOwnerId || snapshot?.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== snapshot ||
        current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration || isAppSessionBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'The active media owner changed');
    }
  }
  try { return await read(snapshot.client.drizzle, profile, params?.url, check); }
  finally { check(); }
}
