import { isDeepStrictEqual } from 'node:util';
import { providerShareIdOfAgentDeviceId } from '../../../../../desktop/src/shared/providerShare.js';
import {
  nativeSessionIdOf, type ProviderGroupShareAccess, type ProviderGroupShareGrant, type ProviderGroupShareTarget,
} from './shareHandoffCore.js';

export const PROVIDER_GROUP_SHARE_ROUTE_READY_NOTES = {
  role: 'routeReady(target, sessionId, executorDeviceId) 的判断：只有能证明这条会话此刻能派到这份分享、历史也在那台电脑上，才返回 true。每个检查点同步调用，不发网络请求，不写库。',
  start: 'canStartShare(target, sessionId) 由共享启动器提供，回答启动器此刻能不能派这条会话；没接、抛错或返回的不是 true 都算不能。',
  before: '选择前 executorDeviceId 为 null：会话行可读、正在使用、不是 SSH 会话；已有原生会话 id 时，会话行必须已经落在这份分享上，否则历史在别处。',
  after: '拿到授权后：executor 里必须有同一分享、会话、成员的有效授权，且就是属主实际分到的电脑。有原生会话 id 时授权还要带 historyChecked：交接时核实过历史（当时没有，或属主查到的就是这台）。交接前后都核对过 id 没变，所以之后换了别的 id，只能是这份授权下的对话写回的（清空后新开、远端找不到旧对话而重开），同样在这台电脑上；对照桌面沿用仍有效的授权时也不比 id。没有这个标记就算没有证明。',
  invariant: '切换引擎或位置时会清掉原生会话 id（agentSwitchRows）；分组派发只改位置、不清 id，但它把有历史的会话限定在原来的成员上，而选择前这里又要求会话行已经落在这份分享上。所以会话行在这份分享上时，非空的 id 就是在这份分享上产生的。授权有效期间，非空的 id 由这条路由上启动的对话写回；例外是导入的 Pi 任务重新选文件夹，会写入本机副本的 id 且不看会话在哪，要由那条路径在会话不在本机时拒绝。具体是分享里的哪一台只有属主知道，由 executor 在申请前查。',
  fence: '读取前后各取一次账号与会话库的标识、资料保护及其代次，会话行也读两次；任何一处读不到、变了或抛错都返回 false。',
} as const;

export interface ShareRouteSession {
  readonly status: string;
  readonly agentDeviceId: string | null;
  readonly remoteHostId: string | null;
  readonly sdkSessionId: string | null;
}

export type CanStartShare = (target: ProviderGroupShareTarget, sessionId: string) => boolean;

export interface ShareRouteReadyPorts {
  scope(): string | null;
  held(): boolean;
  holdGeneration(): number;
  readSession(sessionId: string): ShareRouteSession | null;
  captureAccess(shareId: string): ProviderGroupShareAccess;
  authorization(sessionId: string, memberKey: string): ProviderGroupShareGrant | null;
  readonly canStartShare?: CanStartShare;
}

export function createProviderGroupShareRouteReady(ports: ShareRouteReadyPorts) {
  function granted(target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string, nativeSessionId: string | null): boolean {
    const grant = ports.authorization(sessionId, target.memberKey);
    if (!grant || grant.phase !== 'granted' || grant.shareId !== target.shareId || grant.sessionId !== sessionId
      || grant.memberKey !== target.memberKey || grant.executorDeviceId !== executorDeviceId) return false;
    grant.assertCurrent();
    return !nativeSessionId || grant.historyChecked === true;
  }

  function proven(target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean {
    if (providerShareIdOfAgentDeviceId(target.agentDeviceId) !== target.shareId) return false;
    const scope = ports.scope();
    const generation = ports.holdGeneration();
    if (!scope || ports.held()) return false;
    const access = ports.captureAccess(target.shareId);
    const row = ports.readSession(sessionId);
    if (!row || row.status !== 'active' || row.remoteHostId) return false;
    const nativeSessionId = nativeSessionIdOf(row.sdkSessionId);
    if (nativeSessionId && row.agentDeviceId !== target.agentDeviceId) return false;
    if (executorDeviceId !== null && !granted(target, sessionId, executorDeviceId, nativeSessionId)) return false;
    if (ports.canStartShare?.(target, sessionId) !== true) return false;
    access.assertCurrent();
    return isDeepStrictEqual(ports.readSession(sessionId), row)
      && ports.scope() === scope && !ports.held() && ports.holdGeneration() === generation;
  }

  return (target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean => {
    try {
      return proven(target, sessionId, executorDeviceId);
    } catch {
      return false;
    }
  };
}
