/**
 * unifiedModelSelection —— 统一模型选择器(模型优先)面板的**纯逻辑层**:行生效配置合成、
 * 收藏 / 最近 / 分组陈列、rail 派生、配置浮层定位。规格见
 * `docs/product-rules/model-selector-unified.md` §1.2 / §1.3 / §1.5 / §2。
 *
 * 为什么单独一层:M3 的行三元组(引擎图标 + 推理强度 + Fast)与 M4 浮层里的每一个控件,
 * 显示的都是**同一份合成结果** —— 推荐引擎(M1 纯逻辑) ⊕ 引擎 override(M2 store) ⊕
 * providerModelMemory 的既有深度 / Fast 槽。合成规则若在行与浮层各写一遍,必然漂移成
 * 「行上写着 high、浮层滑杆停在 medium」。这里是那份规则的单点实现,组件只负责画。
 *
 * 三条边界:
 *   1. **零 IO**:store 的读取(引擎 override / 收藏 / 记忆)由调用方注入取值函数,本模块
 *      不 import 任何 store —— 同一套规则要能在 jsdom 之外直接单测。
 *   2. **推荐永远来自 M1**:本模块不自己推导推荐引擎,只消费 `UnifiedModelEntry.recommended`
 *      与 `capabilities`(它们已按生效来源解析,禁止读拍平列表 —— 见 unifiedSelection 头注)。
 *   3. **深度只存 canonical key**:`Effort` 全程是 `EFFORT_VALUES` 里的键,显示文案另查
 *      (i18n `effortLevels.*`),绝不把翻译过的文案回灌进配置。
 */

import type { ProviderView, UnifiedAgentCapability, UnifiedModelEntry } from '@cindy/model-providers';
import { remoteInvocationModels, resolveStoredModelEntry, displayNameOfStoredModelId } from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { SelectableVendor } from '@/lib/agentVendors';
import type { Effort } from '@/lib/userPreferences.types';
import { applyProviderOrderIds } from '../../../shared/providerOrder';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { modelConfigCopyIdentity, type ModelConfigCopy } from '@/state/modelConfigCopy';
import type { ModelFavoriteItem } from '@/state/modelFavorites';
import type { RecentModelItem } from '@/state/recentModels';
import type { ResolvedPluginEngineFavorite } from '@/lib/pluginEngineFavorites';

export { resolveStoredModelEntry };

/** 引擎在**选择器 / 草稿链路**里的口径(vendor);catalog / capabilities 侧是 AgentKind。 */
export type UnifiedEngine = SelectableVendor;

/** vendor → AgentKind(查目录 / 能力 / 记忆时用)。 */
export function agentKindOfEngine(engine: UnifiedEngine): AgentKind {
  return engine === 'cc' ? 'claude-code' : engine === 'codex' ? 'codex' : 'pi';
}

/** AgentKind → vendor(落 store / draft 时用)。未知值回落 cc,与既有 sanitize 方向一致。 */
export function engineOfAgentKind(agent: AgentKind): UnifiedEngine {
  return agent === 'codex' ? 'codex' : agent === 'pi' ? 'pi' : 'cc';
}

/**
 * 行 / 浮层的锚点(规格 §1.5):模型行按 (来源, 模型) 定位,收藏条目按**独立 uid** 定位。
 * 同模型的多条收藏互不牵连,靠的就是这个 uid —— 选中 / hover / 浮层绑定 / 删除全走锚点。
 *
 * 最近条目按**副本身份**(`key`,与 store 的去重身份同一份)定位:同一模型的不同配置
 * (引擎 / 深度 / Fast)各占一行,选中态只能对着其中一行。
 */
export type UnifiedAnchor =
  | { kind: 'model'; providerId: string; modelId: string }
  | { kind: 'fav'; uid: string; providerId: string; modelId: string }
  | { kind: 'recent'; key: string; providerId: string; modelId: string };

/** 锚点的字符串键(React key / DOM data 属性 / 相等比较)。 */
export function anchorKey(anchor: UnifiedAnchor): string {
  return anchor.kind === 'fav'
    ? `fav::${anchor.uid}`
    : anchor.kind === 'recent'
      ? `recent::${anchor.key}`
      : `model::${anchor.providerId}::${anchor.modelId}`;
}

export function sameAnchor(a: UnifiedAnchor | null, b: UnifiedAnchor | null): boolean {
  if (!a || !b) return a === b;
  return anchorKey(a) === anchorKey(b);
}

/**
 * 该行在某引擎下要发出去的 wire id;查不到回落行 id(归一化 id)。
 * 所有「发出去」与「按 wire id 存取既有表」的路径都从这里取,不要各自 `capabilities[x]?.…`。
 */
export function wireModelIdOf(entry: UnifiedModelEntry, agent: AgentKind): string {
  return entry.capabilities[agent]?.wireModelId ?? entry.modelId;
}

/** Every actual member key for one engine; existing bridge rows keep their old single-key path. */
export function entryWireIds(entry: UnifiedModelEntry, agent: AgentKind): string[] {
  return [...new Set((entry.aliasEntries ?? [entry]).flatMap((member) =>
    member.capabilities[agent] ? [member.capabilities[agent]!.wireModelId] : []))];
}

export function entryModelIds(entry: UnifiedModelEntry): string[] {
  return [...new Set((entry.aliasEntries ?? [entry]).map((member) => member.modelId))];
}

/** Single-sided preferences inherit without persisting defaults or choosing a conflict winner. */
export function readEntryPreference<T>(entry: UnifiedModelEntry, ids: readonly string[],
  read: (providerId: string, modelId: string) => T | undefined): T | undefined {
  const values = [...new Set(ids.map((id) => read(entry.providerId, id)).filter((value) => value !== undefined))];
  return values.length === 1 ? values[0] : undefined;
}

/**
 * 外部给的 model id 是不是**这一行**。
 *
 * 合并行之后这条判定必须两头都认:会话 / 草稿里存的是**wire id**(如 `codex/gpt-5.5`),
 * 而行身份、收藏与引擎 override 用的是**归一化 id**(`gpt-5.5`)。只比一边,会出现
 * 「选中的模型在列表里不高亮」或「老收藏整条消失」。
 */
export function entryMatchesModelId(
  entry: UnifiedModelEntry,
  modelId: string | null | undefined,
): boolean {
  if (!modelId) return false;
  if (entry.modelId === modelId || entry.enginePreferenceId === modelId) return true;
  if (entry.aliasEntries?.some((member) => entryMatchesModelId(member, modelId))) return true;
  return Object.values(entry.capabilities).some(
    (capability) => capability?.wireModelId === modelId,
  );
}

/** 一行(或一条收藏)当前**生效**的完整配置。 */
export interface UnifiedRowConfig {
  engine: UnifiedEngine;
  agent: AgentKind;
  /** 该 (模型, 引擎) 真实支持的档位;**空数组 = 不可调**(浮层不画滑杆,行不显示档字)。 */
  efforts: readonly Effort[];
  /** 生效档位;不可调时为 null。 */
  effort: Effort | null;
  /** 生效的 Fast 开关(不具备能力时恒 false —— 不做假按钮)。 */
  fast: boolean | 'ultrafast';
  /** 该 (模型, 引擎) 是否真的支持 Fast(目录能力 × agent 运行时能力)。 */
  fastCapable: boolean;
  /** 用户是否在这一行上留下过与推荐不同的配置(行内三元组提亮 / 浮层底栏三态)。 */
  customized: boolean;
  capability: UnifiedAgentCapability | null;
  /**
   * ★该 (行, 生效引擎) **真正要发出去的 wire model id**。
   *
   * 行身份(`entry.modelId`)是**归一化 id**:同一个逻辑模型在 cc / codex 下可能是
   * `gpt-5.5` 与 `codex/gpt-5.5` 两条不同的目录条目,合并成一行后,行 id 只用来做
   * 稳定身份(anchor / 引擎 override key / 收藏 key)。凡是「发出去」或「与既有按 wire id
   * 存取的表打交道」的路径 —— 建会话、写 draft、providerModelMemory 的深度 / Fast 槽、
   * 价格查询 —— 一律用这个字段。混用会造出「界面显示 A、发出去 B」或把归一化 id 写进
   * 记忆表污染既有消费方。
   *
   * 目录里查不到该引擎条目时为 null(理论上不该发生:引擎在候选里就一定有条目),
   * 调用方回落行 id。
   */
  wireModelId: string | null;
  /** Exact gateway identity for stored configuration copies only; never a request ID. */
  storedModelId?: string;
}

export interface ResolveRowConfigArgs {
  entry: UnifiedModelEntry;
  /** 用户显式选定的引擎(modelEnginePrefs);不在候选内视同没有(推荐必须是候选)。 */
  engineOverride?: UnifiedEngine | undefined;
  /** 该 (agent, 来源, 模型) 的深度记忆(providerModelMemory 既有槽)。 */
  memoryEffort?: (agent: AgentKind) => Effort | undefined;
  /** 该 (agent, 来源, 模型) 的 Fast 记忆(providerModelMemory 既有槽)。 */
  memoryFast?: (agent: AgentKind) => boolean | 'ultrafast' | undefined;
  /** agent 运行时是否具备 Fast 能力(useAgentCapabilities.hasFastMode);缺省视为具备。 */
  agentFastModeCapable?: (agent: AgentKind) => boolean;
  /**
   * 会话内的**默认落点引擎**(= 当前会话正在跑的引擎,规格 §1.6)。命中候选时**顶替推荐**
   * 作为该行的缺省引擎 —— 会话内切引擎是有损的,一个两边都能跑的模型应当默认落在当前引擎上
   * (无损直切),而不是按"新会话推荐"把用户推去重建上下文。
   *
   * 优先级刻意排在**用户显式 override 之下**:用户在浮层里点过引擎胶囊,那是显式意图,
   * 会话内也要照显示(此时该行就是一次跨引擎选择,由调用方走 performAgentSwitch)。
   * 把 pinned 排在 override 之上会造出「点了没反应」的假按钮。
   *
   * **只对「无主场」或「主场就是当前引擎」的行生效**(2026-08-14,Chris 实测反馈):
   * 主场明确在别处的行(如 codex 会话里的 Claude 系)不跟随会话引擎 —— 否则打开面板
   * 满屏 Claude 模型全标着 Codex,像被批量改了配置(实际只是显示落点),而且选中它会
   * 静默骑在当前引擎的 bridge 上跑。这类行保持显示自己的主场,选中时走跨引擎切换
   * (确认 + 上下文重建的既有事务);确要"Claude 模型骑 codex"的,浮层里显式点引擎
   * 胶囊(override 仍然最高优先)。
   *
   * 同引擎视图**不再按落点隐藏**这些行(Chris 2026-08-23 纠正):候选含当前引擎就列出,
   * 落点不在当前引擎的排到后面,点下去仍走跨引擎确认,不在这里改落点。
   */
  pinnedEngine?: UnifiedEngine | undefined;
  /**
   * **强制引擎**(选中行专用):当前草稿 / 会话**实际在用**的那一行,显示必须与事实
   * 一致 —— 引擎栏、深度、Fast 全部按正在跑的引擎画,不受推荐 / override / pinned
   * 影响(override 描述的是"下次选它用什么",不能改写"现在正跑着什么")。
   * 不在候选内时忽略(理论上选中行的引擎必在候选,防御历史脏数据)。
   */
  forceEngine?: UnifiedEngine | undefined;
}

function pickEffort(
  capability: UnifiedAgentCapability | null,
  remembered: Effort | undefined,
): Effort | null {
  // 目录侧 Effort 是字面量联合、renderer 侧是 string 别名 —— 这里统一按 string 比较,
  // 免得每个 includes 都要断言;值域校验由 store 的 sanitize(EFFORT_VALUES)负责。
  const efforts: readonly string[] = capability?.efforts ?? [];
  if (efforts.length === 0) return null;
  if (remembered && efforts.includes(remembered)) return remembered;
  const fallback: string | null = capability?.defaultEffort ?? null;
  return fallback && efforts.includes(fallback) ? fallback : (efforts[0] ?? null);
}

/**
 * 模型行的生效配置 = **推荐引擎 ⊕ 引擎 override ⊕ 深度 / Fast 记忆**。
 *
 * 引擎:override 命中候选才采用 —— 候选集是「真能路由」的集合(M1 约束 2),放行一个不在
 * 候选里的历史 override 就是造假按钮(用户重启后发现选不出去)。落不到候选时静默回落推荐,
 * **不清 store**:候选可能只是当前来源没连上,连回来后用户的选择应当照旧生效。
 *
 * 深度:记忆值必须被该 (模型, 引擎) 真实支持才采用 —— 同一模型跨引擎档位集合不同
 * (如 codex 有 xhigh、cc 没有),照搬会显示一个发不出去的档。
 */
export function resolveUnifiedRowConfig(args: ResolveRowConfigArgs): UnifiedRowConfig {
  const { entry, engineOverride, memoryEffort, memoryFast, agentFastModeCapable } = args;
  const candidateEngines = entry.candidates.map(engineOfAgentKind);
  const overrideUsable = engineOverride !== undefined && candidateEngines.includes(engineOverride);
  const pinned =
    args.pinnedEngine !== undefined &&
    candidateEngines.includes(args.pinnedEngine) &&
    // 主场明确在别处的行不跟随会话引擎(见 pinnedEngine 注释):codex 会话里 Claude 系
    // 保持显示 claude-code 主场,选中走跨引擎切换,不静默骑 bridge。
    (entry.nativeAgent === null || engineOfAgentKind(entry.nativeAgent) === args.pinnedEngine)
      ? args.pinnedEngine
      : undefined;
  const forced =
    args.forceEngine !== undefined && candidateEngines.includes(args.forceEngine)
      ? args.forceEngine
      : undefined;
  const baseline = pinned ?? engineOfAgentKind(entry.recommended);
  const engine = forced ?? (overrideUsable ? engineOverride : baseline);
  const agent = agentKindOfEngine(engine);
  const capability = entry.capabilities[agent] ?? null;
  const effort = pickEffort(capability, memoryEffort?.(agent));
  const fastCapable =
    capability?.supportsFastMode === true && (agentFastModeCapable?.(agent) ?? true);
  const requestedFast = memoryFast?.(agent) ?? false;
  const fast = fastCapable && (requestedFast !== 'ultrafast' || capability?.supportsUltrafastMode) ? requestedFast : false;
  const customized =
    // 「已自定义」是相对**该行此刻的缺省**说的:会话内 pinned 生效时,落在当前引擎上
    // 是缺省而不是自定义(否则会话里几乎每一行都被标成已自定义,提亮就失去信息量)。
    // 按 override 本身(而不是 forced 后的 engine)判:选中行被强制显示 live 引擎时,
    // 用户留过的引擎选择仍应提亮。
    (overrideUsable && engineOverride !== baseline) ||
    (effort !== null && capability?.defaultEffort != null && effort !== capability.defaultEffort) ||
    !!fast;
  return {
    engine,
    agent,
    efforts: capability?.efforts ?? [],
    effort,
    fast,
    fastCapable,
    customized,
    capability,
    wireModelId: capability?.wireModelId ?? null,
    ...(entry.enginePreferenceId ? { storedModelId: entry.enginePreferenceId } : {}),
  };
}

/**
 * 收藏条目的生效配置 —— 与模型行**不同源**:收藏是配置副本,只读条目自己存的
 * (引擎 / 深度 / Fast),不读该模型的 override 与记忆(规格 §1.5「模型默认不受影响」)。
 * 条目里存的值若已不被目录支持(引擎掉出候选 / 档位被服务端下架),按同一套回落规则收敛,
 * 但**不改写条目**:目录变回来时用户的收藏应当照旧。
 */
export function resolveFavoriteRowConfig(args: {
  entry: UnifiedModelEntry;
  /** 配置副本(收藏条目或最近记录)—— *只* 读它自存的引擎 / 深度 / Fast。 */
  item: ModelConfigCopy;
  agentFastModeCapable?: (agent: AgentKind) => boolean;
}): UnifiedRowConfig {
  const { item, agentFastModeCapable } = args;
  const entry = args.entry.aliasEntries?.find((member) => entryMatchesModelId(member, item.modelId)) ?? args.entry;
  const candidateEngines = entry.candidates.map(engineOfAgentKind);
  const engine = candidateEngines.includes(item.agent)
    ? item.agent
    : engineOfAgentKind(entry.recommended);
  const agent = agentKindOfEngine(engine);
  const capability = entry.capabilities[agent] ?? null;
  const effort = pickEffort(capability, item.effort);
  const fastCapable =
    capability?.supportsFastMode === true && (agentFastModeCapable?.(agent) ?? true);
  const fast = fastCapable ? (item.fast === 'ultrafast' && capability?.supportsUltrafastMode ? 'ultrafast' : item.fast === true) : false;
  return {
    engine,
    agent,
    efforts: capability?.efforts ?? [],
    effort,
    fast,
    fastCapable,
    // 收藏条目恒按「收藏配置」呈现(底栏第三态),不参与「已自定义」的提亮语义。
    customized: false,
    capability,
    wireModelId: capability?.wireModelId ?? null,
    ...(entry.enginePreferenceId ? { storedModelId: entry.enginePreferenceId } : {}),
  };
}

/**
 * uid 记录选择来源，完整配置决定它是否仍在使用。收藏在其它任务被编辑后，
 * 旧任务保留自己的配置；不能用历史 uid 把不同的 Fast / 推理强度冒充为已应用。
 * 这里只派生选中态，不回写任务、收藏或锚点存储。
 */
export function favoriteMatchesSelection(args: {
  entry: UnifiedModelEntry;
  item: ModelConfigCopy;
  selected: { providerId: string | null; modelId: string };
  agent: AgentKind | null | undefined;
  effort: Effort | undefined;
  fast: boolean | 'ultrafast';
  agentFastModeCapable?: (agent: AgentKind) => boolean;
}): boolean {
  const { entry, item, selected, agent } = args;
  if (
    !agent ||
    entry.providerId !== selected.providerId ||
    !entryMatchesModelId(entry, selected.modelId) ||
    agentKindOfEngine(item.agent) !== agent ||
    !entry.candidates.includes(agent)
  )
    return false;
  const config = resolveFavoriteRowConfig(args);
  return config.effort === (args.effort || null) && config.fast === args.fast;
}

/**
 * 该收藏是否**就是**该模型的推荐配置 —— 决定收藏行右侧要不要挂 `引擎 · 深度 [⚡]` 后缀
 * (规格 §1.5「非默认配置条目右侧显示后缀」)。
 */
export function isRecommendedFavoriteConfig(
  entry: UnifiedModelEntry,
  config: UnifiedRowConfig,
): boolean {
  if (config.engine !== engineOfAgentKind(entry.recommended)) return false;
  if (config.fast) return false;
  const defaultEffort = config.capability?.defaultEffort ?? null;
  if (config.effort === null || defaultEffort === null) return true;
  return config.effort === defaultEffort;
}

// ── 列表陈列 ────────────────────────────────────────────────────────────────

/**
 * rail 的一格。`provider` 格按行的来源供应商派生,不写死内置三家;
 * `engine` 格只在**会话内**出现(规格 §1.6:图标 = 当前会话引擎,默认选中)。
 */
export type UnifiedRailItem =
  | { kind: 'recent' }
  | { kind: 'favorites' }
  | { kind: 'engine'; agent: AgentKind }
  | { kind: 'all' }
  /**
   * 用户建的模式与路线(模型组)。只在新任务草稿出现，列表内容由调用方提供，不按目录筛选。
   * `deviceId` = 另一台电脑自己的模式(model-groups.md §6.3)，格位排进那台电脑那一段。
   */
  | { kind: 'model-groups'; deviceId?: string }
  /**
   * 一个插件提供的执行引擎(docs/plans/acp-plugin-bridge.md)，与供应商格一样每个引擎一格、用插件
   * 自己的图标。只在新任务草稿出现；列表内容由调用方提供，不按目录筛选。`deviceId` = 引擎在自己的
   * 另一台电脑上(那台开了「允许被远程调用」)：同一个插件可以装在几台电脑上，引擎标识相同，靠它区分。
   */
  | { kind: 'plugin-engine'; providerId: string; deviceId?: string }
  | { kind: 'provider'; providerId: string }
  /**
   * 另一台电脑上的供应商(远程 Agent)。选它 = 列那台电脑这个供应商的模型；选中模型后
   * Agent 在那台电脑运行。只在新任务草稿出现；列表数据由面板调用方切到那台电脑的目录，
   * 所以在列表筛选上它与 `provider` 格等价。
   */
  | { kind: 'remote-provider'; deviceId: string; providerId: string };

export type UnifiedRailFilter = UnifiedRailItem;

/** 左侧栏一个插件引擎格的展示：引擎名与提供它的插件的图标(没有图标时画通用拼图)。 */
export interface PluginEngineRailTab {
  providerId: string;
  /** 引擎所在的另一台电脑；缺省 = 任务所在电脑。 */
  deviceId?: string;
  /** 悬停显示的名字；另一台电脑上的引擎已带上电脑名。 */
  name: string;
  iconDataUrl?: string;
  /** 引擎 key（用于读用量）；缺省时不读用量。 */
  key?: string;
  /** 引擎声明了 reportsUsage 且可选，左侧栏与内置订阅供应商一样显示周配额条。 */
  reportsUsage?: boolean;
  accountPool?: boolean;
}

/** 这一格所属的另一台电脑(远程供应商格，或另一台电脑上的插件引擎格)；其余格为 null。 */
export function railItemDeviceId(item: UnifiedRailItem): string | null {
  if (item.kind === 'remote-provider') return item.deviceId;
  return item.kind === 'plugin-engine' || item.kind === 'model-groups' ? (item.deviceId ?? null) : null;
}

/** 左侧栏一台电脑的「模型组」格：那台电脑的 id 与悬停显示的名字。 */
export interface DeviceModelGroupsRailTab {
  deviceId: string;
  name: string;
}

/**
 * 把另一台电脑的「模型组」格放进左侧栏：与本机「模型组」紧跟「全部」同理，排在那台电脑那一段的最前面；
 * 那台没有别的格时在末尾单独成段。
 */
export function withRemoteModelGroupRailItems(
  items: readonly UnifiedRailItem[],
  tabs: readonly Pick<DeviceModelGroupsRailTab, 'deviceId'>[],
): UnifiedRailItem[] {
  const out = [...items];
  for (const tab of tabs) {
    const item: UnifiedRailItem = { kind: 'model-groups', deviceId: tab.deviceId };
    const first = out.findIndex((entry) => railItemDeviceId(entry) === tab.deviceId);
    if (first < 0) out.push(item);
    else out.splice(first, 0, item);
  }
  return out;
}

/**
 * 把另一台电脑上的插件引擎格放进左侧栏：排在那台电脑的供应商格之后；那台没有供应商格时
 * 在末尾单独成段。本机的引擎格由面板排在「全部」之后，不经过这里。
 */
export function withRemotePluginEngineRailItems(
  items: readonly UnifiedRailItem[],
  tabs: readonly Pick<PluginEngineRailTab, 'providerId' | 'deviceId'>[],
): UnifiedRailItem[] {
  const out = [...items];
  for (const tab of tabs) {
    if (!tab.deviceId) continue;
    const item: UnifiedRailItem = { kind: 'plugin-engine', providerId: tab.providerId, deviceId: tab.deviceId };
    let last = -1;
    for (let index = 0; index < out.length; index += 1) {
      if (railItemDeviceId(out[index]) === tab.deviceId) last = index;
    }
    if (last < 0) out.push(item);
    else out.splice(last + 1, 0, item);
  }
  return out;
}

/**
 * 远程 Agent 只能用那台电脑开了「允许被远程调用」的供应商。没有该标记(旧数据)按未开放处理；
 * 远程控制那台电脑时照常列全部，不经过这里。
 */
export function remoteAgentProviders(providers: readonly ProviderView[]): ProviderView[] {
  return providers.filter((provider) => provider.remoteInvocationEnabled === true).map(remoteInvocationModels);
}

/** 该格按哪个供应商筛选(本机或远程供应商格);其余格不按供应商筛。 */
export function railProviderFilterId(item: UnifiedRailItem): string | null {
  return item.kind === 'provider' || item.kind === 'remote-provider' ? item.providerId : null;
}

export function railItemKey(item: UnifiedRailItem): string {
  if (item.kind === 'provider') return `provider:${item.providerId}`;
  if (item.kind === 'remote-provider') return `remote:${item.deviceId}:${item.providerId}`;
  if (item.kind === 'engine') return `engine:${item.agent}`;
  if (item.kind === 'plugin-engine') {
    return item.deviceId ? `plugin-engine:${item.deviceId}:${item.providerId}` : `plugin-engine:${item.providerId}`;
  }
  if (item.kind === 'model-groups' && item.deviceId) return `model-groups:${item.deviceId}`;
  return item.kind;
}

/**
 * rail 项派生:最近 → ★收藏(**两者常驻**) → 同引擎(仅会话内) → 全部 → 各来源供应商
 * (按行首次出现序,即联合列表的引擎优先序 × catalog 序)。
 *
 * 「最近」在 ★ 之上(2026-09-16 裁决):它是面板里最常用的回顾入口,常驻与 ★ 同理 ——
 * 空列表时点进去看引导空态,不按有无记录隐藏。
 *
 * 「同引擎」格刻意排在 ★ 之下、全部之上(规格 §1.6):它是会话内的**默认视图**,
 * 但收藏仍是用户自己钉的东西,优先级更高。
 *
 * 刻意**不收** favorites / recent 数据:两格常驻是裁决(见函数体注释),格位与条目多少
 * 无关 —— 收着不看的参数只会让调用方以为「传了它就会影响 rail」。
 */
export function buildUnifiedRail(
  entries: readonly UnifiedModelEntry[],
  sessionAgent?: AgentKind,
  providerOrder?: readonly string[],
): UnifiedRailItem[] {
  const items: UnifiedRailItem[] = [];
  // 「最近使用」与「收藏」收进「全部」格里的上方二级页签(2026-12-01 用户裁决)，左栏从「全部」起步。
  if (sessionAgent) items.push({ kind: 'engine', agent: sessionAgent });
  items.push({ kind: 'all' });
  const seen = new Set<string>();
  const firstSeen: string[] = [];
  for (const entry of entries) {
    if (seen.has(entry.providerId)) continue;
    seen.add(entry.providerId);
    firstSeen.push(entry.providerId);
  }
  const ordered =
    providerOrder === undefined ? firstSeen : applyProviderOrderIds(firstSeen, providerOrder);
  // 合并了整个供应商的路由不占左栏：它们收在「智能路由」那一格里(2026-11-30 用户裁决)，成员照常各占一格。
  for (const providerId of ordered.filter((id) => !isSourceRouteProviderId(id))) {
    items.push({ kind: 'provider', providerId });
  }
  return items;
}

export interface UnifiedListRow {
  anchor: UnifiedAnchor;
  entry: UnifiedModelEntry;
  /** 收藏区行才有;模型行 / 最近行没有。 */
  favorite?: ModelFavoriteItem;
  /** 最近视图行才有(配置副本 + usedAt);其余行没有。 */
  recent?: RecentModelItem;
  /**
   * 收藏区里「在另一台电脑上运行」的收藏(远程 Agent):entry 来自那台电脑的目录,favorite 的
   * providerId 已还原成那台的真实 id。没有这个字段 = 本目录的行。
   */
  agentDeviceId?: string;
  /** 那台电脑的目录此刻读不到:行照常列出但不可选(entry 只是按收藏拼出的占位)。 */
  unavailable?: true;
  /** 收藏区里插件引擎模型的已解析信息;内置模型行没有。 */
  pluginEngine?: ResolvedPluginEngineFavorite;
}

function pluginEngineFavoriteStubEntry(resolved: ResolvedPluginEngineFavorite): UnifiedModelEntry {
  return {
    providerId: resolved.engine.providerId,
    modelId: resolved.row.id,
    displayName: resolved.row.name ?? resolved.row.id,
    candidates: ['claude-code'],
    recommended: 'claude-code',
    nativeAgent: null,
    capabilities: {},
  };
}

/** 收藏区里本目录之外的那一条:由调用方按那台电脑的目录解析(见 buildUnifiedListSections)。 */
export interface ForeignFavoriteRow {
  entry: UnifiedModelEntry;
  favorite: ModelFavoriteItem;
  agentDeviceId: string;
  unavailable?: true;
}

/**
 * 另一台电脑的目录还没读到时,按收藏条目拼一个只用来展示的行(名字 = 模型 id,引擎 = 收藏存的那个,
 * 没有任何能力):行不可选,目录到了自然换成真条目。
 */
export function unavailableFavoriteEntry(item: ModelFavoriteItem): UnifiedModelEntry {
  const agent = agentKindOfEngine(item.agent);
  return {
    providerId: item.providerId,
    modelId: item.modelId,
    displayName: displayNameOfStoredModelId(item.modelId),
    candidates: [agent],
    recommended: agent,
    nativeAgent: null,
    capabilities: {},
  };
}

export interface UnifiedListSection {
  key: string;
  kind: 'favorites' | 'recent' | 'recommended' | 'group';
  /**
   * 分组小节的口径 —— **按供应商,不按模型家族**(Chris 2026-08-13 实测裁决:供应商决定
   * 价格,同名模型跨来源混排会让用户没法选)。每个供应商各自成组,标题用
   * providerLabel,与模型设置页同一套名字(Chris 2026-08-16 裁决:废除「授权登录」
   * 合并组 —— 分组名必须直接回答"这是哪家的",不引入第二套口径)。
   */
  group?: { type: 'provider'; providerId: string };
  /**
   * 该小节属于「已隐藏」区:用户在设置里从选择器收起的供应商 / 模型。面板把它们排在
   * 常规小节之后、默认折叠,搜索时自动展开 —— 隐藏只是收起,不是不能选。
   */
  hidden?: true;
  rows: UnifiedListRow[];
}

function matchesQuery(entry: UnifiedModelEntry, q: string): boolean {
  if (!q) return true;
  return (
    entry.displayName.toLowerCase().includes(q) ||
    entry.modelId.toLowerCase().includes(q) ||
    (entry.description?.toLowerCase().includes(q) ?? false)
  );
}

/**
 * 面板「最近」区最多陈列几条(产品口径:最近使用的 5 个模型)。
 *
 * 刻意**不**从 recentModels store import:纯逻辑层只 import store 的**类型**
 * (`import type` 会被编译期抹掉),拖进一个带 React 的模块会破坏「零 IO、可脱离 jsdom 单测」
 * 的边界(见文件头三条边界)。
 */
export const UNIFIED_RECENT_MODELS_LIMIT = 5;

type EnginePreferenceResolver = (
  entry: UnifiedModelEntry,
  favorite?: ModelConfigCopy,
) => UnifiedEngine;

/**
 * 同引擎轨的「优先」：生效引擎就是当前引擎（目录默认 / 用户选过 / 无主场 pinned）。
 * 没注入解析器时回落原生底座，与 `sortEntriesForAgent` 同口径。
 */
function prefersEngineRail(
  entry: UnifiedModelEntry,
  railAgent: AgentKind,
  effectiveEngineOf?: EnginePreferenceResolver,
): boolean {
  if (effectiveEngineOf) return effectiveEngineOf(entry) === engineOfAgentKind(railAgent);
  return entry.nativeAgent === null || entry.nativeAgent === railAgent;
}

function clusterByProvider(
  entries: readonly UnifiedModelEntry[],
  providerOrder?: readonly string[],
): { providerId: string; items: UnifiedModelEntry[] }[] {
  const clusterOrder: string[] = [];
  const clusters = new Map<string, UnifiedModelEntry[]>();
  for (const entry of entries) {
    let cluster = clusters.get(entry.providerId);
    if (!cluster) {
      cluster = [];
      clusters.set(entry.providerId, cluster);
      clusterOrder.push(entry.providerId);
    }
    cluster.push(entry);
  }
  const byOrder =
    providerOrder === undefined ? clusterOrder : applyProviderOrderIds(clusterOrder, providerOrder);
  // 合并后的供应商排在普通供应商前面(「全部」里同一个模型会出现两次：先是交给路由的那一行，再是只用某一家的)。
  const ordered = [...byOrder.filter(isSourceRouteProviderId), ...byOrder.filter((id) => !isSourceRouteProviderId(id))];
  return ordered.map((providerId) => ({
    providerId,
    items: [...clusters.get(providerId)!].sort(
      (a, b) =>
        (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY),
    ),
  }));
}

/** 含优先行的供应商组先于纯兼容供应商组；组内优先行在前。两步都稳定。 */
function arrangeEngineRailClusters(
  clusters: { providerId: string; items: UnifiedModelEntry[] }[],
  railAgent: AgentKind,
  effectiveEngineOf?: EnginePreferenceResolver,
): { providerId: string; items: UnifiedModelEntry[] }[] {
  const preferred: { providerId: string; items: UnifiedModelEntry[] }[] = [];
  const guests: { providerId: string; items: UnifiedModelEntry[] }[] = [];
  for (const cluster of clusters) {
    const head: UnifiedModelEntry[] = [];
    const tail: UnifiedModelEntry[] = [];
    for (const item of cluster.items) {
      (prefersEngineRail(item, railAgent, effectiveEngineOf) ? head : tail).push(item);
    }
    const arranged = { providerId: cluster.providerId, items: [...head, ...tail] };
    (head.length > 0 ? preferred : guests).push(arranged);
  }
  return [...preferred, ...guests];
}

/**
 * 面板列表(常规视图):**收藏区** → **推荐区(仅会话)** → **按供应商分组**。
 * 最近**不**并入常规列表 —— 它是侧栏「最近」格单独的筛选视图(2026-09-16 实测裁决:
 * 与收藏上下叠放会产生视觉歧义)。
 *
 * 没有「默认」小节(Chris 2026-08-16 裁决:去掉默认小节,简单一点)—— 服务端的默认
 * 推荐改以**种子收藏**交付(见 modelFavorites.seedDefaultFavorite):gateway 用户的
 * 首个收藏即官方推荐,不想要就取消收藏,不再占一个常驻小节。
 *
 * 分组口径(Chris 2026-08-13 实测裁决):供应商决定价格,不能按模型家族归类把
 * 网关上的 Claude 和订阅登录的 Claude 揉进同一组。**每个供应商各自成组**,组标题由
 * 调用方按 providerLabel 渲染(Chris 2026-08-16 裁决:废除「授权登录」合并组,与
 * 模型设置页同一套名字)。
 *
 * 收藏条目**不**从供应商组里去重移除(规格 §1.2):收藏是配置副本,模型本体仍在原地 ——
 * 移除会让用户在「全部」视图里找不到那个模型。
 *
 * 排序不自己发明:**供应商簇内**按 `sortOrder` 升序(缺省排末尾、相等保持入参序),
 * 簇与组的先后 = 首个条目在入参清单里的位置(= unifiedModelEntries 的供应商迭代序);
 * 调用方传入 `providerOrder`(设置 → 模型供应商的拖动序)时组间改按该序,未收录的
 * 供应商按首见序追加 —— 与旧版分段选择器同一条「显示偏好」规则,只影响陈列,
 * 不影响来源解析与目录派生的 canonical 顺序。
 */
export function buildUnifiedListSections(args: {
  entries: readonly UnifiedModelEntry[];
  favorites: readonly ModelFavoriteItem[];
  /**
   * 最近使用的模型(store 的原样快照,已按 usedAt 倒序)。只服务 `rail.kind === 'recent'`
   * 的独立视图;常规视图(全部 / 供应商 / 同引擎)不陈列最近区(2026-09-16 实测裁决),
   * 因此与收藏、推荐之间的重叠在 UI 上不可见,无需去重。
   */
  recentModels?: readonly RecentModelItem[] | undefined;
  query: string;
  matchesQuery?: (entry: UnifiedModelEntry, query: string) => boolean;
  rail: UnifiedRailFilter;
  /**
   * 该行(或该条收藏)**生效引擎**的解析器 —— 同引擎视图用它做**排序优先级**
   * (默认 / 用户选过的本引擎在前,仅兼容的在后)以及收藏区过滤。缺省时按原生底座回落。
   * override / pinned / forceEngine 的合成结果由调用方注入,这里不 import store。
   */
  effectiveEngineOf?: (entry: UnifiedModelEntry, favorite?: ModelConfigCopy) => UnifiedEngine;
  /** 供应商组间显示顺序(设置页拖动序);缺省 = 入参首见序。 */
  providerOrder?: readonly string[];
  recommendation?: { agent: AgentKind; providerId: string | null; modelId: string };
  /**
   * 远程 Agent 浏览任务所在电脑的目录时:收藏里在其他电脑上运行的那几条交给调用方按那台的目录解析。
   * 返回 null = 本轮不显示(那台的目录里已经没有这个模型 / 不是这类收藏);**不删条目**。
   * 这些行只出现在 ★ / 全部视图,按本机供应商筛选的视图不列。
   */
  resolveForeignFavorite?: (item: ModelFavoriteItem) => ForeignFavoriteRow | null;
  /**
   * 收藏里属于插件引擎的条目由调用方按完整插件引擎目录(含已隐藏引擎)解析。
   * 返回 null = 当前不可用 / 模型不存在或不是插件引擎条目;**不删条目**。
   * 出现在 ★ / 全部视图，以及对应插件引擎的左侧栏格位里。
   */
  resolvePluginEngineFavorite?: (item: ModelFavoriteItem) => ResolvedPluginEngineFavorite | null;
  matchesPluginEngineFavorite?: (resolved: ResolvedPluginEngineFavorite, query: string) => boolean;
  /**
   * 只从模型分组里收起的供应商(同一供应商「运行于」另一台电脑时只列那台的一项)。收藏与最近仍按完整目录解析，
   * 不因收起而消失。
   */
  listHiddenProviderIds?: ReadonlySet<string>;
  /**
   * 收藏与最近的解析目录；缺省 = `entries`。`entries` 决定常规分组里列什么，这里决定
   * 「用户存下来的东西还能不能解析回一行」：被隐藏的模型不进常规分组，但它仍然可调用，
   * 存过的收藏和最近必须还在。调用方传入「常规清单 ∪ 被隐藏的模型」。
   */
  resolveEntries?: readonly UnifiedModelEntry[];
  /**
   * 已存收藏 / 最近记录的来源别名解析(如本机成员被并入供应商路由 `sroute:` 后，
   * 把旧记录里的真实成员映射到合并条目，避免已存收藏与最近消失)。
   */
  resolveStoredProviderAlias?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
}): UnifiedListSection[] {
  const { entries, favorites, effectiveEngineOf } = args;
  const q = args.query.trim().toLowerCase();
  const rail: UnifiedRailFilter = q ? { kind: 'all' } : args.rail;
  const matches = args.matchesQuery ?? matchesQuery;

  /**
   * 把一份「存下来的模型身份」解析回本轮目录里的一行(收藏与最近共用)。
   *
   * 旧 Magpie 归一化身份有歧义时不猜测；新记录使用已存在的独立路由身份。
   * 其它连接继续接受归一化行身份或引擎 wire id。
   * 解析不到 = 该模型当前不可路由(来源断开 / 目录下架)→ 调用方跳过,**不删条目**:
   * 连回来就该回来,静默删掉用户存过的东西是不可逆的。
   */
  const resolvePool = args.resolveEntries ?? entries;
  const resolveStoredEntry = (providerId: string, modelId: string) => {
    // 先看别名：存的成员已并进一条合并的供应商时，这条记录算作交给路由，落在合并后的那一行(成员自己那一行也在列表里，
    // 不先看别名就会悄悄变成「只用这一家」)。
    const alias = args.resolveStoredProviderAlias?.(providerId, modelId);
    const aliased = alias ? resolveStoredModelEntry(resolvePool, alias.providerId, alias.modelId) : null;
    return aliased ?? resolveStoredModelEntry(resolvePool, providerId, modelId);
  };

  const sections: UnifiedListSection[] = [];

  // ── 收藏区 ── 恒置顶,在任何 rail 视图下都显示;按供应商筛选时只留该来源的收藏。
  const favRows: UnifiedListRow[] = [];
  for (const item of favorites) {
    const pluginFavorite = args.resolvePluginEngineFavorite?.(item);
    if (pluginFavorite) {
      const matchesRail =
        rail.kind === 'all' ||
        rail.kind === 'favorites' ||
        (rail.kind === 'plugin-engine' &&
          pluginFavorite.engine.providerId === rail.providerId &&
          (pluginFavorite.engine.deviceId ?? null) === (rail.deviceId ?? null));
      if (!matchesRail) continue;
      if (q && args.matchesPluginEngineFavorite && !args.matchesPluginEngineFavorite(pluginFavorite, q)) {
        continue;
      }
      favRows.push({
        anchor: {
          kind: 'fav',
          uid: item.uid,
          providerId: pluginFavorite.engine.providerId,
          modelId: pluginFavorite.row.id,
        },
        entry: pluginEngineFavoriteStubEntry(pluginFavorite),
        favorite: item,
        pluginEngine: pluginFavorite,
      });
      continue;
    }
    if (rail.kind === 'plugin-engine') continue;
    const foreign = args.resolveForeignFavorite?.(item);
    if (foreign) {
      if (railProviderFilterId(rail) !== null) continue;
      if (
        rail.kind === 'engine' &&
        (effectiveEngineOf
          ? effectiveEngineOf(foreign.entry, foreign.favorite)
          : foreign.favorite.agent) !== engineOfAgentKind(rail.agent)
      )
        continue;
      if (!matches(foreign.entry, q)) continue;
      favRows.push({
        anchor: {
          kind: 'fav',
          uid: item.uid,
          providerId: foreign.favorite.providerId,
          modelId: foreign.entry.enginePreferenceId ? foreign.entry.modelId : foreign.favorite.modelId,
        },
        entry: foreign.entry,
        favorite: foreign.favorite,
        agentDeviceId: foreign.agentDeviceId,
        ...(foreign.unavailable ? { unavailable: true as const } : {}),
      });
      continue;
    }
    // 老收藏可能存的是某个引擎的 wire id(合并行之前的行身份就是 wire id):解析口径与最近视图
    // 共用 resolveStoredEntry（含旧 Magpie 身份的歧义保护）——
    // 否则升级后老收藏会整条消失。
    const entry = resolveStoredEntry(item.providerId, item.modelId);
    // 收藏指向的模型已不可路由(来源断开 / 目录下架)→ 本轮不显示;**不删条目**:
    // 连回来就该回来,静默删掉用户存过的配置是不可逆的。
    if (!entry) continue;
    const railProviderId = railProviderFilterId(rail);
    if (railProviderId !== null && entry.providerId !== railProviderId) continue;
    // 同引擎视图:收藏按**解析后的生效引擎**过滤。收藏是配置快照,不是模型本体 ——
    // 只列点下去仍停在当前引擎的副本。判据只有这一个,不再先按条目自存的 item.agent
    // 硬排除(2026-08-19 review P2):两者在「条目引擎掉出候选」时会分叉 ——
    //   · 存的引擎还在候选里:解析结果 == item.agent,两种判法等价;
    //   · 存的引擎掉出候选、解析回落到**当前引擎**:点它无损、画出来也是当前引擎,
    //     先比 item.agent 会把它错杀出「无损」视图;
    //   · 掉出候选、回落到**别家**:解析判据照样把它滤掉。
    // 没注入解析器的调用方(草稿 all 视图等不带 engine rail 的入口用不到;防御旧调用)
    // 才回退按 item.agent 比。
    if (rail.kind === 'engine') {
      const favoriteEngine = effectiveEngineOf ? effectiveEngineOf(entry, item) : item.agent;
      if (favoriteEngine !== engineOfAgentKind(rail.agent)) continue;
    }
    if (!matches(entry, q)) continue;
    favRows.push({
      anchor: {
        kind: 'fav',
        uid: item.uid,
        providerId: entry.providerId,
        modelId: entry.enginePreferenceId || entry.providerId !== item.providerId ? entry.modelId : item.modelId,
      },
      entry,
      favorite: item,
    });
  }
  // ★ 视图只陈列收藏:提前返回,不进最近 / 推荐 / 分组。
  if (rail.kind === 'favorites' || rail.kind === 'plugin-engine') {
    if (favRows.length > 0) {
      sections.push({ key: 'favorites', kind: 'favorites', rows: favRows });
    }
    return sections;
  }

  // ── 最近视图 ── **只服务侧栏的「最近」格**(2026-09-16 实测裁决:各供应商 / 全部视图
  // 不再陈列最近区 —— 它与收藏上下叠放会产生「这两区到底有什么不同」的视觉歧义)。
  // 因此这里不把最近并入常规列表,而是单独成页:白名单是 store 里最近的 UNIFIED_RECENT_MODELS_LIMIT
  // 条可路由模型;每行拿的是记录时的**配置副本**(模型 + 引擎 + 深度 + Fast),行身份就是
  // 这份副本(同一模型不同配置各占一行,锚点 key 即副本身份,见 recentModels 文件头)。
  if (rail.kind === 'recent') {
    const recentRows: UnifiedListRow[] = [];
    for (const item of args.recentModels ?? []) {
      if (recentRows.length >= UNIFIED_RECENT_MODELS_LIMIT) break;
      const entry = resolveStoredEntry(item.providerId, item.modelId);
      if (!entry) continue;
      if (!matches(entry, q)) continue;
      recentRows.push({
        anchor: {
          kind: 'recent',
          // 副本身份当锚点:同一模型的不同配置各占一行,选中态只能对着其中一行。
          key: modelConfigCopyIdentity(item),
          providerId: entry.providerId,
          modelId: entry.modelId,
        },
        entry,
        recent: item,
      });
    }
    if (recentRows.length > 0) {
      sections.push({ key: 'recent', kind: 'recent', rows: recentRows });
    }
    return sections;
  }

  // ── 收藏区 ── 常规视图(全部 / 供应商 / 同引擎)里恒置顶,按供应商筛选时只留该来源。
  if (favRows.length > 0) {
    sections.push({ key: 'favorites', kind: 'favorites', rows: favRows });
  }

  // ── 分组区 ──
  // 同引擎视图的准入只有一条:候选里有当前引擎。生效引擎是排序优先级,不是隐藏条件
  // (Chris 2026-08-23 纠正 08-19「不显示」裁决):默认 / 用户选过本引擎的在前,其余兼容
  // 行在后。不把兼容行转换成当前引擎 —— 点下去仍按其落点走,落点在别处就走跨引擎确认。
  const groupProviderId = railProviderFilterId(rail);
  const visible = entries.filter(
    (entry) =>
      matches(entry, q) &&
      !args.listHiddenProviderIds?.has(entry.providerId) &&
      (groupProviderId === null || entry.providerId === groupProviderId) &&
      (rail.kind !== 'engine' || entry.candidates.includes(rail.agent)),
  );
  const promoted = new Set<UnifiedModelEntry>();
  if (rail.kind === 'all' && args.recommendation) {
    const recommendation = args.recommendation;
    const current = visible.find((entry) =>
      entryMatchesModelId(entry, recommendation.modelId) &&
      (recommendation.providerId === null || entry.providerId === recommendation.providerId));
    const sameEngine = clusterByProvider(visible, args.providerOrder).flatMap((cluster) => cluster.items)
      .filter((entry) => entry !== current && entry.availability !== 'requires_payment' &&
        (effectiveEngineOf?.(entry) ?? resolveUnifiedRowConfig({ entry }).engine) === engineOfAgentKind(recommendation.agent));
    const recommended = [...(current ? [current] : []), ...sameEngine];
    if (recommended.length) {
      sections.push({ key: 'recommended', kind: 'recommended', rows: recommended.map((entry) => ({
        anchor: { kind: 'model', providerId: entry.providerId, modelId: entry.modelId }, entry,
      })) });
      recommended.forEach((entry) => promoted.add(entry));
    }
  }
  // Cluster only the remaining models: emptied providers produce no header or spacing.
  const clustered = clusterByProvider(visible.filter((entry) => !promoted.has(entry)), args.providerOrder);
  const arranged =
    rail.kind === 'engine'
      ? arrangeEngineRailClusters(clustered, rail.agent, effectiveEngineOf)
      : clustered;
  for (const cluster of arranged) {
    sections.push({
      key: `group:provider:${cluster.providerId}`,
      kind: 'group',
      group: { type: 'provider' as const, providerId: cluster.providerId },
      rows: cluster.items.map((entry) => ({
        anchor: { kind: 'model', providerId: entry.providerId, modelId: entry.modelId },
        entry,
      })),
    });
  }
  return sections;
}

// ── 选中行对齐 ──────────────────────────────────────────────────────────────

export interface SelectedRowAlignment {
  /** 对齐后的目标 scrollTop(已夹紧到 `[0, scrollHeight - clientHeight]`)。 */
  scrollTop: number;
  /** 行比可视区还高 —— 只能顶对齐,且**一次收工**(继续追居中会上下互相触发、来回振荡)。 */
  oversized: boolean;
}

/**
 * 打开面板 / 切视图时，把当前模型行中心定位到可视高度约 35% 处。
 * 收藏可以滚出顶部；面板展开过程按实际高度重算，用户手动滚动后由调用方停止对齐。
 *
 * 纯函数:对齐是「ResizeObserver 里改 scrollTop」这类最容易写出振荡的地方,必须能脱离
 * 浏览器直接测。坐标一律用**滚动内容坐标系**(行的位置 = `rowRect.top - listRect.top + scrollTop`)。
 */
export function computeSelectedRowScrollTop(args: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  /** 可视区顶部被覆盖层遮住的高度(badge 的滚动题头实底);无遮挡传 0。 */
  headerInset: number;
  /** 选中行相对**滚动内容**顶部的上 / 下沿。 */
  rowTop: number;
  rowBottom: number;
}): SelectedRowAlignment {
  const maxScrollTop = Math.max(0, args.scrollHeight - args.clientHeight);
  const clamp = (value: number): number => Math.round(Math.min(Math.max(0, value), maxScrollTop));
  // 题头带盖住的那一条不算可视高度:按它算居中,行会偏上一半题头高。
  const visibleHeight = Math.max(0, args.clientHeight - args.headerInset);
  if (args.rowBottom - args.rowTop >= visibleHeight) {
    return { scrollTop: clamp(args.rowTop - args.headerInset), oversized: true };
  }
  const rowCenter = (args.rowTop + args.rowBottom) / 2;
  return {
    scrollTop: clamp(rowCenter - args.headerInset - visibleHeight * 0.35),
    oversized: false,
  };
}

// ── 浮层定位 ────────────────────────────────────────────────────────────────

export interface FlyoutRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface FlyoutPlacement {
  left: number;
  top: number;
  side: 'left' | 'right';
}

/**
 * 行与浮层之间的缝隙。压到 4px 是**交互决定不是审美决定**:缝隙越宽,鼠标横穿它的时间
 * 越长,越容易在半路把浮层收掉(2026-08-13 实测)。宿主还会把这 4px 并进浮层包装的
 * padding 里,使缝隙本身也是可 hover 区域 —— 两手都做,视觉上仍是 4px 的呼吸。
 */
export const UNIFIED_FLYOUT_GAP = 4;

/**
 * 配置浮层的定位(规格 §1.3「跟随行垂直位置、面板内夹紧」)。
 *
 * 水平:默认贴在面板**左**外侧(设计稿形态);左边放不下才翻到右侧;两侧都放不下时
 * 取能露出更多的一侧并夹到视口内 —— 宁可压住面板边缘,也不能把浮层丢到屏幕外。
 * 垂直(设计稿 flyFinish 算法):顶端对齐锚点行(上抬 `rowOffset` 让标题与行大致齐平),
 * 但**钳制在面板纵向范围内** —— 浮层底不越过面板底(hover 底部行时自然变成与面板
 * 底对齐),浮层顶不高过面板顶;浮层比面板还高时顶对齐面板。视口安全区仍是最外层
 * 兜底(2026-08-13 实测:只按视口夹,底部行的浮层整体滑到面板下方)。
 *
 * 纯函数:定位是「滑杆一动面板就抖」这类问题的高发区,必须能脱离浏览器直接测。
 */
export function computeFlyoutPlacement(args: {
  anchor: FlyoutRect;
  panel: FlyoutRect;
  size: { width: number; height: number };
  viewport: { width: number; height: number };
  gap?: number;
  margin?: number;
  rowOffset?: number;
}): FlyoutPlacement {
  const gap = args.gap ?? UNIFIED_FLYOUT_GAP;
  const margin = args.margin ?? 8;
  const rowOffset = args.rowOffset ?? 12;
  const { anchor, panel, size, viewport } = args;

  const leftCandidate = panel.left - gap - size.width;
  const rightCandidate = panel.right + gap;
  let side: 'left' | 'right';
  if (leftCandidate >= margin) side = 'left';
  else if (rightCandidate + size.width <= viewport.width - margin) side = 'right';
  else side = leftCandidate >= viewport.width - (rightCandidate + size.width) ? 'left' : 'right';
  const rawLeft = side === 'left' ? leftCandidate : rightCandidate;
  const left = Math.min(
    Math.max(margin, rawLeft),
    Math.max(margin, viewport.width - size.width - margin),
  );
  // 窗口太窄、两侧都塞不下时上面的钳制会把浮层推到视口边:此时它可能与面板叠一部分,
  // 这是**有意的**取舍 —— 压住面板边缘还能用,飘到屏幕外就彻底不可用了(§1.3 视口夹紧)。

  // 设计稿:top = clamp(rowTop - rowOffset, min(panelTop, panelBottom - flyH), panelBottom - flyH)。
  const panelMaxTop = panel.bottom - size.height;
  let top = Math.min(anchor.top - rowOffset, panelMaxTop);
  top = Math.max(top, Math.min(panel.top, panelMaxTop));
  // 视口安全区兜底(面板本身贴近屏幕边缘时不让浮层出屏)。
  const viewportMaxTop = Math.max(margin, viewport.height - size.height - margin);
  top = Math.min(Math.max(margin, top), viewportMaxTop);
  return { left, top, side };
}

/**
 * 价格档($ 串)分档 —— 设计稿 v4 定稿的行内价格样式(F):每个付费行显示 $×1-3,
 * 折扣行在其上做亮段填充。
 *
 * 档位按**标准输出价**判(USD / Mtok;CNY 报价按 ~7 折算),折扣不改变模型的价格档 ——
 * 档表达「这个模型本身贵不贵」,省了多少由亮段比例与 ↓X% 表达。分界取自当前目录的
 * 真实价带:轻量模型(DeepSeek / Haiku / GPT mini 级,输出 ≤$3)一档,主力模型
 * (Sonnet / GPT 5.6 级,≤$15)二档,旗舰(Opus / Fable 级)三档。
 */
export function priceTierOf(outputPerMtok: number, currency: string): 1 | 2 | 3 {
  const usd = currency === 'CNY' ? outputPerMtok / 7 : outputPerMtok;
  if (usd <= 3) return 1;
  if (usd <= 15) return 2;
  return 3;
}

/** A colliding legacy bridge key stays stored but is never guessed onto a gateway route. */
export function enginePreferenceModelIds(entry: UnifiedModelEntry): string[] {
  return entry.enginePreferenceId
    ? [...new Set([entry.enginePreferenceId, ...(entry.legacyEnginePreferenceId ? [entry.legacyEnginePreferenceId] : [])])]
    : [entry.modelId];
}
