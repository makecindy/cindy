import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';

import { makerChatStore } from '@/lib/makerChatStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { usePublishedAutomationScheduleSessionIndex } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { useSessionAttentionKinds } from '@/lib/sessionAttentionStore';
import { useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { createLogger } from '@/lib/logger';
import { countAppAttention } from '@/features/cc-agent/lib/appAttentionCount';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useAuth } from '@/contexts/AuthContext';
import { useSessionDisplayRunningState } from '@/features/cc-agent/hooks/useSessionDisplayRunningState';
import { useOrcaLeadWorkerAttention } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';

import { useBotProfiles, useBotUnreadCounts } from '@/features/bots/botStore';
import { useBotGroupList } from '@/features/bots/botGroupStore';
import { isBotGroupUnread, subscribeBotReadState, getBotLastReadAtMap } from '@/features/bots/botReadState';
import { useCompanionIslandChats } from '@/features/bots/useCompanionIslandChats';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { isRemoteBotUnread } from '@/features/bots/remoteBotRoster';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { cloudRemoteBots, withoutShadowedBots } from '@/features/bots/companionCloudPresentation';
import { publishNavigationAttention } from '@/lib/navigationAttentionStore';
import type { BotGroupSummary, ChatGroupNotificationMode } from '../../../shared/botGroupChat';
const readRevision = () => JSON.stringify(getBotLastReadAtMap());
const log = createLogger('AppBadgeAttentionSync');

function isGroupAttentionEligible(group: Pick<BotGroupSummary, 'notificationMode' | 'serverUnread'>): boolean {
  if (group.notificationMode === 'none') return false;
  if (group.notificationMode === 'mentions') return group.serverUnread?.mentioned === true;
  return true;
}

function isRelaxedNotificationRestore(
  group: Pick<BotGroupSummary, 'id' | 'notificationMode'>,
  previousModes: ReadonlyMap<string, ChatGroupNotificationMode | undefined>,
): boolean {
  const previousMode = previousModes.get(group.id);
  if (previousMode === 'none') return true;
  if (previousMode === 'mentions' && group.notificationMode !== 'mentions') return true;
  return false;
}

export function AppBadgeAttentionSync() {
  useAuth();
  const cloud = useCompanionCloud();
  const allBots = useBotProfiles();
  const bots = useMemo(() => withoutShadowedBots(allBots, cloud), [allBots, cloud]);
  const unread = useBotUnreadCounts();
  const { groups } = useBotGroupList();
  const rosterRemoteBots = useRemoteBots();
  const remoteBots = useMemo(() => cloudRemoteBots(cloud, rosterRemoteBots), [cloud, rosterRemoteBots]);
  useCompanionIslandChats(allBots, bots, unread, remoteBots);
  const groupReadRevision = useSyncExternalStore(subscribeBotReadState, readRevision, readRevision);
  const unreadLocalBots = bots.filter(bot => bot.status !== 'archived' && bot.status !== 'deleting' && !bot.hiddenAt && (unread[bot.id] ?? 0) > 0).length;
  const unreadAttentionGroups = useMemo(
    () => groups.filter(group => !group.archived && isBotGroupUnread(group) && isGroupAttentionEligible(group)),
    [groups, groupReadRevision],
  );
  const teammates = unreadLocalBots + unreadAttentionGroups.length + remoteBots.filter(isRemoteBotUnread).length;
  const platform = window.electronAPI?.platform;
  const usesTaskbarAttention = platform === 'win32' || platform === 'linux';
  const owner = getDataOwnerGeneration();
  const previousBadge = useRef<{
    owner: typeof owner;
    count: number;
    sessionIds: string[];
    groupNotificationModes: Map<string, ChatGroupNotificationMode | undefined>;
    unreadBadgeGroupIds: Set<string>;
    nonGroupCount: number;
  } | null>(null);
  const { sessions, isLoading, error } = useCCSessions({ includeArchived: 'active' });
  const history = useCCSessions({ includeArchived: 'archived' });
  const remoteSessions = useSyncExternalStore(remoteProjectsStore.subscribe, remoteProjectsStore.getMergedRemoteSessions);
  const allSessions = useMemo(
    () => [...sessions, ...remoteSessions].filter(session => CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source)),
    [sessions, remoteSessions],
  );
  const catalogSessionIds = useMemo(
    () => [...new Set([...sessions, ...remoteSessions, ...history.sessions]
      .map((session) => session.id).concat(bots.flatMap(bot => bot.sessions.map(session => session.id))))],
    [sessions, remoteSessions, history.sessions, bots],
  );
  const localSchedules = usePublishedAutomationScheduleSessionIndex();
  const attentionKinds = useSessionAttentionKinds();
  const orcaLeadWorkerAttention = useOrcaLeadWorkerAttention();
  const localActivities = useAgentIslandActivityMap();
  const running = useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
    makerChatStore.getRunningSnapshot,
  );
  const runningSessionIds = useMemo(
    () => new Set([...running].filter(([, info]) => info.isRunning).map(([id]) => id)),
    [running],
  );
  const { displayRunningSessionIds } = useSessionDisplayRunningState(
    allSessions,
    runningSessionIds,
  );
  const count = countAppAttention({
    sessions: allSessions,
    localSchedules,
    attentionKinds,
    localActivities,
    runningSessionIds: displayRunningSessionIds,
    orcaLeadWorkerAttention,
  });
  useEffect(() => {
    publishNavigationAttention({ tasks: count, teammates });
  }, [count, teammates, owner]);
  useEffect(() => {
    if (isLoading || error) return;
    const previous = previousBadge.current?.owner === owner ? previousBadge.current : null;
    const groupNotificationModes = new Map<string, ChatGroupNotificationMode | undefined>(
      usesTaskbarAttention ? groups.map(group => [group.id, group.notificationMode]) : [],
    );
    const unreadBadgeGroupIds = new Set(unreadAttentionGroups.map(group => group.id));
    const nonGroupCount = count + unreadLocalBots;
    const badgeCount = nonGroupCount + unreadBadgeGroupIds.size;
    const windowsHasNewAttention = usesTaskbarAttention && previous
      ? nonGroupCount > previous.nonGroupCount || unreadAttentionGroups.some(
          group => !previous.unreadBadgeGroupIds.has(group.id)
            && !isRelaxedNotificationRestore(group, previous.groupNotificationModes),
        )
      : undefined;
    const next = { owner, count: badgeCount, sessionIds: catalogSessionIds, groupNotificationModes, unreadBadgeGroupIds, nonGroupCount };
    previousBadge.current = next;
    if (previous?.count === badgeCount && previous.sessionIds === catalogSessionIds && !windowsHasNewAttention) return;
    void window.electronAPI
      .notificationSetAppAttentionCount({
        count: badgeCount,
        sessionIds: catalogSessionIds,
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
        ...(windowsHasNewAttention !== undefined ? { windowsHasNewAttention } : {}),
      })
      .catch((err: unknown) => {
        if (previousBadge.current === next) previousBadge.current = previous;
        log.warn('failed to update app attention count', err);
      });
  }, [count, unreadLocalBots, groups, unreadAttentionGroups, usesTaskbarAttention, isLoading, error, catalogSessionIds, owner]);
  return null;
}
