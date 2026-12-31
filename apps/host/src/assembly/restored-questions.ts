import type { Session } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  collectPendingAsyncQuestions,
  takeUnreadHandoff,
  writeCompletedUnreadHandoff,
  type AwaitingQuestionCard,
} from '../../../desktop/src/main/agent-island/completedUnreadHandoff.js';
import { setRestoredQuestionAcceptedInputSink } from '../../../desktop/src/main/agent-island/restoredQuestionEvents.js';
import {
  createRestoredQuestionsController,
  type RestoredQuestionBatch,
  type RestoredQuestionLiveEntry,
  type RestoredQuestionProjection,
} from '../../../desktop/src/main/agent-island/restoredQuestionsCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { verifyRestoredAsyncQuestions } from '../../../desktop/src/main/localDb/restoredAsyncQuestions.js';
import {
  isPersistedOrcaWorkerSessionSync,
  isSessionHiddenSync,
} from '../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import {
  DEFAULT_CODEX_IDLE_RELEASE_MINUTES,
  resolveAsyncQuestionIdleReleaseMinutes,
} from '../../../desktop/src/main/maker-ipc/claudeIdleReleaseWatcher.js';
import { isKnownOrcaWorkerSession } from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import {
  AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL,
  type AgentIslandSessionActivity,
} from '../../../desktop/src/shared/agentIsland.js';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import type {
  HostSessionActivitySummary,
  PublishableHostSessionActivitySummary,
} from '../agent/session-status-activity.js';

type QuestionSession = Pick<
  Session,
  'id' | 'agentKind' | 'remoteHostId' | 'agentDeviceId' | 'getStatus' | 'manageAsyncUserQuestions'
>;

export interface HostRestoredQuestionsDeps {
  getMaker: () => { listActiveSessions(): readonly QuestionSession[] } | null | undefined;
  pendingAsyncQuestionPersistId: (sessionId: string, requestId: string) => string | undefined;
  hasQueuedFollowUp?: (sessionId: string, requestId: string) => boolean;
  readClaudeIdleMinutes: () => number;
  readOwnerStamp: () => HostIpcOwnerStamp;
  isBoundaryPending: () => boolean;
  isProfileWriteBlocked: () => boolean;
  publish: (event: Record<string, unknown>) => void;
  onProjectionChanged: (sessionId: string) => void;
  onActivityChanged: (sessionId: string, details: { cleared: boolean }) => void;
  isOrcaWorker?: (sessionId: string) => boolean;
  isSessionHidden?: (sessionId: string) => boolean;
  verify?: (sessionId: string, cards: readonly AwaitingQuestionCard[]) => Promise<AwaitingQuestionCard[]>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  logWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

const MAX_TRACKED_SESSIONS = 512;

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

export interface HostRestoredQuestionsHandle {
  hydrateForOwner(userDataDir: string, ownerId: string): void;
  handOffOnShutdown(): void;
  handleEvent(event: Record<string, unknown>): void;
  listAwaiting(): string[];
  listCards(sessionId: string, options?: unknown): Promise<RestoredQuestionBatch | null>;
  refresh(sessionId: string): Promise<void>;
  dismiss(sessionId: string, batch: string): boolean;
  forgetSession(sessionId: string): void;
  noteUserInput(sessionId: string, clientId: string): void;
  noteInputAccepted(sessionId: string, clientId: string): void;
  noteAcceptedUserInput(sessionId: string): void;
  claimFollowUp(
    sessionId: string,
    clientId: string,
    isQueued: (clientId: string) => boolean,
    fromRestoredBar?: boolean,
    hasQueuedFollowUp?: (requestId: string, excludeClientId: string) => boolean,
  ): void;
  settleFollowUp(sessionId: string, clientId: string, isQueued: (clientId: string) => boolean): void;
  releaseFollowUp(sessionId: string, clientId: string): void;
  projection(sessionId: string): RestoredQuestionProjection;
  listLiveEntries(currentNow?: number): RestoredQuestionLiveEntry[];
  showsRestoredAwaiting(sessionId: string, phase: unknown, restored: ReadonlySet<string>): boolean;
  withRestoredAwaiting(
    list: readonly AgentIslandSessionActivity[],
    restored: ReadonlySet<string>,
  ): AgentIslandSessionActivity[];
  mergeActivityMap(base?: Map<string, HostSessionActivitySummary>): Map<string, HostSessionActivitySummary>;
  mergePublishableActivityMap(
    base?: Map<string, PublishableHostSessionActivitySummary>,
  ): Map<string, PublishableHostSessionActivitySummary>;
  reset(): void;
  dispose(): void;
}

export function createHostRestoredQuestions(deps: HostRestoredQuestionsDeps): HostRestoredQuestionsHandle {
  const now = deps.now ?? (() => Date.now());
  const isOrcaWorker = deps.isOrcaWorker ?? ((id: string) =>
    isKnownOrcaWorkerSession(id) || isPersistedOrcaWorkerSessionSync(id));
  const isSessionHidden = deps.isSessionHidden ?? isSessionHiddenSync;
  const archivedSessions = new Set<string>();
  const sessionActivity = new Map<string, { running: boolean; lastActivityAt: number }>();
  let hydratedScope: { userDataDir: string; ownerId: string } | null = null;
  let releaseAcceptedInputSink: (() => void) | null = null;

  const verify = deps.verify ?? (async (sessionId: string, cards: readonly AwaitingQuestionCard[]) => {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) throw new Error('DB client not ready');
    const valid = await verifyRestoredAsyncQuestions(sessionId, cards);
    if (getCurrentDbClientSnapshot() !== owner) return [];
    return valid;
  });

  const controller = createRestoredQuestionsController({
    isArchived: (sessionId) => archivedSessions.has(sessionId),
    isOrcaWorker,
    verify,
    now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    logWarn: deps.logWarn,
    onChanged: (sessionId, details) => {
      try {
        deps.onActivityChanged(sessionId, details);
      } catch (error) {
        deps.logWarn?.('host restored question activity update failed', { sessionId, error: String(error) });
      }
      try {
        deps.onProjectionChanged(sessionId);
      } catch (error) {
        deps.logWarn?.('host restored question projection update failed', { sessionId, error: String(error) });
      }
      if (!deps.isBoundaryPending()) {
        deps.publish({
          type: 'plugin_push',
          channel: AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL,
          payload: null,
          ownerStamp: deps.readOwnerStamp(),
        });
      }
    },
  });

  const touchActivity = (sessionId: string, running: boolean) => {
    lruSet(sessionActivity, sessionId, { running, lastActivityAt: now() }, MAX_TRACKED_SESSIONS);
  };

  const reset = (): void => {
    releaseAcceptedInputSink?.();
    releaseAcceptedInputSink = null;
    hydratedScope = null;
    archivedSessions.clear();
    sessionActivity.clear();
    controller.reset();
  };

  return {
    hydrateForOwner(userDataDir: string, ownerId: string): void {
      reset();
      if (!userDataDir || !ownerId) return;
      hydratedScope = { userDataDir, ownerId };
      releaseAcceptedInputSink = setRestoredQuestionAcceptedInputSink((sessionId) => {
        controller.noteAcceptedUserInput(sessionId);
      });
      const handoff = takeUnreadHandoff(userDataDir, ownerId, now());
      controller.hydrate(handoff.awaitingQuestions);
    },

    handOffOnShutdown(): void {
      if (!hydratedScope || deps.isProfileWriteBlocked()) return;
      try {
        const maker = deps.getMaker();
        const awaiting = controller.collectForHandoff(
          () => maker
            ? collectPendingAsyncQuestions(
              maker.listActiveSessions(),
              (agentKind) => {
                const base = agentKind === 'claude-code'
                  ? deps.readClaudeIdleMinutes()
                  : DEFAULT_CODEX_IDLE_RELEASE_MINUTES;
                return base > 0 ? resolveAsyncQuestionIdleReleaseMinutes(base) : 0;
              },
              deps.pendingAsyncQuestionPersistId,
            )
            : [],
          (sessionId, currentNow) => {
            const tracked = sessionActivity.get(sessionId);
            return tracked ? (tracked.running ? currentNow : tracked.lastActivityAt) : undefined;
          },
          deps.hasQueuedFollowUp,
        );
        writeCompletedUnreadHandoff(hydratedScope.userDataDir, hydratedScope.ownerId, [], awaiting);
      } catch (error) {
        deps.logWarn?.('host completed unread handoff failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    handleEvent(event: Record<string, unknown>): void {
      const id = typeof event.sessionId === 'string' && event.sessionId ? event.sessionId : null;
      if (!id) return;
      if (event.type === 'session_created' || event.type === 'session_changed') {
        const session = event.session && typeof event.session === 'object'
          ? event.session as Record<string, unknown> : null;
        const patch = event.patch && typeof event.patch === 'object'
          ? event.patch as Record<string, unknown> : null;
        const status = typeof patch?.status === 'string'
          ? patch.status
          : typeof event.status === 'string' ? event.status : null;
        const created = (event.type === 'session_created' || event.action === 'create') && event.includeArchived !== true;
        const removed = event.action === 'delete'
          || event.action === 'discard_provisional'
          || status === 'deleted'
          || status === 'archived';
        if (removed) {
          lruAdd(archivedSessions, id, MAX_TRACKED_SESSIONS);
          sessionActivity.delete(id);
          controller.forgetSession(id);
          return;
        }
        if (status === 'active' || created) archivedSessions.delete(id);
        if (patch?.clearedAt != null || session?.clearedAt != null) controller.forgetSession(id);
        return;
      }
      if (archivedSessions.has(id)) return;
      if (event.type === 'interaction_request') {
        const prev = sessionActivity.get(id);
        touchActivity(id, prev?.running ?? false);
        return;
      }
      if (event.type === 'turn_stopped') {
        touchActivity(id, false);
        return;
      }
      const agentEvent = event.event && typeof event.event === 'object'
        ? event.event as { type?: unknown; turnScope?: unknown; data?: Record<string, unknown> } : null;
      if (!agentEvent || agentEvent.turnScope === 'background') return;
      if ((agentEvent.type === 'status' && agentEvent.data?.isRunning === true) || agentEvent.type === 'tool_use') {
        touchActivity(id, true);
        return;
      }
      if (
        (agentEvent.type === 'done' && !isTurnContinuationBoundaryEvent(agentEvent as never))
        || (agentEvent.type === 'status' && agentEvent.data?.isRunning === false)
        || (agentEvent.type === 'error' && agentEvent.data?.isTerminal !== false && agentEvent.data?.willRetry !== true)
      ) {
        touchActivity(id, false);
        return;
      }
      const prev = sessionActivity.get(id);
      if (prev) touchActivity(id, prev.running);
    },

    listAwaiting: () => controller.listSessionIds(),
    async listCards(sessionId: string, options?: unknown): Promise<RestoredQuestionBatch | null> {
      if ((options as { verify?: unknown } | undefined)?.verify === true) {
        await controller.refresh(sessionId);
      }
      return controller.list(sessionId);
    },
    refresh: (sessionId: string) => controller.refresh(sessionId),
    dismiss: (sessionId: string, batch: string) => controller.dismiss(sessionId, batch),
    forgetSession(sessionId: string): void {
      controller.forgetSession(sessionId);
    },
    noteUserInput: (sessionId, clientId) => controller.noteUserInput(sessionId, clientId),
    noteInputAccepted: (sessionId, clientId) => controller.noteInputAccepted(sessionId, clientId),
    noteAcceptedUserInput: (sessionId) => controller.noteAcceptedUserInput(sessionId),
    claimFollowUp: (sessionId, clientId, isQueued, fromRestoredBar, hasQueuedFollowUp) =>
      controller.claimFollowUp(sessionId, clientId, isQueued, fromRestoredBar, hasQueuedFollowUp),
    settleFollowUp: (sessionId, clientId, isQueued) =>
      controller.settleFollowUp(sessionId, clientId, isQueued),
    releaseFollowUp: (sessionId, clientId) => controller.releaseFollowUp(sessionId, clientId),
    projection: (sessionId) => controller.projection(sessionId),
    listLiveEntries: (currentNow) => controller.listLiveEntries(currentNow),
    showsRestoredAwaiting: (sessionId, phase, restored) =>
      controller.showsRestoredAwaiting(sessionId, phase, restored),
    withRestoredAwaiting: (list, restored) => controller.withRestoredAwaiting(list, restored),

    mergeActivityMap(base?: Map<string, HostSessionActivitySummary>): Map<string, HostSessionActivitySummary> {
      const map = new Map<string, HostSessionActivitySummary>(base ?? []);
      const restored = new Set(
        controller.listLiveEntries(now())
          .map(({ sessionId }) => sessionId)
          .filter((sessionId) => !archivedSessions.has(sessionId) && !isSessionHidden(sessionId) && !isOrcaWorker(sessionId)),
      );
      if (!restored.size) return map;
      for (const [sessionId, summary] of map) {
        if (!controller.showsRestoredAwaiting(sessionId, summary.phase, restored)) continue;
        map.set(sessionId, { phase: 'needs-interaction', attention: true });
      }
      return map;
    },

    mergePublishableActivityMap(
      base?: Map<string, PublishableHostSessionActivitySummary>,
    ): Map<string, PublishableHostSessionActivitySummary> {
      const map = new Map<string, PublishableHostSessionActivitySummary>(base ?? []);
      const restored = new Set(
        controller.listLiveEntries(now())
          .map(({ sessionId }) => sessionId)
          .filter((sessionId) => !archivedSessions.has(sessionId) && !isSessionHidden(sessionId) && !isOrcaWorker(sessionId)),
      );
      for (const sessionId of restored) {
        const existing = map.get(sessionId);
        if (existing && !controller.showsRestoredAwaiting(sessionId, existing.phase, restored)) continue;
        map.set(sessionId, {
          phase: 'needs-interaction',
          attention: true,
          ...(existing?.agentKind ? { agentKind: existing.agentKind } : {}),
        });
      }
      return map;
    },

    reset,
    dispose(): void {
      releaseAcceptedInputSink?.();
      releaseAcceptedInputSink = null;
      hydratedScope = null;
      archivedSessions.clear();
      sessionActivity.clear();
      controller.dispose();
    },
  };
}
