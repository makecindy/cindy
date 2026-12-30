import {
  mergeDiscoveredRuntimeModels,
  openRouterDiscoveryCatalogUrl,
  storedCustomProviderId,
  type AgentKind,
  type CustomProviderConfig,
  type DiscoveredModel,
  type ProviderRuntimeModelConfig,
} from '@cindy/model-providers';

import {
  clearGlmFlashDiscovery,
  GLM_REALTIME_FLASH,
  isGlmApiBase,
  isGlmPresetRoute,
} from '../../shared/glmRealtimeDiscovery.js';
import { isManagedLocalProviderId } from '../../shared/localModelRuntime.js';
import type { Logger } from '../logger.js';
import { realtimeHeaders } from '../voice-conversation/realtimeProtocol.js';
import type { GlmFlashAccess } from '../voice-conversation/glmFlashProbe.js';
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
  glmFlashProbe?: Exclude<GlmFlashAccess, 'available'>;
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
    const baseModels = discovery.glmFlashProbe === 'unavailable'
      ? runtime.models.map(clearGlmFlashDiscovery)
      : runtime.models;
    const merged: ProviderRuntimeModelConfig[] = mergeDiscoveredRuntimeModels(baseModels, discovery.models, false, !!catalog)
      .map((model): ProviderRuntimeModelConfig => {
        if (!listed.has(model.id)) return model;
        const rest = withoutMissingUpstream(model);
        return !rest.nameExplicit && !rest.route ? { ...rest, listedUpstream: true as const } : rest;
      });
    let nextModels = merged;
    if (discovery.complete === true) {
      const absentCandidates = discovery.glmFlashProbe === 'unknown'
        ? merged.filter((model) => model.id !== GLM_REALTIME_FLASH)
        : merged;
      const absent = new Set(absentCandidates
        .filter((model) =>
          model.listedUpstream === true &&
          !model.nameExplicit &&
          !model.route &&
          !listed.has(model.id))
        .map((model) => model.id));
      nextModels = merged.map((model): ProviderRuntimeModelConfig => {
        const rest = withoutMissingUpstream(model);
        if (absent.has(rest.id)) return { ...rest, missingUpstream: true as const };
        return rest;
      });
    }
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
    options?: { assertWritable?: () => void },
  ): Promise<boolean>;
  fetchProviderModels(spec: ProviderModelsFetchSpec): Promise<ProviderModelsFetchResult>;
  createFetchProviderModels?(assertCurrent: () => void): (spec: ProviderModelsFetchSpec) => Promise<ProviderModelsFetchResult>;
  readCustomProviderKey(providerId: string, agent: AgentKind): string | null;
  readCustomProviderHeaders?(providerId: string, agent: AgentKind): Record<string, string> | null;
  probeGlmFlash?(headers: Record<string, string>, current: () => boolean): Promise<GlmFlashAccess>;
  getProviderRouteCredentialRevision?(providerId: string): number;
  isProviderRouteMutationInProgress?(providerId: string): boolean;
  codexCustomProviderConfigSignature?(config: CustomProviderConfig): string;
  listBusyLocalCodexSessionIds?(): string[];
  prepareCodexCustomProviderHostChange?(): Promise<void>;
  finalizeCodexCustomProviderHostChange?(): Promise<void>;
  cancelCodexCustomProviderHostChange?(): void;
  refreshCatalog(): Promise<unknown>;
  log?: Pick<Logger, 'warn'>;
}

export function createCustomProviderModelAutoRefresh(
  deps: CustomProviderModelRefreshDeps,
): (providerId: string, assertCurrent: () => void) => Promise<boolean> {
  return async (providerId, assertCurrent) => {
    const storageProviderId = storedCustomProviderId(providerId);
    if (isManagedLocalProviderId(storageProviderId)) return true;
    if (deps.isProviderRouteMutationInProgress?.(storageProviderId)) return false;
    const credentialRevision = deps.getProviderRouteCredentialRevision?.(storageProviderId);
    const providerChanged = (): boolean => {
      if (deps.isProviderRouteMutationInProgress?.(storageProviderId)) return true;
      return deps.getProviderRouteCredentialRevision !== undefined &&
        deps.getProviderRouteCredentialRevision(storageProviderId) !== credentialRevision;
    };
    const assertRefreshCurrent = (): void => {
      assertCurrent();
      if (providerChanged()) throw new Error('Provider changed during model discovery');
    };
    const isCurrent = (): boolean => {
      try {
        assertRefreshCurrent();
        return true;
      } catch {
        return false;
      }
    };
    assertRefreshCurrent();
    const config = await deps.getCustomProvider(storageProviderId);
    if (!config) return true;
    assertRefreshCurrent();
    if (config.auth?.native) return true;
    const authMethod = config.auth?.method ?? 'apiKey';
    if (authMethod !== 'apiKey' && authMethod !== 'none') return true;
    const fetchProviderModels = deps.createFetchProviderModels?.(assertRefreshCurrent) ?? deps.fetchProviderModels;
    const discovered = new Map<AgentKind, CustomProviderAgentDiscovery>();
    let attempted = 0;
    let succeeded = 0;
    for (const agent of CUSTOM_PROVIDER_AGENTS) {
      const runtime = config.runtimes[agent];
      if (!runtime?.baseUrl) continue;
      attempted += 1;
      assertRefreshCurrent();
      const apiKey = authMethod === 'apiKey' ? deps.readCustomProviderKey(storageProviderId, agent) : null;
      const headers = deps.readCustomProviderHeaders?.(storageProviderId, agent) ?? undefined;
      const catalogPresetId = runtime.catalogPresetId;
      const isGlmRoute = authMethod === 'apiKey' && !!apiKey?.trim() &&
        (isGlmApiBase(runtime.baseUrl) || isGlmPresetRoute(runtime.baseUrl, catalogPresetId));
      const probeGlmFlash = isGlmRoute
        ? () => deps.probeGlmFlash
          ? deps.probeGlmFlash(
            realtimeHeaders(apiKey!.trim(), catalogPresetId === 'zhipu-glm-cn' ? undefined : headers),
            isCurrent,
          )
          : Promise.resolve('unknown' as const)
        : undefined;
      const result = await fetchProviderModels({
        agent,
        baseUrl: runtime.baseUrl,
        authMethod,
        ...(runtime.wireProtocol ? { wireProtocol: runtime.wireProtocol } : {}),
        ...(catalogPresetId ? { catalogPresetId } : {}),
        modelsUrl: runtime.modelsUrl ?? null,
        apiKey,
        headers,
        ...(probeGlmFlash ? { probeGlmFlash } : {}),
        savedProviderId: storageProviderId,
        isCurrent,
      });
      assertRefreshCurrent();
      if (result.glmFlashProbe === 'unavailable') {
        discovered.set(agent, {
          models: result.models ?? [],
          complete: false,
          glmFlashProbe: 'unavailable',
        });
      }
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
      discovered.set(agent, {
        models: result.models,
        complete: result.complete,
        ...(result.glmFlashProbe ? { glmFlashProbe: result.glmFlashProbe } : {}),
      });
    }
    if (attempted === 0) return true;
    if (succeeded === 0 && discovered.size === 0) return false;
    const next = syncCustomProviderModelDiscovery(config, discovered);
    if (!next) return succeeded > 0;
    const previousSignature = deps.codexCustomProviderConfigSignature?.(config) ?? '';
    const nextSignature = deps.codexCustomProviderConfigSignature?.(next) ?? '';
    const signatureChanged = previousSignature !== nextSignature;
    if (signatureChanged && (deps.listBusyLocalCodexSessionIds?.().length ?? 0) > 0) {
      deps.log?.warn('custom provider model auto-refresh skipped save while local Codex sessions are busy', {
        providerId: storageProviderId,
      });
      return true;
    }
    assertRefreshCurrent();
    let codexHostPrepared = false;
    let applied = false;
    try {
      if (signatureChanged) {
        if (!deps.prepareCodexCustomProviderHostChange || !deps.finalizeCodexCustomProviderHostChange) {
          throw new Error('local Codex Host reload is unavailable');
        }
        await deps.prepareCodexCustomProviderHostChange();
        codexHostPrepared = true;
        assertRefreshCurrent();
      }
      applied = await deps.updateCustomProviderIfUnchanged(storageProviderId, config, next, {
        assertWritable: assertRefreshCurrent,
      });
      if (applied) {
        assertRefreshCurrent();
        await deps.refreshCatalog();
        if (codexHostPrepared) {
          if (!deps.finalizeCodexCustomProviderHostChange) throw new Error('local Codex Host reload is unavailable');
          await deps.finalizeCodexCustomProviderHostChange();
          codexHostPrepared = false;
        }
      }
    } catch (error) {
      if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
      throw error;
    }
    if (codexHostPrepared) {
      deps.cancelCodexCustomProviderHostChange?.();
      codexHostPrepared = false;
    }
    return true;
  };
}
