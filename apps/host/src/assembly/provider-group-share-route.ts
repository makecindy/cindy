import { eq } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { ProviderGroupShareExecutor, ProviderGroupShareTaskRead } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { createProviderGroupShareRouteReady, type CanStartShare } from '../agent/wave4/providerGroup/shareRouteReadyCore.js';
import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';

export const HOST_PROVIDER_GROUP_SHARE_ROUTE_NOTES = {
  dormant: '分组共享成员的会话路由证明装配：休眠，暂无生产导入者，不注册通道，不起定时器，只读会话库。',
  wiring: 'routeReady 与 readTask 一起接进分组共享交接装配；executor 必须是交接与出站共用的同一个实例，否则读不到授权，一律为假。',
  start: 'canStartShare 由共享启动器接入；没接时一律为假，共享成员在选择前就被排除。',
  read: '会话行从当前账号的会话库同步读取；账号切换途中、没有登录账号、库不是这个账号的或读取期间库被换掉，都算读不到。',
} as const;

export interface HostProviderGroupShareRouteDeps {
  held(): boolean;
  holdGeneration(): number;
  executor(): Pick<ProviderGroupShareExecutor, 'authorization'> | null;
  shareDirectory(): Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> | null;
  readonly canStartShare?: CanStartShare;
}

function ownedDatabase() {
  const snapshot = getCurrentDbClientSnapshot();
  const { dataOwnerId } = getActiveDataOwnerPushStamp();
  return snapshot && dataOwnerId && snapshot.userId === dataOwnerId && !isAppSessionBoundaryPending() ? snapshot : null;
}

function readSession(sessionId: string) {
  const snapshot = ownedDatabase();
  if (!snapshot) return null;
  const row = snapshot.client.drizzle.select({
    status: sessions.status, agentKind: sessions.agentKind, model: sessions.model, agentDeviceId: sessions.agentDeviceId,
    remoteHostId: sessions.remoteHostId, sdkSessionId: sessions.sdkSessionId,
  }).from(sessions).where(eq(sessions.id, sessionId)).get();
  return row && ownedDatabase() === snapshot ? row : null;
}

export function createHostProviderGroupShareRoute(deps: HostProviderGroupShareRouteDeps) {
  const routeReady = createProviderGroupShareRouteReady({
    scope() {
      const snapshot = ownedDatabase();
      return snapshot && `${activeOwnerScopeKey()}:${snapshot.clientEpoch}`;
    },
    held: () => deps.held(),
    holdGeneration: () => deps.holdGeneration(),
    readSession,
    captureAccess(shareId) {
      const directory = deps.shareDirectory();
      if (!directory) throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] shared provider access is unavailable on this computer');
      return directory.captureShareGuestAccess(shareId);
    },
    authorization: (sessionId, memberKey) => deps.executor()?.authorization(sessionId, memberKey) ?? null,
    ...(deps.canStartShare ? { canStartShare: deps.canStartShare } : {}),
  });
  const readTask = (sessionId: string): ProviderGroupShareTaskRead | null => readSession(sessionId);
  return { routeReady, readTask };
}

export type HostProviderGroupShareRoute = ReturnType<typeof createHostProviderGroupShareRoute>;
