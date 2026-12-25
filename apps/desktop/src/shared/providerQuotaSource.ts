import { isCopilotUsageProvider } from './copilotUsage';
import { hasStepFunPlanRoute } from './stepFunPlanUsage';
import { isCommandCodeProviderView } from './commandCodeUsage';
import { isKimiCodingProviderView } from './kimiCodingUsage';
import { hasMimoTokenPlanRoute } from './mimoTokenPlanUsage';
import { isSourceRouteProviderId, type ModelGroupAgentKind, type ModelGroupResolveResult } from './modelGroups';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isOpenCodeGoProviderView } from './opencodeGoUsage';
import { isZhipuCodingPlanRoute } from './providerAccountUsage';
import { isProviderShareAgentDeviceId } from './providerShare';
import {
  BUNDLED_CATALOG,
  isByokProviderId,
  isOpenAiSubscriptionProvider,
  isOrganizationManagedProvider,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

export function isSameAccountRemoteOpenAiSubscription(
  deviceId: string | null | undefined,
  provider: Parameters<typeof isOpenAiSubscriptionProvider>[0],
): boolean {
  return !!deviceId && !isProviderShareAgentDeviceId(deviceId) && !isSharedTaskPeer(deviceId)
    && isOpenAiSubscriptionProvider(provider);
}

export function isExhaustedRemoteOpenAiFallback(
  result: ModelGroupResolveResult | null | undefined,
  provider: ProviderView | undefined,
  fallback: { agentDeviceId?: string | null; agentKind: ModelGroupAgentKind; model: string },
): boolean {
  return result?.outcome === 'unavailable'
    && !!provider
    && isSameAccountRemoteOpenAiSubscription(fallback.agentDeviceId, provider)
    && result.trace.some(entry => entry.why === 'limited'
      && entry.agentDeviceId === fallback.agentDeviceId && entry.providerId === provider.id
      && entry.agentKind === fallback.agentKind && entry.model === fallback.model);
}

export function providerWeeklyQuotaSource(
  provider: ProviderView,
): 'codex' | 'claude' | 'xai' | 'kimi' | 'opencode-go' | null {
  if (isSourceRouteProviderId(provider.id)) return null;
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
  if (isOpenAiSubscriptionProvider(provider)) return 'codex';
  if (provider.auth.native === 'claude' || provider.subscriptionPool === 'anthropic') return 'claude';
  if (provider.auth.native === 'xai') return 'xai';
  if (provider.source !== 'builtin') return null;
  if (provider.id === 'anthropic') return 'claude';
  if (provider.id === 'xai') return 'xai';
  return null;
}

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

export const routingPlanReaders = {
  'command-code': isCommandCodeProviderView,
  kimi: isKimiCodingProviderView,
  'opencode-go': isOpenCodeGoProviderView,
  zhipu: isZhipuCodingPlanProviderView,
  'stepfun-plan': hasStepFunPlanRoute,
  'mimo-token-plan': hasMimoTokenPlanRoute,
  copilot: isCopilotUsageProvider,
};
export type RoutingQuotaPlan = keyof typeof routingPlanReaders;

export function isRoutingQuotaPlan(family: string): family is RoutingQuotaPlan {
  return Object.hasOwn(routingPlanReaders, family);
}

const planEndpointPresets = new Set([
  'aliyun-bailian-coding', 'aliyun-bailian-token-plan-cn', 'aliyun-bailian-token-plan-team-cn',
  'qwen-token-plan', 'qwen-token-plan-individual',
  'volcengine-agent-plan', 'volcengine-coding-plan', 'tencentcloud-coding-plan',
]);
const planEndpoints = new Map<AgentKind, Set<string>>();
for (const preset of BUNDLED_CATALOG.presets ?? []) {
  if (!planEndpointPresets.has(preset.id)) continue;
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
  return !isOrganizationManagedProvider(provider) && !isByokProviderId(providerId)
    && provider.auth?.method !== 'none'
    && isPayAsYouGoProvider(provider, agent);
}
