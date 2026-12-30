import path from 'node:path';
import type { ModelDisableOverrides } from '@cindy/model-providers';
import { tapWindowBroadcast } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { inspectModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { getProviderRouteCredentialRevision, hasCustomProviderKey } from '../../../desktop/src/main/maker-host/provider-route.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { isSubscriptionProvider, type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { shareSubscriptionAccountUse } from '../agent/subscriptionAccountCommandsCore.js';
import { activeHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import { createGroupApiKeyFacts, createGroupRouteAccess, groupAccountChanges, groupAccountResetNotice,
  type GroupApiKeyPorts, type GroupRouteAccessPorts } from '../agent/wave4/providerGroup/groupAccountPortsCore.js';
import { hostProviderGroupOpenAiAccounts } from '../agent/wave4/providerGroup/openAiAccountSourcesCore.js';
import { createHostProviderGroupAccountAllocation, type HostProviderGroupAccountAllocationDeps } from './provider-group-account-allocation.js';
import { hostProviderGroupAccountFacts, type HostProviderGroupAccountFactsSources } from './provider-group-account-facts.js';
import type { SharedWiringServices } from './wiring/services.js';

export const HOST_PROVIDER_GROUP_ACCOUNT_PORTS_NOTES = {
  role: '分组执行账号的生产来源，接到分组域装配入口的 createAccountPorts，属主接线时建一次，返回的 pool、accountFacts、accounts 原样并进属主输入：pool 只给 legacyCanRun（allocator 与 memoryCooling 由属主装配从 accounts 取），accountFacts 是账号事实工厂，accounts 是分配器适配。',
  services: 'services 必须是属主接线用的同一个 Host 服务对象：分组 API 密钥成员的可用与暂不可用按它读当前 bundle 那一份 OpenAI 账号实例（读口在 openAiAccountSourcesCore，provider-group-wiring 登记），不另建账号状态。hasKey、revision、accounts 不传时就用这些现有来源。',
  disable: '模型停用设置按当前属主目录逐次检查 model-disable-prefs.json：文件不存在是正常默认；读不出、损坏或含无法表示的条目时读取抛错，此刻没有属主时 Host 取不到属主目录同样抛错，分组的新路由、切换模型与 API 密钥成员准入因此拒绝。旧版 Codex 账号在分配器和账号池里都走 legacyCanRun：续接（不换路由、不换模型）不读停用设置，照旧放行；只换模型时看目标模型有没有停用，不看服务商停用；远程请求另外要过远程调用和远程模型准入。全局读取方退回默认设置的规则不在这里改。',
  facts: 'codexHome 与 Host 运行时同一个目录（profileDir/codex-home）；legacyCodexProvider 读 provider-config 的 codexAccounts.codexAccountState，provider-config 没就绪时按 provider_unavailable 处理，事实来源据此拒绝。',
  signingIn: '登录中的账号由 Host 的账号管理给出，分组不会选正在登录的账号。分组用着的账号经 shareSubscriptionAccountUse 登记，移除和重新登录会先看它；登录变化后分组的登录缓存一起作废，登录成功或移除后分组记的冷却也清掉。',
  close: '属主关闭时由属主装配关 accounts：先退订额度重置通知，再关分配器，返回的承诺等已排队的冷却清除写完（分配器自己有上界）；重复关闭拿到同一个承诺。',
} as const;

type ProviderConfig = ReturnType<HostProviderGroupAccountFactsSources['providerConfig']> & {
  readonly codexAccounts: { codexAccountState(providerId: string): { authenticated: boolean; errorReason?: string } };
};

export interface HostProviderGroupAccountPortsDeps extends Omit<GroupRouteAccessPorts, 'readModelDisableOverrides'>, Partial<GroupApiKeyPorts> {
  readonly services: {
    readonly profileDir: string;
    readonly taskWriteAdmission: Pick<SharedWiringServices['taskWriteAdmission'], 'readOwnerStamp' | 'isOwnerBoundaryPending' | 'assertWritable'>;
    readonly eventHub: Pick<SharedWiringServices['eventHub'], 'publish' | 'subscribe'>;
  };
  providerConfig(): ProviderConfig | null | undefined;
  maker: HostProviderGroupAccountFactsSources['maker'];
  now?(): number;
  timers?: HostProviderGroupAccountAllocationDeps['timers'];
}

function subscriptionKind(providerId: string): SubscriptionProvider | null {
  return isSubscriptionProvider(providerId) ? providerId : resolveSubscriptionPoolProvider(providerId)?.kind ?? null;
}

function ownerDisableOverrides(): ModelDisableOverrides {
  const overrides = inspectModelDisableOverrides(ownerScopedPath());
  if (overrides.status !== 'ready') throw new Error('Model access settings are unreadable');
  return overrides.value;
}

export function createHostProviderGroupAccountPorts(deps: HostProviderGroupAccountPortsDeps) {
  const { services } = deps;
  const admission = services.taskWriteAdmission;
  const route = createGroupRouteAccess({
    remoteProviderAccess: () => deps.remoteProviderAccess(),
    remoteModelAccess: () => deps.remoteModelAccess(),
    readModelDisableOverrides: ownerDisableOverrides,
  });
  const allocation = createHostProviderGroupAccountAllocation({
    apiKeys: createGroupApiKeyFacts({
      hasKey: deps.hasKey ?? ((connectionId, agent) => hasCustomProviderKey(connectionId, agent)),
      revision: deps.revision ?? (connectionId => getProviderRouteCredentialRevision(connectionId)),
      accounts: deps.accounts ?? (() => hostProviderGroupOpenAiAccounts(services)),
    }),
    routeAllows: route.routeAllows,
    legacyCanRun: route.legacyCanRun,
    assertWritable: () => admission.assertWritable(),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.timers ? { timers: deps.timers } : {}),
    changes: groupAccountChanges({
      readOwnerStamp: () => admission.readOwnerStamp(),
      boundaryPending: () => admission.isOwnerBoundaryPending(),
      kindOf: subscriptionKind,
      publish(channel, payload, stamp) {
        services.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: stamp });
        tapWindowBroadcast(channel, payload, stamp);
      },
    }),
  });
  const offReset = services.eventHub.subscribe((event: unknown) => {
    const accountId = groupAccountResetNotice(event);
    if (accountId) allocation.invalidateAccount('openai', accountId, 'quota-reset');
  });
  const offUse = shareSubscriptionAccountUse({
    running: (kind, accountId) => kind === 'openai' ? allocation.load(accountId) : 0,
    invalidate: (kind, accountId, reason) => allocation.invalidateAccount(kind, accountId, reason),
    clearCooling: (kind, accountId) => allocation.invalidateAccount(kind, accountId, 'quota-reset'),
  });
  let closing: Promise<void> | undefined;
  return {
    pool: { legacyCanRun: route.legacyCanRun },
    accountFacts: hostProviderGroupAccountFacts({
      providerConfig: () => deps.providerConfig(),
      maker: () => deps.maker(),
      codexHome: () => path.join(services.profileDir, 'codex-home'),
      signingIn: (kind, accountId) => activeHostSubscriptionAccounts()?.signingIn(kind, accountId) ?? false,
      legacyCodexProvider: providerId => deps.providerConfig()?.codexAccounts.codexAccountState(providerId)
        ?? { authenticated: false, errorReason: 'provider_unavailable' },
    }),
    accounts: {
      ...allocation,
      close(): Promise<void> {
        if (!closing) {
          offReset();
          offUse();
          closing = allocation.close();
        }
        return closing;
      },
    },
  };
}
