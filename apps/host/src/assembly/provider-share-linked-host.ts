import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { sharingVaultFiles } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  createLinkedBusinessClient, createProviderShareLinkedHost, type LinkedVaultCodec, type ProviderShareLinkedHostSources,
  type ProviderShareLinkedLiveNet,
} from '../agent/wave4/providerShareLinkedHostCore.js';

export const HOST_PROVIDER_SHARE_LINKED_HOST_NOTES = {
  dormant: '休眠装配：没有生产模块加载，不注册 provider-share:agent-net-link 通道。第 7 单接入时由 D7 把 link 接到属主侧命令、admission 接到 Host 委托请求（L4）、executorSource 接到 6c-3 的 guest/route。',
  joiner: '加入方（L2）的 eligible 端口由第 7 单接入时提供；不提供时加入方什么都不做。',
  live: '加入方套接字（L3）的 binding（device-link.ts 的 linkedShareBinding，§17.4.3）、node（节点视图 openScopedSocket，§17.4.1）、当前账号、委托客户端传输（deps.agentNet 的 fetch、createWebSocket）和计时器由第 7 单接入时以 live 提供；业务客户端在这里按存储级种子、不带成员授权创建。',
  file: '存储与桌面同一位置（属主目录下 device-link-relay/agent-net/linked-shares-v1.enc），读写都经 sharingVaultFiles 钉住目录；桌面写过就报 CHANGED，不覆盖。',
} as const;

export interface HostProviderShareLinkedHostDeps {
  profile: string;
  owner(): string | null;
  scope(): string | null;
  codec(): LinkedVaultCodec | null;
  network: {
    device(): string | null;
    realm(): 'cn' | 'global';
    official(): string | null;
    member(): AgentNetClient | null;
    supportsLinked?(base: string, rootPublicKey: string): boolean;
    fetch: typeof fetch;
    identityCard(nonce: string, check: () => void): Promise<{ card: string; expiresAt: string }>;
  };
  authority: ProviderShareLinkedHostSources['authority'];
  executors: ProviderShareLinkedHostSources['executors'];
  joiner?: ProviderShareLinkedHostSources['joiner'];
  live?: Omit<ProviderShareLinkedLiveNet, 'business'>;
  now?(): number;
}

const log = createLogger('provider-share:linked-host');

export function linkedSharesFile(profile: string, owner: string) {
  return ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', 'linked-shares-v1.enc');
}

export function createHostProviderShareLinkedHost(deps: HostProviderShareLinkedHostDeps) {
  const { network } = deps;
  return createProviderShareLinkedHost({
    scope: deps.scope,
    device: network.device,
    realm: network.realm,
    official: network.official,
    member: network.member,
    supportsLinked: (base, root) => network.supportsLinked?.(base, root) === true,
    codec: deps.codec,
    vault(scope) {
      const owner = deps.owner();
      if (!owner || deps.scope() !== scope) throw new Error('AGENT_NET_OWNER_CHANGED');
      const file = linkedSharesFile(deps.profile, owner);
      return {
        id: file,
        read: () => sharingVaultFiles.read(deps.profile, file),
        write: (cipher, check) => sharingVaultFiles.publish(deps.profile, file, cipher, check),
      };
    },
    authority: deps.authority,
    executors: deps.executors,
    business(route, member, seed, check) {
      const device = network.device();
      if (!device) throw new Error('AGENT_NET_OWNER_CHANGED');
      return createLinkedBusinessClient({ route, member, seed, device, fetch: network.fetch, identityCard: network.identityCard, check });
    },
    log: { info: message => log.info(message), warn: message => log.warn(message) },
    now: deps.now,
    joiner: deps.joiner,
    liveNet: deps.live && {
      ...deps.live,
      business(route, seed, check) {
        const device = network.device();
        if (!device) throw new Error('AGENT_NET_OWNER_CHANGED');
        return createLinkedBusinessClient({ route, seed, device, fetch: network.fetch, identityCard: network.identityCard, check });
      },
    },
  });
}
