import type { ModelDisplayPricing } from './modelDisplayPricing.js';
import type { ModelMetadata } from "./modelMetadataLayers.js";
import type { ModelRegistry } from "./modelAccessBean.js";

export type AgentKind = "claude-code" | "codex" | "pi";

export type Effort =
  "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

export const PI_REASONING_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type PiReasoningEffort = (typeof PI_REASONING_EFFORTS)[number];

export const PI_MODEL_APIS = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
  "bedrock-converse-stream",
  "azure-openai-responses",
  "google-vertex",
  "mistral-conversations",
] as const;
export type PiModelApi = (typeof PI_MODEL_APIS)[number];

export const PROVIDER_VIDEO_APIS = ["xai-videos", "minimax-videos", "openai-videos"] as const;
export type ProviderVideoApi = (typeof PROVIDER_VIDEO_APIS)[number];
export function isProviderVideoApi(value: unknown): value is ProviderVideoApi {
  return (PROVIDER_VIDEO_APIS as readonly unknown[]).includes(value);
}

export const NATIVE_SUBSCRIPTION_AUTHS = ["codex", "claude", "xai"] as const;
export type NativeSubscriptionAuth = (typeof NATIVE_SUBSCRIPTION_AUTHS)[number];
export const NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS = {
  codex: "openai",
  claude: "anthropic",
  xai: "xai",
} as const satisfies Record<NativeSubscriptionAuth, string>;

export type ProviderWireProtocol =
  "anthropic-messages" | "openai-responses" | "openai-chat" | "google-generative-ai";

export type CodexCompatibilityWireProtocol = Extract<
  ProviderWireProtocol,
  "anthropic-messages" | "openai-chat"
>;

export type ProviderSource = "builtin" | "user" | "organization";

export type AuthMethod = "oauth" | "apiKey" | "managed" | "none";

export type ProviderAccess =
  | { kind: "subscription"; product: string }
  | { kind: "api" }
  | { kind: "managed" };

export type AuthStrategy =
  | "oauth-passthrough"
  | "provider-oauth-header"
  | "api-key-header"
  | "gateway-key"
  | "oauth-token"
  | "none";

interface OAuthProviderDescriptorBase {
  tokenUrl: string;
  clientId: string;
  scopes: string;
  modelsDiscoveryUrl?: string;
}

export interface OAuthAuthorizationCodeDescriptor extends OAuthProviderDescriptorBase {
  flow?: "authorization-code";
  authorizeUrl: string;
  redirectPort?: number;
  extraAuthParams?: Record<string, string>;
  deviceAuthorizationUrl?: never;
  extraDeviceParams?: never;
}

export interface OAuthDeviceCodeDescriptor extends OAuthProviderDescriptorBase {
  flow: "device-code";
  deviceAuthorizationUrl: string;
  extraDeviceParams?: Record<string, string>;
  authorizeUrl?: never;
  redirectPort?: never;
  extraAuthParams?: never;
}

export type OAuthProviderDescriptor =
  OAuthAuthorizationCodeDescriptor | OAuthDeviceCodeDescriptor;

export interface RoutingDescriptor {
  requestImageLimit?: RequestImageLimit;
  catalogPresetId?: string;
  usagePresetId?: string;
  modelInterface?: ModelInterfaceSnapshot;
  wireProtocol?: ProviderWireProtocol;
  supportsResponsesCustomTools?: boolean;
  supportsDeferredTools?: boolean;
  supportsImageGeneration?: boolean;
  mediaProtocol?: string;
  imageApi?: "openai-images";
  videoApi?: ProviderVideoApi;
  imageModel?: { wireModel: string; litellmModel: string; supportsEdit: boolean };
  upstream: string;
  requestPath?: string;
  authStrategy: AuthStrategy;
  forceCindyCodexOriginator?: boolean;
  disabled?: boolean;
  modelIdRewrite?: { stripPrefix: string };
  headerDelete?: string[];
  headerOverride?: Record<string, string>;
  headerOverrideState?: "configured" | "unknown";
  adapter?: string;
  modelsUrl?: string;
  piCatalogProviderId?: string;
  modelPrefixes?: string[];
}

export interface ProviderModelRouteConfig {
  baseUrl: string;
  wireProtocol: ProviderWireProtocol;
  requestPath?: string;
}

export interface ProviderModelDiscoverySource extends ProviderModelRouteConfig {
  modelsUrl?: string;
}

export interface ModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  tiers?: Array<{
    inputTokensAbove: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }>;
}

export interface ModelInterfaceSnapshot {
  profileId: string;
  providerId: string;
  revision: string;
  api: PiModelApi;
  wireModelId: string;
  route: ProviderModelRouteConfig;
  defaults: ModelMetadata;
  compatibility: string[];
  preferred: boolean;
  nativeApis?: import('./modelAccessBean.js').ModelNativeApi[] | null;
}
export interface CatalogModel {
  presetMedia?: true;
  byokPluginEngine?: import("./byok.js").ByokPluginEngineModel;
  byokPluginOnly?: boolean;
  supportsChatOutput?: true;
  opaqueModelId?: true;
  discoveredSource?: import("./modelSource.js").DiscoveredModelSource;
  membershipSource?: 'account-catalog' | 'public-catalog' | 'user-configured';
  interfaceUnavailable?: boolean;
  selectedInterface?: ModelInterfaceSnapshot;
  availableInterfaces?: ModelInterfaceSnapshot[];
  nativeApis?: import("./modelAccessBean.js").ModelNativeApi[] | null;
  recommendedAgent?: AgentKind;
  silentSwitch?: true;
  displayPricing?: ModelDisplayPricing;
  currency?: 'USD' | 'CNY';
  costDiscount?: number;

  selectionAliasKey?: string;
  supportsToolCalls?: boolean;
  supportsReasoning?: boolean;
  reasoningOffEffort?: ModelMetadata["reasoningOffEffort"];
  reasoningRequired?: boolean;
  userModelConfig?: ProviderRuntimeModelConfig;
  requestImageLimit?: RequestImageLimit;
  supportsStore?: boolean;
  supportsLongCacheRetention?: false;
  maxToolCallIdLength?: 64 | null;
  catalogPresetId?: string;
  discoveredMetadata?: ModelMetadata;
  discoveredCost?: ModelCost;
  nameExplicit?: boolean;
  nativeApi?: PiModelApi | import('./modelAccessBean.js').ModelNativeApi | null;
  id: string;
  availability?: "available" | "requires_payment";
  upstreamAccess?: import("./byok.js").ByokUpstreamAccess;
  upstreamGuide?: import("./byok.js").ByokUpstreamGuide;
  api?: PiModelApi;
  piApi?: PiModelApi;
  route?: ProviderModelRouteConfig;
  name: string;
  description?: string;
  family?: string;
  group?: string;
  mode?: string;
  sortOrder?: number;
  contextWindow: number;
  contextWindowOverride?: number;
  contextWindowMax?: number;
  contextWindowVerified?: boolean;
  contextWindowExplicit?: boolean;
  maxOutput?: number;
  efforts: Effort[];
  displayEfforts?: Effort[];
  reasoning?: boolean;
  reasoningEfforts?: PiReasoningEffort[];
  reasoningDefaultEffort?: PiReasoningEffort;
  effortDisplayNames?: Partial<Record<Effort, string>>;
  defaultEffort: Effort | null;
  effortsUnknown?: boolean;
  reasoningOverride?: 'low-high' | 'low-medium-high' | 'omit';
  reasoningAutomatic?: 'levels' | 'toggle' | 'unknown' | 'unsupported';
  thinkingToggle?: boolean;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
  fastModelId?: string | null;
  codexCompatibilityWireProtocol?: CodexCompatibilityWireProtocol;
  icon?: string;
  cost?: ModelCost;
  modalities?: { input: string[]; output: string[] };
  capabilities?: {
    reasoning?: boolean;
    toolCall?: boolean;
    attachment?: boolean;
    temperature?: boolean;
  };
  releaseDate?: string;
  status?: "active" | "alpha" | "deprecated" | "retired";
  defaultEnabled?: boolean;
  newSessionDefault?: AgentKind[];
  supportsImageInput?: boolean;
  supportsAudioInput?: boolean;
  disabled?: boolean;
}

export interface ProviderMediaModel extends Pick<
  ModelMetadata,
  "mode" | "description" | "group"
> {
  nativeApi?: import("./modelAccessBean.js").ModelNativeApi | null;
  discoveredMetadata?: ModelMetadata;
  sourceAgent?: AgentKind;
  sourceAgents?: AgentKind[];
  displayPricing?: ModelDisplayPricing;
  currency?: 'USD' | 'CNY';
  costDiscount?: number;
  id: string;
  name: string;
  availability?: "available" | "requires_payment";
  modalities?: { input: string[]; output: string[] };
  officialDocs?: string;
  disabled?: boolean;
  defaultEnabled?: boolean;
}

export interface Provider {
  byokMediaModels?: (import("./byok.js").ByokMediaModel & { disabled?: boolean })[];
  byokPluginEngine?: import("./byok.js").ByokPluginEngineBinding;
  byokPluginModels?: CatalogModel[];
  byokPluginBindingInvalid?: true;
  byokPluginInstallState?: "installing" | "failed" | "unsupported" | "installed" | "confirmation-required" | "permissions-blocked";
  id: string;
  name: string;
  source: ProviderSource;
  customIcon?: string;
  agents: AgentKind[];
  auth: { method: AuthMethod; oauth?: OAuthProviderDescriptor; native?: NativeSubscriptionAuth };
  subscriptionPool?: 'openai' | 'anthropic';
  access?: ProviderAccess;
  titleModel?: string;
  routing: Partial<Record<AgentKind, RoutingDescriptor>>;
  models: Partial<Record<AgentKind, CatalogModel[]>>;
  imageModels?: ProviderMediaModel[];
  imageDefaults?: { standard: string; draft?: string; best?: string };
  videoModels?: ProviderMediaModel[];
  audioModels?: ProviderMediaModel[];
  evaluationModels?: ProviderMediaModel[];
  videoDefaults?: { standard: string; draft?: string; best?: string };
  embeddingModels?: ProviderMediaModel[];
  embeddingDefaults?: { standard: string; draft?: string; best?: string };
}

export interface RequestImageLimit {
  maxImages: number;
  safetyMargin: number;
}

export function isRequestImageLimit(value: unknown): value is RequestImageLimit {
  if (!value || typeof value !== "object" || !("maxImages" in value) || !("safetyMargin" in value)) return false;
  const { maxImages, safetyMargin } = value;
  return typeof maxImages === "number" && Number.isSafeInteger(maxImages)
    && typeof safetyMargin === "number" && Number.isSafeInteger(safetyMargin)
    && safetyMargin >= 0 && safetyMargin < maxImages;
}

export interface ProviderRuntimeModelConfig extends ModelMetadata {
  requestImageLimit?: RequestImageLimit;
  opaqueModelId?: true;
  listedUpstream?: true;
  missingUpstream?: true;
  discoverySnapshotId?: string;
  discoveredSource?: import("./modelSource.js").DiscoveredModelSource;
  interfaceId?: string;
  interfaceUnavailable?: boolean;
  selectedInterface?: ModelInterfaceSnapshot;
  availableInterfaces?: ModelInterfaceSnapshot[];
  supportsUltrafastMode?: boolean;
  discoveredMetadata?: ModelMetadata;
  discoveredCost?: ModelCost;
  nameExplicit?: boolean;
  id: string;
  name: string;
  api?: PiModelApi;
  piApi?: PiModelApi;
  route?: ProviderModelRouteConfig;
  contextWindow?: number;
  defaultEnabled?: boolean;
  supportsImageInput?: boolean;
  supportsAudioInput?: boolean;
  reasoning?: boolean;
  reasoningEfforts?: Effort[];
  reasoningDefaultEffort?: Effort;
  thinkingToggle?: boolean;
}

export interface ProviderPresetModel extends ProviderRuntimeModelConfig {
  engines?: AgentKind[];
  engineOverrides?: Partial<Record<AgentKind, Partial<ProviderRuntimeModelConfig>>>;
}

export interface ProviderPresetRuntime {
  media?: import("./mediaDirectory.js").PresetMedia;
  wireProtocol?: ProviderWireProtocol;
  baseUrl: string;
  requestPath?: string;
  supportsImageGeneration?: boolean;
  models: ProviderRuntimeModelConfig[];
  headers?: Record<string, string>;
  modelsUrl?: string;
  modelDiscovery?: ProviderModelDiscoverySource[];
  baseUrlEditable?: boolean;
  piCatalogProviderId?: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  nameEn?: string;
  nameZhTW?: string;
  docsUrl?: string;
  regionHint?: "cn" | "global";
  authMethod?: "apiKey" | "none";
  models?: ProviderPresetModel[];
  runtimes: Partial<Record<AgentKind, ProviderPresetRuntime>>;
}

export type PresetSortRegion = "cn" | "global" | "dev";

export interface Catalog {
  version: string;
  providers: Provider[];
  presets?: ProviderPreset[];
  modelRegistry?: ModelRegistry;
}

export interface CustomProviderRuntimeConfig {
  requestImageLimit?: RequestImageLimit;
  supportsDeferredTools?: boolean;
  catalogPresetId?: string;
  wireProtocol?: ProviderWireProtocol;
  baseUrl: string;
  requestPath?: string;
  supportsImageGeneration?: boolean;
  imageApi?: "openai-images";
  videoApi?: ProviderVideoApi;
  models: ProviderRuntimeModelConfig[];
  headers?: Record<string, string>;
  headersState?: "configured" | "unknown";
  modelsUrl?: string;
  piCatalogProviderId?: string;
}

export interface CustomProviderConfig {
  id: string;
  name: string;
  auth?:
    | { method: "apiKey"; oauth?: never; native?: never }
    | { method: "oauth"; oauth: OAuthProviderDescriptor; native?: never }
    | { method: "oauth"; native: NativeSubscriptionAuth; oauth?: never }
    | { method: "none"; oauth?: never; native?: never };
  runtimes: Partial<Record<AgentKind, CustomProviderRuntimeConfig>>;
}
