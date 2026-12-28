import {
  mergeDiscoveredRuntimeModels,
  openRouterDiscoveryCatalogUrl,
  storedCustomProviderId,
  type AgentKind,
  type CustomProviderConfig,
  type DiscoveredModel,
  type ProviderRuntimeModelConfig,
} from '@cindy/model-providers';

import { isManagedLocalProviderId } from '../../shared/localModelRuntime.js';
import type { Logger } from '../logger.js';
import { bindModelSourceSnapshot } from './model-source-snapshots.js';
import type {
  ProviderModelsFetchResult,
  ProviderModelsFetchSpec,
} from './providerModelFetchCore.js';

const CUSTOM_PROVIDER_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

function withoutMissingUpstream(model: ProviderRuntimeModelConfig): ProviderRuntimeModelConfig {
  if (model.missingUpstream === undefined) return model;
  const copy = { ...model };
  delete copy.missingUpstream;
  return copy;
}

export interface CustomProviderAgentDiscovery {
  models: DiscoveredModel[];
  complete?: boolean;
}

export function syncCustomProviderModelDiscovery(
  config: CustomProviderConfig,
  discoveredByAgent: ReadonlyMap<AgentKind, CustomProviderAgentDiscovery>,
): CustomProviderConfig | null {
  let changed = false;
  const runtimes = { ...config.runtimes };
  for (const agent of CUSTOM_PROVIDER_AGENTS) {
    const runtime = runtimes[agent];
    const discovery = discoveredByAgent.get(agent);
    if (!runtime || !discovery) continue;
    const catalog = openRouterDiscoveryCatalogUrl(runtime.baseUrl, config.auth?.oauth?.modelsDiscoveryUrl);
    const listed = new Set(discovery.models.map((model) => model.id));
    const merged: ProviderRuntimeModelConfig[] = mergeDiscoveredRuntimeModels(runtime.models, discovery.models, false, !!catalog)
      .map((model): ProviderRuntimeModelConfig => {
        if (!listed.has(model.id)) return model;
        const rest = withoutMissingUpstream(model);
        return !rest.nameExplicit && !rest.route ? { ...rest, listedUpstream: true as const } : rest;
      });
    const nextModels = discovery.complete === true
      ? merged.map((model): ProviderRuntimeModelConfig => {
        const rest = withoutMissingUpstream(model);
        if (
          rest.listedUpstream === true &&
          !rest.nameExplicit &&
          !rest.route &&
          !listed.has(rest.id)
        ) {
          return { ...rest, missingUpstream: true as const };
        }
        return rest;
      })
      : merged;
    if (JSON.stringify(nextModels) === JSON.stringify(runtime.models)) continue;
    runtimes[agent] = { ...runtime, models: nextModels };
    changed = true;
  }
  return changed ? { ...config, runtimes } : null;
}

export interface CustomProviderModelRefreshDeps {
  getCustomProvider(id: string): Promise<CustomProviderConfig | null>;
  updateCustomProviderIfUnchanged(
    id: string,
    expected: CustomProviderConfig,
    next: CustomProviderConfig,
  ): Promise<boolean>;
  fetchProviderModels(spec: ProviderModelsFetchSpec): Promise<ProviderModelsFetchResult>;
  readCustomProviderKey(providerId: string, agent: AgentKind): string | null;
  readCustomProviderHeaders?(providerId: string, agent: AgentKind): Record<string, string> | null;
  refreshCatalog(): Promise<unknown>;
  log?: Pick<Logger, 'warn'>;
}

export function createCustomProviderModelAutoRefresh(
  deps: CustomProviderModelRefreshDeps,
): (providerId: string, assertCurrent: () => void) => Promise<boolean> {
  return async (providerId, assertCurrent) => {
    const storageProviderId = storedCustomProviderId(providerId);
    if (isManagedLocalProviderId(storageProviderId)) return true;
    assertCurrent();
    const config = await deps.getCustomProvider(storageProviderId);
    if (!config) return true;
    assertCurrent();
    if (config.auth?.native) return true;
    const authMethod = config.auth?.method ?? 'apiKey';
    if (authMethod !== 'apiKey' && authMethod !== 'none') return true;

    const isCurrent = (): boolean => {
      try {
        assertCurrent();
        return true;
      } catch {
        return false;
      }
    };
    const discovered = new Map<AgentKind, CustomProviderAgentDiscovery>();
    let attempted = 0;
    let succeeded = 0;
    for (const agent of CUSTOM_PROVIDER_AGENTS) {
      const runtime = config.runtimes[agent];
      if (!runtime?.baseUrl) continue;
      attempted += 1;
      assertCurrent();
      const apiKey = authMethod === 'apiKey' ? deps.readCustomProviderKey(storageProviderId, agent) : null;
      const headers = deps.readCustomProviderHeaders?.(storageProviderId, agent) ?? undefined;
      const result = await deps.fetchProviderModels({
        agent,
        baseUrl: runtime.baseUrl,
        authMethod,
        ...(runtime.wireProtocol ? { wireProtocol: runtime.wireProtocol } : {}),
        modelsUrl: runtime.modelsUrl ?? null,
        apiKey,
        headers,
        savedProviderId: storageProviderId,
        isCurrent,
      });
      assertCurrent();
      if (!result.ok || !result.models) {
        deps.log?.warn('custom provider model auto-refresh fetch failed', {
          providerId: storageProviderId,
          agent,
          code: result.code ?? 'UNKNOWN',
        });
        continue;
      }
      succeeded += 1;
      bindModelSourceSnapshot(result.models, storageProviderId, isCurrent);
      discovered.set(agent, { models: result.models, complete: result.complete });
    }
    if (attempted === 0) return true;
    if (succeeded === 0) return false;
    const next = syncCustomProviderModelDiscovery(config, discovered);
    if (!next) return true;
    assertCurrent();
    const applied = await deps.updateCustomProviderIfUnchanged(storageProviderId, config, next);
    if (!applied) return true;
    assertCurrent();
    await deps.refreshCatalog();
    return true;
  };
}
