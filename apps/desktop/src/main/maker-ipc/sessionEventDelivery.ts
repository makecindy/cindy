import type { AgentEvent, Session } from '@cindy/maker-core';
import { parseTurnInboxPolicy, type TurnInboxPolicy } from '@cindy/maker-shared/live-task-priority';

import type { GitSnapshotCoordinator } from '../git-snapshot/gitSnapshotCoordinator.js';
import { reserveTurnErrorPersistId } from '../messagePersistBroadcaster.desktop.js';
import { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';
import { MAKER_PUSH } from './channels.js';
import { type OrcaTeamService } from './orcaTeamService.js';
import { holdsContextRecoveryBroadcast } from './contextOverflowRollover.js';
import { syncBackgroundCommandWork } from '../maker-host/claude-background-command-work-sync.js';
import { observePluginEngineEvent } from '../maker-host/claude-session-background-activity.js';
import { noteBackgroundActivityTurnEnded } from './sessionEventAutoResumeSteps.js';
import { DeferredCodexRestartService } from './deferredCodexRestart.js';
import {
  isTerminalTurnErrorEvent,
  SessionTurnActivityTracker,
  SessionListActivityTracker,
} from './sessionTurnActivityTracker.js';
import type { AutoResumeBookkeeping } from './autoResumeBookkeeping.js';
import type { PreparedSessionEvent } from './sessionEventPreparation.js';
import type { SessionStreamResult } from './sessionEventStream.js';
import { isSessionErrorSuppressed } from './sessionErrorSuppression.js';
import {
  isEventMarkedSilentCompletion,
  type TurnNotificationRegistry,
} from './turnNotificationState.js';
export interface DeliverSessionEventDeps {
  readonly autoResumeBookkeeping: Pick<AutoResumeBookkeeping, 'takeModelFallbackDetails'>;
  readonly sessionListActivityTracker: SessionListActivityTracker;
  readonly attemptBotCompactRuntimeRefresh: (session: Session, reason: string) => void;
  readonly orcaTeamServiceForEvents: Pick<OrcaTeamService, 'captureWorkerTerminalTurn'> | null;
  readonly agentInputCoordinatorHolder: (Pick<
    AgentInputCoordinator,
    | 'bindErrorPersistId'
    | 'onExternalTurnSettled'
    | 'wakeSession'
    | 'isAutoResumePending'
    | 'isAutoResumeDeferred'
    | 'getProviderGroupSwitchHoldId'
  > & Partial<Pick<AgentInputCoordinator, 'isExecutionPaused'>>) | null;
  readonly overflowSuppressedBroadcasts: Map<
    string,
    { sessionId: string; event: AgentEvent; persistId?: string; resolvedContent?: unknown; toolResultIsError?: boolean }
  >;
  readonly broadcastToAllWindows: (channel: string, payload: unknown) => void;
  readonly handleAgentIslandEventAfterBroadcast: (
    session: {
      id: string;
      agentKind?: unknown;
      workDir?: unknown;
      workspaceKind?: unknown;
      remoteHostId?: unknown;
    },
    event: AgentEvent,
  ) => void;
  readonly sessionTurnActivityTracker: Pick<
    SessionTurnActivityTracker,
    'isSessionInTurn' | 'scheduleIdleAfterTerminalBroadcast' | 'scheduleIdleAfterStatusBroadcast'
  >;
  readonly notifyGoalIdleAfterTurnSettled: (sessionId: string) => void;
  readonly notifyBackgroundTasksChanged?: (sessionId: string) => void;
  readonly settlePendingCredentialSwitch: (sessionId: string, source: string) => void;
  readonly settlePendingSessionRuntimeControlHolder:
    ((sessionId: string, reason: string) => void) | null;
  readonly deferredCodexRestartHolder: Pick<DeferredCodexRestartService, 'onSessionSettled'> | null;
  readonly gatewayCodexRestartHolder?: Pick<DeferredCodexRestartService, 'onSessionSettled'> | null;
  readonly refreshRemoteCodexMcpOnTurnSettledHolder: ((sessionId: string) => void) | null;
  readonly markTurnEndedAfterPersistDrain: (sessionId: string, event: AgentEvent) => void;
  readonly recordTurnInboxPolicy: (sessionId: string, policy: TurnInboxPolicy | null) => void;
  readonly hasPendingInMemoryAutoResumeRecovery?: (sessionId: string) => boolean;
  readonly noteTurnEndHeldForAutoResume?: (sessionId: string, event: AgentEvent) => void;
  readonly clearHeldTurnEndForAutoResume?: (sessionId: string) => void;
  readonly gitSnapshotCoordinator: Pick<GitSnapshotCoordinator, 'onTurnEnd' | 'onTurnAbort'> | null;
  readonly reportAgentCindyGatewayKeyRejected?: () => void;
  readonly turnNotificationRegistry?: Pick<TurnNotificationRegistry, 'isSilenced'> | null;
}

export function deliverSessionEvent(
  deps: DeliverSessionEventDeps,
  session: Session,
  prepared: PreparedSessionEvent,
  stream: SessionStreamResult,
) {
  const {
    event,
    attributedEvent,
    broadcastEvent,
    eventAgentMeta,
    shouldMarkTurnStatusIdleAfterBroadcast,
    shouldMarkTurnTerminalIdleAfterBroadcast,
    isContinuationBoundary,
    isPlannedUpgradeClose,
    isRemoteAuthRetry,
    isGatewayProxyTokenRecovery,
  } = prepared;
  let { persistId } = stream;
  let modelFallbackDetails: string | undefined;
  const { resolvedContent, toolResultIsError } = stream;
  if (isGatewayProxyTokenRecovery) deps.reportAgentCindyGatewayKeyRejected?.();
  const workerTerminalCapture =
    !isContinuationBoundary && (event.type === 'done' || isTerminalTurnErrorEvent(event))
      ? deps.orcaTeamServiceForEvents?.captureWorkerTerminalTurn(session.id)
      : undefined;
  const autoResumeWouldSuppressPersist = isSessionErrorSuppressed(
    deps.agentInputCoordinatorHolder,
    session.id,
    event,
  );
  const suppressOverflowBroadcast = holdsContextRecoveryBroadcast(session, event);
  const providerGroupHoldId =
    event.type === 'error' && isTerminalTurnErrorEvent(event)
      ? (deps.agentInputCoordinatorHolder?.getProviderGroupSwitchHoldId(session.id) ?? null)
      : null;
  if (
    event.type === 'error' &&
    isTerminalTurnErrorEvent(event) &&
    !isPlannedUpgradeClose &&
    !isRemoteAuthRetry &&
    !isGatewayProxyTokenRecovery &&
    !autoResumeWouldSuppressPersist &&
    !suppressOverflowBroadcast &&
    providerGroupHoldId === null
  ) {
    persistId = reserveTurnErrorPersistId(
      session.id,
      attributedEvent.data as {
        message?: unknown;
        reason?: unknown;
        sdkError?: unknown;
      } | null,
      eventAgentMeta,
    );
    const message = (broadcastEvent.data as { message?: unknown } | null)?.message;
    if (persistId && prepared.activeInputId && typeof message === 'string' && message) {
      modelFallbackDetails = deps.autoResumeBookkeeping.takeModelFallbackDetails(
        session.id, prepared.activeInputId, message, event.turnAttemptToken,
      );
    }
  }
  if (persistId && event.type === 'error') {
    const message = (broadcastEvent.data as { message?: unknown } | null)?.message;
    if (typeof message === 'string') {
      if (modelFallbackDetails) {
        deps.agentInputCoordinatorHolder?.bindErrorPersistId(session.id, persistId, message, { modelFallbackDetails, emit: true });
      } else {
        deps.agentInputCoordinatorHolder?.bindErrorPersistId(session.id, persistId, message);
      }
    }
  }
  if (session.agentKind === 'acp') observePluginEngineEvent(session.id, event);
  if (suppressOverflowBroadcast) {
    deps.overflowSuppressedBroadcasts.set(session.id, {
      sessionId: session.id,
      event: broadcastEvent,
      persistId,
      resolvedContent,
      ...(toolResultIsError !== undefined ? { toolResultIsError } : {}),
    });
  } else {
    deps.broadcastToAllWindows(MAKER_PUSH.EVENT, {
      sessionId: session.id,
      event: broadcastEvent,
      persistId,
      resolvedContent,
      ...(toolResultIsError !== undefined ? { toolResultIsError } : {}),
    });
    deps.handleAgentIslandEventAfterBroadcast(session, broadcastEvent);
  }
  if (shouldMarkTurnTerminalIdleAfterBroadcast) {
    if (event.turnScope !== 'background') {
      deps.recordTurnInboxPolicy(session.id, parseTurnInboxPolicy(attributedEvent.agentMeta?.turnInboxPolicy));
    }
    deps.sessionTurnActivityTracker.scheduleIdleAfterTerminalBroadcast(session.id);
    deps.notifyGoalIdleAfterTurnSettled(session.id);
    noteBackgroundActivityTurnEnded(session);
    deps.settlePendingCredentialSwitch(session.id, `event:${event.type}`);
    deps.settlePendingSessionRuntimeControlHolder?.(session.id, `event:${event.type}`);
    deps.deferredCodexRestartHolder?.onSessionSettled();
    deps.gatewayCodexRestartHolder?.onSessionSettled();
    deps.agentInputCoordinatorHolder?.onExternalTurnSettled(session.id);
    deps.refreshRemoteCodexMcpOnTurnSettledHolder?.(session.id);
  } else if (shouldMarkTurnStatusIdleAfterBroadcast) {
    const wasInTurn = deps.sessionTurnActivityTracker.isSessionInTurn(session.id);
    deps.sessionTurnActivityTracker.scheduleIdleAfterStatusBroadcast(session.id);
    const holdTurnEndForAutoResume =
      event.turnScope !== 'background' &&
      (deps.hasPendingInMemoryAutoResumeRecovery
        ? deps.hasPendingInMemoryAutoResumeRecovery(session.id)
        : deps.agentInputCoordinatorHolder?.isExecutionPaused?.(session.id) !== true &&
          (deps.agentInputCoordinatorHolder?.isAutoResumePending(session.id) === true ||
            deps.agentInputCoordinatorHolder?.isAutoResumeDeferred(session.id) === true));
    if (holdTurnEndForAutoResume) {
      deps.noteTurnEndHeldForAutoResume?.(session.id, event);
    } else {
      deps.clearHeldTurnEndForAutoResume?.(session.id);
      deps.markTurnEndedAfterPersistDrain(session.id, event);
    }
    const turnSilenced =
      deps.turnNotificationRegistry?.isSilenced(session.id, attributedEvent) ??
      isEventMarkedSilentCompletion(attributedEvent);
    if (
      wasInTurn &&
      event.turnOrigin?.kind !== 'goal' &&
      !turnSilenced
    ) {
      deps.sessionListActivityTracker.end(session.id, {
        identity: event.sessionTurnGeneration === undefined ? undefined
          : `${event.sessionInstanceId ?? session.instanceId}:${event.sessionTurnGeneration}`,
        statusOnly: true,
        hold: deps.agentInputCoordinatorHolder?.isAutoResumePending(session.id) ||
          deps.agentInputCoordinatorHolder?.isAutoResumeDeferred(session.id),
      });
    }
    noteBackgroundActivityTurnEnded(session);
  } else if (event.type === 'agent_task_update') {
    syncBackgroundCommandWork(session);
    deps.notifyBackgroundTasksChanged?.(session.id);
  }
  if (event.type === 'done' && isContinuationBoundary) {
    deps.agentInputCoordinatorHolder?.wakeSession(session.id, 'turn-continuation-boundary');
  }
  if (event.type === 'done' && !isContinuationBoundary) {
    void deps.gitSnapshotCoordinator?.onTurnEnd(session.id, session, event.sessionTurnGeneration);
  }
  if (
    (event.type === 'done' && !isContinuationBoundary) ||
    (event.type === 'status' && shouldMarkTurnStatusIdleAfterBroadcast) ||
    event.type === 'agent_task_update'
  ) {
    deps.attemptBotCompactRuntimeRefresh(session, `event:${event.type}`);
  }
  if (isTerminalTurnErrorEvent(event)) {
    deps.gitSnapshotCoordinator?.onTurnAbort(session.id);
  }
  return { persistId, workerTerminalCapture, providerGroupHoldId, modelFallbackDetails };
}

export type SessionDeliveryResult = ReturnType<typeof deliverSessionEvent>;
