import { isKimiCodingProviderView } from './kimiCodingUsage';
import { isOpenCodeGoProviderView } from './opencodeGoUsage';
import { isZhipuCodingPlanRoute } from './providerAccountUsage';
import { isProviderShareAgentDeviceId } from './providerShare';
import {
  isByokProviderId,
  isOpenAiSubscriptionProvider,
  isOrganizationManagedProvider,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

/**
 * Which subscription usage reader describes a connection, or null when Cindy cannot read
 * its remaining quota. Shared by the model picker, settings and the macOS menu bar.
 */
export function providerWeeklyQuotaSource(
  provider: ProviderView,
): 'codex' | 'claude' | 'xai' | 'kimi' | 'opencode-go' | null {
  if (provider.connected && !provider.suspended && !provider.removed && isKimiCodingProviderView(provider)) return 'kimi';
  if (provider.connected && !provider.suspended && !provider.removed && isOpenCodeGoProviderView(provider)) return 'opencode-go';
  if (
    !provider.connected ||
    provider.suspended ||
    provider.openAiAccount?.reconnectRequired ||
    provider.auth?.method !== 'oauth' ||
    (provider.access && provider.access.kind !== 'subscription')
  )
    return null;
  // Providers Cindy creates for subscription accounts (`openai-sub-*` / `anthropic-sub-*`) copy
  // the built-in entry without its id or a native marker; `subscriptionPool` identifies them.
  if (isOpenAiSubscriptionProvider(provider)) return 'codex';
  if (provider.auth.native === 'claude' || provider.subscriptionPool === 'anthropic') return 'claude';
  if (provider.auth.native === 'xai') return 'xai';
  // These APIs currently describe only the built-in native account, not any
  // arbitrary same-brand API/OAuth connection a user may add.
  if (provider.source !== 'builtin') return null;
  if (provider.id === 'anthropic') return 'claude';
  if (provider.id === 'xai') return 'xai';
  return null;
}

/**
 * The reader to use on the per-provider usage channels (this computer's readers and
 * `maker:usage:*` on another one). Those resolve built-in and native connections only: accounts
 * of providers Cindy created for subscription accounts are read from the account pool instead.
 */
export function providerUsageReaderSource(provider: ProviderView): ReturnType<typeof providerWeeklyQuotaSource> {
  return provider.subscriptionPool ? null : providerWeeklyQuotaSource(provider);
}

/**
 * 按量计费的连接：API key 接入的，以及转接多家模型的 Cindy AI。关系图上显示「按量」而非订阅余额百分比。
 * 别人分享来的读不到接入方式，不按这条判断。
 */
export function isPayAsYouGoProvider(provider: Pick<ProviderView, 'id' | 'access'> | null | undefined): boolean {
  return provider?.access?.kind === 'api' || provider?.id === 'xd';
}

type RoutingProviderView = ProviderView & {
  zhipuCodingPlanUsage?: boolean;
  zhipuCodingPlanUsageAgents?: unknown;
};

function isZhipuCodingPlanProviderView(view: RoutingProviderView, agent: AgentKind): boolean {
  if (view.auth?.method !== 'apiKey') return false;
  const routing = view.routing ?? {};
  const agents = view.zhipuCodingPlanUsageAgents;
  if (Array.isArray(agents) && agents.length > 0 && agents.every(value => ['claude-code', 'codex', 'pi'].includes(value))) {
    return agents.includes(agent);
  }
  if (isZhipuCodingPlanRoute(routing[agent])) return true;
  if (view.zhipuCodingPlanUsage !== true) return false;
  const enabled = Object.entries(routing).filter(([, route]) => route && !route.disabled);
  return enabled.length === 1 && enabled[0]?.[0] === agent && !routing[agent]?.upstream;
}

/** 选路说明使用具体引擎的计费方式；按 API 密钥接入的编码套餐和本地模型也可免按量计费。 */
export function isPayAsYouGoRoute(input: {
  providerId: string;
  provider?: RoutingProviderView | null;
  agent: AgentKind;
  agentDeviceId?: string | null;
  accountPayAsYouGo?: boolean;
}): boolean {
  if (input.accountPayAsYouGo) return true;
  if (input.agentDeviceId && isProviderShareAgentDeviceId(input.agentDeviceId)) return false;
  const { provider, providerId, agent } = input;
  if (!provider) return providerId === 'xd';
  return isPayAsYouGoProvider(provider)
    && !isOrganizationManagedProvider(provider) && !isByokProviderId(providerId)
    && provider.auth?.method !== 'none'
    && !isKimiCodingProviderView(provider, agent)
    && !isOpenCodeGoProviderView(provider, agent)
    && !isZhipuCodingPlanProviderView(provider, agent);
}
