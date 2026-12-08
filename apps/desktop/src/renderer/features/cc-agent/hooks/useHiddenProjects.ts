import { useCallback, useLayoutEffect, useMemo, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerPushStampCurrent,
} from '@/contexts/dataOwnerGeneration';
import { useAuth } from '@/contexts/AuthContext';
import type { DataOwnerPushStamp } from '../../../../shared/dataOwnerPush';
import type { SidebarSettingsSnapshot } from '../../../../shared/sidebarSettings';
import { normalizeProjectKey } from '../lib/projectGrouping';

function normalizeHiddenProjectKeys(rawKeys: readonly string[]): Set<string> {
  const normalized = new Set<string>();
  for (const rawKey of rawKeys) {
    const projectKey = normalizeProjectKey(rawKey);
    if (projectKey != null) normalized.add(projectKey);
  }
  return normalized;
}

export interface UseHiddenProjectsReturn {
  hiddenProjectKeys: ReadonlySet<string>;
  initialSnapshot: SidebarSettingsSnapshot;
  setProjectHidden: (projectKey: string, hidden: boolean) => Promise<boolean>;
}

export function useHiddenProjects(
  onReconcile?: (projectKeys: ReadonlySet<string>, ownerStamp: DataOwnerPushStamp) => void,
): UseHiddenProjectsReturn {
  const { dataOwnerGeneration } = useAuth();
  const [mountedOwner] = useState(getDataOwnerGeneration);
  const initialSnapshot = useMemo<SidebarSettingsSnapshot>(() => {
    const currentOwner = getDataOwnerGeneration();
    const owner =
      currentOwner.dataOwnerId === mountedOwner.dataOwnerId ? currentOwner : mountedOwner;
    const snapshot = window.electronAPI.sidebarSettings.loadSnapshot();
    if (
      snapshot.dataOwnerId === mountedOwner.dataOwnerId &&
      snapshot.ownerGeneration === dataOwnerGeneration &&
      isDataOwnerPushStampCurrent(snapshot)
    ) {
      return snapshot;
    }
    return {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.generation,
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: [],
      hiddenProjectKeys: [],
      hiddenMainViewGhostIds: [],
    };
  }, [mountedOwner, dataOwnerGeneration]);
  const [hiddenProjectKeys, setHiddenProjectKeys] = useState<Set<string>>(() =>
    normalizeHiddenProjectKeys(initialSnapshot.hiddenProjectKeys),
  );
  const ownerStamp = useMemo<DataOwnerPushStamp>(
    () => ({
      dataOwnerId: initialSnapshot.dataOwnerId,
      ownerGeneration: initialSnapshot.ownerGeneration,
    }),
    [initialSnapshot.dataOwnerId, initialSnapshot.ownerGeneration],
  );

  const isBoundOwnerStampCurrent = useCallback(
    (nextOwnerStamp: DataOwnerPushStamp) =>
      nextOwnerStamp.dataOwnerId === ownerStamp.dataOwnerId &&
      nextOwnerStamp.ownerGeneration === ownerStamp.ownerGeneration &&
      isDataOwnerPushStampCurrent(nextOwnerStamp),
    [ownerStamp],
  );

  useLayoutEffect(() => {
    const reconcile = (projectKeys: readonly string[], nextOwnerStamp: DataOwnerPushStamp) => {
      if (!isBoundOwnerStampCurrent(nextOwnerStamp)) return;
      const next = normalizeHiddenProjectKeys(projectKeys);
      onReconcile?.(next, nextOwnerStamp);
      setHiddenProjectKeys((current) => {
        if (current.size !== next.size) return next;
        for (const projectKey of next) {
          if (!current.has(projectKey)) return next;
        }
        return current;
      });
    };
    const unsubscribe = window.electronAPI.sidebarSettings.onHiddenProjectKeysChanged(reconcile);
    const latest = window.electronAPI.sidebarSettings.loadSnapshot();
    reconcile(latest.hiddenProjectKeys, latest);
    return unsubscribe;
  }, [isBoundOwnerStampCurrent, onReconcile]);

  const setProjectHidden = useCallback(
    (projectKey: string, hidden: boolean) =>
      window.electronAPI.sidebarSettings.setProjectHidden(projectKey, hidden, ownerStamp),
    [ownerStamp],
  );

  return useMemo(
    () => ({ hiddenProjectKeys, initialSnapshot, setProjectHidden }),
    [hiddenProjectKeys, initialSnapshot, setProjectHidden],
  );
}
