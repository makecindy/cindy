import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import {
  AGENT_ISLAND_REMOTE_SESSIONS_MAX,
  AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS,
  type AgentIslandRemoteSessionInput,
  type AgentIslandSidebarVisibilityInput,
} from '../../../shared/agentIsland';
import { isPluginEngineKind } from '../../../shared/agentKindConversion';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { useTaskCreatorOptions } from '@/features/bots/botFollowScopes';
import { useTaskCreatorIndexWithGroupTasks } from '@/features/bots/useBotWorkspaceData';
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
  type SidebarTaskAttentionSignals,
  type SidebarVisibilityContext,
} from '@/features/cc-agent/lib/sidebarTaskFilters';
import { useTaskCreatedHideAttentionSignals } from '@/features/cc-agent/lib/useTaskCreatedHideAttentionSignals';
import { useCCSessionsAllStatuses } from '@/hooks/useCCSessions';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import { useRemoteProjectSessions } from './remoteProjectsStore';
import { useRemoteProjectKeyScope } from './remoteProjectAliases';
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
    if (session.status === 'archived' || isOrcaWorkerSession(session) || session.orcaLeadSessionId) continue;
    const status = session.deviceLinkConnectionStatus;
    if (!deviceId || status === 'disconnected' || status === 'connecting') continue;
    if (companionSessionIds.has(session.id)) continue;
    if (inputs.length >= AGENT_ISLAND_REMOTE_SESSIONS_MAX) break;
    const activity = readActivity(session.id, deviceId);
    if (!activity) continue;
    const sidebarHidden = isSessionSidebarHidden?.(session) === true;
    const effective = isPluginEngineKind(session.agentKind) ? null : session.runtimeEffective;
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

function rendererOnlyLocalAttentionSignals(
  attention?: SidebarTaskAttentionSignals,
): SidebarTaskAttentionSignals | undefined {
  if (!attention) return undefined;
  return {
    ...(attention.orcaLeadAttentionKinds ? { attentionKinds: attention.orcaLeadAttentionKinds } : {}),
    ...(attention.urgentSessionIds ? { urgentSessionIds: attention.urgentSessionIds } : {}),
    ...(attention.failedWorktreeSessionIds ? { failedWorktreeSessionIds: attention.failedWorktreeSessionIds } : {}),
    ...(attention.pendingIssueConfirmSessionIds
      ? { pendingIssueConfirmSessionIds: attention.pendingIssueConfirmSessionIds }
      : {}),
  };
}

export function buildAgentIslandSidebarVisibilityInput(
  localSessions: readonly Session[],
  context: SidebarVisibilityContext,
  ownerStamp: DataOwnerPushStamp,
): AgentIslandSidebarVisibilityInput {
  const localAttention = rendererOnlyLocalAttentionSignals(context.attention);
  const isHidden = createSidebarVisibilityMatcher({
    ...context,
    attention: localAttention,
  });
  const isHiddenWithoutTaskCreated = context.rules.hideTaskCreated
    ? createSidebarVisibilityMatcher({
      ...context,
      attention: undefined,
      rules: { ...context.rules, hideTaskCreated: false },
    })
    : null;
  const hiddenSessionIds: string[] = [];
  const taskCreatedOnlyHiddenSessionIds: string[] = [];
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
      if (isHiddenWithoutTaskCreated && !isHiddenWithoutTaskCreated(session)) {
        taskCreatedOnlyHiddenSessionIds.push(session.id);
      }
    }
  }
  return {
    dataOwnerId: ownerStamp.dataOwnerId,
    ownerGeneration: ownerStamp.ownerGeneration,
    hiddenSessionIds,
    knownSessionIds,
    ...(taskCreatedOnlyHiddenSessionIds.length > 0 ? { taskCreatedOnlyHiddenSessionIds } : {}),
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

export function useAgentIslandRemoteSessionsSync(): void {
  const localSessions = useCCSessionsAllStatuses();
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

  const taskCreatorSessions = useMemo(() => [...localSessions, ...remoteSessions], [localSessions, remoteSessions]);
  const taskCreatorIndex = useTaskCreatorIndexWithGroupTasks(taskCreatorSessions);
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

  const projectKeyScope = useRemoteProjectKeyScope(window.electronAPI?.platform ?? '');
  const visibilityContext = useMemo<SidebarVisibilityContext>(() => {
    void filterRevision;
    void snoozeTick;
    const ownerId = ownerStamp.dataOwnerId;
    const storedCreators = normalizeTaskCreators(loadCreators(ownerId, taskListMode), creatorOptions);
    return {
      rules: {
        mode: taskListMode,
        hideAutomations: loadHideAutomations(taskListMode),
        hideIm: loadHideIm(taskListMode),
        hideTaskCreated,
        creators: storedCreators === 'none' ? 'all' : storedCreators,
        projects: loadProjects(ownerId, taskListMode),
        vendor: loadVendor(taskListMode),
        lastActivity: loadLastActivity(taskListMode),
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
