import type { AgentEvent } from '@cindy/maker-core';
import type { SchedulerEvent } from '@cindy/maker-scheduler';
import type { ForegroundHostTaskActivity, SessionActivityPayload } from '@cindy/device-link';
import { DeferredSessionCompletions } from '../../../desktop/src/main/agent-island/deferredSessionCompletions.js';
import { safeSessionActionSummary, toSessionActivity } from '../../../desktop/src/main/agent-island/sessionActivitySnapshot.js';
import {
  SilencedRelayHoldRegistry,
  createSilencedHoldRunningActivity,
} from '../../../desktop/src/main/agent-island/silencedRelayHold.js';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import type { AgentIslandSessionActivity, AgentIslandSessionPhase } from '../../../desktop/src/shared/agentIsland.js';
import { AGENT_ISLAND_DISPLAY_CONFIG } from '../../../desktop/src/main/agent-island/displayConfig.js';
import { shouldNotifyAgentIslandForSession } from '../../../desktop/src/main/agent-island/notificationPolicy.js';
import {
  acknowledgeAgentIslandSessionRead,
  applyAgentIslandEvent,
  applyAgentIslandInteractionDismissed,
  applyAgentIslandInteractionRequest,
  buildAllSessionActivitySnapshots,
  buildLocalAgentIslandTaskOverview,
  closeAgentIslandSessionPreservingUnread,
  completeAgentIslandSessionWithoutAttention,
  createAgentIslandState,
  getNextAgentIslandTimerAt,
  hasAgentIslandSessionAttention,
  hydrateAgentIslandManualUnread,
  isAgentIslandManualUnread,
  markAgentIslandSessionManualUnread,
  patchAgentIslandMetadata,
  pruneAgentIslandSessions,
  readSessionActivityFlags,
  removeAgentIslandSession,
  resetAgentIslandState,
  resumeAgentIslandBackgroundWork,
  setAgentIslandSessionBackgroundWork,
  setAgentIslandSessionDisplaySuppressed,
  type AgentIslandInteractionRequest,
} from '../../../desktop/src/main/agent-island/state.js';
import { SessionActivityRelay } from '../../../desktop/src/main/agent-island/sessionActivityRelay.js';
import { projectHostTaskActivity, type StartupInterruptedTask } from '../../../desktop/src/main/device-link/taskActivity.js';
import {
  isPersistedOrcaWorkerSessionSync,
  isSessionHiddenSync,
  isSessionNotificationsMutedSync,
  noteSessionNotificationsMuted,
} from '../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import { isKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import { isSilencedSchedulerTurn } from '../../../desktop/src/main/scheduler-host/silent-output.js';
import { isEventMarkedSilentCompletion } from '../../../desktop/src/main/maker-ipc/turnNotificationState.js';
import {
  readManualUnreadStore,
  writeManualUnreadStore,
  type PersistedManualUnreadEntry,
} from '../../../desktop/src/main/agent-island/manualUnreadStore.js';
import type { MarkSessionUnreadResult } from '../../../desktop/src/shared/sessionAttention.js';

type AgentIslandSessionMeta = Parameters<typeof applyAgentIslandEvent>[1];

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const STREAM_PUBLISH_COALESCE_MS = 250;
const SILENCED_COMPLETION_CLEAR_MS = 2_000;
const MAX_META_CACHE = 512;
const MAX_HYDRATED_SESSIONS = 512;
const MAX_STOPPED_SESSIONS = 256;
const MAX_SILENT_STOP_PENDING = 256;

export interface HostSessionActivitySummary {
  phase: AgentIslandSessionPhase;
  attention: boolean;
  completionToken?: string;
  lastActivityAtMs?: number;
  currentActionSummary?: string;
}

export interface PublishableHostSessionActivitySummary extends HostSessionActivitySummary {
  agentKind?: string;
}

export interface HostSessionActivityTrackerPorts {
  emit: (payload: SessionActivityPayload) => void;
  onForegroundActivityChanged?: () => void;
  sessionExists?: (sessionId: string) => Promise<boolean>;
  readSessionForManualUnread?: (sessionId: string) => Promise<{
    status?: string | null;
    archivedAt?: number | null;
    source?: string | null;
  } | null>;
  manualUnreadStorageScope?: () => { userDataDir: string; ownerId: string } | null;
  readSessionMeta?: (sessionId: string) => Promise<{
    title?: string | null;
    workingDir?: string | null;
    agentKind?: string | null;
  } | null>;
  hasPendingQueuedWork?: (sessionId: string) => boolean;
  isSessionMuted?: (sessionId: string) => boolean;
  isSessionHidden?: (sessionId: string) => boolean;
  isOrcaWorker?: (sessionId: string) => boolean;
  restoredQuestions?: {
    listLiveEntries(currentNow?: number): Array<{ sessionId: string; until: number }>;
    showsRestoredAwaiting(sessionId: string, phase: unknown, restored: ReadonlySet<string>): boolean;
    withRestoredAwaiting(
      list: readonly AgentIslandSessionActivity[],
      restored: ReadonlySet<string>,
    ): AgentIslandSessionActivity[];
  };
  minIntervalMs?: number;
  streamCoalesceMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface SessionMetaEntry {
  title?: string;
  workingDir?: string;
  agentKind?: AgentIslandSessionMeta['agentKind'];
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function lruAdd<K>(set: Set<K>, key: K, limit: number): void {
  set.delete(key);
  set.add(key);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function isCancelledTerminalEvent(event: AgentEvent): boolean {
  if (isTurnContinuationBoundaryEvent(event)) return false;
  if (event.type !== 'done' && event.type !== 'status') return false;
  const data = event.data as { cancelled?: unknown; status?: unknown } | undefined;
  return data?.cancelled === true || (event.type === 'done' && data?.status === 'cancelled');
}

function isRunningStatusEvent(event: AgentEvent): boolean {
  if (event.type !== 'status' || event.turnScope === 'background') return false;
  const data = event.data as { isRunning?: unknown } | undefined;
  return data?.isRunning === true;
}

function isTerminalErrorEvent(event: AgentEvent): boolean {
  if (event.type !== 'error') return false;
  const data = event.data as { isTerminal?: unknown; willRetry?: unknown } | undefined;
  if (typeof data?.isTerminal === 'boolean') return data.isTerminal;
  if (typeof data?.willRetry === 'boolean') return !data.willRetry;
  return true;
}

function isStatusDoneEvent(event: AgentEvent): boolean {
  if (event.type !== 'status' || event.turnScope === 'background') return false;
  const data = event.data as { isRunning?: unknown; status?: unknown } | undefined;
  return data?.isRunning === false && data?.status === 'Done';
}

function normalizeAgentKind(value: unknown): AgentIslandSessionMeta['agentKind'] {
  if (value === 'claude-code' || value === 'codex' || value === 'pi' || value === 'acp') return value;
  if (value === 'cc') return 'claude-code';
  return undefined;
}

export function noteHostSessionActivity(tracker: { handleEvent(event: Record<string, unknown>): void }, event: Record<string, unknown>): void {
  const request = event.type === 'interaction_request' ? event.request as Record<string, unknown> | undefined : undefined;
  if (request?.kind === 'ghost_grant_confirm') return;
  tracker.handleEvent(request?.kind === 'plugin_setup' && request.terminal === true
    ? { type: 'interaction_dismissed', sessionId: event.sessionId, requestId: request.requestId } : event);
}

export function createHostSessionActivityTracker(ports: HostSessionActivityTrackerPorts) {
  const now = ports.now ?? (() => Date.now());
  const setTimer = ports.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = ports.clearTimer ?? ((timer) => clearTimeout(timer));
  const streamCoalesceMs = Math.max(0, ports.streamCoalesceMs ?? STREAM_PUBLISH_COALESCE_MS);
  const isSessionMuted = ports.isSessionMuted ?? isSessionNotificationsMutedSync;
  const isSessionHidden = ports.isSessionHidden ?? isSessionHiddenSync;
  const isOrcaWorker = ports.isOrcaWorker ?? ((id: string) =>
    isKnownOrcaWorkerSession(id) || isPersistedOrcaWorkerSessionSync(id));
  const state = createAgentIslandState();
  const relay = new SessionActivityRelay(ports.emit, {
    ...(ports.minIntervalMs !== undefined ? { minIntervalMs: ports.minIntervalMs } : {}),
    isOrcaWorker,
    now,
    setTimer,
    clearTimer,
  });
  const metaCache = new Map<string, SessionMetaEntry>();
  const hydratedSessions = new Set<string>();
  const hydratingSessions = new Set<string>();
  const stoppingSessions = new Set<string>();
  const stoppedSessions = new Map<string, number>();
  const archivedSessions = new Set<string>();
  const silentStopPending = new Map<string, AgentEvent>();
  const deferredCompletions = new DeferredSessionCompletions(id => ports.hasPendingQueuedWork?.(id) === true, MAX_SILENT_STOP_PENDING);
  const standaloneInteractionSessions = new Set<string>();
  const pendingAutoResumeErrors = new Map<string, AgentEvent>();
  const silencedRunSessionIds = new Map<string, string>();
  const silencedSessionRunIds = new Map<string, string>();
  const silencedRunHadAttention = new Map<string, boolean>();
  const silencedRunClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionHadAttentionAtRunStart = new Map<string, boolean>();
  const unreadAttentionGenerationBySession = new Map<string, number>();
  const manualUnreadEntries = new Map<string, PersistedManualUnreadEntry>();
  let manualUnreadOpSeq = 0;
  const manualUnreadOpSeqBySession = new Map<string, number>();
  const bumpManualUnreadOpSeq = (sessionId: string): number => {
    const next = ++manualUnreadOpSeq;
    manualUnreadOpSeqBySession.set(sessionId, next);
    return next;
  };
  let hydratedManualUnreadScopeKey: string | null = null;
  let foregroundSummaryKey = '';

  const bumpUnreadAttentionGeneration = (sessionId: string) => {
    unreadAttentionGenerationBySession.set(
      sessionId,
      (unreadAttentionGenerationBySession.get(sessionId) ?? 0) + 1,
    );
  };

  const ensureManualUnreadHydrated = () => {
    const scope = ports.manualUnreadStorageScope?.();
    if (!scope || !scope.userDataDir || !scope.ownerId) return;
    const scopeKey = `${scope.userDataDir}\u0000${scope.ownerId}`;
    if (hydratedManualUnreadScopeKey === scopeKey) return;
    hydratedManualUnreadScopeKey = scopeKey;
    const currentNow = now();
    const loaded = readManualUnreadStore(scope.userDataDir, scope.ownerId, currentNow);
    manualUnreadEntries.clear();
    for (const [sessionId, entry] of loaded) {
      if (archivedSessions.has(sessionId)) continue;
      manualUnreadEntries.set(sessionId, entry);
    }
    hydrateAgentIslandManualUnread(state, manualUnreadEntries.entries(), currentNow);
  };

  const persistManualUnreadStore = () => {
    const scope = ports.manualUnreadStorageScope?.();
    if (!scope || !scope.userDataDir || !scope.ownerId) return;
    try {
      writeManualUnreadStore(scope.userDataDir, scope.ownerId, manualUnreadEntries, now());
    } catch {
    }
  };

  const forgetPersistedManualUnread = (sessionId: string) => {
    ensureManualUnreadHydrated();
    if (!manualUnreadEntries.delete(sessionId)) return;
    persistManualUnreadStore();
  };

  ensureManualUnreadHydrated();
  let foregroundRevision = 0;
  let lastPublishedForegroundRevision = -1;
  let foregroundTimer: ReturnType<typeof setTimeout> | null = null;
  let pruneTimer: ReturnType<typeof setTimeout> | null = null;
  let streamPublishTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const silencedRelayHolds = new SilencedRelayHoldRegistry(
    () => {
      if (!disposed) publishNow();
    },
    { setTimer, clearTimer },
  );

  const hydrateMeta = (sessionId: string): AgentIslandSessionMeta => {
    const cached = metaCache.get(sessionId);
    if (cached) lruSet(metaCache, sessionId, cached, MAX_META_CACHE);
    return {
      sessionId,
      ...(cached?.title ? { title: cached.title } : {}),
      ...(cached?.workingDir ? { workingDir: cached.workingDir } : {}),
      ...(cached?.agentKind ? { agentKind: cached.agentKind } : {}),
    };
  };

  const updateMetaCache = (sessionId: string, patch: Record<string, unknown>) => {
    const prev = metaCache.get(sessionId) ?? {};
    const next: SessionMetaEntry = { ...prev };
    let changed = false;
    if (typeof patch.title === 'string' && patch.title.trim()) {
      next.title = patch.title.trim();
      changed = true;
    }
    if (typeof patch.workingDir === 'string' && patch.workingDir.trim()) {
      next.workingDir = patch.workingDir.trim();
      changed = true;
    }
    const agentKind = normalizeAgentKind(patch.agentKind);
    if (agentKind) {
      next.agentKind = agentKind;
      changed = true;
    }
    if (changed) lruSet(metaCache, sessionId, next, MAX_META_CACHE);
    return changed ? next : null;
  };

  const ensureSessionMetaHydrated = (sessionId: string) => {
    if (disposed || !ports.readSessionMeta) return;
    if (metaCache.get(sessionId)?.title || hydratedSessions.has(sessionId) || hydratingSessions.has(sessionId)) return;
    hydratingSessions.add(sessionId);
    void ports.readSessionMeta(sessionId).then((row) => {
      hydratingSessions.delete(sessionId);
      if (disposed) return;
      lruAdd(hydratedSessions, sessionId, MAX_HYDRATED_SESSIONS);
      if (!row) return;
      const updated = updateMetaCache(sessionId, row as Record<string, unknown>);
      if (updated && state.sessions.has(sessionId)) {
        if (patchAgentIslandMetadata(state, { sessionId, ...updated })) publishNow();
      }
    }).catch(() => {
      hydratingSessions.delete(sessionId);
    });
  };

  const syncDisplaySuppression = () => {
    for (const [sessionId, session] of state.sessions) {
      setAgentIslandSessionDisplaySuppressed(
        state,
        sessionId,
        session.sourceDeviceId === null && (
          isSessionMuted(sessionId)
          || !shouldNotifyAgentIslandForSession(AGENT_ISLAND_DISPLAY_CONFIG, isOrcaWorker(sessionId))
        ),
      );
    }
  };

  const getSessionActivitySnapshots = (currentNow = now()) => {
    ensureManualUnreadHydrated();
    return buildAllSessionActivitySnapshots(state, currentNow).map(toSessionActivity);
  };

  const restoredAwaitingSessionIds = (currentNow = now()): Set<string> => {
    const entries = ports.restoredQuestions?.listLiveEntries(currentNow) ?? [];
    const ids = new Set<string>();
    for (const { sessionId } of entries) {
      if (archivedSessions.has(sessionId) || isSessionHidden(sessionId) || isOrcaWorker(sessionId)) continue;
      ids.add(sessionId);
    }
    return ids;
  };

  const restoredAwaitingTasks = (currentNow = now()): StartupInterruptedTask[] => {
    const tasks: StartupInterruptedTask[] = [];
    for (const sessionId of restoredAwaitingSessionIds(currentNow)) {
      ensureSessionMetaHydrated(sessionId);
      tasks.push({
        sessionId,
        title: metaCache.get(sessionId)?.title ?? '',
        startedAt: 0,
        direct: true,
        interruptions: [[sessionId, 0]],
      });
    }
    return tasks;
  };

  const buildRelayActivityList = (currentNow = now()): AgentIslandSessionActivity[] => {
    const base = silencedRelayHolds.apply(getSessionActivitySnapshots(currentNow));
    const restored = restoredAwaitingSessionIds(currentNow);
    return restored.size && ports.restoredQuestions
      ? ports.restoredQuestions.withRestoredAwaiting(base, restored)
      : base;
  };

  const clearSilencedRunTimer = (runId: string) => {
    const timer = silencedRunClearTimers.get(runId);
    if (!timer) return;
    clearTimer(timer);
    silencedRunClearTimers.delete(runId);
  };

  const clearSilencedScheduleRun = (runId: string) => {
    clearSilencedRunTimer(runId);
    const sessionId = silencedRunSessionIds.get(runId);
    silencedRunSessionIds.delete(runId);
    silencedRunHadAttention.delete(runId);
    if (sessionId && silencedSessionRunIds.get(sessionId) === runId) {
      silencedSessionRunIds.delete(sessionId);
    }
  };

  const clearSilencedRunForSession = (sessionId: string) => {
    const runId = silencedSessionRunIds.get(sessionId);
    if (runId) clearSilencedScheduleRun(runId);
  };

  const clearCompletedSilencedRunForNewActivity = (sessionId: string) => {
    const runId = silencedSessionRunIds.get(sessionId);
    if (!runId || !silencedRunClearTimers.has(runId)) return;
    clearSilencedScheduleRun(runId);
  };

  const scheduleSilencedRunClear = (runId: string, delayMs: number) => {
    if (!silencedRunSessionIds.has(runId) || silencedRunClearTimers.has(runId)) return;
    const timer = setTimer(() => {
      silencedRunClearTimers.delete(runId);
      clearSilencedScheduleRun(runId);
    }, Math.max(0, delayMs));
    timer.unref?.();
    silencedRunClearTimers.set(runId, timer);
  };

  const markSilencedScheduleRun = (runId: string, sessionId: string, hadAttentionOverride?: boolean) => {
    if (!runId || !sessionId) return;
    const previousRunId = silencedSessionRunIds.get(sessionId);
    if (previousRunId && previousRunId !== runId) {
      clearSilencedScheduleRun(previousRunId);
    }
    clearSilencedRunTimer(runId);
    silencedRunSessionIds.set(runId, sessionId);
    silencedSessionRunIds.set(sessionId, runId);
    silencedRunHadAttention.set(
      runId,
      hadAttentionOverride !== undefined ? hadAttentionOverride : hasAgentIslandSessionAttention(state, sessionId),
    );
  };

  const hadAttentionBeforeSilencedCompletion = (sessionId: string): boolean => {
    const runId = silencedSessionRunIds.get(sessionId);
    if (runId) return silencedRunHadAttention.get(runId) === true;
    return sessionHadAttentionAtRunStart.get(sessionId) === true;
  };

  const isCompletionEventSilenced = (sessionId: string, event: AgentEvent): boolean => {
    if (event.type !== 'done' || isTurnContinuationBoundaryEvent(event)) return false;
    return event.agentMeta?.botTaskCoordination === true
      || event.agentMeta?.botPrivateReply === true
      || event.agentMeta?.botGroupLane === true
      || event.turnOrigin?.surface === 'im'
      || silencedSessionRunIds.has(sessionId)
      || isEventMarkedSilentCompletion(event);
  };

  const getInflightSilencedRunId = (sessionId: string, event?: AgentEvent): string | null => {
    const tracked = silencedSessionRunIds.get(sessionId);
    if (tracked && !silencedRunClearTimers.has(tracked)) return tracked;
    if (event && isSilencedSchedulerTurn(event.turnOrigin) && event.turnOrigin?.kind === 'scheduler' && event.turnOrigin.runId) {
      return event.turnOrigin.runId;
    }
    if (event?.agentMeta?.quietArchivePending === true) {
      return `silent-turn:${sessionId}`;
    }
    return null;
  };

  const findRunningActivitySnapshot = (sessionId: string): AgentIslandSessionActivity | null => {
    const snapshot = buildAllSessionActivitySnapshots(state).find((item) => item.sessionId === sessionId);
    if (!snapshot || snapshot.phase !== 'running') return null;
    return toSessionActivity(snapshot);
  };

  const clearAllSilencedRuns = () => {
    for (const runId of [...silencedRunClearTimers.keys()]) {
      clearSilencedRunTimer(runId);
    }
    silencedRunSessionIds.clear();
    silencedSessionRunIds.clear();
    silencedRunHadAttention.clear();
    sessionHadAttentionAtRunStart.clear();
    silencedRelayHolds.clear();
  };

  const clearPruneTimer = () => {
    if (!pruneTimer) return;
    clearTimer(pruneTimer);
    pruneTimer = null;
  };

  const clearStreamPublishTimer = () => {
    if (!streamPublishTimer) return;
    clearTimer(streamPublishTimer);
    streamPublishTimer = null;
  };

  const schedulePruneTimer = () => {
    clearPruneTimer();
    if (disposed) return;
    const currentNow = now();
    const nextAt = getNextAgentIslandTimerAt(state, currentNow);
    if (nextAt === null) return;
    const delay = Math.min(Math.max(10, nextAt - currentNow), MAX_TIMER_DELAY_MS);
    pruneTimer = setTimer(() => {
      pruneTimer = null;
      if (disposed) return;
      pruneAgentIslandSessions(state, now());
      publishNow();
    }, delay);
    pruneTimer.unref?.();
  };

  const scheduleForegroundPublish = () => {
    if (disposed || !ports.onForegroundActivityChanged || foregroundTimer) return;
    foregroundTimer = setTimer(() => {
      foregroundTimer = null;
      if (disposed) return;
      ports.onForegroundActivityChanged?.();
    }, 80);
    foregroundTimer.unref?.();
  };

  const publishStateNow = () => {
    clearStreamPublishTimer();
    syncDisplaySuppression();
    relay.publish(buildRelayActivityList());
    scheduleForegroundPublish();
    schedulePruneTimer();
  };

  const publishNow = () => {
    if (disposed) return;
    publishStateNow();
    if (resumeAgentIslandBackgroundWork(state, now())) publishStateNow();
  };

  const scheduleCoalescedPublish = () => {
    if (disposed) return;
    if (streamCoalesceMs === 0) {
      publishNow();
      return;
    }
    if (streamPublishTimer) return;
    streamPublishTimer = setTimer(() => {
      streamPublishTimer = null;
      if (disposed) return;
      publishNow();
    }, streamCoalesceMs);
    streamPublishTimer.unref?.();
  };

  const handleStopped = (sessionId: string) => {
    stoppingSessions.delete(sessionId);
    silentStopPending.delete(sessionId);
    deferredCompletions.delete(sessionId);
    standaloneInteractionSessions.delete(sessionId);
    pendingAutoResumeErrors.delete(sessionId);
    const hadHold = silencedRelayHolds.release(sessionId);
    clearSilencedRunForSession(sessionId);
    sessionHadAttentionAtRunStart.delete(sessionId);
    lruSet(stoppedSessions, sessionId, now(), MAX_STOPPED_SESSIONS);
    if (state.sessions.has(sessionId) || hadHold) {
      closeAgentIslandSessionPreservingUnread(state, sessionId, now());
      publishNow();
    }
  };

  const applyCompletion = (sessionId: string, doneEvent: AgentEvent, forceSuppressAttention = false) => {
    const isWorker = isOrcaWorker(sessionId);
    const completionSilenced = forceSuppressAttention || isCompletionEventSilenced(sessionId, doneEvent);
    const suppressCompletionAttention = isWorker || completionSilenced;
    const preserveCompletionAttention = !isWorker && completionSilenced
      && doneEvent.agentMeta?.botGroupLane !== true
      && (
        doneEvent.turnOrigin?.surface === 'im'
          ? hasAgentIslandSessionAttention(state, sessionId)
          : hadAttentionBeforeSilencedCompletion(sessionId)
      );
    const inflightSilencedRunId = completionSilenced && !preserveCompletionAttention
      ? getInflightSilencedRunId(sessionId, doneEvent)
      : null;
    const preDoneRunningActivity = inflightSilencedRunId ? findRunningActivitySnapshot(sessionId) : null;
    if (inflightSilencedRunId && preDoneRunningActivity) {
      silencedRelayHolds.hold(sessionId, inflightSilencedRunId, preDoneRunningActivity);
    }
    const changed = applyAgentIslandEvent(state, hydrateMeta(sessionId), doneEvent, now(), {
      suppressCompletionAttention,
      preserveCompletionAttention,
      retainQuietCompletion: isWorker && !completionSilenced,
    });
    if (changed) {
      if (!preserveCompletionAttention) forgetPersistedManualUnread(sessionId);
      if (state.remoteUnreadTerminals.has(sessionId)) bumpUnreadAttentionGeneration(sessionId);
      ensureSessionMetaHydrated(sessionId);
      publishNow();
    }
  };

  const applySettledCompletion = (sessionId: string, doneEvent: AgentEvent) => {
    if (!isCompletionEventSilenced(sessionId, doneEvent) && deferredCompletions.deferIfPending(sessionId, doneEvent)) {
      return;
    }
    deferredCompletions.delete(sessionId);
    applyCompletion(sessionId, doneEvent);
  };

  const buildActivityMap = (): Map<string, HostSessionActivitySummary> => {
    const map = new Map<string, HostSessionActivitySummary>();
    if (disposed) return map;
    ensureManualUnreadHydrated();
    const currentNow = now();
    pruneAgentIslandSessions(state, currentNow);
    const restored = restoredAwaitingSessionIds(currentNow);
    for (const snapshot of buildAllSessionActivitySnapshots(state, currentNow)) {
      if (ports.restoredQuestions?.showsRestoredAwaiting(snapshot.sessionId, snapshot.phase, restored)) {
        map.set(snapshot.sessionId, { phase: 'needs-interaction', attention: true });
        continue;
      }
      map.set(snapshot.sessionId, {
        phase: snapshot.phase,
        attention: snapshot.attention,
        ...(snapshot.completionToken ? { completionToken: snapshot.completionToken } : {}),
        currentActionSummary: safeSessionActionSummary(snapshot),
        ...(snapshot.phase === 'error' && snapshot.attention && snapshot.errorOccurredAt !== undefined
          ? { lastActivityAtMs: snapshot.errorOccurredAt } : {}),
      });
    }
    return map;
  };

  const buildPublishableActivityMap = (): Map<string, PublishableHostSessionActivitySummary> => {
    const map = new Map<string, PublishableHostSessionActivitySummary>();
    if (disposed) return map;
    ensureManualUnreadHydrated();
    const currentNow = now();
    pruneAgentIslandSessions(state, currentNow);
    for (const activity of buildRelayActivityList(currentNow)) {
      if (!activity.sessionId || archivedSessions.has(activity.sessionId) || isSessionHidden(activity.sessionId)) continue;
      const worker = isOrcaWorker(activity.sessionId);
      const publishable = worker
        ? (activity.phase === 'running' || activity.phase === 'needs-interaction')
        : (activity.phase === 'running' || activity.phase === 'needs-interaction' || activity.attention === true);
      if (!publishable) continue;
      const manualUnread = activity.phase === 'completed' && isAgentIslandManualUnread(state, activity.sessionId);
      const summary = !worker && !manualUnread && typeof activity.currentActionSummary === 'string'
        ? activity.currentActionSummary.trim()
        : '';
      const agentKind = state.sessions.get(activity.sessionId)?.agentKind ?? metaCache.get(activity.sessionId)?.agentKind;
      map.set(activity.sessionId, {
        phase: activity.phase,
        attention: worker ? false : activity.attention,
        ...(!worker && activity.completionToken ? { completionToken: activity.completionToken } : {}),
        ...(summary ? { currentActionSummary: summary } : {}),
        ...(activity.phase === 'error' && !worker && activity.attention && activity.errorOccurredAtMs !== undefined
          ? { lastActivityAtMs: activity.errorOccurredAtMs } : {}),
        ...(agentKind ? { agentKind } : {}),
      });
    }
    return map;
  };

  return {
    handleEvent(event: Record<string, unknown>): void {
      if (disposed) return;

      if (event.type === 'schedule_event' && event.event && typeof event.event === 'object') {
        const scheduleEvent = event.event as SchedulerEvent;
        if (scheduleEvent.type === 'session-bound' && scheduleEvent.sessionId) {
          if (!state.sessions.get(scheduleEvent.sessionId)?.running) {
            lruSet(
              sessionHadAttentionAtRunStart,
              scheduleEvent.sessionId,
              hasAgentIslandSessionAttention(state, scheduleEvent.sessionId),
              MAX_META_CACHE,
            );
          }
          return;
        }
        if (scheduleEvent.type === 'silenced' && scheduleEvent.sessionId) {
          markSilencedScheduleRun(scheduleEvent.runId, scheduleEvent.sessionId);
          return;
        }
        if (scheduleEvent.type === 'notified') {
          const released = silencedRelayHolds.releaseByRun(scheduleEvent.runId, scheduleEvent.sessionId);
          clearSilencedScheduleRun(scheduleEvent.runId);
          if (released) publishNow();
          return;
        }
        if (scheduleEvent.type === 'completed' && scheduleEvent.silenced) {
          const sid = scheduleEvent.sessionId;
          const released = silencedRelayHolds.releaseByRun(scheduleEvent.runId, sid);
          const hadPreviousAttention = sid && !isOrcaWorker(sid) ? hadAttentionBeforeSilencedCompletion(sid) : false;
          if (sid) markSilencedScheduleRun(scheduleEvent.runId, sid, hadPreviousAttention);
          const changed = sid
            ? completeAgentIslandSessionWithoutAttention(state, sid, now(), {
              preserveAttention: hadPreviousAttention,
            })
            : false;
          if (sid) {
            sessionHadAttentionAtRunStart.delete(sid);
            deferredCompletions.suppressAttention(sid);
          }
          scheduleSilencedRunClear(scheduleEvent.runId, SILENCED_COMPLETION_CLEAR_MS);
          if (changed || released) publishNow();
          return;
        }
        if (
          scheduleEvent.type === 'completed'
          || scheduleEvent.type === 'failed'
          || scheduleEvent.type === 'deferred'
          || scheduleEvent.type === 'skipped'
        ) {
          const sid = ('sessionId' in scheduleEvent ? scheduleEvent.sessionId : undefined)
            ?? silencedRunSessionIds.get(scheduleEvent.runId);
          const released = silencedRelayHolds.releaseByRun(scheduleEvent.runId, sid);
          clearSilencedScheduleRun(scheduleEvent.runId);
          if (sid) sessionHadAttentionAtRunStart.delete(sid);
          if (released) publishNow();
          return;
        }
        return;
      }

      const id = typeof event.sessionId === 'string' && event.sessionId ? event.sessionId : null;
      if (!id) return;
      const isSessionChange = event.type === 'session_created' || event.type === 'session_changed';
      if (!isSessionChange && archivedSessions.has(id)) return;
      if (!isSessionChange && isSessionHidden(id)) {
        if (state.sessions.has(id)) handleStopped(id);
        return;
      }

      if (event.type === 'turn_stop_requested') {
        lruAdd(stoppingSessions, id, MAX_STOPPED_SESSIONS);
        return;
      }

      if (event.type === 'turn_stop_failed') {
        stoppingSessions.delete(id);
        return;
      }

      if (event.type === 'turn_stopped') {
        handleStopped(id);
        return;
      }

      if (event.type === 'queue_emptied') {
        const deferred = deferredCompletions.takeIfReady(id);
        if (deferred && !stoppedSessions.has(id) && !stoppingSessions.has(id)) {
          applyCompletion(id, deferred.event, deferred.suppressAttention);
        }
        return;
      }

      if (event.type === 'auto_resume_error_surfaced') {
        const held = pendingAutoResumeErrors.get(id);
        pendingAutoResumeErrors.delete(id);
        stoppingSessions.delete(id);
        stoppedSessions.delete(id);
        silentStopPending.delete(id);
        deferredCompletions.delete(id);
        standaloneInteractionSessions.delete(id);
        const releasedHold = silencedRelayHolds.release(id);
        const detail = event.detail && typeof event.detail === 'object' ? event.detail as Record<string, unknown> : null;
        const errorEvent = held ?? ({
          type: 'error',
          data: { ...(detail ?? {}), message: typeof detail?.message === 'string' ? detail.message : 'Turn failed', isTerminal: true },
        } as AgentEvent);
        if (applyAgentIslandEvent(state, hydrateMeta(id), errorEvent, now())) {
          ensureSessionMetaHydrated(id);
          publishNow();
        } else if (releasedHold) {
          publishNow();
        }
        return;
      }

      if (event.type === 'interaction_request' && event.request && typeof event.request === 'object') {
        const existing = state.sessions.get(id);
        const wasTurnRunning = existing?.running === true && !standaloneInteractionSessions.has(id);
        if (!wasTurnRunning) {
          lruAdd(standaloneInteractionSessions, id, MAX_STOPPED_SESSIONS);
        }
        stoppedSessions.delete(id);
        silentStopPending.delete(id);
        deferredCompletions.delete(id);
        silencedRelayHolds.release(id);
        applyAgentIslandInteractionRequest(state, hydrateMeta(id), event.request as AgentIslandInteractionRequest, now());
        ensureSessionMetaHydrated(id);
        publishNow();
        return;
      }

      if (event.type === 'interaction_dismissed' && typeof event.requestId === 'string') {
        const session = state.sessions.get(id);
        const hadPending = session?.pendingInteractionIds.has(event.requestId) === true;
        applyAgentIslandInteractionDismissed(state, id, event.requestId, now());
        const remaining = state.sessions.get(id)?.pendingInteractionIds.size ?? 0;
        if (standaloneInteractionSessions.has(id) && remaining === 0) {
          standaloneInteractionSessions.delete(id);
          if (state.sessions.has(id)) {
            if (isOrcaWorker(id)) {
              completeAgentIslandSessionWithoutAttention(state, id, now(), {
                preserveAttention: false,
                retainQuietCompletion: true,
              });
            } else {
              closeAgentIslandSessionPreservingUnread(state, id, now());
            }
            publishNow();
            return;
          }
        }
        if (hadPending) publishNow();
        return;
      }

      if (event.type === 'input_receipt') {
        if (event.status === 'interrupted') {
          if (event.autoResumeErrorSurfaced === true) return;
          handleStopped(id);
          return;
        }
        if (event.status === 'recorded') {
          const heldDone = silentStopPending.get(id);
          if (heldDone) {
            silentStopPending.delete(id);
            if (!stoppedSessions.has(id) && !stoppingSessions.has(id)) {
              applySettledCompletion(id, heldDone);
            }
          }
          return;
        }
        return;
      }

      if (event.type === 'session_background_work') {
        const active = event.active === true;
        const turnStarting = event.turnStarting === true;
        if (setAgentIslandSessionBackgroundWork(state, hydrateMeta(id), active, now(), { turnStarting })) {
          ensureSessionMetaHydrated(id);
          publishNow();
        }
        return;
      }

      if (isSessionChange) {
        const session = event.session && typeof event.session === 'object' ? event.session as Record<string, unknown> : null;
        const patch = event.patch && typeof event.patch === 'object' ? event.patch as Record<string, unknown> : null;
        const status = typeof patch?.status === 'string' ? patch.status : typeof event.status === 'string' ? event.status : null;
        const created = (event.type === 'session_created' || event.action === 'create') && event.includeArchived !== true;
        const removed = event.action === 'delete' || event.action === 'discard_provisional' || status === 'deleted' || status === 'archived';
        if (removed) {
          lruAdd(archivedSessions, id, MAX_META_CACHE);
          stoppingSessions.delete(id);
          stoppedSessions.delete(id);
          silentStopPending.delete(id);
          deferredCompletions.delete(id);
          standaloneInteractionSessions.delete(id);
          pendingAutoResumeErrors.delete(id);
          metaCache.delete(id);
          hydratedSessions.delete(id);
          const hadHold = silencedRelayHolds.release(id);
          clearSilencedRunForSession(id);
          sessionHadAttentionAtRunStart.delete(id);
          const hadState = state.sessions.has(id) || state.remoteUnreadTerminals.has(id);
          unreadAttentionGenerationBySession.delete(id);
          bumpManualUnreadOpSeq(id);
          forgetPersistedManualUnread(id);
          removeAgentIslandSession(state, id);
          relay.ensureSessionTerminalClear(id, { sessionRemoved: true });
          if (hadState || hadHold) publishNow();
          return;
        }
        if (status === 'active' || created) {
          archivedSessions.delete(id);
        }
        const source = session ?? patch;
        if (source) {
          if (typeof source.notificationsMuted === 'boolean') {
            noteSessionNotificationsMuted(id, source.notificationsMuted);
          }
          const updated = updateMetaCache(id, source);
          if (state.sessions.has(id)) {
            const metaChanged = updated ? patchAgentIslandMetadata(state, { sessionId: id, ...updated }) : false;
            if (metaChanged || typeof source.notificationsMuted === 'boolean') publishNow();
          }
        }
        if (created) {
          const inflightRunId = getInflightSilencedRunId(id);
          if (inflightRunId && !state.sessions.get(id)?.running && !silencedRelayHolds.has(id)) {
            silencedRelayHolds.hold(
              id,
              inflightRunId,
              createSilencedHoldRunningActivity(id, now(), metaCache.get(id)?.title ?? ''),
            );
            publishNow();
          }
        }
        return;
      }

      const agentEvent = event.event && typeof event.event === 'object' ? event.event as AgentEvent : null;
      if (!agentEvent) return;

      if (agentEvent.turnScope === 'background' && (agentEvent.type === 'done' || isTerminalErrorEvent(agentEvent))) {
        return;
      }

      if (event.autoResumePending && agentEvent.type === 'error') {
        lruSet(pendingAutoResumeErrors, id, agentEvent, MAX_SILENT_STOP_PENDING);
        return;
      }

      if (isCancelledTerminalEvent(agentEvent)) {
        handleStopped(id);
        return;
      }

      if (stoppingSessions.has(id)) {
        if (isRunningStatusEvent(agentEvent) || agentEvent.type === 'tool_use') {
          stoppingSessions.delete(id);
        } else {
          return;
        }
      }

      if (stoppedSessions.has(id)) {
        if (isRunningStatusEvent(agentEvent) || agentEvent.type === 'tool_use') {
          stoppedSessions.delete(id);
        } else {
          if (agentEvent.type === 'done' || isTerminalErrorEvent(agentEvent)) {
            stoppedSessions.delete(id);
          }
          return;
        }
      }

      let releasedHold = false;
      if (isRunningStatusEvent(agentEvent) || agentEvent.type === 'tool_use') {
        clearCompletedSilencedRunForNewActivity(id);
        if (!state.sessions.get(id)?.running) {
          lruSet(
            sessionHadAttentionAtRunStart,
            id,
            hasAgentIslandSessionAttention(state, id),
            MAX_META_CACHE,
          );
        }
        releasedHold = silencedRelayHolds.release(id);
        standaloneInteractionSessions.delete(id);
        silentStopPending.delete(id);
        deferredCompletions.delete(id);
        pendingAutoResumeErrors.delete(id);
      }

      if (event.silentStopPending === true && agentEvent.type === 'done') {
        lruSet(silentStopPending, id, agentEvent, MAX_SILENT_STOP_PENDING);
        return;
      }

      if (isTerminalErrorEvent(agentEvent)) {
        releasedHold = silencedRelayHolds.release(id) || releasedHold;
        silentStopPending.delete(id);
        deferredCompletions.delete(id);
        standaloneInteractionSessions.delete(id);
      }

      if (isStatusDoneEvent(agentEvent)) {
        return;
      }

      if (agentEvent.type === 'done' && !isTurnContinuationBoundaryEvent(agentEvent)) {
        silentStopPending.delete(id);
        standaloneInteractionSessions.delete(id);
        pendingAutoResumeErrors.delete(id);
        applySettledCompletion(id, agentEvent);
        return;
      }

      const prevPhase = state.sessions.get(id)?.phase;
      const prevAttention = state.sessions.get(id)?.unread ?? false;
      if (!applyAgentIslandEvent(state, hydrateMeta(id), agentEvent, now())) {
        if (releasedHold) publishNow();
        return;
      }
      ensureSessionMetaHydrated(id);

      const nextSession = state.sessions.get(id);
      if (nextSession?.running || nextSession?.phase === 'error') {
        forgetPersistedManualUnread(id);
      }
      if (state.remoteUnreadTerminals.has(id)) bumpUnreadAttentionGeneration(id);
      const urgent = prevPhase !== nextSession?.phase
        || prevAttention !== (nextSession?.unread ?? false)
        || isTerminalErrorEvent(agentEvent)
        || isRunningStatusEvent(agentEvent);
      if (urgent) publishNow();
      else scheduleCoalescedPublish();
    },

    async acknowledgeRead(
      sessionId: string,
      intent: 'explicit' | 'passive' = 'passive',
      expectedCompletionToken?: string,
      options?: { allowUnversionedManualUnread?: boolean; fromRemote?: boolean },
    ): Promise<void> {
      if (disposed || !sessionId) return;
      ensureManualUnreadHydrated();
      const ack = acknowledgeAgentIslandSessionRead(state, sessionId, now(), {
        source: intent,
        expectedCompletionToken,
        allowUnversionedManualUnread: options?.allowUnversionedManualUnread,
      });
      if (ack === 'stale-token' || ack === 'error-immune') return;
      const isVersionedOrRemoteReceipt =
        options?.fromRemote === true ||
        options?.allowUnversionedManualUnread !== true ||
        expectedCompletionToken !== undefined;
      if (!isVersionedOrRemoteReceipt) {
        bumpManualUnreadOpSeq(sessionId);
      }
      if (ack === 'not-found') {
        const generation = unreadAttentionGenerationBySession.get(sessionId) ?? 0;
        if (ports.sessionExists) {
          const exists = await ports.sessionExists(sessionId).catch(() => false);
          if (!exists || disposed) return;
        }
        if ((unreadAttentionGenerationBySession.get(sessionId) ?? 0) !== generation) return;
        if (state.sessions.has(sessionId) || state.remoteUnreadTerminals.has(sessionId)) return;
        forgetPersistedManualUnread(sessionId);
        relay.ensureSessionTerminalClear(sessionId);
        return;
      }
      forgetPersistedManualUnread(sessionId);
      unreadAttentionGenerationBySession.delete(sessionId);
      if (sessionHadAttentionAtRunStart.has(sessionId)) {
        sessionHadAttentionAtRunStart.set(sessionId, false);
      }
      const silencedRunId = silencedSessionRunIds.get(sessionId);
      if (silencedRunId) {
        silencedRunHadAttention.set(silencedRunId, false);
      }
      relay.ensureSessionTerminalClear(sessionId);
      if (ack === 'cleared') publishNow();
    },

    async markManualUnread(sessionId: string): Promise<MarkSessionUnreadResult> {
      if (disposed || !sessionId || archivedSessions.has(sessionId)) return { marked: false };
      ensureManualUnreadHydrated();
      const opSeq = bumpManualUnreadOpSeq(sessionId);
      if (ports.readSessionForManualUnread) {
        const row = await ports.readSessionForManualUnread(sessionId).catch(() => null);
        if (disposed || archivedSessions.has(sessionId) || manualUnreadOpSeqBySession.get(sessionId) !== opSeq) {
          return { marked: false };
        }
        if (row) {
          if (
            (row.status && row.status !== 'active') ||
            row.archivedAt != null ||
            row.source === 'plugin-page'
          ) {
            return { marked: false };
          }
        } else if (!state.sessions.has(sessionId)) {
          return { marked: false };
        }
      } else if (ports.sessionExists && !state.sessions.has(sessionId)) {
        const exists = await ports.sessionExists(sessionId).catch(() => false);
        if (!exists || disposed || archivedSessions.has(sessionId) || manualUnreadOpSeqBySession.get(sessionId) !== opSeq) {
          return { marked: false };
        }
      }
      const currentNow = now();
      const result = markAgentIslandSessionManualUnread(state, sessionId, currentNow);
      if (!result.marked || !result.completionToken) return { marked: false };
      bumpUnreadAttentionGeneration(sessionId);
      manualUnreadEntries.set(sessionId, {
        markedAt: currentNow,
        completionToken: result.completionToken,
      });
      persistManualUnreadStore();
      publishNow();
      return result;
    },

    listManualUnreadSessionIds(): string[] {
      if (disposed) return [];
      ensureManualUnreadHydrated();
      const result: string[] = [];
      for (const sessionId of manualUnreadEntries.keys()) {
        const live = state.sessions.get(sessionId);
        if (live && live.sourceDeviceId === null) {
          if (live.phase === 'completed' && live.unread) result.push(sessionId);
          continue;
        }
        if (state.remoteUnreadTerminals.get(sessionId)?.phase === 'completed') {
          result.push(sessionId);
        }
      }
      return result;
    },

    replay(emitFn: (payload: SessionActivityPayload) => void, sessionId?: string): void {
      if (disposed) return;
      ensureManualUnreadHydrated();
      syncDisplaySuppression();
      relay.replay(buildRelayActivityList(), emitFn, sessionId);
    },

    getSessionActivitySnapshots,

    isInboxTurnSilenced(sessionId: string): boolean {
      return !disposed && (silencedRelayHolds.has(sessionId) || getInflightSilencedRunId(sessionId) !== null);
    },

    getSessionActivity(sessionId: string): HostSessionActivitySummary | null {
      if (disposed || !sessionId) return null;
      return buildActivityMap().get(sessionId) ?? null;
    },

    getSessionActivityMap(ids?: Iterable<string>): Map<string, HostSessionActivitySummary> {
      ensureManualUnreadHydrated();
      if (!ids) return buildActivityMap();
      const currentNow = now();
      const flags = readSessionActivityFlags(state, ids, currentNow);
      const restored = restoredAwaitingSessionIds(currentNow);
      if (restored.size && ports.restoredQuestions) {
        for (const id of ids) {
          const existing = flags.get(id);
          if (ports.restoredQuestions.showsRestoredAwaiting(id, existing?.phase, restored)) {
            flags.set(id, { phase: 'needs-interaction', attention: true });
          }
        }
      }
      return flags;
    },

    getPublishableActivityMap(): Map<string, PublishableHostSessionActivitySummary> {
      return buildPublishableActivityMap();
    },

    onRestoredQuestionsChanged(sessionId: string, details: { cleared: boolean }): void {
      if (disposed) return;
      if (details.cleared) {
        const session = state.sessions.get(sessionId);
        if (session?.phase === 'completed') session.completionNotification = 'silent';
        ensureManualUnreadHydrated();
        syncDisplaySuppression();
        relay.replay(buildRelayActivityList(), undefined, sessionId);
      }
      publishNow();
    },

    releaseSilentTurnHold(sessionId: string): void {
      if (disposed || !sessionId) return;
      if (silencedRelayHolds.release(sessionId)) {
        publishNow();
      }
    },

    getForegroundTaskActivity(onlyIfChanged = false): ForegroundHostTaskActivity | null {
      const currentNow = now();
      pruneAgentIslandSessions(state, currentNow);
      syncDisplaySuppression();
      const awaitingAnswer = restoredAwaitingTasks(currentNow);
      const summary = projectHostTaskActivity(
        buildLocalAgentIslandTaskOverview(state, currentNow),
        awaitingAnswer.length ? { awaitingAnswer } : undefined,
      );
      const key = JSON.stringify(summary);
      if (key !== foregroundSummaryKey) {
        foregroundSummaryKey = key;
        foregroundRevision++;
      }
      if (onlyIfChanged) {
        if (foregroundRevision === lastPublishedForegroundRevision) return null;
        lastPublishedForegroundRevision = foregroundRevision;
      }
      return { ...summary, revision: foregroundRevision };
    },

    reset(): void {
      if (foregroundTimer) {
        clearTimer(foregroundTimer);
        foregroundTimer = null;
      }
      clearPruneTimer();
      clearStreamPublishTimer();
      clearAllSilencedRuns();
      stoppingSessions.clear();
      stoppedSessions.clear();
      archivedSessions.clear();
      unreadAttentionGenerationBySession.clear();
      manualUnreadEntries.clear();
      hydratedManualUnreadScopeKey = null;
      silentStopPending.clear();
      deferredCompletions.clear();
      standaloneInteractionSessions.clear();
      pendingAutoResumeErrors.clear();
      metaCache.clear();
      hydratedSessions.clear();
      hydratingSessions.clear();
      relay.reset();
      resetAgentIslandState(state);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (foregroundTimer) {
        clearTimer(foregroundTimer);
        foregroundTimer = null;
      }
      clearPruneTimer();
      clearStreamPublishTimer();
      clearAllSilencedRuns();
      stoppingSessions.clear();
      stoppedSessions.clear();
      archivedSessions.clear();
      unreadAttentionGenerationBySession.clear();
      manualUnreadEntries.clear();
      hydratedManualUnreadScopeKey = null;
      silentStopPending.clear();
      deferredCompletions.clear();
      standaloneInteractionSessions.clear();
      pendingAutoResumeErrors.clear();
      metaCache.clear();
      hydratedSessions.clear();
      hydratingSessions.clear();
      relay.dispose();
      resetAgentIslandState(state);
    },
  };
}
