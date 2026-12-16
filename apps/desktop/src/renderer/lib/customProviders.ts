import { catalogModelMetadata, isAuthoritativeOrderRuntime, mergeDiscoveredRuntimeModels, isOpenRouterModelsUrl, type DiscoveredModel } from '@cindy/model-providers';

import type { TFunction } from 'i18next';

import { customProviderSecretStorageKey } from '@/../shared/providerSecrets';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { prepareAppDefaultProviderDeletion } from '@/state/newMakerDraft';
import {
  isProviderCredentialsNotWritten,
  type CustomProviderUpdateOptions,
  type CustomProviderUpdateResult,
} from '@/../shared/customProviderUpdate';

import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  effectivePiWireProtocol,
  PI_REASONING_EFFORTS,
  preservesPiCatalogModels,
  storedCustomProviderId,
} from '@cindy/model-providers';
import type {
  AgentKind,
  CatalogModel,
  CustomProviderConfig,
  PiReasoningEffort,
  ProviderView,
  ProviderRuntimeModelConfig,
  ProviderWireProtocol,
} from '@cindy/model-providers';

interface PiCatalogRouteDraft {
  baseUrl: string;
  wireProtocol?: ProviderWireProtocol;
  piCatalogProviderId?: string;
  models?: readonly ProviderRuntimeModelConfig[];
}

export function piCatalogProviderIdAfterRouteEdit(
  agent: AgentKind,
  previous: PiCatalogRouteDraft,
  next: PiCatalogRouteDraft,
): string | undefined {
  const marker = next.piCatalogProviderId;
  if (agent !== 'pi' || !marker || marker !== previous.piCatalogProviderId) return marker;
  const normalizeBaseUrl = (value: string) => value.trim().replace(/\/+$/, '');
  return normalizeBaseUrl(previous.baseUrl) === normalizeBaseUrl(next.baseUrl) &&
    effectivePiWireProtocol(previous.wireProtocol) === effectivePiWireProtocol(next.wireProtocol) &&
    preservesPiCatalogModels(previous.models, next.models)
    ? marker
    : undefined;
}

export type RuntimeKeys = Partial<Record<AgentKind, string>>;

export function customProviderWireProtocolForSave(
  agent: AgentKind,
  wireProtocol: ProviderWireProtocol,
  defaultWireProtocol: ProviderWireProtocol,
): ProviderWireProtocol | undefined {
  return agent === 'pi' || wireProtocol !== defaultWireProtocol ? wireProtocol : undefined;
}

export function customProviderModelConfigFromCatalogModel(
  model: Pick<CatalogModel, 'id' | 'name' | 'contextWindow'> & Partial<CatalogModel>,
  agent?: AgentKind,
): ProviderRuntimeModelConfig {
  if (model.userModelConfig) return structuredClone(model.userModelConfig);
  const { contextWindow: _window, name: _name, ...capabilities } = catalogModelMetadata(model);
  const reasoningEfforts =
    agent === 'pi'
      ? (model.efforts ?? []).filter((effort): effort is PiReasoningEffort =>
          (PI_REASONING_EFFORTS as readonly string[]).includes(effort),
        )
      : [];
  return {
    ...capabilities,
    ...(model.selectedInterface ? { interfaceId: "auto" } : {}),
    ...(model.api ? { api: model.api } : {}),
    id: model.id,
    name: model.name,
    discoveredMetadata: model.discoveredMetadata,
    discoveredCost: model.discoveredCost,
    ...(model.discoveredSource ? { discoveredSource: model.discoveredSource } : {}),
    ...(model.opaqueModelId ? { opaqueModelId: true as const } : {}),
    nameExplicit: model.nameExplicit,
    ...(agent === 'pi' && model.piApi ? { piApi: model.piApi } : {}),
    ...(model.route ? { route: { ...model.route } } : {}),
    ...(model.contextWindowExplicit === true ||
    (model.contextWindowExplicit === undefined &&
      !model.discoveredMetadata &&
      model.contextWindow !== DEFAULT_CUSTOM_CONTEXT_WINDOW)
      ? { contextWindow: model.contextWindow }
      : {}),
    ...(model.defaultEnabled === false ? { defaultEnabled: false } : {}),
    ...(model.supportsImageInput === true ? { supportsImageInput: true } : {}),
    ...(reasoningEfforts.length > 0 ? { reasoning: true, reasoningEfforts } : {}),
    ...(agent === 'pi' &&
    model.defaultEffort &&
    reasoningEfforts.includes(model.defaultEffort as PiReasoningEffort)
      ? { reasoningDefaultEffort: model.defaultEffort as PiReasoningEffort }
      : {}),
  };
}

export function providerViewToCustomProviderConfig(p: ProviderView): CustomProviderConfig {
  if (p.auth.native) {
    const native = p.auth.native;
    return {
      id: storedCustomProviderId(p.id), name: p.name, auth: { method: 'oauth', native },
      runtimes: native === 'claude'
        ? { 'claude-code': { baseUrl: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages', models: [] } }
        : { codex: { baseUrl: native === 'codex' ? 'https://chatgpt.com/backend-api/codex' : 'https://api.x.ai/v1', wireProtocol: 'openai-responses', models: native === 'codex' ? (p.models.codex ?? []).map(model => customProviderModelConfigFromCatalogModel(model, 'codex')) : [] } },
    };
  }
  const runtimes: CustomProviderConfig['runtimes'] = {};
  for (const agent of p.agents) {
    const routing = p.routing[agent];
    const models = p.models[agent] ?? [];
    const catalogPresetId = routing?.catalogPresetId ?? models[0]?.catalogPresetId;
    runtimes[agent] = {
      baseUrl: routing?.upstream ?? '',
      ...(catalogPresetId ? { catalogPresetId } : {}),
      ...(routing?.requestPath ? { requestPath: routing.requestPath } : {}),
      ...(routing?.wireProtocol ? { wireProtocol: routing.wireProtocol } : {}),
      ...(agent === 'claude-code' && routing?.supportsDeferredTools === true ? { supportsDeferredTools: true } : {}),
      ...(agent === 'codex' && routing?.supportsImageGeneration === true
        ? { supportsImageGeneration: true }
        : {}),
      ...(routing?.imageApi ? { imageApi: routing.imageApi } : {}),
      ...(routing?.videoApi ? { videoApi: routing.videoApi } : {}),
      models: models.map((model) => customProviderModelConfigFromCatalogModel(model, agent)),
      ...(routing?.headerOverride && Object.keys(routing.headerOverride).length > 0
        ? { headers: { ...routing.headerOverride } }
        : {}),
      ...(routing?.headerOverrideState ? { headersState: routing.headerOverrideState } : {}),
      ...(routing?.modelsUrl ? { modelsUrl: routing.modelsUrl } : {}),
      ...(routing?.piCatalogProviderId ? { piCatalogProviderId: routing.piCatalogProviderId } : {}),
    };
  }
  return {
    id: storedCustomProviderId(p.id),
    name: p.name,
    ...(p.auth.method === 'oauth' && p.auth.oauth
      ? { auth: { method: 'oauth' as const, oauth: p.auth.oauth } }
      : p.auth.method === 'none'
        ? { auth: { method: 'none' as const } }
        : {}),
    runtimes,
  };
}

export function appendDiscoveredCustomProviderModels(
  existing: readonly ProviderRuntimeModelConfig[],
  discovered: readonly DiscoveredModel[],
  discoveryUrl?: string,
  options?: { authoritativeOrder?: boolean },
): { models: ProviderRuntimeModelConfig[]; addedIds: string[] } {
  let prior = existing;
  if (discoveryUrl && isOpenRouterModelsUrl(discoveryUrl)) {
    const actual = new Map(discovered.map(model => [model.id, model]));
    const canonicalId = (model: ProviderRuntimeModelConfig) => {
      if (actual.has(model.id) || !model.discoveredMetadata || model.nameExplicit || model.route || model.piApi || !model.id.startsWith('anthropic/')) return model.id;
      const candidate = model.id.slice('anthropic/'.length).replace(/\[1m\]$/, '');
      return actual.has(candidate) ? candidate : model.id;
    };
    const normalized = new Map(existing.filter(model => canonicalId(model) === model.id).map(model => [model.id, model]));
    for (const model of existing) {
      const id = canonicalId(model);
      if (id === model.id) continue;
      const canonical = normalized.get(id);
      normalized.set(id, { ...model, ...canonical, id,
        name: canonical?.nameExplicit ? canonical.name : actual.get(id)?.name ?? model.name });
    }
    prior = [...normalized.values()];
  }
  const authoritativeOrder = options?.authoritativeOrder
    ?? isAuthoritativeOrderRuntime({ models: [...prior] }, undefined, discovered);
  const listed = new Set(discovered.map((model) => model.id));
  const models = mergeDiscoveredRuntimeModels(prior, discovered, false, { authoritativeOrder }).map((model) => {
    if (!listed.has(model.id)) return model;
    const { missingUpstream: _missing, ...rest } = model;
    return !rest.nameExplicit && !rest.route ? { ...rest, listedUpstream: true as const } : rest;
  });
  const known = new Set(existing.map((model) => model.id));
  return {
    models,
    addedIds: models.filter((model) => !known.has(model.id)).map((model) => model.id),
  };
}

export function findWithdrawnCustomProviderModels(
  models: readonly ProviderRuntimeModelConfig[],
  discovered: readonly DiscoveredModel[],
): { withdrawn: ProviderRuntimeModelConfig[]; suspicious: boolean } {
  const current = new Set(discovered.map((model) => model.id));
  const eligible = models.filter((model) => model.listedUpstream === true && !model.nameExplicit && !model.route);
  const withdrawn = eligible.filter((model) => !current.has(model.id));
  const suspicious = withdrawn.length > 0
    && (current.size === 0 || withdrawn.length * 2 >= eligible.length);
  return { withdrawn, suspicious };
}

export async function readCustomProviderKey(
  providerId: string,
  agent: AgentKind,
): Promise<string | null> {
  const value = await window.electronAPI.safeStorageRead(
    customProviderSecretStorageKey(storedCustomProviderId(providerId), agent),
  );
  return value && value.length > 0 ? value : null;
}

export async function fetchCustomProviderModelsForRefresh(
  provider: ProviderView,
  config: CustomProviderConfig,
) {
  if (provider.auth.native || provider.auth.method !== 'apiKey' || !provider.agents.every(agent => {
    const rt = config.runtimes[agent];
    if (!rt?.baseUrl) return false;
    const modelsUrl = rt.modelsUrl ?? rt.baseUrl.replace(/\/+$/, '') + '/models';
    return modelsUrl === 'https://inference.hinoki.security/v1/models'
      || modelsUrl === 'https://api.commandcode.ai/provider/v1/models';
  })) return null;
  const requests = await Promise.all(provider.agents.map(async agent => {
    const rt = config.runtimes[agent]!;
    return {
      agent, baseUrl: rt.baseUrl, authMethod: 'apiKey' as const,
      apiKey: await readCustomProviderKey(provider.id, agent),
      ...(rt.wireProtocol ? { wireProtocol: rt.wireProtocol } : {}),
      modelsUrl: rt.modelsUrl ?? null,
      savedProviderId: provider.id,
    };
  }));
  return Promise.all(requests.map(async request => ({
    agent: request.agent, result: await window.electronAPI.maker.fetchProviderModels(request),
  })));
}

export function customProviderPartialSaveMessage(error: unknown, t: TFunction): string | null {
  return isProviderCredentialsNotWritten(error) ? t('settings.providers.custom.toast.credentialsNotWritten') : null;
}

export async function createCustomProvider(
  config: CustomProviderConfig,
  keys: RuntimeKeys,
  options?: CustomProviderUpdateOptions,
): Promise<CustomProviderUpdateResult> {
  return options === undefined
    ? window.electronAPI.maker.createCustomProvider(config, keys)
    : window.electronAPI.maker.createCustomProvider(config, keys, options);
}

export async function updateCustomProvider(
  config: CustomProviderConfig,
  keys: RuntimeKeys,
  options?: CustomProviderUpdateOptions,
): Promise<CustomProviderUpdateResult> {
  const storedConfig = { ...config, id: storedCustomProviderId(config.id) };
  return options === undefined
    ? window.electronAPI.maker.updateCustomProvider(storedConfig, keys)
    : window.electronAPI.maker.updateCustomProvider(storedConfig, keys, options);
}

export async function deleteCustomProvider(providerId: string, ownerScope?: { dataOwnerId: string | null; ownerGeneration: number }, options?: CustomProviderUpdateOptions): Promise<CustomProviderUpdateResult> {
  const owner = getDataOwnerGeneration();
  const invalidateDefault = prepareAppDefaultProviderDeletion(providerId,
    ownerScope ?? { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
  const result = options !== undefined
    ? await window.electronAPI.maker.deleteCustomProvider(storedCustomProviderId(providerId), ownerScope, options)
    : ownerScope === undefined
      ? await window.electronAPI.maker.deleteCustomProvider(storedCustomProviderId(providerId))
      : await window.electronAPI.maker.deleteCustomProvider(storedCustomProviderId(providerId), ownerScope);
  if (result.ok) invalidateDefault();
  return result;
}
