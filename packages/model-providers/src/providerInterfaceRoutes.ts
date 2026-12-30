import bundled from '../catalog/model-registry.json';
import { PI_MODEL_APIS } from './types.js';
import { applyModelMetadata, mergeModelMetadata } from './modelMetadataLayers.js';
import { stripSnapshotDateSuffix } from './modelGeneration.js';
import { registryModelIdentity } from './registryModelIdentity.js';
import { providerWireProtocolForApi } from './wireProtocol.js';
import type { ModelRegistry, ModelRegistryEntry, ModelRegistryRoute, ModelInterfaceProfile, ModelInterfaceBinding } from './modelAccessBean.js';
import type { AgentKind, ProviderRuntimeModelConfig, ModelInterfaceSnapshot, CatalogModel } from './types.js';

export { providerWireProtocolForApi };

const bundledRegistry = bundled as unknown as ModelRegistry;
const clean = (value: string) => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
};
const keepPiEndpoint = (presetId: string, agent: AgentKind) =>
  (presetId === 'zhipu-glm-cn' || presetId === 'zhipu-glm-global') && agent === 'pi';
export const MODEL_INTERFACE_CAPABILITIES = [
  ...PI_MODEL_APIS.map(api => `api:${api}`), 'kimi-tool-ids-v1', 'chat-image-v1',
] as const;

export function providerBaseUrlForApi(baseUrl: string, api: string): string {
  if (typeof baseUrl === 'string' && !/googleapis|[^\x21-\x7e]|%/i.test(baseUrl)) return baseUrl;
  try {
    const url = new URL(baseUrl);
    if (url.origin !== 'https://generativelanguage.googleapis.com') return baseUrl;
    const path = url.pathname.replace(/\/+$/, '');
    if (!/^\/v1(?:beta)?(?:\/openai)?$/.test(path)) return baseUrl;
    if (api === 'google-generative-ai') url.pathname = path.replace(/\/openai$/, '');
    else if (api === 'openai-completions') url.pathname = `${path.replace(/\/openai$/, '')}/openai`;
    else return baseUrl;
    return url.toString().replace(/\/$/, '');
  } catch { return baseUrl; }
}

export function alignModelApiRoute<T extends ProviderRuntimeModelConfig>(model: T, baseUrl: string, runtimeWire?: string): T {
  const api = model.api ?? model.piApi;
  const wireProtocol = providerWireProtocolForApi(api);
  if (!api || !wireProtocol || model.route?.requestPath) return model;
  const upstream = model.route?.baseUrl ?? baseUrl;
  const target = providerBaseUrlForApi(upstream, api);
  if (target === upstream && (model.route?.wireProtocol ?? runtimeWire) === wireProtocol) return model;
  return { ...model, route: { ...model.route, baseUrl: target, wireProtocol } };
}

function matchesEndpoint(profile: ModelInterfaceProfile, baseUrl: string): boolean {
  const normalized = clean(baseUrl);
  return profile.inputBaseUrls.some(input => clean(input) === normalized) || clean(profile.baseUrl) === normalized;
}

function profileMatches(profile: ModelInterfaceProfile, presetId: string, modelId: string, baseUrl: string, explicitBinding = false): boolean {
  return profile.providerId === presetId && !profile.retired &&
    (explicitBinding || !profile.modelIds || profile.modelIds.includes(modelId)) &&
    matchesEndpoint(profile, baseUrl);
}

export function availableModelInterfaces(
  registry: ModelRegistry | undefined, presetId: string, modelId: string,
  baseUrl: string, agent: AgentKind, capabilities: readonly string[] = MODEL_INTERFACE_CAPABILITIES,
): ModelInterfaceSnapshot[] {
  if (!registry || registry.schemaVersion < 6) return [];
  return resolveModelInterfaces(registry, presetId, modelId, baseUrl, agent, capabilities).choices;
}

function resolveModelInterfaces(
  registry: ModelRegistry, presetId: string, modelId: string, baseUrl: string,
  agent: AgentKind, capabilities: readonly string[],
): { choices: ModelInterfaceSnapshot[]; declared: boolean } {
  let match: { entry: ModelRegistryEntry; route: ModelRegistryRoute } | undefined;
  let declared = false;
  let unavailable = registry.schemaVersion < 6;
  const models = registry.models;
  for (let index = 0; index < models.length; index += 1) {
    if (!(index in models)) continue;
    const entry = models[index];
    const routes = entry.routes;
    for (let position = 0; position < routes.length; position += 1) {
      if (!(position in routes)) continue;
      const route = routes[position];
      if (route.providerId !== presetId || route.modelId !== modelId) continue;
      if (route.interfaces !== undefined) declared = true;
      if (match || entry.status === 'retired') unavailable = true;
      if (unavailable && declared) return { choices: [], declared };
      match = { entry, route };
    }
  }
  if (unavailable) return { choices: [], declared };
  let fallbackMatch: { entry: ModelRegistryEntry; route: ModelRegistryRoute } | undefined;
  if (!match) {
    const undatedModelId = stripSnapshotDateSuffix(modelId);
    if (undatedModelId !== modelId) {
      const predecessorModelId = registryModelIdentity(registry).matchAllowed(
        modelId,
        new Set([undatedModelId]),
      );
      if (predecessorModelId !== undefined) {
        let fallbackInvalid = false;
        for (let index = 0; index < models.length; index += 1) {
          if (!(index in models)) continue;
          const entry = models[index];
          const routes = entry.routes;
          for (let position = 0; position < routes.length; position += 1) {
            if (!(position in routes)) continue;
            const route = routes[position];
            if (route.providerId !== presetId || route.modelId !== predecessorModelId) continue;
            if (fallbackMatch || entry.status === 'retired') {
              fallbackInvalid = true;
              break;
            }
            fallbackMatch = { entry, route };
          }
          if (fallbackInvalid) break;
        }
        if (fallbackInvalid) fallbackMatch = undefined;
      }
    }
  }
  const profiles = registry.interfaceProfiles ?? [];
  const inheritedBindings = fallbackMatch?.route.interfaces?.filter(binding => {
    if (binding.wireModelId !== undefined) return false;
    const profile = profiles.find(p => p.id === binding.profileId);
    return !!profile && profile.providerId === presetId && (!profile.modelIds || profile.modelIds.includes(modelId));
  });
  const useInheritedRoute = !match && !!fallbackMatch && (
    fallbackMatch.route.interfaces === undefined || (inheritedBindings?.length ?? 0) > 0
  );
  const inheritedSnapshotRoute = !match && useInheritedRoute;
  const effectiveMatch = match ?? (useInheritedRoute ? fallbackMatch : undefined);
  const bindings: ModelInterfaceBinding[] = (inheritedSnapshotRoute ? inheritedBindings : effectiveMatch?.route.interfaces) ?? profiles
    .filter(profile => profileMatches(profile, presetId, modelId, baseUrl))
    .map(profile => ({ profileId: profile.id }));
  const order = effectiveMatch?.route.preferredInterfaces?.[agent];
  const candidates = bindings.flatMap(binding => {
    const profile = profiles.find(p => p.id === binding.profileId);
    if (!profile || binding.retired || !profileMatches(profile, presetId, modelId, baseUrl, !inheritedSnapshotRoute && !!effectiveMatch?.route.interfaces) ||
        !PI_MODEL_APIS.some(api => api === profile.api)) return [];
    const required = [`api:${profile.api}`, ...(profile.requires ?? []), ...(binding.requires ?? []),
      ...(binding.compatibility ?? profile.compatibility ?? [])];
    if (required.some(capability => !capabilities.includes(capability))) return [];
    return [{ profileId: profile.id, providerId: presetId, revision: registry.updatedAt,
      api: profile.api as NonNullable<ProviderRuntimeModelConfig['api']>,
      wireModelId: inheritedSnapshotRoute ? modelId : (binding.wireModelId ?? modelId),
      route: { baseUrl: profile.baseUrl, wireProtocol: providerWireProtocolForApi(profile.api)!,
        ...(profile.requestPath ? { requestPath: profile.requestPath } : {}) },
      defaults: mergeModelMetadata(effectiveMatch?.route.defaults, profile.defaults, binding.defaults),
      compatibility: binding.compatibility ?? profile.compatibility ?? [],
      preferred: order ? order.includes(profile.id) : !!profile.defaultFor?.includes(agent),
      ...(effectiveMatch?.entry.nativeApis !== undefined ? { nativeApis: effectiveMatch.entry.nativeApis } : {}),
    }];
  });
  candidates.sort((a,b) => {
    const rank = (p: ModelInterfaceSnapshot) => order?.includes(p.profileId) ? order.indexOf(p.profileId) : p.preferred ? 0 : 10000;
    return rank(a)-rank(b);
  });
  return { choices: candidates, declared: effectiveMatch?.route.interfaces !== undefined };
}

export function providerInterfaceDefaultRoute(presetId: string, agent: AgentKind, baseUrl: string, registry: ModelRegistry = bundledRegistry) {
  const profiles = (registry.interfaceProfiles ?? []).filter(p => p.providerId === presetId &&
    !p.retired && !p.modelIds &&
    matchesEndpoint(p, baseUrl));
  const profile = (keepPiEndpoint(presetId, agent) ? profiles.find(p => clean(p.baseUrl) === clean(baseUrl)) : undefined)
    ?? profiles.find(p => p.defaultFor?.includes(agent));
  const wireProtocol = profile && providerWireProtocolForApi(profile.api);
  return profile && wireProtocol ? { baseUrl: profile.baseUrl, wireProtocol } : undefined;
}

export function declaredModelInterface(presetId: string, modelId: string, registry: ModelRegistry = bundledRegistry) {
  const profiles = (registry.interfaceProfiles ?? []).filter(p => p.providerId === presetId && !p.retired && p.modelIds?.includes(modelId));
  if (profiles.length !== 1 || !PI_MODEL_APIS.some(api => api === profiles[0].api)) return undefined;
  return { api: profiles[0].api as NonNullable<ProviderRuntimeModelConfig['api']>, baseUrl: profiles[0].baseUrl };
}

export function providerInterfaceModelRoute<T extends ProviderRuntimeModelConfig>(
  model: T, agent: AgentKind, presetId: string | undefined, baseUrl: string, managed = false,
  registry: ModelRegistry = bundledRegistry,
): T {
  if (!presetId || model.route?.requestPath) return model;
  const { choices, declared } = resolveModelInterfaces(
    registry, presetId, model.id, baseUrl, agent, MODEL_INTERFACE_CAPABILITIES,
  );
  if (!choices.length) {
    const inScope = registry.interfaceProfiles?.some(p => p.providerId === presetId &&
      matchesEndpoint(p, baseUrl));
    return inScope && (declared || (model.interfaceId && model.interfaceId !== 'auto'))
      ? { ...model, interfaceUnavailable: true, availableInterfaces: [] } : model;
  }
  if (model.route && !choices.some(p => clean(p.route.baseUrl) === clean(model.route!.baseUrl))) return model;
  const automatic = model.interfaceId === 'auto';
  const keepManagedPiApi = managed && agent === 'pi' && !declared;
  const explicitApi = (!managed || keepManagedPiApi) && !automatic && (model.api ?? model.piApi ??
    (model.route?.wireProtocol === 'openai-chat' ? 'openai-completions' : model.route?.wireProtocol));
  const legacyDefault = explicitApi && (registry.interfaceProfiles ?? []).some(p =>
    p.legacyApis?.includes(explicitApi) && profileMatches(p, presetId, model.id, baseUrl))
    ? choices.find(p => p.preferred) : undefined;
  const endpointDefault = keepPiEndpoint(presetId, agent)
    ? choices.find(p => clean(p.route.baseUrl) === clean(baseUrl)) : undefined;
  const selected = model.interfaceId && !automatic ? choices.find(p => p.profileId === model.interfaceId)
    : explicitApi ? legacyDefault ?? choices.find(p => p.api === explicitApi)
    : endpointDefault ?? choices.find(p => p.preferred) ?? (declared ? choices[0] : undefined);
  if (model.interfaceId && !automatic && !selected) return { ...model, interfaceUnavailable: true, availableInterfaces: choices };
  if (!selected) return model;
  return { ...model, ...(managed ? { interfaceId: selected.preferred ? 'auto' : selected.profileId } : {}), api: selected.api, ...(agent === 'pi' ? { piApi: selected.api } : {}),
    route: selected.route, selectedInterface: selected, availableInterfaces: choices,
  };
}

export function hasDeclaredProviderInterface(model: ProviderRuntimeModelConfig, agent: AgentKind, presetId: string | undefined, baseUrl: string, registry: ModelRegistry = bundledRegistry): boolean {
  const declarations = registry.schemaVersion < 6 ? bundledRegistry : registry;
  return !!presetId && availableModelInterfaces(declarations, presetId, model.id, baseUrl, agent)
    .some(p => p.api === model.api && clean(p.route.baseUrl) === clean(model.route?.baseUrl ?? baseUrl));
}

export function modelWithInterface(model: CatalogModel, selected?: ModelInterfaceSnapshot): CatalogModel {
  if (!selected) return model;
  const defaults = selected.defaults;
  const metadata = model.reasoningOverride ? {
    ...defaults,
    efforts: defaults.supportsReasoning === false ? [] : model.efforts,
    defaultEffort: model.defaultEffort,
    supportsReasoning: defaults.supportsReasoning !== false && model.supportsReasoning,
  } : defaults;
  const resolved = applyModelMetadata(model, metadata);
  if (model.reasoningOverride) resolved.displayEfforts = resolved.efforts;
  return { ...resolved, interfaceUnavailable: false, api: selected.api, piApi: selected.api,
    route: selected.route, selectedInterface: selected };
}
