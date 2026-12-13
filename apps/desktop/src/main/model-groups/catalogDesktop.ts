import { getProviderShareHostCompleteSnapshot } from '../device-link/providerShareHost.js';
import { findReceivedShare, parseProviderShareAgentDeviceId } from '../device-link/providerShareGuest.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getModelVisibilityOverride } from '../maker-host/model-visibility-mirror.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { isAccessRevokedByPeer } from '../device-link/index.js';
import { getQuotaOverviewService } from '../quota-overview/service.js';
import { listSubscriptionPoolSources, readCachedSubscriptionPoolUsage } from '../subscription-accounts/runtime.js';
import { readClaudeAccountUsageSnapshot } from '../usage/claudeAccountUsage.js';
import { catalogActivity, catalogDefaults } from './catalogActivity.js';
import { catalogQuota, pluginAccounts } from './catalogQuota.js';
import type { CatalogContext, CatalogQuery } from './modelCatalog.js';
import { readModelGroupsConfig } from './store.js';

export async function desktopCatalogContext(query: CatalogQuery, sessionId: string, locations: readonly { agentDeviceId: string }[]): Promise<CatalogContext> {
  const now = Date.now();
  const [providers, activity] = await Promise.all([
    getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true }),
    catalogActivity(query, now).catch(() => ({ reason: 'usage_unavailable' })),
  ]);
  const overview = getQuotaOverviewService();
  const latest = overview.latest();
  const owned = getProviderShareHostCompleteSnapshot();
  return { providers, activity, visibility: getModelVisibilityOverride, defaults: await catalogDefaults(sessionId).catch(() => ({ reason: 'default_unavailable' })), config: readModelGroupsConfig(), pluginEngines: listPluginEngineViews(),
    quota: catalogQuota(providers, {
      now, enterprise: readClaudeAccountUsageSnapshot(), wallet: overview.cachedBalance(),
      sharedOut: provider => owned?.some(item => item.providerId === provider && item.members.some(m => m.status === 'active')),
      received(device, provider) {
        const id = parseProviderShareAgentDeviceId(device);
        const share = id && findReceivedShare(id);
        return id && share && share.status === 'active' && share.providerId === provider ? overview.cachedSharedQuota(id) : null;
      },
      remote(s) {
        if (!latest || latest.stale || now - latest.builtAtMs > 300_000 || isAccessRevokedByPeer(s.device)
          || !locations.some(location => location.agentDeviceId === s.device)) return null;
        const pool = latest.routing?.pools.find(p => p.deviceId === s.device && p.providerId === s.provider);
        if (pool) return pool.accounts.filter(a => !a.routingModelIds || a.routingModelIds.includes(s.model)).map(a => ({
          id: a.id, state: a.paused ? 'paused' : a.status, payg: a.payAsYouGo,
          windows: !a.paused && (a.status === 'ready' || a.status === 'limited') ? a.windows : [],
        }));
        const source = latest.routing?.subscriptions.find(item => !item.shared && !item.pooled && item.device?.id === s.device
          && item.providerId === s.provider && item.lastSeenAtMs == null && (!item.routingAgent || item.routingAgent === s.agent));
        return source && !source.codexBuckets ? [{ id: 'default', updated: source.updatedAtMs, state: 'remote_snapshot',
          windows: source.windows, balances: source.balances }] : null;
      },
      subscription(s) {
        const rows = latest?.routing?.subscriptions ?? latest?.input.sources ?? [];
        for (const row of rows) {
          if (row.kind === 'subscription' && !row.shared && !row.device && !row.pooled && row.providerId === s.provider
            && (!row.routingAgent || row.routingAgent === s.agent)) return row;
        }
        return undefined;
      },
      accounts(s) {
        const pool = latest?.routing?.pools.find(item => !item.deviceId && item.providerId === s.provider);
        if (s.agent === 'acp') return pluginAccounts(s, now, pool);
        const live = listSubscriptionPoolSources(s.provider);
        return live?.map(a => {
          const usable = !a.paused && a.usable && (!a.supportedModelIds || a.supportedModelIds.has(s.model.replace(/^chatgpt\//, '')));
          return { id: a.id, state: usable ? 'ready' : 'unavailable', payg: Boolean(a.apiConnectionId),
            usage: usable && !a.apiConnectionId ? readCachedSubscriptionPoolUsage(s.provider, a.id) : null };
        }) ?? null;
      },
    }) };
}
