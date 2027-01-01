import { isDeepStrictEqual } from 'node:util';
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
import { isReadableProviderQuotaSource } from '../../desktop/src/main/subscription-accounts/quotaEligibility.js';
import { readHostCodexAccountUsage } from './agent/codexAccountUsageCore.js';
import { recordQuotaFailure } from './provider-quota-diagnostics.js';
import type { HostUsageService } from './agent/usage-service.js';
import { readDefaultSubscriptionPoolView } from './device-link-usage-plugins.js';

function sameQuotaConnection(previous: ProviderView | undefined, provider: ProviderView) {
  return previous && previous.source === provider.source && isDeepStrictEqual(previous.auth, provider.auth)
    && isDeepStrictEqual(previous.access, provider.access) && isDeepStrictEqual(previous.routing, provider.routing);
}

function currentPluginAccounts(providerIds: ReadonlySet<string>) {
  const members = new Map<string, Set<string | undefined>>();
  if (!providerIds.size) return members;
  let engines;
  try { engines = listPluginEngineViews(); }
  catch (error) {
    recordQuotaFailure('plugin-engines', error);
    return members;
  }
  for (const engine of engines) {
    const id = engine.providerId;
    if (!providerIds.has(id) || engine.suspended || engine.availability.state === 'unavailable' || !engine.reportsUsage) continue;
    if (!engine.accounts?.methods.length) {
      members.set(id, new Set([undefined]));
      continue;
    }
    try {
      const { accounts } = readPluginEnginePoolSnapshot(id);
      members.set(id, new Set(accounts.filter(account =>
        !account.paused && (account.status === 'ready' || account.status === 'limited')).map(account => account.id)));
    } catch (error) {
      recordQuotaFailure('plugin-pool', error);
    }
  }
  return members;
}

export async function readHostProviderAccountUsage(
  listProviders: () => Promise<ProviderView[]>,
  usage: Pick<HostUsageService, 'readClaudeSubscription' | 'readXaiSubscription'> | null,
  codexAccountConnected: (id: string) => boolean,
  providerId?: string,
  profileCurrent = () => true,
): Promise<ProviderAccountQuotaResult> {
  const owner = activeOwnerScopeKey();
  const unavailable: ProviderAccountQuotaResult = { status: 'unavailable', accounts: [] };
  const current = () => profileCurrent() && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  if (!current() || !getActiveAppSession().dataOwnerId) return unavailable;
  const selectedProviders = async () => {
    const providers = await listProviders();
    return current() ? providers.filter(provider => (!providerId || provider.id === providerId)
      && !provider.suspended && !provider.removed && !provider.subscriptionPoolAlias) : [];
  };
  const catalog = new Map<string, ProviderView>();
  const pools = new Map<string, Promise<SubscriptionPoolView>>();
  const readPool = (id: string) => readDefaultSubscriptionPoolView(id, { accountRead: 'known' });
  const collected = await collectMenubarInputs({
    nowMs: Date.now(), now: Date.now, onError: recordQuotaFailure,
    listProviders: async () => {
      const selected = await selectedProviders();
      const views = await Promise.all(selected.map(async provider => {
        catalog.set(provider.id, provider);
        const ref = resolveSubscriptionPoolProvider(provider.id);
        if (!ref) return provider;
        if (pinnedOwnAccount(ref)) return { ...provider, subscriptionPoolAlias: true as const };
        const reading = readPool(provider.id);
        pools.set(provider.id, reading);
        const pool = await reading.catch(error => {
          recordQuotaFailure('pool', error);
          return null;
        });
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
    readSubscriptionPool: id => pools.get(id) ?? readPool(id),
    ...providerPlanUsageReaders(() => false),
    readCodex: id => readHostCodexAccountUsage(id, 'quota'),
    readClaude: async id => usage?.readClaudeSubscription(id) ?? null,
    readXai: async id => usage?.readXaiSubscription(id) ?? null,
    readBalance: async () => null, readUsage: async () => null, activities: () => [], sessionRow: async () => null, selfDeviceName: '',
  });
  if (!current()) return unavailable;
  const { localSubscriptions, staleProviderIds = [] } = collected;
  const eligible = new Map<string, ProviderView>();
  if (localSubscriptions.some(source => source.family !== 'plugin') || staleProviderIds.some(id => catalog.has(id))) {
    try {
      for (const provider of await selectedProviders()) {
        if (sameQuotaConnection(catalog.get(provider.id), provider)) eligible.set(provider.id, provider);
      }
    } catch (error) {
      recordQuotaFailure('providers', error);
    }
    if (!current()) return unavailable;
  }
  const pluginIds = new Set(staleProviderIds.filter(id => !catalog.has(id)));
  for (const source of localSubscriptions) if (source.family === 'plugin') pluginIds.add(source.providerId);
  const plugins = currentPluginAccounts(pluginIds);
  const sources = localSubscriptions.filter(source => {
    if (!isReadableProviderQuotaSource(source, codexAccountConnected)) return false;
    if (source.family === 'plugin') return plugins.get(source.providerId)?.has(source.localPoolAccountId);
    const provider = eligible.get(source.providerId);
    return provider && (provider.connected || source.pooled);
  });
  const stale = staleProviderIds.filter(id => eligible.get(id)?.connected || plugins.get(id)?.size);
  return projectProviderAccountUsage(sources, providerId, Date.now(), false, stale);
}
