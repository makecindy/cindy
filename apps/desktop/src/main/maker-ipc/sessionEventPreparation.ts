import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON } from '@cindy/maker-shared/context-overflow-error';
import { acpHostProviderIdFromProviderId } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { beginRouteObservation, observeRouteEvent } from '../model-groups/routeQuality.js';
import { peekModelGroupSessionBinding } from '../model-groups/sessionBindings.js';
import { modelGroupCandidateAccountId } from '../../shared/modelGroups.js';
import { peekSessionSubscriptionPoolAccountId } from '../subscription-accounts/session.js';
import { readSessionBoundSubscriptionAccount } from '../subscription-accounts/taskAccount.js';
import { beginCompanyTurn } from '../usage/companyTokenFacts.js';
import { NATIVE_HISTORY_CHECKPOINT } from '../remote-agent/nativeHistoryTransfer.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT } from '@cindy/maker-core';
import { taskResultClientIdForInput } from '../../shared/botCollaboration.js';
import { readChannelToolScope } from '../im/shared/channelToolScope.js';
import { isQuietScheduledOutput, revealScheduledOutput } from '../scheduler-host/silent-output.js';
import {
  stampTurnCompletionPolicy,
  type TurnNotificationRegistry,
} from './turnNotificationState.js';
import { sessionHostProjectKey } from '../projectNotificationMuteStore.js';
import { captureSessionTurnUsageContext, type TurnUsageContext } from './turnUsageContext.js';
import { isUserProviderSession } from '../maker-host/provider-route.js';
import { contextSnapshotForEvent } from './sessionContextSnapshot.js';
import type { BotCompactRuntimeRefreshCoordinator } from './botCompactRuntimeRefresh.js';
import type { AgentEvent, SendOrigin, Session } from '@cindy/maker-core';

import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';

import type { AgentMeta } from '../../renderer/lib/ccAgent.types';
import { readTerminalTurnErrorSignals } from './terminalTurnErrorSignals.js';
import { noteSubagentObservationTurnStarted } from '../subagentObservationRewindFence.js';

import { createLogger } from '../logger.js';
import { t } from '../i18n.desktop.js';
import type { GitSnapshotCoordinator } from '../git-snapshot/gitSnapshotCoordinator.js';
import { markSessionTurnStarted } from '../localDb/sessionActiveTurn.js';
import { isSuccessfulAssistantReplyDoneData } from '../cindy-brain/assistantReplyHook.js';
import {
  markLocalCapacityTurnInFlight,
  settleLocalCapacityTurn,
} from '../usage/subscriptionCapacityQuota.js';
import {
  backgroundTurnPredatesSessionClear,
  isSuccessfulCodexDoneEventData,
  noteAgentMeta,
  noteTurnStarted,
  onStandaloneTextEvent,
} from '../messagePersistBroadcaster.desktop.js';
import { isCcMgrUpgradeInFlight } from '../remote-ssh/index.js';
import { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';
import { clearPromptPredictionSessionStopped } from './promptPredictionStopLedger.js';
import { finalizeTurnChangeSet } from '../turn-change-set/store.js';
import { type OrcaTeamService } from './orcaTeamService.js';
import { noteClaudeSessionTurnState } from '../maker-host/claude-session-background-activity.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import {
  isTerminalTurnErrorEvent,
  SessionTurnActivityTracker,
  type SessionListActivityTracker,
} from './sessionTurnActivityTracker.js';
import { SilentStopTurnLeaseGate } from './sessionTurnLease.js';
import { ProductTurnUsageTargetTracker, ProductTurnWallClockTracker } from './turnWallClock.js';
import { createWorkerTurnStartSequencer } from './workerTurnStartSequencer.js';
import { SILENT_STOP_DECISION_DELAY_MS, SilentStopAutoResumeGuard } from './silentStopAutoResume.js';
import { AutoResumeBookkeeping } from './autoResumeBookkeeping.js';
import {
  endsForegroundTurnByStatus,
  isForegroundRunningStatus,
  noteAutoResumeProgress,
  noteForegroundTurnStarted,
  settleAutoResumeAttemptOnDone,
  settleAutoResumeAttemptOnTerminalError,
} from './sessionEventAutoResumeSteps.js';
import {
  InterruptedTurnAutoResumeGuard,
} from './interruptedTurnAutoResume.js';
import type { UsageLimitAutoResume } from './usageLimitAutoResume.js';
import type { NetworkRecoveryAutoResume } from './networkRecoveryAutoResume.js';
import { isBotGroupClientId } from '../../shared/botGroupChat.js';
import {
  claudeOpusPlanTerminalErrorData,
  handleInteractionDismissedEvent,
  localizeRuntimeRecoveryEvent,
  routeStandaloneTextEvent,
  type InteractionDismissedDeps,
} from './sessionEventPreparationSteps.js';

export interface PrepareSessionEventDeps extends InteractionDismissedDeps {
  readonly sessionListActivityTracker: SessionListActivityTracker;
  readonly botCompactRuntimeRefreshCoordinator: Pick<BotCompactRuntimeRefreshCoordinator, 'noteBoundary'>;
  readonly isFencedStaleSessionTerminal: (sessionId: string, event: AgentEvent) => boolean;
  readonly log: Pick<ReturnType<typeof createLogger>, 'debug' | 'warn'>;
  readonly interruptedTurnAutoResumeGuard: Pick<
    InterruptedTurnAutoResumeGuard,
    'noteAttemptEvent' | 'noteTurnStarted' | 'noteAttemptSettled' | 'noteProgress'
  > & Partial<Pick<InterruptedTurnAutoResumeGuard, 'hasObservedProgress'>>;
  readonly usageLimitAutoResume?: Pick<UsageLimitAutoResume, 'noteProgress'>;
  readonly networkRecoveryAutoResume?: Pick<NetworkRecoveryAutoResume, 'noteProgress'>;
  readonly clearHeldTurnEndForAutoResume?: (sessionId: string) => void;
  readonly redactEventForRenderer: (event: AgentEvent) => AgentEvent;
  readonly deliverCodexGeneratedImage: (sessionId: string, event: AgentEvent) => Promise<readonly AgentEvent[]>;
  readonly autoResumeBookkeeping: Pick<
    AutoResumeBookkeeping,
    'discardReplacementProvenByProviderEvent' | 'clearFailedTurnCompletionTail' | 'settleOutcome'
  >;
  readonly pendingFailedTurnAssistantPersistId: Map<string, string>;
  readonly silentStopAutoResumeGuard: Pick<SilentStopAutoResumeGuard, 'noteTurnStarted'>;
  readonly sessionTurnActivityTracker: Pick<
    SessionTurnActivityTracker,
    'isSessionInTurn' | 'setSessionInTurn'
  >;
  readonly productTurnWallClockTracker: Pick<
    ProductTurnWallClockTracker,
    'start' | 'finish' | 'cancelPendingContinuation'
  >;
  readonly productTurnUsageTargetTracker: Pick<ProductTurnUsageTargetTracker, 'clear'>;
  readonly advanceSessionTurnBoundaryGeneration: (sessionId: string) => number;
  readonly gitSnapshotCoordinator: Pick<
    GitSnapshotCoordinator,
    'hasPendingTurnStart' | 'onTurnStart'
  > | null;
  readonly workerTurnStartSequencer: Pick<
    ReturnType<typeof createWorkerTurnStartSequencer>,
    'start'
  >;
  readonly orcaTeamServiceForEvents: Pick<OrcaTeamService, 'handleWorkerTurnStarted'> | null;
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly readSessionModelForUsage: (sessionId: string) => Promise<string>;
  readonly turnUsageContextBySession: Map<string, TurnUsageContext>;
  readonly silentStopTurnLeaseGate: Pick<SilentStopTurnLeaseGate, 'turnLeaseIdForEvent'>;
  readonly agentInputCoordinatorHolder: Pick<
    AgentInputCoordinator,
    'onTurnEvent' | 'noteSuppressedTerminalError' | 'getActiveInputClientId' | 'getActiveInputClientIds' | 'getAcceptedInputProvenance' | 'isActiveTaskCoordination'
  > & Partial<Pick<AgentInputCoordinator, 'getPendingSteerAcceptance' | 'isActiveInputOwnerAuthored' | 'reclaimDiscardedSteers' | 'noteDirectAcpLeadToolEvent' | 'getActiveTurnDeliveredInputs' | 'getLocalCodexBodyLimitInput' | 'capturePendingSilentHandoff' | 'isSettledStoppedTurn'>> | null;
  readonly handleSilentStopTurnEnd: (
    session: Session,
    doneAt: number,
    turnLeaseId: string,
    turnOrigin?: SendOrigin,
  ) => Promise<void>;
  readonly isRemoteAuthRetryErrorEvent: (
    session: { agentKind?: unknown; remoteHostId?: unknown },
    event: AgentEvent,
  ) => boolean;
  readonly isGatewayProxyTokenRecoveryErrorEvent: (sessionId: string, event: AgentEvent) => boolean;
  readonly isCodexLocalRequestBodyLimitRecoveryEligible?: (sessionId: string) => boolean;
  readonly wireNoteMemory?: { compact(sessionId: string): void };
  readonly turnNotificationRegistry?: Pick<
    TurnNotificationRegistry,
    'isSilenced' | 'hasQuietArchivePending' | 'bindTurnGeneration'
  > & Partial<Pick<TurnNotificationRegistry, 'bindProjectKey' | 'getActiveRecord'>> | null;
}

export function prepareSessionEvent(
  deps: PrepareSessionEventDeps,
  session: Session,
  event: AgentEvent,
  admitUsage?: () => boolean,
) {
  if (event.hostProjection) return;
  if (event.type === 'turn_diff') return;
  if (event.type === 'compact_boundary') deps.wireNoteMemory?.compact(session.id);
  if (
    event.turnScope === 'background' &&
    Object.prototype.hasOwnProperty.call(event, 'backgroundTurnStartedAt') &&
    backgroundTurnPredatesSessionClear(session.id, event.backgroundTurnStartedAt)
  ) {
    return;
  }
  if (deps.isFencedStaleSessionTerminal(session.id, event)) {
    deps.log.debug('ignored stale terminal after leftover turn reclaim', {
      sessionId: session.id,
      eventType: event.type,
      sessionTurnGeneration: event.sessionTurnGeneration ?? null,
      sessionInstanceId: event.sessionInstanceId ?? null,
    });
    return;
  }
  event = localizeRuntimeRecoveryEvent(event, t);
  if (event.turnScope !== 'background'
    && deps.agentInputCoordinatorHolder?.isActiveInputOwnerAuthored?.(session.id, event.sessionTurnGeneration)) {
    revealScheduledOutput(event.turnOrigin);
  }
  const taskCoordination = event.turnScope !== 'background'
    && (deps.agentInputCoordinatorHolder?.isActiveTaskCoordination?.(session.id, event.sessionTurnGeneration) ?? false);
  if (routeStandaloneTextEvent(deps, session, event, onStandaloneTextEvent)) return;
  if (typeof event.turnAttemptToken === 'number') {
    deps.interruptedTurnAutoResumeGuard.noteAttemptEvent(session.id, event.turnAttemptToken);
  }
  const stoppedTurnSettled = event.turnScope !== 'background'
    && deps.agentInputCoordinatorHolder?.isSettledStoppedTurn?.(session.id, event) === true;
  const isForegroundTerminal = event.turnScope !== 'background'
    && (event.type === 'done' || (event.type === 'error' && isTerminalTurnErrorEvent(event)));
  const terminalInputIds = isForegroundTerminal && !stoppedTurnSettled
    ? deps.agentInputCoordinatorHolder?.getActiveInputClientIds?.(session.id, event.sessionTurnGeneration)
    : undefined;
  const terminalDeliveredTurn = isForegroundTerminal && deps.agentInputCoordinatorHolder?.getActiveTurnDeliveredInputs
    ? deps.agentInputCoordinatorHolder.getActiveTurnDeliveredInputs(session.id, {
        vendorTurnGeneration: event.sessionTurnGeneration,
        sessionInstanceId: event.sessionInstanceId ?? session.instanceId,
      })
    : undefined;
  const pendingSilentHandoff = isForegroundTerminal && event.type === 'done' && !terminalDeliveredTurn
    ? deps.agentInputCoordinatorHolder?.capturePendingSilentHandoff?.(session.id, {
        sessionTurnGeneration: event.sessionTurnGeneration,
        sessionInstanceId: event.sessionInstanceId ?? session.instanceId,
      })
    : undefined;
  const pluginTargetInputIds = terminalInputIds?.filter(id => id.startsWith('plugin-target:')) ?? [];
  const botTaskResultInputIds = event.type === 'done'
    ? terminalInputIds?.filter(id => taskResultClientIdForInput(id) !== null) ?? [] : [];
  const activeInputId = event.turnScope === 'background' || stoppedTurnSettled ? null
    : deps.agentInputCoordinatorHolder?.getActiveInputClientId(session.id, event.sessionTurnGeneration);
  const pendingSteerAcceptance = activeInputId && terminalInputIds && !terminalInputIds.includes(activeInputId)
    ? deps.agentInputCoordinatorHolder?.getPendingSteerAcceptance?.(session.id, activeInputId, event.sessionTurnGeneration)
    : undefined;
  const provenance = deps.agentInputCoordinatorHolder?.getAcceptedInputProvenance(session.id);
  const groupLaneInputClientId = activeInputId && provenance?.clientId === activeInputId && provenance.autoResume
    ? provenance.retrySourceClientId ?? activeInputId : activeInputId ?? null;
  let attributedEvent = activeInputId
    ? {
        ...event,
        agentMeta: {
          ...event.agentMeta,
          botPrivateReply: isBotGroupClientId(activeInputId)
            || (!!groupLaneInputClientId?.startsWith('bot-dm:') && event.type !== 'error' && !event.runtimeRecovery),
          botTaskCoordination: taskCoordination && !event.runtimeRecovery,
          replyToClientId: activeInputId,
          ...(groupLaneInputClientId && isBotGroupClientId(groupLaneInputClientId) ? { botGroupLane: true } : {}),
        },
      }
    : event;
  if (!activeInputId && event.turnScope !== 'background') {
    const inputClientId = readChannelToolScope({ sessionId: session.id, sessionInstanceId: session.instanceId })?.inputClientId;
    if (inputClientId) attributedEvent = {
      ...attributedEvent, agentMeta: { ...attributedEvent.agentMeta, replyToClientId: inputClientId },
    };
  }
  const errorData = event.data as { reason?: string; codexBodyLimitInputClientId?: unknown } | null;
  if (isForegroundTerminal && event.type === 'error' && event.source === 'codex'
    && errorData?.reason === CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON) {
    const codexBodyLimitInputClientId = stoppedTurnSettled ? undefined : deps.agentInputCoordinatorHolder?.getLocalCodexBodyLimitInput?.(
      session.id, event.sessionTurnGeneration, event.sessionInstanceId,
    );
    if (codexBodyLimitInputClientId && deps.isCodexLocalRequestBodyLimitRecoveryEligible?.(session.id) === true) {
      attributedEvent = { ...attributedEvent, data: { ...errorData, codexBodyLimitInputClientId } };
    } else {
      const { reason: _recoveryOnlyReason, codexBodyLimitInputClientId: _unverifiedInput, ...plainErrorData } = errorData;
      attributedEvent = { ...attributedEvent, data: plainErrorData };
    }
  }
  if (
    event.type === 'status' &&
    event.turnScope !== 'background' &&
    (event.data as { isRunning?: unknown } | null)?.isRunning === true &&
    !(event.source === 'codex' && (event.data as { manualCompact?: boolean } | null)?.manualCompact === true)
  ) {
    deps.turnNotificationRegistry?.bindProjectKey?.(
      session.id,
      sessionHostProjectKey({
        workingDir: session.workDir,
        projectDir: session.projectDir,
        workspaceKind: session.workspaceKind,
        remoteHostId: session.remoteHostId,
      }),
    );
    if (typeof event.sessionTurnGeneration === 'number') {
      deps.turnNotificationRegistry?.bindTurnGeneration(session.id, event.sessionTurnGeneration);
    }
  }
  const opusPlanErrorData = claudeOpusPlanTerminalErrorData(deps, session, event);
  if (opusPlanErrorData) attributedEvent = { ...attributedEvent, data: opusPlanErrorData };
  const isFinalNonErrorDoneForSilence =
    event.type === 'done' &&
    event.turnScope !== 'background' &&
    !isTurnContinuationBoundaryEvent(event) &&
    !isTerminalTurnErrorEvent(event) &&
    !deps.pendingFailedTurnAssistantPersistId.has(session.id) &&
    isSuccessfulAssistantReplyDoneData(event.data) &&
    (event.source !== 'codex' || isSuccessfulCodexDoneEventData(event.data)) &&
    (event.data as { silentStop?: boolean } | null)?.silentStop !== true;
  if (isFinalNonErrorDoneForSilence) {
    attributedEvent = stampTurnCompletionPolicy(deps.turnNotificationRegistry, session.id, attributedEvent, event);
  }
  const broadcastEvent = deps.redactEventForRenderer(attributedEvent);
  if (event.type === 'done' && broadcastEvent.data && typeof broadcastEvent.data === 'object'
    && NATIVE_HISTORY_CHECKPOINT in broadcastEvent.data) {
    const { [NATIVE_HISTORY_CHECKPOINT]: _checkpoint, ...data } = broadcastEvent.data as Record<string, unknown>;
    broadcastEvent.data = data;
  }
  if (handleInteractionDismissedEvent(deps, session, event)) return;
  if (event.type === 'image' && event.source === 'codex') {
    if (!isQuietScheduledOutput(event)) {
      session.holdEventStream(deps.deliverCodexGeneratedImage(session.id, event));
    }
    return;
  }
  const pendingContextSnapshot = (event.type === 'done' || event.type === 'error')
    && session.agentKind === 'acp' && admitUsage?.() === false
    ? null : contextSnapshotForEvent(session, event);
  let pendingCodexAccountUsageSnapshot: unknown | null = null;
  let shouldMarkTurnStatusIdleAfterBroadcast = false;
  let shouldMarkTurnTerminalIdleAfterBroadcast = false;
  let completedTurnWallClockMs: number | undefined;
  let finalCapacityBooking = false;
  const routeObservationGeneration = !session.remoteHostId && event.turnScope !== 'background'
    && (event.sessionInstanceId === undefined || event.sessionInstanceId === session.instanceId)
    ? event.sessionTurnGeneration : undefined;
  const capacityGeneration = !session.agentDeviceId ? routeObservationGeneration : undefined;
  if (routeObservationGeneration !== undefined && !event.runtimeRecovery) {
    observeRouteEvent(session, event, isFinalNonErrorDoneForSilence);
  }
  const isContinuationBoundary = isTurnContinuationBoundaryEvent(event);
  if (isContinuationBoundary && (event.type === 'done' || event.type === 'status')) {
    deps.log.debug('turn continuation boundary event skipped from turn-finalize', {
      sessionId: session.id,
      eventType: event.type,
      turnContinuationId: event.turnContinuationId,
    });
  }
  if (event.type === 'account_usage' && event.source === 'codex' && !session.remoteHostId && !session.agentDeviceId
      && (event.data as { type?: unknown } | undefined)?.type !== 'codex/usage_receipt'
      && !(event.data as { [NATIVE_SUBSCRIPTION_ACCOUNT]?: boolean })?.[NATIVE_SUBSCRIPTION_ACCOUNT]) {
    pendingCodexAccountUsageSnapshot = event.data;
  }
  if (event.type === 'status' || event.type === 'done') {
    const rawDiscardedSteers = (
      event.data as { discardedSteerMessageUuids?: unknown } | null | undefined
    )?.discardedSteerMessageUuids;
    if (Array.isArray(rawDiscardedSteers)) {
      const discardedUuids = rawDiscardedSteers.filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
      if (discardedUuids.length > 0) {
        deps.agentInputCoordinatorHolder?.reclaimDiscardedSteers?.(session.id, discardedUuids);
      }
    }
  }
  if (event.type === 'status') {
    const data = event.data as {
      isRunning?: boolean;
      status?: string;
      contextTokens?: number;
      contextWindow?: number;
      contextSnapshotAuthoritative?: boolean;
      manualCompact?: boolean;
    };
    const isManualCompact = event.source === 'codex' && data.manualCompact === true;
    if (!isManualCompact && isForegroundRunningStatus(data, event)) {
      noteForegroundTurnStarted(deps, session, event, { noteTurnStarted, noteSubagentObservationTurnStarted });
      const wasInTurn = deps.sessionTurnActivityTracker.isSessionInTurn(session.id);
      if (!wasInTurn || event.sessionTurnGeneration !== undefined) {
        if (event.turnOrigin?.kind === 'goal') {
          deps.sessionListActivityTracker.deleteSession(session.id);
        } else {
          deps.sessionListActivityTracker.start(session.id, event.sessionTurnGeneration === undefined
            ? undefined
            : `${event.sessionInstanceId ?? session.instanceId}:${event.sessionTurnGeneration}`);
        }
      }
      if (!wasInTurn && event.source === 'claude-code') {
        const startedProductTurn = deps.productTurnWallClockTracker.start(session.id);
        if (startedProductTurn) deps.productTurnUsageTargetTracker.clear(session.id);
      }
      deps.sessionTurnActivityTracker.setSessionInTurn(session.id, data.isRunning);
      if (!wasInTurn) deps.advanceSessionTurnBoundaryGeneration(session.id);
      noteClaudeSessionTurnState(session.id, true);
      if (!wasInTurn) {
        if (!deps.gitSnapshotCoordinator?.hasPendingTurnStart(session.id)) {
          void Promise.resolve(deps.gitSnapshotCoordinator?.onTurnStart(session.id)).catch((error) => {
            deps.log.debug('fallback git snapshot turn-start failed or cancelled', {
              sessionId: session.id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        deps.workerTurnStartSequencer.start(session.id, async () => {
          await deps.orcaTeamServiceForEvents?.handleWorkerTurnStarted(session.id);
        });
        clearPromptPredictionSessionStopped(session.id);
        deps.clearHeldTurnEndForAutoResume?.(session.id);
        markSessionTurnStarted(session.id);
      }
      if (
        (event.source === 'claude-code' || event.source === 'codex' || event.source === 'pi') &&
        admitUsage?.() !== false && (!wasInTurn || !deps.turnModelPromiseBySession.has(session.id))
      ) {
        deps.turnModelPromiseBySession.set(session.id, deps.readSessionModelForUsage(session.id));
      }
      if (session.agentKind === 'acp' && !wasInTurn && !session.remoteHostId && !session.agentDeviceId
        && !acpHostProviderIdFromProviderId(getSessionProvider(session.id))?.startsWith('byok-')
        && admitUsage?.() !== false) {
        beginCompanyTurn(session, getSessionProvider(session.id), 'acp', event.sessionTurnGeneration ?? session.getTurnGeneration());
      }
      if ((event.source === 'pi' || event.source === 'codex' || event.source === 'claude-code')
        && admitUsage?.() !== false && (!wasInTurn || !deps.turnUsageContextBySession.has(session.id))) {
        const context = captureSessionTurnUsageContext(session, event.source);
        if (!session.remoteHostId && !session.agentDeviceId) beginCompanyTurn(context, context.providerId, event.source);
        deps.turnUsageContextBySession.set(session.id, context);
      }
      if (routeObservationGeneration !== undefined && routeObservationGeneration === session.getTurnGeneration() && admitUsage?.() !== false) {
        const providerId = getSessionProvider(session.id);
        if (providerId && session.model) {
          const binding = session.agentDeviceId ? null : peekModelGroupSessionBinding(session.id);
          const bindingAccountId = binding && binding.pickedKey.split('\u0000')[1] === providerId
            ? modelGroupCandidateAccountId(binding.pickedKey)
            : undefined;
          const accountId = session.agentDeviceId
            ? undefined
            : peekSessionSubscriptionPoolAccountId(session.id)
              ?? readSessionBoundSubscriptionAccount(session.id, providerId)
              ?? bindingAccountId;
          beginRouteObservation(session, routeObservationGeneration, activeOwnerScopeKey(), {
            agentKind: session.agentKind === 'claude-code' ? 'cc' : session.agentKind,
            providerId,
            model: session.model,
            ...(session.agentDeviceId ? { agentDeviceId: session.agentDeviceId } : {}),
            ...(accountId ? { accountId } : {}),
          });
        }
        if (capacityGeneration !== undefined) {
          markLocalCapacityTurnInFlight(
            session.id,
            providerId,
            session.model,
            session.agentKind,
            session.agentKind === 'claude-code' && (deps.turnUsageContextBySession.get(session.id)?.isUserProviderRoute
              ?? isUserProviderSession(session.id, providerId)),
            capacityGeneration,
          );
        }
      }
    } else if (endsForegroundTurnByStatus(data, isContinuationBoundary, event)) {
      shouldMarkTurnStatusIdleAfterBroadcast = true;
      settleLocalCapacityTurn(session.id, capacityGeneration);
    }
  }
  if (event.type === 'done') {
    settleAutoResumeAttemptOnDone(deps, session, event, isContinuationBoundary);
    const rawTurn = (event.data as { raw?: { id?: unknown; status?: unknown } } | null)?.raw;
    const carriesSilentStop =
      (event.data as { silentStop?: boolean } | null | undefined)?.silentStop === true;
    const silentStopTurnLeaseId = carriesSilentStop
      ? deps.silentStopTurnLeaseGate.turnLeaseIdForEvent(event)
      : undefined;
    if (carriesSilentStop && !silentStopTurnLeaseId) {
      deps.log.debug('ignored stale silent-stop terminal from an older turn', {
        sessionId: session.id,
      });
      return;
    }
    const isSilentStopDone = carriesSilentStop;
    if (event.source === 'claude-code' && !isContinuationBoundary && !isSilentStopDone) {
      completedTurnWallClockMs = deps.productTurnWallClockTracker.finish(session.id);
    }
    if (!isContinuationBoundary && !isSilentStopDone) {
      shouldMarkTurnTerminalIdleAfterBroadcast = true;
    }
    if (!isContinuationBoundary && !isSilentStopDone) {
      finalizeTurnChangeSet(
        session.id,
        typeof rawTurn?.id === 'string' ? rawTurn.id : null,
        rawTurn && rawTurn.status !== 'completed' ? 'partial' : 'complete',
      );
    }
    if (isContinuationBoundary) {
    } else if (!isSilentStopDone) {
      deps.agentInputCoordinatorHolder?.onTurnEvent(session.id, 'done', undefined, undefined, {
        sessionTurnGeneration: event.sessionTurnGeneration,
        sessionInstanceId: event.sessionInstanceId,
      });
    } else {
      deps.sessionTurnActivityTracker.setSessionInTurn(session.id, true);
      noteClaudeSessionTurnState(session.id, true);
      const silentStopDoneAt = Date.now();
      const silentStopTurnOrigin = event.turnOrigin;
      setTimeout(() => {
        void deps.handleSilentStopTurnEnd(
          session,
          silentStopDoneAt,
          silentStopTurnLeaseId!,
          silentStopTurnOrigin,
        );
      }, SILENT_STOP_DECISION_DELAY_MS);
    }
    if (event.turnScope !== 'background' && !isContinuationBoundary) {
      finalCapacityBooking = !isSilentStopDone;
      settleLocalCapacityTurn(session.id, capacityGeneration);
    }
  }
  let isPlannedUpgradeClose = false;
  let isRemoteAuthRetry = false;
  let isGatewayProxyTokenRecovery = false;
  if (isTerminalTurnErrorEvent(event)) {
    settleLocalCapacityTurn(session.id, capacityGeneration);
    finalizeTurnChangeSet(session.id, null, 'partial');
    settleAutoResumeAttemptOnTerminalError(deps, session, event);
    shouldMarkTurnTerminalIdleAfterBroadcast = true;
    if (event.source === 'claude-code') {
      deps.productTurnWallClockTracker.cancelPendingContinuation(session.id);
    }
    const { errData, message: terminalErrorMessage, signals: terminalErrorSignals } =
      readTerminalTurnErrorSignals(attributedEvent, broadcastEvent, {
        providerId: getSessionProvider(session.id),
        hasRecoverableSessionContext:
          session.resumedFromNativeSession === true ||
          deps.interruptedTurnAutoResumeGuard.hasObservedProgress?.(session.id) === true,
      });
    isPlannedUpgradeClose =
      errData?.reason === 'remote_daemon_closed' && isCcMgrUpgradeInFlight(session.id);
    if (errData?.reason !== ACP_ACTION_REQUIRED_REASON && errData?.reason !== ACP_POLICY_REFUSAL_REASON) {
      isRemoteAuthRetry = deps.isRemoteAuthRetryErrorEvent(session, event);
      isGatewayProxyTokenRecovery = deps.isGatewayProxyTokenRecoveryErrorEvent(session.id, event);
    }
    if (isPlannedUpgradeClose) {
      deps.agentInputCoordinatorHolder?.noteSuppressedTerminalError(session.id, {
        generation: event.sessionTurnGeneration,
        reason: 'remote_daemon_closed',
        instanceId: event.sessionInstanceId ?? session.instanceId,
      });
    } else {
      deps.agentInputCoordinatorHolder?.onTurnEvent(
        session.id,
        'error',
        terminalErrorMessage,
        terminalErrorSignals,
        {
          sessionTurnGeneration: event.sessionTurnGeneration,
          sessionInstanceId: event.sessionInstanceId,
        },
      );
    }
  }
  const eventAgentMeta = (attributedEvent as { agentMeta?: AgentMeta | null }).agentMeta ?? null;
  if (eventAgentMeta && event.turnScope !== 'background') noteAgentMeta(session.id, eventAgentMeta);

  deps.agentInputCoordinatorHolder?.noteDirectAcpLeadToolEvent?.(session.id, event);
  noteAutoResumeProgress(deps, session, event);
  return {
    event,
    attributedEvent,
    botTaskResultInputIds,
    pluginTargetInputIds,
    activeInputId,
    terminalDeliveredTurn,
    pendingSilentHandoff,
    groupLaneInputClientId,
    stoppedTurnSettled,
    pendingSteerAcceptance,
    groupLaneInputClientIds: activeInputId ? terminalInputIds : undefined,
    broadcastEvent,
    eventAgentMeta,
    pendingContextSnapshot,
    pendingCodexAccountUsageSnapshot,
    shouldMarkTurnStatusIdleAfterBroadcast,
    shouldMarkTurnTerminalIdleAfterBroadcast,
    completedTurnWallClockMs,
    capacityGeneration,
    finalCapacityBooking,
    isContinuationBoundary,
    isPlannedUpgradeClose,
    isRemoteAuthRetry,
    isGatewayProxyTokenRecovery,
  };
}

export type PreparedSessionEvent = NonNullable<ReturnType<typeof prepareSessionEvent>>;
