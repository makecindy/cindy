import type { DelegationRequest } from '@cindy/agent-net-protocol';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createProviderShareLinkedInbound, type LinkedInboundNode, type LinkedInboundSources,
} from '../agent/wave4/providerShareLinkedInboundCore.js';

export const HOST_PROVIDER_SHARE_LINKED_INBOUND_NOTES = {
  dormant: '休眠装配：没有生产模块加载，不注册通道。第 7 单把 authorize 传给 Host Agent-Net 节点的 authorizeDelegation，把 live 传给 6c-3 的关联执行器装配，把 supportsLinked 传给关联属主装配，执行者入站处理按 link 层核验过的调用方设备走 proof/wait。',
  sources: 'node 取 device-link 的 agentNetSharingNode()，linked 取 L1 的关联属主装配，routeView 取共享保险箱路由只读视图，guests 取属主实时来宾准入视图，reserve 取 6c-4 的清理凭据，authority 取统一写权。',
  preferPrimary: 'Host 的 RoutedDeviceLinkClient 在 apps/host/src/device-link.ts:2802 仅传 legacy 连接且不设 crossAccount 连接（crossAccount 为 undefined），routed(scopedPeer) 与 crossAccountConnection() 默认走主连接，不需额外接入 preferPrimaryScopedConnection。',
} as const;

export type HostProviderShareLinkedInboundDeps = Omit<LinkedInboundSources, 'log'>;

export interface HostProviderShareLinkedNodeView extends LinkedInboundNode {
  supportsLinkedProviderShares?(base: string, rootPublicKey: string): boolean;
}

export interface HostProviderShareDelegationAdmissionDeps {
  scope(): string | null;
  device(): string | null;
  official(): string | null;
  policyRevision(): string | number;
  held(): boolean;
  node(): HostProviderShareLinkedNodeView | null;
  linked: LinkedInboundSources['linked'];
  routeView(): { route(shareId: string): true | null } | null;
  guests(): {
    refresh(reason?: string): Promise<void>;
    authorize(controller: string): unknown;
    ready?(): boolean;
  } | null;
  authority: LinkedInboundSources['authority'];
  reserve: LinkedInboundSources['reserve'];
  now?(): number;
}

const log = createLogger('provider-share:linked-inbound');

function requestPeer(request: DelegationRequest): string | null {
  if (request.kind !== 'provider-share') return null;
  const memberId = request.scope && typeof request.scope === 'object'
    ? (request.scope as { memberId?: unknown }).memberId
    : undefined;
  if (typeof request.resourceId !== 'string' || !request.resourceId
    || typeof memberId !== 'string' || !memberId
    || typeof request.guestDeviceId !== 'string' || !request.guestDeviceId) return null;
  try {
    return providerShareGuestPeer(request.resourceId, memberId, request.guestDeviceId);
  } catch {
    return null;
  }
}

export function createHostProviderShareLinkedInbound(deps: HostProviderShareLinkedInboundDeps) {
  return createProviderShareLinkedInbound({ ...deps, log: { warn: message => log.warn(message) } });
}

export function composeHostProviderShareLinkedInbound(deps: HostProviderShareDelegationAdmissionDeps) {
  const activeScope = () => (deps.held() ? null : deps.scope());
  const revision = () => JSON.stringify([deps.policyRevision(), deps.device() ?? null, deps.held()]);
  const hasNativeRoute = (request: DelegationRequest): boolean => {
    if (deps.held() || request.kind !== 'provider-share') return false;
    const device = deps.device();
    const api = deps.node()?.currentMember() ?? null;
    if (!device || !api || api.delegation || request.hostDeviceId !== device
      || api.identity.deviceId !== device || request.networkId !== api.certificate.networkId) return false;
    const view = deps.routeView();
    if (!view) return false;
    return view.route(request.resourceId) === true;
  };
  const inbound = createHostProviderShareLinkedInbound({
    scope: activeScope,
    device: deps.device,
    official: deps.official,
    policyRevision: revision,
    node: deps.node,
    linked: deps.linked,
    authority: deps.authority,
    reserve: deps.reserve,
    now: deps.now,
    sharingRoute: hasNativeRoute,
    async ownedGuest(request) {
      const peer = requestPeer(request);
      const capturedScope = activeScope();
      const capturedDevice = deps.device();
      const capturedRev = revision();
      if (!peer || !capturedScope || !capturedDevice || request.hostDeviceId !== capturedDevice) return false;
      const grant = deps.authority.capture();
      grant.check();
      const guests = deps.guests();
      if (!guests) return false;
      await guests.refresh('agent-net-transport');
      if (deps.held() || activeScope() !== capturedScope || deps.device() !== capturedDevice
        || revision() !== capturedRev) return false;
      grant.check();
      if (deps.linked()?.admission(request) !== true && !hasNativeRoute(request)) return false;
      const currentGuests = deps.guests();
      if (!currentGuests || (currentGuests.ready && !currentGuests.ready())) return false;
      return Boolean(currentGuests.authorize(peer));
    },
  });
  return {
    ...inbound,
    supportsLinked(base: string, rootPublicKey: string): boolean {
      if (deps.held()) return false;
      try {
        return deps.node()?.supportsLinkedProviderShares?.(base, rootPublicKey) === true;
      } catch {
        return false;
      }
    },
  };
}
