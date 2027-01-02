import { isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage';
import { copilotUsageDashboard, copilotUsageEndpoint, isCopilotUsageProvider } from '../../shared/copilotUsage';
import { isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage';
import { isBailianCodingUsageRoute, isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage';
import { isMimoTokenPlanUsageProviderView } from '../../shared/mimoTokenPlanUsage';

import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { getProviderAccountUsageDashboardUrl, PROVIDER_ACCOUNT_USAGE_AGENTS } from '../../shared/providerAccountUsage';

export function getProviderAccountUsageDashboardUrlView(
  provider: ProviderView | undefined,
  agent?: AgentKind,
): string | undefined {
  if (isCopilotUsageProvider(provider, agent) && provider?.auth.oauth) return copilotUsageDashboard(copilotUsageEndpoint(provider.auth.oauth));
  for (const runtime of agent ? [agent] : PROVIDER_ACCOUNT_USAGE_AGENTS) {
    const url = getProviderAccountUsageDashboardUrl(provider?.routing[runtime]?.upstream ?? '');
    if (url) return url;
  }
  return undefined;
}

const DEEPSEEK_ORIGIN = 'https://api.deepseek.com';
const ZHIPU_ANTHROPIC_BASES = [
  'https://open.bigmodel.cn/api/anthropic',
  'https://open.bigmodel.cn/api/anthropic/',
  'https://api.z.ai/api/anthropic',
  'https://api.z.ai/api/anthropic/',
];
const ZHIPU_CODING_PREFIXES = [
  'https://open.bigmodel.cn/api/coding/',
  'https://api.z.ai/api/coding/',
];

function routingUpstreams(provider: ProviderView | undefined | null): string[] {
  return Object.values(provider?.routing ?? {}).map(
    (route) => (route as { upstream?: string } | undefined)?.upstream ?? '',
  );
}

export function hasDeepSeekOfficialRouteView(provider: ProviderView | undefined | null, agent?: AgentKind): boolean {
  const upstreams = agent ? [provider?.routing[agent]?.upstream ?? ''] : routingUpstreams(provider);
  return upstreams.some((upstream) => {
    if (!upstream) return false;
    try {
      const url = new URL(upstream);
      return url.protocol === 'https:' && url.origin === DEEPSEEK_ORIGIN;
    } catch {
      return false;
    }
  });
}

export function isZhipuCodingPlanProviderView(provider: ProviderView | undefined | null): boolean {
  if (!provider) return false;
  if (provider.id === 'zhipu-coding-plan-cn' || provider.id === 'zai-coding-plan-global') {
    return true;
  }
  return routingUpstreams(provider).some(
    (upstream) =>
      ZHIPU_ANTHROPIC_BASES.includes(upstream)
      || ZHIPU_CODING_PREFIXES.some((prefix) => upstream.startsWith(prefix)),
  );
}

export function isBailianPersonalProviderView(provider: ProviderView | undefined | null, agent?: AgentKind): boolean {
  return !!provider && provider.source === 'user' && provider.auth.method === 'apiKey' &&
    (agent ? [provider.routing[agent]] : Object.values(provider.routing)).some(isBailianPersonalUsageRoute);
}

export function isQianfanPersonalProviderView(provider: ProviderView | undefined | null, agent?: AgentKind): boolean {
  return !!provider && provider.source === 'user' && provider.auth.method === 'apiKey' &&
    (agent ? [provider.routing[agent]] : Object.values(provider.routing)).some(isQianfanPersonalUsageRoute);
}

export function isBailianCodingProviderView(provider: ProviderView | undefined | null, agent?: AgentKind): boolean {
  return !!provider && provider.source === 'user' && provider.auth.method === 'apiKey' &&
    isDedicatedBailianCodingUsageConnection(Object.values(provider.routing)) &&
    (!agent || isBailianCodingUsageRoute(provider.routing[agent]));
}

export function isMimoTokenPlanProviderView(provider: ProviderView | undefined | null, agent?: AgentKind): boolean {
  return isMimoTokenPlanUsageProviderView(provider, agent);
}

export const OPEN_DESIGN_CONSOLE_USAGE_URL = 'https://open-design.ai/cloud/dashboard';

export function isOpenDesignUsageProvider(provider: ProviderView | undefined | null): boolean {
  if (!provider) return false;
  if (provider.id === 'open-design') return true;
  return Object.values(provider.routing ?? {}).some((route) => {
    if (!route) return false;
    if (route.catalogPresetId === 'open-design') return true;
    try {
      return new URL(route.upstream).hostname.endsWith('open-design.ai');
    } catch {
      return false;
    }
  });
}
