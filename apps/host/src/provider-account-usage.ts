import type { ProviderView } from '@cindy/model-providers';
import type { ProviderAccountQuotaResult } from '../../desktop/src/shared/providerAccountQuota.js';
import type { SubscriptionPoolView } from '../../desktop/src/shared/subscriptionAccounts.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../desktop/src/main/appSessionState.js';
import { readPluginHarnessUsage } from '../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { listPluginEngineViews } from '../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { collectMenubarInputs } from '../../desktop/src/main/menubar/collect.js';
import { readLocalPluginAccountQuotaModels, readPluginEnginePoolSnapshot } from '../../desktop/src/main/plugin-engine-accounts/runtime.js';
import { projectProviderAccountUsage } from '../../desktop/src/main/quota-overview/providerAccountUsage.js';
import { providerPlanUsageReaders } from '../../desktop/src/main/quota-overview/planReaders.js';
import { pinnedOwnAccount, resolveSubscriptionPoolProvider } from '../../desktop/src/main/subscription-accounts/placement.js';
import { canReadSubscriptionAccountQuota } from '../../desktop/src/main/subscription-accounts/quotaEligibility.js';
import { readCodexAccountUsageSnapshot } from '../../desktop/src/main/usageBroadcasterCore.js';
import type { HostUsageService } from './agent/usage-service.js';
import { readDefaultSubscriptionPoolView } from './device-link-usage-plugins.js';

export async function readHostProviderAccountUsage(
  listProviders: () => Promise<ProviderView[]>,
  usage: Pick<HostUsageService, 'readClaudeSubscription' | 'readXaiSubscription'> | null,
  providerId?: string,
  profileCurrent = () => true,
): Promise<ProviderAccountQuotaResult> {
  const owner = activeOwnerScopeKey();
  const unavailable: ProviderAccountQuotaResult = { status: 'unavailable', accounts: [] };
  const current = () => profileCurrent() && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  if (!current() || !getActiveAppSession().dataOwnerId) return unavailable;
  const pools = new Map<string, Promise<SubscriptionPoolView>>();
  const collected = await collectMenubarInputs({
    nowMs: Date.now(), now: Date.now,
    listProviders: async () => {
      const providers = await listProviders();
      if (!current()) return [];
      const selected = providers.filter(provider => (!providerId || provider.id === providerId)
        && !provider.suspended && !provider.removed && !provider.subscriptionPoolAlias);
      const views = await Promise.all(selected.map(async provider => {
        const ref = resolveSubscriptionPoolProvider(provider.id);
        if (!ref) return provider;
        if (pinnedOwnAccount(ref)) return { ...provider, subscriptionPoolAlias: true as const };
        const reading = readDefaultSubscriptionPoolView(provider.id);
        pools.set(provider.id, reading);
        const pool = await reading.catch(() => null);
        if (!pool?.configured) return provider;
        const connected = pool.accounts.some(account => !account.paused && (account.status === 'ready' || account.status === 'limited'));
        return { ...provider, connected: provider.connected || connected, subscriptionAccountPool: ref.kind };
      }));
      return current() ? views : [];
    },
    listPluginEngines: () => listPluginEngineViews().filter(engine => !providerId || engine.providerId === providerId),
    readPluginEnginePool: async id => readPluginEnginePoolSnapshot(id),
    readPluginEngineUsage: async key => current() ? readPluginHarnessUsage(key) : null,
    readLocalPluginAccountQuotaModels,
    readSubscriptionPool: id => pools.get(id) ?? readDefaultSubscriptionPoolView(id),
    ...providerPlanUsageReaders(() => false),
    readCodex: id => readCodexAccountUsageSnapshot(id),
    readClaude: async id => usage?.readClaudeSubscription(id) ?? null,
    readXai: async id => usage?.readXaiSubscription(id) ?? null,
    readBalance: async () => null, readUsage: async () => null, activities: () => [], sessionRow: async () => null, selfDeviceName: '',
  });
  if (!current()) return unavailable;
  const sources = collected.sources.filter(source => source.kind === 'subscription' && (source.family !== 'claude' && source.family !== 'codex'
    || canReadSubscriptionAccountQuota(source.family === 'claude' ? 'anthropic' : 'openai', source.providerId, source.localPoolAccountId ?? 'default')));
  return projectProviderAccountUsage(sources, providerId, Date.now(), false, collected.staleProviderIds);
}
