import { createProviderShareApi } from '@cindy/device-link';
import type { AgentNetNodeSharingView } from '../../../../desktop/src/main/device-link/agentNetNode.js';
import { rethrowProviderShareError } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAgentNetShareRoutesInput, HostProviderShareAliasExtras } from './agentNetShareRoutesCore.js';
import type { VaultRouteSources } from './providerShareVaultRoutesCore.js';

export const PROVIDER_SHARE_HOST_NETWORK_NOTES = {
  node: '加密网络只看当前设备链路的节点视图：节点在用、且有本机本账号的有效成员证书，才有可选路由。链路还没建好或已经停掉时直接报未连接，不当成“没开加密网络”去走旧路由。',
  legacy: '是否允许旧路由只看“只用加密连接”设置，和桌面同一条规则。开了加密网络但成员证书还没就绪时，仍按加密网络处理，建链接会报未连接，不会悄悄改走旧路由。',
  member: '已保存路由的成员客户端只认同一根公钥、同一网络，且必须是属主自己的路由；来宾路由不会借用属主身份。这里用本机存着的有效证书，不看加密连接现在开没开：关掉以后，已经建好的加密分享仍要读得到、撤得掉，和桌面一样；否则属主列表一直不完整，连普通分享的来宾都会被挡。新建链接不走这里，仍只看加密连接是否在用。',
  card: '身份卡分两种：加密网络会话用 network-session，旧路由和别名用 cindy-provider-share。两种都在真正发出前复核调用方检查，回来后再核一遍才交出去。',
  receipt: '旧路由请求只在发出前核对；回来后不在这里判失效，由分享库统一结算。写已经提交、随后才 hold 时，回执照常交给调用方。',
  privateRelay: '自建中继的分享路由（v3）没有接：Host 节点固定连官方网络，这类已保存路由读得到，但没有成员可用，操作会被拒绝。',
} as const;

type Network = HostAgentNetShareRoutesInput['network'];
type Request = (path: string, options: {
  readonly target: 'share' | 'account';
  readonly method: 'GET' | 'POST';
  readonly body?: unknown;
  beforeDispatch(): void;
}) => Promise<unknown>;

export interface ShareHostNetworkPorts extends Pick<Network, 'realm' | 'app' | 'serverRoot' | 'displayName' | 'fetch' | 'createWebSocket'> {
  link(): { agentNetSharingNode(): Pick<AgentNetNodeSharingView, 'active' | 'currentMember' | 'savedMember'> | null } | null;
  onlyEncrypted(): boolean;
  request: Request;
}

const NONCE = /^[a-f0-9]{64}$/;
const MAX_CARD = 8192;

export function createShareHostNetwork(ports: ShareHostNetworkPorts): Omit<VaultRouteSources, 'captureRead'> & { member(): ReturnType<Network['member']> } {
  const { realm, app, serverRoot } = ports;
  function node() {
    const link = ports.link();
    if (!link) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Device link is not ready');
    return link.agentNetSharingNode();
  }
  const member = () => node()?.currentMember() ?? null;

  async function card(audience: string, purpose: string, nonce: string, check: () => void) {
    if (!NONCE.test(nonce)) throwIpcError('INVALID_PARAMS', 'Invalid sharing challenge');
    check();
    const value = await ports.request('/api/me/identity-card', {
      target: 'account', method: 'POST', body: { audience, purpose, nonce }, beforeDispatch: check,
    }) as { card?: unknown; expiresAt?: unknown } | null;
    check();
    if (typeof value?.card !== 'string' || !value.card || value.card.length > MAX_CARD) {
      throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
    }
    return { card: value.card, expiresAt: value.expiresAt };
  }

  const network: Network = {
    realm, app, serverRoot,
    displayName: ports.displayName, fetch: ports.fetch, createWebSocket: ports.createWebSocket,
    service() {
      const api = member();
      return api && {
        v: 2, kind: 'provider-share', resourceId: 'pending-resource', server: api.base, networkId: api.certificate.networkId,
        rootPublicKey: api.rootPublicKey, hostDeviceId: api.identity.deviceId, region: realm,
      };
    },
    encryptedActive: () => node()?.active() === true,
    allowLegacy: () => !ports.onlyEncrypted(),
    member(route) {
      const api = route.memberId || route.guest ? null : node()?.savedMember() ?? null;
      return api && api.rootPublicKey === route.rootPublicKey && api.certificate.networkId === route.networkId ? api : null;
    },
    async identityCard(nonce, check) {
      const value = await card('cindy-agent-net-sharing', 'network-session', nonce, check);
      if (typeof value.expiresAt !== 'string' || !(Date.parse(value.expiresAt) > Date.now())) {
        throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card expired');
      }
      return { card: value.card, expiresAt: value.expiresAt };
    },
  };
  const extras: HostProviderShareAliasExtras = {
    failed: rethrowProviderShareError,
    async identityCard(purpose, nonce) {
      try {
        return (await card('cindy-provider-share', purpose, nonce, () => {})).card;
      } catch (error) { rethrowProviderShareError(error); }
    },
  };
  return {
    member, network, extras,
    legacy: beforeDispatch => createProviderShareApi({
      captureScope: () => ({ isCurrent: () => true }),
      async request(path, options) {
        try {
          return await ports.request(path, { target: 'share', method: options.method, body: options.body, beforeDispatch });
        } catch (error) { rethrowProviderShareError(error); }
      },
    }),
  };
}
