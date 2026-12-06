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
} from '@cindy/model-providers';
/**
 * active-catalog —— 进程级「当前生效目录」单例(纯状态 holder,零 Electron 依赖)。
 *
 * 设计(用户敲定):OSS 上的 `providers.json` 是运行时真源,启动时(splash 阶段)由
 * `ensureActiveCatalogLoaded`(见 createDesktopProviderService.ts)拉取一次、存进这里、
 * **无 TTL**;内置 `BUNDLED_CATALOG` 仅作「尚未加载完成 / 拉取失败」时的兜底。
 *
 * **自定义供应商**:用户在本机配置的 user provider(见 custom-provider-store)经
 * `buildUserProvider` 展开成标准 `Provider` 后由 `setCustomProviders` 注入,**追加在内置之后**。
 * `getActiveCatalog()` 返回 base + custom 的合并结果——下游(路由 / 选择器 / listProviders)
 * 不区分内置 / 自定义,统一消费。custom 追加在后:`deriveAvailableModels` 保持内置同名 id
 * 的首见展示元数据；Pi 的扁平 capability 另对涉及 custom 的 effort 做交集，避免旧消费者
 * 在丢失 provider provenance 后展示某条实际路由不支持的档位。
 *
 * 所有消费方统一读 `getActiveCatalog()`,而非各自 import `BUNDLED_CATALOG`:
 *   - maker availableModels 派生(maker-host/index.ts)
 *   - 统一路由器(provider-route.ts)
 *   - 会话标题模型(provider-one-shot.ts)
 *   - 供应商注册表(provider-service.ts,经 createDesktopProviderService 注入)
 *
 * 「启动 await 一次、之后全同步读」是关键:`getActiveCatalog()` 同步返回,消费方(含路由
 * 热路径)零额外 async / 零额外网络往返。合并结果惰性缓存(base / custom 变更时失效,
 * 下次读时重算),热路径零额外分配。本模块刻意**不依赖 Electron**——electron net/fs 落地在
 * createDesktopProviderService.ts,这样依赖本 holder 的纯逻辑模块(及其单测)不被 electron 污染。
 */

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

/** OSS / bundled 加载来的基础目录;null = 尚未加载(回落 BUNDLED_CATALOG)。 */
let base: Catalog | null = null;
/** Exact accepted Cindy Server/local/LKG snapshot before bundled compatibility backfill. */
let piGatewayAuthorityCatalog: Catalog | null = null;
/** 当前基础目录是否由本次配置的 Catalog 真源明确证明；fallback 只保兼容元数据。 */
let baseCapabilityEvidence: CatalogCapabilityEvidence = 'fallback';
/** XD media fields inherited from bundled rather than proven by the current source. */
let baseUnverifiedXdMediaKinds: ReadonlySet<CatalogXdMediaKind> = new Set([
  'image',
  'video',
  'embedding',
]);
/** Last trusted Registry used only to re-project user configs; it never changes catalog membership. */
let trustedCustomProviderRegistry: Catalog['modelRegistry'] = BUNDLED_CATALOG.modelRegistry;
/** 用户自定义供应商(已 buildUserProvider 展开的标准 Provider),追加在 base 之后。 */
let custom: Provider[] = [];
let managed: Provider[] = [];
/** 当前 owner 的原始配置；仅用于 Registry 热更新后的运行时重投影。 */
let customConfigs: CustomProviderConfig[] | null = null;
/** A provider Cindy created for subscription accounts (2026-11-13), as shown in the catalog. */
export interface SubscriptionPoolProviderEntry {
  id: string;
  kind: 'openai' | 'anthropic';
  name: string;
}
/** 当前 owner 为订阅账号新建的供应商；在合并目录末尾按同类内置订阅镜像出条目。 */
let subscriptionPoolProviders: SubscriptionPoolProviderEntry[] = [];
/**
 * codex cache 派生的规范化模型快照(原始 slug,不带 chatgpt/ 前缀)。先 augment 到
 * openai.codex,再从生效后的 codex 列表投影 openai.claude-code bridge,确保两边名称和排序同源。
 * **additions-only**:静态 id first-wins,cache 只补未来新增模型,不会覆盖目录的受控能力元数据。
 */
let discoveredCodex: CatalogModel[] = [];
/** API-route engine report; never mixed with OAuth membership or persisted user edits. */
let codexApiModels: CatalogModel[] | null = null;
const getDiscoveredModelMetadata: NonNullable<Parameters<typeof buildUserProvider>[1]>['getDiscoveredModelMetadata'] =
  (agent, model, routing) => codexApiModelMetadata(codexApiModels, agent, model, routing);
/** Mirrors credential presence only; secrets stay in the existing secret store. */
let openAiImagesApiKeyConfigured = false;
/**
 * 通用 OAuth 供应商（auth.oauth 描述符）的动态发现模型:providerId → per-agent 增量。
 * 语义同 discoveredCodex:**additions-only**,只补目录里没有的新 id,静态条目 first-wins,
 * 空/坏数据绝不抹掉静态兜底。由 generic-oauth 的 models 发现流程写入。
 */
const discoveredByProvider = new Map<string, Partial<Record<AgentKind, CatalogModel[]>>>();

/**
 * xAI 订阅账号从官方 `/v1/user` → `/v1/models` 读到的权威成员清单。
 *
 * `null` = 当前 owner 尚无成功账号快照，允许公共 Catalog / bundled 只作为启动救急；
 * `[]` = 本次发现没有条目，不抹除公共声明。成员保存为 canonical `xai/grok-*`，
 * 补充 Claude/Codex 公共声明；Pi 消费显式的逐 Harness 声明。遗漏不构成禁止。
 */
export type { XaiDiscoveredModel } from './model-discovery/xai-models.js';
import type { XaiDiscoveredModel } from './model-discovery/xai-models.js';

let xaiDiscoveredModels: XaiDiscoveredModel[] | null = null;
const xaiAccountModels = new Map<string, XaiDiscoveredModel[]>();
/**
 * 供应商媒体模型动态发现快照。成功快照决定当前账号的型号存在性，静态／远端
 * 同 id 条目只提供 first-wins 展示元数据；发现失败不写本 Map，完整回落静态目录。
 * 媒体字段显式 `[]` 是服务端停用信号，合并时不得被本快照复活。
 */
const discoveredMediaByProvider = new Map<
  string,
  {
    imageModels?: NonNullable<Provider['imageModels']>;
    videoModels?: NonNullable<Provider['videoModels']>;
  }
>();
/** Gateway supports only its portable HTTP APIs, not native cloud credential APIs. */
type PiModelApi = Extract<NativePiModelApi, 'anthropic-messages' | 'openai-responses' | 'openai-completions' | 'google-generative-ai'>;

/** 单 tab 能力覆盖块(shared/modelAccess ModelAccessAgentOverride 同形)。 */
export interface XdGatewayAgentOverride {
  contextWindow?: number;
  efforts?: string[];
  defaultEffort?: string | null;
  supportsFastMode?: boolean;
  defaultEnabled?: boolean;
  wireProtocol?: PiModelApi;
}

/**
 * 服务端下发的 XD 网关模型条目(shared/modelAccess ModelAccessGatewayModel 的子集)。
 * 命名沿用历史("聊天"),但条目本身不保证是聊天模型——v4 同时包含 chat 与媒体模型，
 * 客户端一律按 agents/mode 投影到对应消费面，不从 id 猜测类型。
 *
 * 能力字段已由服务端一次归一化,客户端不再二次转换(见 model-access/index.ts)。
 */
export interface XdGatewayModelInfo {
  realtimePurpose?: RealtimePurpose;
  realtimeEndpoints?: RealtimeEndpoint[];
  displayPricing?: ModelDisplayPricing;
  currency?: 'USD' | 'CNY';
  id: string;
  availability?: 'available' | 'requires_payment';
  silentSwitch?: boolean;
  /** Gateway 原生 mode(issue #882,权威分类字段;缺省时下游按 id 正则兜底)。 */
  mode?: string;
  /** AIGateway 折扣比例(0..1),折后价 = 原价 × (1 - costDiscount)。 */
  costDiscount?: number;
  /** AIGateway 标准 token 单价(per token)。 */
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  /** AIGateway 缓存 token 单价(per token);参与「免费」判定与价格展示。 */
  cacheReadInputTokenCost?: number;
  cacheCreationInputTokenCost?: number;
  /** AIGateway 实时语音音频 token / 时长单价，供 Settings → Voice 实时估算每分钟费用。 */
  inputCostPerAudioToken?: number;
  outputCostPerAudioToken?: number;
  inputCostPerAudioPerSecond?: number;
  outputCostPerAudioPerSecond?: number;
  inputCostPerSecond?: number;
  outputCostPerSecond?: number;
  /** 进哪些 runtime tab；v3 由服务端完整下发。 */
  agents?: AgentKind[];
  name?: string;
  group?: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  efforts?: string[];
  defaultEffort?: string | null;
  sortOrder?: number;
  /** Fast 支持;缺省按 false(上游未声明时不猜测能力)。 */
  supportsFastMode?: boolean;
  /** 默认可见性;缺省按 true。 */
  defaultEnabled?: boolean;
  /**
   * 新对话默认种子的 agent 标记(服务端 /models 下发的 newSessionDefault)。
   */
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
  /** 展示图标 id(AI Gateway 设定;缺省 / 未知值渲染层回落来源供应商标)。 */
  icon?: string;
  modalities?: { input: string[]; output: string[] };
  /** per-tab 能力覆盖。 */
  perAgent?: Partial<Record<AgentKind, XdGatewayAgentOverride>>;
}

export function isXdGatewaySilentSwitchTarget(model: XdGatewayModelInfo, agent: AgentKind): boolean {
  const runtime = model.perAgent?.[agent];
  return model.silentSwitch === true && model.availability === 'available' && model.defaultEnabled !== false &&
    model.agents?.length === 1 && model.agents[0] === agent &&
    Boolean(runtime?.wireProtocol) && runtime?.defaultEnabled !== false;
}

/**
 * XD 网关(内置 xd 供应商)的**权威模型清单**(model-access-server GET /models:
 * AIGateway /model-groups 投影 + 服务端内置常量表富化;2026-07-17 定案:XD 模型
 * 列表完全以网关为准,不再由 OSS 产品目录决定)。未登录 / 拉取失败 / 空响应时
 * 保持空数组,绝不把产品目录里的静态模型冒充成网关实时可用模型。有值时 xd
 * 供应商的模型列表整体重建。模型、tab 归属、展示元数据和价格都只读服务端条目；
 * v3 必需字段在协议边界严格校验；这里不读取公共 Catalog，也不按模型 id 或固定常量补值。
 */
let xdGatewayModels: XdGatewayModelInfo[] = [];
/** 服务端 `/models` (V5 + `realtime_guides`) 下发的推荐实时语音两档默认目标；缺省或无权限时为 null。 */
let xdRealtimeVoiceDefaults: RealtimeVoiceDefaults | null = null;
/** 当前账号最近一次 `/models` 成功响应；false 时清单缺席不能作为模型不存在的 deny 证据。 */
let xdGatewayModelsAuthoritative = false;
/**
 * 最近一次网关快照是否已把 embedding 能力交给网关判定。
 *
 * 刷新失败时会把过期的 requires_payment 行从活动目录移除；即使因此暂时没有
 * embedding 条目，也不能再回退到 bundled embedding。账号边界显式置为 true，
 * 直到新账号收到首个权威快照；测试清理和非账号的空快照才会重置它。
 */
let xdGatewayEmbeddingFallbackSuppressed = false;
/**
 * 最近一次成功 v5 响应明确拒绝的 XD 对话路由。
 *
 * 刷新失败时活动目录会隐藏过期的付费营销行，但既有会话的派发终检仍须保留这份
 * fail-closed 证据；只有更新的成功响应或账号边界清空才能撤销。
 */
let xdGatewayPaymentRequiredRoutes = new Set<string>();
/**
 * XD 模型里「由客户端投影给 Codex、但走 Anthropic Messages bridge」的 id 集合。
 * Responses → Anthropic Messages bridge，不能误用 XD 的原生 Responses 路由。
 * Set 在模型目录刷新时一次性派生，路由热路径只做 O(1) 查询。
 */
let xdCodexAnthropicBridgeModelIds = new Set<string>();

/**
 * Anthropic(Claude.ai 订阅)的**发现清单**:由 host 的 anthropic 发现流程注入
 * (会话 init 与主动探测的 SDK supportedModels,见 maker-host/model-discovery/anthropic.ts)。
 * 它是 anthropic root 成员的唯一来源:registry 只给其中的型号补资料、标 retired,
 * 不补入 SDK 没返回的型号(2026-09-27 起)。
 */
let anthropicModels: CatalogModel[] = [];

/**
 * 用户本地目录 override(model-catalog-override-store 读入的已清洗快照)。
 * local 永远最高:远端刷新只换 base/registry 层,合并期最后作用于 root。
 */
let localOverrides: ModelCatalogOverrides = EMPTY_MODEL_CATALOG_OVERRIDES;

/** 最近一次合并的 registry 实体化告警(单 route 隔离不拖垮其余;刷新路径读走打日志)。 */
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

/**
 * 档位集合 → **规范升序**数组(低 → 高)。x.ai discovery 的 payload 是降序,而下游
 * (滑杆按下标画轴、`efforts[0]`=最低 / `efforts.at(-1)`=最高的全部取值点)契约都是
 * 升序 —— 此前只有 Grok 4.6 经 mergeKnownXaiEfforts 顺带归一,其余条目原样透传,
 * Grok 4.5 的滑杆整条轴反向(Chris 2026-08-19 实测)。所有 xAI 条目统一过这一道。
 */
function canonicalEffortOrder(list: readonly Effort[] | undefined): Effort[] {
  const seen = new Set<Effort>(list ?? []);
  return EFFORT_RANK.filter((effort) => seen.has(effort));
}

/** Union discovery with the known official ladder so an incomplete SuperGrok payload cannot hide xhigh.
 * Official source (2026-08-16): https://docs.x.ai/developers/model-capabilities/text/reasoning
 * Grok 4.6 = low | medium | high (default) | xhigh. */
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
  // efforts 已规范升序(canonicalEffortOrder):'official-high' 的兜底 = 最高档;
  // 'first' 的兜底 = 最低档 —— 没有任何来源声明默认时保守起步,这条路仅在
  // discovery / registry / catalog 三处默认全缺时才会走到(实测 payload 都带 default)。
  return fallback === 'official-high'
    ? (efforts[efforts.length - 1] ?? null)
    : (efforts[0] ?? null);
}

/** SuperGrok discovery supplies capabilities; Cindy's model default wins when declared. */
function resolveXaiAccountCapabilities(
  entry: XaiDiscoveredModel,
  baselineEfforts: readonly Effort[] | undefined,
  registryDefault: Effort | null | undefined,
  catalogDefault: Effort | null | undefined,
): { efforts: Effort[]; defaultEffort: Effort | null } {
  const isGrok46 = isOfficialGrok46Id(entry.id);
  // 非 4.6 仍「以 discovery 为准」(不与官方梯子并集),但**顺序必须归一**:discovery 层
  // 已排过一道(model-discovery/xai.ts canonicalEffortOrder),这里再兜一次是防御 ——
  // efforts 是外部输入(payload / 磁盘缓存 / registry 静态值),任何一路漏排都会让滑杆反向。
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

/** Registry overlay 会写回静态档位;非 4.6 的 discovery 显式值必须压过它。 */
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
  // Gemini Gateway can expose Responses even though Gemini's native API is Google.
  // Honor that explicit execution route in every region before native metadata selects an
  // unavailable /v1beta entry point (#9288). Keep the native identity for presentation;
  // direct Google providers and Gateway routes without this declaration retain their policy.
  if (
    nativeApi === 'google-generative-ai' &&
    model.perAgent?.pi?.wireProtocol === 'openai-responses'
  ) return 'openai-responses';
  if (nativeApi) return nativeApi;
  const declared = piGatewayAuthorityCatalog
    ? resolveCatalogPiGatewayModelApi(piGatewayAuthorityCatalog, model.id)
    : undefined;
  if (declared !== undefined) return declared === null || isPiModelApi(declared) ? declared : null;
  // Explicit unknowns can keep an independently declared execution route, but that route
  // must never be presented as canonical. Missing metadata was already filled locally above.
  if ((base?.modelRegistry?.schemaVersion ?? 0) >= 3 || nativeApi === null) {
    return resolveXdPiGatewayHintModelApi(model);
  }
  return undefined;
}

/** Cindy owns the canonical API independently of Gateway's execution hints.
 * Server omissions (including V3) use the local declarations; explicit corrections,
 * unknowns and retirements still win. No prices, windows or availability are backfilled.
 */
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
  // Except for the explicit Gemini Responses route handled above, retain source authority:
  // Cindy Server downloaded Catalog > version-matched local Pi table > Cindy AI Gateway hint.
  const catalogApi = resolveXdPiGatewayServerModelApi(model);
  if (catalogApi !== undefined) return catalogApi;
  const localApi = resolveBundledPiGatewayModelProfile(model.id)?.api;
  if (localApi !== undefined) return isPiModelApi(localApi) ? localApi : null;
  return resolveXdPiGatewayHintModelApi(model);
}

function xdGatewayTargetAgents(model: XdGatewayModelInfo): AgentKind[] {
  // Pi's exact binary catalog is probed only when a session starts, after capabilities are built.
  // Keep declared Pi membership provisional here unless Cindy Server has an exact Registry
  // tombstone; the final resolver removes or rejects any other unsafe Gateway route, while same-id
  // subscription/BYOM models remain usable.
  const serverRetired =
    piGatewayAuthorityCatalog !== null &&
    isCatalogPiGatewayModelRetired(piGatewayAuthorityCatalog, model.id);
  return (model.agents ?? []).filter((agent) => agent !== 'pi' || !serverRetired);
}

/** Resolve Pi's execution policy, including local metadata for Server omissions.
 * An explicit unknown keeps only an independently declared execution route.
 */
export function resolveXdPiGatewayServerApi(modelId: string): PiModelApi | null | undefined {
  const normalized = modelId.replace(/\[1m\]$/, '');
  const gatewayModel = xdGatewayModels.find((model) => model.id === normalized);
  if (!gatewayModel?.agents?.includes('pi')) return undefined;
  return resolveXdPiGatewayServerModelApi(gatewayModel);
}

/** Resolve only Cindy AI Gateway's last-priority protocol hint. */
export function resolveXdPiGatewayHintApi(modelId: string): PiModelApi | null | undefined {
  const normalized = modelId.replace(/\[1m\]$/, '');
  const gatewayModel = xdGatewayModels.find((model) => model.id === normalized);
  if (!gatewayModel?.agents?.includes('pi')) return undefined;
  return resolveXdPiGatewayHintModelApi(gatewayModel);
}

/** Resolve Pi API in Cindy Server > local Pi table > Cindy AI Gateway order. */
export function resolveXdPiGatewayApi(modelId: string): PiModelApi | null | undefined {
  const normalized = modelId.replace(/\[1m\]$/, '');
  const gatewayModel = xdGatewayModels.find((model) => model.id === normalized);
  if (!gatewayModel?.agents?.includes('pi')) return undefined;
  return resolveXdPiGatewayModelApi(gatewayModel);
}

/** Legacy wire vocabulary for HTTP-only consumers that cannot represent Google's native API. */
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

/** 派生 XD 中「仅 claude-code 面（投影给 Claude）、无 codex 原生」的模型 id 集合。 */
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

/** 当前 XD 模型是否由客户端投影给 Codex、并应走 Anthropic Messages bridge。 */
export function isXdCodexAnthropicBridgeModel(modelId: string): boolean {
  // Codex 会把 1M 上下文选择编码成 wire model 后缀；目录身份仍是原始 model id。
  // wire model 还可能带 `openai-codex/` / `codex/` 前缀（运行时传给路由判定的形态）；
  // 剥到目录身份再查，否则投影特例不命中、误走 Responses 面。
  const normalized = stripCodexGatewayWirePrefix(modelId.replace(/\[1m\]$/, ''));
  return xdCodexAnthropicBridgeModelIds.has(normalized);
}

/** base + custom + discovered augment 的合并缓存;null = 待重算(惰性)。 */
let merged: Catalog | null = null;
/** 当前 registry 的 Anthropic 路由元数据索引；目录变化时与 merged 一起失效。 */
let effectiveRegistryMetaIndex: Map<string, RegistryMetaFields> | null = null;

/**
 * 目录修订号。所有会改变 getActiveCatalog() 结果的写入都必须经过 markChanged，
 * 让 main 能先同步刷新 Maker capabilities，再向 renderer 广播同一代目录。
 */
let revision = 0;

/** Electron 相关副作用由 desktop host 注入，本模块继续保持纯状态容器。 */
let changedListener: ((nextRevision: number) => void) | null = null;
const catalogListeners = new Set<(nextRevision: number) => void>();

function markChanged(): void {
  merged = null;
  effectiveRegistryMetaIndex = null;
  revision += 1;
  changedListener?.(revision);
  for (const listener of catalogListeners) {
    try {
      listener(revision);
    } catch {
      /* Observers must not break catalog publication. */
    }
  }
}

/** additions-only:静态同 id first-wins；Codex 投影可显式要求按 sortOrder 稳定重排。 */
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
  // undefined = 这份原始目录没有声明能力；正常加载路径会先由 source 用 bundled
  // 补旧目录。[] 则是明确停用。两种情况都不能仅凭账号发现把能力凭空复活。
  if (!existing || existing.length === 0) return provider;
  // 官方端点成功返回空清单 = 当前账号此类媒体没有可执行型号。它与请求失败不同，
  // 必须清掉旧快照／静态兜底，不能继续展示一个账号实际不可用的型号。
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

/**
 * 以生效 Codex 列表校正 bridge 的展示名称 / 排序，同时保留 bridge 自己的 context、effort、
 * defaultEnabled 等 runtime 能力。这样旧远端目录里曾固化的本地化后缀也不会继续泄漏。
 *
 * claude-code bridge 受 registry membership 门控(route.agents 不含 claude-code 的
 * 模型经 `claudeExcluded` 排除)。Pi 不在这里派生，而是由自己的本地目录装配。
 */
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

/** 静态段被淘汰的供应商：先清空 providers.models，再由 discovery + Registry/local root 装配。 */
const DYNAMIC_LIST_PROVIDER_IDS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'xd']);

/**
 * Anthropic discovery 映射阶段读取的 Registry 字段子集：上游缺字段时先用它补齐，
 * 随后的 root 装配仍按统一优先级 local > Registry 显式 > discovery 显式。
 * 这只是 discovery 适配器的同步查询索引，不是另一套合并权威。
 */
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
  // 模型 registry 的路由与 perAgent 覆盖只按 claude-code / codex 建键;Pi 是动态 BYOM,
  // 无 registry per-agent 覆盖,按 agent 无关处理(取条目基线元数据)。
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

/** Registry 是动态发现缺少能力信息时唯一的产品元数据基线。 */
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

/**
 * 返回目录为该 Anthropic 订阅型号登记的名称(按精确 route modelId 命中);未登记返回 null。
 * 只供动态发现把 SDK 的系列简称解析为具体型号、并为其取显示名;不授予存在性。
 */
export function getCindyAnthropicModelName(modelId: string): string | null {
  return buildEffectiveRegistryMetaIndex().get(modelId)?.name ?? null;
}

/** 返回当前目录的已知上下文窗口；只供动态发现缺少上游明确值时兜底。 */
export function getCindyModelContextWindow(modelId: string): number | null {
  return buildEffectiveRegistryMetaIndex().get(modelId)?.contextWindow ?? null;
}

/**
 * 返回当前目录的模型 effort 基线。只供动态发现缺少 capability 字段时兜底；
 * 模型存在性由 discovery 证据或通过 policy 门禁的 Registry presence 决定。
 */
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

/** 按 sortOrder 稳定排序(无 sortOrder 排最后,按进入序)——与 augmentModels 同口径。 */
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

/**
 * 账号清单是订阅模型顺序的权威:账号返回的模型按账号顺序在前，只在 Registry 里有的
 * 模型按 Registry sortOrder 接在其后。结果重写为连续 sortOrder,让选择器、新对话默认、
 * bridge 等所有按 sortOrder 取序的下游共用同一顺序；Registry 缺条目或缺 sortOrder
 * 不再让新模型排错位置。账号清单为空时原样返回，Registry 顺序作兜底。
 */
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

/**
 * OpenAI 订阅的 Pi 清单与 Codex root 共用账号顺序和目录的「不默认显示」标记；成员与
 * Pi 专属能力仍来自 Pi 目录。账号清单为空时保留 Pi 目录原顺序。
 */
function alignOpenAiPiWithAccount(
  pi: readonly CatalogModel[],
  accountCodex: readonly CatalogModel[],
  registry: Catalog['modelRegistry'],
): CatalogModel[] {
  const account = accountCodex.map((model) => ({
    ...model,
    id: normalizePiModelId('openai', model.id),
  }));
  const ordered = account.length > 0 ? sortModelsByOrder(applyAccountOrder(pi, account)) : [...pi];
  return ordered.map((model) => {
    const bare = model.id.startsWith(CHATGPT_MODEL_PREFIX)
      ? model.id.slice(CHATGPT_MODEL_PREFIX.length)
      : model.id;
    const entry =
      registry?.models.find((candidate) => candidate.id === `openai/${bare}`) ??
      findModelRegistryRoute(registry, 'openai', bare)?.entry;
    return entry?.defaultEnabled === false && model.defaultEnabled !== false
      ? { ...model, defaultEnabled: false }
      : model;
  });
}

/**
 * root 装配:registry plan(overlay / 实体化 / retired 标记)→ 账号顺序 → 本地 override
 * (addition 整条胜 + patch 逐字段)→ retired 复标——patch 改 status 也压不掉
 * 远端 tombstone,唯一复活通道是完整 local addition(hasLocalAddition 豁免)。
 * 合并后始终按最终 sortOrder 稳定重排；xAI legacy 根保留
 * Registry 声明顺序，与服务端投影给旧客户端的数组保持逐项兼容。
 */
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
  // The subscription Registry historically stores a working default in
  // contextWindow. Codex's separate native maximum must survive that overlay.
  // Apply before user overrides so full local additions still win as a unit.
  if (providerId === 'openai' && agent === 'codex') {
    const nativeModels = new Map(models.map((model) => [model.id, model]));
    out = out.map((model) => {
      const native = nativeModels.get(model.id);
      return {
        ...model,
        ...(native?.contextWindowMax !== undefined
          ? { contextWindowMax: native.contextWindowMax }
          : {}),
        // A stale Registry cannot enable a speed tier absent from the account.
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
  // 用户本地 sortOrder patch 仍在其后生效(local 永远最高)。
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

/** Registry / local override 只能补账号已返回的条目，不能重新实体化账号没有的成员。 */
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

/** Keep the removable image flag's source in step with retained metadata layers. */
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
    // The server catalog may predate a client-known variant. Its bundled visibility
    // remains a sparse fallback; explicit server and later user choices still win.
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

/** 动态供应商只清空 Codex/Claude；Pi 本地目录不能跟着清空再从其它 harness 重建。 */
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

/**
 * Public Pi declarations seed membership; account discovery can add new models.
 * Explicit empty declarations disable the runtime. Missing fields use the bundled
 * declaration, while native SDK capabilities remain independent of sibling Harnesses.
 */
function declaredPiModels(providerId: string, discovered: readonly CatalogModel[] = []): CatalogModel[] {
  const bundled =
    BUNDLED_CATALOG.providers.find((provider) => provider.id === providerId)?.models.pi ?? [];
  const explicit = (piGatewayAuthorityCatalog ?? base)?.providers.find(
    (provider) => provider.id === providerId,
  )?.models.pi;
  const fallbackById = new Map(bundled.map((model) => [normalizePiModelId(providerId, model.id), model]));
  const declared = (explicit ?? bundled).map((model) => {
    const id = normalizePiModelId(providerId, model.id);
    // Legacy efforts/defaultEffort are defaults. The optional reasoning fields
    // explicitly declare a Pi protocol constraint, separate from that fallback.
    const constrainedEfforts = model.reasoning === false ? [] : model.reasoningEfforts;
    return {
      ...fallbackById.get(id), ...model, id,
      // Do not let the fallback SDK's discovery provenance override explicit
      // server fields when the shared metadata resolver runs below.
      ...(explicit !== undefined ? {
        discoveredMetadata: constrainedEfforts !== undefined
          ? { ...model.discoveredMetadata, efforts: constrainedEfforts }
          : model.discoveredMetadata,
      } : {}),
    };
  });
  // An explicitly disabled Pi runtime stays disabled. Otherwise subscription
  // discovery provides new account members independently of the SDK's model list.
  if (explicit?.length === 0 || discovered.length === 0) return declared;
  const piApi = providerId === 'openai' ? 'openai-responses' as const
    : providerId === 'anthropic' ? 'anthropic-messages' as const : undefined;
  if (!piApi) return declared;
  const byId = new Map(declared.map(model => [model.id, model]));
  for (const model of discovered) {
    const id = normalizePiModelId(providerId, model.id);
    // Codex/Claude SDK limits describe those Harnesses, not Pi. Discovery adds
    // membership but cannot overwrite an existing Pi model's transport/capabilities.
    if (byId.has(id)) continue;
    if (model.status === 'retired' || findModelRegistryRoute(
      (base ?? BUNDLED_CATALOG).modelRegistry, providerId, model.id,
    )?.entry.status === 'retired') continue;
    // A sibling Harness discovers membership, not Pi-specific thinking tiers.
    // Keep portable tiers as a fallback for unknown models; known models inherit
    // the Registry, and Codex-only labels cannot become Pi capabilities.
    const metadata = { ...(model.discoveredMetadata ?? catalogModelMetadata(model)) };
    delete metadata.efforts;
    delete metadata.defaultEffort;
    // Stored Codex runtime settings are not Pi user overrides. Reapplying them
    // after projection would replace Pi's resolved tiers and defaults.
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
  // Embedding is a provider-level capability, so it must be projected separately from
  // agent-bound `models`. A gateway snapshot that explicitly includes embedding models is
  // authoritative for the current account; payment-only entries must not unlock chat indexing.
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
      // Keep the dedicated voice aliases (including qualified variants) in the
      // raw catalog for Settings → Voice, not in the provider's model list.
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
  // registry 消费计划(实体化/overlay/retired/bridge 门控)一次算好;单 route 的
  // 作者错误隔离进 warnings,由刷新路径读走打日志,不拖垮其余条目。
  const plan = planRegistryRoots(b.modelRegistry);
  lastPlanWarnings = plan.warnings;
  // XD 的模型成员与媒体清单都由下方 `/models` 权威重建。Catalog 只保留 provider
  // 身份壳；其中残留的旧媒体字段不得成为第二事实源。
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
    // 远端目录若仍给 Claude 订阅声明 Codex / Pi 路由,按客户端合规边界收窄(见 builtin.ts)。
    .map(claudeSubscriptionOnlyForClaudeCode)
    .map((provider) =>
      projectProviderMediaModels(provider, b.modelRegistry, { addDeclared: true }),
    );
  if (xdShell) providerSources.splice(Math.max(0, remoteXdIndex), 0, xdShell);
  let providers: Provider[] = providerSources;

  // 先清零已退役的静态 providers.models 段：无论目录来自 bundled 还是远端，
  // OpenAI/Anthropic 的 root 都只由 discovery 证据 + Registry presence + local
  // addition 重新装配；XD 随后仍由 Gateway /models 独占重建。
  const normalized = providers.map((p) =>
    DYNAMIC_LIST_PROVIDER_IDS.has(p.id) ? withEmptyModels(p) : p,
  );
  if (normalized.some((p, index) => p !== providers[index])) providers = normalized;

  // Codex root 消费其发现快照；Pi 后续独立补新型号，不继承 Codex 专属能力。
  const withCodexDiscovery = providers.map((p) =>
    p.id === 'openai' ? augmentModels(p, 'codex', [...codexModels], true) : p,
  );
  if (withCodexDiscovery.some((p, index) => p !== providers[index])) {
    providers = withCodexDiscovery;
  }

  // 自定义供应商先追加、再做通用发现 augment——顺序反了的话,自定义 OAuth 供应商
  // 的发现模型永远合不进目录(map 只扫过内置列表)。
  if (custom.length > 0) {
    // Bind the public image definition before applying any account discovery or overrides.
    // Copying the final builtin connection would leak its Platform-key membership/preferences.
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

  // 通用 OAuth 供应商的发现模型(additions-only,per provider × agent;内置与自定义同待遇)。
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
  // ── root 装配 + 投影(2026-08-02 模型平面收敛,拓扑见 model-plane/modelPlanePolicy.ts)。
  // 每个 allowlist 供应商:registry presence 实体化/overlay + retired 标记 → 本地
  // override(local 永远最高)→ wire bridge 从最终 root 统一重算；Pi 不参与。
  // 优先级:local addition/patch > registry 显式字段 > discovery 显式值 > 静态兜底。
  // 成员只来自供应商返回的清单:registry 只给已返回的型号补资料、标 retired,不补
  // 账号没返回的型号(2026-09-27 起;xAI 尚无账号快照时的静态兼容路径除外)。
  providers = providers.map((p) => {
    if (isOpenAiSubscriptionProvider(p)) {
      // 独立 ChatGPT 账号把 app-server 清单按返回顺序写进自己的配置(无 sortOrder),
      // 配置顺序即账号顺序。
      const discoveredAccountCodex = discoveredByProvider.get(p.id)?.codex ?? [];
      const accountCodex =
        p.id === 'openai'
          ? codexModels
          : discoveredAccountCodex.length > 0 || p.auth.native !== 'codex'
            ? discoveredAccountCodex
            : (p.models.codex ?? []);
      // 成员只来自账号清单(本机 Codex 的 models_cache / app-server model/list,独立账号
      // 写入自身配置);registry 不补账号没返回的型号。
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
        // 消费端变体(如 [1m])只跟随账号已返回的上游型号出现。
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
            // Restored native accounts keep their discovered members in models.codex.
            // Use the same account snapshot as the root, before Codex-only overlays.
            declaredPiModels('openai', accountCodex),
            accountCodex,
            (base ?? BUNDLED_CATALOG).modelRegistry,
          ),
        },
      };
    }
    if (providerCatalogId(p) === 'anthropic') {
      // Claude 订阅只供 Claude Code(内置 CLI 用它自己的登录),不向 Codex / Pi 投影。
      const accountModels = p.id === 'anthropic' ? claudeModels ?? anthropicModels : [];
      const seed = (p.id === 'anthropic' && claudeModels !== undefined) || accountModels.length > 0
        ? accountModels : (p.models['claude-code'] ?? []);
      // 成员只来自 Claude Code SDK 返回的清单;registry 不补 SDK 没返回的型号。
      const root = assembleRoot(
        'anthropic', 'claude-code', seed, plan, false, false, p.id, accountModels,
      );
      return { ...p, models: { 'claude-code': root } };
    }
    if (providerCatalogId(p) === 'xai') {
      const discovered = p.id === 'xai' ? xaiDiscoveredModels : xaiAccountModels.get(p.id) ?? null;
      // 成功但为空的快照不当作成员清单(与 Anthropic 丢弃空 SDK 结果同口径):更可能是上游
      // 格式或账号状态异常,按尚无快照走静态兼容路径,不把整个 xAI 清单清空。
      const useAccountMembership = discovered !== null && discovered.length > 0;
      const accountModels = discovered ?? [];
      // The bundled-only fallback uses the packaged Claude/Codex list as its own membership seed.
      // A loaded server Catalog keeps its legacy static membership for old server compatibility;
      // Pi's separate local list is assembled below and never participates in this choice.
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
      // 有账号快照时成员以它为准;只有尚无快照(未绑定账号发现)时才沿用静态声明 +
      // registry 实体化的兼容路径。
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
      // Discovery is account evidence shared by all Harnesses. Pi's packaged model list
      // only supplies defaults; new account models can use the declared subscription
      // transport without waiting for a new Pi binary or a public catalog release.
      // Keep an explicit empty public declaration disabled and preserve retired entries.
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

  // XD 网关权威模型清单重建。即使实时清单为空也必须重建为空:不能证明某个模型
  // 当前在网关可用就不显示。成员与通道能力只信实时下发；模型默认深度优先读取
  // Cindy 已接受的 Registry（内置／远程版本统一选取），不重建静态成员:
  //   - perAgent 覆盖块按 tab 应用在基线字段之上;
  //   - efforts 缺失或 [] = 没有可调档位，不合成任何档位;
  //   - defaultEffort 优先 Cindy 已接受的 Registry 模型默认，缺失时按实际能力优先选中档;
  //   - supportsFastMode 缺失保持缺失；defaultEnabled 叠加本地精简陈列策略，用户显式选择另行优先;
  //   - v3 name / contextWindow 已在 HTTP 协议边界强制要求，这里绝不补 id / 200K。
  // 放在所有 augment 之后:只影响 xd 供应商自己的模型列表,同 id 模型经其它供应商
  // (如 anthropic 订阅直连)仍照常可用。
  const gwModels = xdGatewayModels;
  providers = providers.map((p) => {
    if (p.id !== 'xd') return p;
    const agentKeys = Object.keys(p.models) as AgentKind[];

    const models: Provider['models'] = {};
    for (const agent of agentKeys) models[agent] = [];
    for (const gm of gwModels) {
      // tab 归属只读服务端 agents；v3 缺失时不向任何 Agent 猜测或补全。
      const targetAgents = xdGatewayTargetAgents(gm);
      for (const agent of targetAgents) {
        if (!models[agent]) continue; // 未知 agent 键防御(wire 数据)
        const ov = gm.perAgent?.[agent] ?? {};
        // v3 validator 已检查 effort 枚举与 defaultEffort 从属关系；此处只做层级覆盖。
        const efforts = (ov.efforts ?? gm.efforts ?? []) as Effort[];
        // Cindy's accepted Registry owns model defaults; Gateway owns the live route
        // and its supported efforts. Missing Registry defaults use Cindy’s medium-first policy.
        // Resolve without an agent: each harness adapts the same model-level intent.
        const registryEntry = findModelRegistryRoute(b.modelRegistry, 'xd', gm.id)?.entry;
        // Registry describes the model; Gateway controls which tiers this route opens.
        // Gateway's GPT discount routes use openai-codex/<model>, codex/<model>, or the bare GPT ID.
        // Resolve their exact OpenAI model identity for display only. Do not inherit
        // subscription perAgent tiers, route availability, prices or request IDs.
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
        // Cindy AI serves Messages and Responses for every model, so only a declared wire that
        // needs Cindy's local conversion starts off. Explicit per-harness policy remains an
        // override; user visibility preferences are applied later.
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
          // name / contextWindow are required by Model Access v3 and therefore never synthesized.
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
          // Unknown pre-probe Pi routes stay provisional; models.json only emits a route after the
          // current binary/server/local/Gateway resolver produces one of the supported APIs.
          ...(agent === 'pi' && piApi ? { piApi } : {}),
        };
        models[agent]!.push(merged);
      }
    }
    // Choose only among routes which have a usable, default-enabled harness after the
    // native/compatibility projection. A cheaper but unsupported route must not hide its sibling.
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
    // 每个 tab 内按 sortOrder 稳定排序(无 sortOrder 的合成条目排最后,按进入序)。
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
          // Per-Harness declarations own membership; Registry metadata contributes
          // shared model intent without manufacturing another Harness route.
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
  // Subscription providers use the same small default selection, scoped per harness so
  // chatgpt/ aliases never hide their sibling Codex route. Explicit user visibility stays external.
  providers = providers.map((provider) => {
    const catalogId = providerCatalogId(provider);
    // xAI's catalog owns per-harness visibility. Re-ranking account discovery here
    // silently hid newly synced native models (including separately callable variants).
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
  // The xAI API-key preset is chat-first in CustomProviderConfig, but its official
  // endpoint can execute the same Imagine catalog. Keep the executable media facts
  // in one projection so Settings and Art do not disagree. 未命中投影时保持原数组
  // 引用,让下方的 identity 短路继续生效。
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
                // Managed Ollama fields are generated import facts, not form edits.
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
  // User additions are the highest layer and may explicitly revive a subscription
  // model. They reuse that connection's transport, never create Gateway/BYOM routes.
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
  // Subscription image_generation is one hosted capability, not the Platform model list.
  // Keep the original ID so saved Art selections and visibility overrides still resolve.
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
  // Execution mappings are provider data, not a guess based on a model's name.
  // Gate after every overlay so a preference cannot claim a target absent from this account.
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
        return { ...model, fastModelId: target,
          supportsFastMode: model.supportsFastMode !== false && Boolean(target &&
            available.has(target.replace(/^xai\//, '')) &&
            models.some(m => m.id === target && m.status !== 'retired')) };
      }),
    ])) };
  });
  // One working-default projection after discovery, Registry, custom/organization
  // connections and local additions. Never persist it as discovery or a user edit.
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
        // Known public identities take precedence, including other vendors using
        // GPT/Claude-like aliases. Only unresolved family IDs fall back to
        // family names before the next catalog release; protocol alone never
        // identifies a vendor, and arbitrary private namespaces remain excluded.
        const openAiModel = identity !== undefined
          ? identity.startsWith('openai/')
          : /^(?:(?:openai-codex|codex|openai|chatgpt)\/)?(?:gpt-|codex-|o\d+(?:[.-]|$))/.test(model.id);
        const claudeModel = !openAiModel && (
          identity !== undefined
            ? identity.startsWith('anthropic/')
            : /^(?:anthropic\/)?claude-/.test(model.id)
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
        // Subscription working budgets are server-maintained per-agent defaults,
        // separate from public model capacity. Other connections retain the
        // daily fallback (272K for OpenAI, 400K for Claude). Pi follows the
        // native subscription harness budget; route defaults and baseModels
        // may contain capacity rather than a working budget.
        const declaredWindow = openAiModel && isOpenAiSubscriptionProvider(provider)
          ? matched?.entry.perAgent?.[agent === 'pi' ? 'codex' : agent as RootAgentKind]?.contextWindow
          : claudeModel && isClaudeSubscriptionProvider(provider)
            ? matched?.entry.perAgent?.[agent === 'pi' ? 'claude-code' : agent as RootAgentKind]?.contextWindow
            : undefined;
        const contextWindow = Math.min(model.contextWindow, declaredWindow ?? defaultLimit);
        if (contextWindow === model.contextWindow) return model;
        // A working fallback is not evidence of physical capacity. Preserve a
        // declared maximum, or retain the original window only when verified.
        return { ...model, contextWindow,
          ...(model.contextWindowMax === undefined && model.contextWindowVerified === true
            ? { contextWindowMax: model.contextWindow } : {}) };
      }),
    ])),
  }));
  // Ultrafast is a native Codex account capability; bridge aliases cannot inherit it.
  providers = providers.map(provider => ({ ...provider, models: Object.fromEntries(
    Object.entries(provider.models).map(([agent, models]) => [agent,
      agent === 'codex' ? models : models?.map(model => model.supportsUltrafastMode
        ? { ...model, supportsUltrafastMode: false } : model),
    ]),
  ) }));
  // One recommendation per source and model from the accepted Registry, applied after every
  // overlay so all views agree. It is advice only: membership and visibility are unchanged.
  providers = providers.map(provider => {
    const catalogId = providerCatalogId(provider);
    return { ...provider, models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) => [
      agent, models?.map(model => {
        // Preset connections are keyed by their catalog preset, built-ins by their catalog identity.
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
  // Created providers mirror chat routes. Media belongs to the connection, not the parent.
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
  // A local fallback is not a server Registry revision or a source of cloud routes.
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

/**
 * 同步返回当前生效目录(base + 自定义供应商)。未加载完成 → base 回落 `BUNDLED_CATALOG`
 * (安全兜底,绝不抛)。消费方(路由 / 标题 / 能力派生 / 注册表)统一走这里。
 */
export function getActiveCatalog(): Catalog {
  if (!merged) {
    const catalog = computeMerged();
    merged = { ...catalog, providers: catalog.providers.map(projectCurrentModelSources) };
  }
  return merged;
}

/**
 * 同步返回当前官方基础目录（服务端/OSS 下发快照或内置 `BUNDLED_CATALOG` 兜底），
 * 严格排除用户自定义供应商、本地 override 与企业 BYOK，专供产品用量统计公开白名单使用。
 */
export function getBaseOfficialCatalog(): Catalog {
  return base ?? BUNDLED_CATALOG;
}

/**
 * 返回当前自定义连接中已通过 Magpie `magpie_label` 协议发现的模型映射（小写模型 ID → 去重小写 `owned_by`）。
 * 仅在本地将 Magpie 不透明别名收敛为闭合公开模型家族枚举，绝不直接上报原始值。
 */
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

/** Reuse the normal metadata/bridge/override pipeline without mutating default-account discovery. */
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
/** Apply the same Registry and user overrides to only this Claude account's membership. */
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

/**
 * 返回指定 provider/agent 下模型的目录上下文窗口。
 *
 * Codex wire model 可能带有 `[1m]` 展示后缀，或被 route 的 stripPrefix
 * 包了一层；目录始终保存原始模型 id，因此查询在这里统一做去后缀/去前缀
 * 候选归一，避免各个上游 bridge 自己复制一份模型匹配逻辑。
 */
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

/** 由 host 的目录加载器(ensureActiveCatalogLoaded)在拉取成功后写入基础目录。 */
function installActiveCatalog(
  catalog: Catalog,
  authorityCatalog: Catalog | null,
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
    isDeepStrictEqual(base, catalog)
  ) {
    return false;
  }
  const projectionRegistry =
    catalog.modelRegistry ?? previous.modelRegistry ?? trustedCustomProviderRegistry;
  trustedCustomProviderRegistry = projectionRegistry;
  base = catalog;
  piGatewayAuthorityCatalog = authorityCatalog;
  baseCapabilityEvidence = capabilityEvidence;
  baseUnverifiedXdMediaKinds = nextUnverifiedXdMediaKinds;
  if (customConfigs) {
    custom = customConfigs.map((config) =>
      buildUserProvider(config, { modelRegistry: projectionRegistry, presets: catalog.presets, getDiscoveredModelMetadata }),
    );
  }
  markChanged();
  return true;
}

export function setActiveCatalog(
  catalog: Catalog,
  options: {
    authorityCatalog?: Catalog | null;
    capabilityEvidence?: CatalogCapabilityEvidence;
    unverifiedXdMediaKinds?: readonly CatalogXdMediaKind[];
  } = {},
): void {
  const capabilityEvidence = options.capabilityEvidence ?? 'current';
  installActiveCatalog(
    catalog,
    options.authorityCatalog ?? null,
    capabilityEvidence,
    options.unverifiedXdMediaKinds ??
      (capabilityEvidence === 'fallback' ? ['image', 'video', 'embedding'] : []),
    true,
  );
}

/**
 * Atomically install one complete source snapshot and its capability evidence. Refresh
 * callers use this instead of comparing only modelRegistry: media lists, presets and
 * explicit empty fields are part of the same catalog truth. Exact no-ops stay silent.
 */
export function commitActiveCatalogSnapshot(
  catalog: Catalog,
  options: {
    authorityCatalog?: Catalog | null;
    capabilityEvidence?: CatalogCapabilityEvidence;
    unverifiedXdMediaKinds?: readonly CatalogXdMediaKind[];
  } = {},
): boolean {
  const capabilityEvidence = options.capabilityEvidence ?? 'current';
  return installActiveCatalog(
    catalog,
    options.authorityCatalog ?? null,
    capabilityEvidence,
    options.unverifiedXdMediaKinds ??
      (capabilityEvidence === 'fallback' ? ['image', 'video', 'embedding'] : []),
    false,
  );
}

/**
 * **原子模型平面提交**:把一次刷新目录里的 xAI 双 root 静态清单与 modelRegistry
 * 组装成单次 base swap + 单次 markChanged。替代刷新路径串行调
 * setProviderModelsFromCatalog('xai') + setModelRegistryFromCatalog 的旧写法——
 * 那会产生两个 revision、两次 capabilities 重算/广播,且中间存在
 * 「xai 新表 + registry 旧表」的可观测混态窗口。
 * 目标不变量:成功且有变化 = 恰 1 revision / 1 broadcast;no-op/拒收 = 0。
 */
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
        getDiscoveredModelMetadata,
      }),
    );
  }
  markChanged();
}

/**
 * 注入用户本地目录 override 快照(model-catalog-override-store 已清洗)。
 * 调用方(createDesktopProviderService)负责变更判定,避免无谓 revision。
 */
export function setLocalCatalogOverrides(overrides: ModelCatalogOverrides): void {
  localOverrides = overrides;
  markChanged();
}

/** 当前 active-catalog 使用的已清洗本地最终层快照。 */
export function getLocalCatalogOverridesSnapshot(): ModelCatalogOverrides {
  return localOverrides;
}

/** 最近一次合并的 registry 实体化告警(单 route 隔离;刷新路径读走打日志/计数)。 */
export function getModelPlaneWarnings(): readonly ModelPlaneWarning[] {
  return lastPlanWarnings;
}

/** Complete directory for the current authenticated enterprise. */
export function setManagedProviders(providers: Provider[]): void {
  managed = [...providers];
  markChanged();
}

/**
 * 注入 / 刷新用户自定义供应商(CRUD 后、或换账号 DB 重开后调用)。
 * 传入的是已 `buildUserProvider` 展开的标准 `Provider[]`(**不含 API key**)。
 */
export function setCustomProviders(providers: Provider[]): void {
  customConfigs = null;
  custom = [...providers];
  // The empty snapshot is also the owner-boundary/reset entry. Account-derived
  // provider names belong to that same owner and must not survive a failed reload.
  if (providers.length === 0) subscriptionPoolProviders = [];
  markChanged();
}

/**
 * Publish the current owner's created subscription providers (2026-11-13); each mirrors its
 * built-in subscription in the merged catalog. Pass an empty list when the owner changes.
 */
export function setSubscriptionPoolProviders(entries: readonly SubscriptionPoolProviderEntry[]): void {
  const next = entries.map(({ id, kind, name }) => ({ id, kind, name }));
  if (JSON.stringify(next) === JSON.stringify(subscriptionPoolProviders)) return;
  subscriptionPoolProviders = next;
  markChanged();
}

/**
 * 保存当前 owner 的原始配置并按生效 Registry 展开。配置本身不改写、不持久化；目录刷新时
 * 可在同一个 revision 内重算 effort 投影。
 */
export function setCustomProviderConfigs(configs: CustomProviderConfig[]): void {
  customConfigs = [...configs];
  custom = customConfigs.map((config) =>
    buildUserProvider(config, {
      modelRegistry: trustedCustomProviderRegistry,
      presets: (base ?? BUNDLED_CATALOG).presets,
      getDiscoveredModelMetadata,
    }),
  );
  markChanged();
}

export function hasCodexApiModelCapabilities(): boolean {
  return codexApiModels !== null;
}

/** Replace the complete API-route engine report and re-project current raw configs. */
export function setCodexApiModelCapabilities(models: CatalogModel[] | null): void {
  codexApiModels = models;
  if (customConfigs) setCustomProviderConfigs(customConfigs);
  else markChanged();
}

/**
 * 注入 codex cache 派生的规范化模型快照。由 ensureActiveCatalogLoaded 在目录加载后调用。
 * 传空数组 = 有效空快照(回到静态兜底);读取失败时调用方不应调用本 setter,以保留现值。
 */
export function setDiscoveredCodexModels(
  models: CatalogModel[],
  options: { source?: 'cache' | 'list' } = {},
): void {
  // model/list owns current membership, ordering and effort/speed tiers, but does
  // not report windows or image inputs. Preserve only those metadata fields for
  // surviving IDs. Cache/auth refresh remains a complete replacement, including [].
  const previous = new Map(discoveredCodex.map((model) => [model.id, model]));
  discoveredCodex =
    options.source === 'list'
      ? models.map((model) => {
          const known = previous.get(model.id);
          if (!known) return model;
          return {
            ...model,
            discoveredMetadata: {
              ...(model.discoveredMetadata ?? catalogModelMetadata(model)),
              ...(known.contextWindowVerified === true
                ? { contextWindow: known.contextWindow }
                : {}),
              ...(known.supportsImageInput !== undefined
                ? { supportsImageInput: known.supportsImageInput }
                : {}),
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
            ...(known.supportsImageInput !== undefined
              ? { supportsImageInput: known.supportsImageInput }
              : {}),
          };
        })
      : [...models];
  markChanged();
}

/**
 * 注入通用 OAuth 供应商的发现模型(per provider × agent)。additions-only 合并见
 * computeMerged;传空数组 = 清空该 provider×agent 的 discovery(回纯静态)。
 */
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

/** 成功空数组同样是权威成员快照；null 仅表示当前 owner 尚无成功快照。 */
export function setXaiDiscoveredModels(models: readonly XaiDiscoveredModel[] | null, providerId = 'xai'): void {
  if (providerId !== 'xai') {
    if (models === null) xaiAccountModels.delete(providerId);
    else xaiAccountModels.set(providerId, models.map(model => ({ ...model })));
  } else {
    xaiDiscoveredModels = models === null ? null : models.map((model) => ({ ...model }));
  }
  markChanged();
}

/** Switch the builtin image connection using credential presence, including discovery failures. */
export function setOpenAiImagesApiKeyConfigured(configured: boolean): void {
  if (openAiImagesApiKeyConfigured === configured) return;
  openAiImagesApiKeyConfigured = configured;
  markChanged();
}

/**
 * 原子注入供应商图片／视频发现快照。成功快照决定存在性，同 id 静态元数据优先；
 * 传 null 清空该供应商账号态快照，回到当前
 * 静态／远端目录；失败路径不应调用，以保留同账号上次成功结果。
 */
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

/**
 * 注入 XD 网关权威模型清单(model-access 拉取流程写入,重建逻辑见 computeMerged)。
 * 传空数组 = 实时清单不可用,此时 XD 供应商保留但不暴露任何模型。
 */
export function setXdGatewayModels(
  models: XdGatewayModelInfo[],
  options?: {
    authoritative?: boolean;
    preservePaymentRequiredRoutes?: boolean;
    suppressEmbeddingFallback?: boolean;
    realtimeVoiceDefaults?: RealtimeVoiceDefaults | null;
  },
): void {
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
  markChanged();
}

/** 同步读取最近一次完整 `/models` 快照，供 sendSync 配置面只读投影。 */
export function getXdGatewayModels(): readonly XdGatewayModelInfo[] {
  return xdGatewayModels;
}

/** 同步读取服务端下发的实时语音两档推荐目标（仅 V5 + `realtime_guides` 携带）。 */
export function getXdRealtimeVoiceDefaults(): RealtimeVoiceDefaults | null {
  return xdRealtimeVoiceDefaults;
}

/** Main 派发边界查询最近一次明确的付费拒绝；不用于 Renderer 营销展示。 */
export function isXdGatewayPaymentRequiredRoute(modelId: string, agent: AgentKind): boolean {
  return xdGatewayPaymentRequiredRoutes.has(`${agent}\n${modelId}`);
}

/** 子代理模型预检只在此标记为 true 时，才可把清单缺席解释为权威拒绝。 */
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

/** 新一轮 `/models` 未完成或失败后撤销负向证明，但保留 LKG 供 UI 展示。 */
export function markXdGatewayModelAccessUnknown(): void {
  if (!xdGatewayModelsAuthoritative) return;
  xdGatewayModelsAuthoritative = false;
  // Keep the last model list, but withdraw any preview the send path can no longer honor.
  if (xdGatewayModels.some(model => {
    const agent = model.agents?.[0];
    return agent !== undefined && isXdGatewaySilentSwitchTarget(model, agent);
  })) {
    markChanged();
  }
}

/** 返回当前 active catalog 的单调递增修订号。 */
export function getActiveCatalogRevision(): number {
  return revision;
}

/**
 * 注册唯一的目录变更收口。监听器必须同步且不可抛错：setter 返回前 capabilities
 * 已与 active catalog 对齐，随后才允许 renderer 收到对应 revision 的广播。
 */
export function setActiveCatalogChangedListener(
  listener: ((nextRevision: number) => void) | null,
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

/**
 * 注入 Anthropic 权威模型清单(model-discovery/anthropic 发现流程写入)。
 * 传空数组 = 未登录 / 发现不可用,anthropic 供应商保留但不暴露任何模型。
 */
export function setAnthropicDiscoveredModels(models: CatalogModel[]): void {
  anthropicModels = [...models];
  markChanged();
}
