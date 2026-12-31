import { generationCapabilities, previousModelGenerations, snapshotBaseModelId } from './modelGeneration.js';
import { MODEL_NATIVE_APIS } from './modelAccessBean.js';
import { registryModelIdentity } from './registryModelIdentity.js';
import type { CatalogModel } from "./types.js";
import type {
  ModelRegistry,
  ModelRegistryEntry,
  ModelRegistryRoute,
  ModelEffort,
  ModelReferencePriceGroup,
  ModelNativeApi,
} from "./modelAccessBean.js";

const inheritedContextWindow = Symbol('inheritedContextWindow');
type ResolvedModelMetadata = ModelMetadata & { [inheritedContextWindow]?: true };

export interface ModelMetadata {
  nativeApi?: ModelNativeApi | null;
  mode?: string;
  modalities?: { input: string[]; output: string[] };
  officialDocs?: string;
  name?: string;
  description?: string;
  group?: string;
  contextWindow?: number;
  contextWindowMax?: number;
  maxOutputTokens?: number;
  efforts?: ModelEffort[];
  defaultEffort?: ModelEffort | null;
  supportsFastMode?: boolean;
  supportsImageInput?: boolean;
  supportsAudioInput?: boolean;
  supportsToolCalls?: boolean;
  supportsReasoning?: boolean;
  reasoningOffEffort?: "none";
  reasoningRequired?: boolean;
}
export interface BaseModel {
  id: string;
  aliases: string[];
  defaults: ModelMetadata;
  referencePriceGroups?: ModelReferencePriceGroup[];
}
export const MODEL_METADATA_FIELDS = [
  "nativeApi",
  "mode",
  "modalities",
  "officialDocs",
  "name",
  "description",
  "group",
  "contextWindow",
  "contextWindowMax",
  "maxOutputTokens",
  "efforts",
  "defaultEffort",
  "supportsFastMode",
  "supportsImageInput",
  "supportsAudioInput",
  "supportsToolCalls",
  "supportsReasoning",
  "reasoningOffEffort",
  "reasoningRequired",
] as const;
const efforts = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);
export function validModelMetadata(value: unknown): value is ModelMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, field]) =>
    (MODEL_METADATA_FIELDS as readonly string[]).includes(key) && validModelMetadataField(key, field),
  );
}

function validModelMetadataField(key: string, v: unknown): boolean {
  if (key === 'nativeApi') return v === null ||
    (MODEL_NATIVE_APIS as readonly unknown[]).includes(v);
  if (key === "mode")
    return typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v);
  if (key === "modalities") {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const m = v as Record<string, unknown>;
    return (
      Object.keys(m).every((k) => k === "input" || k === "output") &&
      [m.input, m.output].every(
        (list) =>
          Array.isArray(list) &&
          list.length <= 16 &&
          list.every(
            (item) =>
              typeof item === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(item),
          ) &&
          new Set(list).size === list.length,
      )
    );
  }
  if (key === "officialDocs") {
    if (typeof v !== "string" || v.length > 2048) return false;
    try {
      const url = new URL(v);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }
  if (key === "name" || key === "description" || key === "group") {
    const maxLength = key === "name" ? 256 : key === "group" ? 128 : 2000;
    return (
      typeof v === "string" && v.trim().length > 0 && v.length <= maxLength
    );
  }
  if (key === "contextWindow" || key === "contextWindowMax" || key === "maxOutputTokens")
    return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  if (key === "efforts")
    return (
      Array.isArray(v) &&
      v.every((e) => efforts.has(e)) &&
      new Set(v).size === v.length
    );
  if (key === "reasoningOffEffort") return v === "none";
  if (key === "defaultEffort") return v === null || efforts.has(v as string);
  return typeof v === "boolean";
}

export function pickModelMetadata(value: object | undefined): ModelMetadata {
  const result: Record<string, unknown> = {};
  if (value === undefined) return result;
  for (const key of MODEL_METADATA_FIELDS) {
    const v = (value as Record<string, unknown> | undefined)?.[key];
    if (v !== undefined && validModelMetadataField(key, v)) result[key] = v;
  }
  return result as ModelMetadata;
}
const MODALITY_FLAG_FIELDS = [
  ['supportsImageInput', 'image'],
  ['supportsAudioInput', 'audio'],
] as const;

export function mergeModelMetadata(
  ...layers: (ModelMetadata | undefined)[]
): ModelMetadata {
  const result: ModelMetadata = {};
  for (const layer of layers) mergeModelMetadataLayer(result, layer);
  return result;
}

export function mergeModelMetadataLayer(result: ModelMetadata, layer: ModelMetadata | undefined): void {
  if (layer === undefined) return;
  const fields = pickModelMetadata(layer);
  Object.assign(result, fields);
  for (const [flagKey, modality] of MODALITY_FLAG_FIELDS) {
    const flag = fields[flagKey];
    if (flag !== undefined && fields.modalities === undefined && result.modalities) {
      const hasModality = result.modalities.input.includes(modality);
      if (flag === false && hasModality) {
        result.modalities = {
          ...result.modalities,
          input: result.modalities.input.filter((item) => item !== modality),
        };
      } else if (flag === true && !hasModality) {
        result.modalities = {
          ...result.modalities,
          input: [...result.modalities.input, modality],
        };
      }
    } else if (fields.modalities !== undefined && flag === undefined && result[flagKey] !== undefined) {
      result[flagKey] = fields.modalities.input.includes(modality);
    }
  }
}
export function findBaseModel(
  registry: ModelRegistry | undefined,
  identity: string,
): BaseModel | undefined {
  const matches =
    registry?.baseModels?.filter(
      (m) => m.id === identity || m.aliases.includes(identity),
    ) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}
export function registryEntryDefaults(
  registry: ModelRegistry,
  entry: ModelRegistryEntry,
  route?: ModelRegistryRoute,
  agent?: string,
  providerDefaults?: ModelMetadata,
): ModelMetadata {
  return mergeModelMetadata(
    entry.modelRef
      ? findBaseModel(registry, entry.modelRef)?.defaults
      : undefined,
    providerDefaults,
    pickModelMetadata(entry),
    route?.defaults,
    agent
      ? pickModelMetadata(
          entry.perAgent?.[agent as keyof NonNullable<typeof entry.perAgent>],
        )
      : undefined,
  );
}
export function resolveModelMetadata(
  registry: ModelRegistry | undefined,
  providerId: string,
  modelId: string,
  live?: ResolvedModelMetadata,
  user?: ModelMetadata,
  agent?: string,
  providerDefaults?: ModelMetadata,
  declaredDefaultEffort?: ModelMetadata["defaultEffort"],
  generationDefaults?: ModelMetadata,
  interfaceDefaults?: ModelMetadata,
): ResolvedModelMetadata {
  const identity = registry ? registryModelIdentity(registry) : undefined;
  const ids = [modelId];
  if (providerId === "openai" && modelId.startsWith("chatgpt/")) {
    const stripped = modelId.slice(8);
    if (!identity || identity.matchAllowed(modelId, new Set([stripped])) !== undefined) {
      ids.push(stripped);
    }
  }
  if (providerId === "xai" && !modelId.startsWith("xai/"))
    ids.push(`xai/${modelId}`);
  if (providerId === "anthropic" && /-\d{8}$/.test(modelId)) {
    const baseId = snapshotBaseModelId(modelId, identity);
    if (baseId) ids.push(baseId);
  }
  for (const id of [...ids]) if (id.endsWith("[1m]")) ids.push(id.slice(0, -4));
  const matched = ids.flatMap(
    (id) =>
      registry?.models.flatMap((entry) =>
        entry.routes
          .filter(
            (route) =>
              route.providerId === providerId &&
              route.modelId === id &&
              (!agent ||
                agent === "pi" ||
                route.agents.includes(agent as never)),
          )
          .map((route) => ({ entry, route })),
      ) ?? [],
  )[0];
  const catalogDefaults = matched && registry
    ? registryEntryDefaults(registry, matched.entry, matched.route, agent)
    : findBaseModel(registry, modelId)?.defaults;
  const defaults =
    matched && registry
      ? registryEntryDefaults(
          registry,
          matched.entry,
          matched.route,
          agent,
          providerDefaults,
        )
      : mergeModelMetadata(
          catalogDefaults,
          providerDefaults,
        );
  const baseGenerationId = modelId.endsWith("[1m]") ? modelId.slice(0, -4) : modelId;
  const familyDefaults = generationDefaults ?? mergeModelMetadata(
    ...previousModelGenerations(baseGenerationId, registry?.baseModels?.flatMap(model =>
      [model.id, ...model.aliases].map(id => ({ id, defaults: model.defaults }))) ?? [], model => model.id, identity)
      .map(model => generationCapabilities(model.defaults)),
    ...previousModelGenerations(modelId,
      registry?.models.flatMap(entry => entry.routes
        .filter(route => route.providerId === providerId && (!agent || agent === 'pi' || route.agents.includes(agent as never)))
        .map(route => ({ entry, route }))) ?? [], candidate => candidate.route.modelId, identity)
      .map(({ entry, route }) => generationCapabilities(registryEntryDefaults(registry!, entry, route, agent))),
  );
  const inheritedLiveWindow = live?.[inheritedContextWindow] === true;
  const useCatalogEfforts = !!catalogDefaults?.efforts?.length &&
    live?.reasoningOffEffort === "none" && live.efforts?.length === 0 &&
    live.supportsReasoning === undefined;
  const currentLive = inheritedLiveWindow || useCatalogEfforts ? {
    ...live,
    ...(inheritedLiveWindow ? { contextWindow: undefined } : {}),
    ...(useCatalogEfforts ? { efforts: undefined, defaultEffort: undefined, reasoningOffEffort: undefined } : {}),
  } : live;
  const result: ResolvedModelMetadata = mergeModelMetadata(
    familyDefaults,
    inheritedLiveWindow ? { contextWindow: live?.contextWindow } : undefined,
    defaults,
    interfaceDefaults,
    agent && matched ? pickModelMetadata(matched.entry.perAgent?.[agent as keyof NonNullable<typeof matched.entry.perAgent>]) : undefined,
    currentLive,
    defaults.defaultEffort !== undefined
      ? { defaultEffort: defaults.defaultEffort }
      : undefined,
    { defaultEffort: declaredDefaultEffort },
    matched?.route.forceOverrides,
    user,
  );
  const hasOwnWorkingWindow = [defaults, interfaceDefaults, currentLive, matched?.route.forceOverrides, user]
    .some(source => source?.contextWindow !== undefined);
  if (!hasOwnWorkingWindow && currentLive?.contextWindowMax !== undefined) {
    result.contextWindow = result.contextWindowMax;
    result[inheritedContextWindow] = true;
  }
  if (result.contextWindow === undefined && result.contextWindowMax !== undefined) {
    result.contextWindow = result.contextWindowMax;
    result[inheritedContextWindow] = true;
  }
  if (currentLive?.contextWindowMax !== undefined && currentLive.contextWindow === undefined &&
      user?.contextWindow === undefined && matched?.route.forceOverrides?.contextWindow === undefined &&
      result.contextWindow !== undefined && result.contextWindow > currentLive.contextWindowMax) {
    result.contextWindow = currentLive.contextWindowMax;
    result[inheritedContextWindow] = true;
  }
  if (result.contextWindow !== undefined && result.contextWindowMax !== undefined &&
      result.contextWindowMax < result.contextWindow) {
    delete result.contextWindowMax;
  }
  if (result.contextWindow !== undefined &&
      !hasOwnWorkingWindow) {
    result[inheritedContextWindow] = true;
  }
  if (result.efforts?.length === 0) result.defaultEffort = null;
  else if (
    result.defaultEffort != null &&
    result.efforts &&
    !result.efforts.includes(result.defaultEffort)
  ) {
    const order = [...efforts];
    const supported = [...result.efforts].sort(
      (a, b) => order.indexOf(a) - order.indexOf(b),
    );
    result.defaultEffort =
      supported
        .filter(
          (value) =>
            order.indexOf(value) <= order.indexOf(result.defaultEffort!),
        )
        .at(-1) ??
      supported[0] ??
      null;
  }
  return result;
}

export function expandedRegistryEntries(
  registry: ModelRegistry,
): ModelRegistryEntry[] {
  if (registry.schemaVersion < 4) return registry.models;
  const usedIds = new Set(registry.models.map((entry) => entry.id));
  return registry.models.flatMap((entry) => {
    const groups = new Map<string, ModelRegistryEntry>();
    for (const route of entry.routes) {
      const metadata = mergeModelMetadata(
        registryEntryDefaults(registry, entry, route),
        route.forceOverrides,
      );
      const runtimeClear =
        metadata.defaultEffort != null &&
        route.agents.some(
          (agent) =>
            mergeModelMetadata(
              registryEntryDefaults(registry, entry, route, agent),
              route.forceOverrides,
            ).defaultEffort === null,
        );
      const overrides = runtimeClear
        ? Object.fromEntries(
            route.agents.map((agent) => [agent, entry.perAgent?.[agent] ?? {}]),
          )
        : entry.perAgent;
      const perAgent = overrides
        ? Object.fromEntries(
            Object.entries(overrides).map(([agent, override]) => {
              const effective = mergeModelMetadata(
                registryEntryDefaults(registry, entry, route, agent),
                route.forceOverrides,
              );
              const { defaultEffort, ...fields } = effective;
              const { defaultEffort: _oldDefault, ...remainingOverride } =
                override ?? {};
              return [
                agent,
                {
                  ...remainingOverride,
                  ...Object.fromEntries(
                    Object.entries(fields).filter(([key]) =>
                      ["contextWindow", "efforts", "supportsFastMode"].includes(
                        key,
                      ),
                    ),
                  ),
                  ...(defaultEffort != null ? { defaultEffort } : {}),
                },
              ];
            }),
          )
        : undefined;
      const { defaultEffort, supportsImageInput, supportsAudioInput, ...fields } = metadata;
      const expanded = {
        ...entry,
        ...fields,
        perAgent,
        ...(defaultEffort != null ? { defaultEffort } : {}),
      };
      if (defaultEffort === null || runtimeClear) delete expanded.defaultEffort;
      delete expanded.supportsImageInput;
      delete expanded.supportsAudioInput;
      const key = entry.routes.length === 1 ? "" : JSON.stringify(
        { ...expanded, routes: undefined },
        (_key, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(
                Object.keys(value)
                  .sort()
                  .map((key) => [key, value[key]]),
              )
            : value,
      );
      const previous = groups.get(key);
      if (previous) previous.routes.push(route);
      else groups.set(key, { ...expanded, routes: [route] });
    }
    return [...groups.values()].map((value, index) => {
      let id = entry.id;
      if (index > 0) {
        let collision = 0;
        do {
          const suffix = `::route-${index + 1}${collision ? `~${collision}` : ""}`;
          id = `${entry.id.slice(0, 256 - suffix.length)}${suffix}`;
          collision += 1;
        } while (usedIds.has(id));
        usedIds.add(id);
      }
      const agents = new Set(value.routes.flatMap((route) => route.agents));
      const perAgent = Object.fromEntries(
        Object.entries(value.perAgent ?? {}).filter(([agent]) =>
          agents.has(agent as never),
        ),
      );
      const next = {
        ...value,
        id,
        ...(value.newSessionDefault
          ? {
              newSessionDefault: value.newSessionDefault.filter((agent) =>
                agents.has(agent),
              ),
            }
          : {}),
      };
      if (Object.keys(perAgent).length) next.perAgent = perAgent;
      else delete next.perAgent;
      if (!next.newSessionDefault?.length) delete next.newSessionDefault;
      return next;
    });
  });
}

export function catalogModelMetadata(
  model: Partial<CatalogModel>,
): ResolvedModelMetadata {
  return {
    ...pickModelMetadata(model),
    ...(model.contextWindowVerified === false && model.contextWindow !== undefined
      ? { [inheritedContextWindow]: true as const } : {}),
    ...(model.maxOutput !== undefined
      ? { maxOutputTokens: model.maxOutput }
      : {}),
  };
}
export function applyModelMetadata(
  model: CatalogModel,
  metadata: ResolvedModelMetadata,
): CatalogModel {
  const { maxOutputTokens, [inheritedContextWindow]: inheritedWindow, ...fields } = metadata;
  const result = {
    ...model,
    ...fields,
    ...(metadata.contextWindow !== undefined
      ? { contextWindowVerified: inheritedWindow !== true }
      : {}),
    ...(maxOutputTokens !== undefined ? { maxOutput: maxOutputTokens } : {}),
  };
  if (result.contextWindowMax !== undefined && result.contextWindowMax < result.contextWindow) {
    delete result.contextWindowMax;
  }
  if (
    result.efforts.length === 0 ||
    (result.defaultEffort != null &&
      !result.efforts.includes(result.defaultEffort))
  )
    result.defaultEffort = null;
  return result;
}

export interface DiscoveredModel {
  nativeApiInferred?: true;
  openRouterTextOnly?: true;
  opaqueModelId?: true;
  discoverySnapshotId?: string;
  discoveredSource?: import("./modelSource.js").DiscoveredModelSource;
  id: string;
  name: string;
  supportsUltrafastMode?: boolean;
  contextWindow?: number;
  discoveredCost?: import("./types.js").ModelCost;
  discoveredMetadata?: ModelMetadata;
}

export function mergeDiscoveredModelMetadata(
  previous: ModelMetadata | undefined,
  incoming: ModelMetadata,
  source: { openRouterCatalog: boolean; openRouterTextOnly?: true; nativeApiInferred?: true },
): ModelMetadata {
  const merged = mergeModelMetadata(previous, incoming);
  if (source.nativeApiInferred && previous && validModelMetadataField('nativeApi', previous.nativeApi)) {
    merged.nativeApi = previous.nativeApi;
  }
  if (source.openRouterTextOnly && incoming.mode === undefined) {
    merged.mode = 'chat';
  } else if (previous?.mode === 'image_generation' && incoming.mode === undefined &&
      source.openRouterCatalog && previous.modalities?.output.includes('image') &&
      incoming.modalities?.output.length === 1 && incoming.modalities.output[0] === 'text') {
    merged.modalities = { ...incoming.modalities, output: ['text', 'image'] };
  }
  return merged;
}

export function mergeDiscoveredRuntimeModels(
  existing: readonly import("./types.js").ProviderRuntimeModelConfig[],
  discovered: readonly DiscoveredModel[],
  hideNew = false,
  openRouterCatalog = false,
) {
  const models = existing.map((model) => ({ ...model }));
  const added: import("./types.js").ProviderRuntimeModelConfig[] = [];
  const seen = new Set<string>();
  for (const model of discovered) {
    if (!model.id || !model.name || seen.has(model.id)) continue;
    seen.add(model.id);
    const index = models.findIndex((m) => m.id === model.id);
    const accountCapabilities = model.supportsUltrafastMode !== undefined ||
      (index >= 0 && models[index].supportsUltrafastMode !== undefined)
      ? { supportsUltrafastMode: model.supportsUltrafastMode === true } : {};
    const previousMetadata = index >= 0 ? models[index].discoveredMetadata : undefined;
    const incomingMetadata = pickModelMetadata(model.discoveredMetadata ?? model);
    const discoveredMetadata = mergeDiscoveredModelMetadata(previousMetadata, incomingMetadata, {
      openRouterCatalog, openRouterTextOnly: model.openRouterTextOnly, nativeApiInferred: model.nativeApiInferred,
    });
    if (previousMetadata?.supportsReasoning !== undefined && incomingMetadata.supportsReasoning === undefined) {
      delete discoveredMetadata.supportsReasoning;
    }
    if (incomingMetadata.reasoningOffEffort === undefined) delete discoveredMetadata.reasoningOffEffort;
    if (incomingMetadata.efforts === undefined &&
        (incomingMetadata.supportsReasoning !== undefined ||
          previousMetadata?.supportsReasoning !== undefined || previousMetadata?.efforts?.length === 0)) {
      delete discoveredMetadata.efforts;
    }
    if (discoveredMetadata.contextWindow !== undefined &&
        discoveredMetadata.contextWindowMax !== undefined &&
        discoveredMetadata.contextWindowMax < discoveredMetadata.contextWindow) {
      delete discoveredMetadata.contextWindowMax;
    }
    if (index < 0)
      added.push({
        id: model.id,
        name: model.name,
        ...accountCapabilities,
        discoveredSource: model.discoveredSource,
        ...(model.opaqueModelId ? { opaqueModelId: true as const } : {}),
        ...(model.discoverySnapshotId ? { discoverySnapshotId: model.discoverySnapshotId } : {}),
        discoveredMetadata,
        ...(model.discoveredCost ? { discoveredCost: model.discoveredCost } : {}),
        ...(hideNew ? { defaultEnabled: false } : {}),
      });
    else {
      const { discoveredCost: _staleCost, missingUpstream: _missing, ...existingModel } = models[index];
      models[index] = {
        ...existingModel,
        ...accountCapabilities,
        discoveredSource: model.discoveredSource,
        ...((model.opaqueModelId || models[index].opaqueModelId) ? { opaqueModelId: true as const } : {}),
        ...(model.discoverySnapshotId ? { discoverySnapshotId: model.discoverySnapshotId } : {}),
        ...(!models[index].discoveredMetadata ? { nameExplicit: true } : {}),
        discoveredMetadata,
        ...(model.discoveredCost ? { discoveredCost: model.discoveredCost } : {}),
      };
    }
  }
  return [...added, ...models];
}

export function runtimeUserModelMetadata(
  m: import("./types.js").ProviderRuntimeModelConfig,
): ModelMetadata {
  const { name: _name, ...metadata } = pickModelMetadata(m);
  return pickModelMetadata({
    ...metadata,
    ...(!m.discoveredMetadata || m.nameExplicit ? { name: m.name } : {}),
    ...(m.contextWindow !== undefined
      ? { contextWindow: m.contextWindow }
      : {}),
    ...(m.supportsImageInput !== undefined
      ? { supportsImageInput: m.supportsImageInput }
      : {}),
    ...(m.supportsAudioInput !== undefined
      ? { supportsAudioInput: m.supportsAudioInput }
      : {}),
    ...(m.reasoning === false ? { efforts: [] }
      : m.reasoningEfforts !== undefined ? { efforts: m.reasoningEfforts } : {}),
    ...(m.reasoningDefaultEffort !== undefined
      ? { defaultEffort: m.reasoningDefaultEffort }
      : {}),
  });
}

export function referencePricesForRoute(
  registry: ModelRegistry,
  entry: ModelRegistryEntry,
  route: ModelRegistryRoute,
  officialOnly = false,
) {
  if (
    registry.schemaVersion < 5 ||
    (!officialOnly && route.referencePrices !== undefined)
  )
    return route.referencePrices;
  if (!entry.modelRef || !route.referencePriceGroup) return undefined;
  return findBaseModel(registry, entry.modelRef)?.referencePriceGroups?.find(
    (group) => group.id === route.referencePriceGroup,
  )?.prices;
}
