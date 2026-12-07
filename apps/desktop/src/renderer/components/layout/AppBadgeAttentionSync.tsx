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

/** 主窗口常驻：设置/伙伴页也持续更新，独立订阅避免带动布局重渲染。 */
export function AppBadgeAttentionSync() {
  useAuth();
  const cloud = useCompanionCloud();
  // Count each companion once, where it runs (same rows as the teammate list).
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
  // 复用已加载的 archived 桶补齐已归档目录 ID 用于通知去重，避免启动时额外多拉一份全量 all 桶。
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
  // Worker 的投影由下面的 useSessionDisplayRunningState 持有(本机全部活跃 Lead)。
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
  // 远程会话只提供目录 ID 做去重，不计入角标（见 countAppAttention）。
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
    // 历史桶(includeArchived:'all')只用于补齐目录 ID 做去重，它的加载/失败不影响
    // 本桶的计数；用它 gate 整次推送会让角标永久停在旧值上(投影响应一次永不再发)。
    if (isLoading || error) return;
    const previous = previousBadge.current?.owner === owner ? previousBadge.current : null;
    const groupNotificationModes = new Map<string, ChatGroupNotificationMode | undefined>(
      usesTaskbarAttention ? groups.map(group => [group.id, group.notificationMode]) : [],
    );
    const unreadBadgeGroupIds = new Set(unreadAttentionGroups.map(group => group.id));
    const nonGroupCount = count + unreadLocalBots;
    const badgeCount = nonGroupCount + unreadBadgeGroupIds.size;
    // Batch refreshes can restore previously suppressed unread and remove old attention while new unread arrives.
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
    // 卸载/切路由不是已读，不清图标；下次挂载会重新提交完整投影。
  }, [count, unreadLocalBots, groups, unreadAttentionGroups, usesTaskbarAttention, isLoading, error, catalogSessionIds, owner]);
  return null;
}
