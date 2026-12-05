import { hasStepFunPlanRoute } from './stepFunPlanUsage';
import { isCommandCodeProviderView } from './commandCodeUsage';
import { isKimiCodingProviderView } from './kimiCodingUsage';
import { isOpenCodeGoProviderView } from './opencodeGoUsage';
import { isZhipuCodingPlanRoute } from './providerAccountUsage';
import type { ModelGroupAgentKind, ModelGroupTier } from './modelGroups';
import { pluginEngineKeyFromProviderId } from './pluginEngines';
import { isProviderShareAgentDeviceId } from './providerShare';
import {
  BUNDLED_CATALOG,
  isByokProviderId,
  isOpenAiSubscriptionProvider,
  isOrganizationManagedProvider,
  isMimoTokenPlanPreset,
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

type RoutingProviderView = ProviderView & {
  zhipuCodingPlanUsage?: boolean;
  zhipuCodingPlanUsageAgents?: unknown;
};

function isZhipuCodingPlanProviderView(view: RoutingProviderView, agent?: AgentKind): boolean {
  if (view.auth?.method !== 'apiKey') return false;
  const routing = view.routing ?? {};
  const agents = view.zhipuCodingPlanUsageAgents;
  if (Array.isArray(agents) && agents.length > 0 && agents.every(value => ['claude-code', 'codex', 'pi'].includes(value))) {
    return agent ? agents.includes(agent) : true;
  }
  if (!agent) return view.zhipuCodingPlanUsage === true || Object.values(routing).some(isZhipuCodingPlanRoute);
  if (isZhipuCodingPlanRoute(routing[agent])) return true;
  if (view.zhipuCodingPlanUsage !== true) return false;
  const enabled = Object.entries(routing).filter(([, route]) => route && !route.disabled);
  return enabled.length === 1 && enabled[0]?.[0] === agent && !routing[agent]?.upstream;
}

// Each reader owns quota from its own product, even if a connection uses a different
// endpoint for another engine. These predicates never authorize a network request.
export const routingPlanReaders = {
  'command-code': isCommandCodeProviderView,
  kimi: isKimiCodingProviderView,
  'opencode-go': isOpenCodeGoProviderView,
  zhipu: isZhipuCodingPlanProviderView,
  'stepfun-plan': hasStepFunPlanRoute,
};
export type RoutingQuotaPlan = keyof typeof routingPlanReaders;

export function isRoutingQuotaPlan(family: string): family is RoutingQuotaPlan {
  return Object.hasOwn(routingPlanReaders, family);
}

// These official plan endpoints are separate from the providers' metered endpoints.
// Identifying a plan does not give us a readable quota for its model API key.
const planEndpointPresets = new Set([
  'aliyun-bailian-coding', 'aliyun-bailian-token-plan-cn', 'aliyun-bailian-token-plan-team-cn',
  'qwen-token-plan', 'qwen-token-plan-individual',
  'volcengine-agent-plan', 'volcengine-coding-plan', 'tencentcloud-coding-plan',
]);
const planEndpoints = new Map<AgentKind, Set<string>>();
for (const preset of BUNDLED_CATALOG.presets ?? []) {
  if (!planEndpointPresets.has(preset.id) && !isMimoTokenPlanPreset(preset)) continue;
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const endpoint = preset.runtimes[agent]?.baseUrl;
    if (!endpoint) continue;
    const urls = planEndpoints.get(agent) ?? new Set<string>();
    urls.add(endpoint.replace(/\/+$/, ''));
    planEndpoints.set(agent, urls);
  }
}

function isRoutingPlan(provider: ProviderView, agent?: AgentKind): boolean {
  if (Object.values(routingPlanReaders).some(matches => matches(provider, agent))) return true;
  if (provider.auth?.method !== 'apiKey') return false;
  for (const [runtime, endpoints] of planEndpoints) {
    if (agent && runtime !== agent) continue;
    const route = provider.routing?.[runtime];
    if (route?.upstream && !route.disabled && endpoints.has(route.upstream.replace(/\/+$/, ''))) return true;
  }
  return false;
}

export function isPayAsYouGoProvider(provider: ProviderView | null | undefined, agent?: AgentKind): boolean {
  return provider?.id === 'xd' || (provider?.access?.kind === 'api' && !isRoutingPlan(provider, agent));
}

/**
 * 智能路由「自动」选法下每个来源的默认优先级档位(2026-12-03 用户裁决，前后端共用同一口径)：
 * - primary（主力）：本机/自有电脑的订阅来源（含 OAuth、编码套餐、本地免认证模型）及插件执行引擎；
 * - secondary（备用）：企业 BYOK（组织托管）、别人分享来的来源，以及其他读不到订阅额度的非按量托管连接；
 * - fallback（兜底）：个人按量付费（API Key、并入账号池的按量 Key、Cindy AI）。
 * 判定只看静态来源属性，不因额度快照短暂超时而跳档；用户可在路由设置中逐个来源调整覆盖。
 */
export function defaultModelGroupSourceTier(input: {
  agentKind?: ModelGroupAgentKind;
  providerId: string;
  agentDeviceId?: string | null;
  provider?: RoutingProviderView | null;
  accountPayAsYouGo?: boolean;
}): ModelGroupTier {
  if (input.accountPayAsYouGo) return 'fallback';
  if (input.agentDeviceId && isProviderShareAgentDeviceId(input.agentDeviceId)) return 'secondary';
  const view = input.provider ?? null;
  if ((view && isOrganizationManagedProvider(view)) || isByokProviderId(input.providerId)) return 'secondary';
  if (input.agentKind === 'acp' || pluginEngineKeyFromProviderId(input.providerId) !== null) return 'primary';
  if (view) {
    const agent = input.agentKind === 'cc' ? 'claude-code' : input.agentKind;
    if (view.auth?.method === 'none' || isRoutingPlan(view, agent)) return 'primary';
    if (view.access?.kind === 'api' || view.id === 'xd') return 'fallback';
    if (view.access?.kind === 'subscription' || view.auth?.method === 'oauth') return 'primary';
    if (view.access?.kind === 'managed') return 'secondary';
    return 'primary';
  }
  if (input.providerId === 'xd') return 'fallback';
  return 'primary';
}
