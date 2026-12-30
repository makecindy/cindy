import type { ModelDisplayPricing } from './modelDisplayPricing.js';
import type { BaseModel, ModelMetadata } from "./modelMetadataLayers.js";
import type { LocalModelCatalog } from "./localModelCatalog.js";
import type { ModelIdentityConfig } from "./modelIdentity/index.js";

export const MODEL_ACCESS_CATALOG_LEGACY_SCHEMA_VERSION = 1 as const;
export const MODEL_ACCESS_CATALOG_V2_SCHEMA_VERSION = 2 as const;
export const MODEL_ACCESS_CATALOG_V3_SCHEMA_VERSION = 3 as const;
export const MODEL_ACCESS_CATALOG_SCHEMA_VERSION = 4 as const;
export const MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION = 5 as const;
export const MODEL_ACCESS_MODELS_PATH = "/api/model-access/models" as const;

export const MODEL_ACCESS_CURRENCIES = ["CNY", "USD"] as const;
export type ModelCurrency = (typeof MODEL_ACCESS_CURRENCIES)[number];

export const MODEL_ACCESS_V2_AGENTS = ["claude-code", "codex"] as const;
export const MODEL_ACCESS_AGENTS = ["claude-code", "codex", "pi"] as const;
export type ModelAgent = (typeof MODEL_ACCESS_AGENTS)[number];
export type ModelAccessV2Agent = (typeof MODEL_ACCESS_V2_AGENTS)[number];

export const MODEL_ACCESS_WIRE_PROTOCOLS = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
] as const;
export type ModelAccessWireProtocol =
  (typeof MODEL_ACCESS_WIRE_PROTOCOLS)[number];

export const MODEL_ACCESS_MEDIA_CAPABILITIES = [
  "image.generate",
  "image.edit",
  "video.generate",
  "video.image_to_video",
  "video.draft_to_video",
  "audio.generate",
] as const;
export type MediaCapability = (typeof MODEL_ACCESS_MEDIA_CAPABILITIES)[number];

export const MODEL_ACCESS_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;
export type ModelEffort = (typeof MODEL_ACCESS_EFFORTS)[number];

export const MODEL_REGISTRY_LEGACY_SCHEMA_VERSION = 1 as const;
export const MODEL_REGISTRY_SCHEMA_VERSION = 2 as const;
export const MODEL_REGISTRY_V3_SCHEMA_VERSION = 3 as const;
export const MODEL_REGISTRY_V4_SCHEMA_VERSION = 4 as const;
export const MODEL_REGISTRY_V5_SCHEMA_VERSION = 5 as const;
export const MODEL_REGISTRY_V6_SCHEMA_VERSION = 6 as const;
export const MODEL_NATIVE_APIS = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
  "openai-images",
  "openai-videos",
  "xai-videos",
  "openai-audio-speech",
  "openai-audio-transcriptions",
  "openai-realtime",
  "openai-embeddings",
  "typesafe-system-one",
] as const;
export type ModelNativeApi = (typeof MODEL_NATIVE_APIS)[number];
export const MODEL_REGISTRY_STATUSES = [
  "preview",
  "active",
  "deprecated",
  "retired",
] as const;
export type ModelRegistryStatus = (typeof MODEL_REGISTRY_STATUSES)[number];

export const MODEL_PRICE_VARIANTS = [
  "standard",
  "priority",
  "batch",
  "fast",
] as const;
export type ModelPriceVariant = (typeof MODEL_PRICE_VARIANTS)[number];

export interface ModelReferencePriceSource {
  kind: "provider-official";
  url: string;
  verifiedAt: string;
}

export interface ModelReferencePrice {
  currency: ModelCurrency;
  variant: ModelPriceVariant;
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok?: number;
  cacheWritePerMtok?: number;
  cacheWrite1hPerMtok?: number;
  minInputTokens?: number;
  maxInputTokens?: number;
  effectiveFrom: string;
  effectiveUntil?: string;
  source: ModelReferencePriceSource;
}

export interface ModelReferencePriceGroup {
  id: string;
  prices: ModelReferencePrice[];
}

export interface ModelInterfaceProfile {
  id: string;
  providerId: string;
  api: string;
  baseUrl: string;
  inputBaseUrls: string[];
  legacyApis?: string[];
  requestPath?: string;
  modelIds?: string[];
  defaultFor?: ModelAgent[];
  defaults?: ModelMetadata;
  compatibility?: string[];
  requires?: string[];
  retired?: boolean;
}
export interface ModelInterfaceBinding {
  profileId: string;
  wireModelId?: string;
  defaults?: ModelMetadata;
  compatibility?: string[];
  requires?: string[];
  retired?: boolean;
}
export interface ModelRegistryRoute {
  interfaces?: ModelInterfaceBinding[];
  preferredInterfaces?: Partial<Record<ModelAgent, string[]>>;
  referencePriceGroup?: string;
  defaults?: ModelMetadata;
  forceOverrides?: ModelMetadata;
  overrideReason?: string;
  overrideVerifiedAt?: string;
  providerId: string;
  modelId: string;
  agents: ModelAccessV2Agent[];
  referencePrices?: ModelReferencePrice[];
}

export interface ModelAgentOverride {
  contextWindow?: number;
  efforts?: ModelEffort[];
  defaultEffort?: ModelEffort;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  wireProtocol?: ModelAccessWireProtocol;
}

interface ModelRegistryEntryBase {
  modelRef?: string;
  id: string;
  name: string;
  routes: ModelRegistryRoute[];
  status?: ModelRegistryStatus;
  group?: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  efforts?: ModelEffort[];
  defaultEffort?: ModelEffort;
  sortOrder?: number;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  perAgent?: Partial<Record<ModelAgent, ModelAgentOverride>>;
}

export interface ModelRegistryEntryV1 extends ModelRegistryEntryBase {
  newSessionDefault?: never;
}

export interface ModelRegistryAgentOverride extends Omit<
  ModelAgentOverride,
  "defaultEffort"
> {
  defaultEffort?: ModelEffort | null;
}

export interface ModelRegistryEntry
  extends
    Pick<ModelMetadata, "mode" | "modalities" | "officialDocs">,
    Omit<ModelRegistryEntryBase, "defaultEffort" | "perAgent"> {
  supportsImageInput?: boolean;
  supportsAudioInput?: boolean;
  defaultEffort?: ModelEffort | null;
  perAgent?: Partial<Record<ModelAgent, ModelRegistryAgentOverride>>;
  newSessionDefault?: ModelAccessV2Agent[];
  nativeApi?: ModelNativeApi | null;
  nativeApis?: ModelNativeApi[] | null;
}

export interface ModelNativeApiRule {
  providerId: string;
  modelIdPrefix: string;
  nativeApi: ModelNativeApi;
}

export interface ModelRecommendedAgentRule {
  providerId: string;
  modelId?: string;
  modelIdPrefix?: string;
  agent: ModelAgent;
}

interface ModelRegistryBase {
  updatedAt: string;
}

export interface ModelRegistry extends ModelRegistryBase {
  schemaVersion:
    | typeof MODEL_REGISTRY_LEGACY_SCHEMA_VERSION
    | typeof MODEL_REGISTRY_SCHEMA_VERSION
    | typeof MODEL_REGISTRY_V3_SCHEMA_VERSION
    | typeof MODEL_REGISTRY_V4_SCHEMA_VERSION
    | typeof MODEL_REGISTRY_V5_SCHEMA_VERSION
    | typeof MODEL_REGISTRY_V6_SCHEMA_VERSION;
  interfaceProfiles?: ModelInterfaceProfile[];
  baseModels?: BaseModel[];
  localModels?: LocalModelCatalog;
  models: ModelRegistryEntry[];
  nativeApiRules?: ModelNativeApiRule[];
  recommendedAgents?: ModelRecommendedAgentRule[];
  modelIdentity?: ModelIdentityConfig;
}

export interface ModelRegistryV1 extends ModelRegistryBase {
  schemaVersion: typeof MODEL_REGISTRY_LEGACY_SCHEMA_VERSION;
  models: ModelRegistryEntryV1[];
}

export interface ModelRegistryV2 extends ModelRegistry {
  schemaVersion: typeof MODEL_REGISTRY_SCHEMA_VERSION;
}

export interface ModelTieredPricing {
  range: [number, number];
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  cacheReadInputTokenCost?: number;
  cacheCreationInputTokenCost?: number;
}

export interface ModelPricing {
  costDiscount?: number;
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  inputCostPerTokenPriority?: number;
  outputCostPerTokenPriority?: number;
  cacheReadInputTokenCost?: number;
  cacheReadInputTokenCostPriority?: number;
  cacheCreationInputTokenCost?: number;
  inputCostPerTokenAbove200kTokens?: number;
  outputCostPerTokenAbove200kTokens?: number;
  cacheReadInputTokenCostAbove200kTokens?: number;
  inputCostPerTokenAbove200kTokensPriority?: number;
  outputCostPerTokenAbove200kTokensPriority?: number;
  cacheReadInputTokenCostAbove200kTokensPriority?: number;
  inputCostPerTokenAbove272kTokens?: number;
  outputCostPerTokenAbove272kTokens?: number;
  cacheReadInputTokenCostAbove272kTokens?: number;
  inputCostPerTokenAbove272kTokensPriority?: number;
  outputCostPerTokenAbove272kTokensPriority?: number;
  cacheReadInputTokenCostAbove272kTokensPriority?: number;
  inputCostPerCharacter?: number;
  outputCostPerCharacter?: number;
  inputCostPerSecond?: number;
  outputCostPerSecond?: number;
  inputCostPerAudioToken?: number;
  outputCostPerAudioToken?: number;
  inputCostPerAudioPerSecond?: number;
  outputCostPerAudioPerSecond?: number;
  inputCostPerImage?: number;
  outputCostPerImage?: number;
  inputCostPerImageToken?: number;
  outputCostPerImageToken?: number;
  cacheReadInputImageTokenCost?: number;
  inputCostPerVideoPerSecond?: number;
  outputCostPerVideoPerSecond?: number;
  tieredPricing?: ModelTieredPricing[];
}

export interface ModelModalities {
  input: string[];
  output: string[];
}

interface ModelCatalogAgentOverride extends Omit<
  ModelAgentOverride,
  "defaultEffort"
> {
  defaultEffort?: ModelEffort | null;
}

interface ModelCatalogEntryBase extends ModelPricing {
  displayPricing?: ModelDisplayPricing;
  id: string;
  mode?: string;
  currency?: ModelCurrency;
  agents?: ModelAgent[];
  name?: string;
  group?: string;
  description?: string;
  icon?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  modalities?: ModelModalities;
  efforts?: ModelEffort[];
  defaultEffort?: ModelEffort | null;
  sortOrder?: number;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  perAgent?: Partial<Record<ModelAgent, ModelCatalogAgentOverride>>;
}

export interface ModelCatalogEntryV1 extends ModelCatalogEntryBase {
  newSessionDefault?: never;
}

export interface ModelCatalogEntry extends ModelCatalogEntryBase {
  newSessionDefault?: ModelAgent[];
}

export type ModelAccessAvailability = "available" | "requires_payment";
export type ModelAccessAccountTier = "free" | "paid" | "not_applicable";

export interface ModelCatalogEntryV5 extends ModelCatalogEntry {
  realtimePurpose?: import("./realtimeEndpoints.js").RealtimePurpose;
  realtimeEndpoints?: import("./realtimeEndpoints.js").RealtimeEndpoint[];
  availability: ModelAccessAvailability;
  silentSwitch?: boolean;
}

export interface RealtimeVoiceDefaults {
  standard?: string;
  pro?: string;
}

export interface ListModelsResponse {
  schemaVersion:
    | typeof MODEL_ACCESS_CATALOG_LEGACY_SCHEMA_VERSION
    | typeof MODEL_ACCESS_CATALOG_V2_SCHEMA_VERSION
    | typeof MODEL_ACCESS_CATALOG_V3_SCHEMA_VERSION
    | typeof MODEL_ACCESS_CATALOG_SCHEMA_VERSION
    | typeof MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION;
  models: ModelCatalogEntry[];
  accountTier?: ModelAccessAccountTier;
  realtimeVoiceDefaults?: RealtimeVoiceDefaults;
  exchangeRate?: ModelAccessExchangeRate;
}

export interface ListModelsResponseV1 {
  schemaVersion: typeof MODEL_ACCESS_CATALOG_LEGACY_SCHEMA_VERSION;
  models: ModelCatalogEntryV1[];
}

export interface ListModelsResponseV2 extends ListModelsResponse {
  schemaVersion: typeof MODEL_ACCESS_CATALOG_V2_SCHEMA_VERSION;
}

export interface ListModelsResponseV3 extends ListModelsResponse {
  schemaVersion: typeof MODEL_ACCESS_CATALOG_V3_SCHEMA_VERSION;
  models: Array<ModelCatalogEntry & { name: string; contextWindow: number }>;
}

export interface ListModelsResponseV4 extends ListModelsResponse {
  schemaVersion: typeof MODEL_ACCESS_CATALOG_SCHEMA_VERSION;
  models: Array<ModelCatalogEntry & { name: string }>;
}

export interface ModelAccessExchangeRate {
  base: "USD";
  quote: "CNY";
  rate: number;
  publishedAt: string;
}

export interface ListModelsResponseV5 extends ListModelsResponse {
  schemaVersion: typeof MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION;
  accountTier: ModelAccessAccountTier;
  models: Array<ModelCatalogEntryV5 & { name: string }>;
  realtimeVoiceDefaults?: RealtimeVoiceDefaults;
}

export type ModelAccessParseResult<T> =
  { ok: true; value: T } | { ok: false; error: string };
