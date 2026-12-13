import type { ProviderView } from '@cindy/model-providers';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { getModelVisibilityOverride } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { catalogActivity, catalogDefaults } from '../../../desktop/src/main/model-groups/catalogActivity.js';
import { catalogQuota, pluginAccounts, type AccountReading, type QuotaCache } from '../../../desktop/src/main/model-groups/catalogQuota.js';
import type { CatalogContext, CatalogQuery } from '../../../desktop/src/main/model-groups/modelCatalog.js';
import { readModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import type { ClaudeAccountUsageSnapshot } from '../../../desktop/src/main/usage/organizationAccountUsageCore.js';
import { readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.js';

export async function hostCatalogContext(query: CatalogQuery, sessionId: string, providers: ProviderView[],
  enterprise?: ClaudeAccountUsageSnapshot | null, nativeUsage?: QuotaCache['nativeUsage']): Promise<CatalogContext> {
  const now = Date.now();
  const pools = new Map<string, AccountReading[]>();
  const activity = catalogActivity(query, now).catch(() => ({ reason: 'usage_unavailable' }));
  await Promise.all(providers.filter(view => view.connected && !view.removed && !view.suspended).map(async view => {
    const ref = resolveSubscriptionPoolProvider(view.id);
    if (!ref || ref.apiKey) return;
    const pool = await readDefaultSubscriptionPoolView(view.id, { localView: true }).catch(() => null);
    if (!pool || !pool.configured) return;
    pools.set(view.id, pool.accounts.map(a => ({
      id: a.id, state: a.paused ? 'paused' : a.status, payg: Boolean(a.apiKey),
      usage: !a.paused && (a.status === 'ready' || a.status === 'limited') ? a.usage : null,
    })));
  }));
  return { providers, visibility: getModelVisibilityOverride, config: readModelGroupsConfig(), pluginEngines: listPluginEngineViews(),
    activity: await activity, defaults: await catalogDefaults(sessionId).catch(() => ({ reason: 'default_unavailable' })),
    quota: catalogQuota(providers, { now, enterprise, nativeUsage,
      accounts: s => s.agent === 'acp' ? pluginAccounts(s, now) : pools.get(s.provider) ?? null }) };
}
