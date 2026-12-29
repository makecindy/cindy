import { eq } from 'drizzle-orm';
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
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { createProviderGroupShareOutboundCore } from '../agent/wave4/providerGroup/shareOutboundCore.js';
import type { ShareSessionRow } from '../agent/wave4/providerShareSessionStarterCore.js';
import { createHostProviderGroupShare } from './provider-group-share-handoff.js';
import { createHostProviderGroupShareRoute } from './provider-group-share-route.js';
import {
  createHostShareExecutorOutbound,
  type HostShareExecutorOutboundDeps,
} from './provider-share-executor-outbound.js';
import {
  createHostShareSessionStarter,
  type HostShareSessionStarterDeps,
} from './provider-share-session-starter.js';

export const HOST_PROVIDER_GROUP_SHARE_OUTBOUND_NOTES = {
  dormant: '分组共享出站与启动器组合装配：休眠，零生产导入者，不注册通道、不进 IPC 入口表和 main.ts、不接生产设备、不开切换、不起定时器。',
  shared: '复用真实 createHostShareExecutorOutbound，让 createHostShareSessionStarter、createHostProviderGroupShareRoute（接入 canStartShare）与 createHostProviderGroupShare 共用同一份执行器与出站传输。',
  d7: '直接返回 starter 及可供分组执行属主消费的 handoff 与 shareAccess(shareId)（与 D7 shareExecution 端口结构一致），不改 provider-group-owner、provider-group-execution 或桌面守卫。',
  scope: '会话行默认从当前账号的本地会话库同步读取，默认作用域同时绑定账号键、数据库 clientEpoch 与会话边界代次，并自动订阅 onAppSessionInvalidated 与 onCurrentDbClientInstalled，拒绝不降级。',
} as const;

export interface HostProviderGroupShareOutboundDeps
  extends Omit<HostShareExecutorOutboundDeps, 'writable' | 'shareDirectory' | 'changes'>,
    Omit<
      HostShareSessionStarterDeps,
      'shareOutbound' | 'writable' | 'ownerScope' | 'held' | 'holdGeneration' | 'changes' | 'readSession'
    > {
  writable(): boolean;
  held(): boolean;
  holdGeneration(): number;
  ownerScope?(): string | null;
  shareDirectory: HostShareExecutorOutboundDeps['shareDirectory'];
  readonly changes: HostShareExecutorOutboundDeps['changes'];
  readSession?(sessionId: string): ShareSessionRow | null;
}

function ownedDatabase() {
  const snapshot = getCurrentDbClientSnapshot();
  const { dataOwnerId } = getActiveDataOwnerPushStamp();
  return snapshot && dataOwnerId && snapshot.userId === dataOwnerId && !isAppSessionBoundaryPending() ? snapshot : null;
}

function readOwnedSession(sessionId: string): ShareSessionRow | null {
  const snapshot = ownedDatabase();
  if (!snapshot) return null;
  const row = snapshot.client.drizzle.select({
    status: sessions.status,
    agentKind: sessions.agentKind,
    workspaceKind: sessions.workspaceKind,
    workingDir: sessions.workingDir,
    remoteHostId: sessions.remoteHostId,
  }).from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!row || row.status !== 'active' || ownedDatabase() !== snapshot) return null;
  return {
    agentKind: row.agentKind,
    workspaceKind: row.workspaceKind,
    workingDir: row.workingDir,
    remoteHostId: row.remoteHostId,
  };
}

export function createHostProviderGroupShareOutbound(deps: HostProviderGroupShareOutboundDeps) {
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
    boundaryListeners.push(listener);
    return () => {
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
    return snapshot ? `${activeOwnerScopeKey()}:${snapshot.clientEpoch}:${boundaryEpoch}` : null;
  };

  const ownerScope = deps.ownerScope ?? defaultOwnerScope;
  const readSession = deps.readSession ?? readOwnedSession;
  const changes = deps.ownerScope
    ? deps.changes
    : [...deps.changes, onBoundaryChange, onCurrentDbClientInstalled];

  return createProviderGroupShareOutboundCore({
    writable: deps.writable,
    held: deps.held,
    holdGeneration: deps.holdGeneration,
    ownerScope,
    shareDirectory: deps.shareDirectory,
    changes,
    createExecutorOutbound: wiring => createHostShareExecutorOutbound({
      writable: wiring.writable,
      shareDirectory: wiring.shareDirectory,
      link: deps.link,
      sameRegion: deps.sameRegion,
      ...(deps.crossRegion ? { crossRegion: deps.crossRegion } : {}),
      ...(deps.restarting ? { restarting: deps.restarting } : {}),
      changes: wiring.changes,
      ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.monotonic ? { monotonic: deps.monotonic } : {}),
      ...(deps.newId ? { newId: deps.newId } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    }),
    createSessionStarter: wiring => createHostShareSessionStarter({
      deviceStarter: deps.deviceStarter,
      shareOutbound: wiring.shareOutbound,
      writable: wiring.writable,
      ownerScope: wiring.ownerScope,
      held: wiring.held,
      holdGeneration: wiring.holdGeneration,
      changes: wiring.changes,
      readSession,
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
    }),
    createShareRoute: wiring => createHostProviderGroupShareRoute({
      held: wiring.held,
      holdGeneration: wiring.holdGeneration,
      executor: wiring.executor,
      shareDirectory: wiring.shareDirectory,
      canStartShare: wiring.canStartShare,
    }),
    createGroupShare: wiring => createHostProviderGroupShare({
      writable: wiring.writable,
      executor: wiring.executor,
      shareDirectory: wiring.shareDirectory,
      readTask: wiring.readTask,
      routeReady: wiring.routeReady,
      ...(deps.now ? { now: deps.now } : {}),
    }),
  });
}

export type HostProviderGroupShareOutbound = ReturnType<typeof createHostProviderGroupShareOutbound>;
