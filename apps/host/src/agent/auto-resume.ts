import { OFF_SLEEP_WORK_GATE } from '../../../desktop/src/main/sleepAware.js';
import type { Session } from '@cindy/maker-core';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import { createAutoResumeRuntime, type AutoResumeRuntimePorts } from '../../../desktop/src/main/maker-ipc/autoResumeRuntime.ts';
import {
  createInterruptedTurnAutoResumeHooks,
  type InterruptedTurnAutoResumeHookPorts,
} from '../../../desktop/src/main/maker-ipc/interruptedTurnAutoResumeHooks.ts';
import {
  createUserMessageDurableWrite,
  type UserMessageDurableWritePorts,
} from '../../../desktop/src/main/maker-ipc/userMessageDurableWrite.ts';
import type { RuntimeFallbackResult } from '../../../desktop/src/main/maker-ipc/botCandidateRecovery.ts';
import type { OrcaSuppressedTerminal, SuppressedTurnError } from '../../../desktop/src/main/maker-ipc/autoResumeBookkeeping.ts';
import {
  rebaseRestoredWorkerTerminal,
  type OrcaTeamService,
  type WorkerTerminalTurnCapture,
} from '../../../desktop/src/main/maker-ipc/orcaTeamService.ts';
import { readInterruptedTurnAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/interruptedTurnAutoResumeSettingsCore.ts';
import { readSilentStopAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/silentStopAutoResumeSettingsCore.ts';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.ts';
import { startSessionRuntimeFallbackTurn } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { explicitPorts } from './explicit-ports.ts';
import type { HostProductTurn } from './product-turn.ts';
import { createSchedulerAutoResume } from './scheduler-auto-resume.ts';

type CreateDbMessage = UserMessageDurableWritePorts['createDbMessage'];

export interface AutoResumeHistory {
  onTurnErrorEvent(sessionId: string, data: SuppressedTurnError, agentMeta: null): unknown;
  markAutoResumeOutcome(sessionId: string, clientId: string | undefined, outcome: 'succeeded' | 'failed'): Promise<boolean>;
  saveTurnStartedAtForDeferred(sessionId: string): void;
  getLastAssistantTranscriptUuid(sessionId: string): string | undefined;
  getSessionDbAgentKind(sessionId: string): ReturnType<UserMessageDurableWritePorts['getSessionDbAgentKind']>;
  enqueueDurableWrite: UserMessageDurableWritePorts['enqueueDurableWrite'];
}

type AutoResumeLog = InterruptedTurnAutoResumeHookPorts<Session>['log'];

export interface HostAutoResumePorts {
  userDataDir(): string;
  coordinator(): AgentInputCoordinator;
  history(sessionId: string): AutoResumeHistory;
  getSession(sessionId: string): Session | null | undefined;
  closeSessionForRebuild?(sessionId: string): Promise<void>;
  createDbMessage: CreateDbMessage;
  productTurn?(): HostProductTurn | null;
  getOrcaTeam?(): OrcaTeamService | undefined;
  workerInputs?: { has(createOpts: object): boolean };
  maybeApplySessionRuntimeFallback?: InterruptedTurnAutoResumeHookPorts<Session>['maybeApplySessionRuntimeFallback'];
  pendingSessionRuntimeFallbackRebuilds?: InterruptedTurnAutoResumeHookPorts<Session>['pendingSessionRuntimeFallbackRebuilds'];
  rearmScheduledModelPreparation: InterruptedTurnAutoResumeHookPorts<Session>['rearmScheduledModelPreparation'];
  readModelGroupInputMode?: (createOpts: object) => 'enabled' | 'disabled' | undefined;
  onTakeoverReleased?(sessionId: string, reason?: 'error-surfaced' | 'abandoned'): void;
  onSuppressedErrorSurfaced?(sessionId: string, detail?: unknown): void;
  isProfileHeld(): boolean;
  log: AutoResumeLog;
}

const UNCHANGED_ROUTE: RuntimeFallbackResult<Session> = { session: null, outcome: 'unchanged' };

export function createHostAutoResume(ports: HostAutoResumePorts) {
  const schedulerAutoResume = createSchedulerAutoResume();
  const fallbackSettings = createSessionRuntimeFallbackSettingsFile(() => ports.userDataDir());
  const runtime = createAutoResumeRuntime(explicitPorts<AutoResumeRuntimePorts>({
    isSilentStopAutoResumeEnabled: () => readSilentStopAutoResumeSettingsFrom(ports.userDataDir()).enabled,
    isInterruptedTurnAutoResumeEnabled: () =>
      readInterruptedTurnAutoResumeSettingsFrom(ports.userDataDir()).enabled || fallbackSettings.read().enabled,
    guardLog: { debug: ports.log.debug, warn: ports.log.warn },
    bookkeeping: explicitPorts<AutoResumeRuntimePorts['bookkeeping']>({
      persistSuppressedError: (sessionId, detail) => {
        ports.history(sessionId).onTurnErrorEvent(sessionId, detail, null);
        ports.onTakeoverReleased?.(sessionId, 'error-surfaced');
      },
      surfaceSuppressedError: (sessionId, detail) => { ports.productTurn?.()?.settleDeferred(sessionId); ports.onSuppressedErrorSurfaced?.(sessionId, detail); },
      finalizeOrcaSuppressedTerminal: (sessionId, payload: OrcaSuppressedTerminal, restoredRecovery = false) => {
        const team = ports.getOrcaTeam?.();
        if (!team) return;
        const original = payload.capture as WorkerTerminalTurnCapture | undefined;
        const capture = restoredRecovery ? rebaseRestoredWorkerTerminal(original, ports.getSession(sessionId)) : original;
        team.noteWorkerProductTerminal(original);
        void team.handleWorkerTerminalTurn({
          sessionId,
          status: payload.status,
          finalText: payload.finalText,
          diagnostic: payload.diagnostic,
          capture,
        }).catch(error => ports.log.warn('finalize suppressed orca terminal failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        }));
      },
      finalizeBotGroupSuppressedTerminal: undefined,
      markOutcome: (sessionId, clientId, outcome) => { void ports.history(sessionId).markAutoResumeOutcome(sessionId, clientId, outcome); },
      abandonTakeover: (sessionId, message, attemptToken, persistId, errorInstanceId) => {
        ports.coordinator().abandonAutoResume(sessionId, message, attemptToken, persistId, errorInstanceId);
        ports.onTakeoverReleased?.(sessionId, 'abandoned');
      },
      onAutoResumeFailed: (sessionId, attemptToken) => schedulerAutoResume.fail(sessionId, attemptToken),
      log: (message, fields) => ports.log.debug(message, fields),
    }),
    restoreAutoResumeRecovery: (sessionId, clientId, attemptToken) =>
      ports.coordinator().restoreAutoResumeRecovery(sessionId, clientId, attemptToken) === true,
    finishScheduledUsageLimitWait: () => {},
    settleProviderGroupContinuation: () => {},
  }));
  const { interruptedTurnAutoResumeGuard, silentStopAutoResumeGuard, autoResumeBookkeeping, autoResumeAttemptToken } = runtime;
  const pendingSessionRuntimeFallbackRebuilds = ports.pendingSessionRuntimeFallbackRebuilds ?? new WeakMap<Session, number>();
  const hooks = createInterruptedTurnAutoResumeHooks<Session>(explicitPorts<InterruptedTurnAutoResumeHookPorts<Session>>({
    inputCoordinator: {
      isExecutionPaused: sessionId => ports.coordinator().isExecutionPaused(sessionId),
      isAutoResumeAttemptCurrent: (sessionId, attemptToken) => ports.coordinator().isAutoResumeAttemptCurrent(sessionId, attemptToken),
      autoRetryLastError: (sessionId, attemptToken, resumeExtra) => ports.isProfileHeld()
        ? Promise.resolve('superseded' as const)
        : ports.coordinator().autoRetryLastError(sessionId, attemptToken, resumeExtra),
    },
    interruptedTurnAutoResumeGuard,
    settlePausedResumeIntoHistory: true,
    autoResumeBookkeeping,
    botFallbackInputs: { has: () => false },
    modelGroupInputs: ports.readModelGroupInputMode
      ? {
          get: (createOpts) => ports.readModelGroupInputMode!(createOpts),
          isInterruptedTurnAutoResumeEnabled: () => readInterruptedTurnAutoResumeSettingsFrom(ports.userDataDir()).enabled,
        }
      : undefined,
    resumeQuotaWait: undefined,
    resumeNetworkWait: undefined,
    workerInputs: ports.workerInputs,
    scheduledQuotaInputs: undefined,
    rearmScheduledModelPreparation: ports.rearmScheduledModelPreparation,
    observeSleepDecision: undefined,
    sleepGate: OFF_SLEEP_WORK_GATE,
    isLocalSleepExecution: undefined,
    canSwitchAccountNow: undefined,
    saveTurnStartedAtForDeferred: sessionId => ports.history(sessionId).saveTurnStartedAtForDeferred(sessionId),
    beginSchedulerAutoResume: schedulerAutoResume.begin,
    getStableSessionForTurnBoundary: sessionId => ports.getSession(sessionId) ?? null,
    pendingContinuationOnlyAutoResumeRebuilds: new WeakMap<Session, number>(),
    pendingRuntimeRebuildAutoResumes: new WeakMap<Session, number>(),
    closeSessionForRebuild: ports.closeSessionForRebuild,
    maybeApplySessionRuntimeFallback: ports.maybeApplySessionRuntimeFallback ?? (async () => UNCHANGED_ROUTE),
    pendingSessionRuntimeFallbackRebuilds,
    providerGroupHeldErrors: { stash: () => {} },
    providerGroupHeldTerminals: { stash: () => {} },
    pendingSchedulerAutoResumeRunBySession: { get: () => undefined },
    notifySchedulerAutoResumeFailed: () => {},
    autoResumeAttemptToken,
    log: ports.log,
  }));
  const createUserMessage: CreateDbMessage = (sessionId, message, opts) => {
    const history = ports.history(sessionId);
    return createUserMessageDurableWrite(explicitPorts<UserMessageDurableWritePorts>({
      autoResumeBookkeeping, silentStopAutoResumeGuard, interruptedTurnAutoResumeGuard,
      usageLimitAutoResume: { noteUserAction: () => {} },
      startFallbackTurn: startSessionRuntimeFallbackTurn,
      getProviderGroupService: () => null,
      enqueueDurableWrite: (label, write) => history.enqueueDurableWrite(label, scope => Promise.resolve()
        .then(() => write(scope)).then(value => ({ value }), (error: unknown) => ({ error })))
        .then(result => { if ('error' in result) throw result.error; return result.value; }),
      getLastAssistantTranscriptUuid: id => history.getLastAssistantTranscriptUuid(id),
      getSessionDbAgentKind: id => history.getSessionDbAgentKind(id),
      createDbMessage: ports.createDbMessage,
    }))(sessionId, message, opts);
  };
  return {
    ...runtime,
    ...hooks,
    schedulerAutoResume,
    cancelSchedulerAutoResume(sessionId: string, runId: string) {
      if (!schedulerAutoResume.isPending(sessionId, runId)) return false;
      autoResumeBookkeeping.teardown(sessionId);
      return true;
    },
    createUserMessage,
    resetForExplicitStop(sessionId: string) {
      silentStopAutoResumeGuard.noteSessionReset(sessionId);
      interruptedTurnAutoResumeGuard.noteSessionReset(sessionId);
      autoResumeBookkeeping.teardown(sessionId);
      ports.productTurn?.()?.stopped(sessionId);
    },
  };
}

export type HostAutoResume = ReturnType<typeof createHostAutoResume>;
