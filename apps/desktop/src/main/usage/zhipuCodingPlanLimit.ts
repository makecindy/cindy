import type { AgentKind } from '@cindy/model-providers';
import { accountUsageLimitFromExhaustedResets, type AccountUsageLimit } from '../../shared/accountUsageLimit.js';
import { isZhipuCodingPlanRoute } from '../../shared/providerAccountUsage.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readZhipuCodingPlanAccountUsage } from '../maker-host/provider-account-usage.js';
import { sessionProviderRoutingForModel } from '../maker-host/provider-route.js';

export async function readZhipuLimitAfterError(
  sessionId: string,
  agent: AgentKind,
  providerId: string,
  modelId: string | null,
): Promise<AccountUsageLimit | undefined> {
  const provider = getActiveCatalog().providers.find(p => p.id === providerId);
  if (provider?.auth.method !== 'apiKey') return undefined;
  const base = provider.routing[agent];
  if (!base || !isZhipuCodingPlanRoute(base)) return undefined;
  const route = sessionProviderRoutingForModel(sessionId, provider, agent, modelId ?? undefined, { readOnly: true });
  if (!route || !isZhipuCodingPlanRoute(route)) return undefined;
  if (new URL(route.upstream).origin !== new URL(base.upstream).origin) return undefined;

  const result = await readZhipuCodingPlanAccountUsage(
    { providerId, agent, forceRefresh: true },
    'after-limit',
  );
  if (result.status !== 'ready' || result.stale || result.error || result.snapshot.kind !== 'zhipu-coding-plan-quota') {
    return undefined;
  }
  const { noPlan, fiveHour, weekly } = result.snapshot;
  if (noPlan) return undefined;
  const resets = [fiveHour, weekly]
    .flatMap(window => window && window.usedPercent >= 100 ? [window.resetsAt] : []);
  const limit = accountUsageLimitFromExhaustedResets(resets, Date.now());
  return limit.limited && limit.resetAtMs === null ? undefined : limit;
}
