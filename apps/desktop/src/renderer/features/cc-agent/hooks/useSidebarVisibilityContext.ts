import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';

import type { DataOwnerPushStamp } from '../../../../shared/dataOwnerPush';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { useTaskCreatorOptions } from '@/features/bots/botFollowScopes';
import { useTaskCreatorIndexWithGroupTasks } from '@/features/bots/useBotWorkspaceData';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import { useTaskListMode, type TaskListMode } from '@/hooks/useTaskListMode';
import type { Session } from '@/lib/ccAgent.types';
import { projectKeyFromPinnedEntryId } from '../lib/pinnedSidebarOrder';
import type { SidebarVisibilityContext } from '../lib/sidebarTaskFilters';
import { useTaskCreatedHideAttentionSignals } from '../lib/useTaskCreatedHideAttentionSignals';
import {
  getSidebarFilterChangeSnapshot,
  loadCreators,
  loadHideAutomations,
  loadHideGroupChat,
  loadHideIm,
  loadHideTaskCreated,
  loadLastActivity,
  loadPluginSources,
  loadProjects,
  loadTags,
  loadVendor,
  normalizeTaskCreators,
  subscribeSidebarFilterChanges,
} from './helpers/sidebarFilterCore';
import { useHiddenProjects } from './useHiddenProjects';

export interface UseSidebarVisibilityContextResult {
  visibilityContext: SidebarVisibilityContext;
  ownerStamp: DataOwnerPushStamp;
  taskListMode: TaskListMode;
}

export function useSidebarVisibilityContext(
  snoozeSessions: readonly Session[],
  creatorSessions: readonly Session[] = snoozeSessions,
): UseSidebarVisibilityContextResult {
  const { mode: taskListMode } = useTaskListMode();
  const filterRevision = useSyncExternalStore(
    subscribeSidebarFilterChanges,
    getSidebarFilterChangeSnapshot,
    getSidebarFilterChangeSnapshot,
  );
  const { hiddenProjectKeys, initialSnapshot } = useHiddenProjects();
  const ownerStamp = useMemo<DataOwnerPushStamp>(
    () => ({
      dataOwnerId: initialSnapshot.dataOwnerId,
      ownerGeneration: initialSnapshot.ownerGeneration,
    }),
    [initialSnapshot.dataOwnerId, initialSnapshot.ownerGeneration],
  );
  const [pinnedOrder, setPinnedOrder] = useState<string[]>(() => Array.from(initialSnapshot.pinnedOrder));
  useEffect(() => {
    setPinnedOrder(Array.from(initialSnapshot.pinnedOrder));
  }, [initialSnapshot]);
  useEffect(() => {
    const api = window.electronAPI?.sidebarSettings;
    if (!api?.onPinnedOrderChanged) return;
    const unsubscribe = api.onPinnedOrderChanged((nextOrder, nextStamp) => {
      if (
        nextStamp.dataOwnerId !== ownerStamp.dataOwnerId
        || nextStamp.ownerGeneration !== ownerStamp.ownerGeneration
        || !isDataOwnerPushStampCurrent(nextStamp)
      ) {
        return;
      }
      setPinnedOrder(Array.from(nextOrder));
    });
    const latest = api.loadSnapshot?.();
    if (
      latest
      && latest.dataOwnerId === ownerStamp.dataOwnerId
      && latest.ownerGeneration === ownerStamp.ownerGeneration
      && isDataOwnerPushStampCurrent(latest)
    ) {
      setPinnedOrder(Array.from(latest.pinnedOrder));
    }
    return unsubscribe;
  }, [ownerStamp]);

  const pinnedProjectKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entryId of pinnedOrder) {
      const projectKey = projectKeyFromPinnedEntryId(entryId);
      if (projectKey) keys.add(projectKey);
    }
    return keys;
  }, [pinnedOrder]);

  const taskCreatorIndex = useTaskCreatorIndexWithGroupTasks(creatorSessions);
  const creatorOptions = useTaskCreatorOptions();
  const teammatesElsewhere = useCompanionCloud().demotedBotIds;
  const hideTaskCreated = useMemo(() => {
    void filterRevision;
    return loadHideTaskCreated(taskListMode);
  }, [filterRevision, taskListMode]);
  const taskCreatedAttention = useTaskCreatedHideAttentionSignals(hideTaskCreated);
  const [snoozeTick, setSnoozeTick] = useState(0);

  useEffect(() => {
    if (taskListMode !== 'inbox') return;
    const now = Date.now();
    let earliestWakeAt = Number.POSITIVE_INFINITY;
    for (const session of snoozeSessions) {
      if (session.status !== 'active') continue;
      const until = taskSnoozeUntil(session);
      if (until > now && until < earliestWakeAt) {
        earliestWakeAt = until;
      }
    }
    if (!Number.isFinite(earliestWakeAt)) return;
    const delayMs = Math.min(2_147_483_647, Math.max(50, earliestWakeAt - now + 50));
    const timer = setTimeout(() => setSnoozeTick((tick) => tick + 1), delayMs);
    return () => clearTimeout(timer);
  }, [taskListMode, snoozeSessions, snoozeTick]);

  const projectKeyScope = useRemoteProjectKeyScope(window.electronAPI?.platform ?? '');
  const visibilityContext = useMemo<SidebarVisibilityContext>(() => {
    void filterRevision;
    void snoozeTick;
    const ownerId = ownerStamp.dataOwnerId;
    const creators = normalizeTaskCreators(loadCreators(ownerId, taskListMode), creatorOptions);
    return {
      rules: {
        mode: taskListMode,
        hideAutomations: loadHideAutomations(taskListMode),
        hideIm: loadHideIm(taskListMode),
        hideTaskCreated,
        hideGroupChat: loadHideGroupChat(taskListMode),
        creators,
        projects: loadProjects(ownerId, taskListMode),
        tags: loadTags(ownerId, taskListMode),
        vendor: loadVendor(taskListMode),
        lastActivity: loadLastActivity(taskListMode),
        pluginSources: loadPluginSources(ownerId, taskListMode),
      },
      hiddenProjectKeys,
      pinnedProjectKeys,
      taskCreatorIndex,
      teammatesElsewhere,
      localPlatform: projectKeyScope,
      now: Date.now(),
      ...(taskCreatedAttention ? { attention: taskCreatedAttention } : {}),
    };
  }, [
    filterRevision,
    snoozeTick,
    ownerStamp.dataOwnerId,
    taskListMode,
    hideTaskCreated,
    creatorOptions,
    hiddenProjectKeys,
    pinnedProjectKeys,
    taskCreatorIndex,
    teammatesElsewhere,
    taskCreatedAttention,
    projectKeyScope,
  ]);

  return { visibilityContext, ownerStamp, taskListMode };
}
