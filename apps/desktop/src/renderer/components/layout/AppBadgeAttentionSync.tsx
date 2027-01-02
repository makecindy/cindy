import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';

import { makerChatStore } from '@/lib/makerChatStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { usePublishedAutomationScheduleSessionIndex } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { useSessionAttentionKinds, type AttentionKind } from '@/lib/sessionAttentionStore';
import { useAgentIslandActivityMap, useLocalTurnInboxPolicies } from '@/state/agentIslandActivity';
import { useInboxAutoRuns } from '@/features/scheduler/lib/inboxAutoRuns';
import { useTaskInboxClock } from '@/features/cc-agent/sidebar/useInboxUnread';
import { createLogger } from '@/lib/logger';
import {
  collectAppAttentionStatuses,
  type AppAttentionStatus,
} from '@/features/cc-agent/lib/appAttentionCount';
import { useSidebarVisibilityContext } from '@/features/cc-agent/hooks/useSidebarVisibilityContext';
import {
  createSidebarVisibilityMatcher,
  type SidebarVisibilityContext,
} from '@/features/cc-agent/lib/sidebarTaskFilters';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useAuth } from '@/contexts/AuthContext';
import { useSessionDisplayRunningState } from '@/features/cc-agent/hooks/useSessionDisplayRunningState';
import {
  mergeOrcaLeadAttentionKind,
  useOrcaLeadWorkerAttention,
} from '@/features/cc-agent/lib/orcaLeadWorkerAttention';

import { useBotProfiles, useBotUnreadCounts } from '@/features/bots/botStore';
import { withTopicUnreadCounts } from '@/features/bots/botTopicUnread';
import { useBotGroupList } from '@/features/bots/botGroupStore';
import { isBotGroupUnread, subscribeBotReadState, getBotLastReadAtMap } from '@/features/bots/botReadState';
import { useCompanionIslandChats } from '@/features/bots/useCompanionIslandChats';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { remoteBotUnread } from '@/features/bots/remoteBotRoster';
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
  const unreadWithTopics = useMemo(() => withTopicUnreadCounts(bots, unread), [bots, unread]);
  const unreadLocalBots = bots.filter(bot => bot.status !== 'archived' && bot.status !== 'deleting' && !bot.hiddenAt && (unreadWithTopics[bot.id] ?? 0) > 0).length;
  const unreadAttentionGroups = useMemo(
    () => groups.filter(group => !group.archived && isBotGroupUnread(group) && isGroupAttentionEligible(group)),
    [groups, groupReadRevision],
  );
  const teammates = unreadLocalBots + unreadAttentionGroups.length + remoteBots.filter(bot => remoteBotUnread(bot).unread).length;
  const platform = window.electronAPI?.platform;
  const usesTaskbarAttention = platform === 'win32' || platform === 'linux';
  const owner = getDataOwnerGeneration();
  const previousBadge = useRef<{
    owner: typeof owner;
    count: number;
    sessionIds: string[];
    groupNotificationModes: Map<string, ChatGroupNotificationMode | undefined>;
    unreadBadgeGroupIds: Set<string>;
    unreadLocalBots: number;
    allTaskAttentionStatuses: Map<string, AppAttentionStatus>;
    visibleTaskAttentionStatuses: Map<string, AppAttentionStatus>;
  } | null>(null);
  const lastSentBadge = useRef<typeof previousBadge.current>(null);
  const resendOnFocus = useRef(false);
  const [resendRevision, setResendRevision] = useState(0);
  useEffect(() => {
    const onFocus = () => {
      if (!resendOnFocus.current) return;
      setResendRevision(revision => revision + 1);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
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
  const autoRunsFor = useInboxAutoRuns();
  const turnInboxPolicies = useLocalTurnInboxPolicies();
  const creatorSessions = useMemo(
    () => [...sessions, ...remoteSessions, ...history.sessions],
    [sessions, remoteSessions, history.sessions],
  );
  const { visibilityContext } = useSidebarVisibilityContext(sessions, creatorSessions);
  const badgeVisibilityContext = useMemo<SidebarVisibilityContext>(() => {
    if (!visibilityContext.rules.hideTaskCreated) return visibilityContext;
    const mergedAttentionKinds = new Map<string, AttentionKind>(
      visibilityContext.attention?.attentionKinds,
    );
    for (const [sessionId, kind] of attentionKinds) {
      if (kind === 'awaiting' || kind === 'error') {
        mergedAttentionKinds.set(sessionId, kind);
      }
    }
    for (const [sessionId, kind] of orcaLeadWorkerAttention) {
      const merged = mergeOrcaLeadAttentionKind(mergedAttentionKinds.get(sessionId), kind);
      if (merged === 'awaiting' || merged === 'error') {
        mergedAttentionKinds.set(sessionId, merged);
      }
    }
    const mergedLocalActivities = new Map(visibilityContext.attention?.localActivities);
    for (const [sessionId, activity] of localActivities) {
      if (
        activity
        && (activity.phase === 'needs-interaction' || (activity.phase === 'error' && activity.attention === true))
      ) {
        mergedLocalActivities.set(sessionId, activity);
      }
    }
    return {
      ...visibilityContext,
      attention: {
        ...visibilityContext.attention,
        attentionKinds: mergedAttentionKinds,
        localActivities: mergedLocalActivities,
      },
    };
  }, [visibilityContext, attentionKinds, orcaLeadWorkerAttention, localActivities]);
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
  const inboxNow = useTaskInboxClock(allSessions, autoRunsFor);
  const allTaskAttentionStatuses = useMemo(
    () => collectAppAttentionStatuses({
      sessions: allSessions,
      localSchedules,
      attentionKinds,
      localActivities,
      runningSessionIds: displayRunningSessionIds,
      orcaLeadWorkerAttention,
      autoRunsFor,
      turnInboxPolicies,
      now: inboxNow,
    }),
    [allSessions, localSchedules, attentionKinds, localActivities, displayRunningSessionIds, orcaLeadWorkerAttention, autoRunsFor, turnInboxPolicies, inboxNow],
  );
  const visibleTaskAttentionStatuses = useMemo(
    () => collectAppAttentionStatuses({
      sessions: allSessions,
      localSchedules,
      attentionKinds,
      localActivities,
      runningSessionIds: displayRunningSessionIds,
      orcaLeadWorkerAttention,
      autoRunsFor,
      turnInboxPolicies,
      now: inboxNow,
      isSessionHidden: createSidebarVisibilityMatcher({
        ...badgeVisibilityContext,
        now: Date.now(),
      }),
    }),
    [allSessions, localSchedules, attentionKinds, localActivities, displayRunningSessionIds, orcaLeadWorkerAttention, autoRunsFor, turnInboxPolicies, inboxNow, badgeVisibilityContext],
  );
  const count = visibleTaskAttentionStatuses.size;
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
    const badgeCount = count + unreadLocalBots + unreadBadgeGroupIds.size;
    const hasNewTaskAttention = previous
      ? [...visibleTaskAttentionStatuses].some(([sessionId, status]) => {
          if (previous.visibleTaskAttentionStatuses.has(sessionId)) return false;
          const previousStatus = previous.allTaskAttentionStatuses.get(sessionId);
          if (previousStatus === undefined) return true;
          return previousStatus === 'done' && (status === 'awaiting' || status === 'error');
        })
      : false;
    const windowsHasNewAttention = usesTaskbarAttention && previous
      ? hasNewTaskAttention
        || unreadLocalBots > previous.unreadLocalBots
        || unreadAttentionGroups.some(
          group => !previous.unreadBadgeGroupIds.has(group.id)
            && !isRelaxedNotificationRestore(group, previous.groupNotificationModes),
        )
      : undefined;
    const next = {
      owner,
      count: badgeCount,
      sessionIds: catalogSessionIds,
      groupNotificationModes,
      unreadBadgeGroupIds,
      unreadLocalBots,
      allTaskAttentionStatuses,
      visibleTaskAttentionStatuses,
    };
    previousBadge.current = next;
    if (!resendOnFocus.current && previous?.count === badgeCount && previous.sessionIds === catalogSessionIds && !windowsHasNewAttention) return;
    lastSentBadge.current = next;
    resendOnFocus.current = false;
    void window.electronAPI
      .notificationSetAppAttentionCount({
        count: badgeCount,
        sessionIds: catalogSessionIds,
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
        ...(windowsHasNewAttention !== undefined ? { windowsHasNewAttention } : {}),
      })
      .catch((err: unknown) => {
        if (lastSentBadge.current === next) {
          previousBadge.current = previous;
          resendOnFocus.current = true;
        }
        log.warn('failed to update app attention count', err);
      });
  }, [count, unreadLocalBots, groups, unreadAttentionGroups, usesTaskbarAttention, isLoading, error, catalogSessionIds, owner, allTaskAttentionStatuses, visibleTaskAttentionStatuses, resendRevision]);
  return null;
}
