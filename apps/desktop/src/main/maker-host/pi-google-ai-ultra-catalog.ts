import type { PiNativeModelSpec, PiNativeProviderSpec } from '@cindy/maker-core';
import {
  findBaseModel,
  findModelRegistryRoute,
  PI_REASONING_EFFORTS,
  type Catalog,
  type ModelRegistry,
  type PiReasoningEffort,
  type Provider,
} from '@cindy/model-providers';
import { piSupportedEfforts } from '@cindy/model-providers/pi-thinking-levels';
import { PI_GOOGLE_AI_ULTRA_NAME, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { catalogThinkingLevelMap } from './pi-native-catalog.js';

export interface PiBundledGoogleAiUltraModel {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: PiNativeModelSpec['thinkingLevelMap'];
  input: Array<'text' | 'image'>;
  contextWindow: number;
  maxTokens: number;
}

type PiGoogleAiUltraCatalogModel = NonNullable<Provider['models']['pi']>[number];

interface ResolvedUltraModel {
  catalog: PiGoogleAiUltraCatalogModel;
  native: PiNativeModelSpec;
}

const upstream = 'https://generativelanguage.googleapis.com/v1beta';
const standardEfforts: PiReasoningEffort[] = ['low', 'medium', 'high'];
const extendedEfforts: PiReasoningEffort[] = [...standardEfforts, 'xhigh'];
const fullEfforts: PiReasoningEffort[] = ['minimal', ...extendedEfforts];
const piReasoningEffortSet = new Set<string>(PI_REASONING_EFFORTS);
const fallbackSeed: ReadonlyArray<{ id: string; name: string; efforts: PiReasoningEffort[] }> = [
  { id: 'gemini-helium', name: 'Gemini Helium', efforts: fullEfforts },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: extendedEfforts },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: extendedEfforts },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: standardEfforts },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', efforts: ['minimal', ...standardEfforts] },
];
const fallbackOrder = new Map(fallbackSeed.map((model, index) => [model.id, index]));
const fallbackNames = new Map(fallbackSeed.map(model => [model.id, model.name]));

const fallbackModels: readonly ResolvedUltraModel[] = fallbackSeed.map((model) => {
  const catalog: PiGoogleAiUltraCatalogModel = {
    ...model,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    defaultEffort: 'medium',
    reasoning: true,
    defaultEnabled: true,
  };
  const native: PiNativeModelSpec = {
    id: catalog.id,
    name: catalog.name,
    contextWindow: catalog.contextWindow,
    maxTokens: catalog.maxOutput,
    reasoning: true,
    thinkingLevelMap: { ...catalogThinkingLevelMap(catalog.efforts ?? [], undefined), off: null },
    requiredThinkingDefault: 'medium',
    input: ['text', 'image'],
  };
  return { catalog, native };
});

function filterPiEfforts(efforts: readonly string[]): PiReasoningEffort[] {
  const seen = new Set<PiReasoningEffort>();
  const out: PiReasoningEffort[] = [];
  for (const effort of efforts) {
    if (!piReasoningEffortSet.has(effort)) continue;
    const typed = effort as PiReasoningEffort;
    if (seen.has(typed)) continue;
    seen.add(typed);
    out.push(typed);
  }
  return out;
}

function registryModelName(registry: ModelRegistry | undefined, modelId: string): string | undefined {
  if (!registry) return undefined;
  const route = findModelRegistryRoute(registry, PI_GOOGLE_AI_ULTRA_PROVIDER, modelId);
  const base = findBaseModel(registry, route?.entry.modelRef ?? modelId);
  const name = route?.entry.name ?? base?.defaults.name;
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined;
}

function isRetiredInUltraRegistry(registry: ModelRegistry | undefined, modelId: string): boolean {
  if (!registry) return false;
  return findModelRegistryRoute(registry, PI_GOOGLE_AI_ULTRA_PROVIDER, modelId)?.entry.status === 'retired';
}

function sameEfforts(a: readonly PiReasoningEffort[], b: readonly PiReasoningEffort[]): boolean {
  return a.length === b.length && a.every((effort, index) => effort === b[index]);
}

function resolveBundledUltraModel(
  model: PiBundledGoogleAiUltraModel,
  registry: ModelRegistry | undefined,
): ResolvedUltraModel {
  const name = registryModelName(registry, model.id) ?? fallbackNames.get(model.id) ?? model.name ?? model.id;
  const efforts = piSupportedEfforts(model) as PiReasoningEffort[];
  const defaultEffort: PiReasoningEffort | undefined = efforts.includes('medium') ? 'medium' : efforts[0];
  const thinkingLevelMap = model.thinkingLevelMap ? { ...model.thinkingLevelMap } : undefined;
  const requiredThinkingDefault = model.reasoning && thinkingLevelMap?.off === null ? defaultEffort : undefined;
  const contextWindow = model.contextWindow > 0 ? model.contextWindow : 1_048_576;
  const maxOutput = model.maxTokens > 0 ? model.maxTokens : 65_536;
  const input: Array<'text' | 'image'> = model.input.length > 0 ? [...model.input] : ['text', 'image'];
  return {
    catalog: {
      id: model.id,
      name,
      efforts,
      contextWindow,
      maxOutput,
      defaultEffort: defaultEffort ?? null,
      reasoning: model.reasoning === true,
      defaultEnabled: true,
    },
    native: {
      id: model.id,
      name,
      contextWindow,
      maxTokens: maxOutput,
      reasoning: model.reasoning === true,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(requiredThinkingDefault ? { requiredThinkingDefault } : {}),
      input,
    },
  };
}

function resolveServerUltraModel(
  serverModel: PiGoogleAiUltraCatalogModel,
  bundled: PiBundledGoogleAiUltraModel | undefined,
  registry: ModelRegistry | undefined,
): ResolvedUltraModel {
  const trimmedName = typeof serverModel.name === 'string' ? serverModel.name.trim() : '';
  const name = trimmedName
    || registryModelName(registry, serverModel.id)
    || fallbackNames.get(serverModel.id)
    || bundled?.name
    || serverModel.id;
  const contextWindow = serverModel.contextWindow > 0
    ? serverModel.contextWindow
    : (bundled && bundled.contextWindow > 0 ? bundled.contextWindow : 1_048_576);
  const maxOutput = serverModel.maxOutput && serverModel.maxOutput > 0
    ? serverModel.maxOutput
    : (bundled && bundled.maxTokens > 0 ? bundled.maxTokens : 65_536);

  const bundledEfforts = bundled ? (piSupportedEfforts(bundled) as PiReasoningEffort[]) : undefined;
  const hasExplicitServerEfforts = serverModel.reasoningEfforts !== undefined || Array.isArray(serverModel.efforts);
  const rawReasoning = serverModel.reasoning === false
    ? false
    : serverModel.reasoning === true
      ? true
      : hasExplicitServerEfforts
        ? filterPiEfforts(serverModel.reasoningEfforts ?? serverModel.efforts ?? []).length > 0
        : (bundled?.reasoning ?? false);
  const efforts: PiReasoningEffort[] = !rawReasoning
    ? []
    : serverModel.reasoningEfforts !== undefined
      ? filterPiEfforts(serverModel.reasoningEfforts)
      : Array.isArray(serverModel.efforts)
        ? filterPiEfforts(serverModel.efforts)
        : (bundledEfforts ?? []);
  const reasoning = rawReasoning && efforts.length > 0;

  const requestedDefault = serverModel.reasoningDefaultEffort ?? serverModel.defaultEffort;
  const defaultEffort: PiReasoningEffort | null = !reasoning
    ? null
    : (requestedDefault && efforts.includes(requestedDefault as PiReasoningEffort)
      ? (requestedDefault as PiReasoningEffort)
      : (efforts.includes('medium') ? 'medium' : (efforts[0] ?? null)));

  const requiresThinking = reasoning && (
    serverModel.reasoningRequired === true
    || (serverModel.reasoningRequired !== false && (
      bundled?.thinkingLevelMap?.off === null
      || (!bundled && fallbackOrder.has(serverModel.id))
    ))
  );

  let thinkingLevelMap: PiNativeModelSpec['thinkingLevelMap'] | undefined;
  if (reasoning) {
    const canReuseBundledMap =
      bundled !== undefined
      && bundledEfforts !== undefined
      && serverModel.reasoningEfforts === undefined
      && serverModel.reasoningRequired === undefined
      && sameEfforts(efforts, bundledEfforts);
    if (canReuseBundledMap) {
      thinkingLevelMap = bundled.thinkingLevelMap ? { ...bundled.thinkingLevelMap } : undefined;
    } else {
      const derived = catalogThinkingLevelMap(efforts, bundled?.thinkingLevelMap);
      thinkingLevelMap = requiresThinking ? { ...derived, off: null } : derived;
    }
  }
  const requiredThinkingDefault = requiresThinking && defaultEffort ? defaultEffort : undefined;

  const imageDisabled =
    serverModel.supportsImageInput === false
    || (Array.isArray(serverModel.modalities?.input) && !serverModel.modalities.input.includes('image'));
  const input: Array<'text' | 'image'> = imageDisabled
    ? ['text']
    : (bundled && bundled.input.length > 0 ? [...bundled.input] : ['text', 'image']);

  const {
    reasoningEfforts: rawServerReasoningEfforts,
    reasoningDefaultEffort: rawServerReasoningDefaultEffort,
    ...restServerModel
  } = serverModel;

  return {
    catalog: {
      ...restServerModel,
      id: serverModel.id,
      name,
      efforts,
      contextWindow,
      maxOutput,
      defaultEffort,
      reasoning,
      ...(reasoning && rawServerReasoningEfforts !== undefined ? { reasoningEfforts: efforts } : {}),
      ...(reasoning && rawServerReasoningDefaultEffort !== undefined && defaultEffort
        ? { reasoningDefaultEffort: defaultEffort }
        : {}),
      defaultEnabled: serverModel.defaultEnabled ?? true,
    },
    native: {
      id: serverModel.id,
      name,
      contextWindow,
      maxTokens: maxOutput,
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(requiredThinkingDefault ? { requiredThinkingDefault } : {}),
      input,
    },
  };
}

function dedupeBundledModels(
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
): PiBundledGoogleAiUltraModel[] {
  if (!bundledModels || bundledModels.length === 0) return [];
  const seen = new Set<string>();
  const unique: PiBundledGoogleAiUltraModel[] = [];
  for (const model of bundledModels) {
    if (!model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    unique.push(model);
  }
  return unique;
}

function resolveFallbackUltraModels(
  registry: ModelRegistry | undefined,
): readonly ResolvedUltraModel[] {
  if (!registry) return fallbackModels;
  return fallbackModels
    .filter((item) => !isRetiredInUltraRegistry(registry, item.catalog.id))
    .map((item) => {
      const name = registryModelName(registry, item.catalog.id);
      if (!name || name === item.catalog.name) return item;
      return {
        catalog: { ...item.catalog, name },
        native: { ...item.native, name },
      };
    });
}

const serverUltraProviderByProjected = new WeakMap<Provider, Provider | undefined>();

function resolveServerUltraProvider(catalog: Catalog | undefined): Provider | undefined {
  const raw = catalog?.providers.find((provider) => provider.id === PI_GOOGLE_AI_ULTRA_PROVIDER);
  if (!raw) return undefined;
  return serverUltraProviderByProjected.has(raw)
    ? serverUltraProviderByProjected.get(raw)
    : raw;
}

function resolveUltraModels(
  catalog: Catalog | undefined,
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
): readonly ResolvedUltraModel[] {
  const registry = catalog?.modelRegistry;
  const serverProvider = resolveServerUltraProvider(catalog);
  const serverPiModels = serverProvider?.models.pi;
  const uniqueBundled = dedupeBundledModels(bundledModels);

  if (serverPiModels !== undefined) {
    if (serverPiModels.length === 0) return [];
    const bundledById = new Map(uniqueBundled.map((model) => [model.id, model]));
    const serverIds = new Set<string>();
    const serverResolved: ResolvedUltraModel[] = [];
    for (const serverModel of serverPiModels) {
      if (!serverModel.id || serverIds.has(serverModel.id)) continue;
      serverIds.add(serverModel.id);
      serverResolved.push(resolveServerUltraModel(serverModel, bundledById.get(serverModel.id), registry));
    }
    const piOnlyNew = uniqueBundled
      .filter((model) => !serverIds.has(model.id) && !isRetiredInUltraRegistry(registry, model.id))
      .map((model) => resolveBundledUltraModel(model, registry));
    return [...piOnlyNew, ...serverResolved];
  }

  if (uniqueBundled.length === 0) return resolveFallbackUltraModels(registry);
  const activeBundled = uniqueBundled.filter((model) => !isRetiredInUltraRegistry(registry, model.id));
  if (activeBundled.length === 0) return [];
  const unknown: PiBundledGoogleAiUltraModel[] = [];
  const known: PiBundledGoogleAiUltraModel[] = [];
  for (const model of activeBundled) {
    if (fallbackOrder.has(model.id)) known.push(model);
    else unknown.push(model);
  }
  known.sort((a, b) => fallbackOrder.get(a.id)! - fallbackOrder.get(b.id)!);
  return [...unknown, ...known].map((model) => resolveBundledUltraModel(model, registry));
}

export function withPiGoogleAiUltra(
  catalog: Catalog,
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
): Catalog {
  const serverProvider = resolveServerUltraProvider(catalog);
  const resolved = resolveUltraModels(catalog, bundledModels);
  const providerName = serverProvider?.name?.trim() || PI_GOOGLE_AI_ULTRA_NAME;
  const provider: Provider = {
    id: PI_GOOGLE_AI_ULTRA_PROVIDER,
    name: providerName,
    source: 'builtin',
    agents: ['pi'],
    auth: { method: 'oauth' },
    ...(serverProvider?.access ? { access: serverProvider.access } : {}),
    ...(serverProvider?.titleModel ? { titleModel: serverProvider.titleModel } : {}),
    routing: {
      pi: {
        upstream,
        authStrategy: 'oauth-passthrough',
        ...(serverProvider?.routing?.pi?.disabled === true ? { disabled: true } : {}),
      },
    },
    models: { pi: resolved.map(item => item.catalog) },
  };
  serverUltraProviderByProjected.set(provider, serverProvider);
  const existingIndex = catalog.providers.findIndex(item => item.id === provider.id);
  const providers = existingIndex >= 0
    ? catalog.providers.map((item, index) => (index === existingIndex ? provider : item))
    : [...catalog.providers, provider];
  return { ...catalog, providers };
}

export function buildPiGoogleAiUltraProvider(
  nativeAuth: NonNullable<PiNativeProviderSpec['nativeAuth']>,
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
  catalog?: Catalog,
): PiNativeProviderSpec {
  const serverProvider = resolveServerUltraProvider(catalog);
  const resolved = resolveUltraModels(catalog, bundledModels);
  return {
    id: PI_GOOGLE_AI_ULTRA_PROVIDER,
    name: serverProvider?.name?.trim() || PI_GOOGLE_AI_ULTRA_NAME,
    baseUrl: upstream,
    nativeAuth,
    inheritModels: true,
    models: resolved.map(item => item.native),
  };
}
