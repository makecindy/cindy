import { REMOTE_RUN_ENDED_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { parseOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.ts';
import type { SessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import type { AgentInputCoordinator, AgentInputCoordinatorDeps } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import {
  isStartupResumableBotSession,
  type CompanionFailoverSnapshot,
} from '../../../desktop/src/main/maker-ipc/automaticContinueEligibility.ts';
import {
  NetworkRecoveryAutoResume,
  type NetworkRecoveryContinueOutcome,
  type NetworkRecoveryErrorSignals,
} from '../../../desktop/src/main/maker-ipc/networkRecoveryAutoResume.ts';
import type { createNetworkRecoveryStore, SavedNetworkRecoveryWait } from '../../../desktop/src/main/maker-ipc/networkRecoveryStore.ts';
import { OUTBOUND_CONNECTIVITY_PROBE_TIMEOUT_MS } from '../../../desktop/src/main/maker-ipc/startupResumeRules.ts';

export const HOST_NETWORK_RECOVERY_NOTES = {
  role: 'Host 的断网自动恢复只建一份桌面 NetworkRecoveryAutoResume；协调器每次现取（解除 hold 会重建），存储用 Host 已有的属主作用域那份，不另建。',
  once: '等待先落盘再计入；续跑前先从存储取走记录，取不到就不续。启动续跑分发器只看存储文件，所以落盘的等待会挡住它，一个会话恰好续一次。',
  boundary: '属主切换、hold 和关闭时 suspend：卸下协调器里的等待和内存计时，不删存储；解除或新属主就绪后由 resume 从存储重新判断。期间存储写入一律带可写检查。',
  startupRecords: '启动中断留下的记录（含启动续跑分发器写的停止记录）在会话已越过那一轮后按桌面 isSameStartupInterruptedTurn 的口径算过期，Host 新等待可以替换；其余暂不支持的记录照旧保护。',
  handoff: '等待保存后会话又开始过一轮（sessions.activeTurnStartedAt 晚于 savedAt，两端都在发给引擎前后写下）即视为已执行或已有新一轮：续跑、重启恢复和 hold 后写回都不再续。读会话失败算无法判断，不续也不删。',
  transient: '资格判断读失败（库报错、伙伴运行时未就绪、目标探测失败）只取消本次内存等待并显示错误，存储记录保留，下次恢复再判断；恢复时判定不合格也只取消、不删记录，与桌面相同。',
  unsupported: '远端读取续接（remoteRead）、已结束远端轮次（endedRemoteRun）、启动中断和休眠挂起（sleepHeld）的记录 Host 暂不能续，原样留在存储里；远端轮次已结束的新错误拒绝落盘，直接显示错误、不重发。调度来源的输入不在这里等待，交回协调器显示错误。',
  tokens: '协调器的等待号只在该协调器内唯一，解除 hold 重建后会从头编号。交给自动恢复的是 Host 自己的号，每个号记住发号的协调器和原等待号；准备、保存、续跑、取消都只作用在发号的那个协调器上，迟到的失败不会清掉重建后同号的新等待。',
  issuer: '发号协调器由调用方给出，核心不现取：协调器回调用 networkRecoverableErrorFor(协调器) 按实例绑定，额度等待的直接入口把它固定的协调器一并传入。发号者不是当前协调器（例如 hold 重建后旧协调器迟到的回调）时，只取消它自己的原等待号并返回未接管，不碰当前协调器的等待、落盘记录和读失败标记。',
  refusal: '两个入口（协调器回调和额度等待的直接入口）在暂停、已释放、hold 或属主不符时同样拒绝，并立即只取消发号协调器里的这个等待号。已交给自动恢复、之后没能准备好的等待（含暂停、hold、释放后迟到的失败）也只取消原等待号；已落盘的照旧由暂停卸下、恢复时从存储重新判断。',
  signals: 'Host 没有系统网络变化、系统唤醒、设备上线和分享对端可达的公开事件；这些信号没接时靠退避探测（15 秒到 5 分钟）兜底，远端设备等待按普通联网探测，最多三次在线尝试。',
} as const;

export type HostNetworkRecoveryCoordinator = Pick<AgentInputCoordinator,
  | 'armNetworkRecoveryWait' | 'isNetworkRecoveryWaitCurrent' | 'snapshotNetworkRecovery' | 'cancelNetworkRecoveryWait'
  | 'restoreNetworkRecovery' | 'unloadNetworkRecovery' | 'continueAfterNetworkRecovery' | 'hasNetworkRecoveryCandidate'
  | 'hasNetworkRecoveryWait' | 'isEndedRemoteRunWait' | 'getGeneration' | 'ensureQueueRestored' | 'isExecutionPaused'
  | 'isSleepRecoveryPending'>;

export type HostNetworkRecoveryStore = Pick<ReturnType<typeof createNetworkRecoveryStore>, 'readAll' | 'saveUnless' | 'take' | 'flush'>;

export interface HostNetworkRecoveryClock {
  now(): number;
  random(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface HostNetworkRecoveryPorts {
  coordinator(): HostNetworkRecoveryCoordinator | null;
  store(): HostNetworkRecoveryStore;
  scope(): string | null;
  held(): boolean;
  readRow(sessionId: string): Promise<SessionRowSnapshot | null>;
  autoResumeEnabled(): boolean;
  isSharedTaskActive(sessionId: string): boolean;
  goalOwnsProbe(sessionId: string): Promise<boolean>;
  companionShadow(): ((botId: string) => boolean) | null;
  readCompanion(sessionId: string, isShadowed: (botId: string) => boolean): Promise<CompanionFailoverSnapshot | null>;
  probeConnectivity(): Promise<boolean>;
  isLocallyOffline?(): boolean;
  isRemoteDeviceReachable?(agentDeviceId: string): boolean;
  surfaceSuppressedError?(sessionId: string): void;
  clock: HostNetworkRecoveryClock;
  newId(): string;
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface HostOutboundProbePorts {
  probeUrl(): string | null;
  fetch(url: string, init: { method: 'HEAD'; signal: AbortSignal; cache: 'no-store' }): Promise<{ status: number }>;
}

export function createHostOutboundProbe(ports: HostOutboundProbePorts): () => Promise<boolean> {
  return async () => {
    const url = ports.probeUrl();
    if (!url) return true;
    try {
      const response = await ports.fetch(url, {
        method: 'HEAD', signal: AbortSignal.timeout(OUTBOUND_CONNECTIVITY_PROBE_TIMEOUT_MS), cache: 'no-store',
      });
      return response.status !== 502 && response.status !== 503 && response.status !== 504;
    } catch {
      return false;
    }
  };
}

type Saved = { token: number; record: SavedNetworkRecoveryWait; scope: string };
type Lease = { sessionId: string; token: number; coordinator: HostNetworkRecoveryCoordinator };

export function savedWaitRoute(row: SessionRowSnapshot | null | undefined): string {
  return JSON.stringify([row?.agentKind, row?.providerId, row?.model, row?.agentDeviceId, row?.remoteHostId]);
}

function hostCannotContinue(record: SavedNetworkRecoveryWait): boolean {
  return record.remoteRead !== undefined || record.endedRemoteRun !== undefined || record.startupInterruptedAt !== undefined
    || record.errorReason === REMOTE_RUN_ENDED_REASON || record.sleepHeld === true;
}

function startupTurnPassed(stored: SavedNetworkRecoveryWait, row: SessionRowSnapshot): boolean {
  return stored.startupInterruptedAt !== undefined && !(row.activeTurnStartedAt === stored.startupInterruptedAt
    && (row.lastTurnEndedAt ?? 0) < stored.startupInterruptedAt && (row.clearedAt ?? 0) < stored.startupInterruptedAt);
}

function keepsStoredOver(record: SavedNetworkRecoveryWait, row: SessionRowSnapshot) {
  return (stored: SavedNetworkRecoveryWait) => stored.id !== record.id && !startupTurnPassed(stored, row)
    && (hostCannotContinue(stored) || stored.autoResumeStoppedAt !== undefined || stored.savedAt >= record.savedAt);
}

export function createHostNetworkRecovery(ports: HostNetworkRecoveryPorts) {
  const saved = new Map<string, Saved>();
  let suspended = false;
  let disposed = false;
  let restoring: Promise<void> | null = null;
  const reinstate = new Map<string, Saved>();
  const leases = new Map<number, Lease>();
  let leaseSeq = 0;

  const live = (scope: string | null): scope is string =>
    scope !== null && !disposed && !suspended && !ports.held() && ports.scope() === scope;
  const waitScope = (sessionId: string, token: number) => {
    const entry = saved.get(sessionId);
    return entry && entry.token === token ? entry.scope : ports.scope();
  };
  const writable = (scope: string) => () => {
    if (!live(scope)) throw new Error('Host network recovery is no longer writable');
  };

  function lease(sessionId: string, token: number, coordinator: HostNetworkRecoveryCoordinator): number {
    for (const [id, held] of leases) {
      if (held.sessionId === sessionId && !held.coordinator.hasNetworkRecoveryCandidate(sessionId, held.token)) leases.delete(id);
    }
    const id = ++leaseSeq;
    leases.set(id, { sessionId, token, coordinator });
    return id;
  }

  function bound(sessionId: string, id: number | undefined): Lease | null {
    const held = id === undefined ? undefined : leases.get(id);
    return held && held.sessionId === sessionId && held.coordinator === ports.coordinator() ? held : null;
  }

  function release(id: number): void {
    const held = leases.get(id);
    if (!held) return;
    leases.delete(id);
    held.coordinator.cancelNetworkRecoveryWait(held.sessionId, held.token);
  }

  function enter(
    sessionId: string, signals: NetworkRecoveryErrorSignals, token: number, issuer: HostNetworkRecoveryCoordinator,
  ): Promise<boolean> {
    if (issuer !== ports.coordinator() || disposed || suspended || !live(ports.scope())) {
      issuer.cancelNetworkRecoveryWait(sessionId, token);
      return Promise.resolve(false);
    }
    const id = lease(sessionId, token, issuer);
    return auto.onRecoverableError(sessionId, signals, id).then(armed => {
      if (!armed) release(id);
      return armed;
    }, (error: unknown) => {
      release(id);
      throw error;
    });
  }

  async function take(sessionId: string, record: SavedNetworkRecoveryWait, scope: string): Promise<boolean> {
    return ports.store().take(sessionId, record.id, writable(scope)).catch(() => false);
  }

  function forget(sessionId: string, token?: number): void {
    const entry = saved.get(sessionId);
    if (!entry || (token !== undefined && entry.token !== token)) return;
    saved.delete(sessionId);
    if (live(entry.scope)) void take(sessionId, entry.record, entry.scope);
  }

  function untouchedSince(record: SavedNetworkRecoveryWait, row: SessionRowSnapshot): boolean {
    return row.status === 'active' && (row.clearedAt ?? 0) < record.savedAt
      && (row.userSendAt ?? 0) <= record.savedAt && (row.activeTurnStartedAt ?? 0) <= record.savedAt
      && savedWaitRoute(row) === record.route;
  }

  async function valid(record: SavedNetworkRecoveryWait): Promise<boolean | null> {
    if (!record.sleepHeld && ports.clock.now() >= record.expiresAt) return false;
    let row: SessionRowSnapshot | null;
    try {
      row = await ports.readRow(record.sessionId);
    } catch (error) {
      ports.log('network-recovery session read failed', { sessionId: record.sessionId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
    return !!row && untouchedSince(record, row);
  }

  const unsettled = new Set<string>();

  async function eligible(sessionId: string, waitToken?: number, sleepHeld = false): Promise<boolean> {
    unsettled.delete(sessionId);
    try {
      return await judge(sessionId, waitToken, sleepHeld);
    } catch (error) {
      unsettled.add(sessionId);
      ports.log('network-recovery eligibility read failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  async function judge(sessionId: string, waitToken: number | undefined, sleepHeld: boolean): Promise<boolean> {
    const scope = ports.scope();
    const coordinator = ports.coordinator();
    if (sleepHeld || !coordinator || !live(scope) || !ports.autoResumeEnabled()) return false;
    const held = waitToken === undefined ? null : bound(sessionId, waitToken);
    if (waitToken !== undefined && !held) return false;
    if (coordinator.isExecutionPaused(sessionId) || coordinator.isEndedRemoteRunWait(sessionId, held?.token)) return false;
    const row = await ports.readRow(sessionId);
    if (!row || row.status !== 'active') return false;
    if (row.orcaRole === 'worker' || parseOrcaRemoteLead(row.orcaRemoteLead)) return false;
    if (ports.isSharedTaskActive(sessionId)) return false;
    if (await ports.goalOwnsProbe(sessionId)) return false;
    if (row.source === 'bot') {
      const isShadowed = ports.companionShadow();
      if (!isShadowed) throw new Error('companion runtime is not ready');
      if (!isStartupResumableBotSession(await ports.readCompanion(sessionId, isShadowed))) return false;
    }
    return live(scope) && ports.coordinator() === coordinator && !coordinator.isExecutionPaused(sessionId);
  }

  const auto: NetworkRecoveryAutoResume = new NetworkRecoveryAutoResume({
    now: () => ports.clock.now(),
    random: () => ports.clock.random(),
    setTimer: (fn, delayMs) => ports.clock.setTimer(fn, delayMs),
    clearTimer: handle => ports.clock.clearTimer(handle),
    isEligible: eligible,
    getAgentDeviceId: async sessionId => (await ports.readRow(sessionId))?.agentDeviceId ?? null,
    ...(ports.isLocallyOffline ? { isLocallyOffline: () => ports.isLocallyOffline!() } : {}),
    probeConnectivity: () => ports.probeConnectivity(),
    ...(ports.isRemoteDeviceReachable ? { isRemoteDeviceReachable: (id: string) => ports.isRemoteDeviceReachable!(id) } : {}),
    arm: (sessionId, token, expiresAt, reason) => {
      const held = bound(sessionId, token);
      return !!held && live(ports.scope()) && held.coordinator.armNetworkRecoveryWait(sessionId, held.token, expiresAt, reason);
    },
    isCurrent: (sessionId, token) => {
      const held = bound(sessionId, token);
      return !!held && live(waitScope(sessionId, token)) && held.coordinator.isNetworkRecoveryWaitCurrent(sessionId, held.token);
    },
    async saveWait(sessionId, token, entry) {
      const scope = ports.scope();
      const held = bound(sessionId, token);
      if (!held || !live(scope)) return false;
      const { coordinator } = held;
      const snapshot = coordinator.snapshotNetworkRecovery(sessionId, held.token);
      if (!snapshot || snapshot.errorReason === REMOTE_RUN_ENDED_REASON) return false;
      const current = () => live(scope) && ports.coordinator() === coordinator && coordinator.isNetworkRecoveryWaitCurrent(sessionId, held.token);
      const row = await ports.readRow(sessionId).catch(() => null);
      if (!row || !current()) return false;
      const prior = saved.get(sessionId);
      const same = prior?.token === token && prior.scope === scope;
      const record: SavedNetworkRecoveryWait = {
        ...snapshot,
        sessionId,
        reason: entry.reason,
        agentDeviceId: entry.agentDeviceId,
        firstFailedAt: entry.firstFailedAt,
        expiresAt: entry.expiresAt,
        onlineAttempts: entry.onlineAttempts,
        ...(entry.sleepHeld ? { sleepHeld: true } : {}),
        id: same ? prior.record.id : ports.newId(),
        savedAt: same ? prior.record.savedAt : ports.clock.now(),
        route: savedWaitRoute(row),
      };
      const pending: Saved = { token, record, scope };
      saved.set(sessionId, pending);
      const stored = (await ports.store().saveUnless(record, keepsStoredOver(record, row), current).catch(() => 'skipped')) === 'saved';
      if (stored && current()) return true;
      if (saved.get(sessionId) === pending) saved.delete(sessionId);
      if (stored) await take(sessionId, record, scope);
      return false;
    },
    cancel(sessionId, token) {
      const origin = leases.get(token);
      if (!origin || origin.sessionId !== sessionId || origin.coordinator !== ports.coordinator()) return;
      const keepRecord = unsettled.delete(sessionId);
      if (!live(waitScope(sessionId, token))) return;
      leases.delete(token);
      const { coordinator } = origin;
      const sleeping = coordinator.isSleepRecoveryPending(sessionId, origin.token);
      if (keepRecord && saved.get(sessionId)?.token === token) saved.delete(sessionId);
      coordinator.cancelNetworkRecoveryWait(sessionId, origin.token);
      forget(sessionId, token);
      if (sleeping) ports.surfaceSuppressedError?.(sessionId);
    },
    async continueSession(sessionId, token, info): Promise<NetworkRecoveryContinueOutcome> {
      const scope = waitScope(sessionId, token);
      const held = bound(sessionId, token);
      const coordinator = held?.coordinator ?? null;
      const entry = saved.get(sessionId);
      const current = () => !!held && live(scope) && ports.coordinator() === held.coordinator
        && held.coordinator.isNetworkRecoveryWaitCurrent(sessionId, held.token);
      if (!coordinator || !live(scope) || entry?.token !== token || entry.scope !== scope) return current() ? 'superseded' : 'capacity-wait';
      const ok = await valid(entry.record);
      if (ok === null) return 'capacity-wait';
      if (!ok) return current() ? 'superseded' : 'capacity-wait';
      if (!current()) return 'capacity-wait';
      if (!(await take(sessionId, entry.record, scope))) return current() ? 'superseded' : 'capacity-wait';
      if (saved.get(sessionId) === entry) saved.delete(sessionId);
      if (!current()) {
        if (live(scope)) return 'superseded';
        if (!reinstate.has(sessionId)) reinstate.set(sessionId, entry);
        return 'capacity-wait';
      }
      const outcome = await coordinator.continueAfterNetworkRecovery(sessionId, held!.token, info);
      if (outcome === 'resumed' && leases.get(token) === held) leases.delete(token);
      return outcome;
    },
    log: (message, fields) => ports.log(message, fields),
  });

  async function restoreOne(record: SavedNetworkRecoveryWait, scope: string, coordinator: HostNetworkRecoveryCoordinator): Promise<void> {
    const sessionId = record.sessionId;
    if (saved.has(sessionId) || record.autoResumeStoppedAt !== undefined || hostCannotContinue(record)) return;
    const generation = coordinator.getGeneration(sessionId);
    const ok = await valid(record);
    if (ok === null || !live(scope) || ports.coordinator() !== coordinator || saved.has(sessionId)) return;
    if (!ok) {
      await take(sessionId, record, scope);
      return;
    }
    const pending: Saved = { token: 0, record, scope };
    saved.set(sessionId, pending);
    const restoredToken = coordinator.restoreNetworkRecovery(sessionId, record, generation);
    if (restoredToken === null) {
      if (saved.get(sessionId) === pending) saved.delete(sessionId);
      return;
    }
    const token = lease(sessionId, restoredToken, coordinator);
    pending.token = token;
    const restorable = await eligible(sessionId, token);
    unsettled.delete(sessionId);
    if (!restorable || !live(scope) || saved.get(sessionId) !== pending) {
      if (saved.get(sessionId) === pending) saved.delete(sessionId);
      if (live(scope) && ports.coordinator() === coordinator) release(token);
      return;
    }
    const restored = auto.restore(sessionId, token, {
      reason: record.reason, agentDeviceId: record.agentDeviceId, firstFailedAt: record.firstFailedAt,
      expiresAt: record.expiresAt, onlineAttempts: record.onlineAttempts, sleepHeld: record.sleepHeld,
    });
    if (!restored) {
      release(token);
      forget(sessionId, token);
    }
  }

  async function restoreAll(): Promise<void> {
    const scope = ports.scope();
    const coordinator = ports.coordinator();
    if (!coordinator || !live(scope)) return;
    for (const [sessionId, entry] of [...reinstate]) {
      if (entry.scope !== scope || reinstate.get(sessionId) !== entry) continue;
      const waiting = await valid(entry.record);
      if (!live(scope) || ports.coordinator() !== coordinator) return;
      if (reinstate.get(sessionId) !== entry || waiting === null) continue;
      if (!waiting) {
        reinstate.delete(sessionId);
        ports.log('network-recovery taken wait dropped: the session moved on during the hold', { sessionId, waitId: entry.record.id });
        continue;
      }
      const outcome = await ports.store().saveUnless(entry.record, () => true, () => live(scope)).catch(() => 'skipped' as const);
      if (outcome !== 'skipped' && reinstate.get(sessionId) === entry) reinstate.delete(sessionId);
      if (!live(scope) || ports.coordinator() !== coordinator) return;
    }
    for (const record of ports.store().readAll()) {
      if (!live(scope) || ports.coordinator() !== coordinator) return;
      await coordinator.ensureQueueRestored(record.sessionId);
      if (!live(scope) || ports.coordinator() !== coordinator) return;
      await restoreOne(record, scope, coordinator);
    }
  }

  function candidate(sessionId: string, id: number): boolean {
    const held = bound(sessionId, id);
    return !!held && held.coordinator.hasNetworkRecoveryCandidate(sessionId, held.token);
  }

  function suspendAll(): void {
    suspended = true;
    auto.suspend();
    for (const [sessionId, entry] of saved) {
      const held = leases.get(entry.token);
      leases.delete(entry.token);
      if (held?.sessionId === sessionId) held.coordinator.unloadNetworkRecovery(sessionId, held.token);
    }
    saved.clear();
  }

  return {
    onRecoverableError(
      sessionId: string, signals: NetworkRecoveryErrorSignals, token: number, coordinator: HostNetworkRecoveryCoordinator,
    ): Promise<boolean> {
      return enter(sessionId, signals, token, coordinator);
    },
    networkRecoverableErrorFor(coordinator: HostNetworkRecoveryCoordinator) {
      return ((sessionId, signals, item, token, sleepHeld) => {
        if (sleepHeld || item.origin?.kind === 'scheduler') {
          coordinator.cancelNetworkRecoveryWait(sessionId, token);
          return;
        }
        void enter(sessionId, signals, token, coordinator).catch(error => {
          ports.log('network-recovery arming threw', { sessionId, error: error instanceof Error ? error.message : String(error) });
        });
      }) satisfies NonNullable<AgentInputCoordinatorDeps['onNetworkRecoverableError']>;
    },
    restore(): Promise<void> {
      if (disposed || suspended) return Promise.resolve();
      const run = (restoring ?? Promise.resolve()).then(restoreAll, restoreAll);
      const tracked = run.finally(() => { if (restoring === tracked) restoring = null; });
      restoring = tracked;
      return tracked;
    },
    hasSavedOrActiveWait(sessionId: string): boolean {
      return saved.has(sessionId) || auto.hasWaitingSession(sessionId)
        || ports.coordinator()?.hasNetworkRecoveryWait(sessionId) === true;
    },
    noteProjection(sessionId: string): void {
      const entry = saved.get(sessionId);
      if (entry && entry.token > 0 && !candidate(sessionId, entry.token)) {
        leases.delete(entry.token);
        forget(sessionId, entry.token);
      }
    },
    noteUserAction(sessionId: string): void {
      reinstate.delete(sessionId);
      auto.noteUserAction(sessionId);
      forget(sessionId);
    },
    noteProgress(sessionId: string): void {
      auto.noteProgress(sessionId);
    },
    noteSessionClosed(sessionId: string): void {
      reinstate.delete(sessionId);
      auto.noteSessionClosed(sessionId);
      const entry = saved.get(sessionId);
      if (entry && entry.token > 0 && !candidate(sessionId, entry.token)) forget(sessionId, entry.token);
    },
    notifyNetworkChanged(source?: 'network-change' | 'system-resume' | 'device-link-connected'): void {
      auto.notifyNetworkChanged(source);
    },
    notifyConnectivityConfirmed(): void {
      auto.notifyConnectivityConfirmed();
    },
    notifyRemoteDeviceOnline(agentDeviceId: string): void {
      auto.notifyRemoteDeviceOnline(agentDeviceId);
    },
    suspend(): void {
      if (!disposed) suspendAll();
    },
    resume(): Promise<void> {
      if (disposed) return Promise.resolve();
      suspended = false;
      return this.restore();
    },
    flush(): Promise<void> {
      return ports.store().flush();
    },
    dispose(): void {
      if (disposed) return;
      suspendAll();
      disposed = true;
      auto.dispose();
    },
  };
}

export type HostNetworkRecovery = ReturnType<typeof createHostNetworkRecovery>;
