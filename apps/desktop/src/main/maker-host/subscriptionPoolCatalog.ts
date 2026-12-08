import type { Catalog } from '@cindy/model-providers';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { isGeneratedSubscriptionProviderName, subscriptionBrandName } from '../../shared/subscriptionProviderName.js';
import type { readPool, readProviderBoundAccountIds } from '../subscription-accounts/store.js';
import type { readMergedProviderAccount, accountProviderId, readCreatedSubscriptionProvidersIfReadable } from '../subscription-accounts/placement.js';
import type { readSubscriptionPoolCodexModels, readSubscriptionPoolClaudeModels } from '../subscription-accounts/runtime.js';
import type { getActiveCatalogWithCodexModels, getActiveCatalogWithClaudeModels, setSubscriptionPoolProviders } from './active-catalog.js';

export interface SubscriptionPoolCatalogPorts {
  readPool: typeof readPool;
  codexAccountState(providerId: string): { authenticated: boolean };
  readSubscriptionPoolCodexModels: typeof readSubscriptionPoolCodexModels;
  getActiveCatalogWithCodexModels: typeof getActiveCatalogWithCodexModels;
  readSubscriptionPoolClaudeModels: typeof readSubscriptionPoolClaudeModels;
  getActiveCatalogWithClaudeModels: typeof getActiveCatalogWithClaudeModels;
  readMergedProviderAccount: typeof readMergedProviderAccount;
  accountProviderId: typeof accountProviderId;
  readProviderBoundAccountIds: typeof readProviderBoundAccountIds;
}

export interface SubscriptionPoolPublisherPorts {
  readCreatedSubscriptionProvidersIfReadable: typeof readCreatedSubscriptionProvidersIfReadable;
  setSubscriptionPoolProviders: typeof setSubscriptionPoolProviders;
  poolMembership?: (kind: SubscriptionProvider, providerId: string) => { count: number; identities?: readonly (string | undefined)[] };
  log: { warn(message: string, data: Record<string, unknown>): void };
}

export function publishSubscriptionPoolProviders(ports: SubscriptionPoolPublisherPorts): void {
  try {
    const created = ports.readCreatedSubscriptionProvidersIfReadable();
    if (created === null) return;
    ports.setSubscriptionPoolProviders(Object.entries(created)
      .map(([id, entry]) => {
        const membership = ports.poolMembership?.(entry.kind, id);
        const multiAccount = (membership?.count ?? 0) >= 2;
        const name = multiAccount && isGeneratedSubscriptionProviderName(entry.name, membership?.identities)
          ? subscriptionBrandName(entry.kind)
          : entry.name;
        return { id, kind: entry.kind, name };
      }));
  } catch (err) {
    ports.log.warn('publishing subscription providers failed', { err: String(err) });
  }
}

export function projectSubscriptionPoolCatalog(catalog: Catalog, ports: SubscriptionPoolCatalogPorts,
  routingCatalog = false, include?: (provider: Catalog['providers'][number]) => boolean,
  includeLastConfirmed = false,
): Catalog {
  const accountOptions = routingCatalog ? { includeBoundAccounts: true } : { includeLastConfirmed };
  const pool = ports.readPool('openai');
  const aliases = pool?.legacyCodexAccounts;
  const originalProviders = catalog.providers;
  const selected = include ? originalProviders.filter(include) : originalProviders;
  const lenders = new Map<string, Catalog['providers']>();
  const servedByImported = new Set<string>();
  if (aliases) {
    const selectedIds = include && new Set(selected.map(p => p.id));
    const historicalAccounts = routingCatalog ? new Map(selected
      .filter(provider => provider.id === 'openai' || provider.subscriptionPool === 'openai' || Object.hasOwn(aliases, provider.id))
      .map(provider => [provider.id, ports.readProviderBoundAccountIds('openai', provider.id)])) : null;
    for (const provider of originalProviders) {
      const accountId = provider.auth.native === 'codex' && Object.hasOwn(aliases, provider.id) ? aliases[provider.id] : undefined;
      const account = accountId ? pool.accounts.find(entry => entry.id === accountId) : undefined;
      if (!account) continue;
      const owner = ports.accountProviderId('openai', account.id);
      if (selectedIds && !selectedIds.has(owner)) continue;
      if (owner === 'openai' && pool.disconnected) continue;
      if (!ports.codexAccountState(provider.id).authenticated) continue;
      if (!account.paused && owner !== provider.id) {
        lenders.set(owner, [...(lenders.get(owner) ?? []), provider]);
        servedByImported.add(owner);
      }
      for (const [target, bound] of historicalAccounts ?? []) {
        if (target !== provider.id && target !== owner && bound.has(account.id))
          lenders.set(target, [...(lenders.get(target) ?? []), provider]);
      }
    }
  }
  catalog = { ...catalog, providers: selected.map(provider => {
    if (provider.id === 'anthropic' || provider.subscriptionPool === 'anthropic') {
      const models = ports.readSubscriptionPoolClaudeModels(provider.id, accountOptions);
      if (models === null) return provider;
      const anthropic = ports.getActiveCatalogWithClaudeModels(models).providers.find(entry => entry.id === 'anthropic');
      if (!anthropic) return provider;
      const routingModels = new Map((provider.models['claude-code'] ?? []).map(model => [model.id, model]));
      for (const model of anthropic.models['claude-code'] ?? []) routingModels.set(model.id, model);
      return { ...provider, models: { ...provider.models, 'claude-code': [...routingModels.values()] } };
    }
    const legacy = provider.auth.native === 'codex' && aliases && Object.hasOwn(aliases, provider.id);
    if (provider.id !== 'openai' && provider.subscriptionPool !== 'openai' && !legacy) return provider;
    const pooledModels = ports.readSubscriptionPoolCodexModels(provider.id, accountOptions);
    if (pooledModels === null) return provider;
    const openai = ports.getActiveCatalogWithCodexModels(pooledModels).providers.find(entry => entry.id === 'openai');
    if (!openai) return provider;
    if (provider.id === 'openai') return openai;
    if (provider.subscriptionPool === 'openai') return { ...provider, models: openai.models };
    const originalAccount = pool?.accounts.find(account => account.id === aliases![provider.id]);
    const keepOriginal = !!ports.readMergedProviderAccount(provider.id) || (
      ports.accountProviderId('openai', aliases![provider.id]) === provider.id
      && (routingCatalog || servedByImported.has(provider.id)
        || (!!originalAccount && !originalAccount.paused && ports.codexAccountState(provider.id).authenticated))
    );
    return { ...provider, models: Object.fromEntries(provider.agents.map(agent => {
      const models = new Map((keepOriginal ? provider.models[agent] ?? [] : []).map(model => [model.id, model]));
      for (const model of openai.models[agent] ?? []) if (!models.has(model.id)) models.set(model.id, model);
      return [agent, [...models.values()]];
    })) };
  }) };
  if (!lenders.size) return catalog;
  return { ...catalog, providers: catalog.providers.map(provider => {
    const imported = lenders.get(provider.id);
    if (!imported) return provider;
    const models = Object.fromEntries(provider.agents.map(agent => {
      const models = new Map((provider.models[agent] ?? []).map(model => [model.id, model]));
      for (const source of imported) for (const model of source.models[agent] ?? [])
        if (!models.has(model.id)) models.set(model.id, model);
      return [agent, [...models.values()]];
    }));
    return { ...provider, models };
  }) };
}
