import { randomUUID } from 'node:crypto';
import { parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import type { AgentInputCoordinator } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import type { AutomaticContinueOptions } from '../../../../../desktop/src/main/maker-ipc/automaticContinueEligibility.js';
import { classifyNetworkRecoveryReason, isHardOfflineFailure } from '../../../../../desktop/src/main/maker-ipc/networkRecoveryAutoResume.js';
import { isIndependentSchedulerOrigin } from '../../../../../desktop/src/main/maker-ipc/queuedInputOrigin.js';
import {
  UsageLimitAutoResume,
  type UsageLimitRecoveryOptions,
} from '../../../../../desktop/src/main/maker-ipc/usageLimitAutoResume.js';
import type { SavedUsageLimitWait, createUsageLimitRecoveryStore } from '../../../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.js';

import type { HostSchedulerRecoveryRegistry, SchedulerRecoveryPending } from './schedulerRecoveryRegistryCore.js';

type Signals = Parameters<UsageLimitAutoResume['onTurnError']>[1];
type Origin = SavedUsageLimitWait['item']['origin'];

export interface UsageWaitSessionRow {
  status?: string | null;
  clearedAt?: number | null;
  userSendAt?: number | null;
  agentKind?: unknown;
  providerId?: unknown;
  model?: unknown;
  agentDeviceId?: unknown;
  remoteHostId?: unknown;
}

export interface HostUsageWaitPorts {
  now(): number;
  random(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  isEligible(sessionId: string, options?: AutomaticContinueOptions): Promise<boolean>;
  resolveResetAt(sessionId: string, signals: Signals): Promise<number | null>;
  canSwitchAccount?(sessionId: string): Promise<boolean>;
  readRow(sessionId: string): Promise<UsageWaitSessionRow | null>;
  isScheduleOriginCurrent(origin: NonNullable<Origin>, sessionId: string): Promise<boolean>;
  ownerKey(): string;
  coordinator: Pick<AgentInputCoordinator, 'armUsageLimitWait' | 'isUsageLimitWaitCurrent' | 'snapshotUsageLimitRecovery'
    | 'cancelUsageLimitWait' | 'hasUsageLimitRecovery' | 'continueAfterUsageLimitReset' | 'restoreUsageLimitRecovery'
    | 'unloadUsageLimitRecovery' | 'getGeneration' | 'ensureQueueRestored' | 'leaseUsageLimitRecovery'
    | 'promoteUsageLimitCandidateToNetworkRecovery'>;
  store: Pick<ReturnType<typeof createUsageLimitRecoveryStore>, 'save' | 'take' | 'readAll' | 'flush'>;
  settleTerminalChildTaskFailure(sessionId: string): void;
  scheduler: (Pick<HostSchedulerRecoveryRegistry, 'get' | 'startQuotaWait' | 'resumeQuotaWait' | 'finishUsageLimitWait'
    | 'finishNetworkRecoveryWait' | 'notifyFailed'>
    & Partial<Pick<HostSchedulerRecoveryRegistry, 'rebindUsageLimitToken' | 'reconcileUsageWaits'>>) | null;
  network: {
    isLocallyOffline(): boolean;
    noteHardOffline(): void;
    onRecoverableError(sessionId: string, signals: Signals, token: number): Promise<boolean>;
  } | null;
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

export interface HostUsageWait {
  readonly usage: UsageLimitAutoResume;
  waitForReset(sessionId: string, signals: Signals, token: number, recovery?: UsageLimitRecoveryOptions,
    pending?: SchedulerRecoveryPending): Promise<boolean>;
  restoreAll(): Promise<void>;
  reconcile(sessionId: string): void;
  cancel(sessionId: string): void;
  isSuspended(): boolean;
  suspend(): void;
  flush(): Promise<void>;
  dispose(): void;
}

export const usageLimitSavedRoute = (row: UsageWaitSessionRow | null): string =>
  JSON.stringify([row?.agentKind, row?.providerId, row?.model, row?.agentDeviceId, row?.remoteHostId]);

export function createHostUsageWait(ports: HostUsageWaitPorts): HostUsageWait {
  const { store } = ports;
  const saved = new Map<string, { token: number; record: SavedUsageLimitWait }>();
  const activeRestores = new Set<symbol>();
  let suspended = false;
  let disposed = false;
  let epoch = 0;

  const isValid = async (record: SavedUsageLimitWait): Promise<boolean> => {
    const row = await ports.readRow(record.sessionId);
    if (!row || row.status !== 'active' || (row.clearedAt ?? 0) >= record.savedAt
      || (row.userSendAt ?? 0) > record.savedAt || usageLimitSavedRoute(row) !== record.route) return false;
    const origin = record.item.origin;
    if (origin?.kind === 'scheduler' && !isIndependentSchedulerOrigin(origin)) {
      return await ports.isScheduleOriginCurrent(origin, record.sessionId);
    }
    return true;
  };

  const forgetIfCurrent = (sessionId: string, wait: { token: number }): void => {
    if (saved.get(sessionId) === wait) forget(sessionId);
  };

  const forget = (sessionId: string): void => {
    if (suspended) return;
    const pending = saved.get(sessionId);
    if (!pending) return;
    saved.delete(sessionId);
    void store.take(sessionId, pending.record.id).catch(error =>
      ports.log.warn('could not cancel saved usage-limit wait', { sessionId, error: String(error) }));
  };

  const createUsage = () => {
    const own = ++epoch;
    const active = () => own === epoch && !suspended;
    return new UsageLimitAutoResume({
    now: ports.now, random: ports.random, setTimer: ports.setTimer, clearTimer: ports.clearTimer,
    isEligible: ports.isEligible, resolveResetAt: ports.resolveResetAt, canSwitchAccount: ports.canSwitchAccount,
    arm: (sessionId, token, resumeAt) => active() && ports.coordinator.armUsageLimitWait(sessionId, token, resumeAt),
    isCurrent: (sessionId, token) => active() && ports.coordinator.isUsageLimitWaitCurrent(sessionId, token),
    saveWait: async (sessionId, token, resumeAt, attempts, groupQuota, accountSwitch) => {
      const scope = ports.ownerKey();
      if (!active()) return false;
      const snapshot = ports.coordinator.snapshotUsageLimitRecovery(sessionId, token);
      if (!snapshot) return false;
      const row = await ports.readRow(sessionId);
      const live = () => scope === ports.ownerKey() && active() && ports.coordinator.isUsageLimitWaitCurrent(sessionId, token);
      if (!row || !live()) return false;
      const prior = saved.get(sessionId);
      const record: SavedUsageLimitWait = { ...snapshot, sessionId, resumeAt, attempts, groupQuota,
        ...(accountSwitch ? { accountSwitch: true } : {}),
        id: prior?.token === token ? prior.record.id : randomUUID(),
        savedAt: prior?.token === token ? prior.record.savedAt : ports.now(), route: usageLimitSavedRoute(row) };
      saved.set(sessionId, { token, record });
      if (!await store.save(record, live)) return false;
      if (scope !== ports.ownerKey() || !active()) return false;
      if (!ports.coordinator.isUsageLimitWaitCurrent(sessionId, token)) {
        await store.take(sessionId, record.id);
        return false;
      }
      return true;
    },
    cancel: (sessionId, token) => {
      if (!active()) return;
      const had = ports.coordinator.hasUsageLimitRecovery(sessionId, token);
      ports.coordinator.cancelUsageLimitWait(sessionId, token);
      if (had) ports.settleTerminalChildTaskFailure(sessionId);
    },
    continueSession: async (sessionId, token, info) => {
      const scope = ports.ownerKey();
      const wait = saved.get(sessionId);
      if (!active() || wait?.token !== token) return 'superseded';
      if (!await isValid(wait.record) || scope !== ports.ownerKey() || !active()) return 'superseded';
      if (ports.scheduler?.resumeQuotaWait(sessionId, 'usage', token) === false) return 'capacity-wait';
      if (!await store.take(sessionId, wait.record.id)) return 'superseded';
      if (scope !== ports.ownerKey() || !active()) return 'superseded';
      saved.delete(sessionId);
      return ports.coordinator.continueAfterUsageLimitReset(sessionId, token, info);
    },
    log: ports.log.info,
    });
  };
  let usage = createUsage();

  const waitForReset: HostUsageWait['waitForReset'] = async (sessionId, signals, token, recovery, pending) => {
    const { scheduler, network } = ports;
    const mine = () => pending !== undefined && scheduler?.get(sessionId) === pending;
    const own = epoch;
    const scope = ports.ownerKey();
    const stale = () => own !== epoch || suspended || scope !== ports.ownerKey();
    const endStale = () => { if (pending && mine()) scheduler?.notifyFailed(sessionId, pending.runId, pending.attemptToken); };
    if (scheduler && scheduler.get(sessionId) !== pending) return false;
    if (pending && pending.usageLimitToken !== undefined) {
      pending.usageLimitToken = token;
      pending.providerGroupPending = false;
      scheduler?.startQuotaWait(sessionId, pending);
    }
    if (await usage.onTurnError(sessionId, signals, token, recovery)) return true;
    if (stale()) {
      if (pending?.usageLimitToken === token) endStale();
      return false;
    }
    if (network) {
      if (isHardOfflineFailure(signals)) network.noteHardOffline();
      if (classifyNetworkRecoveryReason({ ...signals, isOffline: network.isLocallyOffline() }) !== null) {
        const networkToken = ports.coordinator.promoteUsageLimitCandidateToNetworkRecovery(sessionId, token);
        if (networkToken !== null) {
          if (pending && mine() && pending.usageLimitToken === token) {
            pending.usageLimitToken = undefined;
            pending.networkRecoveryToken = networkToken;
          }
          const armed = await network.onRecoverableError(sessionId, signals, networkToken);
          if (!armed && pending && mine() && pending.networkRecoveryToken === networkToken) {
            if (stale()) endStale();
            else scheduler?.finishNetworkRecoveryWait(sessionId, networkToken);
          }
          return armed;
        }
      }
    }
    if (pending && mine() && pending.usageLimitToken === token) scheduler?.finishUsageLimitWait(sessionId, token);
    return false;
  };

  const restoreOne = async (sessionId: string): Promise<void> => {
    if (suspended || saved.has(sessionId)) return;
    const coordinator = ports.coordinator;
    const record = store.readAll().find(wait => wait.sessionId === sessionId);
    if (!record) return;
    const scope = ports.ownerKey();
    const own = epoch;
    const stale = () => scope !== ports.ownerKey() || suspended || own !== epoch;
    const generation = coordinator.getGeneration(sessionId);
    const valid = await isValid(record);
    if (stale() || saved.has(sessionId)) return;
    if (!valid) { await store.take(sessionId, record.id); return; }
    if (!store.readAll().some(wait => wait.sessionId === sessionId && wait.id === record.id)) return;
    const pending = { token: 0, record };
    saved.set(sessionId, pending);
    const token = coordinator.restoreUsageLimitRecovery(sessionId, record, generation);
    if (token === null) { forgetIfCurrent(sessionId, pending); return; }
    pending.token = token;
    const origin = record.item.origin;
    if (origin?.kind === 'scheduler' && origin.runId) {
      ports.scheduler?.rebindUsageLimitToken?.(sessionId, origin.runId, token);
    }
    const cancelUnarmed = () => {
      coordinator.cancelUsageLimitWait(sessionId, token);
      forgetIfCurrent(sessionId, pending);
      if (!stale()) ports.scheduler?.finishUsageLimitWait(sessionId, token);
    };
    let eligible: boolean;
    try {
      eligible = record.accountSwitch
        ? await ports.isEligible(sessionId, { accountSwitch: true })
        : await ports.isEligible(sessionId);
    } catch (error) {
      cancelUnarmed();
      throw error;
    }
    if (!eligible || stale() || saved.get(sessionId) !== pending) {
      cancelUnarmed();
      return;
    }
    const minuteLimit = !record.groupQuota && parseGeminiInputRateLimit(record.error) !== null;
    if (!usage.restore(sessionId, token, record.resumeAt, record.attempts, record.groupQuota === true, minuteLimit,
      record.accountSwitch === true)) {
      coordinator.cancelUsageLimitWait(sessionId, token);
      forgetIfCurrent(sessionId, pending);
      ports.settleTerminalChildTaskFailure(sessionId);
      if (!stale()) ports.scheduler?.finishUsageLimitWait(sessionId, token);
    }
  };

  return {
    get usage() { return usage; },
    waitForReset,
    async restoreAll() {
      if (disposed) return;
      suspended = false;
      const restoreToken = Symbol('restore');
      activeRestores.add(restoreToken);
      const scope = ports.ownerKey();
      const own = epoch;
      const stale = () => disposed || scope !== ports.ownerKey() || suspended || own !== epoch;
      try {
        for (const record of store.readAll()) {
          if (stale()) return;
          await ports.coordinator.ensureQueueRestored(record.sessionId);
          if (stale()) return;
          await restoreOne(record.sessionId);
        }
      } finally {
        activeRestores.delete(restoreToken);
      }
      if (!stale()) ports.scheduler?.reconcileUsageWaits?.();
    },
    reconcile(sessionId) {
      const wait = saved.get(sessionId);
      if (wait && wait.token > 0 && !ports.coordinator.leaseUsageLimitRecovery(sessionId, wait.token)) forget(sessionId);
    },
    cancel(sessionId) {
      const wait = saved.get(sessionId);
      saved.delete(sessionId);
      usage.noteUserAction(sessionId);
      if (!wait) return;
      ports.coordinator.cancelUsageLimitWait(sessionId, wait.token);
      void store.take(sessionId, wait.record.id).catch(error =>
        ports.log.warn('could not cancel saved usage-limit wait', { sessionId, error: String(error) }));
    },
    isSuspended: () => suspended || activeRestores.size > 0,
    suspend() {
      suspended = true;
      activeRestores.clear();
      const retired = usage;
      usage = createUsage();
      retired.suspend();
      retired.dispose();
      for (const [sessionId, wait] of saved) ports.coordinator.unloadUsageLimitRecovery(sessionId, wait.token);
      saved.clear();
    },
    flush: () => store.flush(),
    dispose() {
      disposed = true;
      suspended = true;
      activeRestores.clear();
      usage.dispose();
      saved.clear();
    },
  };
}
