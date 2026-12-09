import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore, subscribeRemoteSessionPatches } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';

export interface ToggleSessionPinParams {
  sessionId: string;
  currentlyPinned: boolean;
  oldPinnedAt: string | null;
  oldSummary: string | null;
  deviceLinkDeviceId?: string;
  patchLocal?: (sessionId: string, patch: Partial<Session>) => void;
  onPinStarted?: () => void;
  onError: (err: unknown) => void;
}

const pendingRemotePinRequests = new Map<string, () => void>();

function trackRemotePinRequest(deviceId: string, sessionId: string) {
  const key = `${deviceId}\u0000${sessionId}`;
  pendingRemotePinRequests.get(key)?.();

  const finish = () => {
    unsubscribe();
    if (pendingRemotePinRequests.get(key) === finish) pendingRemotePinRequests.delete(key);
  };
  const unsubscribe = subscribeRemoteSessionPatches((patchDeviceId, patchSessionId, patch) => {
    if (patchDeviceId !== deviceId || patchSessionId !== sessionId) return;
    if (Object.hasOwn(patch, 'pinnedAt') || Object.hasOwn(patch, 'summary') ||
        patch.status === 'archived' || patch.status === 'deleted') finish();
  });
  pendingRemotePinRequests.set(key, finish);
  return { isCurrent: () => pendingRemotePinRequests.get(key) === finish, finish };
}

export async function toggleSessionPin({
  sessionId,
  currentlyPinned,
  oldPinnedAt,
  oldSummary,
  deviceLinkDeviceId,
  patchLocal,
  onPinStarted,
  onError,
}: ToggleSessionPinParams): Promise<boolean> {
  if (deviceLinkDeviceId) {
    remoteProjectsStore.pinSessionOrigin(deviceLinkDeviceId, sessionId);
  }
  const remoteDeviceId = deviceLinkDeviceId ?? getStickySessionDeviceId(sessionId);
  const owner = getDataOwnerGeneration();
  const pending = remoteDeviceId ? trackRemotePinRequest(remoteDeviceId, sessionId) : undefined;
  const isCurrent = () => isDataOwnerGenerationCurrent(owner) && (pending?.isCurrent() ?? true);
  const newPinnedAt = currentlyPinned ? null : new Date().toISOString();
  try {
    patchLocal?.(
      sessionId,
      currentlyPinned ? { pinnedAt: null, summary: null } : { pinnedAt: newPinnedAt },
    );
    if (!currentlyPinned) onPinStarted?.();
    const updated = await sessionService.patchMeta(sessionId, { pinnedAt: newPinnedAt });
    if (remoteDeviceId && isCurrent()) {
      const hasUpdatedRow = updated != null && typeof updated === 'object';
      const nextPinnedAt =
        hasUpdatedRow && Object.prototype.hasOwnProperty.call(updated, 'pinnedAt')
          ? updated.pinnedAt
          : newPinnedAt;
      const nextSummary =
        hasUpdatedRow && Object.prototype.hasOwnProperty.call(updated, 'summary')
          ? updated.summary
          : nextPinnedAt == null
            ? null
            : undefined;
      remoteProjectsStore.applyPatch(remoteDeviceId, sessionId, {
        pinnedAt: nextPinnedAt,
        ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
      });
    }
    return true;
  } catch (err) {
    if (isCurrent()) {
      onError(err);
      patchLocal?.(
        sessionId,
        currentlyPinned
          ? { pinnedAt: oldPinnedAt, summary: oldSummary }
          : { pinnedAt: oldPinnedAt },
      );
    }
    return false;
  } finally {
    pending?.finish();
  }
}
