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
import { createSharedSubscriptionAccountFacts } from '../agent/wave4/providerGroup/sharedAccountFactsCore.js';
import type { SubscriptionAccountFactsOwner } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { createHostProviderGroupAccountAllocation, type HostProviderGroupAccountAllocationDeps } from './provider-group-account-allocation.js';
import type { SharedWiringServices } from './wiring/services.js';

export const HOST_PROVIDER_GROUP_ACCOUNT_PORTS_NOTES = {
  role: '分组执行账号的生产来源，接到分组域装配入口的 createAccountPorts，属主接线时建一次，返回的 pool、accountFacts、accounts 原样并进属主输入：pool 只给 legacyCanRun（allocator 与 memoryCooling 由属主装配从 accounts 取），accountFacts 是账号事实工厂，accounts 是分配器适配。',
  services: 'services 必须是属主接线用的同一个 Host 服务对象：分组 API 密钥成员的可用与暂不可用按它读当前 bundle 那一份 OpenAI 账号实例（读口在 openAiAccountSourcesCore，provider-group-wiring 登记），不另建账号状态。hasKey、revision、accounts 不传时就用这些现有来源。',
  disable: '模型停用设置按当前属主目录逐次检查 model-disable-prefs.json：文件不存在是正常默认；读不出、损坏或含无法表示的条目时读取抛错，此刻没有属主时 Host 取不到属主目录同样抛错，分组的新路由、切换模型与 API 密钥成员准入因此拒绝。旧版 Codex 账号在分配器和账号池里都走 legacyCanRun：续接（不换路由、不换模型）不读停用设置，照旧放行；只换模型时看目标模型有没有停用，不看服务商停用；远程请求另外要过远程调用和远程模型准入。全局读取方退回默认设置的规则不在这里改。',
  facts: '订阅账号事实直接复用 activeHostSubscriptionAccounts().facts（facts / known / credentialOf / rejectCredential / onAccountChange），经 sharedAccountFactsCore 做分组侧生命周期适配：同时订阅进入停写的 profileHolds 与解除停写的 profileWritableListeners，停写或属主关闭只退订不关闭共享实例；credentialOf 与 rejectCredential 在核对停写、已关闭和属主后转发给共享实例，坏登录只记在同一份来源里；invalidate 保持仅分组本地通知不传共享实例；没有共享来源时直接拒绝，不另建第二套账号来源。',
  signingIn: '登录中的账号由 Host 的账号管理给出，随共用的账号事实一起读到，分组不会选正在登录的账号。分组用着的账号经 shareSubscriptionAccountUse 登记，移除和重新登录会先看它。登录变化走共用事实的通知，这里不再另发；登录成功或移除后分组记的冷却经登记的 clearCooling 直接清，不靠通知，账号服务重建后还没重新订阅时也不会漏。',
  close: '属主关闭时由属主装配关 accounts：先退订额度重置通知，再关分配器，返回的承诺等已排队的冷却清除写完（分配器自己有上界）；重复关闭拿到同一个承诺。',
} as const;

export interface HostProviderGroupAccountPortsDeps extends Omit<GroupRouteAccessPorts, 'readModelDisableOverrides'>, Partial<GroupApiKeyPorts> {
  readonly services: {
    readonly profileDir: string;
    readonly taskWriteAdmission: Pick<SharedWiringServices['taskWriteAdmission'], 'readOwnerStamp' | 'isOwnerBoundaryPending' | 'assertWritable'>;
    readonly eventHub: Pick<SharedWiringServices['eventHub'], 'publish' | 'subscribe'>;
    readonly profileHolds?: Pick<SharedWiringServices['profileHolds'], 'subscribe'>;
    readonly profileWritableListeners?: Pick<Set<() => void>, 'add' | 'delete'>;
  };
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
    clearCooling: (kind, accountId) => allocation.invalidateAccount(kind, accountId, 'quota-reset'),
  });
  let closing: Promise<void> | undefined;
  return {
    pool: { legacyCanRun: route.legacyCanRun },
    accountFacts: (owner: SubscriptionAccountFactsOwner) => createSharedSubscriptionAccountFacts(
      () => activeHostSubscriptionAccounts()?.facts ?? null,
      owner,
      typeof services.profileHolds?.subscribe === 'function'
        || (typeof services.profileWritableListeners?.add === 'function' && typeof services.profileWritableListeners?.delete === 'function')
        ? {
          subscribeHold(listener: () => void) {
            const offHold = typeof services.profileHolds?.subscribe === 'function'
              ? services.profileHolds.subscribe(listener)
              : null;
            const writable = typeof services.profileWritableListeners?.add === 'function'
              && typeof services.profileWritableListeners?.delete === 'function'
              ? services.profileWritableListeners
              : null;
            if (writable) {
              try {
                writable.add(listener);
              } catch (error) {
                offHold?.();
                throw error;
              }
            }
            let active = true;
            return () => {
              if (!active) return;
              active = false;
              try {
                offHold?.();
              } finally {
                writable?.delete(listener);
              }
            };
          },
        }
        : undefined,
    ),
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
