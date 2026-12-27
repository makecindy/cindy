import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createProviderShareLinkedInbound, type LinkedInboundSources,
} from '../agent/wave4/providerShareLinkedInboundCore.js';

export const HOST_PROVIDER_SHARE_LINKED_INBOUND_NOTES = {
  dormant: '休眠装配：没有生产模块加载，不注册通道。第 7 单把 authorize 传给 Host Agent-Net 节点的 authorizeDelegation，把 live 传给 6c-3 的关联执行器装配，执行者入站处理按 link 层核验过的调用方设备走 proof/wait。',
  sources: 'node 取 device-link 的 agentNetSharingNode()，linked 取 L1 的关联属主装配，reserve 取 6c-4 的清理凭据，authority 取统一写权。',
} as const;

export type HostProviderShareLinkedInboundDeps = Omit<LinkedInboundSources, 'log'>;

const log = createLogger('provider-share:linked-inbound');

export function createHostProviderShareLinkedInbound(deps: HostProviderShareLinkedInboundDeps) {
  return createProviderShareLinkedInbound({ ...deps, log: { warn: message => log.warn(message) } });
}
