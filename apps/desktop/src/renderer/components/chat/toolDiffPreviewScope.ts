import { useSyncExternalStore } from 'react';

import { getSessionDeviceId, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';

interface ToolDiffPreviewView {
  sessionId: string | undefined;
  session: Pick<Session, 'id' | 'status' | 'permissionMode' | 'extraDirs' | 'writableDirs' | 'clearedAt'> | null;
  viewVisible: boolean;
  readOnly: boolean;
  ownerDeviceId: string | null | undefined;
  historyVisibleAfter: string | null | undefined;
}

/** Scope a diff already present in the task history to its current viewing boundary. */
export function resolveToolDiffPreviewScope({
  sessionId, session, viewVisible, readOnly, ownerDeviceId, historyVisibleAfter,
}: ToolDiffPreviewView): string | null {
  if (!viewVisible || !session || session.id !== sessionId || session.status === 'deleted'
    || ownerDeviceId === undefined) {
    return null;
  }

  return JSON.stringify([
    ownerDeviceId, readOnly, session.permissionMode, session.extraDirs, session.writableDirs,
    session.clearedAt, historyVisibleAfter,
  ]);
}

export function useVerifiedToolDiffPreviewScope(
  sessionId: string | undefined,
  ownerDeviceId: string | null | undefined,
  scope: string | null | undefined,
): string | null | undefined {
  return useSyncExternalStore(remoteProjectsStore.subscribe, () => {
    if (scope === null || typeof ownerDeviceId !== 'string') return scope;
    // A pinned origin can survive removal so later file actions still route
    // to the right device. Require the current session mirror as well.
    if (!sessionId || getSessionDeviceId(sessionId) !== ownerDeviceId
      || !remoteProjectsStore.getDeviceSessions(ownerDeviceId).some(row => row.id === sessionId)) {
      return null;
    }
    // The scope still changes if the mirror is removed and restored before React commits.
    return JSON.stringify([scope, remoteProjectsStore.getDeviceLifecycleEpoch(ownerDeviceId)]);
  });
}
