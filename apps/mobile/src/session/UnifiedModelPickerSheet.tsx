import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import { knownMobileDeviceName } from "@/device-link/deviceName";
import { EXPIRING_ROWS, sortExpiring } from '@cindy/maker-shared/mixed-balance';
import { quotaLevelFromRemaining } from '@cindy/maker-shared/quota-level';
import {
  computeWeightedQuotaPool,
  extractAccountQuotaState,
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  projectPoolPercentAt,
  summarizePoolExpiring,
} from '@cindy/maker-shared/quota-pool-math';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import { modelNeedsReselection } from './modelReselection';
import { mobileProviderAccountTitle } from "./mobileModelRowPresentation";
import { mobileCostMarks } from "./mobileModelRowPresentation";
import { formatQuotaResetCountdown } from "./sessionUsagePresentation";
import { useMobileModelQuotas } from "./useMobileModelQuotas";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { NATIVE_SHEET_DISMISS_FALLBACK_MS } from "./nativeModalPresentation";
import * as ExpoCrypto from "expo-crypto";
import {
  agentDeviceFavoriteSource,
  isModelGroupFavoriteProviderId,
  MODEL_GROUP_FAVORITE_PROVIDER_ID,
  MODEL_GROUP_FAVORITE_WIRE_AGENT,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  PLUGIN_ENGINE_FAVORITE_WIRE_AGENT,
  providerShareFavoriteWireKey,
} from "@cindy/device-link";
import { useTranslation } from "react-i18next";
import type { MobileProviderMarkProps } from "./MobileProviderMark";
import type { AgentKind } from "@cindy/model-providers/types";
import { isModelVisible } from "@cindy/model-providers/sections";
import { listedSourceFolds, resolveStoredModelEntry, sameRunLocationProvider, type ProviderView, type UnifiedModelEntry } from "@cindy/model-providers";
import type { MobileAgentCapabilities } from "./agentCapabilities";
import type { ModelPickerSheetProps } from "./ModelPickerSheet";
import {
  buildPluginEngineGroups,
  formatPluginEngineModelQuota,
  formatPluginEnginePickerQuota,
  isPluginEngineEffort,
  isPluginEngineFavoriteProviderId,
  getCachedPluginEngines,
  isPluginEngineProviderId,
  isPluginEngineSelectable,
  isPureHostRoutedPluginEngine,
  isSamePluginEngineChoice,
  matchesPluginEngineFavoriteQuery,
  matchingHostRoutedPluginHarnesses,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineChoiceKey,
  pluginEngineFilterId,
  pluginEngineHostRoutedProviderId,
  pluginEngineModelRows,
  resolveHostRoutedPluginHarnessModelId,
  resolveMobilePluginEngineFavorite,
  resolvePluginEngineEffort,
  type MobilePluginEngine,
  type MobilePluginEngineSelection,
  type PluginEngineEffort,
  type UnifiedMobilePluginEngineGroup,
  type UnifiedMobilePluginEngineRow,
} from "./pluginEngines";
export { buildPluginEngineGroups, type UnifiedMobilePluginEngineGroup, type UnifiedMobilePluginEngineRow };
import { buildMobileModelSections } from "./providerModelSections";
import { useMobileModelPreferences } from "./mobileModelPreferences";
import {
  addModelFavorite,
  matchesEntry,
  mobileUnifiedEntries,
  listedMobileEntries,
  modelKey,
  resolveMobileModelConfig,
  sameConfiguration,
  type MobileModelConfiguration,
  type MobileModelFavorite,
} from "./unifiedMobileModels";
import {
  useDraftModelMemoryVersion,
  type MobileModelMemoryAccessors,
} from "./draftModelMemory";
import {
  hydrateRemoteAgentModelMemory,
  remoteAgentModelMemoryFor,
  useRemoteAgentModelMemoryVersion,
} from "./remoteAgentModelMemory";
import { useSessionModelMirrorVersion } from "./sessionModelMirror";
import { UnifiedModelPickerView } from "./UnifiedModelPickerView";
import { budgetRowDisabled, presentPickerPrice } from "./modelPickerRows";
import { mobileCycleQuota, mobileWeeklyQuota } from "./mobileModelRowPresentation";
import { useMobileMixedBalances } from "./useMobileMixedBalances";
import { modelBrand, type ModelBrand } from "@cindy/model-providers/model-brand";
import { mobileAgentLabel } from "./sessionAgentSwitch";
import type { RemoteAgentCatalog } from "./remoteAgentCatalogs";
import { isProviderShareAgentDeviceId } from "./providerShareAgentDevice";
import {
  collectMobileProviderGroups,
  providerGroupEntryKey,
  type MobileProviderGroupEntry,
  type MobileProviderGroups,
} from "./remoteProviderGroups";
import { remoteFilterId } from "./remoteSourceFilters";
import {
  MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX,
  MODEL_GROUPS_FILTER_ID,
  isMobileSourceRouteProviderId,
  resolveMobileSourceRouteStoredIdentity,
  withMobileSourceRoutePluginEngines,
  withMobileSourceRouteProviders,
  type HostModelGroupsPayload,
} from "./sourceRouteProviders";

const NO_REMOTE_CATALOGS: readonly RemoteAgentCatalog[] = [];
/** 厂商那一层里的「全部」，以及一个来源里至少有几家厂商才分这一层(与 Desktop 相同)。 */
const BRAND_ALL = "all";
const MODEL_BRAND_TABS_FROM = 3;

/** 面板的范围是 `[账号, 被控电脑]`(见 useMobileModelQuotas)；写法不对时没有电脑可问，混合余额只用手头已有的数据。 */
function scopeDeviceId(scope: string): string {
  try {
    const device = (JSON.parse(scope) as unknown[])[1];
    return typeof device === "string" ? device : "";
  } catch {
    return "";
  }
}

function remoteParameterOverride(
  memory: MobileModelMemoryAccessors | undefined,
  entry: UnifiedModelEntry,
  agents: readonly AgentKind[],
  target?: { providerId: string; modelId: string },
): boolean {
  if (!memory) return false;
  return agents.some((agent) => {
    const capability = entry.capabilities[agent];
    if (!capability) return false;
    const providerId = target?.providerId ?? entry.providerId;
    const modelId = target?.modelId ?? capability.wireModelId;
    const effort = memory.getEffort(agent, providerId, modelId);
    const fast = memory.getFast(agent, providerId, modelId);
    return (
      (effort !== undefined &&
        (!!memory.clearEffort ||
          effort !== (capability.defaultEffort ?? capability.efforts[0] ?? ""))) ||
      (fast !== undefined && (!!memory.clearFast || fast))
    );
  });
}

function rememberRemoteParameters(
  memory: MobileModelMemoryAccessors | undefined,
  entry: UnifiedModelEntry,
  config: MobileModelConfiguration,
  agents: readonly AgentKind[],
  reset: boolean,
): void {
  if (!memory) return;
  if (reset) {
    for (const agent of agents) {
      const capability = entry.capabilities[agent];
      if (!capability) continue;
      memory.clearEffort?.(agent, entry.providerId, capability.wireModelId);
      memory.clearFast?.(agent, entry.providerId, capability.wireModelId);
    }
    return;
  }
  if (config.effort) {
    memory.setEffort(config.agent, entry.providerId, config.modelId, config.effort);
  }
  memory.setFast(config.agent, entry.providerId, config.modelId, config.fast);
}
const NO_PROVIDER_GROUPS: MobileProviderGroups = {
  hidden: new Set(),
  sizes: new Map(),
  memberOf: new Map(),
};

function createFavoriteUid(): string {
  const cryptoWithUuid = globalThis.crypto as Crypto | undefined;
  if (typeof cryptoWithUuid?.randomUUID === "function")
    return cryptoWithUuid.randomUUID();
  const expoWithUuid = ExpoCrypto as typeof ExpoCrypto & {
    randomUUID?: () => string;
  };
  if (typeof expoWithUuid.randomUUID === "function")
    return expoWithUuid.randomUUID();
  const bytes = ExpoCrypto.getRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 远程 Agent(已建任务):同账号其他电脑上开放了远程调用的供应商,接在被控电脑自己的供应商
 * 之后,每个供应商一段、标题带电脑名(与桌面模型面板同口径)。
 */
export interface UnifiedMobileRemoteOptions {
  catalogs: readonly RemoteAgentCatalog[];
  /** 当前选中态(下一条消息时 Agent 所在电脑)属于哪份目录;null = 被控电脑。 */
  selectedDeviceId: string | null;
  /**
   * 被控电脑的设备 id:按目录里的组摘要把组里其他电脑上的这个供应商收进组那一项,标题带台数
   * (provider-groups.md §10)。缺省 = 不收起。
   */
  hostDeviceId?: string;
  hostDeviceName?: string | null;
  /**
   * 已建任务:这个任务此刻归哪个组(null = 没归组)与 Agent 此刻在哪台、用哪个供应商(null = 被控电脑)。
   * 归组的任务在组那一项里显示为正在用的,在里面选模型 = 留在此刻运行的那台、只换模型。
   */
  providerGroup?: {
    bound: MobileProviderGroupEntry | null;
    running: { deviceId: string | null; providerId: string | null };
  };
}

/**
 * 每个入口都必须声明模型来源；remote 为 undefined 只表示此刻不可用（如旧版被控电脑）。
 * 手机端目前没有只限本机的入口；新增例外须同时改
 * docs/product-rules/model-selector-unified.md 与 modelPickerSourceGuard.test.ts。
 */
export type MobileModelPickerSource = { remote: UnifiedMobileRemoteOptions | undefined };

export type UnifiedMobilePickerOptions = UnifiedMobilePickerBaseOptions & MobileModelPickerSource;

export interface UnifiedMobileFallbackOption {
  title: string;
  subtitle?: string;
  selected: boolean;
  /** 返回 false = 没有应用(选择器留在原地)。 */
  onSelect(): Promise<boolean> | boolean | void;
}

export interface UnifiedMobilePickerBaseOptions {
  /** Request-owned edits, including favorites, never change persisted preferences. */
  preferenceScope?: 'request';
  /** 列表顶部固定首行回落项（如伙伴「跟随默认 · 现在是 X」、定时任务「跟随任务」、插件表单默认项）。 */
  fallbackOption?: UnifiedMobileFallbackOption;
  /** 面板顶部只读提醒（如新建草稿模型或来源已不可用，#14216）。 */
  warningNotice?: string | null;
  /** 面板底部只读目录设备名（如「来自 Mac Studio」）。 */
  catalogDeviceLabel?: string | null;
  /** Editing a selected row can update a draft without submitting the selection. */
  onConfigure?: UnifiedMobilePickerOptions['onSelect'];
  currentSelection?: Pick<
    ModelPickerSheetProps,
    | "agentKind"
    | "activeModelId"
    | "selectedProviderId"
    | "selectedEffort"
    | "selectedFastMode"
  >;
  scope: string;
  agents: readonly AgentKind[];
  loadCapabilities(agent: AgentKind): Promise<MobileAgentCapabilities>;
  /** source.deviceId = 这一行来自哪台电脑的目录(null / 缺省 = 被控电脑)。 */
  onSelect(
    configuration: MobileModelConfiguration,
    source?: { deviceId: string | null },
  ): Promise<boolean>;
  /**
   * 被控电脑上插件提供的执行引擎(Desktop docs/plans/acp-plugin-bridge.md)：「全部」里每个引擎
   * 一段，列在内置模型之前。只给能用插件引擎的入口传(被控电脑本机的普通任务 / 新任务)。
   */
  pluginEngines?: UnifiedMobilePluginEngineOptions;
  /**
   * 被控电脑上的模型组(model-groups.md §6.2)：「全部」最上方一段。只给能用模型组的入口传(伙伴模型设置)。
   */
  modelGroups?: UnifiedMobileModelGroupOptions;
}

export interface UnifiedMobileModelGroupRow {
  id: string;
  title: string;
  /** 来源数 · 选法 · 推理强度(行尾胶囊写了档位时不再写)。 */
  subtitle: string;
  selected: boolean;
  /** 该自定义路由是否已收藏（跨端同步）。 */
  favorited?: boolean;
  /** 路由默认档与它的显示名：没选中的行尾胶囊写它。 */
  effort?: string;
  effortLabel?: string;
  /** 有来源单独设了档时，菜单里「跟随路由」那一项的字(勾它 = 不给任务定档、各来源用自己的档)。 */
  followRouteLabel?: string;
}

/** 没选中的自定义路由行尾的强度胶囊：挑一档 = 选中这条路由，并只给这个任务定这一档。 */
export interface UnifiedMobileModelGroupRowEffort {
  efforts: readonly string[];
  /** 这一档管多大范围(「仅本次任务」/「仅当前任务」)，写在菜单标题上。 */
  hint?: string | null;
  /** effort 为 null = 选「跟随路由」。返回 false = 没有应用。 */
  onPick(id: string, effort: string | null): Promise<boolean> | boolean;
}

export interface UnifiedMobileModelGroupManagedMeta {
  routeName: string;
  isSourceRoute?: boolean;
}

/** 选中的自定义智能路由行尾快捷思考强度配置（与普通模型 / 插件引擎行尾强度胶囊同构，仅思考强度）。 */
export interface UnifiedMobileModelGroupQuickEffort {
  efforts: readonly string[];
  /** 菜单勾选的固定档；空字符串表示勾选 customOption。按钮始终使用 effortLabel。 */
  effort: string;
  effortLabel: string;
  recommendedEffort?: string;
  /** 混合分来源路由使用：勾选后清除任务级覆写、恢复各来源自定义设置。 */
  customOption?: { label: string; onSelect(): void };
  hint?: string | null;
  onChange(effort: string): void;
}

export interface UnifiedMobileModelGroupOptions {
  unsupported?: boolean;
  rows: readonly UnifiedMobileModelGroupRow[];
  /** 返回 false = 没有应用(选择器留在原地)。 */
  onSelect(id: string): Promise<boolean> | boolean;
  /** 任务中间由智能路由持续托管时的元信息与一键解除回调(保留当前模型)。 */
  managedMeta?: UnifiedMobileModelGroupManagedMeta | null;
  onDetach?: () => Promise<boolean> | boolean;
  /** 当前选中的自定义智能路由行的思考强度快捷调节配置（仅思考强度，不污染模型全局偏好）。 */
  quickEffort?: UnifiedMobileModelGroupQuickEffort | null;
  /** 没选中的自定义路由行尾也画强度胶囊(新任务与进行中的任务)；缺省时这些行只在说明里写路由默认档。 */
  rowEffort?: UnifiedMobileModelGroupRowEffort | null;
  /** 被控电脑的供应商合并路由载荷(合成面板里的虚拟供应商条目并隐藏成员)。 */
  sourceRoutesPayload?: HostModelGroupsPayload | null;
  /** 当前绑定的路由 id(用于高亮已合并的供应商条目)。 */
  activeRouteId?: string | null;
  /** 用户在某个供应商自己那一项里选了具体成员（「只用这一家」）：不把该成员隐式吸回 sroute: 合并路由。 */
  memberPinned?: boolean;
  /** 进行中任务处于待切换的合并供应商/合并插件引擎路由（isSourceRoute && pendingSwitch）时的投影。 */
  pendingSourceRoute?: { routeId: string; deferredEffort?: string | null; deferredFastMode?: boolean | 'ultrafast' } | null;
  /** 进行中任务点击已合并供应商里的模型行时触发，走路由挑源并绑定托管；显式调档时带 taskEffort: true。 */
  onPickMerged?: (
    routeId: string,
    config: MobileModelConfiguration,
    options?: { taskEffort?: true; speedOnly?: true },
  ) => Promise<boolean> | boolean;
  /** 草稿/设置点击已合并供应商或普通模型行时，同步附加或清除展开路由 id。 */
  onAttach?: (routeId: string | null) => void;
}

export interface UnifiedMobilePluginEngineOptions {
  engines: readonly MobilePluginEngine[];
  /** 当前选中的引擎与模型(新任务的选择、插件引擎任务自己的引擎、或待切到的引擎)；null = 选的是内置模型。 */
  active: MobilePluginEngineSelection | null;
  /** 返回 false = 没有应用(选择器留在原地)。 */
  onSelect(selection: MobilePluginEngineSelection): Promise<boolean> | boolean;
  /** 仅调整当前已选中引擎的思考深度时使用（不关闭选择器）；缺省回落到 onSelect。 */
  onConfigure?(selection: MobilePluginEngineSelection): Promise<boolean> | boolean;
  /** 选择器打开时调用：读一次列表，请插件重新上报模型。 */
  onOpen?(): void;
}

export interface UnifiedMobileRow {
  key: string;
  entry: UnifiedModelEntry;
  config: MobileModelConfiguration;
  favorite?: MobileModelFavorite;
  selected: boolean;
  disabled: boolean;
  subtitle: string;
  sourceUnavailableReason?: string;
  costMarks: string | null;
  effortLabel: string;
  quotaLabel: string | null;
  providerMark: MobileProviderMarkProps;
  /**
   * 混着几个来源的分组(收藏、推荐、搜索结果)里，这一行写的来源名。缺省用 `providerMark.name`；
   * 合并路由的全名太长(「Anthropic · 智能路由（2 个来源）」)，这里给短的「Anthropic · 智能路由」。
   */
  originLabel?: string;
  /** 这一行来自哪台其他电脑的目录(图标带远程标记);缺省 = 被控电脑自己的。 */
  remoteDevice?: { deviceId: string; name: string };
}
/** 一行行尾能就地调的档位：推理强度(空 = 不能调)、速度(空 = 这个模型或入口不支持调速)。 */
export interface UnifiedMobileQuickOptions {
  efforts: readonly string[];
  speeds: readonly ("standard" | "fast" | "ultrafast")[];
}
export interface UnifiedMobileQuota {
  remaining?: number;
  /** Optional upper-layer cycle remaining % when 5h throttles below weekly (single account or all-blocked pool). */
  cycleRemaining?: number;
  label: string;
  summary?: string;
  /** 非供应商分组标题(如「推荐」「收藏」)展示单一来源额度时标明来源名。 */
  sourceName?: string;
  resetSoon?: boolean;
  reset?: { remaining: number; time: string; level: 'normal' | 'warn' | 'crit' };
  resetParts?: string[];
  resetDescription?: string;
  members?: { remaining?: number; cycleRemaining?: number; label: string }[];
  /**
   * 混合余额(一条路由，或被控电脑上一个有几个账号的供应商；mobileMixedBalance.ts)：`remaining` 是它一共剩多少，
   * 不写重置时间，成员与可以尽情用的额度逐行写在 `label` 里。`expiringLeft`：有额度可以尽情用时，外面那个小饼图画的百分比。
   */
  mixed?: { expiringLeft?: number; cycleRemaining?: number };
}
export type UnifiedMobileFavoriteItem =
  | { kind: "model"; row: UnifiedMobileRow }
  | { kind: "pluginEngine"; row: UnifiedMobilePluginEngineRow }
  | { kind: "modelGroup"; row: UnifiedMobileModelGroupRow };

export interface UnifiedMobileGroup {
  key: string;
  title: string;
  rows: UnifiedMobileRow[];
  /** 收藏区混排内置模型与插件引擎收藏时保留原始添加顺序。 */
  items?: UnifiedMobileFavoriteItem[];
  quota?: UnifiedMobileQuota;
}
/**
 * 页签上的一格。图标与 Desktop PickerSubTabs 同一套：「全部」是格子，收藏是星，自定义路由是星光；
 * 厂商用 App 里的品牌标(没有品牌图形的按名字画首字)，合并路由用来源的品牌标加路由角标。
 * 手机没有悬停提示，所以每一格都图标加名字。
 */
export interface UnifiedMobileSubTab {
  key: string;
  label: string;
  symbol?: "all" | "favorites" | "routes";
  providerMark?: MobileProviderMarkProps;
  pluginEngineMark?: { name: string; iconDataUrl?: string; routed?: boolean };
}
export interface UnifiedMobilePickerViewProps {
  visible: boolean;
  onClose(): void;
  onClosed?(): void;
  onBack?: () => void;
  title: string;
  testID: string;
  query: string;
  /** True while `useDeferredValue(query)` has not yet caught up with the immediate input `query`. */
  queryPending?: boolean;
  onQuery(value: string): void;
  filter: string;
  onFilter(value: string): void;
  filters: {
    id: string;
    label: string;
    providerMark?: MobileProviderMarkProps;
    pluginEngineMark?: { name: string; iconDataUrl?: string; routed?: boolean };
    quota?: UnifiedMobileQuota;
    sourceUnavailableReason?: string;
    /** 来源栏里的「智能路由」那一格：自己排的路由和各个合并后的供应商都收在它的页签里。 */
    routeBlock?: true;
    /**
     * 另一台电脑上的供应商:来源栏里每台电脑单独一段(段首 = 电脑名,选中那一格上写 providerLabel),
     * 图标带远程标记;label 是带电脑名的完整说法,读屏时念它。
     */
    remote?: { deviceId: string; deviceName: string; providerLabel: string };
  }[];
  groups: UnifiedMobileGroup[];
  otherModels?: {
    count: number;
    expanded: boolean;
    groups: UnifiedMobileGroup[];
    onToggle(): void;
  };
  /** 模型组(列在插件引擎与 groups 之前)；搜索时只列命中的。 */
  modelGroups?: {
    title?: string;
    unsupportedNotice?: string;
    rows: readonly UnifiedMobileModelGroupRow[];
    onSelect(id: string): void;
    onToggleFavorite?: (id: string) => void;
    managedMeta?: UnifiedMobileModelGroupManagedMeta;
    onDetach?: () => void;
    quickEffort?: UnifiedMobileModelGroupQuickEffort | null;
    /** 没选中的路由行尾的强度胶囊：挑一档 = 选中这条路由并定这一档，面板不收。 */
    rowEffort?: { efforts: readonly string[]; hint?: string | null; onPick(id: string, effort: string | null): void };
  };
  /** 顶部固定首行回落项（如跟随默认 / 跟随任务）。 */
  fallbackOption?: {
    title: string;
    subtitle?: string;
    selected: boolean;
    onSelect(): void;
  };
  /** 顶部只读提醒（如新建草稿模型不可用）。 */
  warningNotice?: string | null;
  /** 底部只读目录设备名。 */
  catalogDeviceLabel?: string | null;
  /** 插件引擎分组(列在内置模型之前)；effort 只改思考深度、不关闭选择器；onOptions 打开配置/收藏详情页。 */
  pluginEngines?: {
    groups: UnifiedMobilePluginEngineGroup[];
    onSelect(row: UnifiedMobilePluginEngineRow, effort?: PluginEngineEffort): void;
    onOptions?(row: UnifiedMobilePluginEngineRow): void;
    /**
     * 行尾的强度按钮(插件引擎的模型只有强度)：就地改这一行的思考深度，不选中它、不收面板。正在用的那一行直接生效，
     * 其它行的档位留到选中它时一起带上。
     */
    onQuickEffort?(row: UnifiedMobilePluginEngineRow, effort: PluginEngineEffort): void;
  };
  /**
   * 列表顶上按厂商分的一层(一个来源里有三家以上厂商的模型时才有)：「全部」，或某一家。只是显示上的归类，不参与选路。
   */
  subTabs?: {
    label: string;
    tabs: readonly UnifiedMobileSubTab[];
    active: string;
    onSelect(key: string): void;
  };
  /**
   * 行尾的强度按钮(2026-12-01 用户裁决：Desktop 的行尾强度标手机也要有)：能调的行把行尾的「引擎 · 档位 · 速度」做成按钮，
   * 点开系统菜单就地调推理强度和速度，不选中这一行、不收面板。`optionsOf` 返回 null 的行仍是说明文字。
   */
  rowQuick?: {
    optionsOf(row: UnifiedMobileRow): UnifiedMobileQuickOptions | null;
    onChange(row: UnifiedMobileRow, config: MobileModelConfiguration): void;
  };
  busy: boolean;
  error: string | null;
  loading: boolean;
  emptyHint: string;
  onSelect(row: UnifiedMobileRow): void;
  onOptions(row: UnifiedMobileRow): void;
  options?: {
    row: UnifiedMobileRow;
    agents: AgentKind[];
    /** 与该模型协议兼容的宿主路由插件执行引擎（#15263）。 */
    hostRoutedHarnesses?: {
      key: string;
      name: string;
      iconDataUrl?: string;
      selected: boolean;
      onSelect(): void;
    }[];
    fastCapable: boolean;
    onChange(config: MobileModelConfiguration): void;
    favoritesDisabled: boolean;
    isFavorite?: boolean;
    canReset?: boolean;
    configurationSummary?: string;
    notice?: string | null;
    editingFavorite?: boolean;
    onEditFavorite?(): void;
    onCancelEdit?(): void;
    onSaveEdit?(): void;
    onFavorite(): void;
    onReset(): void;
    context: string;
    price: string | null;
  };
  pluginEngineOptions?: {
    row: UnifiedMobilePluginEngineRow;
    context: string;
    effort: PluginEngineEffort | null;
    efforts: PluginEngineEffort[];
    onChangeEffort(effort: PluginEngineEffort): void;
    favoritesDisabled: boolean;
    isFavorite: boolean;
    configurationSummary: string;
    notice?: string | null;
    editingFavorite: boolean;
    onEditFavorite?: () => void;
    onCancelEdit?: () => void;
    onSaveEdit?: () => void;
    onFavorite(): void;
  };
}
const ALL_AGENTS: readonly AgentKind[] = ["claude-code", "codex", "pi"];
const PLUGIN_ENGINE_MOBILE_WIRE_AGENT: AgentKind =
  PLUGIN_ENGINE_FAVORITE_WIRE_AGENT === "cc" ? "claude-code" : PLUGIN_ENGINE_FAVORITE_WIRE_AGENT;
const MODEL_GROUP_MOBILE_WIRE_AGENT: AgentKind =
  MODEL_GROUP_FAVORITE_WIRE_AGENT === "cc" ? "claude-code" : MODEL_GROUP_FAVORITE_WIRE_AGENT;
const CLOSED_UNMOUNT_FALLBACK_MS = NATIVE_SHEET_DISMISS_FALLBACK_MS + 100;
const EMPTY_GROUPS: UnifiedMobileGroup[] = [];
const EMPTY_PLUGIN_ENGINE_LIST: readonly MobilePluginEngine[] = [];

export function UnifiedModelPickerSheet(
  p: ModelPickerSheetProps & { unified: UnifiedMobilePickerOptions },
) {
  // Unmount the heavy picker body (store/quota hooks, catalog row derivation, and native Form tree)
  // while hidden, keeping it alive only across the exit animation or an in-flight save transaction.
  const [mounted, setMounted] = useState(p.visible);
  if (p.visible && !mounted) setMounted(true);
  const visibleRef = useRef(p.visible);
  visibleRef.current = p.visible;
  const onClosedRef = useRef(p.onClosed);
  onClosedRef.current = p.onClosed;
  const lockRef = useRef(false);
  const unmountWhenIdleRef = useRef(false);
  if (p.visible) unmountWhenIdleRef.current = false;

  useEffect(() => {
    if (p.visible || !mounted) return;
    const timer = setTimeout(() => {
      if (visibleRef.current) return;
      if (lockRef.current) {
        unmountWhenIdleRef.current = true;
      } else {
        setMounted(false);
      }
    }, CLOSED_UNMOUNT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [p.visible, mounted]);

  const handleClosed = useCallback(() => {
    if (!visibleRef.current) {
      if (lockRef.current) {
        unmountWhenIdleRef.current = true;
      } else {
        setMounted(false);
      }
    }
    onClosedRef.current?.();
  }, []);

  const handleIdle = useCallback(() => {
    if (unmountWhenIdleRef.current && !visibleRef.current && !lockRef.current) {
      unmountWhenIdleRef.current = false;
      setMounted(false);
    }
  }, []);

  if (!p.visible && !mounted) return null;
  return (
    <UnifiedModelPickerSheetBody
      {...p}
      onClosed={handleClosed}
      lockRef={lockRef}
      onIdle={handleIdle}
    />
  );
}

function UnifiedModelPickerSheetBody(
  p: ModelPickerSheetProps & {
    unified: UnifiedMobilePickerOptions;
    lockRef: MutableRefObject<boolean>;
    onIdle(): void;
  },
) {
  const { t, i18n } = useTranslation();
  const { quotas, pluginEngineQuotas, now, quotaOf, balancePoolOf, poolsReady } = useMobileModelQuotas(
    p.unified.scope,
    p.visible,
    p.providers,
    p.unified.remote?.catalogs ?? NO_REMOTE_CATALOGS,
    p.subscriptionTaskId,
    p.unified.pluginEngines?.engines,
  );
  const prefs = useMobileModelPreferences(p.unified.scope, p.visible, p.unified.preferenceScope === 'request');
  const rememberRemote = p.unified.preferenceScope !== 'request';
  const draftMemoryVersion = useDraftModelMemoryVersion();
  const sessionMirrorVersion = useSessionModelMirrorVersion();
  const remoteMemoryVersion = useRemoteAgentModelMemoryVersion();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [filter, setFilter] = useState("all");
  const [otherExpanded, setOtherExpanded] = useState<boolean | null>(null);
  const [target, setTarget] = useState<{
    providerId: string;
    modelId: string;
    uid?: string;
    config?: MobileModelConfiguration;
    /** 另一台电脑目录里的行;缺省 = 被控电脑的。 */
    deviceId?: string;
  } | null>(null);
  // 另一台电脑的 effort / Fast 按那台电脑单独记在手机上。引擎调整没有独立记忆,
  // 仍然只在这次打开期间跟着该行。
  const [remoteConfigs, setRemoteConfigs] = useState<
    ReadonlyMap<string, MobileModelConfiguration>
  >(new Map());
  // 本次打开期间各来源内选中的二级页签(厂商 / 收藏)；打开时按当前选中模型自动定位(2026-12-02 用户裁决)。
  const [subPicks, setSubPicks] = useState<Readonly<Record<string, string>>>({});
  // 用户这次打开后自己点过来源或二级页签：之后不再自动把列表挪到当前选中模型所在栏。
  const filterTouched = useRef(false);
  const subTouched = useRef(false);
  const [favoriteEdit, setFavoriteEdit] = useState<{
    original: MobileModelFavorite;
    config: MobileModelConfiguration;
  } | null>(null);
  const [pluginTarget, setPluginTarget] = useState<{
    providerId: string;
    deviceId?: string;
    modelId: string;
    uid?: string;
    effort?: PluginEngineEffort | null;
  } | null>(null);
  // 未选中的插件引擎模型在详情页调整思考深度后，在本次选择器打开期间保留，返回列表与点击选择继续生效。
  const [pluginEfforts, setPluginEfforts] = useState<
    ReadonlyMap<string, PluginEngineEffort>
  >(new Map());
  const [pluginFavoriteEdit, setPluginFavoriteEdit] = useState<{
    original: MobileModelFavorite;
    effort: PluginEngineEffort | null;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [caps, setCaps] = useState<
    Partial<Record<AgentKind, MobileAgentCapabilities>>
  >({});
  const [busy, setBusy] = useState(false);
  const lock = p.lockRef;
  const opening = useRef(0);
  const [error, setError] = useState<string | null>(null);
  // 草稿或进行中任务选着自定义智能路由（非合并供应商路由）时，只有该自定义路由行打勾，底下具体模型与插件引擎不再同时高亮（对齐桌面，2026-12-02 用户裁决）。
  const customModelGroupManaged = !!p.unified.modelGroups?.managedMeta && !p.unified.modelGroups.managedMeta.isSourceRoute;
  const modelGroupActive = customModelGroupManaged
    || (!!p.unified.modelGroups?.rows.some((row) => row.selected) && !p.unified.modelGroups?.managedMeta);
  // 选择器打开：读一次插件引擎列表，并请那台电脑的插件重新上报模型(不轮询；每次打开同 scope 最多触发一次)。
  const pluginEngineOptions = p.unified.pluginEngines
    ? (modelGroupActive ? { ...p.unified.pluginEngines, active: null } : p.unified.pluginEngines)
    : undefined;
  const onPluginEnginesOpen = pluginEngineOptions?.onOpen;
  const onPluginEnginesOpenRef = useRef(onPluginEnginesOpen);
  onPluginEnginesOpenRef.current = onPluginEnginesOpen;
  const pluginEnginesOpenedScopeRef = useRef<string | null>(null);
  const hasOnPluginEnginesOpen = !!onPluginEnginesOpen;
  useEffect(() => {
    if (!p.visible) {
      pluginEnginesOpenedScopeRef.current = null;
      return;
    }
    if (!hasOnPluginEnginesOpen || pluginEnginesOpenedScopeRef.current === p.unified.scope) return;
    pluginEnginesOpenedScopeRef.current = p.unified.scope;
    onPluginEnginesOpenRef.current?.();
  }, [p.visible, p.unified.scope, hasOnPluginEnginesOpen]);
  const agentsKey = p.unified.agents.join(",");
  const loadCapabilitiesRef = useRef(p.unified.loadCapabilities);
  loadCapabilitiesRef.current = p.unified.loadCapabilities;
  const loadedCapabilityAgentsRef = useRef<Set<AgentKind>>(new Set());
  useEffect(() => {
    if (!p.visible) return;
    if (rememberRemote) void hydrateRemoteAgentModelMemory();
    opening.current += 1;
    loadedCapabilityAgentsRef.current.clear();
    setQuery("");
    setFilter("all");
    setOtherExpanded(null);
    setSubPicks({});
    filterTouched.current = false;
    subTouched.current = false;
    setTarget(null);
    setPluginTarget(null);
    setPluginEfforts(new Map());
    setRemoteConfigs(new Map());
    setFavoriteEdit(null);
    setPluginFavoriteEdit(null);
    setNotice(null);
    setError(null);
    setCaps({ [p.agentKind]: p.capabilities });
    return () => {
      opening.current += 1;
    };
  }, [p.visible, p.unified.scope, rememberRemote]);
  useEffect(() => {
    if (!p.visible) return;
    const openGen = opening.current;
    const pendingAgents = p.unified.agents.filter(
      (agent) => !loadedCapabilityAgentsRef.current.has(agent),
    );
    if (!pendingAgents.length) return;
    for (const agent of pendingAgents) {
      loadedCapabilityAgentsRef.current.add(agent);
      void loadCapabilitiesRef
        .current(agent)
        .then((value) => {
          if (opening.current === openGen)
            setCaps((current) => ({ ...current, [agent]: value }));
        })
        .catch(() => {
          if (opening.current === openGen)
            loadedCapabilityAgentsRef.current.delete(agent);
          /* The catalog remains visible; selecting retries the authoritative read. */
        });
    }
  }, [p.visible, p.unified.scope, rememberRemote, agentsKey]);
  const remoteCatalogs = p.unified.remote?.catalogs ?? NO_REMOTE_CATALOGS;
  /** 选中态属于哪台其他电脑的目录;null = 被控电脑自己的(含没有远程 Agent 的情况)。 */
  const selectedDeviceId = p.unified.remote?.selectedDeviceId ?? null;
  const modelGroupOptions = p.unified.modelGroups;
  const remoteProvidersByDevice = useMemo(() => {
    const map = new Map<string, readonly ProviderView[]>();
    for (const catalog of remoteCatalogs) map.set(catalog.deviceId, catalog.providers);
    return map;
  }, [remoteCatalogs]);
  // 合并后的条目叫「Anthropic · 智能路由（2 个来源）」；「智能路由」那一格的页签上只写「Anthropic」，这里记下各自的短名。
  const sourceRouteShortNames = useMemo(() => new Map<string, string>(), [modelGroupOptions?.sourceRoutesPayload, t]);
  const sourceRouteTitle = (name: string, count: number) => {
    const title = t("models.modelGroups.sourceRouteTitle", {
      name,
      count,
      defaultValue: `${name} (${count})`,
    });
    sourceRouteShortNames.set(title, name);
    return title;
  };
  const sourceRoutes = useMemo(
    () =>
      withMobileSourceRouteProviders(
        p.providers,
        modelGroupOptions?.sourceRoutesPayload,
        remoteProvidersByDevice,
        sourceRouteTitle,
      ),
    [
      p.providers,
      modelGroupOptions?.sourceRoutesPayload,
      remoteProvidersByDevice,
      t,
    ],
  );
  const sourceRoutePluginEngines = useMemo(
    () =>
      withMobileSourceRoutePluginEngines(
        pluginEngineOptions?.engines ?? [],
        modelGroupOptions?.sourceRoutesPayload,
        sourceRouteTitle,
      ),
    [pluginEngineOptions?.engines, modelGroupOptions?.sourceRoutesPayload, t],
  );
  const pendingExpandedSourceRoute = useMemo(() => {
    const routeId = modelGroupOptions?.pendingSourceRoute?.routeId;
    if (!routeId) return null;
    return modelGroupOptions?.sourceRoutesPayload?.expandedRoutes.find((item) => item.id === routeId) ?? null;
  }, [modelGroupOptions?.pendingSourceRoute?.routeId, modelGroupOptions?.sourceRoutesPayload?.expandedRoutes]);
  const pendingMergedVirtualProviderId = pendingExpandedSourceRoute
    ? `${MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX}${pendingExpandedSourceRoute.parent.id}`
    : null;
  const pendingMergedVirtualModelId = pendingExpandedSourceRoute
    ? (pendingExpandedSourceRoute.parent.model ?? pendingExpandedSourceRoute.id)
    : null;
  const pendingMergedPluginActive: MobilePluginEngineSelection | null =
    pendingMergedVirtualProviderId &&
    pendingMergedVirtualModelId &&
    sourceRoutePluginEngines.engines.some((engine) => !engine.deviceId && engine.providerId === pendingMergedVirtualProviderId)
      ? {
          providerId: pendingMergedVirtualProviderId,
          modelId: pendingMergedVirtualModelId,
          ...(isPluginEngineEffort(modelGroupOptions?.pendingSourceRoute?.deferredEffort)
            ? { effort: modelGroupOptions!.pendingSourceRoute!.deferredEffort! }
            : {}),
        }
      : null;
  const pendingMergedSource =
    !pendingMergedPluginActive &&
    pendingMergedVirtualProviderId &&
    pendingMergedVirtualModelId &&
    sourceRoutes.providers.some((provider) => provider.id === pendingMergedVirtualProviderId)
      ? {
          providerId: pendingMergedVirtualProviderId,
          modelId: pendingMergedVirtualModelId,
          effort: modelGroupOptions?.pendingSourceRoute?.deferredEffort ?? null,
          fast: modelGroupOptions?.pendingSourceRoute?.deferredFastMode ?? false,
        }
      : null;
  const memberPinned = modelGroupOptions?.memberPinned === true && !modelGroupOptions?.activeRouteId;
  const shownMergedPluginEngineId = pendingMergedPluginActive
    ? pendingMergedPluginActive.providerId
    : pendingMergedSource || memberPinned
      ? null
      : pluginEngineOptions?.active
        ? sourceRoutePluginEngines.shownAs(
            pluginEngineOptions.active.providerId,
            modelGroupOptions?.activeRouteId,
            pluginEngineOptions.active.deviceId ?? null,
          )
        : null;
  const effectivePluginEngineOptions = useMemo(() => {
    if (!pluginEngineOptions) return undefined;
    let active = pendingMergedPluginActive
      ? pendingMergedPluginActive
      : pendingMergedSource
        ? null
        : pluginEngineOptions.active;
    if (!pendingMergedPluginActive && active && shownMergedPluginEngineId) {
      const mapped = sourceRoutePluginEngines.mergedOf(
        active.providerId,
        active.modelId,
        active.deviceId ?? null,
      );
      active = {
        ...active,
        providerId: shownMergedPluginEngineId,
        deviceId: undefined,
        ...(mapped?.providerId === shownMergedPluginEngineId ? { modelId: mapped.modelId } : {}),
      };
    }
    return {
      ...pluginEngineOptions,
      engines: sourceRoutePluginEngines.engines,
      active,
    };
  }, [pluginEngineOptions, sourceRoutePluginEngines, shownMergedPluginEngineId, pendingMergedPluginActive, pendingMergedSource]);
  // 选中的是插件引擎、自定义路由或首行回落项时，内置模型行都不显示选中态(也不列「推荐」)。
  const fallbackSelected = !!p.unified.fallbackOption?.selected;
  const pluginEngineActive = !!effectivePluginEngineOptions?.active;
  const otherChoiceActive = pluginEngineActive || modelGroupActive || fallbackSelected;
  const displayProviders = sourceRoutes.providers;
  const displayProviderById = useMemo(
    () => new Map(displayProviders.map((item) => [item.id, item])),
    [displayProviders],
  );
  const rawProviderById = useMemo(
    () => new Map(p.providers.map((item) => [item.id, item])),
    [p.providers],
  );
  const remoteCatalogById = useMemo(
    () => new Map(remoteCatalogs.map((item) => [item.deviceId, item])),
    [remoteCatalogs],
  );
  const localConnectedProviderIds = useMemo(
    () => p.providers
      .filter((provider) => provider.connected !== false && provider.suspended !== true && provider.removed !== true)
      .map((provider) => provider.id),
    [p.providers],
  );
  // 混合余额：路由和被控电脑上几个账号的供应商写它一共剩多少(成员的平均)，与 Desktop 同一套算法。
  const mixedMemberName = (deviceId: string | null, providerId: string) => {
    // 路由里的插件引擎写它的名字(「Antigravity」)，不写内部的来源编号。
    if (isPluginEngineProviderId(providerId)) {
      const engine = pluginEngineOptions?.engines.find((item) => item.providerId === providerId && (item.deviceId ?? null) === deviceId)
        ?? getCachedPluginEngines(deviceId ?? scopeDeviceId(p.unified.scope)).find((item) => item.providerId === providerId);
      if (engine) return engine.name;
    }
    if (!deviceId) return rawProviderById.get(providerId)?.name ?? providerId;
    const catalog = remoteCatalogById.get(deviceId);
    const provider = catalog?.providers.find((item) => item.id === providerId)?.name ?? providerId;
    return catalog ? t("models.unified.remoteProvider", { provider, device: catalog.name }) : provider;
  };
  const mixedBalances = useMobileMixedBalances({
    deviceId: scopeDeviceId(p.unified.scope),
    visible: p.visible,
    payload: modelGroupOptions?.sourceRoutesPayload,
    localProviderIds: localConnectedProviderIds,
    poolsReady,
    poolOf: balancePoolOf,
    memberName: mixedMemberName,
    candidateName: (candidate) => `${candidate.model} · ${mixedMemberName(candidate.agentDeviceId ?? null, candidate.providerId)}`,
    accountName: (index) => t("models.unified.accountFallback", { index }),
  });
  // 按 (deviceId, providerId) 缓存 poolQuota / sourceQuota，消除单次 render 重复算 2–3 次及搜索/切页签期间重复算。
  const poolQuotaCache = useMemo(
    () => new Map<string, UnifiedMobileQuota | undefined>(),
    [mixedBalances, quotas, quotaOf, now, sourceRoutes, t],
  );
  const sourceQuotaCache = useMemo(
    () => new Map<string, UnifiedMobileQuota | undefined>(),
    [poolQuotaCache, quotas, quotaOf, now, sourceRoutes, t],
  );
  const shownMergedSourceId = pendingMergedSource
    ? pendingMergedSource.providerId
    : memberPinned
      ? null
      : sourceRoutes.shownAs(
          p.selectedProviderId,
          modelGroupOptions?.activeRouteId,
          selectedDeviceId,
        );
  const shownMergedModelId = pendingMergedSource
    ? pendingMergedSource.modelId
    : shownMergedSourceId
      ? sourceRoutes.shownModelId(
          p.selectedProviderId,
          p.activeModelId,
          modelGroupOptions?.activeRouteId,
          selectedDeviceId,
        )
      : null;
  const activeModelIdForMatch = pendingMergedSource ? pendingMergedSource.modelId : p.activeModelId;
  const keepModel = useMemo(
    () => ({
      providerId: shownMergedSourceId ?? p.selectedProviderId,
      modelId: shownMergedModelId ?? p.activeModelId,
      agent: p.agentKind,
    }),
    [shownMergedSourceId, shownMergedModelId, p.selectedProviderId, p.activeModelId, p.agentKind],
  );
  // 供应商组(provider-groups.md §10):组里其他电脑上的这个供应商收进组那一项,只列组那一项。
  const hostDeviceId = p.unified.remote?.hostDeviceId;
  const providerGroups = useMemo(
    () =>
      hostDeviceId
        ? collectMobileProviderGroups({
            hostDeviceId,
            hostProviders: p.providers,
            catalogs: remoteCatalogs,
          })
        : NO_PROVIDER_GROUPS,
    [hostDeviceId, p.providers, remoteCatalogs],
  );
  // 任务归的组那一项此刻在列表里(组所在电脑在线、组还在)才按组显示。此刻不在组那一项本身上运行时
  // (被组分到或换到了组里另一台),组那一项显示为正在用的,在里面选模型 = 留在那台只换模型。
  const groupInfo = p.unified.remote?.providerGroup;
  const boundCandidate = groupInfo?.bound ?? null;
  const boundEntry =
    boundCandidate &&
    providerGroups.sizes.has(
      providerGroupEntryKey(boundCandidate.deviceId, boundCandidate.providerId),
    )
      ? boundCandidate
      : null;
  const stayInGroup =
    !!boundEntry &&
    !!groupInfo?.running.providerId &&
    !(
      boundEntry.deviceId === groupInfo.running.deviceId &&
      boundEntry.providerId === groupInfo.running.providerId
    );
  const boundGroup = stayInGroup ? boundEntry : null;
  const boundKeepModel = useMemo(
    () =>
      boundGroup ? { ...keepModel, providerId: boundGroup.providerId } : undefined,
    [boundGroup, keepModel],
  );
  const remoteVisibilityByDevice = useMemo(() => {
    const map = new Map<string, Record<string, boolean> | undefined>();
    for (const catalog of remoteCatalogs) map.set(catalog.deviceId, catalog.modelVisibilityOverrides);
    return map;
  }, [remoteCatalogs]);
  const entries = useMemo(
    () =>
      mobileUnifiedEntries(
        displayProviders,
        p.unified.agents,
        p.modelVisibilityOverrides,
        !!p.existingSessionRoute,
        boundGroup?.deviceId === null
          ? boundKeepModel
          : selectedDeviceId === null || shownMergedSourceId !== null
            ? keepModel
            : undefined,
        (providerId, model, agent) =>
          sourceRoutes.isModelVisible(providerId, model.id, agent, (member) => {
            const visibility = member.agentDeviceId
              ? remoteVisibilityByDevice.get(member.agentDeviceId)
              : p.modelVisibilityOverrides;
            return visibility === undefined
              || isModelVisible(visibility[`${member.agent}:${member.providerId}:${member.model.id}`], member.model.defaultEnabled);
          }),
      ),
    [
      displayProviders,
      p.unified.agents,
      p.modelVisibilityOverrides,
      p.existingSessionRoute,
      keepModel,
      boundKeepModel,
      boundGroup,
      selectedDeviceId,
      shownMergedSourceId,
      sourceRoutes,
      remoteVisibilityByDevice,
    ],
  );
  /** Agent 下一条消息时所在的那台电脑上正在用的来源(那台在组里被收起时照样算出来,用来停在组那一项)。 */
  const selectedCatalog = selectedDeviceId
    ? remoteCatalogs.find((catalog) => catalog.deviceId === selectedDeviceId)
    : undefined;
  const selectedSourceId =
    selectedCatalog && selectedCatalog.providers.length > 0
      ? buildMobileModelSections({
          providers: selectedCatalog.providers,
          agentKind: p.agentKind,
          selectedModelId: p.activeModelId,
          selectedProviderId: p.selectedProviderId,
          existingSessionRoute: p.existingSessionRoute,
          visibilityOverrides: selectedCatalog.modelVisibilityOverrides,
        }).activeSourceId
      : null;
  // 另一台电脑的目录:每台按自己的供应商与可见性派生,选中态只落在 Agent 所在那台(那台被收进组里时
  // 不在任何一行上;归组的任务落在组那一项上)。
  const remoteDirectories = useMemo(
    () =>
      remoteCatalogs.flatMap((catalog) => {
        const providers = catalog.providers.filter(
          (provider) =>
            !providerGroups.hidden.has(
              providerGroupEntryKey(catalog.deviceId, provider.id),
            ),
        );
        if (providers.length === 0) return [];
        const selectedHere = catalog.deviceId === selectedDeviceId;
        const boundHere = boundGroup?.deviceId === catalog.deviceId;
        const visibleSource =
          selectedHere &&
          selectedSourceId &&
          providers.some((provider) => provider.id === selectedSourceId)
            ? selectedSourceId
            : null;
        return [
          {
            catalog: providers.length === catalog.providers.length
              ? catalog
              : { ...catalog, providers },
            entries: mobileUnifiedEntries(
              providers,
              p.unified.agents,
              catalog.modelVisibilityOverrides,
              !!p.existingSessionRoute,
              boundHere ? boundKeepModel : selectedHere ? keepModel : undefined,
            ),
            sourceId: boundHere ? boundGroup!.providerId : visibleSource,
          },
        ];
      }),
    [
      remoteCatalogs,
      providerGroups,
      selectedDeviceId,
      selectedSourceId,
      boundGroup,
      keepModel,
      boundKeepModel,
      p.unified.agents,
      p.existingSessionRoute,
      sourceRoutes,
    ],
  );
  // Presentation only: keep complete catalogs for favorites and the task's saved route.
  // Same rule as desktop Settings and the desktop picker (listedSourceFolds), based on the browsed computer.
  const { hiddenSources, unavailableBaseByRemoteSource } = useMemo(() => {
    const folds = listedSourceFolds({
      base: p.providers,
      baseExempt: (providerId) => providerGroups.sizes.has(providerGroupEntryKey(null, providerId)),
      others: remoteCatalogs
        .filter(catalog => !isProviderShareAgentDeviceId(catalog.deviceId) && !catalog.offline)
        .map(catalog => ({
          deviceId: catalog.deviceId,
          providers: catalog.providers.filter(provider =>
            !providerGroups.sizes.has(providerGroupEntryKey(catalog.deviceId, provider.id))
            && !providerGroups.hidden.has(providerGroupEntryKey(catalog.deviceId, provider.id))),
        })),
      current: p.selectedProviderId ? { deviceId: selectedDeviceId, providerId: p.selectedProviderId } : null,
      honorRunLocation: true,
    });
    const hidden = new Set(folds.hiddenBase);
    for (const [deviceId, ids] of folds.hiddenOther) for (const id of ids) hidden.add(remoteFilterId(deviceId, id));
    return { hiddenSources: hidden, unavailableBaseByRemoteSource: folds.askBeforeUse };
  }, [p.providers, p.selectedProviderId, providerGroups, remoteCatalogs, selectedDeviceId]);
  const sourceId =
    shownMergedSourceId
      ?? (boundGroup?.deviceId === null
        ? boundGroup.providerId
        : selectedDeviceId === null
          ? buildMobileModelSections({
              providers: displayProviders,
              agentKind: p.agentKind,
              selectedModelId: p.activeModelId,
              selectedProviderId: p.selectedProviderId,
              existingSessionRoute: p.existingSessionRoute,
              visibilityOverrides: p.modelVisibilityOverrides,
            }).activeSourceId
          : null);
  const selection: MobileModelConfiguration = {
    providerId: sourceId ?? "",
    modelId: activeModelIdForMatch,
    agent: p.agentKind,
    effort: pendingMergedSource ? (pendingMergedSource.effort ?? "") : p.selectedEffort,
    fast: pendingMergedSource ? pendingMergedSource.fast : p.selectedFastMode,
  };
  // The visible selection may belong to a pending next-message engine switch.
  // Resolve the running configuration separately when editing its favorite.
  const current = p.unified.currentSelection;
  const live: MobileModelConfiguration = current
    ? {
        providerId:
          buildMobileModelSections({
            providers: p.providers,
            agentKind: current.agentKind,
            selectedModelId: current.activeModelId,
            selectedProviderId: current.selectedProviderId,
            existingSessionRoute: p.existingSessionRoute,
            visibilityOverrides: p.modelVisibilityOverrides,
          }).activeSourceId ?? "",
        modelId: current.activeModelId,
        agent: current.agentKind,
        effort: current.selectedEffort,
        fast: current.selectedFastMode,
      }
    : selection;
  const fastCapable = (agent: AgentKind) => caps[agent]?.hasFastMode === true;
  const effortText = (config: MobileModelConfiguration) =>
    config.effort
      ? t(`models.options.effortLevels.${config.effort}`, {
          defaultValue: config.effort,
        })
      : "";
  const accountQuotaOf = (providerId: string, sourceDeviceId?: string) => {
    if (!sourceDeviceId && isMobileSourceRouteProviderId(providerId)) {
      const lead = sourceRoutes.usageMember(providerId);
      if (!lead) return undefined;
      return lead.agentDeviceId ? quotaOf(lead.agentDeviceId, lead.provider.id) : quotas[lead.provider.id];
    }
    return sourceDeviceId ? quotaOf(sourceDeviceId, providerId) : quotas[providerId];
  };
  const accountIdentityOf = (providerId: string, sourceDeviceId?: string) => {
    const quota = accountQuotaOf(providerId, sourceDeviceId);
    if (quota?.members?.length) return t('models.unified.accountCount', { count: quota.members.length });
    // null: still reading, failed, or nothing assignable. The account is assigned when the
    // message is sent, so name none here; "" also keeps the CLI default account from showing.
    const identity = quota?.accountIdentity;
    return identity === null ? "" : identity;
  };
  const describe = (
    entry: UnifiedModelEntry,
    config: MobileModelConfiguration,
    providers?: readonly (typeof p.providers)[number][],
    sourceDeviceId?: string,
  ) => {
    const provider = providers
      ? providers.find((item) => item.id === entry.providerId)
      : displayProviderById.get(entry.providerId);
    const identity = accountIdentityOf(entry.providerId, sourceDeviceId) ?? (
      provider?.openAiAccount?.identity?.trim() || provider?.subscriptionAccount?.identity?.trim());
    return [identity, effortText(config)].filter(Boolean).join(" · ");
  };
  const modelQuotaLabel = (providerId: string, modelId: string, deviceId?: string) => {
    // 写混合余额的来源不再逐个模型写某一个账号的额度：哪个账号快用完由路由去换。
    if (!deviceId && mixedBalances.has(providerId)) return null;
    const q = accountQuotaOf(providerId, deviceId);
    if (q?.members?.length) return null;
    const modelQuota = q
      ? mobileWeeklyQuota(q.source, q.raw, now, modelId)
      : null;
    return modelQuota
      ? [
          modelQuota.resetsAt
            ? formatQuotaResetCountdown(
                modelQuota.resetsAt,
                now,
                t,
                modelQuota.windowMinutes,
              )
            : null,
          `${modelQuota.remaining}%`,
        ]
          .filter(Boolean)
          .join(" · ")
      : null;
  };
  const routedEnginePrefIdentity = (entry: UnifiedModelEntry) =>
    isMobileSourceRouteProviderId(entry.providerId)
      ? resolveMobileSourceRouteStoredIdentity(sourceRoutes, entry.providerId, entry.modelId, entry.recommended)
      : { providerId: entry.providerId, modelId: entry.modelId, agentDeviceId: null };
  const routedAgentMemoryIdentity = (entry: UnifiedModelEntry, agent: AgentKind) =>
    isMobileSourceRouteProviderId(entry.providerId)
      ? resolveMobileSourceRouteStoredIdentity(sourceRoutes, entry.providerId, entry.modelId, agent)
      : { providerId: entry.providerId, modelId: entry.capabilities[agent]?.wireModelId ?? entry.modelId, agentDeviceId: null };
  const makeRow = (
    entry: UnifiedModelEntry,
    favorite?: MobileModelFavorite,
  ): UnifiedMobileRow => {
    const provider = displayProviderById.get(entry.providerId);
    const routed = isMobileSourceRouteProviderId(entry.providerId);
    const enginePrefStored = routed ? routedEnginePrefIdentity(entry) : null;
    const rowMemory: MobileModelMemoryAccessors | undefined = routed
      ? (() => {
          const targetFor = (agent: AgentKind) => {
            const identity = routedAgentMemoryIdentity(entry, agent);
            if (!identity) return null;
            const baseMemory = identity.agentDeviceId
              ? (rememberRemote ? remoteAgentModelMemoryFor(identity.agentDeviceId) : undefined)
              : p.modelMemory;
            return baseMemory ? { identity, baseMemory } : null;
          };
          return {
            getEffort: (agent, _pid, _mid) => {
              const target = targetFor(agent);
              return target?.baseMemory.getEffort(agent, target.identity.providerId, target.identity.modelId);
            },
            setEffort: (agent, _pid, _mid, effort) => {
              const target = targetFor(agent);
              target?.baseMemory.setEffort(agent, target.identity.providerId, target.identity.modelId, effort);
            },
            getFast: (agent, _pid, _mid) => {
              const target = targetFor(agent);
              return target?.baseMemory.getFast(agent, target.identity.providerId, target.identity.modelId);
            },
            setFast: (agent, _pid, _mid, fast) => {
              const target = targetFor(agent);
              target?.baseMemory.setFast(agent, target.identity.providerId, target.identity.modelId, fast);
            },
            clearEffort: (agent, _pid, _mid) => {
              const target = targetFor(agent);
              target?.baseMemory.clearEffort?.(agent, target.identity.providerId, target.identity.modelId);
            },
            clearFast: (agent, _pid, _mid) => {
              const target = targetFor(agent);
              target?.baseMemory.clearFast?.(agent, target.identity.providerId, target.identity.modelId);
            },
          };
        })()
      : p.modelMemory;
    const selected =
      entry.providerId === sourceId && matchesEntry(entry, activeModelIdForMatch);
    const pendingLive =
      !favorite && selected && pendingMergedSource
        ? { ...selection, agent: entry.recommended }
        : !favorite && selected
          ? selection
          : undefined;
    const config = resolveMobileModelConfig(entry, {
      favorite,
      live: pendingLive,
      pinned: p.existingSessionRoute && !pendingMergedSource ? p.agentKind : undefined,
      override: routed
        ? (enginePrefStored && !enginePrefStored.agentDeviceId
            ? prefs.value.engines[modelKey(enginePrefStored.providerId, enginePrefStored.modelId)]
            : undefined)
        : prefs.value.engines[modelKey(entry.providerId, entry.modelId)],
      memory: rowMemory,
      fastCapable,
    });
    return {
      key: favorite?.uid ?? modelKey(entry.providerId, entry.modelId),
      entry,
      config,
      favorite,
      providerMark: {
        providerId: entry.providerId,
        name: provider?.name ?? entry.providerId,
        routing: provider?.routing,
        logoKind: provider?.logoKind,
        customIcon: provider?.customIcon,
        ...(routed ? { routed: true } : {}),
      },
      ...(routed && provider && sourceRouteShortNames.has(provider.name)
        ? { originLabel: `${sourceRouteShortNames.get(provider.name)} · ${t("models.modelGroups.routing")}` }
        : {}),
      selected: !favorite && selected && !otherChoiceActive,
      disabled:
        !caps[config.agent] ||
        budgetRowDisabled(
          config.modelId,
          p.apiKeyStatus ?? "unknown",
          provider,
        ),
      subtitle: describe(entry, config),
      sourceUnavailableReason: sourceUnavailableReason(provider, null),
      effortLabel: effortText(config),
      costMarks: mobileCostMarks(
        provider,
        config.modelId,
        config.agent,
        p.pricing,
      ),
      quotaLabel: modelQuotaLabel(entry.providerId, entry.modelId),
    };
  };
  // 供应商组只写组里有几台,不写是哪几台(provider-groups.md §10):「Claude · 供应商组 · 3 台电脑」。
  const groupBadge = (deviceId: string | null, id: string) => {
    const size = providerGroups.sizes.get(providerGroupEntryKey(deviceId, id));
    return size === undefined
      ? null
      : t("models.unified.groupBadge", { count: size });
  };
  const withGroupBadge = (deviceId: string | null, id: string, name: string) => {
    const group = groupBadge(deviceId, id);
    return group
      ? t("models.unified.providerGroup", { provider: name, group })
      : name;
  };
  const providerName = (id: string) => {
    const provider = displayProviderById.get(id) ?? rawProviderById.get(id);
    if (!provider) return id;
    if (isMobileSourceRouteProviderId(id)) return provider.name;
    return withGroupBadge(null, id, mobileProviderAccountTitle(provider, accountIdentityOf(id)));
  };
  // 另一台电脑目录里的供应商,说法带电脑名(「Claude 订阅 · 工作室 Mac」)。
  const remoteAccountTitle = (catalog: RemoteAgentCatalog, id: string) => {
    const provider = catalog.providers.find((item) => item.id === id);
    return provider ? mobileProviderAccountTitle(provider, accountIdentityOf(id, catalog.deviceId)) : id;
  };
  const remoteProviderName = (catalog: RemoteAgentCatalog, id: string) =>
    withGroupBadge(catalog.deviceId, id, remoteAccountTitle(catalog, id));
  const remoteProviderLabel = (catalog: RemoteAgentCatalog, id: string) => {
    const values = {
      provider: remoteAccountTitle(catalog, id),
      device: catalog.name,
    };
    const group = groupBadge(catalog.deviceId, id);
    return group
      ? t("models.unified.remoteProviderGroup", { ...values, group })
      : t("models.unified.remoteProvider", values);
  };
  const runningDeviceId = groupInfo?.running.deviceId ?? null;
  const runningCatalog = remoteCatalogs.find(catalog =>
    catalog.deviceId === runningDeviceId && !isProviderShareAgentDeviceId(catalog.deviceId));
  const runningProviders = runningDeviceId === null ? p.providers : runningCatalog?.providers;
  const unavailableRunningProvider = runningProviders?.find(provider =>
    provider.id === groupInfo?.running.providerId
    && (!provider.connected || provider.suspended || provider.removed || runningCatalog?.offline));
  const unavailableOn = (provider: string, device?: string | null) => device
    ? t("models.unified.remoteCopyUnavailableOn", { provider, device })
    : t("models.unified.remoteCopyUnavailableOnTaskComputer", { provider });
  const sourceUnavailableReason = (target: ProviderView | undefined, deviceId: string | null) => {
    if (!p.existingSessionRoute || !target) return undefined;
    // The running source remains authoritative until the next send applies the selection.
    if (unavailableRunningProvider && runningDeviceId !== deviceId
      && !isProviderShareAgentDeviceId(deviceId)
      && target.connected && !target.suspended && !target.removed
      && !providerGroups.sizes.has(providerGroupEntryKey(deviceId, target.id))
      && sameRunLocationProvider(unavailableRunningProvider, target)) {
      return runningCatalog
        ? unavailableOn(remoteProviderName(runningCatalog, unavailableRunningProvider.id), runningCatalog.name)
        : unavailableOn(providerName(unavailableRunningProvider.id), p.unified.remote?.hostDeviceName);
    }
    const baseProviderId = runningDeviceId === null && deviceId
      ? unavailableBaseByRemoteSource.get(`${deviceId}\n${target.id}`)
      : undefined;
    return baseProviderId ? unavailableOn(providerName(baseProviderId), p.unified.remote?.hostDeviceName) : undefined;
  };
  // Providers hidden from the picker AND individually switched-off models stay resolvable
  // for favorites & the collapsible 「已隐藏（N）」 section (matching Desktop UnifiedModelPanel #15292).
  const currentPick = { providerId: shownMergedSourceId ?? p.selectedProviderId, modelId: activeModelIdForMatch };
  const hiddenIndividuallyEntries = useMemo(() => {
    const overrides = p.modelVisibilityOverrides;
    if (!overrides || !Object.values(overrides).some((value) => value === false)) return [];
    const listedKeys = new Set<string>();
    for (const entry of entries) {
      listedKeys.add(`${entry.providerId}\n${entry.modelId}`);
      for (const cap of Object.values(entry.capabilities)) {
        if (cap?.wireModelId) listedKeys.add(`${entry.providerId}\n${cap.wireModelId}`);
      }
    }
    return mobileUnifiedEntries(
      displayProviders,
      p.unified.agents,
      undefined,
      !!p.existingSessionRoute,
      undefined,
    ).filter((entry) => {
      if (hiddenSources.has(entry.providerId)) return false;
      const ids = [
        entry.modelId,
        ...Object.values(entry.capabilities).map((cap) => cap?.wireModelId).filter((id): id is string => !!id),
      ];
      return !ids.some((id) => listedKeys.has(`${entry.providerId}\n${id}`));
    });
  }, [displayProviders, entries, hiddenSources, p.existingSessionRoute, p.modelVisibilityOverrides, p.unified.agents]);
  const resolvableEntries = useMemo(
    () => (hiddenIndividuallyEntries.length ? [...entries, ...hiddenIndividuallyEntries] : entries),
    [entries, hiddenIndividuallyEntries],
  );
  const {
    resolvableRows,
    listedLocal,
    rows,
    allRemoteRows,
    remoteRows,
    favoriteItemsAll,
    listedLocalProviderIds,
    remoteListedProviderIdsByCatalog,
  } = useMemo(() => {
    void draftMemoryVersion;
    void sessionMirrorVersion;
    void remoteMemoryVersion;
    const allRowsBuilt = entries.map((entry) => makeRow(entry));
    const hiddenIndividuallyRowsBuilt = hiddenIndividuallyEntries.map((entry) => makeRow(entry));
    const resolvableRowsBuilt = hiddenIndividuallyRowsBuilt.length
      ? [...allRowsBuilt, ...hiddenIndividuallyRowsBuilt]
      : allRowsBuilt;
    const listedLocalSet = new Set(listedMobileEntries(
      entries,
      displayProviders,
      selectedDeviceId === null || shownMergedSourceId !== null ? currentPick : null,
    ));
    const rowsBuilt = allRowsBuilt.filter((row) => listedLocalSet.has(row.entry));
    const listedLocalProviders = new Set<string>();
    for (const row of rowsBuilt) listedLocalProviders.add(row.entry.providerId);
    const makeRemoteRow = (
      directory: (typeof remoteDirectories)[number],
      entry: UnifiedModelEntry,
      favorite?: MobileModelFavorite,
    ): UnifiedMobileRow => {
      const { catalog } = directory;
      const selected =
        !favorite &&
        directory.sourceId !== null &&
        entry.providerId === directory.sourceId &&
        matchesEntry(entry, p.activeModelId);
      const key =
        favorite?.uid ??
        `remote:${catalog.deviceId}:${modelKey(entry.providerId, entry.modelId)}`;
      const provider = catalog.providers.find(
        (item) => item.id === entry.providerId,
      );
      // 不用被控电脑自己的引擎偏好和档位记忆:同 id 的供应商在两台电脑上不是同一个。
      // 收藏行按收藏副本解析(位置已从 providerId 里拆出来,这里是那台电脑上的供应商 id)。
      const config =
        (!selected && !favorite ? remoteConfigs.get(key) : undefined) ??
        resolveMobileModelConfig(entry, {
          favorite,
          live: selected
            ? { ...selection, providerId: directory.sourceId ?? "" }
            : undefined,
          pinned: p.existingSessionRoute ? p.agentKind : undefined,
          memory: rememberRemote ? remoteAgentModelMemoryFor(catalog.deviceId) : undefined,
          // Remote catalog capabilities are independent of the host installation.
          fastCapable: () => true,
        });
      const details = describe(entry, config, catalog.providers, catalog.deviceId);
      return {
        key,
        entry,
        config,
        ...(favorite ? { favorite } : {}),
        providerMark: {
          providerId: entry.providerId,
          name: provider?.name ?? entry.providerId,
          routing: provider?.routing,
          logoKind: provider?.logoKind,
          customIcon: provider?.customIcon,
        },
        remoteDevice: { deviceId: catalog.deviceId, name: catalog.name },
        selected: selected && !otherChoiceActive,
        disabled: !entry.capabilities[config.agent],
        // 「收藏」一节没有带电脑名的分段标题,电脑名写进说明行,和本机同名模型的收藏区分开。
        subtitle: favorite
          ? [catalog.name, details].filter(Boolean).join(" · ")
          : details,
        sourceUnavailableReason: catalog.offline ? undefined : sourceUnavailableReason(provider, catalog.deviceId),
        effortLabel: effortText(config),
        costMarks: mobileCostMarks(
          provider,
          config.modelId,
          config.agent,
          p.pricing,
        ),
        quotaLabel: modelQuotaLabel(entry.providerId, entry.modelId, catalog.deviceId),
      };
    };
    const allRemoteRowsBuilt = remoteDirectories.map((directory) => ({
      catalog: directory.catalog,
      listed: new Set(listedMobileEntries(
        directory.entries,
        directory.catalog.providers,
        directory.catalog.deviceId === selectedDeviceId ? currentPick : null,
      )),
      rows: directory.entries.map((entry) => makeRemoteRow(directory, entry)),
    }));
    const remoteListedProviders = new Map<RemoteAgentCatalog, Set<string>>();
    const remoteRowsBuilt = allRemoteRowsBuilt.map(({ catalog, listed, rows: deviceRows }) => {
      const visibleRows = deviceRows.filter((row) => listed.has(row.entry));
      const ids = new Set<string>();
      for (const row of visibleRows) ids.add(row.entry.providerId);
      remoteListedProviders.set(catalog, ids);
      return { catalog, rows: visibleRows };
    });
    const pluginEngineCountdownLocal = (
      resetsAtSeconds: number,
      currentNow: number,
      windowMinutes?: number | null,
    ) => formatQuotaResetCountdown(resetsAtSeconds, currentNow, t, windowMinutes ?? null);
    const pluginEngineModelQuotaLocal = (
      engine: MobilePluginEngine,
      modelId: string,
      modelName?: string,
    ) =>
      formatPluginEngineModelQuota(
        pluginEngineQuotas?.[pluginEngineChoiceKey(engine)],
        modelId,
        now,
        pluginEngineCountdownLocal,
        modelName ?? engine.models.find((candidate) => candidate.id === modelId)?.displayName,
        t("providerShare.manage.computers.status.quotaExhausted"),
      );
    const pluginEngineLabelsLocal = {
      defaultModel: t("models.pluginEngines.defaultModel"),
      effort: (effort: PluginEngineEffort) =>
        t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
      modelQuota: pluginEngineModelQuotaLocal,
    };
    const mergedFavoriteRow = (item: MobileModelFavorite, entry: UnifiedModelEntry, deviceId?: string) => {
      const merged = sourceRoutes.mergedOf(entry.providerId, entry.capabilities[item.agent]?.wireModelId ?? entry.modelId, deviceId);
      if (!merged) return null;
      const mergedEntry = resolveStoredModelEntry(entries, merged.providerId, merged.modelId);
      return mergedEntry && sourceRoutes.hit(mergedEntry.providerId, mergedEntry.modelId, item.agent)
        ? makeRow(mergedEntry, item)
        : null;
    };
    const favoriteItemsBuilt: UnifiedMobileFavoriteItem[] = prefs.value.favorites.flatMap((item): UnifiedMobileFavoriteItem[] => {
      if (isModelGroupFavoriteProviderId(item.providerId)) {
        const matchedRoute = modelGroupOptions?.rows.find((candidate) => candidate.id === item.modelId);
        if (!matchedRoute) return [];
        return [{
          kind: "modelGroup",
          row: { ...matchedRoute, selected: matchedRoute.selected && !fallbackSelected, favorited: true },
        }];
      }
      if (isPluginEngineFavoriteProviderId(item.providerId)) {
        if (!pluginEngineOptions) return [];
        const resolved = resolveMobilePluginEngineFavorite(item, pluginEngineOptions.engines, pluginEngineLabelsLocal);
        if (!resolved) return [];
        const mergedPlugin = sourceRoutePluginEngines.mergedOf(resolved.providerId, resolved.modelId, resolved.deviceId);
        const mergedEngine = mergedPlugin
          ? sourceRoutePluginEngines.engines.find((engine) => !engine.deviceId && engine.providerId === mergedPlugin.providerId)
          : undefined;
        if (mergedPlugin && mergedEngine && sourceRoutePluginEngines.hit(mergedPlugin.providerId, mergedPlugin.modelId)) {
          return [{
            kind: "pluginEngine",
            row: {
              ...resolved,
              providerId: mergedPlugin.providerId,
              deviceId: undefined,
              remoteDevice: undefined,
              routed: true,
              modelId: mergedPlugin.modelId,
              subtitle: mergedEngine.name,
              engineName: mergedEngine.name,
            },
          }];
        }
        return [{ kind: "pluginEngine", row: resolved }];
      }
      const source = parseAgentDeviceFavoriteSource(item.providerId);
      if (source) {
        const directory = remoteDirectories.find(
          (value) =>
            value.catalog.deviceId === source.deviceId && !value.catalog.offline,
        );
        const entry = directory && resolveStoredModelEntry(directory.entries, source.providerId, item.modelId);
        return directory && entry
          ? [
              {
                kind: "model",
                row: mergedFavoriteRow(item, entry, directory.catalog.deviceId) ?? makeRemoteRow(directory, entry, {
                  ...item,
                  providerId: source.providerId,
                }),
              },
            ]
          : [];
      }
      const share = parseProviderShareFavoriteSource(item.providerId);
      if (share) {
        const directory = remoteDirectories.find((value) => {
          const identity = value.catalog.favoriteSource;
          return !!identity && !value.catalog.offline
            && providerShareFavoriteWireKey(identity) === item.providerId;
        });
        const entry = directory && resolveStoredModelEntry(directory.entries, share.providerId, item.modelId);
        return directory && entry
          ? [
              {
                kind: "model",
                row: mergedFavoriteRow(item, entry, directory.catalog.deviceId) ?? makeRemoteRow(directory, entry, {
                  ...item,
                  providerId: share.providerId,
                }),
              },
            ]
          : [];
      }
      const entry = resolveStoredModelEntry(resolvableEntries, item.providerId, item.modelId);
      return entry ? [{ kind: "model", row: mergedFavoriteRow(item, entry) ?? makeRow(entry, item) }] : [];
    });
    return {
      resolvableRows: resolvableRowsBuilt,
      listedLocal: listedLocalSet,
      rows: rowsBuilt,
      allRemoteRows: allRemoteRowsBuilt,
      remoteRows: remoteRowsBuilt,
      favoriteItemsAll: favoriteItemsBuilt,
      listedLocalProviderIds: listedLocalProviders,
      remoteListedProviderIdsByCatalog: remoteListedProviders,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    entries,
    hiddenIndividuallyEntries,
    resolvableEntries,
    displayProviders,
    displayProviderById,
    rawProviderById,
    remoteDirectories,
    remoteCatalogs,
    remoteCatalogById,
    sourceRoutes,
    sourceRouteShortNames,
    sourceRoutePluginEngines,
    providerGroups,
    unavailableBaseByRemoteSource,
    selectedDeviceId,
    shownMergedSourceId,
    activeModelIdForMatch,
    p.activeModelId,
    p.selectedProviderId,
    p.agentKind,
    p.selectedEffort,
    p.selectedFastMode,
    p.existingSessionRoute,
    pendingMergedSource,
    otherChoiceActive,
    fallbackSelected,
    sourceId,
    groupInfo,
    p.unified.remote?.hostDeviceName,
    caps,
    p.apiKeyStatus,
    p.pricing,
    p.modelMemory,
    rememberRemote,
    remoteConfigs,
    draftMemoryVersion,
    sessionMirrorVersion,
    remoteMemoryVersion,
    prefs.value,
    quotas,
    quotaOf,
    pluginEngineQuotas,
    now,
    mixedBalances,
    pluginEngineOptions,
    modelGroupOptions?.rows,
    t,
  ]);
  const favoriteModelGroupIds = useMemo(
    () =>
      new Set(
        prefs.value.favorites
          .filter((item) => isModelGroupFavoriteProviderId(item.providerId))
          .map((item) => item.modelId),
      ),
    [prefs.value.favorites],
  );
  const pluginEngineCountdown = (
    resetsAtSeconds: number,
    currentNow: number,
    windowMinutes?: number | null,
  ) => formatQuotaResetCountdown(resetsAtSeconds, currentNow, t, windowMinutes ?? null);
  const pluginEngineModelQuota = (
    engine: MobilePluginEngine,
    modelId: string,
    modelName?: string,
  ) =>
    formatPluginEngineModelQuota(
      pluginEngineQuotas?.[pluginEngineChoiceKey(engine)],
      modelId,
      now,
      pluginEngineCountdown,
      modelName ?? engine.models.find((candidate) => candidate.id === modelId)?.displayName,
      t("providerShare.manage.computers.status.quotaExhausted"),
    );
  const pluginEngineLabels = {
    defaultModel: t("models.pluginEngines.defaultModel"),
    effort: (effort: PluginEngineEffort) =>
      t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
    modelQuota: pluginEngineModelQuota,
  };
  const rowProviderName = (row: UnifiedMobileRow) => {
    const device = row.remoteDevice;
    const catalog = device ? remoteCatalogById.get(device.deviceId) : undefined;
    return catalog
      ? remoteProviderLabel(catalog, row.entry.providerId)
      : providerName(row.entry.providerId);
  };
  const deferredTrimmed = deferredQuery.trim();
  const deferredNeedle = deferredTrimmed.toLocaleLowerCase();
  const matches = (row: UnifiedMobileRow) =>
    !deferredNeedle ||
    `${row.entry.displayName} ${row.entry.modelId} ${row.entry.description ?? ""} ${rowProviderName(row)}`
      .toLocaleLowerCase()
      .includes(deferredNeedle);
  // 停在(或点过)一个被收进组里的来源时,改看收着它的组那一项:组摘要读到得晚,刚打开时可能先停在了组员上。
  const groupFilterOf = (entry: MobileProviderGroupEntry) =>
    entry.deviceId === null
      ? entry.providerId
      : remoteFilterId(entry.deviceId, entry.providerId);
  const hiddenFilterTarget = useMemo(() => {
    for (const catalog of remoteCatalogs)
      for (const provider of catalog.providers)
        if (remoteFilterId(catalog.deviceId, provider.id) === filter) {
          const entry = providerGroups.memberOf.get(
            providerGroupEntryKey(catalog.deviceId, provider.id),
          );
          return entry ? groupFilterOf(entry) : null;
        }
    return null;
  }, [filter, providerGroups.memberOf, remoteCatalogs]);
  const shownFilter = hiddenFilterTarget ?? filter;
  // 「收藏」收进「全部」页顶上的页签(2026-12-01 与 Desktop 对齐)；搜索时不分，跨所有模型。
  const allFavoritesSub = !deferredTrimmed && shownFilter === "all" && prefs.favoritesReady && subPicks["all"] === "favorites";
  const smartRouteSubPick = !deferredTrimmed && shownFilter === MODEL_GROUPS_FILTER_ID
    ? (subPicks[MODEL_GROUPS_FILTER_ID] ?? BRAND_ALL)
    : BRAND_ALL;
  const listFilter = allFavoritesSub ? "favorites" : shownFilter;
  const all = !!deferredTrimmed || listFilter === "all";
  const {
    groups,
    hasPluginFavoriteRows,
    hasModelGroupFavoriteRows,
    otherGroups,
    otherCount,
    selectedInOther,
  } = useMemo(() => {
    const filtered = rows.filter(
      (row) =>
        !hiddenSources.has(row.entry.providerId) &&
        matches(row) &&
        (all
          || listFilter === row.entry.providerId
          || (listFilter === MODEL_GROUPS_FILTER_ID
            && isMobileSourceRouteProviderId(row.entry.providerId)
            && (smartRouteSubPick === BRAND_ALL || smartRouteSubPick === row.entry.providerId))),
    );
    const builtGroups: UnifiedMobileGroup[] = [];
    const favoriteItems = favoriteItemsAll.filter((item) =>
      item.kind === "pluginEngine"
        ? matchesPluginEngineFavoriteQuery(item.row, deferredQuery)
        : item.kind === "modelGroup"
          ? (!deferredNeedle || `${item.row.title} ${item.row.subtitle}`.toLocaleLowerCase().includes(deferredNeedle))
          : matches(item.row),
    );
    // 选中某个来源(或某个插件引擎)时，顶上仍列出属于它的那几条收藏(与 Desktop 相同)；「模型组」那一项下面没有收藏。
    const shownFavorites = all || listFilter === "favorites" ? favoriteItems : favoriteItems.filter((item) =>
      item.kind === "pluginEngine"
        ? pluginEngineFilterId(item.row.providerId, item.row.deviceId) === listFilter
        : item.kind === "modelGroup"
          ? false
          : (item.row.remoteDevice
            ? remoteFilterId(item.row.remoteDevice.deviceId, item.row.entry.providerId)
            : item.row.entry.providerId) === listFilter);
    const hasPluginFav = shownFavorites.some((item) => item.kind === "pluginEngine");
    const hasModelGroupFav = shownFavorites.some((item) => item.kind === "modelGroup");
    const hasMixedFav = shownFavorites.some((item) => item.kind !== "model");
    if (shownFavorites.length)
      builtGroups.push({
        key: "favorites",
        title: t("models.unified.favorites"),
        rows: shownFavorites.flatMap((item) => (item.kind === "model" ? [item.row] : [])),
        ...(hasMixedFav ? { items: shownFavorites } : {}),
      });
    const recommended =
      all && p.existingSessionRoute && !otherChoiceActive
        ? filtered
            .filter((row) => row.selected || row.config.agent === p.agentKind)
            .sort((a, b) => Number(b.selected) - Number(a.selected))
        : [];
    if (recommended.length)
      builtGroups.push({
        key: "recommended",
        title: t("models.unified.recommended"),
        rows: recommended,
      });
    if (all || listFilter !== "favorites") {
      const recommendedSet = recommended.length ? new Set(recommended) : null;
      const byProvider = new Map<string, UnifiedMobileRow[]>();
      for (const row of filtered) {
        if (recommendedSet?.has(row)) continue;
        const pid = row.entry.providerId;
        const bucket = byProvider.get(pid);
        if (bucket) bucket.push(row);
        else byProvider.set(pid, [row]);
      }
      for (const provider of displayProviders) {
        const group = byProvider.get(provider.id);
        if (group?.length)
          builtGroups.push({
            key: provider.id,
            title: providerName(provider.id),
            quota: poolQuota(provider.id),
            rows: group,
          });
      }
    }
    // 其他电脑的供应商接在后面:每个供应商一段,标题带电脑名;「收藏」与本机供应商视图里不出现。
    for (const { catalog, rows: deviceRows } of remoteRows) {
      let byProvider: Map<string, UnifiedMobileRow[]> | null = null;
      for (const provider of catalog.providers) {
        const id = remoteFilterId(catalog.deviceId, provider.id);
        if (hiddenSources.has(id)) continue;
        if (!all && listFilter !== id) continue;
        if (!byProvider) {
          byProvider = new Map<string, UnifiedMobileRow[]>();
          for (const row of deviceRows) {
            if (!matches(row)) continue;
            const pid = row.entry.providerId;
            const bucket = byProvider.get(pid);
            if (bucket) bucket.push(row);
            else byProvider.set(pid, [row]);
          }
        }
        const group = byProvider.get(provider.id);
        if (group?.length)
          builtGroups.push({
            key: id,
            title: remoteProviderLabel(catalog, provider.id),
            quota: poolQuota(provider.id, catalog.deviceId),
            rows: group,
          });
      }
    }
    // Recommended/favorites can contain the only rows for a source. Keep its
    // overview visible there when no provider section already presents it, and
    // label which source the quota belongs to.
    for (const group of builtGroups) {
      if (group.quota || (group.key !== "favorites" && group.key !== "recommended") || !group.rows.length || group.items?.some((item) => item.kind === "pluginEngine")) continue;
      const first = group.rows[0];
      const sameSource = (row: UnifiedMobileRow) => row.entry.providerId === first.entry.providerId
        && row.remoteDevice?.deviceId === first.remoteDevice?.deviceId;
      if (group.rows.every(sameSource) && !builtGroups.some(other => other !== group && other.quota && other.rows.every(sameSource))) {
        const quota = poolQuota(first.entry.providerId, first.remoteDevice?.deviceId);
        if (quota) {
          const mixedName = !first.remoteDevice?.deviceId ? mixedBalances.get(first.entry.providerId)?.name : undefined;
          const sourceName = mixedName || rowProviderName(first);
          group.quota = sourceName ? { ...quota, sourceName } : quota;
        }
      }
    }
    // Fold BOTH hidden providers and individually switched-off models into 「已隐藏（N）」(#15292),
    // and auto-expand whenever searching or when the currently selected model lives inside hidden rows.
    const builtOtherGroups: UnifiedMobileGroup[] = [];
    const collectOther = (sourceRows: UnifiedMobileRow[], listed: Set<UnifiedModelEntry>) => {
      const bySource = new Map<string, UnifiedMobileGroup>();
      for (const row of sourceRows) {
        if (listed.has(row.entry)) continue;
        const id = row.remoteDevice ? remoteFilterId(row.remoteDevice.deviceId, row.entry.providerId) : row.entry.providerId;
        if (hiddenSources.has(id) || (!all && shownFilter !== id) || !matches(row)) continue;
        let group = bySource.get(id);
        if (!group) {
          group = { key: `other:${id}`, title: rowProviderName(row), rows: [] };
          bySource.set(id, group);
        }
        group.rows.push(row);
      }
      builtOtherGroups.push(...bySource.values());
    };
    collectOther(resolvableRows, listedLocal);
    for (const device of allRemoteRows) {
      if (!device.catalog.offline) collectOther(device.rows, device.listed);
    }
    const builtOtherCount = builtOtherGroups.reduce((count, group) => count + group.rows.length, 0);
    const builtSelectedInOther = builtOtherGroups.some((group) => group.rows.some((item) => item.selected));
    return {
      groups: builtGroups,
      hasPluginFavoriteRows: hasPluginFav,
      hasModelGroupFavoriteRows: hasModelGroupFav,
      otherGroups: builtOtherGroups,
      otherCount: builtOtherCount,
      selectedInOther: builtSelectedInOther,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    rows,
    resolvableRows,
    listedLocal,
    allRemoteRows,
    remoteRows,
    favoriteItemsAll,
    hiddenSources,
    deferredQuery,
    deferredNeedle,
    all,
    listFilter,
    shownFilter,
    smartRouteSubPick,
    displayProviders,
    p.existingSessionRoute,
    p.agentKind,
    otherChoiceActive,
    poolQuotaCache,
    mixedBalances,
    remoteCatalogById,
    t,
  ]);
  const showOther = otherExpanded ?? (!!deferredTrimmed || selectedInOther);
  // 插件引擎(「全部」、搜索命中或来源筛选选中某个插件引擎时)：每个引擎一段，列在内置模型之前(与 Desktop 面板顺序一致)。
  const pluginEffortKey = (choice: { providerId: string; deviceId?: string | null }, modelId: string) =>
    `${pluginEngineChoiceKey(choice)}#${modelId}`;
  const pluginEngineQuotaOf = (choiceKey: string, focus?: Parameters<typeof formatPluginEnginePickerQuota>[5]) =>
    formatPluginEnginePickerQuota(
      pluginEngineQuotas?.[choiceKey],
      now,
      i18n?.language ?? "en",
      pluginEngineCountdown,
      {
        formatRemaining: (percent) => t("session.menu.usage.remaining", { percent }),
        formatResetIn: (duration) => t("models.unified.quotaResetIn", { duration }),
        resetSoonLabel: t("models.unified.quotaResetSoon"),
        exhaustedLabel: t("providerShare.manage.computers.status.quotaExhausted"),
        fallbackWindowLabel: (windowMinutes, rawLabel) =>
          windowMinutes === 10080
            ? t("session.menu.usage.week")
            : windowMinutes && windowMinutes % 60 === 0
              ? t("session.menu.usage.hours", { count: windowMinutes / 60 })
              : windowMinutes
                ? t("session.menu.usage.minutes", { count: windowMinutes })
                : rawLabel || t("session.menu.usage.quota"),
      },
      focus,
    );
  const standalonePluginEngines = useMemo(
    () =>
      effectivePluginEngineOptions
        ? effectivePluginEngineOptions.engines.filter(
            (engine) =>
              !isPureHostRoutedPluginEngine(engine) ||
              isSamePluginEngineChoice(effectivePluginEngineOptions.active, engine),
          )
        : EMPTY_PLUGIN_ENGINE_LIST,
    [effectivePluginEngineOptions],
  );
  const matchingPluginEngines = useMemo(
    () =>
      effectivePluginEngineOptions
        ? all
          ? standalonePluginEngines
          : listFilter === MODEL_GROUPS_FILTER_ID
            ? standalonePluginEngines.filter(
                (engine) =>
                  !engine.deviceId &&
                  isMobileSourceRouteProviderId(engine.providerId) &&
                  (smartRouteSubPick === BRAND_ALL ||
                    smartRouteSubPick === pluginEngineFilterId(engine.providerId, engine.deviceId)),
              )
            : standalonePluginEngines.filter(
                (engine) => pluginEngineFilterId(engine.providerId, engine.deviceId) === listFilter,
              )
        : EMPTY_PLUGIN_ENGINE_LIST,
    [effectivePluginEngineOptions, all, standalonePluginEngines, listFilter, smartRouteSubPick],
  );
  const pluginEngineGroups = useMemo(() => (effectivePluginEngineOptions && matchingPluginEngines.length
    ? buildPluginEngineGroups(
        { engines: matchingPluginEngines, active: effectivePluginEngineOptions.active },
        deferredQuery,
        {
          defaultModel: t("models.pluginEngines.defaultModel"),
          effort: (effort) => t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
          unavailable: (name, hint) => hint
            ? t("models.pluginEngines.unavailableWithHint", { engine: name, hint })
            : t("models.pluginEngines.unavailable", { engine: name }),
          remoteTitle: (engineName, deviceName) =>
            t("models.unified.remoteProvider", { provider: engineName, device: deviceName }),
          modelQuota: pluginEngineModelQuota,
        },
      ).map((group) => {
        const rowsWithOverrides = pluginEfforts.size
          ? group.rows.map((pluginRow) => {
              if (pluginRow.selected) return pluginRow;
              const override = pluginEfforts.get(pluginEffortKey(pluginRow, pluginRow.modelId));
              if (!override || !pluginRow.efforts.includes(override)) return pluginRow;
              return { ...pluginRow, effort: override, effortLabel: pluginEngineLabels.effort(override) };
            })
          : group.rows;
        const mixedPlugin = !group.deviceId ? mixedQuota(group.providerId) : undefined;
        const quota = mixedPlugin
          ? {
              summary: mixedPlugin.summary ?? `${mixedPlugin.remaining}%`,
              remaining: mixedPlugin.remaining,
              level: quotaLevelFromRemaining(mixedPlugin.remaining ?? 100),
              accessibilityLabel: mixedPlugin.label,
              ...(mixedPlugin.mixed?.expiringLeft !== undefined
                ? { expiringLeft: mixedPlugin.mixed.expiringLeft }
                : {}),
            }
          : pluginEngineQuotaOf(group.choiceKey, {
              models: rowsWithOverrides.map((row) => ({ id: row.modelId, displayName: row.title })),
              activeModelId: rowsWithOverrides.find((row) => row.selected)?.modelId ?? null,
            });
        return { ...group, rows: rowsWithOverrides, ...(quota ? { quota } : {}) };
      })
    : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      effectivePluginEngineOptions,
      matchingPluginEngines,
      deferredQuery,
      pluginEfforts,
      pluginEngineQuotas,
      mixedBalances,
      now,
      i18n?.language,
      t,
    ],
  );
  const sourceRow = target
    ? (target.deviceId
        // A favorite may point into a provider hidden from the regular list: look it up in the full rows.
        ? allRemoteRows.find((item) => item.catalog.deviceId === target.deviceId)
            ?.rows
        : resolvableRows
      )?.find(
        (row) =>
          row.entry.providerId === target.providerId &&
          row.entry.modelId === target.modelId,
      )
    : undefined;
  const sourceRemoteCatalog = sourceRow?.remoteDevice
    ? remoteCatalogs.find(
        (item) => item.deviceId === sourceRow.remoteDevice!.deviceId,
      )
    : undefined;
  const originFavorite = target?.uid
    ? prefs.value.favorites.find((item) => item.uid === target.uid)
    : undefined;
  // Opening a favorite copies its parameters into the detail view. Ordinary
  // adjustments always edit model preferences, never the stored shortcut.
  const row = sourceRow && {
    ...sourceRow,
    key: target?.uid ?? sourceRow.key,
    config: favoriteEdit?.config ?? target?.config ?? sourceRow.config,
    favorite: originFavorite,
  };
  // 这一行存进收藏时用的来源:被控电脑自己的供应商照旧;同账号另一台电脑把电脑编进去。
  // 分享来的供应商用 Desktop 同一套键(分享、成员、供应商、区域),并且必须能经收藏通道往返。
  // 虚拟 sroute: 条目还原为展开路由的真实成员身份，避免把 sroute: 写入跨设备收藏。
  const encodeRemoteFavoriteSource = (deviceId: string, providerId: string): string | null => {
    if (isProviderShareAgentDeviceId(deviceId)) {
      const identity = remoteCatalogs.find((item) => item.deviceId === deviceId)?.favoriteSource;
      if (!identity || identity.providerId !== providerId) return null;
      return providerShareFavoriteWireKey(identity);
    }
    try {
      return agentDeviceFavoriteSource({ deviceId, providerId });
    } catch {
      return null;
    }
  };
  const storedRowIdentity = row && !row.remoteDevice && isMobileSourceRouteProviderId(row.entry.providerId)
    ? resolveMobileSourceRouteStoredIdentity(sourceRoutes, row.entry.providerId, row.entry.modelId, row.config.agent)
    : null;
  const favoriteSourceOf = (value: UnifiedMobileRow): string | null => {
    const device = value.remoteDevice;
    if (device) return encodeRemoteFavoriteSource(device.deviceId, value.entry.providerId);
    if (isMobileSourceRouteProviderId(value.entry.providerId)) {
      const stored = resolveMobileSourceRouteStoredIdentity(sourceRoutes, value.entry.providerId, value.entry.modelId, value.config.agent);
      if (!stored) return null;
      return stored.agentDeviceId
        ? encodeRemoteFavoriteSource(stored.agentDeviceId, stored.providerId)
        : stored.providerId;
    }
    return value.entry.providerId;
  };
  const useMergedOriginFavoriteIdentity = !!(
    row &&
    !row.remoteDevice &&
    isMobileSourceRouteProviderId(row.entry.providerId) &&
    originFavorite
  );
  const favoriteSource = useMergedOriginFavoriteIdentity
    ? originFavorite.providerId
    : row
      ? favoriteSourceOf(row)
      : null;
  const storedFavoriteModelId = useMergedOriginFavoriteIdentity
    ? originFavorite.modelId
    : row
      ? (storedRowIdentity?.modelId ?? (row.entry.enginePreferenceId ?? row.entry.modelId))
      : "";
  // A source model can have several saved configurations. Missing effort is the
  // catalog default (seeded favorites store none). A non-empty effort the catalog
  // no longer offers stays unmatched, so a retired tier is not this default row.
  const favoriteEntries = row?.remoteDevice
    ? remoteDirectories.find(directory => directory.catalog.deviceId === row.remoteDevice!.deviceId)?.entries ?? []
    : storedRowIdentity?.agentDeviceId
      ? remoteDirectories.find(directory => directory.catalog.deviceId === storedRowIdentity.agentDeviceId)?.entries ?? []
      : resolvableEntries;
  const storedFavoriteMatches = (item: MobileModelFavorite): boolean => {
    if (!row || favoriteSource === null || item.providerId !== favoriteSource) return false;
    if (useMergedOriginFavoriteIdentity) {
      if (item.modelId !== storedFavoriteModelId) {
        const originEntry = resolveStoredModelEntry(resolvableEntries, originFavorite.providerId, storedFavoriteModelId);
        const itemEntry = originEntry
          ? resolveStoredModelEntry(resolvableEntries, originFavorite.providerId, item.modelId)
          : undefined;
        if (!originEntry || itemEntry !== originEntry) return false;
      }
    } else if (storedRowIdentity) {
      const concreteEntry = resolveStoredModelEntry(favoriteEntries, storedRowIdentity.providerId, item.modelId);
      const matchesConcrete = item.modelId === storedRowIdentity.modelId
        || (concreteEntry !== undefined && concreteEntry.modelId === storedRowIdentity.modelId);
      if (!matchesConcrete) return false;
    } else if (resolveStoredModelEntry(favoriteEntries, row.entry.providerId, item.modelId) !== row.entry) {
      return false;
    }
    const capability = row.entry.capabilities[item.agent];
    const effort = item.effort
      ? item.effort
      : capability?.defaultEffort ?? capability?.efforts[0] ?? "";
    return sameConfiguration(
      { ...item, providerId: row.config.providerId, modelId: row.config.modelId, effort },
      row.config,
    );
  };
  const matchingFavorite =
    row && favoriteSource !== null
      ? prefs.value.favorites.find(storedFavoriteMatches)
      : undefined;
  // An opened copy keeps its identity when catalog defaults or capability
  // fallbacks change its displayed configuration (notably seeded favorites).
  // Once the user adjusts parameters, the ordinary match rule applies.
  // Hints use this identity. Explicit edits must ignore the copy being edited:
  // a seeded favorite matches its own default and would hide another copy.
  const favoriteToRemove =
    row && originFavorite && sameConfiguration(
      resolveMobileModelConfig(row.entry, {
        favorite: originFavorite,
        fastCapable: row.remoteDevice ? () => true : fastCapable,
      }),
      row.config,
    ) ? originFavorite : matchingFavorite;
  const recommendedConfig =
    row &&
    resolveMobileModelConfig(row.entry, {
      pinned: p.existingSessionRoute ? p.agentKind : undefined,
      fastCapable: row.remoteDevice ? () => true : fastCapable,
    });
  const resetAgents = row
    ? [...new Set([row.config.agent, recommendedConfig!.agent])]
    : [];
  const enginePrefResetTarget = row && !row.remoteDevice
    ? (() => {
        const identity = routedEnginePrefIdentity(row.entry);
        return identity && !identity.agentDeviceId ? identity : null;
      })()
    : null;
  const localCanReset =
    !!row &&
    (!sameConfiguration(row.config, recommendedConfig!) ||
      (enginePrefResetTarget !== null &&
        prefs.value.engines[
          modelKey(enginePrefResetTarget.providerId, enginePrefResetTarget.modelId)
        ] !== undefined) ||
      resetAgents.some((agent) => {
        const capability = row.entry.capabilities[agent];
        if (!capability) return false;
        const memoryTarget = routedAgentMemoryIdentity(row.entry, agent);
        if (!memoryTarget) return false;
        if (memoryTarget.agentDeviceId) {
          return remoteParameterOverride(
            rememberRemote ? remoteAgentModelMemoryFor(memoryTarget.agentDeviceId) : undefined,
            row.entry,
            [agent],
            { providerId: memoryTarget.providerId, modelId: memoryTarget.modelId },
          );
        }
        const effort = p.modelMemory?.getEffort(
          agent,
          memoryTarget.providerId,
          memoryTarget.modelId,
        );
        const fast = p.modelMemory?.getFast(
          agent,
          memoryTarget.providerId,
          memoryTarget.modelId,
        );
        // Session mirrors cannot delete remote preferences. Like Desktop, those
        // accessors restore values; their default-valued echoes are not overrides.
        return (
          (effort !== undefined &&
            (!!p.modelMemory?.clearEffort ||
              effort !==
                (capability.defaultEffort ?? capability.efforts[0] ?? ""))) ||
          (fast !== undefined && (!!p.modelMemory?.clearFast || fast))
        );
      }));
  // 另一台电脑:推荐值以外的档位 / Fast,或已保存的远程记忆覆盖,都可以恢复推荐。
  const canReset = row?.remoteDevice
    ? !sameConfiguration(row.config, recommendedConfig!) ||
      remoteParameterOverride(
        rememberRemote ? remoteAgentModelMemoryFor(row.remoteDevice.deviceId) : undefined,
        row.entry,
        resetAgents,
      )
    : localCanReset;
  const pluginEngineFavoriteWireKey = (engine: MobilePluginEngine): string | null => {
    if (!engine.deviceId) return engine.providerId;
    if (isProviderShareAgentDeviceId(engine.deviceId)) {
      if (!engine.favoriteSource || engine.favoriteSource.providerId !== engine.providerId) return null;
      return providerShareFavoriteWireKey(engine.favoriteSource);
    }
    try {
      return agentDeviceFavoriteSource({
        deviceId: engine.deviceId,
        providerId: engine.providerId,
      });
    } catch {
      return null;
    }
  };
  const activePluginEngine =
    pluginTarget && effectivePluginEngineOptions
      ? effectivePluginEngineOptions.engines.find((engine) => isSamePluginEngineChoice(engine, pluginTarget))
      : undefined;
  const originPluginFavorite = pluginTarget?.uid
    ? prefs.value.favorites.find((item) => item.uid === pluginTarget.uid)
    : undefined;
  const activePluginRow: UnifiedMobilePluginEngineRow | undefined = (() => {
    if (!pluginTarget || !activePluginEngine || !isPluginEngineSelectable(activePluginEngine)) return undefined;
    const isDefault = pluginTarget.modelId === PLUGIN_ENGINE_DEFAULT_MODEL;
    if (isDefault && activePluginEngine.defaultModelAllowed === false) return undefined;
    const model = isDefault
      ? undefined
      : activePluginEngine.models.find((item) => item.id === pluginTarget.modelId);
    if (!isDefault && !model) return undefined;
    const selected =
      isSamePluginEngineChoice(effectivePluginEngineOptions?.active, activePluginEngine) &&
      effectivePluginEngineOptions?.active?.modelId === pluginTarget.modelId;
    const rememberedEffort =
      !originPluginFavorite && !selected
        ? pluginEfforts.get(pluginEffortKey(activePluginEngine, pluginTarget.modelId))
        : undefined;
    const effort = pluginFavoriteEdit
      ? pluginFavoriteEdit.effort
      : pluginTarget.effort !== undefined
        ? pluginTarget.effort
        : originPluginFavorite
          ? resolvePluginEngineEffort(activePluginEngine, pluginTarget.modelId, originPluginFavorite.effort)
          : resolvePluginEngineEffort(
              activePluginEngine,
              pluginTarget.modelId,
              selected ? effectivePluginEngineOptions?.active?.effort : rememberedEffort,
            );
    const choiceKey = pluginEngineChoiceKey(activePluginEngine);
    const deviceLabel = activePluginEngine.deviceId
      ? (activePluginEngine.deviceName ?? activePluginEngine.deviceId)
      : null;
    const quotaLabel = pluginEngineModelQuota(activePluginEngine, pluginTarget.modelId);
    return {
      key: pluginTarget.uid ?? `${choiceKey}#${pluginTarget.modelId}`,
      providerId: activePluginEngine.providerId,
      ...(activePluginEngine.deviceId ? { deviceId: activePluginEngine.deviceId } : {}),
      ...(activePluginEngine.deviceId ? { remoteDevice: { deviceId: activePluginEngine.deviceId, name: deviceLabel! } } : {}),
      modelId: pluginTarget.modelId,
      title: isDefault ? pluginEngineLabels.defaultModel : model!.displayName,
      subtitle: deviceLabel ? `${activePluginEngine.name} · ${deviceLabel}` : activePluginEngine.name,
      ...(quotaLabel ? { quotaLabel } : {}),
      engineName: activePluginEngine.name,
      ...(activePluginEngine.iconDataUrl ? { iconDataUrl: activePluginEngine.iconDataUrl } : {}),
      effort,
      efforts: model ? [...model.efforts] : [],
      ...(model?.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
      effortLabel: effort ? pluginEngineLabels.effort(effort) : "",
      selected: !originPluginFavorite && selected,
      disabled: false,
      ...(originPluginFavorite ? { favorite: originPluginFavorite } : {}),
    };
  })();
  const storedPluginFavoriteTarget = (() => {
    if (!activePluginEngine || !activePluginRow) return null;
    if (!isMobileSourceRouteProviderId(activePluginEngine.providerId)) {
      const source = pluginEngineFavoriteWireKey(activePluginEngine);
      return source ? { source, modelId: activePluginRow.modelId } : null;
    }
    const mergedHit = sourceRoutePluginEngines.hit(activePluginEngine.providerId, activePluginRow.modelId);
    if (!mergedHit) return null;
    const concreteEngine = pluginEngineOptions?.engines.find(
      (engine) =>
        engine.providerId === mergedHit.candidate.providerId
        && (engine.deviceId ?? null) === (mergedHit.candidate.agentDeviceId ?? null),
    );
    const source = concreteEngine ? pluginEngineFavoriteWireKey(concreteEngine) : null;
    return source ? { source, modelId: mergedHit.candidate.model } : null;
  })();
  const pluginFavoriteSource = storedPluginFavoriteTarget?.source ?? null;
  const pluginFavoriteModelId = storedPluginFavoriteTarget?.modelId ?? activePluginRow?.modelId ?? "";
  const pluginFavoriteMatches = (item: MobileModelFavorite): boolean => {
    if (!activePluginRow || !activePluginEngine || pluginFavoriteSource === null) return false;
    if (item.providerId !== pluginFavoriteSource || item.modelId !== pluginFavoriteModelId) return false;
    const itemEffort = resolvePluginEngineEffort(activePluginEngine, activePluginRow.modelId, item.effort);
    return itemEffort === activePluginRow.effort;
  };
  const pluginMatchingFavorite = activePluginRow
    ? prefs.value.favorites.find(pluginFavoriteMatches)
    : undefined;
  const pluginFavoriteToRemove =
    activePluginRow &&
    activePluginEngine &&
    originPluginFavorite &&
    resolvePluginEngineEffort(activePluginEngine, activePluginRow.modelId, originPluginFavorite.effort) ===
      activePluginRow.effort
      ? originPluginFavorite
      : pluginMatchingFavorite;

  useEffect(() => {
    if (target && !row) {
      setTarget(null);
      setFavoriteEdit(null);
    }
  }, [target, row]);
  useEffect(() => {
    if (pluginTarget && !activePluginRow) {
      setPluginTarget(null);
      setPluginFavoriteEdit(null);
    }
  }, [pluginTarget, activePluginRow]);
  const transact = async (
    action: (isCurrent: () => boolean) => Promise<void>,
  ) => {
    if (lock.current || p.disabled || !prefs.ready) return;
    lock.current = true;
    const generation = opening.current;
    const isCurrent = () => generation === opening.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action(isCurrent);
    } catch {
      if (isCurrent()) setError(t("models.unified.saveFailed"));
    } finally {
      // Keep writes serialized across close/reopen until persistence settles.
      // No newer transaction can be unlocked by this completion.
      lock.current = false;
      setBusy(false);
      p.onIdle();
    }
  };
  /**
   * 归组的任务在组那一项里选的行:留在此刻运行的那台(换成那台上这个供应商的 id),只换模型,不把 Agent
   * 挪到组所在电脑(与桌面同口径)。不是这种行返回 null。
   */
  const boundRoute = (
    row: UnifiedMobileRow,
    config: MobileModelConfiguration,
  ): [MobileModelConfiguration, { deviceId: string | null }] | null => {
    const running = groupInfo?.running;
    return boundGroup &&
      running?.providerId &&
      (row.remoteDevice?.deviceId ?? null) === boundGroup.deviceId &&
      row.entry.providerId === boundGroup.providerId
      ? [{ ...config, providerId: running.providerId }, { deviceId: running.deviceId }]
      : null;
  };
  const select = (row: UnifiedMobileRow) => {
    if (row.disabled) return;
    void transact(async (isCurrent) => {
      const mergedHit = !row.remoteDevice
        ? sourceRoutes.hit(row.entry.providerId, row.entry.modelId, row.config.agent)
        : null;
      if (mergedHit) {
        const concreteConfig: MobileModelConfiguration = {
          ...row.config,
          providerId: mergedHit.candidate.providerId,
          modelId: mergedHit.candidate.model,
        };
        if (modelGroupOptions?.onPickMerged) {
          if ((await modelGroupOptions.onPickMerged(mergedHit.route.id, concreteConfig)) !== false && isCurrent()) {
            p.onClose();
          }
          return;
        }
        const applied = await p.unified.onSelect(concreteConfig, {
          deviceId: mergedHit.candidate.agentDeviceId ?? null,
        });
        if (applied && isCurrent()) {
          modelGroupOptions?.onAttach?.(mergedHit.route.id);
          p.onClose();
        }
        return;
      }
      const [config, source] = boundRoute(row, row.config) ?? [
        row.config,
        { deviceId: row.remoteDevice?.deviceId ?? null },
      ];
      if ((await p.unified.onSelect(config, source)) && isCurrent()) {
        modelGroupOptions?.onAttach?.(null);
        p.onClose();
      }
    });
  };
  // 插件引擎行：选中模型时关闭选择器；只改思考深度时留在原地。
  const modelGroupRows = useMemo(
    () => (modelGroupOptions?.rows ?? [])
      .filter((row) => !deferredNeedle || `${row.title} ${row.subtitle}`.toLowerCase().includes(deferredNeedle))
      .map((row) => ({
        ...row,
        selected: row.selected && !fallbackSelected,
        favorited: favoriteModelGroupIds.has(row.id),
      })),
    [modelGroupOptions?.rows, deferredNeedle, fallbackSelected, favoriteModelGroupIds],
  );
  const selectModelGroup = (id: string) => {
    if (!modelGroupOptions) return;
    void transact(async (isCurrent) => {
      const applied = await modelGroupOptions.onSelect(id);
      if (applied !== false && isCurrent()) p.onClose();
    });
  };
  // 在没选中的路由行尾挑一档：选中它并定这一档，面板留在原地(与选中行就地调档一样)，看得到勾移过去。
  const rowEffortOptions = modelGroupOptions?.rowEffort;
  const pickModelGroupEffort = rowEffortOptions
    ? (id: string, effort: string | null) => {
        void transact(async () => {
          await rowEffortOptions.onPick(id, effort);
        });
      }
    : undefined;
  const toggleModelGroupFavorite = (id: string) => {
    if (!prefs.favoritesReady) return;
    void transact(async () => {
      const existing = prefs.value.favorites.find(
        (item) => isModelGroupFavoriteProviderId(item.providerId) && item.modelId === id,
      );
      const favorites = existing
        ? prefs.value.favorites.filter((item) => item.uid !== existing.uid)
        : [
            ...prefs.value.favorites,
            {
              uid: createFavoriteUid(),
              providerId: MODEL_GROUP_FAVORITE_PROVIDER_ID,
              modelId: id,
              agent: MODEL_GROUP_MOBILE_WIRE_AGENT,
              effort: "",
              fast: false as const,
            },
          ];
      await prefs.save({ ...prefs.value, favorites });
    });
  };
  const detachModelGroup = modelGroupOptions?.onDetach
    ? () => {
        const detach = modelGroupOptions.onDetach;
        if (!detach) return;
        void transact(async () => {
          await detach();
        });
      }
    : undefined;
  const selectPluginEngine = (row: UnifiedMobilePluginEngineRow, effort?: PluginEngineEffort) => {
    if (row.disabled || !pluginEngineOptions) return;
    void transact(async (isCurrent) => {
      const nextEffort = effort ?? row.effort ?? undefined;
      const mergedHit = !row.deviceId
        ? sourceRoutePluginEngines.hit(row.providerId, row.modelId)
        : null;
      let applied: boolean | void;
      if (mergedHit) {
        if (modelGroupOptions?.onPickMerged) {
          applied = await modelGroupOptions.onPickMerged(
            mergedHit.route.id,
            {
              agent: p.agentKind,
              providerId: mergedHit.candidate.providerId,
              modelId: mergedHit.candidate.model,
              effort: nextEffort ?? "",
              fast: false,
            },
            effort !== undefined ? { taskEffort: true } : undefined,
          );
        } else {
          const apply = effort !== undefined
            ? (pluginEngineOptions.onConfigure ?? pluginEngineOptions.onSelect)
            : pluginEngineOptions.onSelect;
          applied = await apply({
            providerId: mergedHit.candidate.providerId,
            ...(mergedHit.candidate.agentDeviceId ? { deviceId: mergedHit.candidate.agentDeviceId } : {}),
            modelId: mergedHit.candidate.model,
            ...(nextEffort ? { effort: nextEffort } : {}),
          });
          if (applied !== false && isCurrent()) {
            modelGroupOptions?.onAttach?.(mergedHit.route.id);
          }
        }
      } else {
        const apply = effort !== undefined
          ? (pluginEngineOptions.onConfigure ?? pluginEngineOptions.onSelect)
          : pluginEngineOptions.onSelect;
        applied = await apply({
          providerId: row.providerId,
          ...(row.deviceId ? { deviceId: row.deviceId } : {}),
          modelId: row.modelId,
          ...(nextEffort ? { effort: nextEffort } : {}),
        });
        if (applied !== false && isCurrent()) {
          modelGroupOptions?.onAttach?.(null);
        }
      }
      if (applied !== false && isCurrent()) {
        setPluginEfforts((current) => {
          const key = pluginEffortKey(row, row.modelId);
          if (!current.has(key)) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        if (effort === undefined) p.onClose();
      }
    });
  };
  const quickPluginEngineEffort = (pluginRow: UnifiedMobilePluginEngineRow, effort: PluginEngineEffort) => {
    if (pluginRow.disabled || pluginRow.favorite || !pluginRow.efforts.includes(effort)) return;
    if (pluginRow.selected) {
      selectPluginEngine(pluginRow, effort);
      return;
    }
    if (lock.current || p.disabled) return;
    setPluginEfforts((current) => new Map(current).set(pluginEffortKey(pluginRow, pluginRow.modelId), effort));
  };
  const openPluginEngineOptions = (pluginRow: UnifiedMobilePluginEngineRow) => {
    if (lock.current || pluginRow.disabled) return;
    setTarget(null);
    setFavoriteEdit(null);
    setPluginFavoriteEdit(null);
    setNotice(null);
    setError(null);
    setPluginTarget({
      providerId: pluginRow.providerId,
      ...(pluginRow.deviceId ? { deviceId: pluginRow.deviceId } : {}),
      modelId: pluginRow.modelId,
      uid: pluginRow.favorite?.uid,
      ...(pluginRow.favorite ? { effort: pluginRow.effort } : {}),
    });
  };
  const changePluginEngineEffort = (nextEffort: PluginEngineEffort) => {
    if (!activePluginRow || !activePluginEngine || !pluginEngineOptions) return;
    if (pluginFavoriteEdit) {
      if (!lock.current && !p.disabled) {
        setPluginFavoriteEdit({ ...pluginFavoriteEdit, effort: nextEffort });
      }
      return;
    }
    const key = pluginEffortKey(activePluginRow, activePluginRow.modelId);
    const liveFavorite =
      !!originPluginFavorite &&
      isSamePluginEngineChoice(effectivePluginEngineOptions?.active, activePluginRow) &&
      effectivePluginEngineOptions?.active?.modelId === activePluginRow.modelId &&
      resolvePluginEngineEffort(activePluginEngine, activePluginRow.modelId, effectivePluginEngineOptions?.active?.effort) ===
        activePluginRow.effort;
    const savedNotice = t(
      pluginTarget?.uid && pluginFavoriteToRemove
        ? "models.unified.originalFavoriteKept"
        : "models.unified.parametersSaved",
    );
    if (activePluginRow.selected || liveFavorite) {
      void transact(async (isCurrent) => {
        const mergedHit = !activePluginRow.deviceId
          ? sourceRoutePluginEngines.hit(activePluginRow.providerId, activePluginRow.modelId)
          : null;
        let applied: boolean | void;
        if (mergedHit && modelGroupOptions?.onPickMerged) {
          applied = await modelGroupOptions.onPickMerged(
            mergedHit.route.id,
            {
              agent: p.agentKind,
              providerId: mergedHit.candidate.providerId,
              modelId: mergedHit.candidate.model,
              effort: nextEffort,
              fast: false,
            },
            { taskEffort: true },
          );
        } else {
          const configurePlugin = pluginEngineOptions.onConfigure ?? pluginEngineOptions.onSelect;
          applied = await configurePlugin({
            providerId: mergedHit ? mergedHit.candidate.providerId : activePluginRow.providerId,
            ...((mergedHit ? mergedHit.candidate.agentDeviceId : activePluginRow.deviceId)
              ? { deviceId: mergedHit ? mergedHit.candidate.agentDeviceId : activePluginRow.deviceId }
              : {}),
            modelId: mergedHit ? mergedHit.candidate.model : activePluginRow.modelId,
            effort: nextEffort,
          });
          if (applied !== false && isCurrent()) {
            modelGroupOptions?.onAttach?.(mergedHit ? mergedHit.route.id : null);
          }
        }
        if (applied !== false && isCurrent()) {
          setPluginEfforts((current) => {
            if (!current.has(key)) return current;
            const next = new Map(current);
            next.delete(key);
            return next;
          });
          setPluginTarget((current) => (current ? { ...current, effort: nextEffort } : current));
          setNotice(savedNotice);
        }
      });
      return;
    }
    if (lock.current || p.disabled) return;
    setPluginEfforts((current) => {
      const next = new Map(current);
      next.set(key, nextEffort);
      return next;
    });
    setPluginTarget((current) => (current ? { ...current, effort: nextEffort } : current));
    setNotice(savedNotice);
  };
  const detailRow = row;
  /**
   * 改一行的配置。`quickRow`：从列表里那一行行尾的强度按钮就地调(2026-12-01 用户裁决，与 Desktop 的行尾强度标相同)——
   * 不打开详情页、不选中这一行、不收面板；正在用的那一行直接生效，其它行只改那一行的预设。不给时改的是详情页打开的那一行。
   */
  const change = (config: MobileModelConfiguration, reset = false, quickRow?: UnifiedMobileRow) => {
    const row = quickRow ?? detailRow;
    if (!row) return;
    // 详情页才有的东西(从收藏打开的那份副本、提示语)：就地调时不碰。
    const detail = !quickRow;
    if (detail && favoriteEdit) {
      if (!lock.current && !p.disabled)
        setFavoriteEdit({ ...favoriteEdit, config });
      return;
    }
    const remoteDevice = row.remoteDevice;
    if (remoteDevice) {
      // 正在用的那行（含与当前配置一致的远程收藏）直接生效。effort / Fast 记在这台远程电脑自己的记忆里,
      // 不写被控电脑的引擎偏好或本机模型记忆。引擎调整仍只留在这次打开期间。
      const key = row.key;
      const canonicalKey = `remote:${remoteDevice.deviceId}:${modelKey(row.entry.providerId, row.entry.modelId)}`;
      const remoteDirectory = remoteDirectories.find(
        (directory) => directory.catalog.deviceId === remoteDevice.deviceId,
      );
      const remoteLive =
        selectedDeviceId === remoteDevice.deviceId &&
        remoteDirectory?.sourceId != null
          ? { ...selection, providerId: remoteDirectory.sourceId }
          : undefined;
      const shouldApplyLive =
        row.selected ||
        (!otherChoiceActive && !!row.favorite && !!remoteLive && sameConfiguration(row.config, remoteLive));
      void transact(async (isCurrent) => {
        if (
          shouldApplyLive &&
          !(await (p.unified.onConfigure ?? p.unified.onSelect)(
            ...(boundRoute(row, config) ?? [config, { deviceId: remoteDevice.deviceId }]),
          ))
        )
          return;
        if (!isCurrent()) return;
        if (rememberRemote) {
          rememberRemoteParameters(
            remoteAgentModelMemoryFor(remoteDevice.deviceId),
            row.entry,
            config,
            resetAgents,
            reset,
          );
        }
        // 从收藏打开的详情显示的是那份副本(target.config),与本机收藏一样跟着调整走;原收藏不变。
        if (detail) {
          if (target?.config) setTarget({ ...target, config });
          setNotice(
            t(
              reset
                ? "models.unified.restoredHint"
                : favoriteToRemove
                  ? "models.unified.originalFavoriteKept"
                  : "models.unified.parametersSaved",
            ),
          );
        }
        if (shouldApplyLive && !reset) return;
        setRemoteConfigs((current) => {
          const next = new Map(current);
          if (reset) {
            next.delete(key);
            next.delete(canonicalKey);
          } else next.set(canonicalKey, config);
          return next;
        });
      });
      return;
    }
    // 被控电脑自己的组那一项(任务归它、此刻在组里别的电脑上运行)里的行同样留在那台；
    // 合并后的供应商条目(sroute:)按展开路由挑源或映射到真实成员。
    const apply = async (next: MobileModelConfiguration) => {
      const mergedHit = sourceRoutes.hit(row.entry.providerId, row.entry.modelId, next.agent);
      if (mergedHit) {
        const concreteConfig: MobileModelConfiguration = {
          ...next,
          providerId: mergedHit.candidate.providerId,
          modelId: mergedHit.candidate.model,
        };
        if (modelGroupOptions?.onPickMerged) {
          if (!reset && sameConfiguration(next, row.config)) return true;
          const effortChanged = !reset && next.effort && next.effort !== row.config.effort;
          const speedOnly = !reset && next.fast !== row.config.fast
            && next.effort === row.config.effort && next.agent === row.config.agent;
          return (await modelGroupOptions.onPickMerged(
            mergedHit.route.id,
            concreteConfig,
            effortChanged ? { taskEffort: true } : speedOnly ? { speedOnly: true } : undefined,
          )) !== false;
        }
        const configure = p.unified.onConfigure ?? p.unified.onSelect;
        const ok = await configure(concreteConfig, { deviceId: mergedHit.candidate.agentDeviceId ?? null });
        if (ok) modelGroupOptions?.onAttach?.(mergedHit.route.id);
        return ok;
      }
      const routed = boundRoute(row, next);
      const configure = p.unified.onConfigure ?? p.unified.onSelect;
      const ok = await (routed ? configure(...routed) : configure(next));
      if (ok && !p.existingSessionRoute) modelGroupOptions?.onAttach?.(null);
      return ok;
    };
    void transact(async (isCurrent) => {
      const previousConfig =
        !otherChoiceActive && row.favorite && sameConfiguration(row.config, live)
          ? live
          : row.selected
            ? selection
            : undefined;
      if (previousConfig && !(await apply(config))) return;
      // Selection can await remote work or a confirmation. Do not begin another
      // write for a panel that closed or changed its binding while waiting.
      if (!isCurrent()) return;
      try {
        const enginePrefStored = routedEnginePrefIdentity(row.entry);
        if (enginePrefStored && !enginePrefStored.agentDeviceId) {
          const engines = { ...prefs.value.engines };
          const key = modelKey(enginePrefStored.providerId, enginePrefStored.modelId);
          if (reset) delete engines[key];
          else engines[key] = config.agent;
          await prefs.save({ ...prefs.value, engines }, reset ? { removeEngineKey: key } : undefined);
        }
        if (reset) {
          // Reset the model's overrides, including the previous engine's
          // parameters. Other models and saved favorite copies stay intact.
          for (const agent of resetAgents) {
            const capability = row.entry.capabilities[agent];
            if (!capability) continue;
            const memoryTarget = routedAgentMemoryIdentity(row.entry, agent);
            if (!memoryTarget) continue;
            if (memoryTarget.agentDeviceId) {
              if (!rememberRemote) continue;
              const memory = remoteAgentModelMemoryFor(memoryTarget.agentDeviceId);
              memory.clearEffort?.(agent, memoryTarget.providerId, memoryTarget.modelId);
              memory.clearFast?.(agent, memoryTarget.providerId, memoryTarget.modelId);
            } else {
              const effort =
                capability.defaultEffort ?? capability.efforts[0] ?? "";
              if (p.modelMemory?.clearEffort)
                p.modelMemory.clearEffort(agent, memoryTarget.providerId, memoryTarget.modelId);
              else if (effort)
                p.modelMemory?.setEffort(
                  agent,
                  memoryTarget.providerId,
                  memoryTarget.modelId,
                  effort,
                );
              if (p.modelMemory?.clearFast)
                p.modelMemory.clearFast(agent, memoryTarget.providerId, memoryTarget.modelId);
              else
                p.modelMemory?.setFast(agent, memoryTarget.providerId, memoryTarget.modelId, false);
            }
          }
        } else {
          const memoryTarget = routedAgentMemoryIdentity(row.entry, config.agent);
          if (memoryTarget) {
            if (memoryTarget.agentDeviceId) {
              if (rememberRemote) {
                const memory = remoteAgentModelMemoryFor(memoryTarget.agentDeviceId);
                if (config.effort) memory.setEffort(config.agent, memoryTarget.providerId, memoryTarget.modelId, config.effort);
                memory.setFast(config.agent, memoryTarget.providerId, memoryTarget.modelId, config.fast);
              }
            } else {
              if (config.effort)
                p.modelMemory?.setEffort(
                  config.agent,
                  memoryTarget.providerId,
                  memoryTarget.modelId,
                  config.effort,
                );
              p.modelMemory?.setFast(
                config.agent,
                memoryTarget.providerId,
                memoryTarget.modelId,
                config.fast,
              );
            }
          }
        }
        if (!isCurrent() || !detail) return;
        if (target?.config) setTarget({ ...target, config });
        setNotice(
          t(
            reset
              ? "models.unified.restoredHint"
              : favoriteToRemove
                ? "models.unified.originalFavoriteKept"
                : "models.unified.parametersSaved",
          ),
        );
      } catch (error) {
        if (previousConfig && isCurrent()) await apply(previousConfig);
        throw error;
      }
    });
  };
  const cap = row?.entry.capabilities[row.config.agent];
  const provider =
    row &&
    (sourceRemoteCatalog?.providers ?? displayProviders).find(
      (item) => item.id === row.entry.providerId,
    );
  const price = row
    ? presentPickerPrice({
        pricing: p.pricing ?? null,
        provider: provider ?? null,
        modelId: row.config.modelId,
        agentKind: row.config.agent,
      })
    : null;
  // 来源页:其他电脑的供应商按电脑分块(一个都没开放的电脑没有行,整块不出现)。
  function mixedQuota(providerId: string): UnifiedMobileQuota | undefined {
    const balance = mixedBalances.get(providerId);
    if (!balance || balance.left === null) return undefined;
    const summary = t("session.menu.usage.remaining", { percent: balance.left });
    const expiringSummary = summarizePoolExpiring(balance.expiring, balance.pool);
    const soon = expiringSummary?.poolPercent ?? null;
    const sorted = sortExpiring(balance.expiring);
    const more = sorted.length - Math.min(sorted.length, EXPIRING_ROWS);
    const used = balance.members.filter((member) => !member.off && member.left !== null);
    const notes = balance.members
      .filter((member) => member.off || member.left === null)
      .map((member) => t("models.unified.mixed.memberNote", {
        name: member.name,
        note: t(member.off ? "models.unified.mixed.off" : "models.unified.mixed.unreadable"),
      }));
    const expiringBaseTitle = sorted.length ? t("models.unified.mixed.expiringTitle", { count: sorted.length }) : undefined;
    const expiringTotalSuffix =
      expiringSummary !== null && balance.pool && (balance.pool.measuredMemberCount >= 2 || expiringSummary.tokens !== null)
        ? expiringSummary.tokens !== null
          ? t("models.unified.mixed.expiringTotalTokens", {
              percent: expiringSummary.poolPercent,
              tokens: formatCapacityTokens(expiringSummary.tokens),
            })
          : t("models.unified.mixed.expiringTotal", { percent: expiringSummary.poolPercent })
        : null;
    const expiringTitle = expiringBaseTitle && expiringTotalSuffix
      ? `${expiringBaseTitle} · ${expiringTotalSuffix}`
      : expiringBaseTitle;
    const pool = balance.pool ?? null;
    const poolRecoveryTarget = poolRecoveryTargetPercent(pool, now);
    const cycleRemaining =
      poolRecoveryTarget !== null && poolRecoveryTarget > balance.left + 1
        ? poolRecoveryTarget
        : undefined;
    const shortThrottled = pool?.shortThrottled === true;
    const tokensText =
      pool?.totalUsableTokens != null && pool.totalFullTokens != null
        ? t("models.unified.mixed.tokensRemaining", {
            remaining: formatCapacityTokens(pool.totalUsableTokens),
            total: formatCapacityTokens(pool.totalFullTokens),
          })
        : null;
    const poolMemberByKey = new Map((pool?.members ?? []).map((member) => [member.id, member]));
    const poolMemberByName = new Map((pool?.members ?? []).map((member) => [member.name, member]));
    const nextWave = pool?.recovery.nextWave ?? null;
    const recoveryHint =
      nextWave !== null && nextWave.deltaPercent >= 5 && (shortThrottled || balance.left <= 30)
        ? (() => {
            const duration = formatQuotaResetCountdown(Math.round(nextWave.atMs / 1000), now, t);
            if (!duration) return null;
            const target =
              pool
                ? (projectPoolPercentAt(pool, nextWave.atMs, now) ?? nextWave.projectedPercent)
                : nextWave.projectedPercent;
            return `${duration} → ${target}%`;
          })()
        : null;
    const headerSummaryParts = [
      summary,
      shortThrottled && pool?.cycleRemainingPercent != null && pool.cycleRemainingPercent > balance.left + 1
        ? t("models.unified.mixed.cycleRemaining", { percent: pool.cycleRemainingPercent })
        : null,
      tokensText,
      recoveryHint,
      soon !== null ? t("models.unified.mixed.expiringShort") : null,
    ].filter(Boolean);
    return {
      remaining: balance.left,
      ...(cycleRemaining !== undefined ? { cycleRemaining } : {}),
      summary,
      ...(expiringTitle ? { resetDescription: expiringTitle } : {}),
      mixed: {
        ...(soon !== null ? { expiringLeft: soon } : {}),
        ...(cycleRemaining !== undefined ? { cycleRemaining } : {}),
      },
      // 一行一件事：一共剩多少 → 逐个成员(只有一个成员时那个数就是它自己，不再写一遍) → 可以尽情用的额度(最先回满的几份) → 没在用或读不到的。
      label: [
        headerSummaryParts.join(" · "),
        ...(used.length >= 2
          ? used.map((member) => {
              const pm = poolMemberByKey.get(member.key) ?? poolMemberByName.get(member.name) ?? null;
              const share =
                pool?.hasWeightedCapacity && pm && pm.sharePercent > 0
                  ? t("models.unified.mixed.memberShare", { percent: pm.sharePercent })
                  : null;
              const memberCycle =
                pm?.cycleRemainingPercent != null && pm.cycleRemainingPercent > member.left! + 1
                  ? t("models.unified.mixed.cycleRemaining", { percent: pm.cycleRemainingPercent })
                  : null;
              return [member.name, share, `${member.left}%`, memberCycle].filter(Boolean).join(" · ");
            })
          : []),
        ...(expiringTitle ? [
          expiringTitle,
          ...sorted.slice(0, EXPIRING_ROWS).map((item) => [
            item.name,
            `${item.remaining}%`,
            t("models.unified.quotaResetIn", { duration: formatQuotaResetCountdown(item.resetsAt, now, t) ?? t("models.unified.quotaResetSoon") }),
          ].join(" · ")),
          ...(more > 0 ? [t("models.unified.mixed.expiringMore", { count: more })] : []),
        ] : []),
        ...(notes.length ? [notes.join(" · ")] : []),
      ].join("\n"),
    };
  }
  function poolQuota(providerId: string, deviceId?: string): UnifiedMobileQuota | undefined {
    const cacheKey = `${deviceId ?? ""}\0${providerId}`;
    if (poolQuotaCache.has(cacheKey)) return poolQuotaCache.get(cacheKey);
    const computed = computePoolQuota(providerId, deviceId);
    poolQuotaCache.set(cacheKey, computed);
    return computed;
  }
  function computePoolQuota(providerId: string, deviceId?: string): UnifiedMobileQuota | undefined {
    const mixed = deviceId ? undefined : mixedQuota(providerId);
    if (mixed) return mixed;
    const quota = accountQuotaOf(providerId, deviceId);
    if (!quota?.members?.length) return undefined;
    const weightedPool = computeWeightedQuotaPool(
      quota.members.map((member, index) => ({
        id: member.id ?? String(index),
        dedupeKey: member.accountKey,
        name: member.accountIdentity ?? t('models.unified.accountFallback', { index: index + 1 }),
        family: member.source === 'codex' ? 'openai' : member.source === 'claude' ? 'anthropic' : member.source,
        plan: member.plan ?? null,
        capacity: member.capacity,
        ...(member.usage ? { usage: member.usage } : { remainingPercent: member.remaining ?? null }),
      })),
      now,
    );
    const extractedMembers = quota.members.map((member) =>
      member.usage ? extractAccountQuotaState({ usage: member.usage }, now) : null,
    );
    // The pool leaves out accounts it cannot read, so positions do not line up: match by id in O(1).
    const weightedMemberById = new Map(weightedPool.members.map((item) => [item.id, item]));
    const weightedMemberOf = (index: number) => {
      const id = quota.members![index]!.id ?? String(index);
      return weightedMemberById.get(id);
    };
    // What each row shows: usable now, or the cycle while another account can still run.
    const shownRemaining = quota.members.map((member, index) => {
      const ext = extractedMembers[index];
      if (ext !== null) {
        return Math.round(weightedPool.shortThrottled ? ext.usableNowPercent : ext.cycleRemainingPercent);
      }
      return weightedPool.shortThrottled
        ? (member.remaining ?? null)
        : (member.cycleRemaining ?? member.remaining ?? null);
    });
    // "Use freely" reads the cycle: its remaining and its own reset, never the 5h countdown.
    const overviewInputs = quota.members.map((member, index) => {
      const ext = extractedMembers[index];
      const cycle = ext !== null
        ? {
            remaining: Math.round(ext.cycleRemainingPercent),
            resetsAt: ext.mainWindow && ext.mainWindow.resetsAtMs !== null ? ext.mainWindow.resetsAtMs / 1000 : null,
          }
        : member.remaining === undefined
          ? { remaining: null, resetsAt: null }
          : mobileCycleQuota({ ...member, remaining: member.remaining, resetsAt: member.resetsAt ?? null });
      const weighted = weightedMemberOf(index);
      return { ...cycle, weight: weighted?.share ?? 1, usableRemaining: weighted?.usableNowPercent ?? null };
    });
    const overview = subscriptionQuotaOverview(overviewInputs, now);
    const average = overview.average === null ? null : (weightedPool.usableNowPercent ?? overview.average);
    const poolRecoveryTarget = poolRecoveryTargetPercent(weightedPool, now);
    const cycleRemaining =
      poolRecoveryTarget !== null && average != null && poolRecoveryTarget > average + 1
        ? poolRecoveryTarget
        : undefined;
    const summary = average === null ? t('models.unified.quotaUpdating')
      : t('models.unified.quotaAverage', { percent: average });
    const members = quota.members.map((member, index) => {
      const ext = extractedMembers[index];
      const wm = weightedMemberOf(index);
      const resetSoon = overview.members[index].resetSoon;
      // A cycle reading must not borrow the short window's deadline or duration cap.
      const showCycleCountdown = resetSoon || !weightedPool.shortThrottled;
      const memberResetsAt = showCycleCountdown ? overviewInputs[index]!.resetsAt : member.resetsAt;
      const cycleWindowMinutes = ext?.mainWindow?.windowMinutes ?? (member.shortThrottled ? null : member.windowMinutes);
      const countdownWindowMinutes = showCycleCountdown ? cycleWindowMinutes : member.windowMinutes;
      const memberRemaining = overview.members[index].remaining === null ? null : shownRemaining[index]!;
      const memberCycle = !weightedPool.shortThrottled || memberRemaining !== 0
        ? undefined
        : wm
          ? (memberRecoveryTargetPercent(wm, now) ?? undefined)
          : member.shortThrottled && member.cycleRemaining !== undefined && member.cycleRemaining > 1
            ? member.cycleRemaining
            : undefined;
      const share =
        weightedPool.hasWeightedCapacity && wm && wm.sharePercent > 0
          ? t('models.unified.mixed.memberShare', { percent: wm.sharePercent })
          : null;
      return {
        remaining: memberRemaining ?? undefined,
        ...(memberCycle !== undefined ? { cycleRemaining: memberCycle } : {}),
        label: [
          member.accountIdentity ?? t('models.unified.accountFallback', { index: index + 1 }),
          share,
          memberRemaining === null ? '—' : t('session.menu.usage.remaining', { percent: memberRemaining }),
          memberCycle !== undefined ? t('models.unified.mixed.cycleRemaining', { percent: memberCycle }) : null,
          resetSoon ? t('models.unified.quotaResetSoon') : null,
          memberResetsAt
            ? formatQuotaResetCountdown(memberResetsAt, now, t, countdownWindowMinutes)
            : null,
        ].filter(Boolean).join(' · '),
      };
    });
    const nextReset = overview.nextResetIndex === null ? null : overviewInputs[overview.nextResetIndex]!;
    const resetDescription = nextReset && overview.reset ? [
      t('models.unified.quotaResetIn', { duration: formatQuotaResetCountdown(nextReset.resetsAt!, now, t) }),
      t('session.menu.usage.remaining', { percent: overview.reset.remaining }),
    ].filter(Boolean).join(' · ') : undefined;
    const expiringItems = quota.members.flatMap((member, index) => {
      const mOverview = overview.members[index];
      if (!mOverview.resetSoon) return [];
      return [{
        key: member.id ?? String(index),
        remaining: mOverview.reminderRemaining,
      }];
    });
    const expiringPoolPercent = expiringItems.length > 0
      ? summarizePoolExpiring(expiringItems, weightedPool)?.poolPercent
      : undefined;
    const tokensText =
      weightedPool.totalUsableTokens != null && weightedPool.totalFullTokens != null
        ? t("models.unified.mixed.tokensRemaining", {
            remaining: formatCapacityTokens(weightedPool.totalUsableTokens),
            total: formatCapacityTokens(weightedPool.totalFullTokens),
          })
        : null;
    const headerSummary = [
      summary,
      weightedPool.shortThrottled && weightedPool.cycleRemainingPercent != null && average != null && weightedPool.cycleRemainingPercent > average + 1
        ? t("models.unified.mixed.cycleRemaining", { percent: weightedPool.cycleRemainingPercent })
        : null,
      tokensText,
    ].filter(Boolean).join(' · ');
    return {
      remaining: average ?? undefined,
      ...(cycleRemaining !== undefined ? { cycleRemaining } : {}),
      summary,
      reset: overview.reset ?? undefined,
      resetParts: t('models.unified.quotaResetIn', { duration: '{time}' }).split('{time}'),
      resetDescription,
      resetSoon: overview.resetSoonCount > 0,
      ...(expiringPoolPercent !== undefined || cycleRemaining !== undefined
        ? { mixed: { ...(expiringPoolPercent !== undefined ? { expiringLeft: expiringPoolPercent } : {}), ...(cycleRemaining !== undefined ? { cycleRemaining } : {}) } }
        : {}),
      members,
      label: [
        headerSummary,
        ...members.map(member => member.label),
        t('models.unified.quotaAverageHint'),
        overview.resetSoonCount ? t('models.unified.quotaResetHint') : null,
      ].filter(Boolean).join('\n'),
    };
  }
  const sourceQuota = (providerId: string, deviceId?: string): UnifiedMobileQuota | undefined => {
    const cacheKey = `${deviceId ?? ""}\0${providerId}`;
    if (sourceQuotaCache.has(cacheKey)) return sourceQuotaCache.get(cacheKey);
    const pool = poolQuota(providerId, deviceId);
    if (pool) {
      sourceQuotaCache.set(cacheKey, pool);
      return pool;
    }
    const quota = accountQuotaOf(providerId, deviceId);
    const computed = quota?.remaining === undefined ? undefined : {
      remaining: quota.remaining,
      ...(quota.shortThrottled && quota.cycleRemaining !== undefined ? { cycleRemaining: quota.cycleRemaining } : {}),
      label: [
        (quota.resetsAt ? formatQuotaResetCountdown(quota.resetsAt, now, t, quota.windowMinutes ?? null) : null)
          ?? t("session.menu.usage.week"),
        t("session.menu.usage.remaining", { percent: quota.remaining }),
        quota.shortThrottled && quota.cycleRemaining !== undefined
          ? t("models.unified.mixed.cycleRemaining", { percent: quota.cycleRemaining })
          : null,
      ].filter(Boolean).join(" · "),
    };
    sourceQuotaCache.set(cacheKey, computed);
    return computed;
  };
  const {
    viewFilters,
    mergedBuiltInProviders,
    mergedPluginFilters,
    mergedRouteFilterIds,
    offlineShareFilterIds,
    allFilterIds,
  } = useMemo(() => {
    const remoteFilters = remoteDirectories.flatMap(({ catalog }) => {
      const listedIds = remoteListedProviderIdsByCatalog.get(catalog);
      if (!listedIds?.size) return [];
      return catalog.providers
        .filter((provider) => !hiddenSources.has(remoteFilterId(catalog.deviceId, provider.id))
          && listedIds.has(provider.id))
        .map((provider) => ({
          id: remoteFilterId(catalog.deviceId, provider.id),
          label: remoteProviderLabel(catalog, provider.id),
          quota: sourceQuota(provider.id, catalog.deviceId),
          sourceUnavailableReason: catalog.offline ? undefined : sourceUnavailableReason(provider, catalog.deviceId),
          providerMark: {
            providerId: provider.id,
            name: provider.name,
            routing: provider.routing,
            logoKind: provider.logoKind,
            customIcon: provider.customIcon,
          },
          remote: {
            deviceId: catalog.deviceId,
            deviceName: catalog.name,
            providerLabel: remoteProviderName(catalog, provider.id),
          },
        }));
    });
    const visiblePluginEnginesForSources = standalonePluginEngines.filter((engine) => {
      const active = isSamePluginEngineChoice(effectivePluginEngineOptions?.active, engine) ? effectivePluginEngineOptions?.active : null;
      if ((!isPluginEngineSelectable(engine) || engine.hidden) && !active) return false;
      return pluginEngineModelRows(engine, active?.modelId).length > 0;
    });
    const builtMergedPluginFilters: UnifiedMobilePickerViewProps["filters"] = [];
    const builtLocalPluginFilters: UnifiedMobilePickerViewProps["filters"] = [];
    const builtRemotePluginFilters: (UnifiedMobilePickerViewProps["filters"][number] & {
      remote: NonNullable<UnifiedMobilePickerViewProps["filters"][number]["remote"]>;
    })[] = [];
    for (const engine of visiblePluginEnginesForSources) {
      const choiceKey = pluginEngineChoiceKey(engine);
      const isMergedPlugin = !engine.deviceId && isMobileSourceRouteProviderId(engine.providerId);
      const localMixedPlugin = !engine.deviceId ? mixedQuota(engine.providerId) : undefined;
      const filterQuota: UnifiedMobileQuota | undefined = localMixedPlugin
        ?? (() => {
            const quota = pluginEngineQuotaOf(choiceKey);
            return quota
              ? {
                  ...(quota.remaining !== undefined ? { remaining: quota.remaining } : {}),
                  ...(quota.cycleRemaining !== undefined ? { cycleRemaining: quota.cycleRemaining } : {}),
                  label: quota.sourceLabel ?? quota.summary,
                }
              : undefined;
          })();
      const pluginEngineMark = {
        name: engine.name,
        ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
        ...(isMergedPlugin ? { routed: true } : {}),
      };
      const id = pluginEngineFilterId(engine.providerId, engine.deviceId);
      if (engine.deviceId) {
        const deviceName = engine.deviceName ?? engine.deviceId;
        builtRemotePluginFilters.push({
          id,
          label: t("models.unified.remoteProvider", { provider: engine.name, device: deviceName }),
          ...(filterQuota ? { quota: filterQuota } : {}),
          pluginEngineMark,
          remote: {
            deviceId: engine.deviceId,
            deviceName,
            providerLabel: engine.name,
          },
        });
      } else if (isMergedPlugin) {
        builtMergedPluginFilters.push({
          id,
          label: engine.name,
          ...(filterQuota ? { quota: filterQuota } : {}),
          pluginEngineMark,
          routeBlock: true as const,
        });
      } else {
        builtLocalPluginFilters.push({
          id,
          label: engine.name,
          ...(filterQuota ? { quota: filterQuota } : {}),
          pluginEngineMark,
        });
      }
    }
    const builtOfflineShareFilterIds = new Set<string>();
    const remoteFiltersByDevice = new Map<string, typeof remoteFilters>();
    for (const item of remoteFilters) {
      const bucket = remoteFiltersByDevice.get(item.remote.deviceId);
      if (bucket) bucket.push(item);
      else remoteFiltersByDevice.set(item.remote.deviceId, [item]);
    }
    const builtSourceFilters = remoteCatalogs.flatMap((catalog) => {
      const listed = remoteFiltersByDevice.get(catalog.deviceId) ?? [];
      const share = catalog.shareSource;
      if (!share) return listed;
      if (
        isPluginEngineProviderId(share.providerId) &&
        builtRemotePluginFilters.some(
          (item) => item.remote.deviceId === catalog.deviceId && item.id === pluginEngineFilterId(share.providerId, catalog.deviceId),
        )
      ) {
        return listed;
      }
      const id = remoteFilterId(catalog.deviceId, share.providerId);
      if (hiddenSources.has(id) || listed.some((item) => item.id === id)) return listed;
      if (share.offline) builtOfflineShareFilterIds.add(id);
      const provider = catalog.providers.find((item) => item.id === share.providerId);
      return [...listed, {
        id,
        label: provider
          ? remoteProviderLabel(catalog, provider.id)
          : t("models.unified.remoteProvider", { provider: share.providerLabel, device: catalog.name }),
        providerMark: provider
          ? {
              providerId: provider.id,
              name: provider.name,
              routing: provider.routing,
              logoKind: provider.logoKind,
              customIcon: provider.customIcon,
            }
          : { providerId: share.providerId, name: share.providerLabel },
        remote: {
          deviceId: catalog.deviceId,
          deviceName: catalog.name,
          providerLabel: provider ? remoteProviderName(catalog, provider.id) : share.providerLabel,
        },
      }];
    });
    const listedProviders = displayProviders.filter((provider) =>
      !hiddenSources.has(provider.id) && listedLocalProviderIds.has(provider.id));
    const providerFilter = (provider: ProviderView): UnifiedMobilePickerViewProps["filters"][number] => ({
      id: provider.id,
      label: providerName(provider.id),
      quota: sourceQuota(provider.id),
      sourceUnavailableReason: isMobileSourceRouteProviderId(provider.id)
        ? undefined
        : sourceUnavailableReason(provider, null),
      providerMark: {
        providerId: provider.id,
        name: provider.name,
        routing: provider.routing,
        logoKind: provider.logoKind,
        customIcon: provider.customIcon,
        ...(isMobileSourceRouteProviderId(provider.id) ? { routed: true } : {}),
      },
      ...(isMobileSourceRouteProviderId(provider.id) ? { routeBlock: true as const } : {}),
    });
    const builtMergedBuiltInProviders = listedProviders.filter((provider) => isMobileSourceRouteProviderId(provider.id));
    const builtMergedRouteFilterIds = new Set([
      ...builtMergedBuiltInProviders.map((provider) => provider.id),
      ...builtMergedPluginFilters.map((item) => item.id),
    ]);
    const builtLocalFilters: UnifiedMobilePickerViewProps["filters"] = [
      { id: "all", label: t("models.unified.all") },
      ...(modelGroupOptions?.rows.length || modelGroupOptions?.managedMeta || builtMergedRouteFilterIds.size
        ? [{ id: MODEL_GROUPS_FILTER_ID, label: t("models.modelGroups.routing"), routeBlock: true as const }]
        : []),
      ...builtLocalPluginFilters,
      ...listedProviders.filter((provider) => !isMobileSourceRouteProviderId(provider.id)).map(providerFilter),
    ];
    const builtViewFilters = [
      ...builtLocalFilters,
      ...builtSourceFilters,
      ...builtRemotePluginFilters,
    ];
    const builtAllFilterIds = new Set([
      ...builtLocalFilters.map((item) => item.id),
      ...builtMergedRouteFilterIds,
      ...builtSourceFilters.map((item) => item.id),
      ...builtRemotePluginFilters.map((item) => item.id),
    ]);
    return {
      viewFilters: builtViewFilters,
      mergedBuiltInProviders: builtMergedBuiltInProviders,
      mergedPluginFilters: builtMergedPluginFilters,
      mergedRouteFilterIds: builtMergedRouteFilterIds,
      offlineShareFilterIds: builtOfflineShareFilterIds,
      allFilterIds: builtAllFilterIds,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    remoteDirectories,
    remoteListedProviderIdsByCatalog,
    remoteCatalogs,
    hiddenSources,
    displayProviders,
    listedLocalProviderIds,
    standalonePluginEngines,
    effectivePluginEngineOptions?.active,
    modelGroupOptions?.rows.length,
    modelGroupOptions?.managedMeta,
    sourceQuotaCache,
    pluginEngineQuotas,
    mixedBalances,
    providerGroups,
    unavailableBaseByRemoteSource,
    p.existingSessionRoute,
    groupInfo,
    p.unified.remote?.hostDeviceName,
    now,
    i18n?.language,
    t,
  ]);
  const selectedCatalogStatus = selectedCatalog?.status;
  // 那台被收进组里时同样先停在它上面,随即按 shownFilter 改看组那一项。
  const selectedRemoteFilter =
    selectedDeviceId && selectedSourceId
      ? remoteFilterId(selectedDeviceId, selectedSourceId)
      : null;
  const boundFilter = boundGroup ? groupFilterOf(boundGroup) : null;
  const selectedPluginFilter = effectivePluginEngineOptions?.active
    ? pluginEngineFilterId(effectivePluginEngineOptions.active.providerId, effectivePluginEngineOptions.active.deviceId)
    : null;
  const initialSelectionSource = (() => {
    if (modelGroupActive) return allFilterIds.has(MODEL_GROUPS_FILTER_ID) ? MODEL_GROUPS_FILTER_ID : null;
    if (selectedPluginFilter) return allFilterIds.has(selectedPluginFilter) ? selectedPluginFilter : null;
    if (shownMergedSourceId) return allFilterIds.has(shownMergedSourceId) ? shownMergedSourceId : null;
    if (boundFilter) return allFilterIds.has(boundFilter) ? boundFilter : null;
    if (selectedRemoteFilter) {
      if (selectedCatalogStatus === undefined || selectedCatalogStatus === "loading") return null;
      const memberGroup = selectedDeviceId && selectedSourceId
        ? providerGroups.memberOf.get(providerGroupEntryKey(selectedDeviceId, selectedSourceId))
        : undefined;
      const resolved = memberGroup ? groupFilterOf(memberGroup) : selectedRemoteFilter;
      return allFilterIds.has(resolved) ? resolved : null;
    }
    if (sourceId && keepModel.modelId && allFilterIds.has(sourceId)) return sourceId;
    return null;
  })();
  // 当前选的是合并后的供应商(或合并后的插件引擎)：停在「智能路由」那一格，页签停在它上面。
  const initialMergedRoute = initialSelectionSource && mergedRouteFilterIds.has(initialSelectionSource)
    ? initialSelectionSource
    : null;
  const initialSelectionFilter = initialMergedRoute ? MODEL_GROUPS_FILTER_ID : initialSelectionSource;
  const selectedLocalEntryModelId =
    initialSelectionFilter && initialSelectionFilter === sourceId
      ? rows.find((item) => item.selected && item.entry.providerId === sourceId)?.entry.modelId ?? keepModel.modelId
      : null;
  const initialSelectionBrand = initialMergedRoute ?? (
    selectedLocalEntryModelId && !shownMergedSourceId
      ? modelBrand({ id: selectedLocalEntryModelId })?.key ?? null
      : null);
  useEffect(() => {
    if (!p.visible || filterTouched.current || !initialSelectionFilter) return;
    setFilter(initialSelectionFilter);
  }, [p.visible, initialSelectionFilter]);
  useEffect(() => {
    if (!p.visible || filterTouched.current || subTouched.current || !initialSelectionFilter || !initialSelectionBrand) return;
    setSubPicks({ [initialSelectionFilter]: initialSelectionBrand });
  }, [p.visible, initialSelectionFilter, initialSelectionBrand]);
  // 行尾能就地调什么：推理强度(至少两档)和速度(模型与入口都支持时)。收藏那几行不给——它们写的是存下的那份副本，
  // 改原收藏走详情页里的「编辑原收藏」；不能选的行也不给。
  const quickOptions = (item: UnifiedMobileRow): UnifiedMobileQuickOptions | null => {
    if (item.favorite || item.disabled) return null;
    const capability = item.entry.capabilities[item.config.agent];
    if (!capability) return null;
    const fast = !!capability.supportsFastMode && (!!item.remoteDevice || fastCapable(item.config.agent));
    const speeds: UnifiedMobileQuickOptions["speeds"] = !fast ? []
      : capability.supportsUltrafastMode ? ["standard", "fast", "ultrafast"] : ["standard", "fast"];
    const efforts = capability.efforts.length >= 2 ? capability.efforts : [];
    if (!efforts.length && !speeds.length) return null;
    return { efforts, speeds };
  };
  const quickOptionsRef = useRef(quickOptions);
  quickOptionsRef.current = quickOptions;
  const changeRef = useRef(change);
  changeRef.current = change;
  const selectRef = useRef(select);
  selectRef.current = select;
  const rowQuick = useMemo<NonNullable<UnifiedMobilePickerViewProps["rowQuick"]>>(
    () => ({
      optionsOf: (item) => quickOptionsRef.current(item),
      onChange: (item, config) => changeRef.current(config, false, item),
    }),
    [],
  );
  const handleSelectRow = useCallback((item: UnifiedMobileRow) => {
    selectRef.current(item);
  }, []);
  const handleOpenOptions = useCallback((item: UnifiedMobileRow) => {
    if (lock.current) return;
    setPluginTarget(null);
    setPluginFavoriteEdit(null);
    setFavoriteEdit(null);
    setNotice(null);
    setError(null);
    setTarget({
      providerId: item.entry.providerId,
      modelId: item.entry.modelId,
      uid: item.favorite?.uid,
      config: item.favorite ? { ...item.config } : undefined,
      ...(item.remoteDevice ? { deviceId: item.remoteDevice.deviceId } : {}),
    });
  }, [lock]);
  const handleQuery = useCallback((value: string) => {
    setQuery(value);
    setOtherExpanded(null);
  }, []);
  const handleFilter = useCallback((value: string) => {
    filterTouched.current = true;
    setFilter(value);
    setOtherExpanded(null);
  }, []);
  // 一个来源里有好几家厂商的模型(Cindy AI 这样的聚合来源)时，列表顶上按厂商分一层：全部，或某一家。三家以上才出现；
  // 认不出厂商的模型只在「全部」里。「全部」来源、收藏与搜索时不分。每个来源各记各的选择。
  // 只对被控电脑自己的来源分(与 Desktop 相同)：别的电脑的来源、插件引擎和「模型组」那一项不分。
  const brandFilterId = !deferredTrimmed && displayProviderById.has(shownFilter) ? shownFilter : null;
  const { shownGroups, brandTabs, activeBrand } = useMemo(() => {
    const brandsInView = new Map<string, ModelBrand>();
    if (brandFilterId) {
      for (const group of groups) {
        for (const item of group.rows) {
          const brand = modelBrand({ id: item.entry.modelId });
          if (brand && !brandsInView.has(brand.key)) brandsInView.set(brand.key, brand);
        }
      }
    }
    const tabs = brandsInView.size >= MODEL_BRAND_TABS_FROM ? [...brandsInView.values()] : null;
    const picked = brandFilterId ? subPicks[brandFilterId] : undefined;
    const active = tabs && picked && brandsInView.has(picked) ? picked : BRAND_ALL;
    const filteredGroups = active === BRAND_ALL
      ? groups
      : groups
          .map((group) => ({
            ...group,
            rows: group.rows.filter((item) => modelBrand({ id: item.entry.modelId })?.key === active),
            ...(group.items ? { items: group.items.filter((item) => item.kind === "model" && modelBrand({ id: item.row.entry.modelId })?.key === active) } : {}),
          }))
          .filter((group) => group.rows.length > 0);
    return { shownGroups: filteredGroups, brandTabs: tabs, activeBrand: active };
  }, [brandFilterId, groups, subPicks]);
  const hasSmartRouteSubTabs =
    !deferredTrimmed
    && shownFilter === MODEL_GROUPS_FILTER_ID
    && mergedRouteFilterIds.size + (modelGroupRows.length || modelGroupOptions?.managedMeta ? 1 : 0) > 1;
  const viewSubTabs = useMemo<UnifiedMobilePickerViewProps["subTabs"] | undefined>(() => {
    if (!deferredTrimmed && shownFilter === "all" && prefs.favoritesReady) {
      return {
        label: t("models.unified.all"),
        tabs: [
          { key: BRAND_ALL, label: t("models.unified.subTabAll"), symbol: "all" },
          { key: "favorites", label: t("models.unified.favorites"), symbol: "favorites" },
        ],
        active: allFavoritesSub ? "favorites" : BRAND_ALL,
        onSelect: (key: string) => {
          subTouched.current = true;
          const sub = key === BRAND_ALL ? null : key;
          setSubPicks((previous) => Object.fromEntries([
            ...Object.entries(previous).filter(([id]) => id !== "all"),
            ...(sub ? [["all", sub] as [string, string]] : []),
          ]));
        },
      };
    }
    if (hasSmartRouteSubTabs) {
      return {
        label: t("models.modelGroups.routing"),
        tabs: [
          { key: BRAND_ALL, label: t("models.modelGroups.picker.allRoutes"), symbol: "all" },
          ...(modelGroupRows.length || modelGroupOptions?.managedMeta
            ? [{ key: "custom", label: t("models.modelGroups.picker.customRoutes"), symbol: "routes" as const }]
            : []),
          ...mergedBuiltInProviders.map((provider) => ({
            key: provider.id,
            label: sourceRouteShortNames.get(provider.name) ?? provider.name,
            providerMark: {
              providerId: provider.id,
              name: provider.name,
              routing: provider.routing,
              logoKind: provider.logoKind,
              customIcon: provider.customIcon,
              routed: true,
            },
          })),
          ...mergedPluginFilters.map((item) => ({
            key: item.id,
            label: sourceRouteShortNames.get(item.label) ?? item.label,
            ...(item.pluginEngineMark ? { pluginEngineMark: item.pluginEngineMark } : {}),
          })),
        ],
        active: smartRouteSubPick,
        onSelect: (key: string) => {
          subTouched.current = true;
          const sub = key === BRAND_ALL ? null : key;
          setSubPicks((previous) => Object.fromEntries([
            ...Object.entries(previous).filter(([id]) => id !== MODEL_GROUPS_FILTER_ID),
            ...(sub ? [[MODEL_GROUPS_FILTER_ID, sub] as [string, string]] : []),
          ]));
        },
      };
    }
    if (brandTabs && brandFilterId) {
      return {
        label: t("models.unified.brandTabs"),
        tabs: [
          { key: BRAND_ALL, label: t("models.unified.subTabAll"), symbol: "all" },
          ...brandTabs.map((brand) => ({
            key: brand.key,
            label: brand.label,
            providerMark: { name: brand.label, ...(brand.logoKind ? { logoKind: brand.logoKind } : {}) },
          })),
        ],
        active: activeBrand,
        onSelect: (key: string) => {
          subTouched.current = true;
          const brand = key === BRAND_ALL ? null : key;
          setSubPicks((previous) => Object.fromEntries([
            ...Object.entries(previous).filter(([id]) => id !== brandFilterId),
            ...(brand ? [[brandFilterId, brand] as [string, string]] : []),
          ]));
        },
      };
    }
    return undefined;
  }, [
    deferredTrimmed,
    shownFilter,
    prefs.favoritesReady,
    t,
    allFavoritesSub,
    hasSmartRouteSubTabs,
    modelGroupRows.length,
    modelGroupOptions?.managedMeta,
    mergedBuiltInProviders,
    mergedPluginFilters,
    sourceRouteShortNames,
    smartRouteSubPick,
    brandTabs,
    brandFilterId,
    activeBrand,
  ]);
  const otherModelsProp = useMemo<UnifiedMobilePickerViewProps["otherModels"]>(
    () => (otherCount
      ? {
          count: otherCount,
          expanded: showOther,
          groups: showOther ? otherGroups : EMPTY_GROUPS,
          onToggle: () => setOtherExpanded((current) => !(current ?? (!!deferredTrimmed || selectedInOther))),
        }
      : undefined),
    [otherCount, showOther, otherGroups, deferredTrimmed, selectedInOther],
  );
  const fallbackOption = p.unified.fallbackOption;
  const shownFallbackOption = fallbackOption && (
    !deferredNeedle
    || `${fallbackOption.title} ${fallbackOption.subtitle ?? ""}`
      .toLocaleLowerCase()
      .includes(deferredNeedle)
  )
    ? {
        title: fallbackOption.title,
        ...(fallbackOption.subtitle ? { subtitle: fallbackOption.subtitle } : {}),
        selected: fallbackOption.selected,
        onSelect: () => {
          void transact(async (isCurrent) => {
            const applied = await fallbackOption.onSelect();
            if (applied !== false && isCurrent()) p.onClose();
          });
        },
      }
    : undefined;
  const matchedHostRoutedHarnesses =
    row && pluginEngineOptions && !row.remoteDevice
      ? matchingHostRoutedPluginHarnesses(
          pluginEngineOptions.engines,
          row.entry,
          null,
          provider,
        ).map((engine) => {
          const routedProviderId = pluginEngineHostRoutedProviderId(engine.key, row.entry.providerId);
          const wireModelId = resolveHostRoutedPluginHarnessModelId(
            engine,
            row.entry,
            row.config.agent,
            row.config.modelId,
          );
          const selected =
            effectivePluginEngineOptions?.active?.providerId === routedProviderId
            && effectivePluginEngineOptions?.active?.modelId === wireModelId;
          return {
            key: engine.key,
            name: engine.name,
            ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
            selected,
            onSelect: () => {
              void transact(async (isCurrent) => {
                const applied = await pluginEngineOptions.onSelect({
                  providerId: routedProviderId,
                  modelId: wireModelId,
                  ...(isPluginEngineEffort(row.config.effort) ? { effort: row.config.effort } : {}),
                });
                if (applied !== false && isCurrent()) {
                  modelGroupOptions?.onAttach?.(null);
                  p.onClose();
                }
              });
            },
          };
        })
      : [];
  const showModelGroupsSection =
    (all || (shownFilter === MODEL_GROUPS_FILTER_ID && (smartRouteSubPick === BRAND_ALL || smartRouteSubPick === "custom")))
    && (modelGroupRows.length || modelGroupOptions?.managedMeta || modelGroupOptions?.unsupported);
  return (
    <UnifiedModelPickerView
      visible={p.visible}
      {...(viewSubTabs ? { subTabs: viewSubTabs } : {})}
      onClose={p.onClose}
      onClosed={p.onClosed}
      onBack={
        row || activePluginRow
          ? () => {
              if (lock.current) return;
              if (favoriteEdit) setFavoriteEdit(null);
              else if (pluginFavoriteEdit) setPluginFavoriteEdit(null);
              else if (row) setTarget(null);
              else setPluginTarget(null);
              setError(null);
              setNotice(null);
            }
          : undefined
      }
      title={
        favoriteEdit || pluginFavoriteEdit
          ? t("models.unified.editFavorite")
          : (row?.entry.displayName ?? activePluginRow?.title ?? p.title ?? t("models.picker.title"))
      }
      testID={p.testID ?? "modelSheet"}
      query={query}
      queryPending={query !== deferredQuery}
      onQuery={handleQuery}
      filter={shownFilter}
      onFilter={handleFilter}
      filters={viewFilters}
      groups={shownGroups}
      otherModels={otherModelsProp}
      rowQuick={rowQuick}
      {...(showModelGroupsSection || hasModelGroupFavoriteRows
        ? {
            modelGroups: {
              ...(showModelGroupsSection
                ? shownFilter === MODEL_GROUPS_FILTER_ID
                  ? (hasSmartRouteSubTabs && smartRouteSubPick === BRAND_ALL ? { title: t("models.modelGroups.picker.customRoutes") } : {})
                  : { title: t("models.modelGroups.title") }
                : {}),
              rows: showModelGroupsSection ? modelGroupRows : [],
              ...(showModelGroupsSection && modelGroupOptions?.unsupported ? {
                unsupportedNotice: t("deviceLink.remoteError.capabilityUnavailable"),
              } : {}),
              onSelect: selectModelGroup,
              ...(prefs.favoritesReady ? { onToggleFavorite: toggleModelGroupFavorite } : {}),
              ...(showModelGroupsSection && modelGroupOptions?.managedMeta ? { managedMeta: modelGroupOptions.managedMeta } : {}),
              ...(showModelGroupsSection && detachModelGroup ? { onDetach: detachModelGroup } : {}),
              ...(modelGroupOptions?.quickEffort
                ? {
                    quickEffort: {
                      ...modelGroupOptions.quickEffort,
                      onChange: (effort: string) => {
                        const onChange = modelGroupOptions.quickEffort?.onChange;
                        if (!onChange) return;
                        void transact(async () => {
                          await onChange(effort);
                        });
                      },
                      ...(modelGroupOptions.quickEffort.customOption
                        ? {
                            customOption: {
                              ...modelGroupOptions.quickEffort.customOption,
                              onSelect: () => {
                                const onSelect = modelGroupOptions.quickEffort?.customOption?.onSelect;
                                if (!onSelect) return;
                                void transact(async () => {
                                  await onSelect();
                                });
                              },
                            },
                          }
                        : {}),
                    },
                  }
                : {}),
              ...(rowEffortOptions && pickModelGroupEffort && rowEffortOptions.efforts.length >= 2
                ? {
                    rowEffort: {
                      efforts: rowEffortOptions.efforts,
                      hint: rowEffortOptions.hint ?? null,
                      onPick: pickModelGroupEffort,
                    },
                  }
                : {}),
            },
          }
        : {})}
      {...(shownFallbackOption ? { fallbackOption: shownFallbackOption } : {})}
      warningNotice={p.unified.warningNotice ?? null}
      // 只写真实的电脑名：冷启动时名字还没读到，会先是「另一台电脑」这样的占位，那时不写这一行。
      catalogDeviceLabel={knownMobileDeviceName(
        hostDeviceId ?? '',
        p.unified.catalogDeviceLabel ?? p.unified.remote?.hostDeviceName,
      ) ?? null}
      {...(pluginEngineOptions && (pluginEngineGroups.length || hasPluginFavoriteRows)
        ? {
            pluginEngines: {
              groups: pluginEngineGroups,
              onSelect: selectPluginEngine,
              onOptions: openPluginEngineOptions,
              onQuickEffort: quickPluginEngineEffort,
            },
          }
        : {})}
      busy={busy || !!p.disabled || !prefs.ready}
      error={error ?? (
        selectedDeviceId === null
        && !modelGroupActive
        && !shownMergedSourceId
        && !pluginEngineActive
        && !selectedInOther
        && p.providersReady
        && modelNeedsReselection(p.modelVisibilityOverrides, p.agentKind, p.activeModelId, p.selectedProviderId)
          ? t('session.common.modelHiddenReselect', { model: p.activeModelId })
          : prefs.storageError
            ? t('models.unified.saveFailed')
            : null
      )}
      loading={!!p.loading}
      emptyHint={!query.trim() && offlineShareFilterIds.has(shownFilter)
        ? t("providerShare.picker.offlineNote")
        // 「收藏」页签还空着：告诉人怎么收藏，不说「没有匹配的模型」(那是搜不到时的话)。
        : allFavoritesSub
          ? t("models.unified.favoritesEmpty")
          : (p.emptyHint ?? t("models.picker.noResults"))}
      onSelect={handleSelectRow}
      onOptions={handleOpenOptions}
      options={
        row
          ? {
              row,
              agents: row.entry.candidates.filter((agent) =>
                ALL_AGENTS.includes(agent),
              ),
              ...(matchedHostRoutedHarnesses.length ? { hostRoutedHarnesses: matchedHostRoutedHarnesses } : {}),
              fastCapable:
                !!cap?.supportsFastMode && (!!row.remoteDevice || fastCapable(row.config.agent)),
              onChange: change,
              context: [
                rowProviderName(row),
                cap?.contextWindow
                  ? t("models.picker.contextSuffix", {
                      size: `${Math.round(cap.contextWindow / 1000)}K`,
                    })
                  : null,
              ]
                .filter(Boolean)
                .join(" · "),
              price: price ? `${price.title}\n${price.amountsLine}` : null,
              favoritesDisabled: !prefs.favoritesReady || favoriteSource === null,
              isFavorite: !!favoriteToRemove,
              canReset,
              configurationSummary: [
                mobileAgentLabel(row.config.agent),
                row.config.effort
                  ? t(`models.options.effortLevels.${row.config.effort}`, {
                      defaultValue: row.config.effort,
                    })
                  : null,
                row.config.fast === "ultrafast"
                  ? t("models.options.speed.ultrafast")
                  : row.config.fast
                    ? t("models.options.speed.fast")
                    : null,
              ]
                .filter(Boolean)
                .join(" · "),
              notice,
              editingFavorite: !!favoriteEdit,
              onEditFavorite:
                originFavorite && !favoriteEdit
                  ? () => {
                      if (lock.current || p.disabled) return;
                      setFavoriteEdit({
                        original: { ...originFavorite },
                        config: resolveMobileModelConfig(row.entry, {
                          favorite: originFavorite,
                          fastCapable: row.remoteDevice ? () => true : fastCapable,
                        }),
                      });
                      setNotice(null);
                      setError(null);
                    }
                  : undefined,
              onCancelEdit: () => {
                if (lock.current) return;
                setFavoriteEdit(null);
                setError(null);
                setNotice(null);
              },
              onSaveEdit: () => {
                if (!favoriteEdit) return;
                void transact(async (isCurrent) => {
                  const original = prefs.value.favorites.find(
                    (item) => item.uid === favoriteEdit.original.uid,
                  );
                  if (
                    !original ||
                    !sameConfiguration(original, favoriteEdit.original)
                  ) {
                    setError(t("models.unified.favoriteChanged"));
                    return;
                  }
                  if (
                    prefs.value.favorites.some(
                      (item) =>
                        item.uid !== original.uid && storedFavoriteMatches(item),
                    )
                  ) {
                    setError(t("models.unified.favoriteExists"));
                    return;
                  }
                  const config = favoriteEdit.config;
                  await prefs.save({
                    ...prefs.value,
                    favorites: prefs.value.favorites.map((item) =>
                      item.uid === original.uid
                        ? {
                            ...config,
                            providerId: item.providerId,
                            modelId: item.providerId === favoriteSource
                              ? storedFavoriteModelId
                              : item.modelId,
                            uid: item.uid,
                          }
                        : item,
                    ),
                  });
                  if (!isCurrent()) return;
                  setFavoriteEdit(null);
                  if (target) setTarget({ ...target, config });
                  setNotice(t("models.unified.favoriteUpdated"));
                });
              },
              onFavorite: () => {
                if (!prefs.favoritesReady || favoriteEdit || favoriteSource === null)
                  return;
                void transact(async (isCurrent) => {
                  if (favoriteToRemove) {
                    await prefs.save({
                      ...prefs.value,
                      favorites: prefs.value.favorites.filter(
                        (item) => item.uid !== favoriteToRemove.uid,
                      ),
                    });
                    if (isCurrent())
                      setNotice(t("models.unified.favoriteRemoved"));
                  } else {
                    await prefs.save(
                      addModelFavorite(
                        prefs.value,
                        {
                          ...row.config,
                          providerId: favoriteSource,
                          modelId: storedFavoriteModelId,
                        },
                        createFavoriteUid(),
                      ),
                    );
                    if (isCurrent())
                      setNotice(t("models.unified.favoriteSaved"));
                  }
                });
              },
              onReset: () => change(recommendedConfig!, true),
            }
          : undefined
      }
      pluginEngineOptions={
        activePluginRow && activePluginEngine
          ? {
              row: activePluginRow,
              context: activePluginEngine.deviceId
                ? t("models.unified.remoteProvider", {
                    provider: activePluginEngine.name,
                    device: activePluginEngine.deviceName ?? activePluginEngine.deviceId,
                  })
                : activePluginEngine.name,
              effort: activePluginRow.effort,
              efforts: activePluginRow.efforts,
              onChangeEffort: changePluginEngineEffort,
              favoritesDisabled: !prefs.favoritesReady || pluginFavoriteSource === null,
              isFavorite: !!pluginFavoriteToRemove,
              configurationSummary: [
                activePluginEngine.name,
                activePluginEngine.deviceId
                  ? (activePluginEngine.deviceName ?? activePluginEngine.deviceId)
                  : null,
                activePluginRow.effortLabel || null,
              ]
                .filter(Boolean)
                .join(" · "),
              notice,
              editingFavorite: !!pluginFavoriteEdit,
              onEditFavorite:
                originPluginFavorite && !pluginFavoriteEdit && activePluginRow.efforts.length > 1
                  ? () => {
                      if (lock.current || p.disabled) return;
                      setPluginFavoriteEdit({
                        original: { ...originPluginFavorite },
                        effort: resolvePluginEngineEffort(
                          activePluginEngine,
                          activePluginRow.modelId,
                          originPluginFavorite.effort,
                        ),
                      });
                      setNotice(null);
                      setError(null);
                    }
                  : undefined,
              onCancelEdit: () => {
                if (lock.current) return;
                setPluginFavoriteEdit(null);
                setError(null);
                setNotice(null);
              },
              onSaveEdit: () => {
                if (!pluginFavoriteEdit) return;
                void transact(async (isCurrent) => {
                  const original = prefs.value.favorites.find(
                    (item) => item.uid === pluginFavoriteEdit.original.uid,
                  );
                  if (
                    !original ||
                    original.providerId !== pluginFavoriteEdit.original.providerId ||
                    original.modelId !== pluginFavoriteEdit.original.modelId ||
                    original.effort !== pluginFavoriteEdit.original.effort
                  ) {
                    setError(t("models.unified.favoriteChanged"));
                    return;
                  }
                  if (
                    prefs.value.favorites.some(
                      (item) =>
                        item.uid !== original.uid && pluginFavoriteMatches(item),
                    )
                  ) {
                    setError(t("models.unified.favoriteExists"));
                    return;
                  }
                  const nextEffort = pluginFavoriteEdit.effort;
                  await prefs.save({
                    ...prefs.value,
                    favorites: prefs.value.favorites.map((item) =>
                      item.uid === original.uid
                        ? {
                            ...item,
                            agent: PLUGIN_ENGINE_MOBILE_WIRE_AGENT,
                            effort: nextEffort ?? "",
                            fast: false,
                          }
                        : item,
                    ),
                  });
                  if (!isCurrent()) return;
                  setPluginFavoriteEdit(null);
                  setPluginTarget((current) => (current ? { ...current, effort: nextEffort } : current));
                  setNotice(t("models.unified.favoriteUpdated"));
                });
              },
              onFavorite: () => {
                if (!prefs.favoritesReady || pluginFavoriteEdit || pluginFavoriteSource === null) return;
                void transact(async (isCurrent) => {
                  if (pluginFavoriteToRemove) {
                    await prefs.save({
                      ...prefs.value,
                      favorites: prefs.value.favorites.filter(
                        (item) => item.uid !== pluginFavoriteToRemove.uid,
                      ),
                    });
                    if (isCurrent()) setNotice(t("models.unified.favoriteRemoved"));
                  } else {
                    if (prefs.value.favorites.some(pluginFavoriteMatches)) {
                      if (isCurrent()) setNotice(t("models.unified.favoriteSaved"));
                      return;
                    }
                    await prefs.save(
                      addModelFavorite(
                        prefs.value,
                        {
                          providerId: pluginFavoriteSource,
                          modelId: pluginFavoriteModelId,
                          agent: PLUGIN_ENGINE_MOBILE_WIRE_AGENT,
                          effort: activePluginRow.effort ?? "",
                          fast: false,
                        },
                        createFavoriteUid(),
                      ),
                    );
                    if (isCurrent()) setNotice(t("models.unified.favoriteSaved"));
                  }
                });
              },
            }
          : undefined
      }
    />
  );
}
