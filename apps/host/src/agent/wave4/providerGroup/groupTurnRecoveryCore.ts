import type { AgentInputCoordinator, AgentInputCoordinatorDeps } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { providerGroupSwitchCause } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import type { ProviderGroupTurnErrorHooks } from '../../../../../desktop/src/main/provider-group/service.js';

import type { HostSchedulerRecoveryRegistry, SchedulerRecoveryPending } from './schedulerRecoveryRegistryCore.js';

type UsageLimitedCallback = NonNullable<AgentInputCoordinatorDeps['onUsageLimitedTurnError']>;
type CandidateCallback = NonNullable<AgentInputCoordinatorDeps['providerGroupSwitchCandidate']>;
type Signals = Parameters<UsageLimitedCallback>[1];
type Item = Parameters<UsageLimitedCallback>[2];
type FallbackOptions = Parameters<NonNullable<ProviderGroupTurnErrorHooks['fallback']>>[1];

export interface HostGroupTurnExecutor {
  mayHandleTurnError(sessionId: string, signals: Signals): boolean;
  onTurnError(sessionId: string, signals: Signals, token: number, hooks: ProviderGroupTurnErrorHooks): Promise<void>;
}

export interface HostGroupTurnRecoveryPorts {
  executor(): HostGroupTurnExecutor | null;
  canRetry(sessionId: string, signals: Signals, worker: boolean): boolean;
  isWorker(item: Item): boolean;
  acceptsAccountsExhausted(item: Item): boolean;
  ownerKey(): string;
  holdGeneration(): number;
  coordinator: Pick<AgentInputCoordinator, 'scheduledQuotaOrigin' | 'getProviderGroupSwitchHoldId'
    | 'setProviderGroupSwitchHoldProgress' | 'resumeAfterProviderGroupDeclined' | 'leaseUsageLimitRecovery'
    | 'isRecoveryLeaseCurrent' | 'rearmUsageLimitWait' | 'cancelUsageLimitWait'>;
  budget: { isExhausted(sessionId: string): boolean; claim?(sessionId: string): boolean; release(sessionId: string): void };
  scheduler: Pick<HostSchedulerRecoveryRegistry, 'openUsageLimit' | 'settleGroupPending' | 'get' | 'notifyFailed'> | null;
  waitForReset(sessionId: string, signals: Signals, token: number, recovery?: FallbackOptions,
    pending?: SchedulerRecoveryPending): Promise<boolean>;
  held: {
    release(sessionId: string, holdId: number): void;
    discard(sessionId: string, holdId: number): void;
    adopt(sessionId: string, holdId: number, attemptToken: number): void;
    hasWorkerTerminal(sessionId: string, holdId: number): boolean;
    noteUserAction(sessionId: string): void;
  };
  holdMaxMs: number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface HostGroupRecoveryLeasePorts {
  leaseRecovery(sessionId: string, token: number): object | null;
  isLeaseCurrent(sessionId: string, lease: object): boolean;
  rearmContinue(sessionId: string, lease: object, resumeAt: number | null): number | null;
  cancelContinue(sessionId: string, token: number): void;
}

export interface HostGroupTurnRecovery {
  providerGroupSwitchCandidate: CandidateCallback;
  onUsageLimitedTurnError: UsageLimitedCallback;
  lease: HostGroupRecoveryLeasePorts;
  dispose(): void;
}

interface Run { token: number; owner: string; generation: number; alive: boolean; retired: boolean }

interface Preparation {
  holdId: number | null;
  holdReleased: boolean;
  waited: boolean;
  budgetHeld: boolean;
  run?: Run;
  stopTimer?: () => void;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function createHostGroupTurnRecovery(ports: HostGroupTurnRecoveryPorts): HostGroupTurnRecovery {
  const runs = new Map<string, Run>();
  const generations = new Map<string, number>();
  const timers = new Set<unknown>();
  const { held } = ports;

  const current = (run: Run) => run.owner === ports.ownerKey() && run.generation === ports.holdGeneration();
  const fresh = (run: Run | undefined): run is Run => {
    if (!run?.alive) return false;
    if (!current(run)) run.alive = false;
    return run.alive;
  };
  const wait = (sessionId: string, signals: Signals, token: number, recovery?: FallbackOptions,
    pending?: SchedulerRecoveryPending) => {
    let started: Promise<boolean>;
    try {
      started = ports.waitForReset(sessionId, signals, token, recovery, pending);
    } catch (error) {
      started = Promise.reject(error);
    }
    started.catch((error: unknown) =>
      ports.log.warn('provider group: waiting for the reset failed', { sessionId, error: message(error) }));
  };
  const endStaleSchedulerRun = (sessionId: string, pending: SchedulerRecoveryPending) => {
    if (ports.scheduler?.get(sessionId) !== pending || !pending.providerGroupPending) return;
    pending.providerGroupPending = false;
    ports.scheduler.notifyFailed(sessionId, pending.runId, pending.attemptToken);
  };

  const lease: HostGroupRecoveryLeasePorts = {
    leaseRecovery: (sessionId, token) => {
      const run = runs.get(sessionId);
      return fresh(run) ? ports.coordinator.leaseUsageLimitRecovery(sessionId, token) : null;
    },
    isLeaseCurrent: (sessionId, recovery) =>
      fresh(runs.get(sessionId)) && ports.coordinator.isRecoveryLeaseCurrent(sessionId, recovery),
    rearmContinue: (sessionId, recovery, resumeAt) => {
      const run = runs.get(sessionId);
      if (!fresh(run)) return null;
      const token = ports.coordinator.rearmUsageLimitWait(sessionId, recovery, resumeAt);
      if (token !== null) run.token = token;
      return token;
    },
    cancelContinue: (sessionId, token) => {
      const generation = generations.get(sessionId);
      if (generation !== undefined && generation !== ports.holdGeneration()) return;
      ports.coordinator.cancelUsageLimitWait(sessionId, token);
    },
  };

  const providerGroupSwitchCandidate: CandidateCallback = (sessionId, signals, item) => {
    try {
      return ports.canRetry(sessionId, signals, ports.isWorker(item))
        && ports.executor()?.mayHandleTurnError(sessionId, signals)
        ? providerGroupSwitchCause(signals, 'run')
        : null;
    } catch (error) {
      ports.log.warn('provider group: candidate check failed', { sessionId, error: message(error) });
      return null;
    }
  };

  const onUsageLimitedTurnError: UsageLimitedCallback = (sessionId, signals, item, candidateToken, providerGroupOnly) => {
    const origin = item.origin;
    if (!providerGroupOnly && origin?.kind === 'scheduler' && !ports.scheduler) {
      wait(sessionId, signals, candidateToken);
      return;
    }
    const schedulerRun = origin?.kind === 'scheduler' ? origin.runId : undefined;
    const pendingRun = ports.scheduler && schedulerRun
      ? ports.scheduler.openUsageLimit(sessionId, schedulerRun, candidateToken, signals.message) : undefined;
    const prep: Preparation = { holdId: null, holdReleased: false, waited: false, budgetHeld: providerGroupOnly === true };
    try {
      handleTurnError(sessionId, signals, item, candidateToken, providerGroupOnly, pendingRun, prep);
    } catch (error) {
      ports.log.warn('provider group: preparing a failed turn did not complete', { sessionId, error: message(error) });
      abandonPreparation(sessionId, signals, candidateToken, providerGroupOnly, pendingRun, prep);
    }
  };

  const abandonPreparation = (sessionId: string, signals: Signals, candidateToken: number,
    providerGroupOnly: true | undefined, pendingRun: SchedulerRecoveryPending | undefined, prep: Preparation): void => {
    prep.stopTimer?.();
    if (prep.run) {
      prep.run.alive = false;
      prep.run.retired = true;
      if (runs.get(sessionId) === prep.run) runs.delete(sessionId);
    }
    let holdId = prep.holdId;
    if (holdId === null) {
      try {
        holdId = ports.coordinator.getProviderGroupSwitchHoldId(sessionId);
      } catch (error) {
        ports.log.warn('provider group: reading the switch hold failed', { sessionId, error: message(error) });
      }
    }
    if (holdId !== null) {
      prep.budgetHeld = true;
      if (!prep.holdReleased) {
        prep.holdReleased = true;
        held.release(sessionId, holdId);
      }
    }
    if (prep.waited) return;
    if (prep.budgetHeld) ports.budget.release(sessionId);
    if (!providerGroupOnly) wait(sessionId, signals, candidateToken, undefined, pendingRun);
    else if (pendingRun) ports.scheduler?.settleGroupPending(sessionId, pendingRun, candidateToken);
  };

  const handleTurnError = (sessionId: string, signals: Signals, item: Item, candidateToken: number,
    providerGroupOnly: true | undefined, pendingRun: SchedulerRecoveryPending | undefined, prep: Preparation): void => {
    const executor = ports.executor();
    const origin = item.origin;
    const waitNow = (pending?: SchedulerRecoveryPending) => {
      prep.waited = true;
      wait(sessionId, signals, candidateToken, undefined, pending);
    };
    const releaseNow = (holdId: number | null) => {
      if (holdId === null) return;
      prep.holdReleased = true;
      held.release(sessionId, holdId);
    };
    if (!providerGroupOnly && origin?.kind !== 'scheduler' && ports.coordinator.scheduledQuotaOrigin(sessionId)) {
      waitNow();
      return;
    }
    const holdId = ports.coordinator.getProviderGroupSwitchHoldId(sessionId);
    prep.holdId = holdId;
    if (!executor || signals.providerGroupUsageLimit || !ports.canRetry(sessionId, signals, ports.isWorker(item))) {
      releaseNow(holdId);
      if (!providerGroupOnly) waitNow(pendingRun);
      else ports.budget.release(sessionId);
      return;
    }
    const claim = pendingRun && holdId === null ? ports.budget.claim : undefined;
    const exhausted = claim ? !claim(sessionId) : ports.budget.isExhausted(sessionId);
    if (claim && !exhausted) prep.budgetHeld = true;
    if (!providerGroupOnly && exhausted) {
      releaseNow(holdId);
      waitNow(pendingRun);
      return;
    }

    const previous = runs.get(sessionId);
    if (previous) { previous.alive = false; previous.retired = true; }
    const run: Run = { token: candidateToken, owner: ports.ownerKey(), generation: ports.holdGeneration(), alive: true, retired: false };
    runs.set(sessionId, run);
    generations.set(sessionId, run.generation);
    prep.run = run;

    let timer: unknown;
    const stopTimer = () => { if (timer !== undefined) { ports.clearTimer(timer); timers.delete(timer); timer = undefined; } };
    prep.stopTimer = stopTimer;
    let ended = false;
    let continued = false;
    const end = () => { ended = true; };
    const fallback = (token: number, recovery?: FallbackOptions) => {
      if (ended) return;
      end();
      if (run.retired || !current(run)) return;
      if (!providerGroupOnly) wait(sessionId, signals, token, recovery, pendingRun);
    };
    let hooks: ProviderGroupTurnErrorHooks = { fallback };

    if (holdId !== null) {
      const armTimer = () => {
        stopTimer();
        timer = ports.setTimer(() => {
          timers.delete(timer);
          timer = undefined;
          run.alive = false;
          if (!current(run)) return;
          const worker = held.hasWorkerTerminal(sessionId, holdId);
          held.release(sessionId, holdId);
          if (worker) held.noteUserAction(sessionId);
        }, ports.holdMaxMs);
        timers.add(timer);
      };
      const transfer = (token: number) => {
        if (ended || !fresh(run)) return false;
        const done = ports.coordinator.resumeAfterProviderGroupDeclined(sessionId, token, signals,
          attemptToken => held.adopt(sessionId, holdId, attemptToken));
        if (done) end();
        return done;
      };
      hooks = {
        ...hooks,
        notHandled: transfer,
        ...(ports.acceptsAccountsExhausted(item) ? { accountsExhausted: transfer } : {}),
        beforeFallback: () => { if (!ended && current(run)) held.release(sessionId, holdId); },
        resumed: () => { end(); if (current(run)) held.discard(sessionId, holdId); },
        reconnecting: (attempt, maxAttempts, options) => {
          if (ended || !fresh(run)) return;
          armTimer();
          ports.coordinator.setProviderGroupSwitchHoldProgress(sessionId, holdId, {
            attempt, maxAttempts, ...(options?.providerRestarting ? { providerRestarting: true as const } : {}),
          });
        },
        switching: () => {
          if (ended || !fresh(run)) return;
          armTimer();
          ports.coordinator.setProviderGroupSwitchHoldProgress(sessionId, holdId, null);
        },
        continuing: () => { continued = true; stopTimer(); },
      };
      armTimer();
    }

    let pending: Promise<void>;
    try {
      pending = executor.onTurnError(sessionId, signals, candidateToken, hooks);
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.catch((error: unknown) => {
      ports.log.warn('provider group: handling a failed turn did not complete', { sessionId, error: message(error) });
      if (continued || ended) return;
      if (!current(run)) { end(); return; }
      if (holdId !== null || providerGroupOnly || prep.budgetHeld) ports.budget.release(sessionId);
      fallback(run.token);
    }).finally(() => {
      stopTimer();
      run.alive = false;
      if (runs.get(sessionId) === run) runs.delete(sessionId);
      const live = current(run);
      if (live && !runs.has(sessionId)) generations.delete(sessionId);
      if (pendingRun) {
        if (live) ports.scheduler?.settleGroupPending(sessionId, pendingRun, candidateToken);
        else endStaleSchedulerRun(sessionId, pendingRun);
      }
      if (holdId !== null && live) held.release(sessionId, holdId);
    });
  };

  return {
    providerGroupSwitchCandidate,
    onUsageLimitedTurnError,
    lease,
    dispose() {
      for (const timer of timers) ports.clearTimer(timer);
      timers.clear();
      for (const run of runs.values()) { run.alive = false; run.retired = true; }
      runs.clear();
      generations.clear();
    },
  };
}
