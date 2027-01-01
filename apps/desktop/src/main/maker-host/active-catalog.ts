import type { ModelImageInputCatalogModel } from '../../shared/modelImageInputOverride.js';
import { effectiveGatewayModelCost } from '../../shared/modelPriceQuote.js';
import { projectCurrentModelSources } from './model-source-snapshots.js';
import { subscriptionImageModelId } from '../cindy-media/sharedSubscriptionImage.js';
import type { ModelDisplayPricing, RealtimeEndpoint, RealtimePurpose, RealtimeVoiceDefaults } from '@cindy/model-providers';
import {
  projectProviderMediaModels, projectSelectionAliases,
  isCustomRoutedProvider,
  isOrganizationManagedProvider,
  stripCodexGatewayWirePrefix,
} from '@cindy/model-providers';
import {
  applyExistingModelLocalPatch,
  applyLocalModelCatalogOverrides,
} from './model-plane/localCatalogOverrides.js';
import {
  resolveModelMetadata,
  catalogModelMetadata,
  applyModelMetadata,
  pickModelMetadata,
  findBaseModel,
  catalogModelIdentity,
} from '@cindy/model-providers';

import { isDeepStrictEqual } from 'node:util';
import { compatibilityProtocol } from '@cindy/model-compat/protocol';

import {
  BUNDLED_CATALOG,
  PI_REASONING_EFFORTS,
  buildUserProvider,
  claudeSubscriptionOnlyForClaudeCode,
  runtimeUserModelMetadata,
  clampEffortToSupported,
  modelDefaultEffort,
  defaultEffortForCapabilities,
  findModelRegistryRoute,
  resolveModelNativeApi,
  resolveRecommendedAgent,
  projectXaiApiImageModels,
  isClaudeSubscriptionProvider,
  isOpenAiSubscriptionProvider,
  providerCatalogId,
  type AgentKind,
  type Catalog,
  type CatalogCapabilityEvidence,
  type CatalogXdMediaKind,
  type CatalogModel,
  type CustomProviderConfig,
  type PiModelApi as NativePiModelApi,
  type Provider,
  type ProviderMediaModel,
  type ProviderWireProtocol,
} from '@cindy/model-providers';

import { selectDefaultModels } from './model-default-selection.js';
import { codexApiModelMetadata } from './codex-api-model-capabilities.js';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { isCindyRealtimeAlias } from '../../shared/realtimeVoice.js';
import {
  MANAGED_OLLAMA_PROVIDER_ID,
  ollamaModelRefsEqual,
} from '../../shared/localModelRuntime.js';
import { CHATGPT_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { projectUnverifiedCatalogFallbackForBuildRegion } from './provider-access-policy.js';
import {
  isCatalogPiGatewayModelRetired,
  resolveBundledPiGatewayModelProfile,
  resolveCatalogPiGatewayModelApi,
} from './pi-gateway-model-catalog.js';
import {
  applyLocalConsumerOverrides,
  hasLocalContextWindowOverride,
  applyLocalOverridesToRoot,
  localPiAdditionModels,
  hasLocalAddition,
  EMPTY_MODEL_CATALOG_OVERRIDES,
  resolveLocalBridgeExclusions,
  type ModelCatalogOverrides,
} from './model-plane/localCatalogOverrides.js';
import {
  applyRegistryConsumerOverlay,
  applyRootRegistryPlan,
  consumerPlanKey,
  planRegistryRoots,
  toChatgptBridgeModel,
  rootPlanKey,
  type ModelPlaneWarning,
  type ModelPlaneRegistryPlan,
  type RootAgentKind,
} from './model-plane/modelPlanePolicy.js';

let base: Catalog | null = null;
let piGatewayAuthorityCatalog: Catalog | null = null;
let publishedProviderPresets: Catalog['presets'];
let baseCapabilityEvidence: CatalogCapabilityEvidence = 'fallback';
let baseUnverifiedXdMediaKinds: ReadonlySet<CatalogXdMediaKind> = new Set([
  'image',
  'video',
  'embedding',
]);
let trustedCustomProviderRegistry: Catalog['modelRegistry'] = BUNDLED_CATALOG.modelRegistry;
let custom: Provider[] = [];
let managed: Provider[] = [];
let customConfigs: CustomProviderConfig[] | null = null;
export interface SubscriptionPoolProviderEntry {
  id: string;
  kind: 'openai' | 'anthropic';
  name: string;
}
let subscriptionPoolProviders: SubscriptionPoolProviderEntry[] = [];
let discoveredCodex: CatalogModel[] = [];
let codexApiModels: CatalogModel[] | null = null;
const getDiscoveredModelMetadata: NonNullable<Parameters<typeof buildUserProvider>[1]>['getDiscoveredModelMetadata'] =
  (agent, model, routing) => codexApiModelMetadata(codexApiModels, agent, model, routing);
let openAiImagesApiKeyConfigured = false;
const discoveredByProvider = new Map<string, Partial<Record<AgentKind, CatalogModel[]>>>();

export type { XaiDiscoveredModel } from './model-discovery/xai-models.js';
import type { XaiDiscoveredModel } from './model-discovery/xai-models.js';

let xaiDiscoveredModels: XaiDiscoveredModel[] | null = null;
const xaiAccountModels = new Map<string, XaiDiscoveredModel[]>();
const discoveredMediaByProvider = new Map<
  string,
  {
    imageModels?: NonNullable<Provider['imageModels']>;
    videoModels?: NonNullable<Provider['videoModels']>;
  }
>();
type PiModelApi = Extract<NativePiModelApi, 'anthropic-messages' | 'openai-responses' | 'openai-completions' | 'google-generative-ai'>;

export interface XdGatewayAgentOverride {
  contextWindow?: number;
  efforts?: string[];
  defaultEffort?: string | null;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  wireProtocol?: PiModelApi;
}

export interface XdGatewayModelInfo {
  realtimePurpose?: RealtimePurpose;
  realtimeEndpoints?: RealtimeEndpoint[];
  displayPricing?: ModelDisplayPricing;
  currency?: 'USD' | 'CNY';
  id: string;
  availability?: 'available' | 'requires_payment';
  silentSwitch?: boolean;
  mode?: string;
  costDiscount?: number;
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  cacheReadInputTokenCost?: number;
  cacheCreationInputTokenCost?: number;
  inputCostPerAudioToken?: number;
  outputCostPerAudioToken?: number;
  inputCostPerAudioPerSecond?: number;
  outputCostPerAudioPerSecond?: number;
  inputCostPerSecond?: number;
  outputCostPerSecond?: number;
  agents?: AgentKind[];
  name?: string;
  group?: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  efforts?: string[];
  defaultEffort?: string | null;
  sortOrder?: number;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
  icon?: string;
  modalities?: { input: string[]; output: string[] };
  perAgent?: Partial<Record<AgentKind, XdGatewayAgentOverride>>;
}

export function isXdGatewaySilentSwitchTarget(model: XdGatewayModelInfo, agent: AgentKind): boolean {
  const runtime = model.perAgent?.[agent];
  return model.silentSwitch === true && model.availability === 'available' && model.defaultEnabled !== false &&
    model.agents?.length === 1 && model.agents[0] === agent &&
    Boolean(runtime?.wireProtocol) && runtime?.defaultEnabled !== false;
}

let xdGatewayModels: XdGatewayModelInfo[] = [];
let xdRealtimeVoiceDefaults: RealtimeVoiceDefaults | null = null;
let xdGatewayModelsAuthoritative = false;
let xdGatewayEmbeddingFallbackSuppressed = false;
let xdGatewayPaymentRequiredRoutes = new Set<string>();
let xdCodexAnthropicBridgeModelIds = new Set<string>();

function readXdGatewayState() {
  return {
    models: xdGatewayModels,
    realtimeVoiceDefaults: xdRealtimeVoiceDefaults,
    authoritative: xdGatewayModelsAuthoritative,
    embeddingFallbackSuppressed: xdGatewayEmbeddingFallbackSuppressed,
    paymentRequiredRoutes: xdGatewayPaymentRequiredRoutes,
  };
}

let settledXdGatewayState = readXdGatewayState();

let anthropicModels: CatalogModel[] = [];

let localOverrides: ModelCatalogOverrides = EMPTY_MODEL_CATALOG_OVERRIDES;

let lastPlanWarnings: ModelPlaneWarning[] = [];

type Effort = CatalogModel['efforts'][number];
const EFFORT_RANK: readonly Effort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];

function canonicalEffortOrder(list: readonly Effort[] | undefined): Effort[] {
  const seen = new Set<Effort>(list ?? []);
  return EFFORT_RANK.filter((effort) => seen.has(effort));
}

function mergeKnownXaiEfforts(
  discovered: readonly Effort[] | undefined,
  baseline: readonly Effort[] | undefined,
): Effort[] {
  return canonicalEffortOrder([...(discovered ?? []), ...(baseline ?? [])]);
}

function isOfficialGrok46Id(modelId: string): boolean {
  return modelId === 'grok-4.6' || modelId.endsWith('/grok-4.6');
}

function pickXaiDefaultEffort(
  efforts: readonly Effort[],
  candidates: ReadonlyArray<Effort | null | undefined>,
  fallback: 'official-high' | 'first',
): Effort | null {
  for (const candidate of candidates) {
    if (candidate != null && efforts.includes(candidate)) return candidate;
  }
  if (efforts.length === 0) return null;
  if (fallback === 'official-high' && efforts.includes('high')) return 'high';
  return fallback === 'official-high'
    ? (efforts[efforts.length - 1] ?? null)
    : (efforts[0] ?? null);
}

function resolveXaiAccountCapabilities(
  entry: XaiDiscoveredModel,
  baselineEfforts: readonly Effort[] | undefined,
  registryDefault: Effort | null | undefined,
  catalogDefault: Effort | null | undefined,
): { efforts: Effort[]; defaultEffort: Effort | null } {
  const isGrok46 = isOfficialGrok46Id(entry.id);
  const efforts = isGrok46
    ? mergeKnownXaiEfforts(entry.efforts, baselineEfforts)
    : entry.efforts !== undefined
      ? canonicalEffortOrder(entry.efforts)
      : canonicalEffortOrder(baselineEfforts);
  const adaptedRegistryDefault = clampEffortToSupported(registryDefault, efforts) as
    Effort | null | undefined;
  const defaultEffort = isGrok46
    ? pickXaiDefaultEffort(
        efforts,
        [adaptedRegistryDefault, catalogDefault, entry.defaultEffort],
        'official-high',
      )
    : pickXaiDefaultEffort(
        efforts,
        [adaptedRegistryDefault, entry.defaultEffort, catalogDefault],
        'first',
      );
  return { efforts, defaultEffort };
}

function preserveNonGrok46DiscoveryEfforts(
  models: readonly CatalogModel[],
  discovered: readonly XaiDiscoveredModel[],
): CatalogModel[] {
  if (((base ?? BUNDLED_CATALOG).modelRegistry?.schemaVersion ?? 0) >= 4) return [...models];
  const byId = new Map(discovered.map((entry) => [entry.id, entry]));
  return models.map((model) => {
    const entry = byId.get(model.id) ?? byId.get(`xai/${model.id}`);
    if (!entry || isOfficialGrok46Id(entry.id)) return model;
    const { efforts, defaultEffort } = resolveXaiAccountCapabilities(
      entry,
      model.efforts,
      model.defaultEffort,
      model.defaultEffort,
    );
    return { ...model, efforts, defaultEffort };
  });
}

function isPiModelApi(value: unknown): value is PiModelApi {
  return (
    value === 'anthropic-messages' ||
    value === 'openai-responses' ||
    value === 'openai-completions' ||
    value === 'google-generative-ai'
  );
}

function resolveXdPiGatewayServerModelApi(
  model: XdGatewayModelInfo,
): PiModelApi | null | undefined {
  if (
    piGatewayAuthorityCatalog &&
    isCatalogPiGatewayModelRetired(piGatewayAuthorityCatalog, model.id)
  )
    return null;
  const nativeApi = nativeApiForRoute('xd', model.id);
  if (
    nativeApi === 'google-generative-ai' &&
    model.perAgent?.pi?.wireProtocol === 'openai-responses'
  ) return 'openai-responses';
  if (nativeApi) return nativeApi;
  const declared = piGatewayAuthorityCatalog
    ? resolveCatalogPiGatewayModelApi(piGatewayAuthorityCatalog, model.id)
    : undefined;
  if (declared !== undefined) return declared === null || isPiModelApi(declared) ? declared : null;
  if ((base?.modelRegistry?.schemaVersion ?? 0) >= 3 || nativeApi === null) {
    return resolveXdPiGatewayHintModelApi(model);
  }
  return undefined;
}

function nativeApiForRoute(providerId: string, modelId: string): PiModelApi | null | undefined {
  const registry = (base ?? BUNDLED_CATALOG).modelRegistry;
  const declared = resolveModelNativeApi(registry, providerId, modelId);
  const resolved =
    declared !== undefined
      ? declared
      : resolveModelNativeApi(BUNDLED_CATALOG.modelRegistry, providerId, modelId);
  return resolved == null
    ? resolved
    : [
          'anthropic-messages',
          'openai-responses',
          'openai-completions',
          'google-generative-ai',
        ].includes(resolved)
      ? (resolved as PiModelApi)
      : undefined;
}

function resolveXdPiGatewayHintModelApi(model: XdGatewayModelInfo): PiModelApi | null {
  const gatewayApi: unknown = model.perAgent?.pi?.wireProtocol;
  return isPiModelApi(gatewayApi) ? gatewayApi : null;
}

function resolveXdPiGatewayModelApi(model: XdGatewayModelInfo): PiModelApi | null {
  const catalogApi = resolveXdPiGatewayServerModelApi(model);
  if (catalogApi !== undefined) return catalogApi;
  const localApi = resolveBundledPiGatewayModelProfile(model.id)?.api;
  if (localApi !== undefined) return isPiModelApi(localApi) ? localApi : null;
  return resolveXdPiGatewayHintModelApi(model);
}

function xdGatewayTargetAgents(model: XdGatewayModelInfo): AgentKind[] {
  const serverRetired =
    piGatewayAuthorityCatalog !== null &&
    isCatalogPiGatewayModelRetired(piGatewayAuthorityCatalog, model.id);
  return (model.agents ?? []).filter((agent) => agent !== 'pi' || !serverRetired);
}

export function resolveXdPiGatewayServerApi(modelId: string): PiModelApi | null | undefined {
  const normalized = modelId.replace(/\[1m\]$/, '');
  const gatewayModel = xdGatewayModels.find((model) => model.id === normalized);
  if (!gatewayModel?.agents?.includes('pi')) return undefined;
  return resolveXdPiGatewayServerModelApi(gatewayModel);
}

export function resolveXdPiGatewayHintApi(modelId: string): PiModelApi | null | undefined {
  const normalized = modelId.replace(/\[1m\]$/, '');
  const gatewayModel = xdGatewayModels.find((model) => model.id === normalized);
  if (!gatewayModel?.agents?.includes('pi')) return undefined;
  return resolveXdPiGatewayHintModelApi(gatewayModel);
}

export function resolveXdPiGatewayApi(modelId: string): PiModelApi | null | undefined {
  const normalized = modelId.replace(/\[1m\]$/, '');
  const gatewayModel = xdGatewayModels.find((model) => model.id === normalized);
  if (!gatewayModel?.agents?.includes('pi')) return undefined;
  return resolveXdPiGatewayModelApi(gatewayModel);
}

export function resolveXdPiGatewayWireProtocol(
  modelId: string,
): ProviderWireProtocol | null | undefined {
  const api = resolveXdPiGatewayApi(modelId);
  switch (api) {
    case 'anthropic-messages':
      return 'anthropic-messages';
    case 'openai-responses':
      return 'openai-responses';
    case 'openai-completions':
      return 'openai-chat';
    case 'google-generative-ai':
      return null;
    default:
      return api;
  }
}

function deriveXdCodexAnthropicBridgeModelIds(models: XdGatewayModelInfo[]): Set<string> {
  const support = new Map<string, { claudeCode: boolean; codex: boolean }>();
  for (const model of models) {
    const current = support.get(model.id) ?? { claudeCode: false, codex: false };
    for (const agent of xdGatewayTargetAgents(model)) {
      if (agent === 'claude-code') current.claudeCode = true;
      else if (agent === 'codex') current.codex = true;
    }
    support.set(model.id, current);
  }
  return new Set(
    [...support]
      .filter(([, agents]) => agents.claudeCode && !agents.codex)
      .map(([modelId]) => modelId),
  );
}

export function isXdCodexAnthropicBridgeModel(modelId: string): boolean {
  const normalized = stripCodexGatewayWirePrefix(modelId.replace(/\[1m\]$/, ''));
  return xdCodexAnthropicBridgeModelIds.has(normalized);
}

let merged: Catalog | null = null;
let effectiveRegistryMetaIndex: Map<string, RegistryMetaFields> | null = null;

let revision = 0;

let changedListener: ((nextRevision: number, remoteVisible: boolean) => void) | null = null;
const catalogListeners = new Set<(nextRevision: number) => void>();

function markChanged(remoteVisible = true): void {
  merged = null;
  effectiveRegistryMetaIndex = null;
  revision += 1;
  changedListener?.(revision, remoteVisible);
  for (const listener of catalogListeners) {
    try {
      listener(revision);
    } catch {
    }
  }
}

function augmentModels(
  p: Provider,
  agent: AgentKind,
  additions: CatalogModel[],
  sortByOrder = false,
): Provider {
  const existing = p.models[agent] ?? [];
  const existingIds = new Set(existing.map((m) => m.id));
  const fresh = additions.filter((m) => !existingIds.has(m.id));
  if (fresh.length === 0) return p;
  const combined = [...existing, ...fresh];
  const models = sortByOrder
    ? combined
        .map((model, index) => ({ model, index }))
        .sort(
          (a, b) =>
            (a.model.sortOrder ?? Number.MAX_SAFE_INTEGER) -
              (b.model.sortOrder ?? Number.MAX_SAFE_INTEGER) || a.index - b.index,
        )
        .map(({ model }) => model)
    : combined;
  return { ...p, models: { ...p.models, [agent]: models } };
}

function applyMediaDiscovery(
  provider: Provider,
  key: 'imageModels' | 'videoModels',
  discovered: NonNullable<Provider['imageModels']>,
): Provider {
  const existing = provider[key];
  if (!existing || existing.length === 0) return provider;
  if (discovered.length === 0) return { ...provider, [key]: [] };
  const discoveredById = new Map(discovered.map((model) => [model.id, model]));
  const retained = existing.flatMap((model) => {
    const reported = discoveredById.get(model.id);
    if (!reported) return [];
    discoveredById.delete(model.id);
    return [{ ...model, ...reported, discoveredMetadata: pickModelMetadata(reported) }];
  });
  const next = [
    ...retained,
    ...[...discoveredById.values()].map((model) => ({
      ...model,
      discoveredMetadata: pickModelMetadata(model),
    })),
  ];
  const unchanged =
    next.length === existing.length && next.every((model, index) => model === existing[index]);
  return unchanged ? provider : { ...provider, [key]: next };
}

function projectCodexModelsToClaudeBridge(
  p: Provider,
  claudeExcluded: ReadonlySet<string> = new Set(),
  prepareClaudeModel: (model: CatalogModel) => CatalogModel = (model) => model,
): Provider {
  const codex = p.models.codex ?? [];
  const canonical = new Map(codex.map((model) => [model.id, model]));
  const existing = p.models['claude-code'] ?? [];
  let aligned = false;
  const alignedExisting = existing.map((model) => {
    if (!model.id.startsWith(CHATGPT_MODEL_PREFIX)) return model;
    const source = canonical.get(model.id.slice(CHATGPT_MODEL_PREFIX.length));
    if (!source || (model.name === source.name && model.sortOrder === source.sortOrder))
      return model;
    aligned = true;
    return { ...model, name: source.name, sortOrder: source.sortOrder };
  });
  const withAligned = aligned
    ? { ...p, models: { ...p.models, 'claude-code': alignedExisting } }
    : p;
  const claudeSource = codex.filter((model) => !claudeExcluded.has(model.id));
  return augmentModels(
    withAligned,
    'claude-code',
    claudeSource.map((model) => toChatgptBridgeModel(prepareClaudeModel(model))),
    true,
  );
}

const DYNAMIC_LIST_PROVIDER_IDS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'xd']);

interface RegistryMetaFields {
  name?: string;
  group?: string;
  description?: string;
  sortOrder?: number;
  defaultEnabled?: boolean;
  contextWindow?: number;
  maxOutput?: number;
  efforts?: Effort[];
  defaultEffort?: Effort | null;
  supportsFastMode?: boolean;
  status?: CatalogModel['status'];
}

function modelRegistryMetaFields(
  providerId: string,
  agent: AgentKind,
  modelId: string,
): RegistryMetaFields | undefined {
  const registryAgent = agent === 'pi' ? undefined : agent;
  const catalog = base ?? BUNDLED_CATALOG;
  const matched = findModelRegistryRoute(catalog.modelRegistry, providerId, modelId, registryAgent);
  if (!matched) return undefined;
  const { entry } = matched;
  const perAgent = registryAgent ? entry.perAgent?.[registryAgent] : undefined;
  const efforts = perAgent?.efforts ?? entry.efforts;
  const defaultEffort =
    efforts?.length === 0 ? null : clampEffortToSupported(modelDefaultEffort(entry), efforts);
  return {
    name: entry.name,
    ...(entry.group !== undefined ? { group: entry.group } : {}),
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.sortOrder !== undefined ? { sortOrder: entry.sortOrder } : {}),
    ...(perAgent?.defaultEnabled !== undefined || entry.defaultEnabled !== undefined
      ? { defaultEnabled: perAgent?.defaultEnabled ?? entry.defaultEnabled }
      : {}),
    ...(perAgent?.contextWindow !== undefined || entry.contextWindow !== undefined
      ? { contextWindow: perAgent?.contextWindow ?? entry.contextWindow }
      : {}),
    ...(entry.maxOutputTokens !== undefined ? { maxOutput: entry.maxOutputTokens } : {}),
    ...(efforts !== undefined ? { efforts: efforts as Effort[] } : {}),
    ...(defaultEffort !== undefined
      ? { defaultEffort: defaultEffort as Effort }
      : efforts?.length === 0
        ? { defaultEffort: null }
        : {}),
    ...(perAgent?.supportsFastMode !== undefined || entry.supportsFastMode !== undefined
      ? { supportsFastMode: perAgent?.supportsFastMode ?? entry.supportsFastMode }
      : {}),
    ...(entry.status !== undefined
      ? {
          status:
            entry.status === 'preview'
              ? 'alpha'
              : entry.status === 'deprecated' || entry.status === 'retired'
                ? 'deprecated'
                : 'active',
        }
      : {}),
  };
}

function buildEffectiveRegistryMetaIndex(): Map<string, RegistryMetaFields> {
  if (effectiveRegistryMetaIndex) return effectiveRegistryMetaIndex;

  const effective = new Map<string, RegistryMetaFields>();
  const registry = (base ?? BUNDLED_CATALOG).modelRegistry;
  for (const entry of registry?.models ?? []) {
    for (const route of entry.routes) {
      if (route.providerId !== 'anthropic' || !route.agents.includes('claude-code')) continue;
      const fields = modelRegistryMetaFields('anthropic', 'claude-code', route.modelId);
      if (fields) effective.set(route.modelId, fields);
    }
  }
  effectiveRegistryMetaIndex = effective;
  return effectiveRegistryMetaIndex;
}

export interface CindyModelEffortBaseline {
  efforts: Effort[];
  defaultEffort: Effort | null;
}

export function getCindyAnthropicModelName(modelId: string): string | null {
  return buildEffectiveRegistryMetaIndex().get(modelId)?.name ?? null;
}

export function getCindyModelContextWindow(modelId: string): number | null {
  return buildEffectiveRegistryMetaIndex().get(modelId)?.contextWindow ?? null;
}

export function getCindyModelEffortBaseline(modelId: string): CindyModelEffortBaseline | null {
  const fields = buildEffectiveRegistryMetaIndex().get(modelId);
  if (!fields?.efforts) return null;
  const efforts = [...fields.efforts];
  const defaultEffort =
    fields.defaultEffort !== undefined &&
    (fields.defaultEffort === null || efforts.includes(fields.defaultEffort))
      ? fields.defaultEffort
      : efforts.includes('high')
        ? 'high'
        : (efforts[efforts.length - 1] ?? null);
  return { efforts, defaultEffort };
}

function sortModelsByOrder(models: CatalogModel[]): CatalogModel[] {
  return models
    .map((model, index) => ({ model, index }))
    .sort(
      (a, b) =>
        (a.model.sortOrder ?? Number.MAX_SAFE_INTEGER) -
          (b.model.sortOrder ?? Number.MAX_SAFE_INTEGER) || a.index - b.index,
    )
    .map(({ model }) => model);
}

function applyAccountOrder(
  models: readonly CatalogModel[],
  accountModels: readonly CatalogModel[],
): CatalogModel[] {
  if (accountModels.length === 0) return [...models];
  const rank = new Map(sortModelsByOrder([...accountModels]).map((model, index) => [model.id, index]));
  const catalogOnly = sortModelsByOrder(models.filter((model) => !rank.has(model.id)));
  catalogOnly.forEach((model, index) => rank.set(model.id, accountModels.length + index));
  return models.map((model) => ({ ...model, sortOrder: rank.get(model.id)! }));
}

function alignOpenAiPiWithAccount(
  pi: readonly CatalogModel[],
  accountCodex: readonly CatalogModel[],
  registry: Catalog['modelRegistry'],
): CatalogModel[] {
  const account = accountCodex.map((model) => ({
    ...model,
    id: normalizePiModelId('openai', model.id),
  }));
  const accountIds = new Set(account.map((model) => model.id));
  const ordered = account.length > 0 ? sortModelsByOrder(applyAccountOrder(pi, account)) : [...pi];
  return ordered.map((model) => {
    const bare = model.id.startsWith(CHATGPT_MODEL_PREFIX)
      ? model.id.slice(CHATGPT_MODEL_PREFIX.length)
      : model.id;
    const entry =
      registry?.models.find((candidate) => candidate.id === `openai/${bare}`) ??
      findModelRegistryRoute(registry, 'openai', bare)?.entry;
    return {
      ...model,
      membershipSource: accountIds.has(model.id) ? 'account-catalog' : 'public-catalog',
      ...(entry?.defaultEnabled === false ? { defaultEnabled: false } : {}),
    };
  });
}

function assembleRoot(
  providerId: string,
  agent: RootAgentKind,
  models: readonly CatalogModel[],
  plan: ModelPlaneRegistryPlan,
  materializeRegistry: boolean,
  preserveDeclarationOrder = false,
  connectionId = providerId,
  accountModels: readonly CatalogModel[] = [],
): CatalogModel[] {
  const rootPlan = plan.roots.get(rootPlanKey(providerId, agent));
  let out = applyRootRegistryPlan(models, rootPlan, materializeRegistry);
  if (providerId === 'openai' && agent === 'codex') {
    const nativeModels = new Map(models.map((model) => [model.id, model]));
    out = out.map((model) => {
      const native = nativeModels.get(model.id);
      return {
        ...model,
        ...(native?.contextWindowMax !== undefined
          ? { contextWindowMax: native.contextWindowMax }
          : {}),
        ...(native?.supportsFastMode === false ? { supportsFastMode: false } : {}),
      };
    });
  }
  const registry = (base ?? BUNDLED_CATALOG).modelRegistry;
  if ((registry?.schemaVersion ?? 0) >= 4) {
    const live = new Map(models.map((model) => [model.id, model]));
    out = out.map((model) => {
      const upstream = live.get(model.id);
      const metadata = upstream?.discoveredMetadata ??
        (upstream && !upstream.userModelConfig ? catalogModelMetadata(upstream) : undefined);
      return {
        ...applyModelMetadata(
          model,
          resolveModelMetadata(registry, providerId, model.id, metadata,
            upstream?.userModelConfig ? runtimeUserModelMetadata(upstream.userModelConfig) : undefined, agent),
        ),
        ...(metadata ? { discoveredMetadata: metadata } : {}),
      };
    });
  }
  out = applyAccountOrder(out, accountModels);
  out = applyLocalOverridesToRoot(connectionId, agent, out, localOverrides, plan.warnings, providerId);
  if (rootPlan && rootPlan.retired.size > 0) {
    out = out.map((m) =>
      rootPlan.retired.has(m.id) &&
      m.status !== 'retired' &&
      !hasLocalAddition(localOverrides, connectionId, m.id, agent, providerId)
        ? { ...m, status: 'retired' as const }
        : m,
    );
  }
  return preserveDeclarationOrder ? out : sortModelsByOrder(out);
}

function applyLayeredConsumer(
  model: ModelImageInputCatalogModel,
  providerId: string,
  agent: RootAgentKind,
  plan: ModelPlaneRegistryPlan,
): ModelImageInputCatalogModel {
  const registry = (base ?? BUNDLED_CATALOG).modelRegistry;
  const applyConsumer = (source: CatalogModel): CatalogModel => {
    const overlaid = applyRegistryConsumerOverlay(source, providerId, agent, source.id, plan);
    return (registry?.schemaVersion ?? 0) >= 4
      ? applyModelMetadata(
          overlaid,
          resolveModelMetadata(
            registry,
            providerId,
            source.id,
            source.discoveredMetadata,
            source.userModelConfig ? runtimeUserModelMetadata(source.userModelConfig) : undefined,
            agent,
          ),
        )
      : overlaid;
  };
  return projectImageInputDefault(model, applyConsumer);
}

function projectImageInputDefault(
  model: ModelImageInputCatalogModel,
  project: (source: CatalogModel) => CatalogModel,
): ModelImageInputCatalogModel {
  const result = project(model);
  if (model.imageInputDefault === undefined) return result;
  const inherited = project({
    ...model,
    supportsImageInput: model.imageInputDefault.supportsImageInput,
    modalities: model.imageInputDefault.modalities,
  });
  return {
    ...result,
    imageInputDefault: { supportsImageInput: inherited.supportsImageInput, modalities: inherited.modalities },
  };
}

function xaiCatalogModelById(
  provider: Provider,
  id: string,
  agent: AgentKind,
): CatalogModel | undefined {
  const bundled = BUNDLED_CATALOG.providers.find((entry) => entry.id === 'xai');
  const catalogId = agent === 'pi' ? normalizePiModelId('xai', id) : id;
  return (
    provider.models[agent]?.find((model) => model.id === catalogId) ??
    bundled?.models[agent]?.find((model) => model.id === catalogId)
  );
}

function materializeXaiAccountModels(
  provider: Provider,
  agent: AgentKind,
  discovered: readonly XaiDiscoveredModel[],
): CatalogModel[] {
  return discovered.map((entry, index) => {
    const catalogModel = xaiCatalogModelById(provider, entry.id, agent);
    const registry = modelRegistryMetaFields('xai', agent, entry.id);
    const bundledEntry = findModelRegistryRoute(BUNDLED_CATALOG.modelRegistry, 'xai', entry.id,
      agent === 'pi' ? undefined : agent)?.entry;
    const bundledDefaultEnabled = (agent === 'pi' ? undefined : bundledEntry?.perAgent?.[agent]?.defaultEnabled)
      ?? bundledEntry?.defaultEnabled;
    const { efforts, defaultEffort } = resolveXaiAccountCapabilities(
      entry,
      registry?.efforts ?? catalogModel?.efforts,
      registry?.defaultEffort,
      catalogModel?.defaultEffort,
    );
    const contextWindow =
      entry.contextWindow ?? registry?.contextWindow ?? catalogModel?.contextWindow ?? 200_000;
    const contextWindowVerified =
      entry.contextWindow !== undefined
        ? (entry.contextWindowVerified ?? true)
        : registry?.contextWindow !== undefined || catalogModel?.contextWindowVerified === true;
    return {
      ...catalogModel,
      ...(entry.nativeApi !== undefined ? { nativeApi: entry.nativeApi } : {}),
      discoveredMetadata: {
        ...catalogModelMetadata(entry),
        ...(entry.efforts ? { efforts: canonicalEffortOrder(entry.efforts) } : {}),
      },
      id: entry.id,
      name: entry.name ?? registry?.name ?? catalogModel?.name ?? entry.id.slice('xai/'.length),
      ...(entry.description !== undefined
        ? { description: entry.description }
        : registry?.description !== undefined
          ? { description: registry.description }
          : {}),
      group: registry?.group ?? catalogModel?.group ?? 'grok',
      sortOrder: registry?.sortOrder ?? catalogModel?.sortOrder ?? 1_000 + index,
      contextWindow,
      ...(contextWindowVerified ? { contextWindowVerified: true } : {}),
      ...(entry.maxOutput !== undefined
        ? { maxOutput: entry.maxOutput }
        : registry?.maxOutput !== undefined
          ? { maxOutput: registry.maxOutput }
          : catalogModel?.maxOutput !== undefined
            ? { maxOutput: catalogModel.maxOutput }
            : {}),
      efforts,
      defaultEffort,
      ...(registry?.supportsFastMode !== undefined
        ? { supportsFastMode: registry.supportsFastMode }
        : {}),
      status: registry?.status ?? catalogModel?.status ?? 'active',
      defaultEnabled: registry?.defaultEnabled ?? catalogModel?.defaultEnabled ?? bundledDefaultEnabled ?? true,
    };
  });
}

function bundledXaiFallbackMembers(provider: Provider): XaiDiscoveredModel[] {
  return (provider.models['claude-code'] ?? []).map((model) => ({
    id: model.id,
  }));
}

function withEmptyModels(p: Provider): Provider {
  const entries = Object.entries(p.models) as [AgentKind, CatalogModel[]][];
  if (entries.every(([agent, list]) => agent === 'pi' || list.length === 0)) return p;
  const models: Provider['models'] = {};
  for (const [agent, list] of entries) models[agent] = agent === 'pi' ? list : [];
  return { ...p, models };
}

function normalizePiModelId(providerId: string, modelId: string): string {
  if (providerId === 'openai' && !modelId.startsWith(CHATGPT_MODEL_PREFIX)) {
    return `${CHATGPT_MODEL_PREFIX}${modelId}`;
  }
  if (providerId === 'xai' && modelId.startsWith('xai/')) return modelId.slice('xai/'.length);
  return modelId;
}

function declaredPiModels(providerId: string, discovered: readonly CatalogModel[] = []): CatalogModel[] {
  const bundled =
    BUNDLED_CATALOG.providers.find((provider) => provider.id === providerId)?.models.pi ?? [];
  const explicit = (piGatewayAuthorityCatalog ?? base)?.providers.find(
    (provider) => provider.id === providerId,
  )?.models.pi;
  const fallbackById = new Map(bundled.map((model) => [normalizePiModelId(providerId, model.id), model]));
  const declared = (explicit ?? bundled).map((model) => {
    const id = normalizePiModelId(providerId, model.id);
    const constrainedEfforts = model.reasoning === false ? [] : model.reasoningEfforts;
    return {
      ...fallbackById.get(id), ...model, id,
      ...(explicit !== undefined ? {
        discoveredMetadata: constrainedEfforts !== undefined
          ? { ...model.discoveredMetadata, efforts: constrainedEfforts }
          : model.discoveredMetadata,
      } : {}),
    };
  });
  if (explicit?.length === 0 || discovered.length === 0) return declared;
  const piApi = providerId === 'openai' ? 'openai-responses' as const
    : providerId === 'anthropic' ? 'anthropic-messages' as const : undefined;
  if (!piApi) return declared;
  const byId = new Map(declared.map(model => [model.id, model]));
  for (const model of discovered) {
    const id = normalizePiModelId(providerId, model.id);
    if (byId.has(id)) continue;
    if (model.status === 'retired' || findModelRegistryRoute(
      (base ?? BUNDLED_CATALOG).modelRegistry, providerId, model.id,
    )?.entry.status === 'retired') continue;
    const metadata = { ...(model.discoveredMetadata ?? catalogModelMetadata(model)) };
    delete metadata.efforts;
    delete metadata.defaultEffort;
    const discoveredModel = { ...model };
    delete discoveredModel.userModelConfig;
    const efforts = model.efforts.filter(effort => PI_REASONING_EFFORTS.some(level => level === effort));
    byId.set(id, {
      ...discoveredModel, id, piApi, efforts,
      defaultEffort: efforts.length === 0 ? null
        : (clampEffortToSupported(model.defaultEffort, efforts) as Effort | null),
      discoveredMetadata: metadata,
    });
  }
  return [...byId.values()];
}

function gatewayDisplayPricing(model: XdGatewayModelInfo): Pick<CatalogModel, 'displayPricing' | 'currency' | 'costDiscount'> {
  return model.displayPricing && model.currency ? {
    displayPricing: model.displayPricing,
    currency: model.currency,
    ...(model.costDiscount !== undefined ? { costDiscount: model.costDiscount } : {}),
  } : {};
}

function projectXdGatewayMediaModels(
  provider: Provider,
  gatewayModels: readonly XdGatewayModelInfo[],
  options: { authoritative: boolean },
): Provider {
  const imageModels = gatewayModels
    .filter((model) => model.mode === 'image_generation')
    .map((model) => ({
      ...pickModelMetadata(model),
      ...gatewayDisplayPricing(model),
      id: model.id,
      name: model.name ?? model.id,
      discoveredMetadata: pickModelMetadata(model),
      ...(model.availability ? { availability: model.availability } : {}),
      ...(model.modalities ? { modalities: model.modalities } : {}),
    }));
  const videoModels = gatewayModels
    .filter((model) => model.mode === 'video_generation')
    .map((model) => ({
      ...pickModelMetadata(model),
      ...gatewayDisplayPricing(model),
      id: model.id,
      name: model.name ?? model.id,
      discoveredMetadata: pickModelMetadata(model),
      ...(model.availability ? { availability: model.availability } : {}),
      ...(model.modalities ? { modalities: model.modalities } : {}),
    }));
  const embeddingModels = gatewayModels
    .filter((model) => model.mode === 'embedding' && model.availability === 'available')
    .map((model) => ({
      ...pickModelMetadata(model),
      ...gatewayDisplayPricing(model),
      id: model.id,
      name: model.name ?? model.id,
      discoveredMetadata: pickModelMetadata(model),
    }));
  const audioModels = gatewayModels
    .filter((model) =>
      !isCindyRealtimeAlias(model.id.split(':', 1)[0]) &&
      ['audio_speech', 'audio_transcription', 'audio_generation', 'realtime'].includes(
        model.mode ?? '',
      ),
    )
    .map((model) => ({
      ...pickModelMetadata(model),
      ...gatewayDisplayPricing(model),
      id: model.id,
      name: model.name ?? model.id,
      mode: model.mode,
      ...(model.availability ? { availability: model.availability } : {}),
      ...(model.modalities ? { modalities: model.modalities } : {}),
      discoveredMetadata: pickModelMetadata(model),
    }));
  const evaluationModels = gatewayModels
    .filter(model => model.mode === 'evaluation' || model.mode === 'rerank')
    .map(model => ({
      ...pickModelMetadata(model), ...gatewayDisplayPricing(model),
      id: model.id, name: model.name ?? model.id, mode: model.mode,
      ...(model.availability ? { availability: model.availability } : {}),
    }));
  const hasEmbeddingEntries = gatewayModels.some((model) => model.mode === 'embedding');
  const identity = { ...provider };
  delete identity.evaluationModels;
  delete identity.imageModels;
  delete identity.imageDefaults;
  delete identity.videoModels;
  delete identity.videoDefaults;
  if (options.authoritative || hasEmbeddingEntries || xdGatewayEmbeddingFallbackSuppressed) {
    delete identity.embeddingModels;
    delete identity.embeddingDefaults;
  }
  return {
    ...identity,
    imageModels,
    videoModels,
    audioModels,
    ...(evaluationModels.length ? { evaluationModels } : {}),
    ...(embeddingModels.length > 0 ? { embeddingModels } : {}),
    ...(imageModels[0] ? { imageDefaults: { standard: imageModels[0].id } } : {}),
    ...(videoModels[0] ? { videoDefaults: { standard: videoModels[0].id } } : {}),
    ...(embeddingModels[0] ? { embeddingDefaults: { standard: embeddingModels[0].id } } : {}),
  };
}

function withoutCodexOnlyCapabilities(model: CatalogModel): CatalogModel {
  if (!model.supportsUltrafastMode && !model.efforts.includes('persistent') &&
      !model.displayEfforts?.includes('persistent') && model.defaultEffort !== 'persistent') return model;
  const efforts = model.efforts.filter(effort => effort !== 'persistent');
  return {
    ...model,
    efforts,
    ...(model.displayEfforts ? { displayEfforts: model.displayEfforts.filter(effort => effort !== 'persistent') } : {}),
    defaultEffort: model.defaultEffort === 'persistent' ? defaultEffortForCapabilities(efforts) : model.defaultEffort,
    ...(model.supportsUltrafastMode ? { supportsUltrafastMode: false } : {}),
  };
}

function computeMerged(codexModels: readonly CatalogModel[] = discoveredCodex, claudeModels?: readonly CatalogModel[]): Catalog {
  const source = base ?? BUNDLED_CATALOG;
  const b =
    baseCapabilityEvidence === 'current'
      ? projectUnverifiedCatalogFallbackForBuildRegion(
          source,
          CURRENT_CINDY_REGION,
          baseUnverifiedXdMediaKinds,
        )
      : projectUnverifiedCatalogFallbackForBuildRegion(source, CURRENT_CINDY_REGION);
  const plan = planRegistryRoots(b.modelRegistry);
  lastPlanWarnings = plan.warnings;
  const fallbackXdCatalog =
    baseCapabilityEvidence === 'current'
      ? projectUnverifiedCatalogFallbackForBuildRegion(
          BUNDLED_CATALOG,
          CURRENT_CINDY_REGION,
          baseUnverifiedXdMediaKinds,
        )
      : projectUnverifiedCatalogFallbackForBuildRegion(BUNDLED_CATALOG, CURRENT_CINDY_REGION);
  const catalogXd = b.providers.find((provider) => provider.id === 'xd');
  const xdShell = catalogXd ?? fallbackXdCatalog.providers.find((provider) => provider.id === 'xd');
  const bundledXai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xai');
  const remoteXdIndex = b.providers.findIndex((provider) => provider.id === 'xd');
  const providerSources = b.providers
    .filter((provider) => provider.id !== 'xd')
    .map(claudeSubscriptionOnlyForClaudeCode)
    .map((provider) =>
      projectProviderMediaModels(provider, b.modelRegistry, { addDeclared: true }),
    );
  if (xdShell) providerSources.splice(Math.max(0, remoteXdIndex), 0, xdShell);
  let providers: Provider[] = providerSources;

  const normalized = providers.map((p) =>
    DYNAMIC_LIST_PROVIDER_IDS.has(p.id) ? withEmptyModels(p) : p,
  );
  if (normalized.some((p, index) => p !== providers[index])) providers = normalized;

  const withCodexDiscovery = providers.map((p) =>
    p.id === 'openai' ? augmentModels(p, 'codex', [...codexModels], true) : p,
  );
  if (withCodexDiscovery.some((p, index) => p !== providers[index])) {
    providers = withCodexDiscovery;
  }

  if (custom.length > 0) {
    const openaiDefinition = providerSources.find((provider) => provider.id === 'openai');
    const managedIds = new Set(managed.map((provider) => provider.id));
    const accounts = custom
      .filter((provider) => !managedIds.has(provider.id))
      .map((provider) => {
        if (!isOpenAiSubscriptionProvider(provider)) return provider;
        const bindId = (id: string): string => id.replace(/^openai\//, `${provider.id}/`);
        const defaults = openaiDefinition?.imageDefaults;
        return {
          ...provider,
          imageModels: openaiDefinition?.imageModels?.map((model) => ({
            ...model,
            id: bindId(model.id),
          })),
          imageDefaults: defaults
            ? {
                standard: bindId(defaults.standard),
                ...(defaults.draft ? { draft: bindId(defaults.draft) } : {}),
                ...(defaults.best ? { best: bindId(defaults.best) } : {}),
              }
            : undefined,
        };
      });
    providers = [...providers, ...accounts];
  }
  if (managed.length > 0) providers = [...providers, ...managed];

  if (discoveredByProvider.size > 0) {
    providers = providers.map((p) => {
      if (isOrganizationManagedProvider(p)) return p;
      const byAgent = discoveredByProvider.get(p.id);
      if (!byAgent) return p;
      let next = p;
      for (const [agent, additions] of Object.entries(byAgent) as [AgentKind, CatalogModel[]][]) {
        if (additions.length > 0) next = augmentModels(next, agent, additions);
      }
      return next;
    });
  }
  if (discoveredMediaByProvider.size > 0) {
    providers = providers.map((provider) => {
      if (isOrganizationManagedProvider(provider)) return provider;
      const snapshot = discoveredMediaByProvider.get(provider.id);
      if (!snapshot) return provider;
      let next = provider;
      if (snapshot.imageModels) {
        next = applyMediaDiscovery(next, 'imageModels', snapshot.imageModels);
      }
      if (snapshot.videoModels) {
        next = applyMediaDiscovery(next, 'videoModels', snapshot.videoModels);
      }
      return next;
    });
  }
  providers = providers.map((p) => {
    if (isOpenAiSubscriptionProvider(p)) {
      const discoveredAccountCodex = discoveredByProvider.get(p.id)?.codex ?? [];
      const accountCodex =
        p.id === 'openai'
          ? codexModels
          : discoveredAccountCodex.length > 0 || p.auth.native !== 'codex'
            ? discoveredAccountCodex
            : (p.models.codex ?? []);
      const root = assembleRoot(
        'openai', 'codex', p.models.codex ?? [], plan, false, false, p.id, accountCodex,
      );
      const withRoot: Provider = { ...p, models: { ...p.models, codex: root } };
      const remoteExcluded =
        plan.roots.get(rootPlanKey('openai', 'codex'))?.bridgeExcluded ?? new Set<string>();
      const excluded = resolveLocalBridgeExclusions(
        p.id,
        'claude-code',
        remoteExcluded,
        localOverrides,
        'openai',
      );
      const prepareClaudeModel = (model: CatalogModel): CatalogModel =>
        applyLocalConsumerOverrides(
          p.id,
          'claude-code',
          model.id,
          {
            ...applyLayeredConsumer(model, 'openai', 'claude-code', plan),
            ...(model.contextWindowMax !== undefined
              ? { contextWindowMax: model.contextWindowMax }
              : {}),
            ...(((base ?? BUNDLED_CATALOG).modelRegistry?.schemaVersion ?? 0) < 4 &&
            model.supportsFastMode === false
              ? { supportsFastMode: false }
              : {}),
          },
          localOverrides,
          plan.warnings,
          'openai',
        );
      const projected = projectCodexModelsToClaudeBridge(withRoot, excluded, prepareClaudeModel);
      const appendConsumerAdditions = (
        agent: 'claude-code',
        models: CatalogModel[],
      ): CatalogModel[] => {
        const rootIds = new Set(root.map((model) => model.id));
        const additions = (plan.consumerAdditions.get(consumerPlanKey('openai', agent)) ?? [])
          .filter(({ upstreamModelId }) => rootIds.has(upstreamModelId))
          .map(({ model }) =>
            toChatgptBridgeModel(
              applyLocalConsumerOverrides(
                p.id,
                'claude-code',
                model.id,
                model,
                localOverrides,
                plan.warnings,
                'openai',
              ),
            ),
        );
        if (additions.length === 0) return models;
        const seen = new Set(models.map((model) => model.id));
        return [...models, ...additions.filter((model) => !seen.has(model.id))];
      };
      return {
        ...projected,
        models: {
          ...projected.models,
          'claude-code': appendConsumerAdditions(
            'claude-code',
            projected.models['claude-code'] ?? [],
          ),
          pi: alignOpenAiPiWithAccount(
            declaredPiModels('openai', accountCodex),
            accountCodex,
            (base ?? BUNDLED_CATALOG).modelRegistry,
          ),
        },
      };
    }
    if (providerCatalogId(p) === 'anthropic') {
      const accountModels = p.id === 'anthropic' ? claudeModels ?? anthropicModels : [];
      const seed = (p.id === 'anthropic' && claudeModels !== undefined) || accountModels.length > 0
        ? accountModels : (p.models['claude-code'] ?? []);
      const root = assembleRoot(
        'anthropic', 'claude-code', seed, plan, false, false, p.id, accountModels,
      );
      return { ...p, models: { 'claude-code': root } };
    }
    if (providerCatalogId(p) === 'xai') {
      const discovered = p.id === 'xai' ? xaiDiscoveredModels : xaiAccountModels.get(p.id) ?? null;
      const useAccountMembership = discovered !== null && discovered.length > 0;
      const accountModels = discovered ?? [];
      const authoritativeMembers = useAccountMembership
        ? accountModels
        : b === BUNDLED_CATALOG || p === bundledXai
          ? bundledXaiFallbackMembers(p)
          : null;
      const claudeSeed = authoritativeMembers
        ? materializeXaiAccountModels(p, 'claude-code', authoritativeMembers)
        : (p.models['claude-code'] ?? []);
      const codexSeed = authoritativeMembers
        ? materializeXaiAccountModels(p, 'codex', authoritativeMembers)
        : (p.models.codex ?? []);
      const materializeXaiRegistry = !useAccountMembership;
      const claudeRoot = assembleRoot(
        'xai', 'claude-code', claudeSeed, plan, materializeXaiRegistry, true, p.id,
      );
      const codexRoot = assembleRoot(
        'xai', 'codex', codexSeed, plan, materializeXaiRegistry, true, p.id,
      );
      const claudeAccountRoot = useAccountMembership
        ? preserveNonGrok46DiscoveryEfforts(claudeRoot, accountModels)
        : claudeRoot;
      const codexAccountRoot = useAccountMembership
        ? preserveNonGrok46DiscoveryEfforts(codexRoot, accountModels)
        : codexRoot;
      const stripPiApi = (model: CatalogModel): CatalogModel => {
        if (model.piApi === undefined) return model;
        const rest = { ...model };
        delete rest.piApi;
        return rest;
      };
      const declaredPi = declaredPiModels('xai');
      const piWireProtocol = (p.routing.pi ?? bundledXai?.routing.pi)?.wireProtocol;
      const discoveredPi = declaredPi.length > 0 &&
        (piWireProtocol === 'openai-responses' || piWireProtocol === 'openai-chat')
        ? materializeXaiAccountModels(
            { ...p, models: { ...p.models, pi: declaredPi } }, 'pi', accountModels,
          ).map((model) => ({
            ...model,
            id: normalizePiModelId('xai', model.id),
            piApi: model.piApi ?? (piWireProtocol === 'openai-chat'
              ? 'openai-completions' as const : 'openai-responses' as const),
          }))
        : [];
      const discoveredPiById = new Map(discoveredPi.map((model) => [model.id, model]));
      const declaredPiIds = new Set(declaredPi.map((model) => model.id));
      const piModels = [
        ...declaredPi.map((model) => model.status === 'retired'
          ? model : discoveredPiById.get(model.id) ?? model),
        ...discoveredPi.filter((model) => !declaredPiIds.has(model.id)),
      ];
      return {
        ...p,
        agents: p.agents.includes('pi') ? p.agents : [...p.agents, 'pi' as AgentKind],
        routing: {
          ...p.routing,
          ...(p.routing.pi
            ? {}
            : bundledXai?.routing.pi
              ? {
                  pi: bundledXai.routing.pi,
                }
              : {}),
        },
        models: {
          ...p.models,
          'claude-code': claudeAccountRoot.map(stripPiApi),
          codex: codexAccountRoot.map(stripPiApi),
          pi: piModels,
        },
      };
    }
    return p;
  });

  const gwModels = xdGatewayModels;
  providers = providers.map((p) => {
    if (p.id !== 'xd') return p;
    const agentKeys = Object.keys(p.models) as AgentKind[];

    const models: Provider['models'] = {};
    for (const agent of agentKeys) models[agent] = [];
    for (const gm of gwModels) {
      const targetAgents = xdGatewayTargetAgents(gm);
      for (const agent of targetAgents) {
        if (!models[agent]) continue;
        const ov = gm.perAgent?.[agent] ?? {};
        const efforts = (ov.efforts ?? gm.efforts ?? []) as Effort[];
        const registryEntry = findModelRegistryRoute(b.modelRegistry, 'xd', gm.id)?.entry;
        const bareGatewayGptId = stripCodexGatewayWirePrefix(gm.id);
        const standardId = /^gpt-[^/]+$/.test(bareGatewayGptId)
          ? `openai/${bareGatewayGptId}`
          : gm.id;
        const standardEntry =
          b.modelRegistry?.models.find((entry) => entry.id === standardId) ?? registryEntry;
        const standardEfforts =
          standardEntry?.efforts ??
          findBaseModel(b.modelRegistry, standardEntry?.modelRef ?? standardId)?.defaults.efforts;
        const displayEfforts = canonicalEffortOrder([
          ...(standardEntry?.status === 'retired' ? [] : (standardEfforts ?? [])),
          ...efforts,
        ]);
        const registryDefault = registryEntry ? modelDefaultEffort(registryEntry) : undefined;
        const intent =
          (b.modelRegistry?.schemaVersion ?? 0) >= 4
            ? (ov.defaultEffort ?? gm.defaultEffort ?? defaultEffortForCapabilities(efforts))
            : registryDefault !== undefined
              ? registryDefault
              : defaultEffortForCapabilities(efforts);
        const defaultEffort =
          efforts.length === 0
            ? null
            : ((clampEffortToSupported(intent, efforts) ?? null) as Effort | null);
        const nativeApi = nativeApiForRoute('xd', gm.id);
        const piApi = agent === 'pi' ? resolveXdPiGatewayModelApi(gm) : undefined;
        const harnessApi =
          agent === 'claude-code'
            ? 'anthropic-messages'
            : agent === 'codex'
              ? 'openai-responses'
              : piApi;
        const outboundApi = agent === 'pi' ? piApi : (ov.wireProtocol ?? harnessApi);
        const compatible = Boolean(
          outboundApi && harnessApi &&
            compatibilityProtocol(outboundApi) !== compatibilityProtocol(harnessApi),
        );
        const defaultEnabled = ov.defaultEnabled ?? (compatible ? false : gm.defaultEnabled);
        const cost = effectiveGatewayModelCost(gm);
        const contextWindow = ov.contextWindow ?? gm.contextWindow;
        const merged: CatalogModel = {
          ...gatewayDisplayPricing(gm),
          id: gm.id,
          ...(xdGatewayModelsAuthoritative && isXdGatewaySilentSwitchTarget(gm, agent)
            ? { silentSwitch: true }
            : {}),
          discoveredMetadata: { ...pickModelMetadata(gm), ...pickModelMetadata(ov) },
          ...(nativeApi !== undefined ? { nativeApi } : {}),
          ...(gm.availability ? { availability: gm.availability } : {}),
          name: gm.name as string,
          ...(gm.group !== undefined ? { group: gm.group } : {}),
          contextWindow: contextWindow as number,
          contextWindowMax: gm.contextWindow,
          ...(gm.maxOutputTokens !== undefined ? { maxOutput: gm.maxOutputTokens } : {}),
          contextWindowVerified: true,
          efforts,
          displayEfforts,
          defaultEffort,
          ...(ov.supportsFastMode !== undefined || gm.supportsFastMode !== undefined
            ? { supportsFastMode: ov.supportsFastMode ?? gm.supportsFastMode }
            : {}),
          ...(gm.mode !== undefined ? { mode: gm.mode } : {}),
          ...(gm.description !== undefined ? { description: gm.description } : {}),
          ...(gm.sortOrder !== undefined ? { sortOrder: gm.sortOrder } : {}),
          ...(defaultEnabled !== undefined ? { defaultEnabled } : {}),
          ...(gm.newSessionDefault !== undefined
            ? { newSessionDefault: gm.newSessionDefault }
            : {}),
          ...(gm.icon !== undefined ? { icon: gm.icon } : {}),
          ...(cost ? { cost } : {}),
          ...(gm.modalities !== undefined ? { modalities: gm.modalities } : {}),
          ...(agent === 'pi' && piApi ? { piApi } : {}),
        };
        models[agent]!.push(merged);
      }
    }
    const eligibleIds = new Set(
      Object.values(models).flatMap((entries) =>
        (entries ?? []).filter((model) => model.defaultEnabled !== false).map((model) => model.id),
      ),
    );
    const defaultGatewayModels = selectDefaultModels(
      gwModels
        .filter((model) => eligibleIds.has(model.id))
        .map((model) => ({ ...model, defaultEnabled: true })),
      'xd',
    );
    for (const agent of agentKeys) {
      models[agent] = models[agent]!.map((model) =>
        (!model.mode || model.mode === 'chat' || model.mode === 'responses') &&
        !defaultGatewayModels.has(model.id)
          ? { ...model, defaultEnabled: false }
          : model,
      );
    }
    for (const agent of agentKeys) {
      models[agent] = models[agent]!.map((model, index) => ({ model, index }))
        .sort(
          (a, b) =>
            (a.model.sortOrder ?? Number.MAX_SAFE_INTEGER) -
              (b.model.sortOrder ?? Number.MAX_SAFE_INTEGER) || a.index - b.index,
        )
        .map(({ model }) => model);
    }
    return {
      ...projectXdGatewayMediaModels(p, gwModels, {
        authoritative: xdGatewayModelsAuthoritative,
      }),
      models,
    };
  });

  providers = providers.map((provider) => ({
    ...provider,
    models: Object.fromEntries(
      Object.entries(provider.models).map(([agent, models]) => [
        agent,
        models?.map((model) => {
          const metadataProviderId = providerCatalogId(provider);
          const nativeApi = nativeApiForRoute(metadataProviderId, model.id);
          const entry =
            agent === 'pi' && (!isCustomRoutedProvider(provider) || !!provider.auth.native) && provider.id !== 'xd'
              ? findModelRegistryRoute(
                  b.modelRegistry,
                  metadataProviderId,
                  provider.id === 'xai' && !model.id.startsWith('xai/')
                    ? `xai/${model.id}`
                    : model.id,
                )?.entry
              : undefined;
          const intent =
            (b.modelRegistry?.schemaVersion ?? 0) < 4 && entry ? modelDefaultEffort(entry) : undefined;
          const defaultEffort =
            intent !== undefined
              ? model.efforts.length === 0
                ? null
                : (clampEffortToSupported(intent, model.efforts) as Effort | null)
              : model.defaultEffort;
          return {
            ...model,
            defaultEffort,
            ...(nativeApi !== undefined ? { nativeApi } : {}),
          };
        }),
      ]),
    ),
  }));
  providers = providers.map((provider) => {
    const catalogId = providerCatalogId(provider);
    if (catalogId === 'xai') return provider;
    if (!isOpenAiSubscriptionProvider(provider) &&
      ((provider.source === 'user' && !provider.auth.native) || !['anthropic', 'xai'].includes(catalogId)))
      return provider;
    return {
      ...provider,
      models: Object.fromEntries(
        Object.entries(provider.models).map(([agent, models]) => {
          const selected = selectDefaultModels(models ?? []);
          return [
            agent,
            models?.map((model) =>
              (!model.mode || model.mode === 'chat' || model.mode === 'responses') &&
              !selected.has(model.id)
                ? { ...model, defaultEnabled: false }
                : model,
            ),
          ];
        }),
      ),
    };
  });
  const projectedProviders = projectXaiApiImageModels(providers);
  if (projectedProviders !== providers) {
    providers = [...projectedProviders];
  }

  if (providers === b.providers && !localOverrides.localModels && !localOverrides.baseModels)
    return b;
  const effectiveLocalModels = projectLocalModelCatalog(b);
  providers = providers.map((provider) => ({
    ...provider,
    models: Object.fromEntries(
      Object.entries(provider.models).map(([agent, models]) => [
        agent,
        models?.map((model) => {
          let next = model;
          const metadataProviderId = providerCatalogId(provider);
          if (
            (b.modelRegistry?.schemaVersion ?? 0) >= 4 &&
            (!isCustomRoutedProvider(provider) || !!provider.auth.native) &&
            (provider.id === 'xd' || agent === 'pi')
          ) {
            next = projectImageInputDefault(model, source => applyModelMetadata(
              source,
              resolveModelMetadata(
                b.modelRegistry,
                metadataProviderId,
                model.id,
                agent === 'pi' ? source.discoveredMetadata : source.discoveredMetadata ?? catalogModelMetadata(source),
                model.userModelConfig ? runtimeUserModelMetadata(model.userModelConfig) : undefined,
                agent,
                undefined,
                agent === 'pi' ? model.reasoningDefaultEffort : undefined,
              ),
            ));
          }
          const identity =
            findModelRegistryRoute(
              b.modelRegistry,
              metadataProviderId,
              model.id,
              agent === 'pi' ? undefined : (agent as RootAgentKind),
            )?.entry.modelRef ??
            (provider.id === MANAGED_OLLAMA_PROVIDER_ID
              ? effectiveLocalModels?.models.find((local) =>
                  local.variants.some((variant) =>
                    ollamaModelRefsEqual(variant.libraryName, model.id),
                  ),
                )?.modelRef
              : undefined) ??
            findBaseModel(b.modelRegistry, model.id)?.id;
          const publicPatch = identity ? localOverrides.baseModels?.[identity] : undefined;
          if (publicPatch) {
            next = projectImageInputDefault(next, source => applyModelMetadata(
              source,
              resolveModelMetadata(undefined, provider.id, model.id, catalogModelMetadata(source), {
                ...publicPatch,
                ...(provider.source === 'user' &&
                provider.id !== MANAGED_OLLAMA_PROVIDER_ID &&
                model.userModelConfig
                  ? runtimeUserModelMetadata(model.userModelConfig)
                  : {}),
              }),
            ));
          }
          return applyExistingModelLocalPatch(
            provider.id,
            agent as AgentKind,
            next,
            localOverrides,
          );
        }),
      ]),
    ),
  }));
  providers = providers.map(provider => {
    const catalogId = providerCatalogId(provider);
    if ((provider.source === 'user' && !provider.auth.native) || !provider.routing.pi) return provider;
    const additions = localPiAdditionModels(provider.id, localOverrides, catalogId);
    if (additions.length === 0) return provider;
    const models = new Map((provider.models.pi ?? []).map(model => [model.id, model]));
    for (const addition of additions) {
      const id = normalizePiModelId(catalogId, addition.id);
      const existing = models.get(id);
      const wire = provider.routing.pi.wireProtocol;
      const piApi = existing?.piApi ?? (catalogId === 'openai' ? 'openai-responses'
        : wire === 'openai-chat' ? 'openai-completions' : wire);
      if (!isPiModelApi(piApi)) continue;
      const model: CatalogModel = {
        ...applyExistingModelLocalPatch(provider.id, 'pi', addition, localOverrides),
        id, piApi,
        ...(isOpenAiSubscriptionProvider(provider) ? { membershipSource: 'user-configured' as const } : {}),
        ...(existing ? { contextWindowMax: Math.max(
          existing.contextWindowMax ?? existing.contextWindow, addition.contextWindow,
        ) } : {}),
      };
      models.set(id, applyExistingModelLocalPatch(provider.id, 'pi', model, localOverrides));
    }
    return { ...provider, models: { ...provider.models, pi: [...models.values()] } };
  });
  const modelRegistry = b.modelRegistry
    ? { ...b.modelRegistry, localModels: effectiveLocalModels }
    : undefined;
  const userMediaMetadata = (provider: Provider, modelId: string, mediaModel: ProviderMediaModel) => {
    const catalogId = providerCatalogId(provider);
    const catalogModelId = catalogId !== provider.id && modelId.startsWith(`${provider.id}/`)
      ? `${catalogId}/${modelId.slice(provider.id.length + 1)}` : modelId;
    const identity =
      findModelRegistryRoute(b.modelRegistry, catalogId, catalogModelId)?.entry.modelRef ??
      findBaseModel(b.modelRegistry, catalogModelId)?.id;
    const key = `${encodeURIComponent(provider.id)}:${modelId}`;
    const userModel =
      provider.source === 'user' && mediaModel.sourceAgent
        ? provider.models[mediaModel.sourceAgent]
            ?.find((m) => m.id === modelId)?.userModelConfig
        : undefined;
    return {
      ...(identity ? localOverrides.baseModels?.[identity] : {}),
      ...(userModel ? runtimeUserModelMetadata(userModel) : {}),
      ...pickModelMetadata(localOverrides.patches[key]?.base),
    };
  };
  providers = providers.map((provider) =>
    projectProviderMediaModels(provider, b.modelRegistry, {
      userMetadata: (modelId, mediaModel) => userMediaMetadata(provider, modelId, mediaModel),
    }),
  );
  const projectSubscriptionImage = (
    provider: Provider, previous?: ProviderMediaModel, hasDefault = false,
  ): Provider => {
    const id = subscriptionImageModelId(provider.id);
    const defaults: ProviderMediaModel = {
      id,
      name: 'GPT Image Gen',
      mode: 'image_generation',
      modalities: { input: ['text', 'image'], output: ['image'] },
      ...(previous?.defaultEnabled !== undefined ? { defaultEnabled: previous.defaultEnabled } : {}),
      ...(previous?.disabled !== undefined ? { disabled: previous.disabled } : {}),
    };
    return {
      ...provider,
      imageModels: [{
        ...defaults,
        ...userMediaMetadata(provider, id, previous ?? defaults),
      }],
      imageDefaults: hasDefault ? { standard: id } : undefined,
    };
  };
  providers = providers.map((provider) => {
    if (!isOpenAiSubscriptionProvider(provider) ||
        (provider.id === 'openai' && openAiImagesApiKeyConfigured) ||
        provider.imageModels?.length === 0) return provider;
    const previous = provider.imageModels?.find((model) => model.id === subscriptionImageModelId(provider.id));
    return projectSubscriptionImage(provider, previous, !!provider.imageDefaults);
  });
  providers = providers.map(provider => {
    if (providerCatalogId(provider) !== 'xai' || provider.auth.method !== 'oauth') return provider;
    const members = provider.id === 'xai' ? xaiDiscoveredModels : xaiAccountModels.get(provider.id);
    const available = new Set(members?.map(m => m.id.replace(/^xai\//, '')) ?? []);
    return { ...provider, models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) => [
      agent, models?.map(model => {
        const fallback = bundledXai?.models[agent as AgentKind]?.find(m => m.id === model.id);
        const target = model.fastModelId === undefined ? fallback?.fastModelId : model.fastModelId;
        if (target === undefined) {
          return model.supportsFastMode === true ? { ...model, supportsFastMode: false } : model;
        }
        if (!members?.length && target && model.supportsFastMode !== false) {
          return { ...model, fastModelId: target, supportsFastMode: undefined };
        }
        return { ...model, fastModelId: target,
          supportsFastMode: model.supportsFastMode !== false && Boolean(target &&
            available.has(target.replace(/^xai\//, '')) &&
            models.some(m => m.id === target && m.status !== 'retired')) };
      }),
    ])) };
  });
  const recognizedFamily = catalogModelIdentity(b).recognizedFamily;
  const OPENAI_DEFAULT_CONTEXT_WINDOW = 272_000;
  const CLAUDE_DEFAULT_CONTEXT_WINDOW = 400_000;
  providers = providers.map(provider => ({
    ...provider,
    models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) => [
      agent, models?.map(model => {
        if (!(model.contextWindow > OPENAI_DEFAULT_CONTEXT_WINDOW) ||
            (model.mode && model.mode !== 'chat' && model.mode !== 'responses')) return model;
        const metadataProviderId = providerCatalogId(provider);
        const rootId = metadataProviderId === 'openai'
          ? model.id.replace(/^chatgpt\//, '') : model.id;
        const matched = findModelRegistryRoute(
          b.modelRegistry, metadataProviderId, rootId,
          agent === 'pi' ? undefined : agent as RootAgentKind,
        );
        const identity = matched?.entry.modelRef ?? findBaseModel(b.modelRegistry, rootId)?.id;
        const openAiModel = identity !== undefined
          ? identity.startsWith('openai/')
          : recognizedFamily(model.id) === 'openai';
        const claudeModel = !openAiModel && (
          identity !== undefined
            ? identity.startsWith('anthropic/')
            : recognizedFamily(model.id) === 'anthropic'
        );
        const defaultLimit = openAiModel
          ? OPENAI_DEFAULT_CONTEXT_WINDOW
          : claudeModel
            ? CLAUDE_DEFAULT_CONTEXT_WINDOW
            : undefined;
        if (defaultLimit === undefined || !(model.contextWindow > defaultLimit) ||
            model.userModelConfig?.contextWindow !== undefined ||
            (identity && localOverrides.baseModels?.[identity]?.contextWindow !== undefined) ||
            hasLocalContextWindowOverride(localOverrides, provider.id, rootId,
              agent as AgentKind, metadataProviderId) ||
            (rootId !== model.id && hasLocalContextWindowOverride(localOverrides,
              provider.id, model.id, agent as AgentKind, metadataProviderId))) return model;
        const declaredWindow = openAiModel && isOpenAiSubscriptionProvider(provider)
          ? matched?.entry.perAgent?.[agent === 'pi' ? 'codex' : agent as RootAgentKind]?.contextWindow
          : claudeModel && isClaudeSubscriptionProvider(provider)
            ? matched?.entry.perAgent?.[agent === 'pi' ? 'claude-code' : agent as RootAgentKind]?.contextWindow
            : undefined;
        const contextWindow = Math.min(model.contextWindow, declaredWindow ?? defaultLimit);
        if (contextWindow === model.contextWindow) return model;
        return { ...model, contextWindow,
          ...(model.contextWindowMax === undefined && model.contextWindowVerified === true
            ? { contextWindowMax: model.contextWindow } : {}) };
      }),
    ])),
  }));
  providers = providers.map(provider => ({ ...provider, models: Object.fromEntries(
    Object.entries(provider.models).map(([agent, models]) => [agent,
      agent === 'codex' ? models : models?.map(withoutCodexOnlyCapabilities),
    ]),
  ) }));
  providers = providers.map(provider => {
    const catalogId = providerCatalogId(provider);
    return { ...provider, models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) => [
      agent, models?.map(model => {
        const recommended = resolveRecommendedAgent(modelRegistry, model.catalogPresetId ?? catalogId, model.id);
        if (recommended === model.recommendedAgent) return model;
        if (!recommended) { const { recommendedAgent: _stale, ...rest } = model; return rest; }
        return { ...model, recommendedAgent: recommended };
      }),
    ])) };
  });
  providers = providers.map((provider) => projectSelectionAliases(provider, modelRegistry, {
    hasUserMetadata: (agent, model) => {
      const catalogId = providerCatalogId(provider);
      const identity = findModelRegistryRoute(modelRegistry, catalogId, model.id)?.entry.modelRef ??
        findBaseModel(modelRegistry, model.id)?.id;
      const key = `${encodeURIComponent(provider.id)}:${model.id}`;
      return !!(identity && localOverrides.baseModels?.[identity]) ||
        !!localOverrides.additions[key] ||
        !!(localOverrides.patches[key] && (!localOverrides.patches[key].agents ||
          localOverrides.patches[key].agents?.includes(agent)));
    },
  }));
  const openAiDeclaration = providerSources.find((provider) => provider.id === 'openai');
  for (const entry of subscriptionPoolProviders) {
    const base = providers.find((provider) => provider.id === entry.kind);
    if (!base || providers.some((provider) => provider.id === entry.id)) continue;
    const provider: Provider = {
      ...base, id: entry.id, name: entry.name, subscriptionPool: entry.kind,
      imageModels: undefined, imageDefaults: undefined, videoModels: undefined, videoDefaults: undefined,
      audioModels: undefined, embeddingModels: undefined, embeddingDefaults: undefined, evaluationModels: undefined,
    };
    providers = [...providers, entry.kind === 'openai' && isOpenAiSubscriptionProvider(provider)
      && openAiDeclaration?.imageModels?.length !== 0
      ? projectSubscriptionImage(provider, undefined, !!openAiDeclaration?.imageDefaults)
      : provider];
  }
  return { ...b, modelRegistry, providers };
}

function projectLocalModelCatalog(catalog: Catalog) {
  const localModels =
    catalog.modelRegistry?.localModels ?? BUNDLED_CATALOG.modelRegistry!.localModels;
  const userNamedLocalModels = localModels
    ? {
        ...localModels,
        models: localModels.models.map((model) => {
          const name = model.modelRef
            ? localOverrides.baseModels?.[model.modelRef]?.name
            : undefined;
          return name ? { ...model, name } : model;
        }),
      }
    : undefined;
  return applyLocalModelCatalogOverrides(
    userNamedLocalModels,
    localOverrides.localModels,
    catalog.modelRegistry?.baseModels ?? BUNDLED_CATALOG.modelRegistry!.baseModels,
  );
}

export function getActiveLocalModelCatalog() {
  return projectLocalModelCatalog(base ?? BUNDLED_CATALOG);
}

export function getActiveCatalog(): Catalog {
  if (!merged) {
    const catalog = computeMerged();
    merged = { ...catalog, providers: catalog.providers.map(projectCurrentModelSources) };
  }
  return merged;
}

export function getBaseOfficialCatalog(): Catalog {
  return base ?? BUNDLED_CATALOG;
}

export function getPublishedProviderPresets(): Catalog['presets'] {
  return publishedProviderPresets;
}

export function getMagpieDiscoveredProviderIds(
  providerId?: string | null,
): ReadonlyMap<string, readonly string[]> {
  const byModel = new Map<string, Set<string>>();
  for (const provider of custom) {
    if (providerId && provider.id !== providerId) continue;
    for (const list of Object.values(provider.models ?? {})) {
      for (const model of list ?? []) {
        if (model.discoveredSource?.kind !== 'magpie') continue;
        const key = model.id.trim().toLowerCase();
        const owner = model.discoveredSource.providerId.trim().toLowerCase();
        if (!key || !owner) continue;
        let owners = byModel.get(key);
        if (!owners) {
          owners = new Set<string>();
          byModel.set(key, owners);
        }
        owners.add(owner);
      }
    }
  }
  const result = new Map<string, readonly string[]>();
  for (const [key, owners] of byModel) result.set(key, [...owners]);
  return result;
}

let pooledCodexProjection: { revision: number; catalogs: WeakMap<readonly CatalogModel[], Catalog> } | undefined;

export function getActiveCatalogWithCodexModels(models: readonly CatalogModel[]): Catalog {
  if (pooledCodexProjection?.revision !== revision)
    pooledCodexProjection = { revision, catalogs: new WeakMap() };
  const cached = pooledCodexProjection.catalogs.get(models);
  if (cached) return cached;
  const catalog = computeMerged(models);
  const projected = { ...catalog, providers: catalog.providers.map(projectCurrentModelSources) };
  pooledCodexProjection.catalogs.set(models, projected);
  return projected;
}

let pooledClaudeProjection: { revision: number; catalogs: WeakMap<readonly CatalogModel[], Catalog> } | undefined;
export function getActiveCatalogWithClaudeModels(models: readonly CatalogModel[]): Catalog {
  if (pooledClaudeProjection?.revision !== revision)
    pooledClaudeProjection = { revision, catalogs: new WeakMap() };
  const cached = pooledClaudeProjection.catalogs.get(models);
  if (cached) return cached;
  const catalog = computeMerged(undefined, models);
  const projected = { ...catalog, providers: catalog.providers.map(projectCurrentModelSources) };
  pooledClaudeProjection.catalogs.set(models, projected);
  return projected;
}

export function getCatalogModelContextWindow(
  providerId: string,
  agent: AgentKind,
  modelId: string,
  stripPrefix?: string,
): number | null {
  const candidates = new Set<string>([modelId, modelId.replace(/\[1m\]$/, '')]);
  if (stripPrefix && modelId.startsWith(stripPrefix)) {
    const stripped = modelId.slice(stripPrefix.length);
    candidates.add(stripped);
    candidates.add(stripped.replace(/\[1m\]$/, ''));
  }
  const provider = getActiveCatalog().providers.find((entry) => entry.id === providerId);
  const model = provider?.models[agent]?.find((entry) => candidates.has(entry.id));
  return model?.contextWindow ?? null;
}

function installActiveCatalog(
  catalog: Catalog,
  authorityCatalog: Catalog | null,
  publishedPresets: Catalog['presets'],
  capabilityEvidence: CatalogCapabilityEvidence,
  unverifiedXdMediaKinds: readonly CatalogXdMediaKind[],
  force: boolean,
): boolean {
  const previous = base ?? BUNDLED_CATALOG;
  const nextUnverifiedXdMediaKinds = new Set(unverifiedXdMediaKinds);
  if (
    !force &&
    base !== null &&
    baseCapabilityEvidence === capabilityEvidence &&
    isDeepStrictEqual(baseUnverifiedXdMediaKinds, nextUnverifiedXdMediaKinds) &&
    isDeepStrictEqual(piGatewayAuthorityCatalog, authorityCatalog) &&
    isDeepStrictEqual(publishedProviderPresets, publishedPresets) &&
    isDeepStrictEqual(base, catalog)
  ) {
    return false;
  }
  const projectionRegistry =
    catalog.modelRegistry ?? previous.modelRegistry ?? trustedCustomProviderRegistry;
  trustedCustomProviderRegistry = projectionRegistry;
  base = catalog;
  piGatewayAuthorityCatalog = authorityCatalog;
  publishedProviderPresets = publishedPresets;
  baseCapabilityEvidence = capabilityEvidence;
  baseUnverifiedXdMediaKinds = nextUnverifiedXdMediaKinds;
  if (customConfigs) {
    custom = customConfigs.map((config) =>
      buildUserProvider(config, {
        modelRegistry: projectionRegistry,
        presets: catalog.presets,
        publishedPresets,
        getDiscoveredModelMetadata,
      }),
    );
  }
  markChanged();
  return true;
}

export function setActiveCatalog(
  catalog: Catalog,
  options: {
    authorityCatalog?: Catalog | null;
    publishedPresets?: Catalog['presets'];
    capabilityEvidence?: CatalogCapabilityEvidence;
    unverifiedXdMediaKinds?: readonly CatalogXdMediaKind[];
  } = {},
): void {
  const capabilityEvidence = options.capabilityEvidence ?? 'current';
  installActiveCatalog(
    catalog,
    options.authorityCatalog ?? null,
    options.publishedPresets ?? options.authorityCatalog?.presets,
    capabilityEvidence,
    options.unverifiedXdMediaKinds ??
      (capabilityEvidence === 'fallback' ? ['image', 'video', 'embedding'] : []),
    true,
  );
}

export function commitActiveCatalogSnapshot(
  catalog: Catalog,
  options: {
    authorityCatalog?: Catalog | null;
    publishedPresets?: Catalog['presets'];
    capabilityEvidence?: CatalogCapabilityEvidence;
    unverifiedXdMediaKinds?: readonly CatalogXdMediaKind[];
  } = {},
): boolean {
  const capabilityEvidence = options.capabilityEvidence ?? 'current';
  return installActiveCatalog(
    catalog,
    options.authorityCatalog ?? null,
    options.publishedPresets ?? options.authorityCatalog?.presets,
    capabilityEvidence,
    options.unverifiedXdMediaKinds ??
      (capabilityEvidence === 'fallback' ? ['image', 'video', 'embedding'] : []),
    false,
  );
}

export function commitModelPlaneFromCatalog(
  catalog: Catalog,
  options: {
    capabilityEvidence?: CatalogCapabilityEvidence;
    unverifiedXdMediaKinds?: readonly CatalogXdMediaKind[];
  } = {},
): void {
  const current = base ?? BUNDLED_CATALOG;
  const incomingXai = catalog.providers.find((provider) => provider.id === 'xai');
  const providers =
    incomingXai && current.providers.some((provider) => provider.id === 'xai')
      ? current.providers.map((provider) => (provider.id === 'xai' ? incomingXai : provider))
      : current.providers;
  if (catalog.modelRegistry) trustedCustomProviderRegistry = catalog.modelRegistry;
  base = {
    ...current,
    providers,
    ...(catalog.modelRegistry ? { modelRegistry: catalog.modelRegistry } : {}),
  };
  baseCapabilityEvidence = options.capabilityEvidence ?? 'current';
  if (options.unverifiedXdMediaKinds !== undefined) {
    baseUnverifiedXdMediaKinds = new Set(options.unverifiedXdMediaKinds);
  } else if (baseCapabilityEvidence === 'fallback') {
    baseUnverifiedXdMediaKinds = new Set(['image', 'video', 'embedding']);
  }
  if (customConfigs) {
    custom = customConfigs.map((config) =>
      buildUserProvider(config, {
        modelRegistry: trustedCustomProviderRegistry,
        presets: (base ?? BUNDLED_CATALOG).presets,
        publishedPresets: publishedProviderPresets,
        getDiscoveredModelMetadata,
      }),
    );
  }
  markChanged();
}

export function setLocalCatalogOverrides(overrides: ModelCatalogOverrides): void {
  localOverrides = overrides;
  markChanged();
}

export function getLocalCatalogOverridesSnapshot(): ModelCatalogOverrides {
  return localOverrides;
}

export function getModelPlaneWarnings(): readonly ModelPlaneWarning[] {
  return lastPlanWarnings;
}

export function setManagedProviders(providers: Provider[]): void {
  managed = [...providers];
  markChanged();
}

export function setCustomProviders(providers: Provider[]): void {
  customConfigs = null;
  custom = [...providers];
  if (providers.length === 0) subscriptionPoolProviders = [];
  markChanged();
}

export function setSubscriptionPoolProviders(entries: readonly SubscriptionPoolProviderEntry[]): void {
  const next = entries.map(({ id, kind, name }) => ({ id, kind, name }));
  if (JSON.stringify(next) === JSON.stringify(subscriptionPoolProviders)) return;
  subscriptionPoolProviders = next;
  markChanged();
}

export function setCustomProviderConfigs(configs: CustomProviderConfig[]): void {
  customConfigs = [...configs];
  custom = customConfigs.map((config) =>
    buildUserProvider(config, {
      modelRegistry: trustedCustomProviderRegistry,
      presets: (base ?? BUNDLED_CATALOG).presets,
      publishedPresets: publishedProviderPresets,
      getDiscoveredModelMetadata,
    }),
  );
  markChanged();
}

export function getActiveCustomProviderConfigs(): readonly CustomProviderConfig[] | null {
  return customConfigs;
}

export function hasCodexApiModelCapabilities(): boolean {
  return codexApiModels !== null;
}

export function setCodexApiModelCapabilities(models: CatalogModel[] | null): void {
  codexApiModels = models;
  if (customConfigs) setCustomProviderConfigs(customConfigs);
  else markChanged();
}

export function setDiscoveredCodexModels(
  models: CatalogModel[],
  options: { source?: 'cache' | 'list' } = {},
): void {
  const previous = new Map(discoveredCodex.map((model) => [model.id, model]));
  discoveredCodex =
    options.source === 'list'
        ? models.map((model) => {
            const known = previous.get(model.id);
            if (!known) return model;
            const supportsImageInput = model.supportsImageInput ?? known.supportsImageInput;
            const supportsAudioInput = model.supportsAudioInput ?? known.supportsAudioInput;
            return {
              ...model,
              discoveredMetadata: {
                ...(model.discoveredMetadata ?? catalogModelMetadata(model)),
                ...(known.contextWindowVerified === true
                  ? { contextWindow: known.contextWindow }
                  : {}),
                ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
                ...(supportsAudioInput !== undefined ? { supportsAudioInput } : {}),
              },
              ...(known.contextWindowVerified === true
                ? {
                    contextWindow: known.contextWindow,
                    contextWindowVerified: true,
                  }
                : {}),
              ...(known.contextWindowMax !== undefined
                ? { contextWindowMax: known.contextWindowMax }
                : {}),
              ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
              ...(supportsAudioInput !== undefined ? { supportsAudioInput } : {}),
            };
          })
      : [...models];
  markChanged();
}

export function clearDiscoveredProviderModels(): void {
  discoveredByProvider.clear();
  xaiAccountModels.clear();
  markChanged();
}

export function setDiscoveredProviderModels(
  providerId: string,
  agent: AgentKind,
  models: CatalogModel[],
): void {
  const byAgent = discoveredByProvider.get(providerId) ?? {};
  byAgent[agent] = [...models];
  discoveredByProvider.set(providerId, byAgent);
  markChanged();
}

export function hasXaiAccountModels(providerId: string): boolean {
  return xaiAccountModels.has(providerId);
}

export function setXaiDiscoveredModels(models: readonly XaiDiscoveredModel[] | null, providerId = 'xai'): void {
  if (providerId !== 'xai') {
    if (models === null) xaiAccountModels.delete(providerId);
    else xaiAccountModels.set(providerId, models.map(model => ({ ...model })));
  } else {
    xaiDiscoveredModels = models === null ? null : models.map((model) => ({ ...model }));
  }
  markChanged();
}

export function setOpenAiImagesApiKeyConfigured(configured: boolean): void {
  if (openAiImagesApiKeyConfigured === configured) return;
  openAiImagesApiKeyConfigured = configured;
  markChanged();
}

export function setDiscoveredProviderMediaModels(
  providerId: string,
  snapshot: {
    imageModels?: NonNullable<Provider['imageModels']>;
    videoModels?: NonNullable<Provider['videoModels']>;
  } | null,
): void {
  if (snapshot === null) discoveredMediaByProvider.delete(providerId);
  else {
    const previous = discoveredMediaByProvider.get(providerId) ?? {};
    discoveredMediaByProvider.set(providerId, {
      ...previous,
      ...(snapshot.imageModels ? { imageModels: [...snapshot.imageModels] } : {}),
      ...(snapshot.videoModels ? { videoModels: [...snapshot.videoModels] } : {}),
    });
  }
  markChanged();
}

export function setXdGatewayModels(
  models: XdGatewayModelInfo[],
  options?: {
    authoritative?: boolean;
    preservePaymentRequiredRoutes?: boolean;
    suppressEmbeddingFallback?: boolean;
    realtimeVoiceDefaults?: RealtimeVoiceDefaults | null;
    remoteContentChanged?: boolean;
  },
): boolean {
  xdGatewayModels = [...models];
  if (options && 'realtimeVoiceDefaults' in options) {
    xdRealtimeVoiceDefaults = options.realtimeVoiceDefaults
      ? { ...options.realtimeVoiceDefaults }
      : null;
  } else if (models.length === 0) {
    xdRealtimeVoiceDefaults = null;
  } else if (xdRealtimeVoiceDefaults) {
    const availableRealtime = new Set(
      models
        .filter((model) => model.mode === 'realtime' && model.availability === 'available')
        .map((model) => model.id),
    );
    const pruned: RealtimeVoiceDefaults = {};
    if (xdRealtimeVoiceDefaults.standard && availableRealtime.has(xdRealtimeVoiceDefaults.standard)) {
      pruned.standard = xdRealtimeVoiceDefaults.standard;
    }
    if (xdRealtimeVoiceDefaults.pro && availableRealtime.has(xdRealtimeVoiceDefaults.pro)) {
      pruned.pro = xdRealtimeVoiceDefaults.pro;
    }
    xdRealtimeVoiceDefaults = pruned.standard || pruned.pro ? pruned : null;
  }
  if (options?.authoritative !== undefined) {
    xdGatewayModelsAuthoritative = options.authoritative;
  }
  if (options?.authoritative === true || options?.suppressEmbeddingFallback === true) {
    xdGatewayEmbeddingFallbackSuppressed = true;
  } else if (models.length === 0 && options?.preservePaymentRequiredRoutes !== true) {
    xdGatewayEmbeddingFallbackSuppressed = false;
  }
  if (options?.preservePaymentRequiredRoutes !== true) {
    xdGatewayPaymentRequiredRoutes = new Set(
      models.flatMap((model) =>
        model.availability === 'requires_payment'
          ? (model.agents ?? []).map((agent) => `${agent}\n${model.id}`)
          : [],
      ),
    );
  }
  xdCodexAnthropicBridgeModelIds = deriveXdCodexAnthropicBridgeModelIds(models);
  const settled = readXdGatewayState();
  const remoteVisible = options?.remoteContentChanged === true
    || !isDeepStrictEqual(settledXdGatewayState, settled);
  settledXdGatewayState = settled;
  markChanged(remoteVisible);
  return remoteVisible;
}

export function getXdGatewayModels(): readonly XdGatewayModelInfo[] {
  return xdGatewayModels;
}

export function getXdRealtimeVoiceDefaults(): RealtimeVoiceDefaults | null {
  return xdRealtimeVoiceDefaults;
}

export function isXdGatewayPaymentRequiredRoute(modelId: string, agent: AgentKind): boolean {
  return xdGatewayPaymentRequiredRoutes.has(`${agent}\n${modelId}`);
}

export function getXdGatewayModelAccessSnapshot(): {
  authoritative: boolean;
  models: readonly XdGatewayModelInfo[];
  paymentRequiredModelIds: readonly string[];
} {
  const claudeCodeRoutePrefix = 'claude-code\n';
  return {
    authoritative: xdGatewayModelsAuthoritative,
    models: xdGatewayModels,
    paymentRequiredModelIds: [...xdGatewayPaymentRequiredRoutes].flatMap((route) =>
      route.startsWith(claudeCodeRoutePrefix) ? [route.slice(claudeCodeRoutePrefix.length)] : [],
    ),
  };
}

export function markXdGatewayModelAccessUnknown(): void {
  if (!xdGatewayModelsAuthoritative) return;
  xdGatewayModelsAuthoritative = false;
  if (xdGatewayModels.some(model => {
    const agent = model.agents?.[0];
    return agent !== undefined && isXdGatewaySilentSwitchTarget(model, agent);
  })) {
    markChanged(false);
  }
}

export function isXdSilentSwitchPreviewSettled(
  providerId: string,
  agent: AgentKind,
  modelId: string,
): boolean {
  return providerId === 'xd' && settledXdGatewayState.authoritative
    && settledXdGatewayState.models.some(model => model.id === modelId && isXdGatewaySilentSwitchTarget(model, agent));
}

export function getActiveCatalogRevision(): number {
  return revision;
}

export function setActiveCatalogChangedListener(
  listener: ((nextRevision: number, remoteVisible: boolean) => void) | null,
): void {
  changedListener = listener;
}

export function onActiveCatalogChanged(
  listener: (nextRevision: number) => void,
): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function setAnthropicDiscoveredModels(models: CatalogModel[]): void {
  anthropicModels = [...models];
  markChanged();
}
