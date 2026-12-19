import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readOwnerCachedImage } from './ownerCachedImage.js';

export async function readCachedImage(params: { url: string }, profile: string) {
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
  try { return await readOwnerCachedImage(snapshot.client.drizzle, profile, params?.url, check); }
  finally { check(); }
}
