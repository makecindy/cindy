/**
 * 把选中的路线解析成一个现在能用的具体模型。事实全部来自已有来源：供应商目录决定能不能选，
 * 额度总览给出订阅窗口；这里不发模型请求、不读凭证。读不到额度的来源按未知处理，不当作没用过。
 * 在另一台电脑或分享来的来源按它自己那个位置的目录判断(与插件卡片里的远程模型同一判断)，
 * 读位置与远程目录有时限，读不到就算这个来源不可用；路线里没有这种来源时不读。
 */
import { randomUUID } from 'node:crypto';
import { classifyVisionCapability, isByokProviderId, type AgentKind, type CatalogModel, type ProviderView } from '@cindy/model-providers';

import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { labelHasModelScope, scopedLabelAppliesToModel } from '@cindy/maker-shared/mixed-balance';
import {
  parsePluginQuotaWindowLabel,
  selectPluginWindowsForModel,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import { claudeModelFamily, scopedWindowBelongsToFamily } from '@cindy/maker-shared/subscription-usage';
import { modelImageInputDefault } from '../../shared/modelImageInputOverride.js';
import { getModelPriceQuote } from '../../shared/modelPriceQuote.js';
import { type ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { usdToCnyRate } from '../../shared/usdCnyRate.js';
import {
  expandMergedSources,
  modelGroupCandidateKey,
  modelGroupCandidateRowKey,
  modelGroupWeight,
  resolveModelGroupCandidateEffort,
  type ModelGroupAppliedException,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupTraceQuota,
} from '../../shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPluginEngineOfferedRemotely,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import {
  formatPluginEngineAccountLabel,
  formatProviderAccountLabel,
} from '../../shared/subscriptionProviderName.js';
import { isPayAsYouGoRoute, routingPlanReaders, type RoutingQuotaPlan } from '../../shared/providerQuotaSource.js';
import { GHOST_REMOTE_AGENT_MODELS } from '../cindy-brain/ghostAgentModels.js';
import { isGhostCardModelRouteAvailable, isPluginModelPickerRouteAvailable } from '../cindy-brain/ghostModelPicker.js';
import { applyRouteWeightStep, type RouteWeightStep } from '../provider-group/scheduler.js';
import { autoUsageSourceKey, type AutoUsageProfileSnapshot } from './autoUsageProfile.js';
import {
  pickModelGroupCandidate,
  type ModelGroupCandidateFacts,
  type ModelGroupCandidateFactsOptions,
  type ModelGroupInnerQuota,
} from './pick.js';
import { modelGroupRouteFor } from './routeFor.js';

export interface ModelGroupLocalAccountFact {
  available: boolean;
  label: string;
  running?: number;
  payAsYouGo?: boolean;
}

export interface LocalPluginEngineProbeResult {
  available: boolean;
  pending?: boolean;
  wait?: () => Promise<boolean>;
}

export interface ModelGroupQuotaWindow extends ModelGroupTraceQuota {
  plan?: RoutingQuotaPlan;
  agent?: AgentKind;
  scopedTo?: string | null;
  label?: string | null;
  models?: readonly string[];
}

export interface ModelGroupPoolQuotaFact {
  /** 账号池里完全没有可用账号（全暂停、未登录、不可用或空池）时为 false。 */
  available: boolean;
  /** 按具体模型过滤后的代表额度窗口，供排序与轨迹展示。 */
  windows: readonly ModelGroupTraceQuota[] | null;
  /** 池内聚合后的限额/排班事实（例如全部可用账号对该模型均已满额或冷却中）。 */
  inner?: ModelGroupInnerQuota | null;
  /** 池内所有订阅账号均不可用/用完，仅剩归并进来的按量付费 API Key 兜底时为 true。 */
  payAsYouGo?: boolean;
}

export interface ModelGroupResolverDeps {
  billingUnavailable?(providerId: string): boolean;
  config(): ModelGroupsConfig;
  /** 本机供应商目录的快照(不触发发现或登录)。 */
  views(): Promise<ProviderView[]>;
  /** 本机插件引擎列表(不触发刷新)。 */
  pluginEngines?(): readonly PluginEngineView[];
  /** 另一台电脑或分享位置允许远程调用的插件引擎列表。 */
  remotePluginEngines?(agentDeviceId: string): Promise<readonly PluginEngineView[]>;
  /**
   * 这台电脑的连接是否开了「允许被远程调用」。主进程的供应商列表不带这个开关(它在下发界面时才合进去)，
   * 由调用方注入；不注入时看列表自带的字段。
   */
  remoteInvocable?(providerId: string, model?: string): boolean;
  /** 本机可用的引擎。 */
  agents(): readonly string[];
  /**
   * 引擎是否就绪：本机看本机安装；传了 agentDeviceId 时看那台电脑(与插件选路同一判断，读不到时按就绪)。
   * 目录里列着模型不代表那台装了对应引擎。
   */
  harnessInstalled(agent: string, agentDeviceId?: string): Promise<boolean>;
  /**
   * 各订阅来源当前的额度窗口，键是 modelGroupQuotaKey：本机的按供应商连接 ID，别的电脑上的再加那台的设备 id。
   * 本机连接的额度不会拿去给别的电脑上同 ID 的连接用。
   */
  quotaWindows(options?: {
    cached?: boolean;
    dryRun?: boolean;
    passive?: boolean;
    freshQuota?: boolean;
    hasRemote?: boolean;
  }): Promise<ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>>;
  /**
   * 订阅账号池 / 插件引擎账号池（含其他电脑上的账号池与未拆平的本机账号池）按具体模型聚合后的可用性与额度事实。
   * 返回 null 表示该来源不是已知账号池，沿用单来源 quotaWindows 判断。
   */
  poolQuota?(
    source: {
      agentDeviceId?: string;
      providerId: string;
      model: string;
      modelName: string;
      agentKind: ModelGroupCandidate['agentKind'];
    },
    now: number,
    quota?: ReadonlyMap<string, readonly ModelGroupQuotaWindow[]>,
  ): ModelGroupPoolQuotaFact | null;
  /**
   * 本机近 14 天用量画像（纯内存读，绝不上传）：
   * 正式选路时同步 0ms 返回；仅 dryRun（「试一下」）冷启动时允许短等预热。
   */
  usageProfile?(options?: { dryRun?: boolean }): AutoUsageProfileSnapshot | null | Promise<AutoUsageProfileSnapshot | null>;
  /** 一次选路取一次内存快照，按 autoUsageSourceKey 查各来源正在运行的任务数。 */
  runningSourceCounts?(): ReadonlyMap<string, number>;
  /** 本次选路正式采用后的回调（用于增量更新内存用量画像）。 */
  onCommitPick?(candidate: { providerId: string; agentDeviceId?: string | null; model: string }): void;
  /**
   * 本机多账号订阅池里单个账号此刻的事实（由拆平后的扁平候选使用）：
   * 是否可用（已登录、未暂停、支持此模型）以及给用户看的账号显示名。
   */
  localAccount?(providerId: string, accountId: string, model: string, agent: AgentKind | 'acp'): ModelGroupLocalAccountFact | null;
  /**
   * Local plugin engine candidate availability (unflattened pool or specific flattened `accountId`),
   * probing cold/expired account status on demand without letting slow lower-priority candidates stall
   * an already-selectable higher-priority source.
   */
  localPluginEngineAvailable?(
    providerId: string,
    model: string,
    accountId?: string,
    options?: { mode?: 'cached' | 'budget' | 'wait' },
  ): boolean | LocalPluginEngineProbeResult | Promise<boolean | LocalPluginEngineProbeResult>;
  /** Unqualified local sources use their own connection's current health. */
  localCandidateAvailable?(view: ProviderView, agent: AgentKind, model: string): boolean;
  /**
   * 本机来源背后是电脑组或几个账号时，内层按它自己的选法下一个会接任务的那一个的额度事实(pick.ts 的
   * ModelGroupInnerQuota)；仅用于未拆平的按模型手工路由。拆平后的账号候选与供应商路由不再走内层。
   */
  innerQuota?(source: { providerId: string; model: string; agentKind: ModelGroupCandidate['agentKind'] }): Promise<ModelGroupInnerQuota | null>;
  /**
   * 其他电脑与分享来的位置里此刻能选的那些(插件卡片的远程模型用的同一份名单)。只在路线里有不在本机的来源时读；
   * 没提供时这些来源一律不可用。
   */
  locations?(): Promise<{ locations: readonly { agentDeviceId: string }[] }>;
  /**
   * 那个位置允许远程调用的供应商目录(只读，不触发发现或登录)。stale = 这次没读到、给的是上次留下的目录：
   * 不能据此判断现在能用，按读不到处理。
   */
  remoteViews?(agentDeviceId: string): Promise<{ views: ProviderView[]; stale: boolean }>;
  /** 读位置与远程目录最多等这么久；等不到按这些来源不可用。默认 MODEL_GROUP_REMOTE_WAIT_MS。 */
  remoteWaitMs?: number;
  /** 账号范围：换账号后不沿用上一个账号的轮流位置。 */
  scope(): string;
  recordDecision?(selection: ModelGroupResolveRequest['selection'], result: ModelGroupResolveResult): void;
  now(): number;
  /**
   * SSH 远程主机候选过滤：当请求带 sshHostId 时调用，返回该候选是否可在目标 SSH 主机上运行
   * (剔除订阅直连、本机桥接 Codex、非 SSH 原生 Codex 等不兼容源)。
   */
  sshFilter?(sshHostId: string, candidate: ModelGroupCandidate, view: ProviderView | undefined): Promise<boolean> | boolean;
  /**
   * 目标 SSH 主机原生 Codex 供应商目录(与 listSshCodexProviders 同源)：用于在 SSH 任务里判断
   * Codex 候选可用性与能力，不依赖本机 openai 登录或本机 codex 安装。
   */
  sshCodexViews?(sshHostId: string): Promise<ProviderView[] | null>;
  /**
   * 「最省钱」用的报价目录，与模型选择器显示价格同一来源：Cindy AI(xd)取网关报价，其余取参考价
   * (注册表、连接自带价、用户自定价)。只在路线选法是 cheapest 时读取；没提供时一律按没有标价。
   */
  pricing?(): Promise<{ gateway: ModelPricingCatalog | null; reference: ModelPricingCatalog | null }>;
}

const builtinAgentOf = (kind: Exclude<ModelGroupCandidate['agentKind'], 'acp'>): AgentKind =>
  (kind === 'cc' ? 'claude-code' : kind);

/** 与新任务等额度的上限一致：读不到别处的目录不让新任务多等。 */
export const MODEL_GROUP_REMOTE_WAIT_MS = 2_000;

/** 额度窗口的键：本机按供应商连接 ID（拆平后的本机账号再附账号槽位 ID）；别的电脑上的连接再加那台的设备 id，互不混用。 */
export function modelGroupQuotaKey(
  agentDeviceId: string | null | undefined,
  providerId: string,
  accountId?: string | null,
): string {
  const base = agentDeviceId ? `${agentDeviceId}\u0000${providerId}` : providerId;
  return accountId && !agentDeviceId ? `${base}\u0000acct:${accountId}` : base;
}

/** 超时按失败处理；计时器在结果出来后清掉。 */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('model group remote read timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const remoteHarnessKey = (agentDeviceId: string, agent: AgentKind) => `${agentDeviceId}\u0000${agent}`;

/** 一个候选所在位置的目录：本机目录与本机可用的引擎，或那个位置允许远程调用的目录。 */
interface Catalog { views: ProviderView[]; agents: readonly string[] }

type Pricing = Awaited<ReturnType<NonNullable<ModelGroupResolverDeps['pricing']>>>;

const validPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * 这个来源下这个模型的标价：每百万输出 token 的美元价。订阅来源的「价值估算」不是要付的钱，按没有标价；
 * Cindy AI 与企业 BYOK 的目录 cost 是折后的实际售价，有报价时以它为准(选择器同样如此)。
 */
function listedPrice(view: ProviderView | undefined, agent: AgentKind, model: CatalogModel | undefined, pricing: Pricing | null): number | null {
  if (!view || !model || !pricing || view.access?.kind === 'subscription') return null;
  const quote = getModelPriceQuote(view.id === 'xd' ? pricing.gateway : pricing.reference, view.id, model.id, agent);
  if (!quote || quote.source === 'subscription-reference') return null;
  const effective = (view.id === 'xd' || isByokProviderId(view.id)) && validPrice(model.cost?.output) ? model.cost.output : quote.outputPerMtok;
  if (!validPrice(effective)) return null;
  return quote.currency === 'CNY' ? effective / usdToCnyRate() : effective;
}

/**
 * 别的电脑上或分享来的来源的标价：只看那个位置目录里这个模型自带的价格，不借本机同 ID 连接的
 * 参考价或自定价；订阅、没有价格时按没有标价。人民币按 usdToCnyRate() 折成美元。
 */
function remoteListedPrice(view: ProviderView | undefined, model: CatalogModel | undefined): number | null {
  if (!view || !model || view.access?.kind === 'subscription') return null;
  const output = model.cost?.output;
  if (!validPrice(output)) return null;
  return model.currency === 'CNY' ? output / usdToCnyRate() : output;
}

/**
 * 只对某个模型生效的配额窗口是否管这个候选。与用量 chip 同一口径(scopedWindowBelongsToFamily)：
 * 按模型 id 归家族，不看用户改过的显示名；额度总览这一层只留了窗口的显示名，所以窗口一侧按显示名归类。
 * 认不出家族的模型退回按名字包含判断。
 */
export function scopedWindowApplies(scopedTo: string, modelId: string, modelName: string): boolean {
  const family = claudeModelFamily(modelId) ?? claudeModelFamily(modelName);
  if (family) return scopedWindowBelongsToFamily({ modelId: null, modelDisplayName: scopedTo } as Parameters<typeof scopedWindowBelongsToFamily>[0], family);
  return modelName.toLowerCase().includes(scopedTo.toLowerCase());
}

/**
 * 过滤 ACP 插件引擎的配额窗口，使多配额池引擎(如 Antigravity 的 Gemini 与 Claude & GPT 两组)互不串味：
 * 1. 带显式 `models` 列表时严格按模型 ID 匹配（并保留无 `models` 且无模型组前缀的通用共享窗口）；
 * 2. 无 `models`（如未升级的跨账号分享方）时复用 `selectPluginWindowsForModel` 的分组标签匹配与
 *    `labelHasModelScope` / `scopedLabelAppliesToModel`，防止 Claude 池耗尽误把 Gemini 判为 limited。
 */
export function filterAcpQuotaWindowsForModel(
  windows: readonly ModelGroupQuotaWindow[],
  source: { providerId: string; sourceName?: string; model: string; modelName: string },
  now: number,
): ModelGroupTraceQuota[] {
  const modelRef = { id: source.model, displayName: source.modelName };
  const hasExplicitModelScopes = windows.some((window) => window.models !== undefined);
  const scopedEligible = windows.filter((window) => {
    if (window.scopedTo && !scopedWindowApplies(window.scopedTo, source.model, source.modelName)) return false;
    if (window.models !== undefined) return true;
    // 无 `models` 时：
    // - 混有显式 `models` 窗口的快照里，带品牌/分组标签的窗口不能被 `selectPluginWindowsForModel` 当作全局共享窗口；
    // - 仅靠标签分池且无 ` · <周期>` 后缀的纯模型组名标签（如 'Claude and GPT models'）同样按显式模型范围过滤。
    if (window.label && labelHasModelScope(window.label)
      && (hasExplicitModelScopes || !parsePluginQuotaWindowLabel(window.label).groupName)) {
      return scopedLabelAppliesToModel(window.label, modelRef);
    }
    return true;
  });
  if (scopedEligible.length === 0) return [];
  const originByPluginWindow = new Map<PluginQuotaWindow, ModelGroupQuotaWindow>();
  const pluginWindows: PluginQuotaWindow[] = scopedEligible.map((window) => {
    const entry: PluginQuotaWindow = {
      label: window.label ?? '',
      remainingPercent: Math.min(100, Math.max(0, 100 - window.usedPercent)),
      ...(window.resetAtMs !== null ? { resetsAt: window.resetAtMs } : {}),
      ...(window.windowMs > 0 ? { windowMinutes: window.windowMs / 60_000 } : {}),
      ...(window.models !== undefined ? { models: window.models } : {}),
    };
    originByPluginWindow.set(entry, window);
    return entry;
  });
  const selected = selectPluginWindowsForModel(pluginWindows, modelRef, now, {
    strictModelMatch: true,
    includeExpired: false,
    knownMultiPool: isAntigravityProviderId(source.providerId, source.sourceName),
  });
  return selected.windows.map((entry) => {
    const origin = originByPluginWindow.get(entry)!;
    return {
      usedPercent: origin.usedPercent,
      resetAtMs: origin.resetAtMs,
      windowMs: origin.windowMs,
    };
  });
}

/** 「按权重」计数对应的那份权重：来源或权重变了，旧计数按新比例算不对，从头开始。 */
function weightSignature(route: ModelGroupRoute): string {
  const rows = new Map(route.candidates.map((candidate) => [
    modelGroupCandidateRowKey(candidate), modelGroupWeight(candidate.via ? candidate.via.weight : candidate.weight),
  ]));
  return JSON.stringify([...rows]);
}

function usesStrategy(route: ModelGroupRoute, strategy: ModelGroupRoute['strategy']): boolean {
  return route.strategy === strategy || route.candidates.some((candidate) => !candidate.off && candidate.via?.strategy === strategy);
}

/**
 * ACP 插件引擎模型的视觉能力判定：
 * 1. 运行中会话实报的 promptCapabilities.image（reportedModelDetails）优先；
 * 2. 未实报时（冷启动、空跑、远端/分享引擎、多账号未上报）与内置模型同口径按模型 ID 推断；
 * 3. 既未实报又不在已知视觉/纯文本名单内时返回 undefined（未知），避免把未知模型误判成「明确不支持图片」
 *    而在带图轮次误触发强切（显式图片例外下 pick 仍会优先选已知 acceptsImage === true 的来源）。
 */
function acpCandidateAcceptsImage(
  detail: { imageInput?: boolean } | undefined,
  modelId: string,
): boolean | undefined {
  if (typeof detail?.imageInput === 'boolean') return detail.imageInput;
  const capability = classifyVisionCapability(modelId);
  if (capability === 'vision') return true;
  if (capability === 'no-vision') return false;
  return undefined;
}

export function createModelGroupResolver(deps: ModelGroupResolverDeps) {
  /** 「轮流」「用完再换」上一次选中的候选；只在内存里，重启后从第一个开始。 */
  const lastPicked = new Map<string, { sourceKey: string; rowKey: string }>();
  /** 「按权重」每条路线的计数与当时的权重；只在内存里，重启或改了来源、权重后重新开始。 */
  const weightCounters = new Map<string, { signature: string; counters: ReadonlyMap<string, number> }>();
  const countersFor = (key: string, signature: string) => {
    const stored = weightCounters.get(key);
    return stored?.signature === signature ? stored.counters : undefined;
  };
  interface AdoptedPick {
    routeId: string;
    rowKey: string;
    weightStep?: { step: RouteWeightStep; signature: string };
  }
  const pending = new Map<string, {
    scope: string; at: number; selection: ModelGroupResolveRequest['selection']; result: ModelGroupResolveResult;
    pick?: AdoptedPick;
  }>();

  function prepare(
    request: ModelGroupResolveRequest, scope: string, result: ModelGroupResolveResult, pick?: AdoptedPick,
  ): ModelGroupResolveResult {
    if (request.dryRun || scope !== deps.scope()) return result;
    // 未采用的结果不写盘；限制暂存数量和生命周期，避免取消操作不断积累。
    for (const [id, item] of pending) {
      if (item.scope !== scope || deps.now() - item.at > 60 * 60_000) pending.delete(id);
    }
    while (pending.size >= 128) pending.delete(pending.keys().next().value!);
    const decisionId = randomUUID();
    pending.set(decisionId, {
      scope, at: deps.now(), selection: { ...request.selection }, result, pick,
    });
    return { ...result, decisionId };
  }

  function commit(decisionId: string): boolean {
    const item = pending.get(decisionId);
    pending.delete(decisionId);
    if (!item || item.scope !== deps.scope() || deps.now() - item.at > 60 * 60_000) return false;
    deps.recordDecision?.(item.selection, item.result);
    if (item.result.outcome === 'routed' && item.pick) {
      const { routeId, rowKey, weightStep } = item.pick;
      const key = `${item.scope}\u0000${routeId}`;
      const sourceKey = modelGroupCandidateKey(item.result.route);
      lastPicked.set(key, { sourceKey, rowKey });
      deps.onCommitPick?.(item.result.route);
      // 选路之后改了来源或权重：这一步是按旧比例算的，不记，按新配置从头开始。
      if (weightStep) {
        const config = deps.config();
        const routeNow = config.routes.find((route) => route.id === routeId);
        const { signature, step } = weightStep;
        if (routeNow?.strategy === 'weighted' && weightSignature(expandMergedSources(routeNow, config)) === signature) {
          weightCounters.set(key, { signature, counters: applyRouteWeightStep(countersFor(key, signature), step) });
        }
      }
    }
    return true;
  }

  /**
   * 路线里不在本机的来源要用的位置名单与各位置目录：同时开始读，各自有时限，读不到为 null。
   * 路线里没有这种来源(或都已停用)时不读。
   */
  function remoteReads(route: ModelGroupRoute) {
    const builtinIds = [...new Set(route.candidates.flatMap((candidate) =>
      (candidate.agentDeviceId && !candidate.off && candidate.agentKind !== 'acp' ? [candidate.agentDeviceId] : [])))];
    const pluginIds = [...new Set(route.candidates.flatMap((candidate) =>
      (candidate.agentDeviceId && !candidate.off && candidate.agentKind === 'acp' ? [candidate.agentDeviceId] : [])))];
    if (builtinIds.length === 0 && pluginIds.length === 0) return null;
    const wait = deps.remoteWaitMs ?? MODEL_GROUP_REMOTE_WAIT_MS;
    const read = <T>(start: (() => Promise<T>) | null): Promise<T | null> =>
      (start ? within(Promise.resolve().then(start), wait).catch(() => null) : Promise.resolve(null));
    const { locations, remoteViews, remotePluginEngines } = deps;
    // 别的位置上的引擎看那台自己的状态，不看本机装没装；与目录同时读、同一时限，读不到按就绪(那台执行时还会再拦)。
    const harness = new Map<string, Promise<boolean>>();
    for (const candidate of route.candidates) {
      if (!candidate.agentDeviceId || candidate.off || candidate.agentKind === 'acp') continue;
      const agent = builtinAgentOf(candidate.agentKind);
      const key = remoteHarnessKey(candidate.agentDeviceId, agent);
      const agentDeviceId = candidate.agentDeviceId;
      if (!harness.has(key)) {
        harness.set(key, within(Promise.resolve().then(() => deps.harnessInstalled(agent, agentDeviceId)), wait).catch(() => true));
      }
    }
    return {
      harness,
      locations: read(locations ? () => locations() : null),
      views: new Map(builtinIds.map((id) => [id, read(remoteViews
        ? () => remoteViews(id).then((catalog) => (catalog.stale ? null : catalog.views))
        : null)] as const)),
      pluginEngines: new Map(pluginIds.map((id) => [id, read(remotePluginEngines
        ? () => remotePluginEngines(id)
        : null)] as const)),
    };
  }

  async function inspect(
    route: ModelGroupRoute,
    views: ProviderView[],
    context?: ModelGroupResolveRequest['context'],
    cachedQuota = false,
    remoteInvocableOnly = false,
    sshHostId?: string,
    dryRun = false,
    passiveQuota = false,
    continuingSourceKey?: string,
    freshQuota = false,
  ) {
    const now = deps.now();
    const agents = deps.agents();
    // 推理强度逐个来源定(modelGroupEffortChain)：任务自己选的 → 来源的 → 路由的；供应商路由展开出来的路由最后看用户在
    // 模型行上选的。取选中模型支持的第一档，都不支持时不带。Fast 只有展开路由用用户选的。
    const wantedFast = route.parent ? context?.fastMode : undefined;
    // 远程读取、SSH Codex 目录读取与读额度同时进行，整体仍在额度等待的时限内。
    const remote = remoteReads(route);
    const hasRemote = remote !== null;
    const hasSshCodex = Boolean(
      sshHostId && deps.sshCodexViews && route.candidates.some(
        (candidate) => !candidate.off && !candidate.agentDeviceId && candidate.agentKind === 'codex' && candidate.providerId === 'openai',
      ),
    );
    const sshCodexPromise = hasSshCodex
      ? within(Promise.resolve().then(() => deps.sshCodexViews!(sshHostId!)), deps.remoteWaitMs ?? MODEL_GROUP_REMOTE_WAIT_MS).catch(() => null)
      : Promise.resolve(null);
    // cachedQuota(只为显示)：用手头的读数，不等一份新的；dryRun(「试一下」)与 freshQuota(撞配额恢复)允许取新快照。
    const quotaOptions = cachedQuota || dryRun || passiveQuota || freshQuota
      ? {
          ...(cachedQuota ? { cached: true } : {}),
          ...(dryRun ? { dryRun: true } : {}),
          ...(passiveQuota ? { passive: true } : {}),
          ...(freshQuota ? { freshQuota: true } : {}),
          ...(hasRemote ? { hasRemote: true } : {}),
        }
      : undefined;
    const quota = await deps.quotaWindows(quotaOptions).catch(() => new Map<string, never[]>());
    const pricing = usesStrategy(route, 'cheapest') && deps.pricing ? await deps.pricing().catch(() => null) : null;
    const sshCodex = await sshCodexPromise;
    const installed = new Map<string, boolean>();
    for (const candidate of route.candidates) {
      if (candidate.agentKind === 'acp') continue;
      const agent = builtinAgentOf(candidate.agentKind);
      const useSshCodex = Boolean(
        sshHostId && !candidate.agentDeviceId && candidate.agentKind === 'codex' && candidate.providerId === 'openai' && deps.sshCodexViews,
      );
      if (!candidate.agentDeviceId && !useSshCodex && !installed.has(agent)) installed.set(agent, await deps.harnessInstalled(agent));
    }
    const localPluginEngines = route.candidates.some((c) => c.agentKind === 'acp' && !c.agentDeviceId)
      ? (deps.pluginEngines?.() ?? [])
      : [];
    const normalizePluginProbe = (
      res: boolean | LocalPluginEngineProbeResult,
    ): { available: boolean; pending: boolean; wait?: () => Promise<boolean> } => (
      typeof res === 'boolean'
        ? { available: res, pending: false }
        : { available: res.available, pending: res.pending === true, ...(res.wait ? { wait: res.wait } : {}) }
    );
    const localPluginPoolCache = new Map<string, Promise<{ available: boolean; pending: boolean; wait?: () => Promise<boolean> }>>();
    const checkLocalPluginEngine = (
      providerId: string,
      model: string,
      accountId: string | undefined,
      mode: 'cached' | 'budget' | 'wait',
    ): Promise<{ available: boolean; pending: boolean; wait?: () => Promise<boolean> }> => {
      if (!deps.localPluginEngineAvailable) {
        const available = accountId ? (!deps.localAccount || deps.localAccount(providerId, accountId, model, 'acp')?.available === true) : true;
        return Promise.resolve({ available, pending: false });
      }
      const cacheKey = `${providerId}\u0000${model}\u0000${accountId ?? ''}\u0000${mode}`;
      const cached = localPluginPoolCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const next = Promise.resolve(deps.localPluginEngineAvailable(providerId, model, accountId, { mode })).then(normalizePluginProbe);
      localPluginPoolCache.set(cacheKey, next);
      return next;
    };
    interface PendingLocalAcpEntry {
      candidate: ModelGroupCandidate;
      optimisticEffort: ReturnType<typeof resolveModelGroupCandidateEffort>;
      buildFact: (available: boolean) => ModelGroupCandidateFacts;
    }
    const pendingLocalAcp = new Map<number, PendingLocalAcpEntry>();
    const locations = remote ? await remote.locations : null;
    const heldProviders = new Set<string>();
    if (context?.scheduled && !sshHostId && deps.billingUnavailable) {
      const localProviders = new Set(route.candidates.filter(candidate =>
        !candidate.off && !candidate.agentDeviceId && candidate.agentKind !== 'acp').map(candidate => candidate.providerId));
      for (const id of localProviders) if (deps.billingUnavailable(id)) heldProviders.add(id);
    }
    // SSH 目录里的连接不代表本机同 ID 的来源，不能用本机任务给它算负载。
    const runningSourceCounts = usesStrategy(route, 'expiring') && !sshHostId ? deps.runningSourceCounts?.() : undefined;
    const facts = await Promise.all(route.candidates.map(async (candidate, index) => {
      const { agentDeviceId } = candidate;
      const needsPrice = route.strategy === 'cheapest' || candidate.via?.strategy === 'cheapest';
      const running = runningSourceCounts?.get(autoUsageSourceKey(agentDeviceId, candidate.providerId)) ?? 0;
      // The catalogs of other execution devices and SSH supply their own access
      // decision. For a local candidate, check the live grant including its model.
      const remoteAllowed = !remoteInvocableOnly || !!agentDeviceId || !!sshHostId
        || (deps.remoteInvocable
          ? deps.remoteInvocable(candidate.providerId, candidate.model)
          : views.some(view => view.id === candidate.providerId && view.remoteInvocationEnabled === true));
      if (candidate.agentKind === 'acp') {
        const key = pluginEngineKeyFromProviderId(candidate.providerId);
        const remoteEngines = agentDeviceId ? (await remote?.pluginEngines.get(agentDeviceId)) ?? null : null;
        const engineList = agentDeviceId ? remoteEngines : localPluginEngines;
        const engine = key && engineList ? engineList.find((item) => item.key === key) : undefined;
        const modelEntry = engine?.models.find((item) => item.id === candidate.model);
        const modelName = modelEntry?.displayName ?? candidate.model;
        const accountFact = !agentDeviceId && candidate.accountId && deps.localAccount
          ? deps.localAccount(candidate.providerId, candidate.accountId, candidate.model, 'acp')
          : null;
        const baseSourceName = engine?.name ?? candidate.providerId;
        const sourceName = accountFact?.label
          ? formatPluginEngineAccountLabel(engine ?? { name: baseSourceName, providerId: candidate.providerId }, accountFact.label)
          : baseSourceName;
        const rawWindows = quota.get(modelGroupQuotaKey(agentDeviceId, candidate.providerId, candidate.accountId));
        const windows = rawWindows
          ? filterAcpQuotaWindowsForModel(rawWindows, {
              providerId: candidate.providerId,
              sourceName: baseSourceName,
              model: candidate.model,
              modelName,
            }, now)
          : undefined;
        const locationAllowed = !agentDeviceId
          || (!!locations && locations.locations.some((item) => item.agentDeviceId === agentDeviceId));
        const engineAvailable = !!engine
          && !engine.suspended
          && engine.availability.state !== 'unavailable'
          && (!agentDeviceId || isPluginEngineOfferedRemotely(engine))
          && (!remoteInvocableOnly || !!agentDeviceId || isPluginEngineOfferedRemotely(engine));
        const modelDisabled = !!engine?.disabledModels?.some((item) => item.id === candidate.model);
        const modelAllowed = !!engine
          && !modelDisabled
          && !(engine.defaultModelAllowed === false
            && (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL || !modelEntry))
          && (candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL || engine.models.length === 0 || !!modelEntry);
        const baseEligible = !candidate.off && remoteAllowed && !sshHostId && locationAllowed && engineAvailable && modelAllowed;
        const supportedEfforts = (modelEntry?.efforts ?? []).filter(isPluginEngineEffort);
        const detail = engine?.reportedModelDetails?.find((item) => item.modelId === candidate.model);
        const acceptsImage = acpCandidateAcceptsImage(detail, candidate.model);
        const buildFact = (probeAvailable: boolean): ModelGroupCandidateFacts => {
          const poolFact = baseEligible && !candidate.accountId && deps.poolQuota
            ? deps.poolQuota({ agentDeviceId, providerId: candidate.providerId, model: candidate.model, modelName, agentKind: 'acp' }, now, quota)
            : null;
          const available = baseEligible && (poolFact?.available ?? true)
            && (probeAvailable || (!agentDeviceId && poolFact?.inner?.limited === true));
          const refreshedAccountFact = !agentDeviceId && candidate.accountId && deps.localAccount
            ? deps.localAccount(candidate.providerId, candidate.accountId, candidate.model, 'acp')
            : accountFact;
          const effectiveAccountFact = refreshedAccountFact ?? accountFact;
          const finalSourceName = effectiveAccountFact?.label
            ? formatPluginEngineAccountLabel(engine ?? { name: baseSourceName, providerId: candidate.providerId }, effectiveAccountFact.label)
            : sourceName;
          const sourceRunning = candidate.accountId
            ? (!sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring') ? effectiveAccountFact?.running ?? 0 : 0)
            : running;
          const effort = available
            ? resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context)
            : undefined;
          return {
            available,
            ...(effort ? { effort } : {}),
            modelName,
            sourceName: finalSourceName,
            windows: poolFact ? poolFact.windows : (windows && windows.length > 0 ? windows : null),
            ...(poolFact?.inner ? { inner: poolFact.inner } : {}),
            ...(needsPrice ? { price: null } : {}),
            ...(sourceRunning > 0 ? { running: sourceRunning } : {}),
            ...(acceptsImage !== undefined ? { acceptsImage } : {}),
          };
        };
        if (!baseEligible) return buildFact(false);
        if (agentDeviceId) return buildFact(!candidate.accountId);
        const initialProbe = await checkLocalPluginEngine(candidate.providerId, candidate.model, candidate.accountId, 'cached');
        if (initialProbe.pending) {
          pendingLocalAcp.set(index, {
            candidate,
            optimisticEffort: resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context),
            buildFact,
          });
        }
        return buildFact(initialProbe.available);
      }
      const agent = builtinAgentOf(candidate.agentKind);
      const remoteViews = agentDeviceId ? (await remote?.views.get(agentDeviceId)) ?? null : null;
      const useSshCodex = Boolean(
        sshHostId && !agentDeviceId && candidate.agentKind === 'codex' && candidate.providerId === 'openai' && deps.sshCodexViews,
      );
      const catalog: Catalog = agentDeviceId
        ? { views: remoteViews ?? [], agents: GHOST_REMOTE_AGENT_MODELS }
        : useSshCodex
          ? { views: sshCodex ?? [], agents: ['codex'] }
          : { views, agents };
      const view = catalog.views.find((item) => item.id === candidate.providerId);
      // 本机归并旧入口不参加新选路（也不能作为发前接手来源）；仅允许原线程继续用当前旧入口。
      // 远程授权目录仍沿用既有判据，归并标记不能覆盖已开放的旧入口。
      const mergedAlias = !agentDeviceId && !sshHostId && !remoteInvocableOnly
        && view?.subscriptionPoolAlias === true && modelGroupCandidateKey(candidate) !== continuingSourceKey;
      const model = view?.models[agent]?.find((item) => item.id === candidate.model);
      const modelName = model?.name ?? candidate.model;
      const accountFact = !agentDeviceId && candidate.accountId && deps.localAccount
        ? deps.localAccount(candidate.providerId, candidate.accountId, candidate.model, agent)
        : null;
      const windows = quota.get(modelGroupQuotaKey(agentDeviceId, candidate.providerId, candidate.accountId))
        // 只对某个模型生效的窗口，只在候选就是那个模型时参与。
        ?.filter((window) => (!window.plan || (window.agent === agent && view && routingPlanReaders[window.plan](view, agent)))
          && (!window.scopedTo || scopedWindowApplies(window.scopedTo, candidate.model, modelName)))
        .map(({ usedPercent, resetAtMs, windowMs }) => ({ usedPercent, resetAtMs, windowMs }));
      const exact = { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model, effort: '', fastMode: false as const };
      // 拆平后的单账号候选与供应商路由（route.parent）不再套第二层内层自动选路。
      const inner = remoteAllowed && !mergedAlias && !agentDeviceId && !sshHostId && !candidate.accountId && !route.parent && deps.innerQuota
        ? await deps.innerQuota({ providerId: candidate.providerId, model: candidate.model, agentKind: candidate.agentKind }).catch(() => null)
        : null;
      const poolFact = !inner?.providerGroupMemberAvailable && !sshHostId && !candidate.accountId && deps.poolQuota
        ? deps.poolQuota({ agentDeviceId, providerId: candidate.providerId, model: candidate.model, modelName, agentKind: candidate.agentKind }, now, quota)
        : null;
      const effectiveInner = inner
        ? (inner.limited && inner.limitedUntilMs == null && poolFact?.inner?.limitedUntilMs != null
            ? { ...inner, limitedUntilMs: poolFact.inner.limitedUntilMs }
            : inner)
        : (poolFact?.inner ?? null);
      const sshAllowed = !sshHostId
        ? true
        : !agentDeviceId && (!deps.sshFilter || await Promise.resolve(deps.sshFilter(sshHostId, candidate, view)).catch(() => false));
      const baseAvailable = sshAllowed
        && (inner?.providerGroupMemberAvailable || !view || !!agentDeviceId || useSshCodex || !!candidate.accountId || deps.localCandidateAvailable?.(view, agent, candidate.model) !== false)
        && (poolFact === null || poolFact.available)
        && (!!agentDeviceId || !heldProviders.has(candidate.providerId)) && (agentDeviceId
        // 与插件卡片里的远程模型同一判断：位置此刻能选，模型也在那里允许远程调用的目录里。
        ? !!locations && !!remoteViews && await isGhostCardModelRouteAvailable({ ...exact, agentDeviceId }, {
            localViews: async () => views,
            localAgents: () => agents,
            locations: async () => locations,
            remoteViews: async () => remoteViews,
          }) && (await remote?.harness.get(remoteHarnessKey(agentDeviceId, agent))) !== false
        : useSshCodex
          // SSH 原生 Codex 以远端 SSH 主机目录与远端就绪态为准，不要求本机登录 openai 或安装本机 codex。
          ? !!sshCodex && isPluginModelPickerRouteAvailable(exact, sshCodex, ['codex'])
          : installed.get(agent) === true && isPluginModelPickerRouteAvailable(exact, views, agents));
      const available = remoteAllowed && !mergedAlias && baseAvailable && (!candidate.accountId || !deps.localAccount || accountFact?.available === true);
      const baseSourceName = view?.name ?? candidate.providerId;
      const sourceName = accountFact?.label
        ? formatProviderAccountLabel(view ?? { id: candidate.providerId, name: baseSourceName }, accountFact.label)
        : baseSourceName;
      const payAsYouGo = isPayAsYouGoRoute({
        agent,
        providerId: candidate.providerId,
        agentDeviceId,
        provider: view,
        accountPayAsYouGo: accountFact?.payAsYouGo ?? poolFact?.payAsYouGo,
      });
      const sourceRunning = candidate.accountId
        ? (!sshHostId && (route.strategy === 'expiring' || candidate.via?.strategy === 'expiring') ? accountFact?.running ?? 0 : 0)
        : running;
      const effectiveWindows = poolFact ? poolFact.windows : (windows && windows.length > 0 ? windows : null);
      return {
        available,
        ...(() => {
          const supportedEfforts = available
            ? (model?.efforts ?? []).filter((value) =>
                isPluginModelPickerRouteAvailable({ ...exact, effort: value }, catalog.views, catalog.agents),
              )
            : [];
          const effort = available
            ? resolveModelGroupCandidateEffort(route, candidate, supportedEfforts, context)
            : undefined;
          return effort ? { effort } : {};
        })(),
        ...(available && wantedFast && isPluginModelPickerRouteAvailable(
          { ...exact, fastMode: wantedFast }, catalog.views, catalog.agents,
        ) ? { fastMode: wantedFast } : {}),
        modelName,
        sourceName,
        windows: effectiveWindows,
        ...(effectiveInner ? { inner: effectiveInner } : {}),
        ...(payAsYouGo ? { payAsYouGo: true } : {}),
        ...(sourceRunning > 0 ? { running: sourceRunning } : {}),
        ...(needsPrice
          ? { price: agentDeviceId ? remoteListedPrice(view, model) : listedPrice(view, agent, model, pricing) }
          : {}),
        // 与设置里「能看图」开关同一判断：用户改过就按用户的，否则按目录声明，再按模型名推断。
        acceptsImage: !!model && modelImageInputDefault({ ...model, imageInputDefault: undefined }, model.id) === true,
        contextWindow: typeof model?.contextWindow === 'number' && Number.isFinite(model.contextWindow) ? model.contextWindow : null,
        providerType: view?.subscriptionPool ?? view?.id ?? null,
      };
    }));

    const settlePending = async (
      pickOpts: Parameters<typeof pickModelGroupCandidate>[2],
      options: {
        skipBudgetWhenCurrentWins: boolean;
        allowWaitBeyondBudget: boolean;
        allowWaitOnHigherPriority: boolean;
        continuingIdx?: number;
      },
    ): Promise<ModelGroupCandidateFacts[]> => {
      if (pendingLocalAcp.size === 0) return facts;
      const remaining = new Set<number>(pendingLocalAcp.keys());
      const budgetWaits = new Map<number, () => Promise<boolean>>();
      const optimisticFacts = (): ModelGroupCandidateFacts[] => facts.map((fact, idx) => {
        if (!remaining.has(idx)) return fact;
        const entry = pendingLocalAcp.get(idx);
        return {
          ...fact,
          available: true,
          ...(entry?.optimisticEffort ? { effort: entry.optimisticEffort } : {}),
        };
      });
      const continuingIdx = options.continuingIdx ?? -1;
      // Zero-RPC shortcut is strictly limited to `resolve()` on pure `order` routes (never `weighted`,
      // `roundRobin`, `expiring`, `cheapest`, mixed sub-route strategies, or `candidateFacts` preflight
      // where turn-routing replacement tiers prefer same-device candidates).
      const pureOrderStrategy = route.strategy === 'order'
        && !route.candidates.some((c) => !c.off && c.via && c.via.strategy !== 'order');
      if (
        options.skipBudgetWhenCurrentWins
        && pureOrderStrategy
        && (continuingIdx < 0 || !remaining.has(continuingIdx))
      ) {
        const actual = pickModelGroupCandidate(route, facts, pickOpts);
        const optimisticPick = pickModelGroupCandidate(route, optimisticFacts(), pickOpts);
        if (actual.index !== null && optimisticPick.index === actual.index) {
          return facts;
        }
      }

      await Promise.all([...remaining].map(async (idx) => {
        const entry = pendingLocalAcp.get(idx)!;
        const res = await checkLocalPluginEngine(
          entry.candidate.providerId,
          entry.candidate.model,
          entry.candidate.accountId,
          'budget',
        );
        facts[idx] = entry.buildFact(res.available);
        if (!res.pending || res.available) {
          remaining.delete(idx);
        } else if (res.wait) {
          budgetWaits.set(idx, res.wait);
        }
      }));

      if (!options.allowWaitBeyondBudget || remaining.size === 0) return facts;

      while (remaining.size > 0) {
        let targets: number[];
        if (continuingIdx >= 0 && remaining.has(continuingIdx)) {
          targets = [continuingIdx];
        } else {
          const actual = pickModelGroupCandidate(route, facts, pickOpts);
          const optimistic = pickModelGroupCandidate(route, optimisticFacts(), pickOpts);
          const higherPriorityPending =
            options.allowWaitOnHigherPriority
            && optimistic.index !== null
            && remaining.has(optimistic.index)
            && (pureOrderStrategy || (actual.image === 'fallback' && optimistic.image === 'applied'));
          if (actual.index === null && optimistic.index !== null) {
            targets = [...remaining];
          } else if (higherPriorityPending && optimistic.index !== null) {
            targets = [optimistic.index];
          } else {
            break;
          }
        }
        const settled = await Promise.race(
          targets.map(async (idx) => {
            const entry = pendingLocalAcp.get(idx)!;
            const sharedWait = budgetWaits.get(idx);
            const available = sharedWait
              ? await sharedWait()
              : (await checkLocalPluginEngine(
                  entry.candidate.providerId,
                  entry.candidate.model,
                  entry.candidate.accountId,
                  'wait',
                )).available;
            return { idx, available };
          }),
        );
        const entry = pendingLocalAcp.get(settled.idx)!;
        facts[settled.idx] = entry.buildFact(settled.available);
        remaining.delete(settled.idx);
        budgetWaits.delete(settled.idx);
      }
      return facts;
    };

    return { facts, settlePending };
  }

  async function resolve(request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult> {
    const scope = deps.scope();
    const now = deps.now();
    // 先读目录再读配置：自动路由是按目录生成的，配置要与这次用的目录是同一时刻的。
    const allViews = await deps.views();
    const target = modelGroupRouteFor(deps.config(), request.selection, now);
    if (target.outcome === 'missing') return prepare(request, scope, { outcome: 'missing', groupName: target.groupName, trace: [] });
    const { groupName, via } = target;
    // 限定运行位置或 SSH 模式(不能跨 agentDeviceId)时，别的位置上的来源按停用处理：不选它们，也不为它们去读别处的目录。
    const location = request.sshHostId ? { agentDeviceId: null } : request.location;
    const route = location
      ? {
          ...target.route,
          candidates: target.route.candidates.map((candidate) => ((candidate.agentDeviceId ?? null) === location.agentDeviceId
            ? candidate
            : { ...candidate, off: true })),
        }
      : target.route;
    const needsImage = request.context?.hasImages === true && !!route.exceptions?.some((item) => item.when.type === 'image');
    // The remote result must not use details from a closed local connection.
    const views = request.remoteInvocableOnly ? allViews.filter(view =>
      deps.remoteInvocable ? deps.remoteInvocable(view.id) : view.remoteInvocationEnabled === true,
    ) : allViews;
    const [inspected, usageProfile] = await Promise.all([
      inspect(
        route,
        views,
        request.context,
        request.cachedQuota === true,
        request.remoteInvocableOnly === true,
        request.sshHostId,
        request.dryRun === true,
        request.passiveQuota === true,
      ),
      usesStrategy(route, 'expiring') && deps.usageProfile
        ? Promise.resolve(deps.usageProfile({ dryRun: request.dryRun === true })).catch(() => null)
        : Promise.resolve(null),
    ]);
    const key = `${scope}\u0000${route.id}`;
    const last = lastPicked.get(key);
    const signature = route.strategy === 'weighted' ? weightSignature(target.route) : undefined;
    const pickOpts = {
      now,
      lastPickedKey: last?.sourceKey,
      lastPickedRowKey: last?.rowKey,
      needsImage,
      weightCounters: signature === undefined ? undefined : countersFor(key, signature),
      usageProfile,
    };
    const facts = await inspected.settlePending(pickOpts, {
      skipBudgetWhenCurrentWins: true,
      allowWaitBeyondBudget: request.dryRun !== true && request.passiveQuota !== true,
      allowWaitOnHigherPriority: true,
    });
    const picked = pickModelGroupCandidate(route, facts, pickOpts);
    const exceptions: ModelGroupAppliedException[] = [
      ...via,
      ...(picked.image ? [{ type: picked.image === 'applied' ? 'image' as const : 'imageFallback' as const }] : []),
    ];
    if (scope !== deps.scope()) return { outcome: 'unavailable', groupName, trace: [] };
    if (picked.index === null) return prepare(request, scope, { outcome: 'unavailable', groupName, trace: picked.trace });
    const candidate = route.candidates[picked.index];
    const entry = picked.trace[picked.index];
    const chosen = { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model };
    // 推理强度按选中来源所在位置的目录看支不支持。
    const { effort, fastMode } = facts[picked.index];
    return prepare(request, scope, {
      outcome: 'routed', groupName,
      route: {
        ...chosen,
        ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
        ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
        ...(effort ? { effort } : {}),
        ...(fastMode ? { fastMode } : {}),
      },
      modelName: entry.modelName, sourceName: entry.sourceName,
      why: entry.why, quota: entry.quota, trace: picked.trace,
      ...(exceptions.length > 0 ? { exceptions } : {}),
    }, {
      routeId: route.id,
      rowKey: modelGroupCandidateRowKey(candidate),
      weightStep: picked.weightStep && signature !== undefined ? { step: picked.weightStep, signature } : undefined,
    });
  }

  /** 一条路线每个候选此刻的事实(与新任务解析同一判断)；不推进「轮流」的位置与「按权重」的计数。 */
  async function candidateFacts(
    route: ModelGroupRoute,
    context?: ModelGroupResolveRequest['context'],
    options?: ModelGroupCandidateFactsOptions,
  ): Promise<ModelGroupCandidateFacts[]> {
    const inspected = await inspect(
      route,
      await deps.views(),
      context,
      options?.cachedQuota === true,
      options?.remoteInvocableOnly === true,
      options?.sshHostId,
      false,
      false,
      options?.continuingSourceKey,
      options?.freshQuota === true,
    );
    const needsImage = context?.hasImages === true && !!route.exceptions?.some((item) => item.when.type === 'image');
    const continuingIdx = options?.continuingSourceKey
      ? route.candidates.findIndex((candidate) => modelGroupCandidateKey(candidate) === options.continuingSourceKey)
      : -1;
    return inspected.settlePending(
      { now: deps.now(), needsImage },
      {
        skipBudgetWhenCurrentWins: false,
        allowWaitBeyondBudget: true,
        allowWaitOnHigherPriority: false,
        continuingIdx,
      },
    );
  }

  function dispose(): void {
    pending.clear();
    lastPicked.clear();
    weightCounters.clear();
  }

  return { resolve, commit, candidateFacts, dispose };
}
