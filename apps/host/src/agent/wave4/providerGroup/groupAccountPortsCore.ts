import type { AgentKind } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ModelDisableOverrides } from '@cindy/model-providers';
import { legacyCodexAccountCanRunWith, subscriptionRouteAllowsModelWith, type LegacyCodexAccountRunOptions,
  type SubscriptionRouteAccessSources } from '../../../../../desktop/src/main/subscription-accounts/legacyAccountAccessCore.js';
import { SUBSCRIPTION_ACCOUNTS_CHANGED, type SubscriptionProvider } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import type { MixedApiKeyFacts } from './mixedAccountCore.js';
import type { HostOpenAiAccountReads } from './openAiAccountSourcesCore.js';

export const GROUP_ACCOUNT_PORTS_NOTES = {
  route: '路由准入用两端共用的 subscriptionRouteAllowsModelWith 与 legacyCodexAccountCanRunWith，判断与桌面 legacyAccountAccess 同一份：远程请求先过远程调用准入和远程模型准入，再看模型停用设置。远程准入来源没就绪或读取抛错时一律当作不允许；停用设置读取抛错时也不放行。读取方必须在文件损坏或读不出时抛错，不能退回默认设置，否则停用过的模型会被重新用起来；生产读取方见 provider-group-account-ports 的 disable。',
  apiKeys: '分组 API 密钥成员的可用、暂不可用读的是当前 bundle 那一份 createLocalOpenAiAccounts（探测结果和健康记录只有一套）；没有 bundle 时一律不可用。是否有密钥和凭据版本读 provider-route 的 hasCustomProviderKey 与 getProviderRouteCredentialRevision，和桌面同源。',
  changed: '占用变化发 SUBSCRIPTION_ACCOUNTS_CHANGED，载荷 { providerId, change: load } 与 Host 现有推送一致。属主戳在分配器建成时记下：之后属主边界未定或戳已变，迟到的通知一律不发。providerId 换成订阅服务商种类，与桌面一致。',
  reset: '额度重置成功的 SUBSCRIPTION_ACCOUNTS_CHANGED 带 resetAccountId 时，按 quota-reset 作废那一个账号的事实：事实缓存重读，属主池作废读到一半的结果，混合池清这个账号位的冷却。',
} as const;

export interface GroupRouteAccessPorts {
  remoteProviderAccess(): { isRemoteProviderInvocationAllowed(providerId: string): boolean } | null | undefined;
  remoteModelAccess(): { allows(providerId: string, model: string): boolean } | null | undefined;
  readModelDisableOverrides(): ModelDisableOverrides;
}

type RouteAccess = { remote: boolean; ownComputer: boolean };

function refusing<T extends unknown[]>(read: (...args: T) => boolean): (...args: T) => boolean {
  return (...args) => {
    try {
      return read(...args);
    } catch {
      return false;
    }
  };
}

export function createGroupRouteAccess(ports: GroupRouteAccessPorts) {
  const sources: SubscriptionRouteAccessSources = {
    remoteInvocationAllowed: refusing(providerId => ports.remoteProviderAccess()?.isRemoteProviderInvocationAllowed(providerId) === true),
    remoteModelAllowed: refusing((providerId, model) => ports.remoteModelAccess()?.allows(providerId, model) === true),
    disableOverrides: () => ports.readModelDisableOverrides(),
  };
  return {
    routeAllows: refusing((providerId: string, model: string, access: RouteAccess) =>
      subscriptionRouteAllowsModelWith(sources, providerId, model, access)),
    legacyCanRun: refusing((providerId: string, model: string, access: LegacyCodexAccountRunOptions) =>
      legacyCodexAccountCanRunWith(sources, providerId, model, access)),
  };
}

export interface GroupApiKeyPorts {
  hasKey(connectionId: string, agent: AgentKind): boolean;
  revision(connectionId: string): number;
  accounts(): HostOpenAiAccountReads | null;
}

export function createGroupApiKeyFacts(ports: GroupApiKeyPorts): MixedApiKeyFacts {
  return {
    hasKey: (connectionId, agent) => ports.hasKey(connectionId, agent),
    usable: (connectionId, model, agent) => ports.accounts()?.isUsable(connectionId, model, agent) === true,
    unavailable: (connectionId, agent) => ports.accounts()?.isUnavailable(connectionId, agent) ?? true,
    revision: connectionId => ports.revision(connectionId),
  };
}

export interface GroupAccountNoticePorts {
  readOwnerStamp(): HostIpcOwnerStamp;
  boundaryPending(): boolean;
  kindOf(providerId: string): SubscriptionProvider | null;
  publish(channel: string, payload: unknown, stamp: HostIpcOwnerStamp): void;
}

export function groupAccountChanges(ports: GroupAccountNoticePorts): () => (providerId: string) => void {
  return () => {
    const stamp = ports.readOwnerStamp();
    const current = () => {
      if (ports.boundaryPending()) return false;
      const now = ports.readOwnerStamp();
      return now.dataOwnerId === stamp.dataOwnerId && now.ownerGeneration === stamp.ownerGeneration;
    };
    return providerId => {
      if (!current()) return;
      const kind = ports.kindOf(providerId);
      if (kind) ports.publish(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId: kind, change: 'load' }, stamp);
    };
  };
}

export function groupAccountResetNotice(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const { type, channel, payload } = event as { type?: unknown; channel?: unknown; payload?: unknown };
  if (type !== 'plugin_push' || channel !== SUBSCRIPTION_ACCOUNTS_CHANGED || !payload || typeof payload !== 'object') return null;
  const { providerId, resetAccountId } = payload as { providerId?: unknown; resetAccountId?: unknown };
  return providerId === 'openai' && typeof resetAccountId === 'string' && resetAccountId ? resetAccountId : null;
}
