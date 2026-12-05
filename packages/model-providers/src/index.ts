export { parseModelAccessExchangeRate } from './modelAccessExchangeRate.js';
export { parseModelDisplayPricing, type ModelDisplayPricing, type ModelDisplayPricingSummary, type SummaryQuote } from './modelDisplayPricing.js';
export { compactModelDisplayName } from './compactModelName.js';
export { providerProtocolCandidates, type ProviderProtocolCandidate } from './providerProtocolProbe.js';
export { remoteInvocationModels, withEffectiveModelContextWindows } from './remoteModels.js';
/**
 * @cindy/model-providers — 模型供应商目录 + 路由抽象（纯逻辑，零 Electron / maker-core 运行时依赖）。
 *
 * - types：Provider / CatalogModel / RoutingDescriptor（models.dev 形状 + agents/routing/runtime 扩展）
 * - catalog：内置目录 BUNDLED_CATALOG + parseCatalog 校验
 * - source：目录源解析与加载（公共 API / 旧 OSS / 本地 / bundled 兜底，IO 由 host 注入）
 * - registry：连接状态合成、按 agent 算可见性、resolveRoute 解析路由素材
 */

export {
  BYOK_CREDENTIALS_PATH,
  BYOK_PROVIDERS_PATH,
  BYOK_PROVIDERS_PATHS,
  BYOK_PROVIDERS_V1_PATH,
  BYOK_PROVIDERS_V3_PATH,
  isByokImageMode,
  isByokProviderId,
  parseByokCredentialsResponse,
  parseByokProvidersResponse,
} from './byok.js';
export type {
  ByokCredential,
  ByokModel,
  ByokProvider,
  ByokProvidersResponse,
  ByokUpstreamAccess,
} from './byok.js';

export type {
  AgentKind,
  ModelInterfaceSnapshot,
  ProviderWireProtocol,
  CodexCompatibilityWireProtocol,
  Effort,
  ProviderSource,
  AuthMethod,
  ProviderAccess,
  AuthStrategy,
  RoutingDescriptor,
  ModelCost,
  CatalogModel,
  ProviderMediaModel,
  Provider,
  Catalog,
  CustomProviderConfig,
  CustomProviderRuntimeConfig,
  ProviderModelDiscoverySource,
  ProviderModelRouteConfig,
  ProviderRuntimeModelConfig,
  PiReasoningEffort,
  PiModelApi,
  ProviderVideoApi,
  NativeSubscriptionAuth,
  ProviderPreset,
  ProviderPresetRuntime,
  PresetSortRegion,
  OAuthAuthorizationCodeDescriptor,
  OAuthDeviceCodeDescriptor,
  OAuthProviderDescriptor,
} from "./types.js";

export { NATIVE_SUBSCRIPTION_AUTHS, NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS, PI_MODEL_APIS, PI_REASONING_EFFORTS, PROVIDER_VIDEO_APIS, isProviderVideoApi } from "./types.js";
export { isLocalOnlyProviderForAgent, isOpenAiSubscriptionProvider, isClaudeSubscriptionProvider, supportsSubscriptionFastPolicy, providerCatalogId, isCustomRoutedProvider, isOrganizationManagedProvider, isCindyDistributedProvider, isCindyAutoModelId } from './provider-identity.js';
export { acceptsWebpImageInput, type ImageRouteIdentity } from './imageInputCapability.js';
export { sourceProviderForPreset } from './providerPresetIdentity.js';
export { isMimoTokenPlanPreset } from './mimoPresentation.js';

export {
  effectivePiWireProtocol,
  preservesPiCatalogModels,
  resolvePiModelRoute,
  resolvePiModelWireProtocol,
} from "./pi-catalog-marker.js";
export type { ResolvedPiModelRoute } from "./pi-catalog-marker.js";

export { resolveCodexCompatibilityWireProtocol } from "./codexCompatibility.js";
export { modelProtocolComparison, nativeModelAgents } from "./modelProtocol.js";

export {
  BUNDLED_CATALOG,
  BUILTIN_PROVIDERS,
  claudeSubscriptionOnlyForClaudeCode,
  parseCatalog,
  presetDisplayName,
  sanitizePresets,
  sortPresetsForRegion,
} from "./catalog.js";
export { expandPresetModels } from "./presetModels.js";

export {
  buildUserProvider,
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID,
  projectXaiApiImageModels,
  runtimeCustomProviderId,
  storedCustomProviderId,
  xaiApiOfficialRuntimeAgents,
  XAI_API_CUSTOM_PROVIDER_ID,
} from "./user-provider.js";
export {
  appendProviderRequestPath,
  isLoopbackProviderUrl,
  isProviderRequestPath,
} from "./provider-url.js";
export { findReservedOAuthExtraParam } from "./provider-oauth.js";

export {
  CATALOG_API_PATH,
  CATALOG_CFG_PATH,
  DEFAULT_REMOTE_CATALOG_BUDGET_MS,
  resolveCatalogUrl,
  resolveFallbackCatalogUrl,
  mergeWithBundled,
  loadCatalog,
  loadCatalogWithSource,
} from "./source.js";

export {
  compareModelRegistryRevisions,
  decideModelRegistrySnapshot,
  findModelRegistryRoute,
  resolveModelNativeApi,
  resolveRecommendedAgent,
  resolveCatalogModelNativeApi,
  resolveModelReferencePrice,
  resolveBaseModelReferencePrice,
} from "./modelRegistry.js";
export { modelRegistryCanonicalJson } from "./modelRegistryCanonical.js";
export {
  isModelCurrency,
  parseListModelsResponse,
  parseModelRegistry,
} from "./modelAccessValidator.js";
export type {
  ResolvedModelReferencePrice,
  ResolveModelReferencePriceOptions,
  ResolveBaseModelReferencePriceOptions,
  ModelReferencePriceSelection,
  ModelRegistryRevisionRelation,
  ModelRegistrySnapshotDecision,
} from "./modelRegistry.js";
export * from "./modelAccessBean.js";
export type {
  CatalogSourceConfig,
  CatalogIO,
  CatalogCapabilityEvidence,
  CatalogXdMediaKind,
  CatalogLoadResult,
  CatalogLoadSource,
} from "./source.js";

export {
  buildRegistry,
  providersForAgent,
  connectedProvidersForAgent,
  nativeDefaultSourceId,
  effectiveSourceIdForModel,
  movedCindyAutoSourceId,
  actualSourceIdForModel,
  providerOffersModel,
  getModel,
  sourcesForModel,
  chatEligibleSourcesForModel,
  resolveRoute,
  modelSupportsFastMode,
  sessionModelSupportsFastMode,
} from "./registry.js";
export type {
  ConnectionState,
  ModelDiscoveryFailureState,
  ProviderModelDiscoveryFailure,
  ProviderModelDiscoveryFailureView,
  ProviderView,
  ResolvedRoute,
} from "./registry.js";

export {
  modelDisableKey,
  remoteProviderDisableKey,
  isModelDisabled,
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  isProviderHidden,
} from "./disableOverrides.js";
export type { ModelDisableOverrides } from "./disableOverrides.js";

export {
  isModelVisible,
  buildProviderSections,
  visibleModelUnion,
  resolveModelIconKind,
} from "./sections.js";
export type {
  SectionModel,
  ProviderSection,
  ModelIconKind,
} from "./sections.js";

export {
  modelDefaultEffort,
  defaultEffortForCapabilities,
  resolveEffort,
  resolveRequestedEffort,
  resolveRemoteSwitchEffort,
  composeAtomicModelSelection,
  resolveIntentReselectEffort,
  resolveProviderSwitchEffort,
  clampEffortToSupported,
  EFFORT_VALUES,
  effortRank,
  lowestEffort,
  nearestSupportedEffort,
  reconcileInvocationEffort,
} from "./effortResolution.js";
export { piSupportedEfforts } from "./piThinkingLevels.mjs";

// ── 模型调用标准(2026-07 统一层)─────────────────────────────────────────────
// 清单派生 / 分类徽章 / 调用合成的单点语义,desktop renderer+main 与 mobile 的全部
// 模型消费面分期收口到这里(见 modelList.ts / classification.ts / invocation.ts 头注)。
export { deriveModelList, deriveModelSections } from "./modelList.js";
export type {
  ModelSourceMeta,
  ModelListEntry,
  ModelListSection,
  DeriveModelListOptions,
  ProviderScope,
} from "./modelList.js";

export {
  CHATGPT_MODEL_PREFIX,
  XAI_MODEL_PREFIX,
  SUBSCRIPTION_DIRECT_MODEL_PREFIXES,
  CODEX_GATEWAY_WIRE_PREFIXES,
  isCodexGatewayWireModel,
  stripCodexGatewayWirePrefix,
  isSubscriptionDirectModel,
  isExclusiveXaiModelId,
  exclusiveXaiCatalogModelId,
  isSubscriptionDirectRoute,
  CATEGORY_ORDER,
  CHAT_VENDOR_CATEGORY_ORDER,
  categorize,
  classifyModel,
  isChatEligible,
  groupOf,
  isAgentSelectableModel,
  isModelSelectableForNewRoute,
  groupModelsForDisplay,
  isBudgetModel,
  modelBadges,
  formatContextWindow,
} from "./classification.js";
export type {
  ModelCategory,
  DisplayModel,
  ModelBadges,
} from "./classification.js";

// 统一模型选择器(模型优先)M1:推荐引擎推导 + 跨引擎联合列表(纯逻辑)。
// 规格 docs/product-rules/model-selector-unified.md §2.1 / §2.2 / §4。
export {
  UNIFIED_AGENT_PRIORITY,
  unifiedModelKeyId,
  normalizeModelIdForClassification,
  catalogModelIdCandidates,
  findCatalogModel,
  uniqueRenamedSessionModelId,
  resolveWireModelId,
  candidateAgentsForModel,
  nativeAgentForProviderModel,
  pickRecommendedAgent,
  recommendedAgentForModel,
  resolveAgentCapability,
  unifiedModelEntries,
  resolveStoredModelEntry,
  displayNameOfStoredModelId,
  partitionEntriesByNativeAgent,
  sortEntriesForAgent,
} from "./unifiedSelection.js";
export type {
  SourceResolutionScope,
  CandidateAgentsOptions,
  UnifiedAgentCapability,
  UnifiedModelEntry,
  UnifiedModelEntriesOptions,
} from "./unifiedSelection.js";

export { resolveModelInvocation } from "./invocation.js";
export type {
  InvocationPreferences,
  ScenarioDefaults,
  InvocationCatalogContext,
  ResolvedInvocation,
} from "./invocation.js";

export {
  classifyVisionCapability,
  isKnownNoVisionModel,
  isKnownVisionModel,
  normalizeVisionModelId,
} from "./visionCapability.js";
export type { VisionCapability } from "./visionCapability.js";

export {
  parseLocalModelCatalog,
  localModelDescription,
  isLocalModelLibraryName,
} from "./localModelCatalog.js";
export type {
  LocalModelCatalog,
  LocalCatalogModel,
  LocalModelVariant,
  LocalGgufVariant,
} from "./localModelCatalog.js";

export {
  resolveModelMetadata,
  findBaseModel,
  registryEntryDefaults,
  expandedRegistryEntries,
  pickModelMetadata,
  MODEL_METADATA_FIELDS,
  validModelMetadata,
  mergeModelMetadata,
} from "./modelMetadataLayers.js";
export type { ModelMetadata, BaseModel } from "./modelMetadataLayers.js";

export {
  catalogModelMetadata,
  applyModelMetadata,
} from "./modelMetadataLayers.js";

export { mergeDiscoveredRuntimeModels } from "./modelMetadataLayers.js";
export type { DiscoveredModel } from "./modelMetadataLayers.js";

export { runtimeUserModelMetadata } from "./modelMetadataLayers.js";

export { PROVIDER_MEDIA_FIELDS, providerMediaField, projectProviderMediaModels } from "./providerMediaModels.js";

export { PROVIDER_MODEL_CATALOG, providerModelRecord, providerModelGenerationRecord, providerModelAdapterId, providerPresetModelRecord, providerModelMetadata, providerCatalogForPi, providerModelsForRoute } from "./providerModelCatalog.js";

export { copilotModelsUrl, openAiSpecializedModelDefaults, parseModelsListResponse, isOpenRouterModelsUrl, isOpenHubsModelsUrl } from "./modelDiscovery.js";

export type { ProviderModelRecord } from "./providerModelCatalog.js";

export { providerEndpointBindings, bindProviderEndpoint, bindProviderPresetRuntime, canonicalProviderEndpoint } from "./providerEndpointTemplate.js";

export { providerSetupLink } from './providerSetupLinks.js';
export { providerPresetOAuth, providerPresetOAuthRuntimes, providerOAuthContract } from './providerPresetOAuth.js';

export { alignModelApiRoute, providerWireProtocolForApi, providerBaseUrlForApi } from "./providerInterfaceRoutes.js";

export { availableModelInterfaces, modelWithInterface, MODEL_INTERFACE_CAPABILITIES } from './providerInterfaceRoutes.js';
export {
  selectRoute,
  deliveredForDispatch,
  arenaScoreFor,
  catalogEffortsFrom,
  arenaFrontier,
  RoutePolicyError,
  ROUTE_FIELDS,
} from './routePolicy.js';
export {
  arenaCostCentsFor,
  arenaNameFor,
  buildLeaderboard,
  normalizeEffort,
} from './modelLeaderboard.js';
export {
  candidatesFromProviders,
  capabilitiesForRoute,
  capabilitiesForTask,
  DEFAULT_TASK_TYPE,
  planTask,
  routableRoutes,
} from './routePreview.js';
export type {
  CandidateOptions,
  PlanTaskInput,
  ProviderDirectoryEntry,
  ProviderModelEntry,
  RoutableRoute,
} from './routePreview.js';
export type {
  CatalogRouteEntry,
  Leaderboard,
  LeaderboardRow,
  LeaderboardRoute,
} from './modelLeaderboard.js';
export type {
  RouteRequest,
  RouteCandidate,
  RouteDecision,
  RouteAction,
  RouteSelectionReason,
  RouteExclusionReason,
  RouteTaskType,
  RouteTuple,
  RouteEngine,
  ArenaBoard,
  CatalogEfforts,
} from './routePolicy.js';
export * from './providerDetection.js';

export { validDiscoveredModelSource, modelSupplierLabel } from './modelSource.js';
export type { DiscoveredModelSource } from './modelSource.js';
export {
  markedSelectionAliasGroups, projectSelectionAliases, inheritSelectionAliasPreferences,
  selectionAliasTargets, type SelectionAliasGroup, type SelectionAliasPreferences,
} from './selectionAliasGroups.js';

export { xaiAccountKey, effectiveSubscriptionAccountKeys, sameSubscriptionAccounts, subscriptionAccountsWithin, sameRunLocationProvider, duplicateSubscriptionProviders, subscriptionModelsCoveredBy, listedSourceFolds, effectiveRunLocation, RUN_LOCATION_LOCAL } from './subscriptionIdentity.js';
export type { ListedSourceComputer, ListedSourceRef, ListedSourcesInput, ListedSourceFolds } from './subscriptionIdentity.js';
