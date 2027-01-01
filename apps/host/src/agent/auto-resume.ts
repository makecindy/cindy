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
  type UserMessageDurableWrite,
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
  onScheduledStartupRejected?: InterruptedTurnAutoResumeHookPorts<Session>['onScheduledStartupRejected'];
  readModelGroupInputMode?: (createOpts: object) => 'enabled' | 'disabled' | undefined;
  onTakeoverReleased?(sessionId: string, reason?: 'error-surfaced' | 'abandoned'): void;
  onSuppressedErrorSurfaced?(sessionId: string, detail?: unknown): void;
  isCurrent?(): boolean;
  isProfileHeld(): boolean;
  recovery?: HostAutoResumeRecoveryPorts;
  log: AutoResumeLog;
}

export interface HostAutoResumeRecoveryPorts {
  usage?: { noteUserAction(sessionId: string): void; noteProgress?(sessionId: string): void };
  held?: {
    errors: { stash(sessionId: string, holdId: number, detail: unknown): void };
    terminals: { stash(sessionId: string, holdId: number, detail: unknown): void };
    settleContinuation(sessionId: string, dispatched: boolean, restoredRecovery?: boolean): void;
  };
  scheduler?: {
    begin(sessionId: string, runId: string, attemptToken: number, error?: string): void;
    get(sessionId: string): {
      runId: string;
      attemptToken: number;
      usageLimitToken?: number;
      networkRecoveryToken?: number;
      retryClientId?: string;
    } | undefined;
    notifyFailed(sessionId: string, runId: string, attemptToken?: number): void;
    failPending(sessionId: string, attemptToken?: number): void;
    finishScheduledUsageLimitWait(sessionId: string, retryClientId: string | undefined): void;
    bindRetryDispatch(
      sessionId: string,
      runId: string,
      attemptToken: number,
      clientId: string,
      autoResume: boolean,
      turn: { sessionInstanceId: string; turnGeneration: number },
    ): (() => void) | undefined;
    clear(sessionId: string, runId: string, attemptToken?: number): void;
    isAutoResumePending(
      sessionId: string,
      runId: string,
      turn?: { sessionInstanceId?: string; turnGeneration?: number },
    ): boolean;
    onAutoResumeFailed(
      sessionId: string,
      runId: string,
      failed: (error?: string, stopped?: true) => void,
      quotaWait?: { start(): void; resume(): boolean },
    ): () => void;
    cancelAutoResume(sessionId: string, runId: string): boolean;
  };
  providerGroupService?(): { noteUserAction(sessionId: string, ownReconnectRecoverySignal?: AbortSignal): void } | null | undefined;
  resumeQuotaWait?: InterruptedTurnAutoResumeHookPorts<Session>['resumeQuotaWait'];
  resumeNetworkWait?: InterruptedTurnAutoResumeHookPorts<Session>['resumeNetworkWait'];
  scheduledQuotaInputs?: InterruptedTurnAutoResumeHookPorts<Session>['scheduledQuotaInputs'];
}

const UNCHANGED_ROUTE: RuntimeFallbackResult<Session> = { session: null, outcome: 'unchanged' };

type SchedulerAutoResumeFailureListener = (error?: string, stopped?: true) => void;
type SchedulerQuotaWaitHooks = { start(): void; resume(): boolean };

export function createHostAutoResume(ports: HostAutoResumePorts) {
  const recovery: HostAutoResumeRecoveryPorts = ports.recovery ?? {};
  const live = () => ports.isCurrent?.() !== false;
  const recoveryScheduler = recovery.scheduler ?? null;
  const fallbackScheduler = recoveryScheduler ? null : createSchedulerAutoResume();
  const ownedRuns = new Map<string, { runId: string; attemptToken: number }>();
  const schedulerAutoResume = recoveryScheduler
    ? {
        begin(sessionId: string, runId: string, attemptToken: number, error?: string) {
          if (!live()) return;
          ownedRuns.set(sessionId, { runId, attemptToken });
          recoveryScheduler.begin(sessionId, runId, attemptToken, error);
        },
        bindDispatch(
          sessionId: string,
          runId: string,
          attemptToken: number,
          turn: { sessionInstanceId: string; turnGeneration: number },
        ) {
          if (!live()) return undefined;
          return recoveryScheduler.bindRetryDispatch(sessionId, runId, attemptToken, '', true, turn);
        },
        settleDispatched(sessionId: string, runId: string, attemptToken: number) {
          if (!live()) return;
          const owned = ownedRuns.get(sessionId);
          if (owned?.runId === runId && owned.attemptToken === attemptToken) ownedRuns.delete(sessionId);
          const pending = recoveryScheduler.get(sessionId);
          if (pending && pending.usageLimitToken === undefined && pending.networkRecoveryToken === undefined) {
            recoveryScheduler.clear(sessionId, runId, attemptToken);
          }
        },
        isPending: (sessionId: string, runId: string, turn?: { sessionInstanceId?: string; turnGeneration?: number }) =>
          recoveryScheduler.isAutoResumePending(sessionId, runId, turn),
        fail(sessionId: string, attemptToken?: number) {
          if (!live()) return;
          const owned = ownedRuns.get(sessionId);
          if (attemptToken !== undefined) {
            if (!owned || owned.attemptToken !== attemptToken) return;
            ownedRuns.delete(sessionId);
            recoveryScheduler.notifyFailed(sessionId, owned.runId, attemptToken);
            return;
          }
          ownedRuns.delete(sessionId);
          recoveryScheduler.failPending(sessionId);
        },
        onFailed: (
          sessionId: string,
          runId: string,
          listener: SchedulerAutoResumeFailureListener,
          quotaWait?: SchedulerQuotaWaitHooks,
        ) => recoveryScheduler.onAutoResumeFailed(sessionId, runId, listener, quotaWait),
      }
    : {
        begin(sessionId: string, runId: string, attemptToken: number, error?: string) {
          if (!live()) return;
          ownedRuns.set(sessionId, { runId, attemptToken });
          fallbackScheduler!.begin(sessionId, runId, attemptToken, error);
        },
        bindDispatch: (
          sessionId: string,
          runId: string,
          attemptToken: number,
          turn: { sessionInstanceId: string; turnGeneration: number },
        ) => fallbackScheduler!.bindDispatch(sessionId, runId, attemptToken, turn),
        settleDispatched(sessionId: string, runId: string, attemptToken: number) {
          const owned = ownedRuns.get(sessionId);
          if (owned?.runId === runId && owned.attemptToken === attemptToken) ownedRuns.delete(sessionId);
          fallbackScheduler!.settleDispatched(sessionId, runId, attemptToken);
        },
        isPending: (sessionId: string, runId: string, turn?: { sessionInstanceId?: string; turnGeneration?: number }) =>
          fallbackScheduler!.isPending(sessionId, runId, turn),
        fail(sessionId: string, attemptToken?: number) {
          if (attemptToken === undefined || ownedRuns.get(sessionId)?.attemptToken === attemptToken) {
            ownedRuns.delete(sessionId);
          }
          fallbackScheduler!.fail(sessionId, attemptToken);
        },
        onFailed: (
          sessionId: string,
          runId: string,
          listener: SchedulerAutoResumeFailureListener,
          _quotaWait?: SchedulerQuotaWaitHooks,
        ) => fallbackScheduler!.onFailed(sessionId, runId, error => listener(error)),
      };
  const finalizeOrcaTerminal = (sessionId: string, payload: OrcaSuppressedTerminal, restoredRecovery = false) => {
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
  };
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
      finalizeOrcaSuppressedTerminal: finalizeOrcaTerminal,
      finalizeBotGroupSuppressedTerminal: undefined,
      markOutcome: (sessionId, clientId, outcome) => { void ports.history(sessionId).markAutoResumeOutcome(sessionId, clientId, outcome); },
      abandonTakeover: (sessionId, message, attemptToken, persistId, errorInstanceId) => {
        ports.coordinator().abandonAutoResume(sessionId, message, attemptToken, persistId, errorInstanceId);
        ports.onTakeoverReleased?.(sessionId, 'abandoned');
      },
      onAutoResumeFailed: (sessionId, attemptToken) => {
        if (!live()) return;
        schedulerAutoResume.fail(sessionId, attemptToken);
      },
      log: (message, fields) => ports.log.debug(message, fields),
    }),
    restoreAutoResumeRecovery: (sessionId, clientId, attemptToken) =>
      ports.coordinator().restoreAutoResumeRecovery(sessionId, clientId, attemptToken) === true,
    finishScheduledUsageLimitWait: (sessionId, retryClientId) => {
      if (!live()) return;
      recovery.scheduler?.finishScheduledUsageLimitWait(sessionId, retryClientId);
    },
    settleProviderGroupContinuation: (sessionId, dispatched, restoredRecovery) => recovery.held?.settleContinuation(sessionId, dispatched, restoredRecovery),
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
    resumeQuotaWait: recovery.resumeQuotaWait,
    resumeNetworkWait: recovery.resumeNetworkWait,
    workerInputs: ports.workerInputs,
    scheduledQuotaInputs: recovery.scheduledQuotaInputs,
    rearmScheduledModelPreparation: ports.rearmScheduledModelPreparation,
    onScheduledStartupRejected: ports.onScheduledStartupRejected,
    observeSleepDecision: undefined,
    sleepGate: OFF_SLEEP_WORK_GATE,
    isLocalSleepExecution: undefined,
    canSwitchAccountNow: undefined,
    saveTurnStartedAtForDeferred: sessionId => ports.history(sessionId).saveTurnStartedAtForDeferred(sessionId),
    beginSchedulerAutoResume: (sessionId, runId, attemptToken, error) => {
      if (!live()) return;
      schedulerAutoResume.begin(sessionId, runId, attemptToken, error);
    },
    getStableSessionForTurnBoundary: sessionId => ports.getSession(sessionId) ?? null,
    pendingContinuationOnlyAutoResumeRebuilds: new WeakMap<Session, number>(),
    pendingRuntimeRebuildAutoResumes: new WeakMap<Session, number>(),
    closeSessionForRebuild: ports.closeSessionForRebuild,
    maybeApplySessionRuntimeFallback: ports.maybeApplySessionRuntimeFallback ?? (async () => UNCHANGED_ROUTE),
    pendingSessionRuntimeFallbackRebuilds,
    providerGroupHeldErrors: { stash: (sessionId, holdId, detail) => recovery.held?.errors.stash(sessionId, holdId, detail) },
    providerGroupHeldTerminals: { stash: (sessionId, holdId, detail) => recovery.held?.terminals.stash(sessionId, holdId, detail) },
    pendingSchedulerAutoResumeRunBySession: { get: sessionId => recovery.scheduler?.get(sessionId) },
    notifySchedulerAutoResumeFailed: (sessionId, runId, attemptToken) => {
      if (!live()) return;
      const owned = ownedRuns.get(sessionId);
      if (owned?.runId === runId && (attemptToken === undefined || owned.attemptToken === attemptToken)) {
        ownedRuns.delete(sessionId);
      }
      recovery.scheduler?.notifyFailed(sessionId, runId, attemptToken);
    },
    autoResumeAttemptToken,
    log: ports.log,
  }));
  const createUserMessage: UserMessageDurableWrite = (sessionId, message, opts) => {
    const history = ports.history(sessionId);
    return createUserMessageDurableWrite(explicitPorts<UserMessageDurableWritePorts>({
      autoResumeBookkeeping, silentStopAutoResumeGuard, interruptedTurnAutoResumeGuard,
      usageLimitAutoResume: { noteUserAction: sessionId => recovery.usage?.noteUserAction(sessionId) },
      startFallbackTurn: startSessionRuntimeFallbackTurn,
      getProviderGroupService: () => recovery.providerGroupService?.() ?? null,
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
      if (recoveryScheduler) {
        if (!live()) return false;
        const cancelled = recoveryScheduler.cancelAutoResume(sessionId, runId);
        if (cancelled) {
          if (recoveryScheduler.get(sessionId)?.runId === runId) {
            autoResumeBookkeeping.teardown(sessionId);
          }
          if (ownedRuns.get(sessionId)?.runId === runId) ownedRuns.delete(sessionId);
        }
        return cancelled;
      }
      if (!schedulerAutoResume.isPending(sessionId, runId)) return false;
      autoResumeBookkeeping.teardown(sessionId);
      return true;
    },
    disposeOwnedSchedulerRuns() {
      for (const [sessionId, owned] of [...ownedRuns]) {
        ownedRuns.delete(sessionId);
        try {
          if (recoveryScheduler) recoveryScheduler.notifyFailed(sessionId, owned.runId, owned.attemptToken);
          else fallbackScheduler!.fail(sessionId, owned.attemptToken);
        } catch (error) {
          ports.log.warn('disposing owned scheduler auto-resume run failed', {
            sessionId,
            runId: owned.runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
    usageLimitAutoResume: recovery.usage,
    createUserMessage,
    heldRecovery: {
      stashSuppressedError: (sessionId: string, detail: Parameters<typeof autoResumeBookkeeping.stashSuppressedError>[1], attemptToken: number) =>
        autoResumeBookkeeping.stashSuppressedError(sessionId, detail, attemptToken),
      stashOrcaSuppressedTerminal: (sessionId: string, terminal: OrcaSuppressedTerminal) =>
        autoResumeBookkeeping.stashOrcaSuppressedTerminal(sessionId, terminal),
      deliverOrcaTerminal: finalizeOrcaTerminal,
      settleFailure: (sessionId: string) => { ports.productTurn?.()?.settleDeferred(sessionId); },
      teardown: (sessionId: string) => autoResumeBookkeeping.teardown(sessionId),
      budget: interruptedTurnAutoResumeGuard,
    },
    resetForExplicitStop(sessionId: string) {
      silentStopAutoResumeGuard.noteSessionReset(sessionId);
      interruptedTurnAutoResumeGuard.noteSessionReset(sessionId);
      autoResumeBookkeeping.teardown(sessionId);
      ports.productTurn?.()?.stopped(sessionId);
    },
  };
}

export type HostAutoResume = ReturnType<typeof createHostAutoResume>;
