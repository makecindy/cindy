import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
} from '../../../desktop/src/main/appSessionState.js';
import {
  getCurrentDbClientSnapshot,
  onCurrentDbClientInstalled,
} from '../../../desktop/src/main/localDb/client/current.js';
import {
  createProviderShareGuestExecutionBindings,
  type GuestExecutionDeviceLink,
  type GuestExecutionSession,
} from '../agent/wave4/providerShareGuestExecutionCore.js';
import {
  createHostProviderGroupShareOutbound,
  type HostProviderGroupShareOutboundDeps,
} from './provider-group-share-outbound.js';
import {
  createHostCrossRegionShareExecutorLink,
  type HostCrossRegionShareExecutorLinkDeps,
} from './provider-share-cross-region-executor-link.js';

export const HOST_SHARE_GUEST_EXECUTION_NOTES = {
  wiring: 'Host 作为来宾发起、继续、停止分享对话的出站装配：由 shared-model-tasks 接入普通任务和分组；跨区端口由分享会话供给，没有时直接拒绝。装配本身不注册通道、不起定时器。',
  reuse: '直接组合既有 createHostProviderGroupShareOutbound、deviceLink.createShareExecutorLink 与 createHostCrossRegionShareExecutorLink，通过稳定链路实例缓存与动态会话订阅桥接接入本机分享域。',
  failClosed: '同区与跨区严格按当前已收名单与账号所在区判定，跨区缺失、断开、换代或失权时不回退同区；换号、hold、断连与属主撤权同步中止在途与活跃对话。',
  dispose: 'dispose 幂等：先等待组合出站在原作用域有效窗口内完成有界名额归还，再关闭绑定并撤除全部动态监听。',
} as const;

type CrossRegionLive = HostCrossRegionShareExecutorLinkDeps['live'];

export interface HostShareGuestExecutionDeps
  extends Omit<
    HostProviderGroupShareOutboundDeps,
    'shareDirectory' | 'link' | 'sameRegion' | 'crossRegion' | 'changes'
  > {
  realm(): 'cn' | 'global' | null;
  session(): GuestExecutionSession | null;
  deviceLink(): GuestExecutionDeviceLink | null;
  crossRegion?(): { readonly live: CrossRegionLive } | null;
  crossRegionTimeoutMs?: number;
  readonly changes: readonly ((listener: () => void) => () => void)[];
}

function ownedDatabase() {
  const snapshot = getCurrentDbClientSnapshot();
  const { dataOwnerId } = getActiveDataOwnerPushStamp();
  return snapshot && dataOwnerId && snapshot.userId === dataOwnerId && !isAppSessionBoundaryPending() ? snapshot : null;
}

export function createHostShareGuestExecution(deps: HostShareGuestExecutionDeps) {
  let boundaryEpoch = 0;
  const boundaryListeners: Array<() => void> = [];
  let offBoundary: (() => void) | null = null;

  const onBoundaryChange = (listener: () => void) => {
    if (!offBoundary) {
      offBoundary = onAppSessionInvalidated(() => {
        boundaryEpoch++;
        for (const item of [...boundaryListeners]) {
          try { item(); } catch {}
        }
      });
    }
    let active = true;
    boundaryListeners.push(listener);
    return () => {
      if (!active) return;
      active = false;
      const index = boundaryListeners.indexOf(listener);
      if (index >= 0) boundaryListeners.splice(index, 1);
      if (boundaryListeners.length === 0 && offBoundary) {
        const stop = offBoundary;
        offBoundary = null;
        stop();
      }
    };
  };

  const defaultOwnerScope = (): string | null => {
    const snapshot = ownedDatabase();
    const stamp = getActiveDataOwnerPushStamp();
    return snapshot ? `${activeOwnerScopeKey()}:${stamp.ownerGeneration}:${snapshot.clientEpoch}:${boundaryEpoch}` : null;
  };

  const ownerScope = deps.ownerScope ?? defaultOwnerScope;
  const outerChanges = deps.ownerScope
    ? deps.changes
    : [...deps.changes, onBoundaryChange, onCurrentDbClientInstalled];

  const bindings = createProviderShareGuestExecutionBindings<CrossRegionLive>({
    writable: deps.writable,
    held: deps.held,
    holdGeneration: deps.holdGeneration,
    ownerScope,
    realm: deps.realm,
    session: deps.session,
    deviceLink: deps.deviceLink,
    ...(deps.crossRegion ? { crossRegion: deps.crossRegion } : {}),
    createCrossRegionLink: input => createHostCrossRegionShareExecutorLink({
      ...input,
      ...(deps.crossRegionTimeoutMs !== undefined ? { timeoutMs: deps.crossRegionTimeoutMs } : {}),
    }),
    changes: outerChanges,
  });

  const outbound = createHostProviderGroupShareOutbound({
    writable: bindings.writable,
    held: deps.held,
    holdGeneration: deps.holdGeneration,
    ownerScope,
    shareDirectory: bindings.shareDirectory,
    link: bindings.link,
    sameRegion: bindings.sameRegion,
    crossRegion: bindings.crossRegion,
    ...(deps.restarting ? { restarting: deps.restarting } : {}),
    changes: bindings.changes,
    ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.monotonic ? { monotonic: deps.monotonic } : {}),
    ...(deps.newId ? { newId: deps.newId } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    deviceStarter: deps.deviceStarter,
    ...(deps.readSession ? { readSession: deps.readSession } : {}),
    readProviderGroupBinding: deps.readProviderGroupBinding,
    rgPath: deps.rgPath,
    ...(deps.codexPath !== undefined ? { codexPath: deps.codexPath } : {}),
    mcpProviders: deps.mcpProviders,
    prepareMcpBridge: deps.prepareMcpBridge,
    ...(deps.makerMemory ? { makerMemory: deps.makerMemory } : {}),
    ...(deps.canInheritProjectMemory ? { canInheritProjectMemory: deps.canInheritProjectMemory } : {}),
    ...(deps.skipCredentialConsent ? { skipCredentialConsent: deps.skipCredentialConsent } : {}),
    ...(deps.managedSkills ? { managedSkills: deps.managedSkills } : {}),
    disabledSkillPaths: deps.disabledSkillPaths,
    ...(deps.ghostRoster ? { ghostRoster: deps.ghostRoster } : {}),
    ...(deps.webFetch ? { webFetch: deps.webFetch } : {}),
    ...(deps.credentialConsent ? { credentialConsent: deps.credentialConsent } : {}),
    ...(deps.createPool ? { createPool: deps.createPool } : {}),
    ...(deps.onDiagnostic ? { onDiagnostic: deps.onDiagnostic } : {}),
  });

  let disposing: Promise<void> | null = null;
  const dispose = () => {
    disposing ??= (async () => {
      try {
        await outbound.dispose();
      } finally {
        bindings.close();
      }
    })();
    return disposing;
  };

  return {
    starter: outbound.starter,
    handoff: outbound.handoff,
    shareAccess: outbound.shareAccess,
    routeReady: outbound.routeReady,
    readTask: outbound.readTask,
    sync: bindings.sync,
    dispose,
    disposed: outbound.disposed,
  };
}

export type HostShareGuestExecution = ReturnType<typeof createHostShareGuestExecution>;
export type { GuestExecutionDeviceLink, GuestExecutionSession };
