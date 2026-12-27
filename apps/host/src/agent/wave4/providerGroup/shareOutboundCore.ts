import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import type { GroupDeviceAccess } from './deviceDispatchCore.js';
import type {
  ProviderGroupShareAdmission,
  ProviderGroupShareExecutor,
  ProviderGroupShareHandoff,
  ProviderGroupShareTarget,
  ProviderGroupShareTaskRead,
} from './shareHandoffCore.js';
import type { HostShareDirectoryAccess } from '../providerShareAccessCore.js';
import type {
  ProviderShareSessionStarter,
  ShareSessionOutboundPort,
} from '../providerShareSessionStarterCore.js';

type ShareCanStart = (target: ProviderGroupShareTarget, sessionId: string) => boolean;

export const PROVIDER_GROUP_SHARE_OUTBOUND_CORE_NOTES = {
  dormant: '分组共享出站组合核心：休眠，零生产导入者，不注册通道，不起定时器，不碰桌面与数据库实现。',
  shared: '启动器、路由证明与分组交接共用同一份执行器出站实例，任何一侧持有的授权、续租与断链作废保持一致。',
  fence: '每次捕获取权、交接和分派复核都同时锁住账号作用域、资料保护代次与销毁状态；hold 撤回、跨 hold 往返、换号、切库或旧代晚到均立即中止并作废，且旧代晚到的 release 不会误伤新一代活跃租约，不降级到本机或同账号设备。',
  dispose: 'dispose 幂等且防重入：同步置销毁态、中止在途交接并通知监听者结束活跃会话（不等待在途交接与会话消息回包），在原账号、可写与 hold 代次仍一致时仅对已有活跃授权保留有界归还窗口（由执行器 releaseTimeoutMs 15s 兜底，外层 #25894 另设 10s 关闭上限），随后关闭归还窗口。',
} as const;

type Unsubscribe = () => void;
type ChangeSubscribe = (listener: () => void) => Unsubscribe;
type SharedAdmission = Extract<ProviderGroupShareAdmission, { kind: 'share' }>;

export interface ProviderGroupShareOutboundExecutorPort {
  readonly executor: ProviderGroupShareExecutor;
  readonly outbound: ShareSessionOutboundPort;
  dispose(): Promise<void>;
}

export interface ProviderGroupShareOutboundRoutePort {
  routeReady(target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean;
  readTask(sessionId: string): ProviderGroupShareTaskRead | null;
}

export interface ProviderGroupShareOutboundGroupPort {
  readonly handoff: ProviderGroupShareHandoff;
  shareAccess(shareId: string): GroupDeviceAccess | null;
}

export interface ProviderGroupShareOutboundCoreDeps {
  writable(): boolean;
  held(): boolean;
  holdGeneration(): number;
  ownerScope(): string | null;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  readonly changes?: readonly ChangeSubscribe[];
  createExecutorOutbound(wiring: {
    writable(): boolean;
    shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
    readonly changes: readonly ChangeSubscribe[];
  }): ProviderGroupShareOutboundExecutorPort;
  createSessionStarter(wiring: {
    shareOutbound(): ShareSessionOutboundPort | null;
    writable(): boolean;
    ownerScope(): string | null;
    held(): boolean;
    holdGeneration(): number;
    readonly changes: readonly ChangeSubscribe[];
  }): ProviderShareSessionStarter;
  createShareRoute(wiring: {
    held(): boolean;
    holdGeneration(): number;
    executor(): Pick<ProviderGroupShareExecutor, 'authorization'> | null;
    shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
    readonly canStartShare: ShareCanStart;
  }): ProviderGroupShareOutboundRoutePort;
  createGroupShare(wiring: {
    writable(): boolean;
    executor(): ProviderGroupShareExecutor | null;
    shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
    readTask(sessionId: string): ProviderGroupShareTaskRead | null;
    routeReady(target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean;
  }): ProviderGroupShareOutboundGroupPort;
}

function unavailable(): Error {
  return new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] shared provider access is unavailable on this computer');
}

function allShareKeys(config: ProviderGroupConfig): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const member of config.members) {
    if (member.kind === 'share') keys.add(member.key);
  }
  return keys;
}

export function createProviderGroupShareOutboundCore(deps: ProviderGroupShareOutboundCoreDeps) {
  type ScopeSnapshot = { readonly owner: string | null; readonly holdGeneration: number };
  type ActiveAdmission = {
    readonly admission: SharedAdmission;
    readonly scope: ScopeSnapshot;
  };
  type InFlightHandoff = {
    readonly epoch: number;
    readonly admission: SharedAdmission;
    readonly scope: ScopeSnapshot;
    readonly priorAdmission: SharedAdmission | null;
    deferredPriorRelease: boolean;
  };
  let disposedState = false;
  let disposing: Promise<void> | null = null;
  let disposeReleaseScope: ScopeSnapshot | null = null;
  let disposeReleaseShares: ReadonlySet<string> = new Set();
  let handoffEpoch = 0;
  const disposeAbort = new AbortController();
  const internalListeners = new Set<() => void>();
  const activeAdmissions = new Map<string, ActiveAdmission>();
  const inFlightHandoffs = new Map<string, InFlightHandoff>();
  const sessionEpochs = new Map<string, number>();

  const clearDisposeRelease = () => {
    disposeReleaseScope = null;
    disposeReleaseShares = new Set();
  };

  const emitInternalChange = () => {
    for (const listener of [...internalListeners]) {
      try { listener(); } catch {}
    }
  };

  const onInternalChange: ChangeSubscribe = listener => {
    if (disposedState) return () => {};
    internalListeners.add(listener);
    return () => { internalListeners.delete(listener); };
  };

  const combinedChanges: readonly ChangeSubscribe[] = [
    ...(deps.changes ?? []),
    onInternalChange,
  ];

  const isHeld = (): boolean => disposedState || deps.held() === true;

  const isLiveScope = (): boolean =>
    deps.writable() === true && deps.held() !== true && deps.ownerScope() !== null;

  const isScopeActive = (): boolean => !disposedState && isLiveScope();

  const isDisposeReleaseActive = (): boolean =>
    disposeReleaseScope !== null
    && isLiveScope()
    && deps.ownerScope() === disposeReleaseScope.owner
    && deps.holdGeneration() === disposeReleaseScope.holdGeneration;

  const isExecutorWritable = (): boolean =>
    (disposedState ? isDisposeReleaseActive() : isScopeActive());

  const captureScope = (): ScopeSnapshot => ({
    owner: deps.ownerScope(),
    holdGeneration: deps.holdGeneration(),
  });

  const assertScopeUnchanged = (captured: ScopeSnapshot) => {
    if (!isScopeActive() || deps.ownerScope() !== captured.owner || deps.holdGeneration() !== captured.holdGeneration) {
      throw unavailable();
    }
  };

  const shareDirectory = (): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null => {
    if (!isScopeActive()) return null;
    const raw = deps.shareDirectory();
    if (!raw) return null;
    return {
      captureShareGuestAccess(shareId: string) {
        if (!isScopeActive()) throw unavailable();
        const captured = captureScope();
        const access = raw.captureShareGuestAccess(shareId);
        return {
          ...access,
          assertCurrent() {
            assertScopeUnchanged(captured);
            access.assertCurrent();
          },
        };
      },
    };
  };

  const executorShareDirectory = (): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null => {
    if (!disposedState) return shareDirectory();
    if (!isDisposeReleaseActive()) return null;
    const pinned = disposeReleaseScope!;
    const allowedShares = disposeReleaseShares;
    const raw = deps.shareDirectory();
    if (!raw) return null;
    return {
      captureShareGuestAccess(shareId: string) {
        if (!allowedShares.has(shareId) || !isDisposeReleaseActive()
          || deps.ownerScope() !== pinned.owner || deps.holdGeneration() !== pinned.holdGeneration) {
          throw unavailable();
        }
        const access = raw.captureShareGuestAccess(shareId);
        return {
          ...access,
          assertCurrent() {
            if (!allowedShares.has(shareId) || !isDisposeReleaseActive()
              || deps.ownerScope() !== pinned.owner || deps.holdGeneration() !== pinned.holdGeneration) {
              throw unavailable();
            }
            access.assertCurrent();
          },
        };
      },
    };
  };

  const executorOutbound = deps.createExecutorOutbound({
    writable: isExecutorWritable,
    shareDirectory: executorShareDirectory,
    changes: combinedChanges,
  });

  const currentExecutor = (): ProviderGroupShareExecutor | null =>
    (isScopeActive() ? executorOutbound.executor : null);

  const rawStarter = deps.createSessionStarter({
    shareOutbound: () => (disposedState ? null : executorOutbound.outbound),
    writable: isScopeActive,
    ownerScope: () => (disposedState ? null : deps.ownerScope()),
    held: isHeld,
    holdGeneration: () => deps.holdGeneration(),
    changes: combinedChanges,
  });

  const canStartShare: ShareCanStart = (target, sessionId) =>
    !disposedState && rawStarter.canStartShare(target, sessionId);

  const route = deps.createShareRoute({
    held: isHeld,
    holdGeneration: () => deps.holdGeneration(),
    executor: currentExecutor,
    shareDirectory,
    canStartShare,
  });

  const groupShare = deps.createGroupShare({
    writable: isScopeActive,
    executor: currentExecutor,
    shareDirectory,
    readTask: sessionId => (disposedState ? null : route.readTask(sessionId)),
    routeReady: (target, sessionId, executorDeviceId) =>
      isScopeActive() && route.routeReady(target, sessionId, executorDeviceId),
  });

  const handoff: ProviderGroupShareHandoff = {
    unreachable(config, read) {
      if (!isScopeActive()) return allShareKeys(config);
      return groupShare.handoff.unreachable(config, read);
    },
    admit(pick, context) {
      if (pick.member.kind !== 'share') return groupShare.handoff.admit(pick, context);
      if (!isScopeActive()) return Object.freeze({ kind: 'refused' as const, reason: 'unreachable' as const });
      return groupShare.handoff.admit(pick, context);
    },
    async handoff(sessionId: string, admission: SharedAdmission, check: () => void, signal: AbortSignal): Promise<boolean> {
      if (!isScopeActive()) throw unavailable();
      if (inFlightHandoffs.has(sessionId)) {
        throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff already in progress');
      }
      const captured = captureScope();
      const myEpoch = ++handoffEpoch;
      const priorAdmission = activeAdmissions.get(sessionId)?.admission ?? null;
      const flight: InFlightHandoff = {
        epoch: myEpoch,
        admission,
        scope: captured,
        priorAdmission,
        deferredPriorRelease: false,
      };
      const scopeAbort = new AbortController();
      const checkScope = () => {
        if (scopeAbort.signal.aborted) return;
        try {
          assertScopeUnchanged(captured);
        } catch (error) {
          scopeAbort.abort(error);
        }
      };
      const offs: Unsubscribe[] = [];
      const detachScope = () => {
        for (const off of offs.splice(0)) {
          try { off(); } catch {}
        }
      };
      let succeeded = false;
      inFlightHandoffs.set(sessionId, flight);
      sessionEpochs.set(sessionId, myEpoch);
      try {
        for (const subscribe of combinedChanges) {
          offs.push(subscribe(checkScope));
        }
        const combinedSignal = AbortSignal.any([signal, disposeAbort.signal, scopeAbort.signal]);
        const guardedCheck = () => {
          combinedSignal.throwIfAborted();
          assertScopeUnchanged(captured);
          check();
        };
        checkScope();
        const leased = await groupShare.handoff.handoff(sessionId, admission, guardedCheck, combinedSignal);
        try {
          guardedCheck();
          if (sessionEpochs.get(sessionId) !== myEpoch) throw unavailable();
        } catch (error) {
          if (leased) {
            await groupShare.handoff.release(sessionId, admission).catch(() => undefined);
          }
          throw error;
        }
        activeAdmissions.set(sessionId, { admission, scope: captured });
        succeeded = true;
        return leased;
      } finally {
        detachScope();
        if (inFlightHandoffs.get(sessionId) === flight) {
          inFlightHandoffs.delete(sessionId);
        }
        if (!succeeded && flight.deferredPriorRelease && flight.priorAdmission
          && activeAdmissions.get(sessionId)?.admission === flight.priorAdmission) {
          activeAdmissions.delete(sessionId);
          if (!disposedState && isScopeActive()) {
            let current = true;
            try { flight.priorAdmission.access.assertCurrent(); } catch { current = false; }
            if (current) {
              await groupShare.handoff.release(sessionId, flight.priorAdmission).catch(() => undefined);
            }
          }
        }
      }
    },
    authorized(sessionId, admission) {
      if (!isScopeActive()) throw unavailable();
      return groupShare.handoff.authorized(sessionId, admission);
    },
    release(sessionId, admission) {
      if (disposedState || !isScopeActive()) return Promise.resolve();
      const flight = inFlightHandoffs.get(sessionId);
      if (flight) {
        if (flight.priorAdmission === admission) {
          flight.deferredPriorRelease = true;
        }
        return Promise.resolve();
      }
      if (activeAdmissions.get(sessionId)?.admission !== admission) return Promise.resolve();
      try {
        admission.access.assertCurrent();
      } catch {
        activeAdmissions.delete(sessionId);
        return Promise.resolve();
      }
      activeAdmissions.delete(sessionId);
      return groupShare.handoff.release(sessionId, admission);
    },
    leave(sessionId) {
      activeAdmissions.delete(sessionId);
      sessionEpochs.delete(sessionId);
      groupShare.handoff.leave(sessionId);
    },
  };

  const shareAccess = (shareId: string): GroupDeviceAccess | null => {
    if (!isScopeActive()) return null;
    const captured = captureScope();
    const access = groupShare.shareAccess(shareId);
    if (!access) return null;
    return () => {
      assertScopeUnchanged(captured);
      access();
    };
  };

  const starter: ProviderShareSessionStarter = {
    startDeviceAgentSession: input => rawStarter.startDeviceAgentSession(input),
    canStartShare,
    lastDiagnostic: sessionId => rawStarter.lastDiagnostic(sessionId),
    poolForPeer: wirePeer => rawStarter.poolForPeer(wirePeer),
  };

  const routeReady = (target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean =>
    isScopeActive() && route.routeReady(target, sessionId, executorDeviceId);

  const readTask = (sessionId: string): ProviderGroupShareTaskRead | null =>
    (disposedState ? null : route.readTask(sessionId));

  const dispose = (): Promise<void> => {
    if (disposing) return disposing;
    const settled = Promise.withResolvers<void>();
    disposing = settled.promise;
    const currentScope = isLiveScope() ? captureScope() : null;
    const releaseShares = new Set<string>();
    if (currentScope) {
      for (const { admission, scope } of activeAdmissions.values()) {
        if (scope.owner === currentScope.owner && scope.holdGeneration === currentScope.holdGeneration) {
          releaseShares.add(admission.target.shareId);
        }
      }
      for (const flight of inFlightHandoffs.values()) {
        if (flight.scope.owner === currentScope.owner && flight.scope.holdGeneration === currentScope.holdGeneration) {
          releaseShares.add(flight.admission.target.shareId);
        }
      }
    }
    disposedState = true;
    if (currentScope && releaseShares.size > 0) {
      disposeReleaseScope = currentScope;
      disposeReleaseShares = releaseShares;
    }
    activeAdmissions.clear();
    inFlightHandoffs.clear();
    sessionEpochs.clear();
    if (!disposeAbort.signal.aborted) disposeAbort.abort(unavailable());
    let outboundDisposing: Promise<void>;
    try {
      outboundDisposing = Promise.resolve(executorOutbound.dispose());
    } catch (error) {
      clearDisposeRelease();
      emitInternalChange();
      internalListeners.clear();
      settled.reject(error);
      return disposing;
    }
    emitInternalChange();
    internalListeners.clear();
    outboundDisposing.then(
      () => {
        clearDisposeRelease();
        settled.resolve();
      },
      error => {
        clearDisposeRelease();
        settled.reject(error);
      },
    );
    return disposing;
  };

  return {
    starter,
    handoff,
    shareAccess,
    routeReady,
    readTask,
    dispose,
    disposed: () => disposedState,
  };
}

export type ProviderGroupShareOutbound = ReturnType<typeof createProviderGroupShareOutboundCore>;
