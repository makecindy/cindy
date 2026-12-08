import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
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
  const newPinnedAt = currentlyPinned ? null : new Date().toISOString();
  patchLocal?.(
    sessionId,
    currentlyPinned ? { pinnedAt: null, summary: null } : { pinnedAt: newPinnedAt },
  );
  if (!currentlyPinned) {
    onPinStarted?.();
  }
  try {
    const updated = await sessionService.patchMeta(sessionId, { pinnedAt: newPinnedAt });
    if (remoteDeviceId && isDataOwnerGenerationCurrent(owner)) {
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
    onError(err);
    patchLocal?.(
      sessionId,
      currentlyPinned
        ? { pinnedAt: oldPinnedAt, summary: oldSummary }
        : { pinnedAt: oldPinnedAt },
    );
    return false;
  }
}
