/**
 * 把其它设备(device-link「我控制它」)任务的实时活动以及主窗左侧任务栏的隐藏/筛选
 * 规则同步给 main,供本机灵动岛与桌面通知使用。
 * ---------------------------------------------------------------------------
 * 范围跟侧栏「任务范围」走:只同步当前范围内、侧栏会展示的远程任务;断线设备的快照
 * 可能停在旧状态,不同步。状态跃迁的判定(何时弹出 / 响铃 / 发通知)在 main 的岛状态机。
 * 伙伴属于账号、不受任务范围限制:主力电脑在那台设备上的伙伴,聊天活动也同步过来。
 * 左侧栏的隐藏与筛选规则同时投影到本机与远程任务:被隐藏的任务运行中与提问仍可上岛,
 * 等待查看与等待处理不在灵动岛出现。
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  AGENT_ISLAND_REMOTE_SESSIONS_MAX,
  AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS,
  type AgentIslandRemoteSessionInput,
  type AgentIslandSidebarVisibilityInput,
} from '../../../shared/agentIsland';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { useTaskCreatorIndex, useTaskCreatorOptions } from '@/features/bots/botFollowScopes';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { useHiddenProjects } from '@/features/cc-agent/hooks/useHiddenProjects';
import {
  getSidebarFilterChangeSnapshot,
  loadCreators,
  loadHideAutomations,
  loadHideIm,
  loadHideTaskCreated,
  loadLastActivity,
  loadProjects,
  loadVendor,
  normalizeTaskCreators,
  subscribeSidebarFilterChanges,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
import { projectKeyFromPinnedEntryId } from '@/features/cc-agent/lib/pinnedSidebarOrder';
import {
  createSidebarVisibilityMatcher,
  type SidebarVisibilityContext,
} from '@/features/cc-agent/lib/sidebarTaskFilters';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import { useRemoteProjectSessions } from './remoteProjectsStore';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivityRevision,
  type RemoteSessionActivity,
} from './remoteSessionActivityStore';
import { selectVisibleSessions, type MachineSelection } from './selectedMachineStore';
import { useEffectiveSelectedMachineId } from './useMachineSwitcher';

export function buildAgentIslandRemoteSessionInputs(
  remoteSessions: Session[],
  selection: MachineSelection,
  readActivity: (sessionId: string, deviceId: string) => RemoteSessionActivity | undefined,
  remoteBots: readonly RemoteBot[] = [],
  isSessionSidebarHidden?: (session: Session) => boolean,
): AgentIslandRemoteSessionInput[] {
  const inputs: AgentIslandRemoteSessionInput[] = [];
  // Companions belong to the account, not to a task scope: a companion whose main computer is
  // another device reports its chat here whatever machine the sidebar is scoped to. Its chat is
  // a hidden Session, so it is never also in the remote task list.
  for (const bot of remoteBots) {
    if (inputs.length >= AGENT_ISLAND_REMOTE_SESSIONS_MAX) break;
    if (!bot.sessionId || !bot.online) continue;
    const activity = readActivity(bot.sessionId, bot.deviceId);
    if (!activity) continue;
    inputs.push({
      ...remoteActivityInput(activity),
      sessionId: bot.sessionId,
      deviceId: bot.deviceId,
      deviceName: bot.deviceName || null,
      title: bot.name,
      workingDir: null,
      workspaceKind: null,
      agentKind: null,
      companion: { name: bot.name, avatar: bot.avatar, avatarColor: bot.avatarColor },
    });
  }
  const companionSessionIds = new Set(inputs.map((input) => input.sessionId));
  for (const session of selectVisibleSessions([], remoteSessions, selection)) {
    const deviceId = session.deviceLinkDeviceId;
    // Archived tasks stay in history, but the island must forget them: a turn closed before
    // its terminal event leaves a truncation error behind that outlives the archive (#13473).
    if (session.status === 'archived') continue;
    // `connecting` rows are cached/unverified (cold start, relay reconnect): their retained
    // activity may be stale, so it must not be presented as live in the island.
    const status = session.deviceLinkConnectionStatus;
    if (!deviceId || status === 'disconnected' || status === 'connecting') continue;
    if (companionSessionIds.has(session.id)) continue;
    // Companions were added first, so the cap trims tasks, never a companion.
    if (inputs.length >= AGENT_ISLAND_REMOTE_SESSIONS_MAX) break;
    const activity = readActivity(session.id, deviceId);
    if (!activity) continue;
    const sidebarHidden = isSessionSidebarHidden?.(session) === true;
    const effective = session.runtimeEffective;
    const agentKind = effective ? effective.agentKind : session.agentKind;
    const providerId = effective ? (effective.providerId ?? null) : (session.providerId ?? null);
    inputs.push({
      sessionId: session.id,
      deviceId,
      deviceName: session.deviceLinkDeviceName ?? null,
      title: session.title?.trim() || null,
      workingDir: session.workingDir,
      ...(session.projectDir !== undefined ? { projectDir: session.projectDir } : {}),
      workspaceKind: session.workspaceKind,
      agentKind,
      ...(providerId ? { providerId } : {}),
      ...(sidebarHidden ? { sidebarHidden: true } : {}),
      ...remoteActivityInput(activity),
    });
  }
  return inputs;
}

export function buildAgentIslandSidebarVisibilityInput(
  localSessions: readonly Session[],
  context: SidebarVisibilityContext,
  ownerStamp: DataOwnerPushStamp,
): AgentIslandSidebarVisibilityInput {
  const isHidden = createSidebarVisibilityMatcher(context);
  const hiddenSessionIds: string[] = [];
  const knownSessionIds: string[] = [];
  const seen = new Set<string>();
  for (const session of localSessions) {
    if (knownSessionIds.length >= AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS) break;
    if (session.status !== 'active' || isOrcaWorkerSession(session)) continue;
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    knownSessionIds.push(session.id);
    if (isHidden(session)) {
      hiddenSessionIds.push(session.id);
    }
  }
  return {
    dataOwnerId: ownerStamp.dataOwnerId,
    ownerGeneration: ownerStamp.ownerGeneration,
    hiddenSessionIds,
    knownSessionIds,
    fallbackRules: {
      hideAutomations: context.rules.hideAutomations,
      hideIm: context.rules.hideIm === true,
      hideTaskCreated: context.rules.hideTaskCreated,
      hideTeammates: context.rules.creators === 'none',
    },
  };
}

function remoteActivityInput(activity: RemoteSessionActivity): Pick<
  AgentIslandRemoteSessionInput,
  'phase' | 'detail' | 'summaryFormat' | 'completionNotification' | 'completionToken' | 'workingPhase' | 'interactionKind'
> {
  return {
    phase: activity.phase,
    ...(activity.completionToken ? { completionToken: activity.completionToken } : {}),
    detail: activity.compactDetail,
    ...(activity.summaryFormat ? { summaryFormat: activity.summaryFormat } : {}),
    ...(activity.completionNotification ? { completionNotification: activity.completionNotification } : {}),
    ...(activity.workingPhase ? { workingPhase: activity.workingPhase } : {}),
    ...(activity.interactionKind
      ? {
          interactionKind:
            activity.interactionKind as AgentIslandRemoteSessionInput['interactionKind'],
        }
      : {}),
  };
}

/** 主窗常驻挂载一次(MainLayout)。内容未变时不发 IPC。 */
export function useAgentIslandRemoteSessionsSync(): void {
  const { sessions: localSessions } = useCCSessions({ includeArchived: 'active' });
  const remoteSessions = useRemoteProjectSessions();
  const remoteBots = useRemoteBots();
  const selection = useEffectiveSelectedMachineId();
  const activityRevision = useRemoteSessionActivityRevision();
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

  const taskCreatorIndex = useTaskCreatorIndex();
  const creatorOptions = useTaskCreatorOptions();
  const teammatesElsewhere = useCompanionCloud().demotedBotIds;
  const [snoozeTick, setSnoozeTick] = useState(0);

  // 收件箱模式下稍后处理到期时，自动刷新岛面可见性（不依赖其它事件到来）。
  useEffect(() => {
    if (taskListMode !== 'inbox') return;
    const now = Date.now();
    let earliestWakeAt = Number.POSITIVE_INFINITY;
    for (const session of [...localSessions, ...remoteSessions]) {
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
  }, [taskListMode, localSessions, remoteSessions, snoozeTick]);

  const visibilityContext = useMemo<SidebarVisibilityContext>(() => {
    // filterRevision / snoozeTick 驱动重读 localStorage 筛选配置。
    void filterRevision;
    void snoozeTick;
    const ownerId = ownerStamp.dataOwnerId;
    const localPlatform = window.electronAPI?.platform ?? '';
    return {
      rules: {
        mode: taskListMode,
        hideAutomations: loadHideAutomations(taskListMode),
        hideIm: loadHideIm(taskListMode),
        hideTaskCreated: loadHideTaskCreated(taskListMode),
        creators: normalizeTaskCreators(loadCreators(ownerId, taskListMode), creatorOptions),
        projects: loadProjects(ownerId, taskListMode),
        vendor: loadVendor(taskListMode),
        lastActivity: loadLastActivity(taskListMode),
      },
      hiddenProjectKeys,
      pinnedProjectKeys,
      taskCreatorIndex,
      teammatesElsewhere,
      localPlatform,
      now: Date.now(),
    };
  }, [
    filterRevision,
    snoozeTick,
    ownerStamp.dataOwnerId,
    taskListMode,
    creatorOptions,
    hiddenProjectKeys,
    pinnedProjectKeys,
    taskCreatorIndex,
    teammatesElsewhere,
  ]);

  const lastRemoteSignatureRef = useRef<string | null>(null);
  const lastVisibilitySignatureRef = useRef<string | null>(null);

  useEffect(() => {
    const setRemoteSessions = window.electronAPI?.agentIsland?.setRemoteSessions;
    if (!setRemoteSessions) return;
    const isHidden = createSidebarVisibilityMatcher({ ...visibilityContext, now: Date.now() });
    const inputs = buildAgentIslandRemoteSessionInputs(
      remoteSessions,
      selection,
      getRemoteSessionActivity,
      remoteBots,
      isHidden,
    );
    const signature = JSON.stringify(inputs);
    if (signature === lastRemoteSignatureRef.current) return;
    lastRemoteSignatureRef.current = signature;
    void setRemoteSessions(inputs).catch(() => {
      // 下一次变化时重发完整列表。
      lastRemoteSignatureRef.current = null;
    });
  }, [remoteSessions, remoteBots, selection, activityRevision, visibilityContext]);

  useEffect(() => {
    const setSidebarVisibility = window.electronAPI?.agentIsland?.setSidebarVisibility;
    if (!setSidebarVisibility) return;
    const snapshot = buildAgentIslandSidebarVisibilityInput(
      localSessions,
      { ...visibilityContext, now: Date.now() },
      ownerStamp,
    );
    const signature = JSON.stringify(snapshot);
    if (signature === lastVisibilitySignatureRef.current) return;
    lastVisibilitySignatureRef.current = signature;
    void setSidebarVisibility(snapshot).catch(() => {
      lastVisibilitySignatureRef.current = null;
    });
  }, [localSessions, visibilityContext, ownerStamp]);
}
