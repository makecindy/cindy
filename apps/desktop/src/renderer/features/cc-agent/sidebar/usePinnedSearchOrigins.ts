import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerPushStampCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { SidebarSettingsSnapshot } from '../../../../shared/sidebarSettings';
import { projectKeyComparisonKey } from '../../../../shared/projectKeys';
import type { ConversationSearchOrigin } from '@/lib/conversationSearchFanout';
import type { Session } from '@/lib/ccAgent.types';
import { projectKeyFromPinnedEntryId } from '../lib/pinnedSidebarOrder';
import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import { buildProjectKeyComparisonSet } from '../lib/sidebarProjectVisibility';

function localProjectKeys(keys: ReadonlySet<string>): string[] {
  return [...keys].filter(key => !key.startsWith('device:')).sort();
}

interface PinnedSearchParams {
  enabled: boolean;
  origins: ConversationSearchOrigin[];
  pinnedSessions: readonly Session[];
}

/** Read the durable project pins only while this search surface uses them. Individual
 * pins come from the sidebar's live task list, which also includes pins outside its recent page. */
export function usePinnedSearchOrigins({
  enabled, origins, pinnedSessions,
}: PinnedSearchParams): ConversationSearchOrigin[] {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [snapshot, setSnapshot] = useState<SidebarSettingsSnapshot | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const settings = window.electronAPI.sidebarSettings;
    const unsubPins = settings.onPinnedOrderChanged((pinnedOrder, stamp) => {
      if (isDataOwnerPushStampCurrent(stamp)) {
        setSnapshot(previous => previous && { ...previous, pinnedOrder });
      }
    });
    const unsubHidden = settings.onHiddenProjectKeysChanged((hiddenProjectKeys, stamp) => {
      if (isDataOwnerPushStampCurrent(stamp)) {
        setSnapshot(previous => previous && { ...previous, hiddenProjectKeys });
      }
    });
    const latest = settings.loadSnapshot();
    setSnapshot(isDataOwnerPushStampCurrent(latest) ? latest : null);
    return () => {
      unsubPins();
      unsubHidden();
    };
  }, [enabled, owner]);
  return useMemo(() => {
    if (!enabled) return origins;
    if (!snapshot || !isDataOwnerPushStampCurrent(snapshot)) return [];
    const platform = window.electronAPI.platform;
    const pinnedProjects = new Set<string>();
    const hidden = buildProjectKeyComparisonSet(snapshot.hiddenProjectKeys, platform);
    for (const entryId of snapshot.pinnedOrder) {
      const key = projectKeyComparisonKey(projectKeyFromPinnedEntryId(entryId), platform);
      if (key && !hidden.has(key)) pinnedProjects.add(key);
    }
    const scoped: ConversationSearchOrigin[] = [];
    for (const machine of origins) {
      if (machine.kind === 'local') {
        scoped.push({ ...machine, pinnedProjectKeys: localProjectKeys(pinnedProjects) });
        continue;
      }
      // Older hosts already support directories and task IDs. Send disjoint queries
      // when this device has both project pins and individual pins elsewhere.
      const prefix = `device:${encodeURIComponent(machine.deviceId)}:`;
      const dirs = [...pinnedProjects].filter(key => key.startsWith(prefix))
        .map(key => key.slice(prefix.length)).sort();
      const ids = pinnedSessions.filter(session => {
        if (session.deviceLinkDeviceId !== machine.deviceId) return false;
        const key = session.workspaceKind === 'dialogue' && !session.companion?.taskProjectDir ? null : projectIdentityKeyForSession(session);
        return !key || !pinnedProjects.has(key);
      }).map(session => session.id).sort();
      if (dirs.length) {
        scoped.push({ ...machine, workingDirs: dirs, projectTasksOnly: true });
      }
      if (ids.length) scoped.push({ ...machine, sessionIds: ids });
    }
    return scoped;
  }, [enabled, origins, pinnedSessions, snapshot, owner]);
}
