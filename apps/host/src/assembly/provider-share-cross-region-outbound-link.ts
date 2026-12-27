import { createHostCrossRegionInvokePorts } from '../agent/wave4/providerShareCrossRegionInvokeCore.js';
import type { HostCrossRegionLiveCore } from '../agent/wave4/providerShareCrossRegionLiveCore.js';
import {
  createCrossRegionShareGuestOutboundLink,
  type CrossRegionShareGuestOutboundLink,
  type CrossRegionShareGuestOutboundReply,
  type CrossRegionShareGuestOutboundSendOptions,
} from '../agent/wave4/providerShareCrossRegionOutboundLinkCore.js';

export const HOST_CROSS_REGION_SHARE_GUEST_OUTBOUND_LINK_NOTES = {
  dormant: '跨区来宾分享对话发送口休眠装配：不进 hostIpcEntries、不被生产模块导入、不改 device-link.ts / packages/device-link / D6 / D8 / 桌面 / main.ts。',
  noContinuity: '内部独立构造无 wrapContinuity 的 createHostCrossRegionInvokePorts(live)，避免对话请求被元数据续接层缓存或重放。',
  contract: '返回结构与分享来宾对话出站端口一致（connectionStamp + send），另附 changes 供上层订阅连接、权限、4401 与停启变化。',
} as const;

export interface HostCrossRegionShareGuestOutboundLinkDeps {
  readonly live: HostCrossRegionLiveCore;
  current(): boolean;
  assertWritable(): void;
  ownerScopeKey(): string;
  holdGeneration(): number | undefined;
  isSameRegionShare?(shareId: string): boolean;
  timeoutMs?: number;
  readonly extraChanges?: readonly ((listener: () => void) => () => void)[];
}

export function createHostCrossRegionShareGuestOutboundLink(
  deps: HostCrossRegionShareGuestOutboundLinkDeps,
): CrossRegionShareGuestOutboundLink {
  const invokePorts = createHostCrossRegionInvokePorts(deps.live);
  return createCrossRegionShareGuestOutboundLink({
    session: deps.live,
    invokePorts,
    current: () => deps.current(),
    assertWritable: () => deps.assertWritable(),
    ownerScopeKey: () => deps.ownerScopeKey(),
    holdGeneration: () => deps.holdGeneration(),
    ...(deps.isSameRegionShare ? { isSameRegionShare: shareId => deps.isSameRegionShare!(shareId) } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.extraChanges ? { extraChanges: deps.extraChanges } : {}),
  });
}

export type {
  CrossRegionShareGuestOutboundLink,
  CrossRegionShareGuestOutboundReply,
  CrossRegionShareGuestOutboundSendOptions,
};
