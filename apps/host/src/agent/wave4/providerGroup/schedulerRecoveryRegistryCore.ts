import type { AgentInputCoordinator } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';

export interface SchedulerRecoveryPending {
  dispatchedTurn?: { sessionInstanceId: string; turnGeneration: number };
  runId: string;
  attemptToken: number;
  usageLimitToken?: number;
  networkRecoveryToken?: number;
  retryClientId?: string;
  error?: string;
  providerGroupPending?: boolean;
  ownerKey?: string;
}

export interface SchedulerRecoveryListener {
  failed(error?: string, stopped?: true | 'during-recovery'): void;
  quotaWait?: { start(): void; resume(): boolean };
}

export interface HostSchedulerRecoveryPorts {
  coordinator(): Pick<AgentInputCoordinator, 'releaseScheduledUsageLimitRecovery' | 'releaseScheduledNetworkRecovery'
    | 'isSharedReconnectPending' | 'hasUsageLimitRecovery' | 'hasNetworkRecoveryCandidate'> | null;
  clearUsageWait(sessionId: string): void;
  clearNetworkWait(sessionId: string): void;
  teardown(sessionId: string): void;
  failureDetail(message: string): string;
  log: { info(message: string, meta?: Record<string, unknown>): void };
  queueMicrotask?(fn: () => void): void;
  ownerKey?(): string;
  isUsageWaitSuspended?(): boolean;
}

export interface HostSchedulerRecoveryRegistry {
  get(sessionId: string): SchedulerRecoveryPending | undefined;
  begin(sessionId: string, runId: string, attemptToken: number, error?: string): void;
  openUsageLimit(sessionId: string, runId: string, token: number, message?: string): SchedulerRecoveryPending;
  rebindUsageLimitToken(sessionId: string, runId: string, token: number): boolean;
  settleGroupPending(sessionId: string, pending: SchedulerRecoveryPending, token: number): void;
  settleOtherOwners(): void;
  reconcileUsageWaits(): void;
  bindRetryDispatch(sessionId: string, runId: string, attemptToken: number, clientId: string, autoResume: boolean,
    turn: NonNullable<SchedulerRecoveryPending['dispatchedTurn']>): (() => void) | undefined;
  clear(sessionId: string, runId: string, attemptToken?: number): void;
  notifyFailed(sessionId: string, runId: string, attemptToken?: number, stopped?: 'during-recovery'): void;
  failPending(sessionId: string, attemptToken?: number, stopped?: 'during-recovery'): void;
  finishUsageLimitWait(sessionId: string, token: number): void;
  finishNetworkRecoveryWait(sessionId: string, token: number): void;
  startQuotaWait(sessionId: string, pending: SchedulerRecoveryPending): void;
  resumeQuotaWait(sessionId: string, kind: 'usage' | 'network', token: number): boolean;
  noteQueueHeadRetryClaim(sessionId: string, clientId: string, runId: string, attemptToken?: number): void;
  noteAutoUiRetry(sessionId: string, clientId: string): void;
  noteDispatched(sessionId: string, item: { clientId: string; origin?: { kind?: string; runId?: string } | null },
    queueHeadAttemptToken?: number): void;
  reconcile(sessionId: string): void;
  finishScheduledUsageLimitWait(sessionId: string, retryClientId: string | undefined): void;
  isAutoResumePending(sessionId: string, runId: string, turn?: { sessionInstanceId?: string; turnGeneration?: number }): boolean;
  isSharedReconnectPending(sessionId: string, runId: string): boolean;
  onAutoResumeFailed(sessionId: string, runId: string, failed: SchedulerRecoveryListener['failed'],
    quotaWait?: SchedulerRecoveryListener['quotaWait']): () => void;
  cancelAutoResume(sessionId: string, runId: string): boolean;
  listenerRuns(): number;
  dispose(): void;
}

const runKey = (sessionId: string, runId: string) => JSON.stringify([sessionId, runId]);

export function createHostSchedulerRecoveryRegistry(ports: HostSchedulerRecoveryPorts): HostSchedulerRecoveryRegistry {
  const pendingBySession = new Map<string, SchedulerRecoveryPending>();
  const listenersByRun = new Map<string, Set<SchedulerRecoveryListener>>();
  const defer = ports.queueMicrotask ?? queueMicrotask;
  const listenersOf = (sessionId: string, runId: string) => listenersByRun.get(runKey(sessionId, runId)) ?? [];

  const clear: HostSchedulerRecoveryRegistry['clear'] = (sessionId, runId, attemptToken) => {
    const current = pendingBySession.get(sessionId);
    if (current?.runId === runId && (attemptToken === undefined || current.attemptToken === attemptToken)) {
      pendingBySession.delete(sessionId);
    }
  };

  const notifyFailed: HostSchedulerRecoveryRegistry['notifyFailed'] = (sessionId, runId, attemptToken, stopped) => {
    const current = pendingBySession.get(sessionId);
    if (current?.runId !== runId || (attemptToken !== undefined && current.attemptToken !== attemptToken)) return;
    clear(sessionId, runId, attemptToken);
    ports.log.info('scheduler auto-resume failed', { sessionId, runId, attemptToken: current.attemptToken, hasErrorDetail: Boolean(current.error) });
    for (const listener of [...listenersOf(sessionId, runId)]) {
      try { listener.failed(current.error, stopped); } catch {}
    }
  };

  const finishUsageLimitWait: HostSchedulerRecoveryRegistry['finishUsageLimitWait'] = (sessionId, token) => {
    const pending = pendingBySession.get(sessionId);
    if (pending?.usageLimitToken !== token) return;
    notifyFailed(sessionId, pending.runId, pending.attemptToken);
    ports.clearUsageWait(sessionId);
    ports.coordinator()?.releaseScheduledUsageLimitRecovery(sessionId, pending.runId, pending.retryClientId);
  };

  const finishNetworkRecoveryWait: HostSchedulerRecoveryRegistry['finishNetworkRecoveryWait'] = (sessionId, token) => {
    const pending = pendingBySession.get(sessionId);
    if (pending?.networkRecoveryToken !== token) return;
    notifyFailed(sessionId, pending.runId, pending.attemptToken);
    ports.clearNetworkWait(sessionId);
    ports.coordinator()?.releaseScheduledNetworkRecovery(sessionId, pending.runId, pending.retryClientId);
  };

  const waitingToken = (pending: SchedulerRecoveryPending | undefined) =>
    pending?.usageLimitToken !== undefined || pending?.networkRecoveryToken !== undefined;

  return {
    get: sessionId => pendingBySession.get(sessionId),
    begin(sessionId, runId, attemptToken, error) {
      pendingBySession.set(sessionId, {
        runId,
        attemptToken,
        error: error ? ports.failureDetail(error) : undefined,
        ...(ports.ownerKey ? { ownerKey: ports.ownerKey() } : {}),
      });
    },
    openUsageLimit(sessionId, runId, token, message) {
      const pending: SchedulerRecoveryPending = {
        runId, attemptToken: 0, usageLimitToken: token,
        error: message ? ports.failureDetail(message) : undefined, providerGroupPending: true,
        ...(ports.ownerKey ? { ownerKey: ports.ownerKey() } : {}),
      };
      pendingBySession.set(sessionId, pending);
      return pending;
    },
    rebindUsageLimitToken(sessionId, runId, token) {
      const current = pendingBySession.get(sessionId);
      if (!current || current.runId !== runId || current.usageLimitToken === undefined) return false;
      if (current.ownerKey !== undefined && ports.ownerKey && current.ownerKey !== ports.ownerKey()) return false;
      current.usageLimitToken = token;
      current.providerGroupPending = false;
      return true;
    },
    settleGroupPending(sessionId, pending, token) {
      if (pendingBySession.get(sessionId) !== pending || pending.usageLimitToken !== token || !pending.providerGroupPending) return;
      pending.providerGroupPending = false;
      if (!pending.retryClientId) finishUsageLimitWait(sessionId, token);
    },
    settleOtherOwners() {
      const currentOwner = ports.ownerKey?.();
      if (currentOwner === undefined) return;
      for (const [sessionId, pending] of [...pendingBySession]) {
        if (pending.ownerKey !== undefined && pending.ownerKey !== currentOwner) {
          notifyFailed(sessionId, pending.runId, pending.attemptToken);
        }
      }
    },
    reconcileUsageWaits() {
      if (ports.isUsageWaitSuspended?.()) return;
      const coordinator = ports.coordinator();
      if (!coordinator) return;
      for (const [sessionId, claim] of [...pendingBySession]) {
        if (!claim.retryClientId && !claim.providerGroupPending
          && claim.usageLimitToken !== undefined
          && !coordinator.hasUsageLimitRecovery(sessionId, claim.usageLimitToken)) {
          finishUsageLimitWait(sessionId, claim.usageLimitToken);
        }
      }
    },
    bindRetryDispatch(sessionId, runId, attemptToken, clientId, autoResume, turn) {
      const pending = pendingBySession.get(sessionId);
      if (!pending || pending.runId !== runId || pending.attemptToken !== attemptToken || waitingToken(pending)
        || (!autoResume && pending.retryClientId !== clientId)) return undefined;
      pending.dispatchedTurn = turn;
      return () => { if (pending.dispatchedTurn === turn) delete pending.dispatchedTurn; };
    },
    clear,
    notifyFailed,
    failPending(sessionId, attemptToken, stopped) {
      const current = pendingBySession.get(sessionId);
      if (!current || (attemptToken !== undefined && current.attemptToken !== attemptToken)) return;
      notifyFailed(sessionId, current.runId, attemptToken, stopped);
    },
    finishUsageLimitWait,
    finishNetworkRecoveryWait,
    startQuotaWait(sessionId, pending) {
      for (const listener of listenersOf(sessionId, pending.runId)) listener.quotaWait?.start();
    },
    resumeQuotaWait(sessionId, kind, token) {
      const pending = pendingBySession.get(sessionId);
      if ((kind === 'usage' ? pending?.usageLimitToken : pending?.networkRecoveryToken) !== token || !pending) return true;
      for (const listener of listenersOf(sessionId, pending.runId)) {
        if (listener.quotaWait?.resume() === false) return false;
      }
      return true;
    },
    noteQueueHeadRetryClaim(sessionId, clientId, runId, attemptToken) {
      const claim = pendingBySession.get(sessionId);
      if (claim?.runId !== runId) return;
      const matches = attemptToken === undefined
        ? waitingToken(claim)
        : claim.attemptToken === attemptToken && !waitingToken(claim);
      if (matches) claim.retryClientId = clientId;
    },
    noteAutoUiRetry(sessionId, clientId) {
      const claim = pendingBySession.get(sessionId);
      if (claim && waitingToken(claim)) claim.retryClientId = clientId;
    },
    noteDispatched(sessionId, item, queueHeadAttemptToken) {
      const claim = pendingBySession.get(sessionId);
      if (!claim || claim.retryClientId !== item.clientId) return;
      if (queueHeadAttemptToken === undefined && waitingToken(claim)) {
        clear(sessionId, claim.runId, claim.attemptToken);
      } else if (queueHeadAttemptToken !== undefined && !waitingToken(claim)
        && item.origin?.kind === 'scheduler' && item.origin.runId) {
        clear(sessionId, item.origin.runId, queueHeadAttemptToken);
      }
    },
    reconcile(sessionId) {
      const claim = pendingBySession.get(sessionId);
      const coordinator = ports.coordinator();
      if (!claim || !coordinator || claim.retryClientId || claim.providerGroupPending) return;
      if (claim.usageLimitToken !== undefined && !ports.isUsageWaitSuspended?.()
        && !coordinator.hasUsageLimitRecovery(sessionId, claim.usageLimitToken)) {
        finishUsageLimitWait(sessionId, claim.usageLimitToken);
      } else if (claim.networkRecoveryToken !== undefined && !coordinator.hasNetworkRecoveryCandidate(sessionId, claim.networkRecoveryToken)) {
        finishNetworkRecoveryWait(sessionId, claim.networkRecoveryToken);
      }
    },
    finishScheduledUsageLimitWait(sessionId, retryClientId) {
      const pending = pendingBySession.get(sessionId);
      if (pending?.usageLimitToken !== undefined && pending.retryClientId === retryClientId) {
        finishUsageLimitWait(sessionId, pending.usageLimitToken);
        return;
      }
      if (pending?.networkRecoveryToken !== undefined && pending.retryClientId === retryClientId) {
        const oldToken = pending.networkRecoveryToken;
        pending.retryClientId = undefined;
        defer(() => {
          const current = pendingBySession.get(sessionId);
          if (current === pending && current.networkRecoveryToken === oldToken && !current.retryClientId
            && ports.coordinator()?.hasNetworkRecoveryCandidate(sessionId, oldToken) !== true) {
            finishNetworkRecoveryWait(sessionId, oldToken);
          }
        });
      }
    },
    isAutoResumePending(sessionId, runId, turn) {
      const pending = pendingBySession.get(sessionId);
      if (!pending || pending.runId !== runId) return false;
      const dispatched = pending.dispatchedTurn;
      return !dispatched || dispatched.sessionInstanceId !== turn?.sessionInstanceId
        || dispatched.turnGeneration !== turn?.turnGeneration;
    },
    isSharedReconnectPending: (sessionId, runId) => ports.coordinator()?.isSharedReconnectPending(sessionId, runId) === true,
    onAutoResumeFailed(sessionId, runId, failed, quotaWait) {
      const key = runKey(sessionId, runId);
      let listeners = listenersByRun.get(key);
      if (!listeners) { listeners = new Set(); listenersByRun.set(key, listeners); }
      const entry: SchedulerRecoveryListener = { failed, quotaWait };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
        if (listeners.size === 0 && listenersByRun.get(key) === listeners) listenersByRun.delete(key);
      };
    },
    cancelAutoResume(sessionId, runId) {
      const pending = pendingBySession.get(sessionId);
      if (pending?.runId !== runId) return false;
      if (pending.usageLimitToken !== undefined) finishUsageLimitWait(sessionId, pending.usageLimitToken);
      else if (pending.networkRecoveryToken !== undefined) finishNetworkRecoveryWait(sessionId, pending.networkRecoveryToken);
      else ports.teardown(sessionId);
      return true;
    },
    listenerRuns: () => listenersByRun.size,
    dispose() {
      pendingBySession.clear();
      listenersByRun.clear();
    },
  };
}
