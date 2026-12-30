import { copilotModelsUrl, isOpenRouterChatImageModel, openAiSpecializedModelDefaults } from './modelDiscovery.js';
import { isImplicitEmbeddingModel } from './classification.js';
import { isLegacyMiniMaxPlanSeed, isMiniMaxPlanDeepSeekFlash, miniMaxPlanModelMetadata, stripLegacyMiniMaxPlanMetadata } from './miniMaxPlanModelMetadata.js';
import {
  compareModelGenerations,
  generationCapabilities,
  isPrecedingModelGeneration,
  parseModelGeneration,
  previousModelGenerations,
  type ModelSnapshotDate,
} from './modelGeneration.js';
import { alignModelApiRoute, availableModelInterfaces, providerInterfaceModelRoute, hasDeclaredProviderInterface, providerBaseUrlForApi } from './providerInterfaceRoutes.js';
import { bundledModelIdentity, registryModelIdentity, type CatalogModelIdentity } from './registryModelIdentity.js';
import { defaultWireProtocol, providerWireProtocolForApi } from './wireProtocol.js';
import { nativeModelAgents } from './modelProtocol.js';
import { isMimoTokenPlanProvider } from './mimoPresentation.js';
import { resolveCatalogModelNativeApi, resolveModelNativeApi } from './modelRegistry.js';
import { providerEndpointBindings, bindProviderEndpoint, bindProviderPresetRuntime, canonicalProviderEndpoint } from './providerEndpointTemplate.js';
import { PI_MODEL_APIS, isProviderVideoApi } from "./types.js";
import { providerModelRecord, providerModelGenerationRecord, providerPresetModelRecord, providerModelMetadata } from "./providerModelCatalog.js";
import { BUNDLED_CATALOG, BUILTIN_PROVIDERS } from './builtin.js';
import { providerMediaField } from "./providerMediaModels.js";
import {
  expandedRegistryEntries,
  resolveModelMetadata,
  applyModelMetadata,
  mergeModelMetadata,
  mergeModelMetadataLayer,
  pickModelMetadata,
  catalogModelMetadata,
  runtimeUserModelMetadata,
  findBaseModel,
  type ModelMetadata,
} from "./modelMetadataLayers.js";
import {
  piNativeCatalogModelDefaults,
  piNativeCatalogRouteMatches,
} from "./piNativeCatalog.js";

import type {
  AgentKind,
  CatalogModel,
  CustomProviderConfig,
  Effort,
  Provider,
  ProviderRuntimeModelConfig,
  ProviderWireProtocol,
  RoutingDescriptor,
} from "./types.js";
import type { ModelRegistry } from "./modelAccessBean.js";
import { isLoopbackProviderUrl } from "./provider-url.js";
import {
  clampEffortToSupported,
  modelDefaultEffort,
  defaultEffortForCapabilities,
} from "./effortResolution.js";

export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 500_000;

export const LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID = "custom:xai";
export const XAI_API_CUSTOM_PROVIDER_ID = "xai-api";

export function runtimeCustomProviderId(providerId: string): string {
  return providerId === "xai"
    ? LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID
    : providerId;
}

export function storedCustomProviderId(providerId: string): string {
  return providerId === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID
    ? "xai"
    : providerId;
}

function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function isOfficialXaiApiUpstream(upstream: string | undefined): boolean {
  try {
    const url = new URL(upstream ?? "");
    return (
      url.protocol === "https:" &&
      url.hostname === "api.x.ai" &&
      (url.pathname === "/v1" || url.pathname === "/v1/")
    );
  } catch {
    return false;
  }
}

export function projectXaiApiImageModels(
  providers: readonly Provider[],
): readonly Provider[] {
  const xaiSource = providers.find((provider) => provider.id === "xai");
  if (
    !xaiSource?.imageModels?.length ||
    !providers.some((provider) => provider.id === XAI_API_CUSTOM_PROVIDER_ID)
  ) {
    return providers;
  }
  const sourceImageModels = xaiSource.imageModels;
  let changed = false;
  const projected = providers.map((provider) => {
    if (
      provider.id !== XAI_API_CUSTOM_PROVIDER_ID ||
      provider.source !== "user" ||
      provider.auth.method !== "apiKey" ||
      provider.imageModels?.length ||
      !Object.values(provider.routing).some((routing) =>
        isOfficialXaiApiUpstream(routing?.upstream),
      )
    ) {
      return provider;
    }
    changed = true;
    return { ...provider, imageModels: [...sourceImageModels] };
  });
  return changed ? projected : providers;
}

export function xaiApiOfficialRuntimeAgents(
  provider: Provider | undefined,
): readonly AgentKind[] {
  if (!provider) return [];
  return AGENT_ORDER.filter((agent) =>
    isOfficialXaiApiUpstream(provider.routing[agent]?.upstream),
  );
}

interface RegistryEffortMetadata {
  efforts: Effort[];
  defaultEffort: Effort | null;
}

function toRegistryEffortMetadata(
  entry: {
    efforts?: readonly Effort[];
    defaultEffort?: Effort | null;
    perAgent?: Partial<
      Record<
        string,
        { efforts?: readonly Effort[]; defaultEffort?: Effort | null }
      >
    >;
  },
  agent: AgentKind,
): RegistryEffortMetadata | undefined {
  const perAgent = entry.perAgent?.[agent];
  const efforts = perAgent?.efforts ?? entry.efforts;
  if (!efforts) return undefined;
  const declaredDefault = modelDefaultEffort(entry);
  const defaultEffort =
    efforts.length === 0 || declaredDefault === null
      ? null
      : declaredDefault !== undefined
        ? (clampEffortToSupported(declaredDefault, efforts) as Effort)
        : defaultEffortForCapabilities(efforts);
  return { efforts: [...efforts], defaultEffort };
}

function consensusRegistryEffortMetadata(
  entries: readonly ModelRegistry["models"][number][],
  agent: AgentKind,
): RegistryEffortMetadata | undefined {
  const uniqueEntries = [
    ...new Map(entries.map((entry) => [entry.id, entry])).values(),
  ];
  const metadata = uniqueEntries.map((entry) =>
    toRegistryEffortMetadata(entry, agent),
  );
  const first = metadata[0];
  if (
    !first ||
    metadata.some(
      (value) =>
        !value ||
        value.defaultEffort !== first.defaultEffort ||
        value.efforts.length !== first.efforts.length ||
        value.efforts.some((effort, index) => effort !== first.efforts[index]),
    )
  ) {
    return undefined;
  }
  return first;
}

function registryEffortMetadata(
  registry: ModelRegistry | null | undefined,
  modelId: string,
  agent: AgentKind,
): RegistryEffortMetadata | undefined {
  if (agent === "pi" || !registry) return undefined;

  const exactMatches = expandedRegistryEntries(registry).filter((entry) =>
    entry.routes.some(
      (route) =>
        route.agents.includes(agent) &&
        (entry.id === modelId || route.modelId === modelId),
    ),
  );
  if (exactMatches.length > 0) {
    return consensusRegistryEffortMetadata(exactMatches, agent);
  }

  const stripped = new Set<string>();
  for (const prefix of ["openai/", "xd/", "chatgpt/"]) {
    if (modelId.startsWith(prefix)) stripped.add(modelId.slice(prefix.length));
  }
  if (stripped.size === 0) return undefined;
  const fallbackMatches = expandedRegistryEntries(registry).filter((entry) =>
    entry.routes.some(
      (route) =>
        route.agents.includes(agent) &&
        (stripped.has(entry.id) || stripped.has(route.modelId)),
    ),
  );
  return consensusRegistryEffortMetadata(fallbackMatches, agent);
}

function registrySupportsFastMode(
  registry: ModelRegistry | null | undefined,
  modelId: string,
  agent: AgentKind,
): boolean {
  if (agent !== "codex" || !registry) return false;

  const matches = expandedRegistryEntries(registry).filter((entry) =>
    entry.routes.some(
      (route) => route.agents.includes(agent) && route.modelId === modelId,
    ),
  );
  return (
    matches.length > 0 &&
    matches.every(
      (entry) =>
        (entry.perAgent?.[agent]?.supportsFastMode ??
          entry.supportsFastMode) === true,
    )
  );
}

const AGENT_ORDER: readonly AgentKind[] = ["claude-code", "codex", "pi"];

function toCatalogModel(
  m: ProviderRuntimeModelConfig,
  providerId: string,
  agent: AgentKind,
  modelRegistry: ModelRegistry | null | undefined,
  providerDefaults?: ModelMetadata,
  metadataProviderId = providerId,
  generationDefaults?: ModelMetadata,
  liveMetadata?: ModelMetadata,
  interfaceDefaults?: ModelMetadata,
  upstream?: string,
): CatalogModel {
  const mergedDiscovery = liveMetadata
    ? mergeModelMetadata(m.discoveredMetadata, liveMetadata) : m.discoveredMetadata;
  const imageOutputFallback = isOpenRouterChatImageModel(upstream, providerDefaults)
    ? providerDefaults?.modalities?.output : undefined;
  const discoveredMetadata = imageOutputFallback &&
    (mergedDiscovery?.mode === undefined || mergedDiscovery.mode === 'image_generation') &&
    mergedDiscovery?.modalities?.output.length === 1 && mergedDiscovery.modalities.output[0] === 'text'
    ? { ...mergedDiscovery, modalities: { ...mergedDiscovery.modalities, output: [...imageOutputFallback] } }
    : mergedDiscovery;
  const efforts: Effort[] =
    m.reasoning === true
      ? [...(m.reasoningEfforts ?? [])]
      : [];
  const registryEfforts =
    m.reasoning !== undefined || (modelRegistry?.schemaVersion ?? 0) >= 4
      ? undefined
      : registryEffortMetadata(modelRegistry, m.id, agent);
  const supportsFastMode =
    (modelRegistry?.schemaVersion ?? 0) < 4 &&
    registrySupportsFastMode(modelRegistry, m.id, agent);
  const effectiveEfforts = registryEfforts?.efforts ?? efforts;
  const defaultEffort =
    registryEfforts !== undefined
      ? registryEfforts.defaultEffort
      : m.reasoning === true &&
          m.reasoningDefaultEffort &&
          effectiveEfforts.includes(m.reasoningDefaultEffort)
        ? m.reasoningDefaultEffort
        : defaultEffortForCapabilities(effectiveEfforts);
  const model: CatalogModel = {
    userModelConfig: { ...m },
    id: m.id,
    discoveredMetadata,
    ...(m.discoveredSource ? { discoveredSource: m.discoveredSource } : {}),
    ...(m.opaqueModelId ? { opaqueModelId: true as const } : {}),
    ...(m.discoveredCost ? { cost: m.discoveredCost } : {}),
    nameExplicit: m.nameExplicit,
    name: m.name,
    ...(agent === "pi" && m.piApi ? { piApi: m.piApi } : {}),
    ...(m.route ? { route: { ...m.route } } : {}),
    contextWindow: m.contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW,
    ...(m.contextWindow !== undefined ? { contextWindowVerified: true } : {}),
    ...(m.contextWindow !== undefined ? { contextWindowExplicit: true } : {}),
    efforts: effectiveEfforts,
    defaultEffort,
    group: `custom:${providerId}`,
    defaultEnabled: m.defaultEnabled ?? true,
    ...(m.supportsImageInput === true ? { supportsImageInput: true } : {}),
    ...(m.thinkingToggle === true ? { thinkingToggle: true } : {}),
    ...(supportsFastMode ? { supportsFastMode: true } : {}),
  };
  const user = runtimeUserModelMetadata(m);
  const resolved =
    (modelRegistry?.schemaVersion ?? 0) >= 4 ||
    m.discoveredMetadata || liveMetadata || m.selectedInterface || interfaceDefaults ||
    providerDefaults || (generationDefaults && Object.keys(generationDefaults).length > 0)
      ? resolveModelMetadata(
          modelRegistry ?? undefined,
          metadataProviderId,
          m.id,
          discoveredMetadata,
          pickModelMetadata(user),
          agent,
          providerDefaults,
          undefined,
          generationDefaults,
          interfaceDefaults,
        )
      : pickModelMetadata(user);
  const effortsDeclared =
    agent === "pi" ||
    m.reasoning !== undefined ||
    registryEfforts !== undefined ||
    resolved.efforts !== undefined;
  const projected = applyModelMetadata(model, resolved);
  if (isImplicitEmbeddingModel(projected)) projected.mode = 'embedding';
  return effortsDeclared ? projected : { ...projected, effortsUnknown: true };
}

export { defaultWireProtocol };

function toRouting(
  agent: AgentKind,
  baseUrl: string,
  requestPath: string | undefined,
  headers: Record<string, string> | undefined,
  headersState: "configured" | "unknown" | undefined,
  strategy: "api-key-header" | "oauth-token" | "oauth-passthrough" | "provider-oauth-header" | "none",
  modelsUrl?: string,
  wireProtocol?: ProviderWireProtocol,
  piCatalogProviderId?: string,
  supportsImageGeneration?: boolean,
): RoutingDescriptor {
  const r: RoutingDescriptor = {
    upstream: baseUrl,
    authStrategy: strategy,
    ...(agent === "codex" && strategy !== "oauth-passthrough" &&
    (wireProtocol ?? defaultWireProtocol(agent)) === "openai-responses"
      ? { supportsResponsesCustomTools: false }
      : {}),
    ...(agent === "codex" && supportsImageGeneration === true
      ? { supportsImageGeneration: true }
      : {}),
    ...(strategy === "none" &&
    (!isLoopbackProviderUrl(baseUrl) ||
      (modelsUrl !== undefined && !isLoopbackProviderUrl(modelsUrl)))
      ? { disabled: true }
      : {}),
    ...(requestPath ? { requestPath } : {}),
    ...(wireProtocol &&
    (agent === "pi" || wireProtocol !== defaultWireProtocol(agent))
      ? { wireProtocol }
      : {}),
  };
  if (headers && Object.keys(headers).length > 0) {
    r.headerOverride = { ...headers };
    r.headerOverrideState = "configured";
  } else if (headersState === "unknown") {
    r.headerOverrideState = "unknown";
  }
  if (modelsUrl) r.modelsUrl = modelsUrl;
  if (piCatalogProviderId) r.piCatalogProviderId = piCatalogProviderId;
  return r;
}

function bareModelLimits(registry: ModelRegistry | undefined, model: ProviderRuntimeModelConfig): ModelMetadata | undefined {
  const { id } = model;
  if (!registry?.baseModels || model.opaqueModelId || model.selectedInterface || id.includes('/')) return;
  const suffix = `/${id}`;
  const matches = registry.baseModels.filter(base => base.id.endsWith(suffix));
  if (matches.length !== 1 || findBaseModel(registry, id)) return;
  const [base] = matches;
  let referenced = false;
  for (const entry of registry.models) {
    if (!entry.modelRef || entry.status === 'retired' || !entry.routes.some(route => route.modelId === id)) continue;
    if (entry.modelRef !== base.id) return;
    referenced = true;
  }
  if (!referenced) return;
  const { contextWindow, maxOutputTokens, efforts, defaultEffort } = base.defaults;
  return { contextWindow, maxOutputTokens, efforts, defaultEffort };
}

type PublicGenerationLayer = { version: number[]; snapshot?: ModelSnapshotDate; metadata: ModelMetadata };

const publicGenerationLayerCache = new WeakMap<
  ModelRegistry,
  WeakMap<
    CatalogModelIdentity,
    {
      baseModels: ModelRegistry['baseModels'];
      baseCount: number;
      models: ModelRegistry['models'];
      modelCount: number;
      updatedAt: string;
      layers: Map<string, PublicGenerationLayer[]>;
    }
  >
>();

function publicGenerationLayersFor(
  source: ModelRegistry,
  identity: CatalogModelIdentity,
): Map<string, PublicGenerationLayer[]> {
  let byIdentity = publicGenerationLayerCache.get(source);
  const cached = byIdentity?.get(identity);
  const baseCount = source.baseModels?.length ?? 0;
  const modelCount = source.models.length;
  if (
    cached
    && cached.baseModels === source.baseModels
    && cached.baseCount === baseCount
    && cached.models === source.models
    && cached.modelCount === modelCount
    && cached.updatedAt === source.updatedAt
  ) {
    return cached.layers;
  }
  const layers = new Map<string, PublicGenerationLayer[]>();
  for (const base of source.baseModels ?? []) {
    const protocol = resolveCatalogModelNativeApi(source, base.id);
    const metadata = generationCapabilities(base.defaults);
    for (const id of [base.id, ...base.aliases]) {
      const generation = parseModelGeneration(id, undefined, identity);
      if (!generation) continue;
      const key = JSON.stringify([protocol, generation.family]);
      const bucket = layers.get(key) ?? [];
      bucket.push({
        version: generation.version,
        ...(generation.snapshot ? { snapshot: generation.snapshot } : {}),
        metadata,
      });
      layers.set(key, bucket);
    }
  }
  if (!byIdentity) {
    byIdentity = new WeakMap();
    publicGenerationLayerCache.set(source, byIdentity);
  }
  byIdentity.set(identity, {
    baseModels: source.baseModels,
    baseCount,
    models: source.models,
    modelCount,
    updatedAt: source.updatedAt,
    layers,
  });
  return layers;
}

export interface BuildUserProviderOptions {
  modelRegistry?: ModelRegistry | null;
  presets?: readonly import("./types.js").ProviderPreset[];
  publishedPresets?: readonly import("./types.js").ProviderPreset[];
  getDiscoveredModelMetadata?: (
    agent: AgentKind,
    model: ProviderRuntimeModelConfig,
    routing: RoutingDescriptor,
  ) => (ModelMetadata & Pick<CatalogModel, 'supportsUltrafastMode'>) | undefined;
}

export function buildUserProvider(
  config: CustomProviderConfig,
  options: BuildUserProviderOptions = {},
): Provider {
  const runtimeProviderId = runtimeCustomProviderId(config.id);
  const oauth = config.auth?.method === "oauth" ? config.auth.oauth : undefined;
  const nativeCodex = config.auth?.method === "oauth" && config.auth.native === "codex";
  const native = config.auth?.method === "oauth" ? config.auth.native : undefined;
  const isOAuth = oauth !== undefined || !!native;
  const noAuth = config.auth?.method === "none";
  const strategy = nativeCodex ? "oauth-passthrough" : native ? "provider-oauth-header" : isOAuth ? "oauth-token" : noAuth ? "none" : "api-key-header";
  const routing: Partial<Record<AgentKind, RoutingDescriptor>> = {};
  const models: Partial<Record<AgentKind, CatalogModel[]>> = {};
  const agents: AgentKind[] = [];
  for (const agent of AGENT_ORDER) {
    const rt = config.runtimes[agent];
    if (!rt) continue;
    agents.push(agent);
    const preset = options.presets?.find(
      (preset) => preset.id === rt.catalogPresetId,
    );
    const presetRuntimeSource = preset?.runtimes[agent];
    const publishedPlanPreset = rt.catalogPresetId === 'minimax-cn'
      ? options.publishedPresets?.find(item => item.id === rt.catalogPresetId)
      : undefined;
    const publishedPlanAgents: AgentKind[] =
      agent === 'claude-code' && !publishedPlanPreset?.runtimes[agent] ? ['codex', 'pi'] : [agent];
    const presetBindings = presetRuntimeSource
      ? providerEndpointBindings(presetRuntimeSource.baseUrl, rt.baseUrl) : null;
    const presetRuntime = presetRuntimeSource && presetBindings
      ? bindProviderPresetRuntime(presetRuntimeSource, rt.baseUrl) : presetRuntimeSource;
    const resolvedBaseUrl = presetBindings && presetRuntimeSource
      ? bindProviderEndpoint(presetRuntimeSource.baseUrl, presetBindings, rt.baseUrl)
      : rt.baseUrl;
    routing[agent] = toRouting(
      agent,
      resolvedBaseUrl,
      rt.requestPath,
      rt.headers,
      rt.headersState,
      strategy,
      presetRuntime?.modelsUrl ?? rt.modelsUrl,
      rt.wireProtocol,
      rt.piCatalogProviderId,
      rt.supportsImageGeneration,
    );
    if (rt.catalogPresetId) routing[agent]!.catalogPresetId = rt.catalogPresetId;
    if (rt.imageApi === "openai-images") routing[agent]!.imageApi = rt.imageApi;
    if (isProviderVideoApi(rt.videoApi)) routing[agent]!.videoApi = rt.videoApi;
    const followsPreset =
      presetRuntime &&
      withoutTrailingSlashes(resolvedBaseUrl) ===
        withoutTrailingSlashes(presetRuntime.baseUrl) &&
      (rt.wireProtocol ?? defaultWireProtocol(agent)) ===
        (presetRuntime.wireProtocol ?? defaultWireProtocol(agent)) &&
      (rt.requestPath ?? "") === (presetRuntime.requestPath ?? "");
    if (followsPreset && preset && rt.models.every(model => !model.route?.baseUrl ||
        withoutTrailingSlashes(model.route.baseUrl) === withoutTrailingSlashes(resolvedBaseUrl))) {
      routing[agent]!.usagePresetId = preset.id;
    } else if (rt.models.length > 0 && rt.models.every((model) =>
      model.discoveredSource?.kind === 'magpie' &&
      (!model.route?.baseUrl ||
        withoutTrailingSlashes(model.route.baseUrl) === withoutTrailingSlashes(resolvedBaseUrl)))) {
      routing[agent]!.usagePresetId = 'magpie';
    }
    const discoverCopilotRoute = rt.catalogPresetId === 'github-copilot' && !rt.requestPath
      && !!copilotModelsUrl(resolvedBaseUrl);
    const presetApis = new Set<ProviderRuntimeModelConfig['api']>(followsPreset ? presetRuntime.models.map(model => model.api ?? model.piApi) : []);
    const presetApi = presetApis.size === 1 ? [...presetApis][0] : undefined;
    const interfaceRegistry = options.modelRegistry ?? BUNDLED_CATALOG.modelRegistry;
    const modelIdentity = interfaceRegistry ? registryModelIdentity(interfaceRegistry) : bundledModelIdentity();
    const openCodeInferenceBase = preset?.id === 'opencode' ? 'https://opencode.ai/inference/openai/v1'
      : preset?.id === 'opencode-go' ? 'https://opencode.ai/inference/go/openai/v1' : undefined;
    const bundledOpenCodeRuntime = openCodeInferenceBase
      ? BUNDLED_CATALOG.presets?.find(item => item.id === preset?.id)?.runtimes[agent]
      : undefined;
    const followsBundledOpenCode = bundledOpenCodeRuntime &&
      withoutTrailingSlashes(resolvedBaseUrl) === withoutTrailingSlashes(bundledOpenCodeRuntime.baseUrl) &&
      (rt.wireProtocol ?? defaultWireProtocol(agent)) === (bundledOpenCodeRuntime.wireProtocol ?? defaultWireProtocol(agent));
    const registrySources = (
      options.modelRegistry && options.modelRegistry !== BUNDLED_CATALOG.modelRegistry
        ? [BUNDLED_CATALOG.modelRegistry, options.modelRegistry]
        : [BUNDLED_CATALOG.modelRegistry]
    ).filter((source): source is ModelRegistry => source != null);
    const followsCodingPlanRoute = (model: ProviderRuntimeModelConfig) =>
      (!model.api || model.api === 'anthropic-messages') &&
      (!model.route || (model.route.wireProtocol === 'anthropic-messages' && !model.route.requestPath &&
        withoutTrailingSlashes(model.route.baseUrl) === withoutTrailingSlashes(resolvedBaseUrl)));
    const codingPlanModels = followsPreset && agent === 'claude-code' && !rt.requestPath &&
      (preset?.id === 'zhipu-coding-plan-cn' || preset?.id === 'zai-coding-plan-global')
      ? presetRuntime.models.filter(model => model.id.endsWith('[1m]') && followsCodingPlanRoute(model))
          .map(model => model.id.slice(0, -4))
      : [];
    const presetGenerationModels = followsPreset ? [...new Set(rt.models.flatMap(model =>
      previousModelGenerations(model.id, presetRuntime.models, candidate => candidate.id, modelIdentity),
    ))] : [];
    const generationModels = [...presetGenerationModels, ...rt.models];
    const resolvedModels = generationModels.map((storedModel) => {
      const interfaceDefault = (options.modelRegistry?.schemaVersion ?? 0) < 6 && followsPreset && !storedModel.api && !storedModel.piApi && !storedModel.route
        ? presetRuntime.models.find(model => model.id === storedModel.id) : undefined;
      const configuredModel = interfaceDefault ? { ...storedModel,
        ...(interfaceDefault.api ? { api: interfaceDefault.api } : {}),
        ...(agent === 'pi' && interfaceDefault.piApi ? { piApi: interfaceDefault.piApi } : {}),
        ...(interfaceDefault.route ? { route: { ...interfaceDefault.route } } : {}),
      } : storedModel;
      const boundConfiguredModel = configuredModel.route
        ? { ...configuredModel, route: {
          ...configuredModel.route,
          baseUrl: canonicalProviderEndpoint(presetRuntimeSource?.baseUrl ?? '', configuredModel.route.baseUrl)
            ?? configuredModel.route.baseUrl,
        } }
        : configuredModel;
      const interfaceModel = rt.requestPath ? boundConfiguredModel : providerInterfaceModelRoute(
        boundConfiguredModel, agent, rt.catalogPresetId, resolvedBaseUrl, false, interfaceRegistry,
      );
      const bundledModel = followsPreset && followsBundledOpenCode && !rt.requestPath &&
        !interfaceModel.api && !interfaceModel.piApi && !interfaceModel.route && !interfaceModel.interfaceUnavailable &&
        (!storedModel.interfaceId || storedModel.interfaceId === 'auto')
        ? bundledOpenCodeRuntime.models.find(model => model.id === storedModel.id && model.route?.baseUrl === openCodeInferenceBase)
        : undefined;
      let routedModel = interfaceModel;
      if (bundledModel) {
        const registryRoutes = interfaceRegistry?.models.flatMap(entry => entry.routes
          .filter(route => route.providerId === rt.catalogPresetId && route.modelId === storedModel.id)
          .map(route => ({ route, retired: entry.status === 'retired' }))) ?? [];
        const registryControlsRoute = registryRoutes.length > 1 || registryRoutes.some(({ route, retired }) =>
          retired || route.interfaces !== undefined || (agent !== 'pi' && !route.agents.includes(agent)),
        ) || interfaceRegistry?.interfaceProfiles?.some(profile => profile.providerId === rt.catalogPresetId &&
          (profile.modelIds?.includes(storedModel.id) || (profile.retired && !profile.modelIds &&
            [...profile.inputBaseUrls, profile.baseUrl].some(url =>
              withoutTrailingSlashes(url) === withoutTrailingSlashes(resolvedBaseUrl),
            ))));
        routedModel = registryControlsRoute
          ? { ...interfaceModel, interfaceUnavailable: true }
          : { ...interfaceModel, api: bundledModel.api, route: bundledModel.route };
      }
      const m = rt.requestPath ? routedModel : alignModelApiRoute(
        routedModel, resolvedBaseUrl, rt.wireProtocol ?? defaultWireProtocol(agent),
      );
      const presetModel = followsPreset
        ? presetRuntime.models.find((model) => model.id === m.id) ?? bundledModel
        : undefined;
      const sameRoute =
        m.route?.baseUrl === presetModel?.route?.baseUrl &&
        m.route?.wireProtocol === presetModel?.route?.wireProtocol &&
        m.route?.requestPath === presetModel?.route?.requestPath;
      const automaticPresetWindow =
        presetModel?.contextWindow !== undefined && !presetModel.route && !rt.requestPath &&
        !storedModel.route && !storedModel.api && !storedModel.piApi &&
        (!storedModel.interfaceId || storedModel.interfaceId === 'auto') &&
        m.selectedInterface && m.selectedInterface !== boundConfiguredModel.selectedInterface &&
        m.selectedInterface.providerId === preset?.id
          ? { contextWindow: presetModel.contextWindow }
          : undefined;
      const presetDefaults =
        presetModel && sameRoute
          ? mergeModelMetadata(presetModel.discoveredMetadata, pickModelMetadata({
              ...presetModel,
              efforts:
                presetModel.reasoning === false
                  ? []
                  : presetModel.reasoningEfforts,
              defaultEffort: presetModel.reasoningDefaultEffort,
            }))
          : automaticPresetWindow;
      const catalogDefaults =
        agent === "pi" && rt.piCatalogProviderId && !m.route &&
        piNativeCatalogRouteMatches(rt.piCatalogProviderId, resolvedBaseUrl, rt.wireProtocol)
          ? piNativeCatalogModelDefaults(rt.piCatalogProviderId, m.id)
          : undefined;
      const wire = m.route?.wireProtocol ?? rt.wireProtocol ?? defaultWireProtocol(agent);
      const automaticApi = !m.api && !m.piApi && !m.route;
      const presetModelApi = presetModel?.api ?? presetModel?.piApi;
      const presetFallbackApi = automaticApi
        ? (sameRoute && !m.interfaceUnavailable ? presetModelApi : undefined) ?? presetApi
        : undefined;
      const imported = !(m.route?.requestPath ?? rt.requestPath)
        ? providerModelRecord(m.id, m.route?.baseUrl ?? resolvedBaseUrl,
            m.api ?? (agent === 'pi' ? m.piApi ?? presetFallbackApi ?? wire : presetFallbackApi ?? wire),
            automaticApi)
          ?? (hasDeclaredProviderInterface(m, agent, rt.catalogPresetId, resolvedBaseUrl, options.modelRegistry ?? BUNDLED_CATALOG.modelRegistry)
            ? providerPresetModelRecord(rt.catalogPresetId, m.id, undefined, m.route?.baseUrl ?? resolvedBaseUrl) : undefined)
          ?? (sameRoute && presetModelApi && (m.api === presetModelApi || (automaticApi && !m.interfaceUnavailable))
            ? providerPresetModelRecord(preset?.id, m.id, presetModelApi, m.route?.baseUrl ?? resolvedBaseUrl) : undefined)
          ?? providerModelGenerationRecord(
            m.id,
            m.route?.baseUrl ?? resolvedBaseUrl,
            m.api ?? m.piApi ?? presetFallbackApi ?? wire,
            followsPreset ? preset?.id : undefined,
            modelIdentity,
          )
        : undefined;
      const keepExistingApi = imported?.inheritedFrom && registrySources.some(source => findBaseModel(source, m.id));
      const discoveredApi = m.discoveredMetadata?.nativeApi;
      const copilotApi = discoverCopilotRoute && !m.api && !m.piApi && !m.route
        && !presetModel && (!imported || imported.inheritedFrom)
        && (discoveredApi === 'openai-responses' || discoveredApi === 'openai-completions' || discoveredApi === 'anthropic-messages')
        ? discoveredApi : undefined;
      const importedApi = copilotApi ?? (imported && !keepExistingApi &&
        PI_MODEL_APIS.some(api => api === imported.execution.pi.api)
          ? imported.execution.pi.api as NonNullable<ProviderRuntimeModelConfig['piApi']>
          : !m.route && presetApi ? presetApi
          : wire === 'google-generative-ai' ? 'google-generative-ai' : undefined);
      const protocol = m.api ?? m.piApi ?? importedApi ?? (wire === 'openai-chat' ? 'openai-completions' : wire);
      const automaticInterface = storedModel.interfaceId === 'auto' ||
        (!storedModel.interfaceId && !storedModel.api && !storedModel.piApi && !storedModel.route);
      const automaticProfile = agent !== 'pi' && followsPreset && presetModel && sameRoute && automaticInterface &&
        !m.opaqueModelId && !m.interfaceUnavailable && !m.route?.requestPath && m.selectedInterface?.preferred &&
        m.selectedInterface.defaults.supportsReasoning !== false
        ? m.selectedInterface.profileId : undefined;
      return { storedModel, m, sameRoute, presetDefaults, catalogDefaults, wire, imported, importedApi, protocol, automaticProfile };
    });
    type ResolvedModel = typeof resolvedModels[number];
    type GenerationLayer = { version: number[]; snapshot?: ModelSnapshotDate; model?: ResolvedModel; metadata?: ModelMetadata };
    const groups = new Map<string, { family: string; shared: GenerationLayer[]; local: GenerationLayer[] }>();
    for (const model of resolvedModels) {
      const generation = parseModelGeneration(model.m.id, undefined, modelIdentity);
      if (!generation) continue;
      const { m, protocol } = model;
      const endpoint = withoutTrailingSlashes(m.route?.baseUrl ?? resolvedBaseUrl);
      const key = JSON.stringify([protocol, generation.family, endpoint, m.route?.requestPath ?? rt.requestPath]);
      let group = groups.get(key);
      if (!group) {
        const familyKey = JSON.stringify([protocol, generation.family]);
        const shared: GenerationLayer[] = [];
        for (const source of registrySources) {
          const hit = publicGenerationLayersFor(source, modelIdentity).get(familyKey);
          if (hit) shared.push(...hit);
        }
        group = { family: generation.family, shared, local: [] };
        groups.set(key, group);
      }
      group.local.push({
        version: generation.version,
        ...(generation.snapshot ? { snapshot: generation.snapshot } : {}),
        model,
      });
    }
    const readGenerationLayer = ({ m: model, protocol }: ResolvedModel) => {
      const row = providerModelRecord(model.id, model.route?.baseUrl ?? resolvedBaseUrl, protocol);
      const followsConnectionRoute = !model.api && !model.piApi && !model.route;
      return generationCapabilities(mergeModelMetadata(
        ...registrySources.map(source => followsConnectionRoute || resolveCatalogModelNativeApi(source, model.id) === protocol
          ? findBaseModel(source, model.id)?.defaults : undefined),
        row ? providerModelMetadata(row) : undefined,
        model.discoveredMetadata,
        runtimeUserModelMetadata(model),
      ));
    };
    const priorGenerations = new Map<ResolvedModel, {
      family: string; version: number[]; snapshot?: ModelSnapshotDate; layers: GenerationLayer[]; defaults: ModelMetadata;
    }>();
    for (const { family, shared, local } of groups.values()) {
      const layers = [...shared, ...local].sort((a, b) => compareModelGenerations(a, b));
      const lastModelLayer = layers.findLast(layer => layer.model)!;
      let end = 0;
      let precedingLayers: GenerationLayer[] | undefined;
      let defaults: ModelMetadata | undefined;
      layers.forEach((layer, index) => {
        if (index === 0 || compareModelGenerations(layers[index - 1], layer) !== 0) {
          end = index;
          precedingLayers = undefined;
          defaults = undefined;
        }
        if (layer.model) {
          if (!precedingLayers || !defaults) {
            precedingLayers = layers.slice(0, end).filter(candidate => isPrecedingModelGeneration(candidate, layer));
            defaults = {};
            for (const candidate of precedingLayers) mergeModelMetadataLayer(defaults, candidate.metadata);
          }
          priorGenerations.set(layer.model, {
            family,
            version: layer.version,
            ...(layer.snapshot ? { snapshot: layer.snapshot } : {}),
            layers: precedingLayers,
            defaults,
          });
        }
        if (layer.model && compareModelGenerations(layer, lastModelLayer) < 0) {
          layer.metadata = readGenerationLayer(layer.model);
        }
      });
    }
    models[agent] = resolvedModels.slice(generationModels.length - rt.models.length).map(resolved => {
      const { storedModel, m, sameRoute, presetDefaults, catalogDefaults, wire, imported, importedApi, protocol, automaticProfile } = resolved;
      const baseId = m.id.endsWith('[1m]') ? m.id.slice(0, -4) : m.id;
      const codingPlanDefaults = codingPlanModels.includes(baseId) && protocol === 'anthropic-messages' && followsCodingPlanRoute(m)
        ? [...previousModelGenerations(baseId, codingPlanModels, id => id, modelIdentity), baseId].map(id =>
            generationCapabilities(findBaseModel(interfaceRegistry, id)?.defaults))
        : [];
      const liveMetadata = options.getDiscoveredModelMetadata?.(agent, m, routing[agent]!);
      const supportsReasoning = m.supportsReasoning ?? liveMetadata?.supportsReasoning ?? m.discoveredMetadata?.supportsReasoning;
      const glmPredecessor = m.id === 'glm-5.4' && automaticProfile && supportsReasoning !== false
        ? resolvedModels.findLast(candidate => candidate.m.id === 'glm-5.3') : undefined;
      const glmDefaults = glmPredecessor && glmPredecessor.automaticProfile === automaticProfile && glmPredecessor.protocol === protocol
        ? findBaseModel(interfaceRegistry, glmPredecessor.m.id)?.defaults : undefined;
      const planRoute = {
        baseUrl: m.route?.baseUrl ?? resolvedBaseUrl,
        wireProtocol: m.route?.wireProtocol ?? protocol,
        requestPath: m.route ? m.route.requestPath : rt.requestPath,
      };
      const generationDefaults = mergeModelMetadata(
        supportsReasoning !== false && m.reasoning !== false && isMiniMaxPlanDeepSeekFlash(m.id, oauth, planRoute)
          ? { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' } : undefined,
        glmDefaults?.efforts ? { efforts: glmDefaults.efforts, defaultEffort: glmDefaults.defaultEffort } : undefined,
        ...codingPlanDefaults,
      );
      const prior = priorGenerations.get(resolved);
      const importedGeneration = imported?.inheritedFrom && imported.execution.pi.api === protocol
        ? parseModelGeneration(imported.inheritedFrom, undefined, modelIdentity) : undefined;
      if (prior) {
        const includeImport = importedGeneration?.family === prior.family &&
          isPrecedingModelGeneration(importedGeneration, prior);
        if (includeImport || codingPlanDefaults.length) {
          const layers = [...prior.layers];
          if (includeImport && imported) {
            const at = layers.findIndex(layer => {
              const order = compareModelGenerations(layer, importedGeneration);
              return order > 0 || (order === 0 && layer.model !== undefined);
            });
            layers.splice(at < 0 ? layers.length : at, 0, {
              version: importedGeneration.version,
              ...(importedGeneration.snapshot ? { snapshot: importedGeneration.snapshot } : {}),
              metadata: generationCapabilities(providerModelMetadata(imported)),
            });
          }
          for (const layer of layers) mergeModelMetadataLayer(generationDefaults, layer.metadata);
        } else {
          Object.assign(generationDefaults, prior.defaults);
        }
      }
      if (!presetDefaults && !catalogDefaults && (!imported || imported.inheritedFrom)) {
        mergeModelMetadataLayer(generationDefaults, bareModelLimits(interfaceRegistry, m));
      }
      const exactRelayDefaults = imported?.inheritedFrom === m.id && !registrySources.some(source =>
        findBaseModel(source, m.id) || source?.models.some(entry =>
          entry.id === m.id || entry.routes.some(route => route.modelId === m.id),
        ),
      ) ? mergeModelMetadata(providerModelMetadata(imported), {
        defaultEffort: m.discoveredMetadata?.defaultEffort,
      }) : undefined;
      const baseDefaults = (imported || catalogDefaults)
        ? findBaseModel(options.modelRegistry ?? BUNDLED_CATALOG.modelRegistry, m.id)?.defaults
        : undefined;
      const openAiSpecialized = openAiSpecializedModelDefaults(m.id, m.route?.baseUrl ?? resolvedBaseUrl);
      const planMetadata = miniMaxPlanModelMetadata(m.id, oauth, planRoute);
      let publishedPlanDefaults: ModelMetadata | undefined;
      if (planMetadata && publishedPlanPreset) {
        for (const sourceAgent of publishedPlanAgents) {
          const runtime = publishedPlanPreset.runtimes[sourceAgent];
          const model = runtime?.models.find(candidate => candidate.id === m.id);
          if (!runtime || !model) continue;
          const route = model.route ?? {
            baseUrl: runtime.baseUrl,
            wireProtocol: providerWireProtocolForApi(model.api ?? model.piApi)
              ?? runtime.wireProtocol ?? defaultWireProtocol(sourceAgent),
            requestPath: runtime.requestPath,
          };
          if (withoutTrailingSlashes(route.baseUrl) !== withoutTrailingSlashes(planRoute.baseUrl) ||
              route.wireProtocol !== planRoute.wireProtocol ||
              !miniMaxPlanModelMetadata(m.id, oauth, route)) continue;
          publishedPlanDefaults = stripLegacyMiniMaxPlanMetadata(mergeModelMetadata(model.discoveredMetadata, pickModelMetadata({
            ...model,
            efforts: model.reasoning === false ? [] : model.reasoningEfforts,
            defaultEffort: model.reasoningDefaultEffort,
          })));
          break;
        }
      }
      const metadataInterface = planMetadata && (rt.requestPath || storedModel.route?.requestPath) && rt.catalogPresetId === 'minimax-cn'
        ? availableModelInterfaces(interfaceRegistry, rt.catalogPresetId, m.id, planRoute.baseUrl, agent)
          .find(candidate => candidate.wireModelId === m.id &&
            (!storedModel.interfaceId || storedModel.interfaceId === 'auto' ||
              candidate.profileId === storedModel.interfaceId) &&
            withoutTrailingSlashes(candidate.route.baseUrl) === withoutTrailingSlashes(planRoute.baseUrl) &&
            candidate.route.wireProtocol === planRoute.wireProtocol &&
            miniMaxPlanModelMetadata(m.id, oauth, candidate.route))
        : m.selectedInterface;
      const interfaceDefaults = metadataInterface?.defaults;
      const planContextMax = interfaceDefaults?.contextWindowMax ?? publishedPlanDefaults?.contextWindowMax
        ?? m.contextWindowMax ?? m.discoveredMetadata?.contextWindowMax;
      const planFallback = planMetadata?.contextWindow !== undefined &&
        publishedPlanDefaults?.contextWindow === undefined &&
        interfaceDefaults?.contextWindow === undefined &&
        planContextMax !== undefined && planContextMax < planMetadata.contextWindow
        ? { ...planMetadata, contextWindow: planContextMax }
        : planMetadata;
      const defaults = imported || catalogDefaults || presetDefaults || openAiSpecialized || planMetadata
        ? mergeModelMetadata(
            openAiSpecialized,
            imported && !imported.inheritedFrom ? providerModelMetadata(imported) : exactRelayDefaults,
            catalogDefaults,
            baseDefaults?.mode === 'realtime' ? { modalities: baseDefaults.modalities } : undefined,
            planFallback,
            planMetadata ? publishedPlanDefaults : presetDefaults,
          )
        : undefined;
      const registry = options.modelRegistry ?? undefined;
      const resolveDeclaration = (source: ModelRegistry | undefined) => {
        const baseModel = findBaseModel(source, m.id);
        const routeNativeApi = resolveModelNativeApi(source, config.id, m.id, projected.mode);
        return routeNativeApi !== undefined ? routeNativeApi
          : resolveCatalogModelNativeApi(source, baseModel?.id ?? m.id, projected.mode);
      };
      const hasLegacyPlanSeed = Boolean(planMetadata) && isLegacyMiniMaxPlanSeed(agent, oauth, rt, storedModel);
      const modelForProjection = hasLegacyPlanSeed
        ? { ...m, contextWindow: undefined, supportsImageInput: undefined }
        : m;
      const projected = toCatalogModel(
        modelForProjection,
        metadataInterface?.providerId ?? (followsPreset && sameRoute ? preset!.id : config.id),
        agent,
        options.modelRegistry ?? (metadataInterface ? interfaceRegistry : undefined),
        defaults,
        nativeCodex ? 'openai' : undefined,
        generationDefaults,
        liveMetadata,
        interfaceDefaults,
        m.route?.baseUrl ?? resolvedBaseUrl,
      );
      const currentDeclaration = resolveDeclaration(registry);
      const declaration = currentDeclaration !== undefined ? currentDeclaration
        : projected.nativeApi !== undefined ? projected.nativeApi
        : resolveDeclaration(BUNDLED_CATALOG.modelRegistry);
      const nativeApi = providerMediaField(projected.mode) && storedModel.nativeApi !== undefined
        ? storedModel.nativeApi : declaration;
      return {
        ...(imported?.cost ? { cost: imported.cost } : {}),
        ...projected,
        ...(storedModel.mode === undefined
          && isOpenRouterChatImageModel(m.route?.baseUrl ?? resolvedBaseUrl, projected) ? { supportsChatOutput: true as const } : {}),
        ...(openAiSpecialized?.mode === 'web_search'
          ? { mode: openAiSpecialized.mode, interfaceUnavailable: true } : {}),
        ...(agent === 'pi' && m.thinkingToggle === undefined && m.reasoning !== false &&
          projected.efforts.length === 0 && imported?.thinkingToggle && !imported.inheritedFrom &&
          imported === providerModelRecord(m.id, m.route?.baseUrl ?? resolvedBaseUrl, m.api ?? m.piApi ?? wire)
          ? { thinkingToggle: true } : {}),
        ...(m.interfaceUnavailable ? { interfaceUnavailable: true, availableInterfaces: m.availableInterfaces } : {}),
        ...(m.selectedInterface ? { selectedInterface: { ...m.selectedInterface, defaults: catalogModelMetadata(projected) }, availableInterfaces: m.availableInterfaces,
          ...(m.selectedInterface.nativeApis !== undefined ? { nativeApis: m.selectedInterface.nativeApis } : {}) } : {}),
        ...(agent === 'codex' && nativeCodex
          ? { supportsUltrafastMode: storedModel.supportsUltrafastMode === true }
          : agent === 'codex' && liveMetadata?.supportsUltrafastMode !== undefined
            ? { supportsUltrafastMode: projected.supportsFastMode === true && liveMetadata.supportsUltrafastMode }
            : {}),
        ...(nativeApi !== undefined ? { nativeApi } : {}),
        userModelConfig: structuredClone(storedModel),
        ...(m.api ? { api: m.api, ...(agent === 'pi' ? { piApi: m.api } : {}) } : {}),
        ...(importedApi && !m.piApi && !m.api ? {
          api: importedApi, ...(agent === 'pi' ? { piApi: importedApi } : {}),
          ...(!m.route && providerWireProtocolForApi(importedApi) && providerWireProtocolForApi(importedApi) !== wire ? { route: {
            baseUrl: providerBaseUrlForApi(resolvedBaseUrl, importedApi),
            wireProtocol: providerWireProtocolForApi(importedApi)!,
          } } : {}),
        } : {}),
        ...(rt.catalogPresetId ? { catalogPresetId: rt.catalogPresetId } : {}),
      };
    });
    if (agent === 'pi' && followsPreset && presetRuntime.media && strategy === 'api-key-header') {
      routing[agent]!.mediaProtocol = presetRuntime.media.protocol;
      for (const media of presetRuntime.media.models) {
        if (models[agent]!.some(model => model.id === media.id)) continue;
        models[agent]!.push({
          ...media, presetMedia: true, catalogPresetId: rt.catalogPresetId,
          efforts: [], defaultEffort: null, contextWindow: 0, defaultEnabled: true,
        });
      }
    }
    if (agent === 'claude-code' && rt.supportsDeferredTools === true &&
      (rt.wireProtocol ?? defaultWireProtocol(agent)) === 'anthropic-messages' &&
      models[agent]!.every(model => (!model.route || model.route.wireProtocol === 'anthropic-messages') &&
        (!model.api || model.api === 'anthropic-messages'))) {
      routing[agent]!.supportsDeferredTools = true;
    }
  }
  if (native === 'claude' || native === 'xai') {
    const identity = BUILTIN_PROVIDERS.find((provider) => provider.id === (native === 'claude' ? 'anthropic' : 'xai'))!;
    return {
      ...identity,
      id: runtimeProviderId,
      name: config.name,
      source: 'user',
      ...(native === 'claude' ? { agents: [] } : {}),
      auth: { method: 'oauth', native },
      routing: Object.fromEntries(Object.entries(identity.routing).map(([agent, route]) => [
        agent, {
          ...route,
          authStrategy: 'provider-oauth-header',
          ...(native === 'claude' && agent === 'claude-code'
            ? { headerDelete: [...new Set([...(route.headerDelete ?? []), 'x-api-key'])] }
            : {}),
        },
      ])),
      imageModels: undefined,
      imageDefaults: undefined,
      videoModels: undefined,
      videoDefaults: undefined,
    };
  }
  if (nativeCodex) {
    const identity = BUILTIN_PROVIDERS.find((provider) => provider.id === 'openai')!;
    return {
      ...identity,
      id: runtimeProviderId,
      name: config.name,
      source: 'user',
      auth: { method: 'oauth', native: 'codex' },
      models: { ...identity.models, codex: models.codex ?? [] },
      imageModels: undefined,
      imageDefaults: undefined,
    };
  }
  const mediaLists: Partial<
    Pick<
      Provider,
      "imageModels" | "videoModels" | "audioModels" | "embeddingModels"
    >
  > = {};
  const imageAgents = agents.filter((agent) => routing[agent]?.imageApi === "openai-images");
  const videoAgents = agents.filter((agent) => routing[agent]?.videoApi !== undefined);
  for (const [agent, list] of Object.entries(models)) {
    for (const model of list ?? []) {
      const field = providerMediaField(model.mode);
      if (!field) continue;
      const mediaRoutes = field === 'imageModels' || field === 'videoModels';
      const owners = field === "imageModels" ? imageAgents : field === "videoModels" ? videoAgents : [];
      const items = (mediaLists[field] ??= []);
      const existing = items.find((item) => item.id === model.id);
      if (existing && mediaRoutes) {
        existing.sourceAgents = [...(existing.sourceAgents ?? []), agent as AgentKind];
        const preferred = existing.sourceAgents.filter(candidate => owners.includes(candidate));
        const candidates = preferred.length ? preferred : existing.sourceAgents;
        if (candidates.length === 1) existing.sourceAgent = candidates[0];
        else delete existing.sourceAgent;
      }
      if (!existing)
        items.push({
          ...pickModelMetadata(model),
          id: model.id,
          name: model.name,
          mode: model.mode,
          defaultEnabled: model.defaultEnabled,
          discoveredMetadata: model.discoveredMetadata,
          sourceAgent: agent as AgentKind,
          ...(mediaRoutes ? { sourceAgents: [agent as AgentKind] } : {}),
          ...(model.modalities ? { modalities: model.modalities } : {}),
          ...(model.description ? { description: model.description } : {}),
        });
    }
  }
  for (const agent of agents) for (const model of models[agent] ?? []) {
    if (model.userModelConfig?.defaultEnabled === undefined && model.mode !== 'evaluation'
      && (!providerMediaField(model.mode) || model.supportsChatOutput)) {
      model.defaultEnabled = nativeModelAgents({ id: config.id, routing, source: 'user' }, { [agent]: model }).includes(agent);
    }
  }
  return {
    ...mediaLists,
    id: runtimeProviderId,
    name: config.name,
    source: "user",
    agents,
    auth: isOAuth
      ? { method: "oauth", ...(nativeCodex ? { native: "codex" as const } : { oauth }) }
      : noAuth
        ? { method: "none" }
        : { method: "apiKey" },
    ...(isOAuth ? {} : {
      access: !noAuth && isMimoTokenPlanProvider({ routing, models })
        ? { kind: 'subscription' as const, product: 'MiMo Token Plan' }
        : { kind: 'api' as const },
    }),
    routing,
    models,
  };
}
