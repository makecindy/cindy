import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostCodexRateLimitsPorts } from '../agent/usage-service.js';
import type { SubscriptionAccountFactsOwner, HostSubscriptionAccountFactsSource } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

export const HOST_PROVIDER_GROUP_ACCOUNT_FACTS_NOTES = {
  role: '分组调度用的订阅账号事实来源（D3 createHostSubscriptionAccountFactsSource）。整个 Host 只建一个：属主装配用自己的 hold 来源调一次这里的工厂，facts 原样交给 owner.pool，bound-reserve、执行源和以后的混合池都用这一份。',
  claude: 'Claude 读口用 provider-config 已有的那份 claudeNative 实例，不另建 CLI，登录状态缓存和桌面同一份。',
  codex: 'Codex 额度只接 maker 层的只读 readAgentAccountRateLimits；usageService.readCodexRateLimits 对池账号会写盘，不能接。',
  rest: 'codexHome、signingIn、legacyCodexProvider 在切换时由注入方给出；这里不猜默认值。',
  unavailable: 'Subscription account facts are unavailable on this computer',
} as const;

export interface HostProviderGroupAccountFactsSources extends Omit<HostSubscriptionAccountFactsDeps,
  keyof SubscriptionAccountFactsOwner | 'claude' | 'codexRateLimits'> {
  providerConfig(): { readonly claudeNative: HostSubscriptionAccountFactsDeps['claude'] } | null | undefined;
  maker(): { readAgentAccountRateLimits(agent: 'codex', providerId?: string): ReturnType<HostCodexRateLimitsPorts['readRateLimits']> } | null | undefined;
}

function unavailable(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', HOST_PROVIDER_GROUP_ACCOUNT_FACTS_NOTES.unavailable);
}

export function hostProviderGroupAccountFactsReaders(sources: Pick<HostProviderGroupAccountFactsSources, 'providerConfig' | 'maker'>):
  Pick<HostSubscriptionAccountFactsDeps, 'claude' | 'codexRateLimits'> {
  const claude = () => sources.providerConfig()?.claudeNative ?? unavailable();
  return {
    claude: {
      refreshClaudeCliLoginStatus: async (...args) => claude().refreshClaudeCliLoginStatus(...args),
      readClaudeCliPlanUsage: async (...args) => claude().readClaudeCliPlanUsage(...args),
    },
    codexRateLimits: {
      readRateLimits: async providerId => (sources.maker() ?? unavailable()).readAgentAccountRateLimits('codex', providerId),
    },
  };
}

export function hostProviderGroupAccountFacts(sources: HostProviderGroupAccountFactsSources):
  (owner: SubscriptionAccountFactsOwner) => HostSubscriptionAccountFactsSource {
  const { providerConfig: _providerConfig, maker: _maker, ...rest } = sources;
  const readers = hostProviderGroupAccountFactsReaders(sources);
  return owner => createHostSubscriptionAccountFactsSource({ ...rest, ...readers, ...owner });
}
