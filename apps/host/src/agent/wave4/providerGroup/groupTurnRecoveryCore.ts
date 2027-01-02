import type { AgentInputCoordinator, AgentInputCoordinatorDeps, AutoRetryOutcome } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { providerGroupSwitchCause } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import type { ProviderGroupTurnErrorHooks } from '../../../../../desktop/src/main/provider-group/service.js';
import type { AutoResumeInfo } from '../../../../../desktop/src/shared/agentInputQueue.js';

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
    | 'isRecoveryLeaseCurrent' | 'rearmUsageLimitWait' | 'cancelUsageLimitWait' | 'continueAfterProviderGroupRecovery'>;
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
  continueSession(sessionId: string, token: number, info: AutoResumeInfo): Promise<AutoRetryOutcome>;
  cancelContinue(sessionId: string, token: number): void;
}

export interface HostGroupTurnRecovery {
  providerGroupSwitchCandidate: CandidateCallback;
  onUsageLimitedTurnError: UsageLimitedCallback;
  lease: HostGroupRecoveryLeasePorts;
  retireRuns(): void;
  dispose(): void;
}

interface Run {
  token: number;
  rearmedToken?: number;
  owner: string;
  generation: number;
  alive: boolean;
  retired: boolean;
  budgetHeld: boolean;
  budget: HostGroupTurnRecoveryPorts['budget'];
  pendingRun?: SchedulerRecoveryPending;
  stopTimer?: () => void;
}

interface Preparation {
  holdId: number | null;
  holdReleased: boolean;
  waited: boolean;
  budgetHeld: boolean;
  budgetReleased: boolean;
  pendingSettled: boolean;
  budget: HostGroupTurnRecoveryPorts['budget'];
  pendingRun?: SchedulerRecoveryPending;
  run?: Run;
  stopTimer?: () => void;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function createHostGroupTurnRecovery(ports: HostGroupTurnRecoveryPorts): HostGroupTurnRecovery {
  const runs = new Map<string, Run>();
  const timers = new Set<unknown>();
  const { held } = ports;
  let disposed = false;

  const current = (run: Run) => run.owner === ports.ownerKey() && run.generation === ports.holdGeneration();
  const active = (run: Run) => !disposed && !run.retired && current(run);
  const fresh = (run: Run | undefined): run is Run => {
    if (disposed || !run?.alive || run.retired) return false;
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
  const releaseRunBudget = (sessionId: string, run: Run) => {
    if (!run.budgetHeld) return;
    run.budgetHeld = false;
    if (!current(run) && run.budget === ports.budget) return;
    run.budget.release(sessionId);
  };
  const safeReleaseRunBudget = (sessionId: string, run: Run) => {
    try { releaseRunBudget(sessionId, run); }
    catch (error) {
      ports.log.warn('provider group: releasing retired recovery budget failed', { sessionId, error: message(error) });
    }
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
      if (token !== null) {
        run.token = token;
        run.rearmedToken = token;
      }
      return token;
    },
    continueSession: async (sessionId, token, info) => {
      const run = runs.get(sessionId);
      return fresh(run) && run.rearmedToken === token
        ? await ports.coordinator.continueAfterProviderGroupRecovery(sessionId, token, info) : 'superseded';
    },
    cancelContinue: (sessionId, token) => {
      if (disposed) return;
      const run = runs.get(sessionId);
      if (!run || run.retired || run.generation !== ports.holdGeneration() || run.rearmedToken !== token) return;
      run.rearmedToken = undefined;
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
    if (disposed) return;
    const prep: Preparation = {
      holdId: null,
      holdReleased: false,
      waited: false,
      budgetHeld: providerGroupOnly === true,
      budgetReleased: false,
      pendingSettled: false,
      budget: ports.budget,
    };
    try {
      handleTurnError(sessionId, signals, item, candidateToken, providerGroupOnly, prep);
    } catch (error) {
      ports.log.warn('provider group: preparing a failed turn did not complete', { sessionId, error: message(error) });
      abandonPreparation(sessionId, signals, candidateToken, providerGroupOnly, prep);
    }
  };

  const releasePrepBudget = (sessionId: string, prep: Preparation): void => {
    if (prep.budgetReleased) return;
    prep.budgetReleased = true;
    prep.budgetHeld = false;
    if (prep.run) prep.run.budgetHeld = false;
    prep.budget.release(sessionId);
  };

  const abandonPreparation = (sessionId: string, signals: Signals, candidateToken: number,
    providerGroupOnly: true | undefined, prep: Preparation): void => {
    prep.stopTimer?.();
    const runStillHeld = prep.run ? prep.run.budgetHeld : true;
    if (prep.run) {
      prep.run.alive = false;
      prep.run.retired = true;
      prep.run.budgetHeld = false;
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
      if (!prep.budgetReleased) prep.budgetHeld = true;
      if (!prep.holdReleased) {
        prep.holdReleased = true;
        held.release(sessionId, holdId);
      }
    }
    if (prep.waited) return;
    if (runStillHeld && prep.budgetHeld) releasePrepBudget(sessionId, prep);
    if (!providerGroupOnly) wait(sessionId, signals, candidateToken, undefined, prep.pendingRun);
    else if (prep.pendingRun && !prep.pendingSettled) {
      prep.pendingSettled = true;
      try { ports.scheduler?.settleGroupPending(sessionId, prep.pendingRun, candidateToken); }
      catch (error) {
        ports.log.warn('provider group: settling abandoned scheduler run failed', { sessionId, error: message(error) });
      }
    }
  };

  const handleTurnError = (sessionId: string, signals: Signals, item: Item, candidateToken: number,
    providerGroupOnly: true | undefined, prep: Preparation): void => {
    const budget = prep.budget;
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
    if (!providerGroupOnly && origin?.kind === 'scheduler' && !ports.scheduler) {
      const holdId = ports.coordinator.getProviderGroupSwitchHoldId(sessionId);
      prep.holdId = holdId;
      releaseNow(holdId);
      if (holdId !== null) releasePrepBudget(sessionId, prep);
      waitNow();
      return;
    }
    const schedulerRun = origin?.kind === 'scheduler' ? origin.runId : undefined;
    const pendingRun = ports.scheduler && schedulerRun
      ? ports.scheduler.openUsageLimit(sessionId, schedulerRun, candidateToken, signals.message) : undefined;
    prep.pendingRun = pendingRun;
    const executor = ports.executor();
    if (!providerGroupOnly && origin?.kind !== 'scheduler' && ports.coordinator.scheduledQuotaOrigin(sessionId)) {
      waitNow();
      return;
    }
    const holdId = ports.coordinator.getProviderGroupSwitchHoldId(sessionId);
    prep.holdId = holdId;
    if (!executor || signals.providerGroupUsageLimit || !ports.canRetry(sessionId, signals, ports.isWorker(item))) {
      releaseNow(holdId);
      if (holdId !== null || providerGroupOnly) releasePrepBudget(sessionId, prep);
      if (!providerGroupOnly) waitNow(pendingRun);
      else if (pendingRun) {
        prep.pendingSettled = true;
        ports.scheduler?.settleGroupPending(sessionId, pendingRun, candidateToken);
      }
      return;
    }
    const claim = pendingRun && holdId === null ? budget.claim : undefined;
    const exhausted = claim ? !claim(sessionId) : budget.isExhausted(sessionId);
    if (claim && !exhausted) prep.budgetHeld = true;
    if (!providerGroupOnly && exhausted) {
      releaseNow(holdId);
      if (holdId !== null || prep.budgetHeld) releasePrepBudget(sessionId, prep);
      waitNow(pendingRun);
      return;
    }

    const previous = runs.get(sessionId);
    if (previous) {
      previous.alive = false;
      previous.retired = true;
      previous.stopTimer?.();
      safeReleaseRunBudget(sessionId, previous);
    }
    const run: Run = {
      token: candidateToken,
      owner: ports.ownerKey(),
      generation: ports.holdGeneration(),
      alive: true,
      retired: false,
      budgetHeld: holdId !== null || providerGroupOnly === true || prep.budgetHeld,
      budget,
      pendingRun,
    };
    runs.set(sessionId, run);
    prep.run = run;

    let timer: unknown;
    const stopTimer = () => { if (timer !== undefined) { ports.clearTimer(timer); timers.delete(timer); timer = undefined; } };
    run.stopTimer = stopTimer;
    prep.stopTimer = stopTimer;
    let ended = false;
    let continued = false;
    const end = () => { ended = true; };
    const fallback = (token: number, recovery?: FallbackOptions) => {
      if (ended) return;
      end();
      run.budgetHeld = false;
      if (!active(run)) return;
      if (!providerGroupOnly) wait(sessionId, signals, token, recovery, pendingRun);
    };
    let hooks: ProviderGroupTurnErrorHooks = {
      fallback,
      continuing: () => { continued = true; run.budgetHeld = false; stopTimer(); },
      resumed: () => {
        end();
        run.budgetHeld = false;
        run.rearmedToken = undefined;
        if (holdId !== null && active(run)) held.discard(sessionId, holdId);
      },
    };

    if (holdId !== null) {
      const armTimer = () => {
        stopTimer();
        timer = ports.setTimer(() => {
          timers.delete(timer);
          timer = undefined;
          run.alive = false;
          if (!active(run)) return;
          const worker = held.hasWorkerTerminal(sessionId, holdId);
          held.release(sessionId, holdId);
          if (worker) held.noteUserAction(sessionId);
        }, ports.holdMaxMs);
        timers.add(timer);
      };
      const transfer = (token: number) => {
        run.budgetHeld = false;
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
        beforeFallback: () => { run.budgetHeld = false; if (!ended && active(run)) held.release(sessionId, holdId); },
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
      if (continued || ended) { run.budgetHeld = false; return; }
      if (!active(run)) { end(); run.budgetHeld = false; return; }
      releaseRunBudget(sessionId, run);
      fallback(run.token);
    }).finally(() => {
      stopTimer();
      run.alive = false;
      run.budgetHeld = false;
      if (runs.get(sessionId) === run) runs.delete(sessionId);
      const live = active(run);
      if (pendingRun) {
        if (live) ports.scheduler?.settleGroupPending(sessionId, pendingRun, candidateToken);
        else if (!disposed) endStaleSchedulerRun(sessionId, pendingRun);
      }
      if (holdId !== null && live) held.release(sessionId, holdId);
    });
  };

  const retireRuns = () => {
    for (const timer of timers) ports.clearTimer(timer);
    timers.clear();
    const activeRuns = [...runs.entries()];
    runs.clear();
    for (const [, run] of activeRuns) {
      run.alive = false;
      run.retired = true;
      run.stopTimer?.();
    }
    if (disposed) {
      for (const [, run] of activeRuns) run.budgetHeld = false;
      return;
    }
    for (const [sessionId, run] of activeRuns) {
      safeReleaseRunBudget(sessionId, run);
      if (run.pendingRun) {
        try { endStaleSchedulerRun(sessionId, run.pendingRun); }
        catch (error) {
          ports.log.warn('provider group: settling retired scheduler run failed', { sessionId, error: message(error) });
        }
      }
    }
  };

  return {
    providerGroupSwitchCandidate,
    onUsageLimitedTurnError,
    lease,
    retireRuns,
    dispose() {
      disposed = true;
      retireRuns();
    },
  };
}
