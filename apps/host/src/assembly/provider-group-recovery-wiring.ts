import type { AgentInputCoordinator, AgentInputCoordinatorDeps } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import type { DeferredTurnErrorRow } from '../../../desktop/src/main/messagePersistBroadcaster.js';
import { isHardOfflineFailure } from '../../../desktop/src/main/maker-ipc/networkRecoveryAutoResume.js';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import type { HostAutoResumeRecoveryPorts } from '../agent/auto-resume.js';
import type { HostNetworkRecoveryCoordinator } from '../agent/hostNetworkRecoveryCore.js';
import type { HostTurnEvidenceSession } from '../agent/wave4/providerGroup/groupTurnEvidenceCore.js';
import type { HostGroupRecoveryLeasePorts } from '../agent/wave4/providerGroup/groupTurnRecoveryCore.js';
import type { HostHeldTurnEndPorts } from '../agent/wave4/providerGroup/heldTurnEndCore.js';
import { createHostNetworkRecoveryAssembly, type HostNetworkRecoveryInputQueue, type HostNetworkRecoverySources } from './host-network-recovery.js';
import { createHostGroupRecoverySupply, type HostGroupRecoverySupplySources } from './provider-group-recovery-supply.js';
import { createHostGroupTurnRecoveryAssembly, type HostGroupTurnRecoverySources } from './provider-group-turn-recovery.js';

export const NOTES = {
  coordinator: 'The coordinator and the hold generation are read from the input queue on every call, because the queue rebuilds its runtime when a profile hold is released.',
  heldPorts: 'The held persist, surface, settleFailure and deliverTerminal ports never throw. One failing session must not stop the rest of settleAll, or skip suspending the usage-limit waits.',
  release: 'The coordinator handed to the supply never throws from releaseProviderGroupSwitchHold. A failed release is logged and reported as not live, so the held error row is still taken and persisted, nothing is left behind for a later hold with the same id, and the rest of settleAll still runs.',
  suspend: 'Suspend settles the held errors first, then always suspends the usage-limit waits, even when settling throws.',
  profileHold: 'beforeProfileHold runs synchronously before the hold generation bumps. afterProfileReopen settles stale entries and late arrivals synchronously, then starts restoreAll with nothing awaited before it, so a hold that arrives during the restore is not undone.',
  owner: 'An owner change does not go through the profile hold. Suspend, drain the task histories so the settled held error rows land under the old owner, and flush the saved waits before the owner key changes, and restore only after the new owner is ready, before queue recovery and the scheduler start. beforeOwnerChange and beforeExit must run before the input queue is stopped, because they close the era of every runtime bound so far and settle owned interrupted-turn scheduler runs before live() turns false or supply.dispose() clears listeners. Until afterOwnerReady no late arrival is written at all, so a runtime that a profile reopen builds while the owner is still changing cannot write one either.',
  restore: 'restoreAll refuses while an owner change is in progress or the profile is held, because restoring lifts the suspension unconditionally.',
  exit: 'Exit suspends, drains the task histories and flushes the saved waits before disposing the supply.',
  settle: 'Owner change and exit run every drain and flush step, and restore runs both the usage-limit restore and the network resume, even when an earlier step throws; each failure is logged and all of them are thrown together at the end, so a failed usage-limit flush or restore never skips the network one.',
  resumeGuard: 'The network resume is checked again after the usage-limit restore is awaited: an owner change that started meanwhile, a hold or a pending owner boundary keeps network recovery suspended, so a late restore never undoes the suspension of a newer owner change.',
  persist: 'A held error row is queued on the history of the runtime that is current when it is settled. The write lands after the hold takes effect, does not go through the IPC write admission, and the runtime drains it before the hold is released.',
  turnEnd: 'Once a held error row has landed and nothing still recovers the task, the open turn marker is closed at the time of the error, as Desktop does after a held error persists. A row that did not land, a newer turn, a continuation still pending or another owner leaves the marker open. Owner change and exit wait for these marker writes.',
  reopen: 'Hold ids restart on the rebuilt coordinator. Entries stashed on an older coordinator are settled once at reopen, before the usage-limit restore and before anything reaches the new coordinator, without releasing a hold on the new coordinator, so a new error with the same hold id is neither swallowed nor replaced by the old one.',
  binding: 'The input queue binds every runtime it builds. Only the runtime that owns the current coordinator stashes into the shared held entries, so an entry is always recorded under the coordinator that holds it.',
  late: 'A held error or worker report that arrives from a runtime the queue already replaced never enters the shared held entries, where it could meet a hold with the same id on the new coordinator. The error row is captured when it arrives and written, or the report delivered, without releasing any hold. While the profile is held for Desktop this waits for the next reopen. It is dropped and logged once an owner change or exit closed the era the runtime was bound in, or when the runtime no longer matches the current database client; the turn marker then stays open for the restart. A late continuation settlement from a replaced runtime is ignored, because reopen already settled it.',
  projection: 'Each projection of the current coordinator reconciles the usage-limit wait, the scheduler run and the held turn end of that task, as Desktop does before it broadcasts. A projection from a replaced coordinator reconciles nothing. A failing reconcile only logs and never breaks the projection.',
  group: 'Group switching is offered only when a group executor is supplied. The candidate and the usage-limit callbacks answer only for the current coordinator; a replaced coordinator gets no candidate and its usage-limit callback is ignored. Worker and accounts-exhausted checks read the runtime that owns the coordinator.',
  network: 'Network recovery is offered only when network sources are supplied. The wiring builds the one Host network recovery assembly from them, on the same queue view, so the coordinator it reads is the very object each runtime and the usage-limit wait hand over. Without network sources the coordinator gets no network callback and the usage-limit wait has no network port, as before.',
  issuer: 'The coordinator that issued a network token is fixed by the caller and never read later. Each runtime gets its own callback bound to its own coordinator, so a late callback from a replaced coordinator only cancels its own token there and never touches a wait with the same number on the rebuilt one. When the usage-limit wait promotes its candidate, the coordinator it promoted on is recorded with the token and handed to the network recovery as the issuer; a token without its record is refused.',
  schedulerNetwork: 'A scheduler run is not kept waiting for the network on the Host, because the Host network recovery cannot yet ask the scheduler run before it continues. Its promoted token is cancelled on the issuing coordinator and the scheduler run fails visibly, the same refusal the coordinator callback gives scheduler inputs.',
  offline: 'The hard-offline memory is a port. Without it, local offline reads as false and a hard-offline failure is not remembered, so only failures that are network errors on their own are promoted.',
  offlineEvidence: 'A hard-offline failure is remembered only while no owner change is in progress and Desktop does not hold the profile, and from the coordinator callback only when it comes from the runtime that owns the current coordinator. A late failure from a runtime a hold or an owner change replaced, or one that arrives during either, is not remembered, so it cannot make a later unrelated failure on the current runtime wait for the network. The usage-limit wait takes the same check, because a reopen during an owner change restores it before the new owner is ready. A current failure the network recovery refuses for another reason is still remembered, since it says something true about the network now.',
  usageNotes: 'A user action reaches the shared usage-limit waits only from the runtime that owns the current coordinator, so a late one from a replaced runtime never ends the wait restored on the rebuilt one.',
  schedulerLive: 'The scheduler run ports handed to auto-resume keep the same live() check as the held ports: begin, clear, fail, finish and binding a retry dispatch reach the registry only from the current coordinator, while reads, failure listeners and cancel pass through as auto-resume uses them.',
  schedulerRetry: 'A scheduler run that waits on a usage-limit or network reset is retried by the queue head or an automatic UI retry. The binding records the claiming client on the registry and clears the run once that client dispatches without a queue-head token. Dispatches that carry a queue-head or auto-resume token are settled by auto-resume, which skips waiting runs, so each run is cleared once. A manual retry still fails the run through auto-resume.',
  networkLifecycle: 'The profile hold suspends network recovery after the held errors settle and releases it after the reopen settled late arrivals, unless an owner change is in progress, which leaves it to the restore after the new owner is ready. An owner change and exit suspend it with the rest and flush its saved waits. The restore after the new owner is ready resumes it, unless the profile is held or the owner boundary is still pending, so the saved waits of the new owner come back and new failures are taken again even when no stable-session event follows; exit closes the assembly. User actions, projections and closed tasks of the current coordinator reach it, a replaced coordinator\'s do not.',
} as const;

type Terminal = { orcaTerminal: unknown; groupTerminal: unknown };
type Log = { warn(message: string, meta?: Record<string, unknown>): void };

export interface HostGroupRecoveryQueue {
  orcaCoordinator(): unknown;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
  captureHeldTurnError(sessionId: string, data: unknown, agentMeta: unknown): DeferredTurnErrorRow | null;
  persistHeldTurnError(sessionId: string, row: DeferredTurnErrorRow): { persistId: string; landed: Promise<boolean>; isCurrent(): boolean };
  drainHistories(): Promise<void>;
}

type SupplySources<T extends Terminal, S extends HostTurnEvidenceSession> = HostGroupRecoverySupplySources<DeferredTurnErrorRow, T, S>;

export interface HostGroupRecoveryRuntime {
  coordinator(): AgentInputCoordinator;
  isOwnerCurrent(): boolean;
  isWorker(item: AgentInputQueuedMessage): boolean;
  acceptsAccountsExhausted(item: AgentInputQueuedMessage): boolean;
}

export interface HostGroupRecoveryBinding {
  recovery: HostAutoResumeRecoveryPorts;
  afterProjection(sessionId: string): void;
  providerGroupSwitchCandidate?: AgentInputCoordinatorDeps['providerGroupSwitchCandidate'];
  onUsageLimitedTurnError?: AgentInputCoordinatorDeps['onUsageLimitedTurnError'];
  onNetworkRecoverableError?: AgentInputCoordinatorDeps['onNetworkRecoverableError'];
  onUserAction?(sessionId: string): void;
  onSessionClosed?(sessionId: string): void;
  onSchedulerQueueHeadRetryClaim: NonNullable<AgentInputCoordinatorDeps['onSchedulerQueueHeadRetryClaim']>;
  onAutoUiRetry(sessionId: string, clientId: string): void;
  onDispatchedRetry(sessionId: string, item: AgentInputQueuedMessage): void;
  onRuntimeStop?(): void;
  onRuntimeReady?(): Promise<boolean> | boolean;
}

export type HostGroupRecoveryNetworkSources = Omit<HostNetworkRecoverySources, 'inputQueue'> & { noteHardOffline?(): void };

export interface HostGroupRecoveryWiringSources<T extends Terminal, S extends HostTurnEvidenceSession>
  extends Omit<SupplySources<T, S>, 'coordinator' | 'runtime' | 'inputQueue' | 'held' | 'turnEnd' | 'usage'> {
  queue(): HostGroupRecoveryQueue;
  usage: Omit<SupplySources<T, S>['usage'], 'network'>;
  network?: HostGroupRecoveryNetworkSources;
  held: Omit<SupplySources<T, S>['held'], 'capture' | 'persist'>;
  turnEnd: Pick<HostHeldTurnEndPorts, 'readMarker' | 'markEnded'>;
  group?: Pick<HostGroupTurnRecoverySources, 'executor' | 'guard'>;
  log: Log;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function quiet<A extends unknown[]>(name: string, log: Log, fn: (...args: A) => void) {
  return (...args: A) => {
    try { fn(...args); }
    catch (error) { log.warn(`provider group held ${name} failed`, { error: errorText(error) }); }
  };
}

function guardRelease(log: Log, promoted: (sessionId: string, token: number, issuer: AgentInputCoordinator) => void) {
  const guarded = new WeakMap<object, AgentInputCoordinator>();
  return (coordinator: AgentInputCoordinator) => {
    const known = guarded.get(coordinator);
    if (known) return known;
    const proxy = new Proxy(coordinator, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'releaseProviderGroupSwitchHold') {
          return (sessionId: string, holdId?: number) => {
            try { return target.releaseProviderGroupSwitchHold(sessionId, holdId); }
            catch (error) { log.warn('provider group held release failed', { error: errorText(error) }); return false; }
          };
        }
        if (key === 'promoteUsageLimitCandidateToNetworkRecovery') {
          return (sessionId: string, usageToken: number) => {
            const token = target.promoteUsageLimitCandidateToNetworkRecovery(sessionId, usageToken);
            if (token !== null) promoted(sessionId, token, target);
            return token;
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    guarded.set(coordinator, proxy);
    return proxy;
  };
}

export function createHostGroupRecoveryWiring<T extends Terminal, S extends HostTurnEvidenceSession>(
  sources: HostGroupRecoveryWiringSources<T, S>,
) {
  const { queue, held, turnEnd, group, network: networkSources, usage, log, ...rest } = sources;
  const issued = new Map<string, { token: number; issuer: AgentInputCoordinator }>();
  const guard = guardRelease(log, (sessionId, token, issuer) => { issued.set(sessionId, { token, issuer }); });
  const current = () => queue().orcaCoordinator() as AgentInputCoordinator;
  let era = 0;
  let ownerChanging = false;
  const network = networkSources ? createHostNetworkRecoveryAssembly({
    ...networkSources,
    isBoundaryPending: () => ownerChanging || networkSources.isBoundaryPending(),
    inputQueue: () => queue() as unknown as HostNetworkRecoveryInputQueue,
  }) : null;
  const asIssuer = (coordinator: AgentInputCoordinator) => coordinator as unknown as HostNetworkRecoveryCoordinator;
  const usageNetwork: SupplySources<T, S>['usage']['network'] = network ? {
    isLocallyOffline: () => networkSources!.isLocallyOffline?.() ?? false,
    noteHardOffline: () => { if (takesOfflineEvidence()) networkSources!.noteHardOffline?.(); },
    onRecoverableError(sessionId, signals, token) {
      const promotion = issued.get(sessionId);
      issued.delete(sessionId);
      if (!promotion || promotion.token !== token) {
        log.warn('provider group network wait without its issuing coordinator refused');
        return Promise.resolve(false);
      }
      const { issuer } = promotion;
      if (issuer.snapshotNetworkRecovery(sessionId, token)?.item.origin?.kind === 'scheduler') {
        issuer.cancelNetworkRecoveryWait(sessionId, token);
        return Promise.resolve(false);
      }
      return network.recovery.onRecoverableError(sessionId, signals, token, asIssuer(issuer));
    },
  } : null;
  const runtimes = new WeakMap<object, HostGroupRecoveryRuntime>();
  const takesOfflineEvidence = () => !ownerChanging && !queue().isHeldForDesktop();
  type Late = { era: number; runtime: HostGroupRecoveryRuntime; name: string; settle(): void };
  const deferred: Late[] = [];
  const persist = quiet('persist', log, (sessionId: string, row: DeferredTurnErrorRow) => {
    const { landed, isCurrent } = queue().persistHeldTurnError(sessionId, row);
    supply.turnEnd.noteLanded(sessionId, landed, row.occurredAt, isCurrent);
  });
  const deliverTerminal = quiet('deliverTerminal', log, held.deliverTerminal);
  const supply = createHostGroupRecoverySupply<DeferredTurnErrorRow, T, S>({
    ...rest,
    usage: { ...usage, network: usageNetwork },
    turnEnd: { ...turnEnd, log },
    coordinator: () => guard(current()),
    inputQueue: { profileHoldGeneration: () => queue().profileHoldGeneration() },
    held: {
      ...held,
      capture: (sessionId, data, agentMeta) => queue().captureHeldTurnError(sessionId, data, agentMeta),
      persist,
      surface: quiet('surface', log, held.surface),
      settleFailure: quiet('settleFailure', log, held.settleFailure),
      deliverTerminal,
    },
  });
  const turns = group ? createHostGroupTurnRecoveryAssembly({
    ...supply.groupSources,
    ...group,
    isWorker: item => runtimes.get(current())?.isWorker(item) ?? false,
    acceptsAccountsExhausted: item => runtimes.get(current())?.acceptsAccountsExhausted(item) ?? false,
    get coordinator() { return guard(current()); },
    inputQueue: { profileHoldGeneration: () => queue().profileHoldGeneration() },
    log,
  }) : null;
  const settleStale = quiet('stale settlement', log, () => supply.held.settleStale());
  const dropped = (late: Pick<Late, 'name'>) => log.warn(`provider group held ${late.name} from a replaced runtime dropped`);
  const valid = (late: Pick<Late, 'era' | 'runtime'>) => !ownerChanging && late.era === era && late.runtime.isOwnerCurrent();
  const settleLate = quiet('late settlement', log, (late: Omit<Late, 'settle'>, prepare: () => (() => void) | null) => {
    if (!valid(late)) { dropped(late); return; }
    const settle = prepare();
    if (!settle) return;
    if (queue().isHeldForDesktop()) deferred.push({ ...late, settle });
    else settle();
  });
  const flushDeferred = quiet('late settlement', log, () => {
    for (const late of deferred.splice(0)) {
      if (valid(late)) late.settle();
      else dropped(late);
    }
  });
  const ownedSchedulerRuns = new Map<string, { runId: string; attemptToken: number }>();
  const forgetOwnedSchedulerRun = (sessionId: string, runId: string, attemptToken?: number) => {
    const owned = ownedSchedulerRuns.get(sessionId);
    if (owned?.runId === runId && (attemptToken === undefined || owned.attemptToken === attemptToken)) {
      ownedSchedulerRuns.delete(sessionId);
    }
  };
  const failOwnedSchedulerRuns = () => {
    for (const [sessionId, owned] of [...ownedSchedulerRuns]) {
      ownedSchedulerRuns.delete(sessionId);
      const current = supply.scheduler.get(sessionId);
      if (!current || current.usageLimitToken !== undefined || current.networkRecoveryToken !== undefined) continue;
      try { supply.scheduler.notifyFailed(sessionId, owned.runId, owned.attemptToken); }
      catch (error) { log.warn('provider group owned scheduler failure notification failed', { sessionId, error: errorText(error) }); }
    }
  };
  const retireTurns = quiet('turn retirement', log, () => turns?.retireRuns());
  const settleOtherOwnerSchedulerRuns = quiet('owner scheduler settlement', log, () => supply.scheduler.settleOtherOwners());
  const closeEra = () => {
    era++;
    ownerChanging = true;
    issued.clear();
    for (const late of deferred.splice(0)) dropped(late);
    retireTurns();
    failOwnedSchedulerRuns();
  };
  const bindRuntime = (runtime: HostGroupRecoveryRuntime): HostGroupRecoveryBinding => {
    const boundEra = era;
    let stopped = false;
    const live = () => {
      const own = runtime.coordinator();
      runtimes.set(own, runtime);
      return !stopped && boundEra === era && own === current();
    };
    const acceptsWork = () => !ownerChanging && live();
    const base = supply.autoResumeRecovery;
    const reconcile = (name: string, work: (sessionId: string) => void) => quiet(`${name} reconcile`, log, work);
    const reconcileUsage = reconcile('usage wait', sessionId => supply.usageWait.reconcile(sessionId));
    const reconcileScheduler = reconcile('scheduler run', sessionId => supply.scheduler.reconcile(sessionId));
    const reconcileTurnEnd = reconcile('turn end', sessionId => supply.turnEnd.reconcile(sessionId));
    const reconcileNetwork = reconcile('network wait', sessionId => network?.recovery.noteProjection(sessionId));
    const registry = supply.scheduler;
    const scheduler: NonNullable<HostAutoResumeRecoveryPorts['scheduler']> = {
      get: sessionId => registry.get(sessionId),
      isAutoResumePending: (sessionId, runId, turn) => registry.isAutoResumePending(sessionId, runId, turn),
      onAutoResumeFailed: (sessionId, runId, failed, quotaWait) => registry.onAutoResumeFailed(sessionId, runId, failed, quotaWait),
      cancelAutoResume: (sessionId, runId) => {
        const cancelled = registry.cancelAutoResume(sessionId, runId);
        if (cancelled && !registry.get(sessionId)) forgetOwnedSchedulerRun(sessionId, runId);
        return cancelled;
      },
      begin(sessionId, runId, attemptToken, error) {
        if (!acceptsWork()) return;
        ownedSchedulerRuns.set(sessionId, { runId, attemptToken });
        registry.begin(sessionId, runId, attemptToken, error);
      },
      clear(sessionId, runId, attemptToken) {
        if (!live()) return;
        forgetOwnedSchedulerRun(sessionId, runId, attemptToken);
        registry.clear(sessionId, runId, attemptToken);
      },
      notifyFailed(sessionId, runId, attemptToken, stopped) {
        if (!live()) return;
        forgetOwnedSchedulerRun(sessionId, runId, attemptToken);
        registry.notifyFailed(sessionId, runId, attemptToken, stopped);
      },
      failPending(sessionId, attemptToken, stopped) {
        if (!live()) return;
        if (attemptToken === undefined || ownedSchedulerRuns.get(sessionId)?.attemptToken === attemptToken) {
          ownedSchedulerRuns.delete(sessionId);
        }
        registry.failPending(sessionId, attemptToken, stopped);
      },
      finishScheduledUsageLimitWait(sessionId, retryClientId) { if (live()) registry.finishScheduledUsageLimitWait(sessionId, retryClientId); },
      bindRetryDispatch: (sessionId, runId, attemptToken, clientId, autoResume, turn) =>
        live() ? registry.bindRetryDispatch(sessionId, runId, attemptToken, clientId, autoResume, turn) : undefined,
    };
    return {
      onSchedulerQueueHeadRetryClaim: quiet('scheduler retry claim', log, (sessionId: string, clientId: string, runId: string, attemptToken?: number) => {
        if (live()) registry.noteQueueHeadRetryClaim(sessionId, clientId, runId, attemptToken);
      }),
      onAutoUiRetry: quiet('scheduler auto retry', log, (sessionId: string, clientId: string) => {
        if (live()) registry.noteAutoUiRetry(sessionId, clientId);
      }),
      onDispatchedRetry: quiet('scheduler retry dispatch', log, (sessionId: string, item: AgentInputQueuedMessage) => {
        if (!live()) return;
        registry.noteDispatched(sessionId, item);
        if (!registry.get(sessionId)) ownedSchedulerRuns.delete(sessionId);
      }),
      onRuntimeStop: quiet('runtime stop', log, () => {
        if (stopped) return;
        const own = runtime.coordinator();
        const activeRuntime = !ownerChanging && boundEra === era && own === current();
        stopped = true;
        if (!activeRuntime) return;
        retireTurns();
        failOwnedSchedulerRuns();
        suspend();
        suspendNetwork();
      }),
      onRuntimeReady: async () => {
        const readyCurrent = () => !stopped && !ownerChanging && boundEra === era && runtime.coordinator() === current();
        if (!readyCurrent() || queue().isHeldForDesktop()) return false;
        settleStale();
        flushDeferred();
        return restoreAll(readyCurrent);
      },
      recovery: {
        ...base,
        usage: {
          ...base.usage,
          noteProgress: sessionId => { if (live()) base.usage.noteProgress(sessionId); },
          noteUserAction: sessionId => { if (live()) base.usage.noteUserAction(sessionId); },
        },
        scheduler,
        held: {
          errors: {
            stash(sessionId, holdId, detail) {
              if (live()) { supply.held.errors.stash(sessionId, holdId, detail); return; }
              settleLate({ era: boundEra, runtime, name: 'error' }, () => {
                const row = queue().captureHeldTurnError(sessionId, detail, null);
                return row ? () => persist(sessionId, row) : null;
              });
            },
          },
          terminals: {
            stash(sessionId, holdId, detail) {
              if (live()) { supply.held.terminals.stash(sessionId, holdId, detail as T); return; }
              settleLate({ era: boundEra, runtime, name: 'worker report' }, () => () => deliverTerminal(sessionId, detail as T));
            },
          },
          settleContinuation: (sessionId, dispatched, restoredRecovery) => {
            if (live()) supply.held.settleContinuation(sessionId, dispatched, restoredRecovery);
          },
        },
      },
      afterProjection: quiet('projection', log, (sessionId: string) => {
        if (!live()) return;
        reconcileUsage(sessionId);
        reconcileScheduler(sessionId);
        reconcileTurnEnd(sessionId);
        reconcileNetwork(sessionId);
      }),
      ...(turns ? {
        providerGroupSwitchCandidate: (sessionId, signals, item) => {
          if (!acceptsWork()) return null;
          return turns.providerGroupSwitchCandidate(sessionId, signals, item);
        },
        onUsageLimitedTurnError: (sessionId, signals, item, token, providerGroupOnly) => {
          if (!acceptsWork()) return;
          turns.onUsageLimitedTurnError(sessionId, signals, item, token, providerGroupOnly);
        },
      } : {}),
      ...(network ? {
        onNetworkRecoverableError: (sessionId, signals, ...args) => {
          if (live() && takesOfflineEvidence() && isHardOfflineFailure(signals)) {
            networkSources!.noteHardOffline?.();
          }
          network.recovery.networkRecoverableErrorFor(asIssuer(runtime.coordinator()))(sessionId, signals, ...args);
        },
        onUserAction: quiet('network user action', log, (sessionId: string) => {
          if (live()) network.recovery.noteUserAction(sessionId);
        }),
        onSessionClosed: quiet('network close', log, (sessionId: string) => {
          if (live()) network.recovery.noteSessionClosed(sessionId);
        }),
      } satisfies Partial<HostGroupRecoveryBinding> : {}),
    };
  };
  let suspendSeq = 0;
  const suspendNetwork = quiet('network suspend', log, () => {
    suspendSeq++;
    network?.recovery.suspend();
  });
  const suspend = () => {
    suspendSeq++;
    try { supply.held.settleAll(); }
    catch (error) { log.warn('provider group held settlement failed', { error: errorText(error) }); }
    finally { supply.usageWait.suspend(); }
  };
  const drainHistories = async () => {
    try { await queue().drainHistories(); }
    catch (error) { log.warn('provider group held drain failed', { error: errorText(error) }); }
  };
  const settleAll = async (label: string, steps: readonly (() => unknown)[]) => {
    const errors: unknown[] = [];
    for (const step of steps) {
      try { await step(); }
      catch (error) {
        errors.push(error);
        log.warn(`provider group ${label} step failed`, { error: errorText(error) });
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, `Provider group recovery ${label} failed`);
  };
  const flushAll = () => settleAll('flush', [
    drainHistories, () => supply.turnEnd.drain(), () => supply.usageWait.flush(), () => network?.recovery.flush(),
  ]);
  const restoreAll = async (stillCurrent: () => boolean = () => true) => {
    if (ownerChanging || queue().isHeldForDesktop() || !stillCurrent()) return false;
    const seq = suspendSeq;
    await settleAll('restore', [
      () => supply.usageWait.restoreAll(),
      async () => {
        if (
          network
          && suspendSeq === seq
          && stillCurrent()
          && !ownerChanging
          && !queue().isHeldForDesktop()
          && !networkSources!.isBoundaryPending()
        ) {
          await network.recovery.resume();
        }
      },
    ]);
    return true;
  };
  return {
    supply,
    inputQueueHooks: {
      beforeProfileHold: () => {
        retireTurns();
        suspend();
        if (network) quiet('network hold', log, network.onHeld)();
      },
      afterProfileReopen: () => {
        settleStale();
        flushDeferred();
        if (ownerChanging) return false;
        return restoreAll();
      },
    },
    bindRuntime,
    network: network?.recovery ?? null,
    groupLease: (turns?.lease ?? null) as HostGroupRecoveryLeasePorts | null,
    restoreAll,
    reconcileHeldTurnEnd: (sessionId: string) => supply.turnEnd.reconcile(sessionId),
    drainTurnEnds: () => supply.turnEnd.drain(),
    async beforeOwnerChange() {
      closeEra();
      suspend();
      suspendNetwork();
      await flushAll();
    },
    afterOwnerReady: () => {
      ownerChanging = false;
      settleOtherOwnerSchedulerRuns();
      return restoreAll();
    },
    async beforeExit() {
      closeEra();
      suspend();
      suspendNetwork();
      try { await flushAll(); }
      finally { turns?.dispose(); supply.dispose(); network?.close(); }
    },
  };
}
