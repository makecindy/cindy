import {
  storedCustomProviderId,
  type AgentKind,
  type CustomProviderConfig,
} from '@cindy/model-providers';

import {
  filterMagpieDiscoveredModelsForAgent,
  isMagpieProviderConfig,
  normalizeMagpiePiModelsUrl,
} from '../../shared/magpieIdentity.js';
import type { ProviderModelsFetchResult, ProviderModelsFetchSpec } from './provider-model-fetch.js';

const AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const MAGPIE_AUTO_REFRESH_RESPONSE_BYTE_LIMIT = 2 * 1024 * 1024;

export interface LocalMagpieProviderRefreshDeps {
  getCustomProvider(id: string): Promise<CustomProviderConfig | null>;
  updateCustomProviderIfUnchanged(
    id: string,
    expected: CustomProviderConfig,
    next: CustomProviderConfig,
  ): Promise<boolean>;
  mergeDiscoveredModelsIntoConfig(
    config: CustomProviderConfig,
    agent: AgentKind,
    discovered: NonNullable<ProviderModelsFetchResult['models']>,
  ): CustomProviderConfig | null;
  readApiKey(providerId: string, agent: AgentKind): string | null;
  readHeaders(providerId: string, agent: AgentKind): Record<string, string> | null;
  fetchModels(spec: ProviderModelsFetchSpec): Promise<ProviderModelsFetchResult>;
  refreshCatalog(): Promise<unknown>;
  broadcastChanged(): void;
  isCurrent?: () => boolean;
}

export async function refreshLocalMagpieProviderModels(
  providerId: string,
  deps: LocalMagpieProviderRefreshDeps,
): Promise<{ changed: boolean }> {
  const isCurrent = deps.isCurrent ?? (() => true);
  const storedId = storedCustomProviderId(providerId);
  const currentConfig = await deps.getCustomProvider(storedId);
  if (!currentConfig || !isCurrent() || !isMagpieProviderConfig(currentConfig)) {
    return { changed: false };
  }

  const authMethod = currentConfig.auth?.method ?? 'apiKey';
  if (authMethod === 'oauth') {
    return { changed: false };
  }

  const fetchedBySignature = new Map<string, ProviderModelsFetchResult>();
  let nextConfig: CustomProviderConfig = currentConfig;
  let anySuccess = false;
  let lastError: string | null = null;

  for (const agent of AGENTS) {
    if (!isCurrent()) return { changed: false };
    const runtime = currentConfig.runtimes[agent];
    if (!runtime || !runtime.baseUrl) continue;

    const apiKey = authMethod === 'apiKey' ? deps.readApiKey(storedId, agent) : null;
    const storedHeaders = deps.readHeaders(storedId, agent);
    const headers =
      storedHeaders && Object.keys(storedHeaders).length > 0
        ? { ...storedHeaders, ...(runtime.headers ?? {}) }
        : runtime.headers;

    const effectiveModelsUrl =
      agent === 'pi'
        ? (normalizeMagpiePiModelsUrl(runtime.modelsUrl, runtime.baseUrl) ?? runtime.modelsUrl)
        : runtime.modelsUrl;

    const signature = JSON.stringify([
      runtime.baseUrl,
      effectiveModelsUrl ?? null,
      runtime.catalogPresetId ?? null,
      runtime.wireProtocol ?? null,
      authMethod,
      apiKey ?? null,
      headers ?? null,
    ]);

    let result = fetchedBySignature.get(signature);
    if (!result) {
      result = await deps.fetchModels({
        agent,
        baseUrl: runtime.baseUrl,
        authMethod,
        wireProtocol: runtime.wireProtocol,
        modelsUrl: effectiveModelsUrl ?? null,
        catalogPresetId: runtime.catalogPresetId,
        apiKey,
        headers,
        redirect: 'error',
        responseByteLimit: MAGPIE_AUTO_REFRESH_RESPONSE_BYTE_LIMIT,
      });
      fetchedBySignature.set(signature, result);
    }

    if (!isCurrent()) return { changed: false };
    if (!result.ok || !result.models || result.models.length === 0) {
      if (!result.ok) {
        lastError = result.detail ?? result.code ?? 'MAGPIE_FETCH_FAILED';
      }
      continue;
    }

    anySuccess = true;
    if (agent === 'pi' && effectiveModelsUrl && effectiveModelsUrl !== runtime.modelsUrl) {
      const currentPi = nextConfig.runtimes.pi;
      if (currentPi && currentPi.modelsUrl !== effectiveModelsUrl) {
        nextConfig = {
          ...nextConfig,
          runtimes: {
            ...nextConfig.runtimes,
            pi: {
              ...currentPi,
              modelsUrl: effectiveModelsUrl,
            },
          },
        };
      }
    }
    const agentModels = filterMagpieDiscoveredModelsForAgent(agent, result.models);
    const merged = deps.mergeDiscoveredModelsIntoConfig(nextConfig, agent, agentModels);
    if (merged) {
      nextConfig = merged;
    }
  }

  if (!anySuccess && lastError) {
    throw new Error(lastError);
  }

  if (nextConfig === currentConfig || !isCurrent()) {
    return { changed: false };
  }

  const applied = await deps.updateCustomProviderIfUnchanged(storedId, currentConfig, nextConfig);
  if (!applied || !isCurrent()) {
    return { changed: false };
  }

  await deps.refreshCatalog();
  if (isCurrent()) {
    deps.broadcastChanged();
  }
  return { changed: true };
}
