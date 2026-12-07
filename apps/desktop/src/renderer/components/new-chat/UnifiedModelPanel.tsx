import { useRemoteModelFavorites, type FavoriteStore } from '@/state/useRemoteModelFavorites';
import type { ControlledModelFavoriteSource } from '../../../shared/controlledModelCatalog';
import {
  parseProviderShareFavoriteSource,
  providerShareFavoriteRegionsOf,
  useProviderShareFavoriteKeysByDevice,
  useProviderShareFavorites,
  useProviderShareFavoriteSources,
} from '@/state/providerShareFavorites';
import {
  isPluginEngineSelectable,
  isPureHostRoutedPluginEngine,
  isSamePluginEngineChoice,
  matchingHostRoutedPluginHarnesses,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  resolveHostRoutedPluginHarnessModelId,
  visiblePluginEngineChoices,
  type PluginEngineChoice,
} from '@/lib/pluginEngineSelection';
import { isPluginEngineEffort, pluginEngineHostRoutedProviderId } from '../../../shared/pluginEngines';
import {
  isPluginEngineFavoriteActive,
  matchesPluginEngineFavoriteQuery,
  pluginEngineFavoriteConfig,
  pluginEngineFavoriteProviderId,
  resolvePluginEngineFavorite,
  type ResolvedPluginEngineFavorite,
} from '@/lib/pluginEngineFavorites';
import {
  activePluginEngineModelId,
  matchPluginEngineRows,
  PluginEngineFavoriteRow,
  PluginEngineModelConfig,
  PluginEnginesSection,
  usePluginEngineChoiceLabel,
  usePluginEngineEffortLabel,
  usePluginEngineModelLabel,
  type PluginEngineFavoritesController,
  type PluginEnginesPickerProps,
} from './PluginEnginesSection';
import {
  agentDeviceOfFavorite,
  LOCAL_MODEL_FAVORITE_STORE,
  useAgentDeviceFavorites,
} from '@/state/agentDeviceFavorites';
import {
  ensureProviderShareReceivedStarted,
  requestProviderShareFavoriteRegions,
} from '@/features/provider-share/providerShareStore';
import { toast } from '@/lib/toast';
import { localizedBrandName, localizedModelName, matchesModelName, modelBrand } from '@/lib/modelDisplayNames';
import { localizedModelDescription } from '@/lib/modelDescriptions';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { favoritesSyncFailureI18nKey } from './favoritesSyncFailure';
import { Check, ChevronRight, History, LayoutGrid, Loader2, Sparkles, Star, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useInitialPaint } from '@/hooks/useInitialPaint';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';

import {
  unifiedModelEntries,
  type CatalogModel,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { cn } from '@/lib/utils';
import { modelPriceDiscountLabelValues, type ModelPricePresentation } from '@/lib/modelPriceFormat';
import type { Effort } from '@/lib/userPreferences.types';
import { getModelEngineOverride, useModelEnginePrefsVersion } from '@/state/modelEnginePrefs';
import { modelConfigCopyIdentity, type ModelConfigCopy } from '@/state/modelConfigCopy';
import { useModelFavorites, type ModelFavoriteItem } from '@/state/modelFavorites';
import { useProviderModelMemoryVersion } from '@/state/providerModelMemory';
import { useAgentDeviceModelMemoryVersion } from '@/state/agentDeviceModelMemory';
import { useRecentModels, type RecentModelItem } from '@/state/recentModels';

import { flashScrollbar } from '@/lib/scrollbarAutoHide';
import { stopWheelPropagation } from '@/lib/stopWheelPropagation';
import { MORPH_CONTENT_RESIZE_EVENT } from '@/components/ui/morph-popover';

import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';

import { ModelConfigFlyout, type ModelConfigFlyoutState } from './ModelConfigFlyout';
// ModelSelector 反过来也 import 本文件 —— ESM 循环 import 在这里安全:两边用到的都是
// **函数声明**(提升),且只在 render 时求值,不在模块求值期互相读值。
import type { ModelMemoryAccessors } from './ModelSelector';
import type { ModelPickerPreferenceStore } from './modelPickerPreferences';
import { ProviderRailMark, UnifiedFlyoutHost } from './UnifiedFlyoutHost';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { PickerSubTabs, type PickerSubTab } from './PickerSubTabs';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { EffortQuickMenu, EffortQuickMenuPopover } from './EffortQuickMenu';
import { UnifiedModelRail } from './UnifiedModelRail';
import { useUnifiedRowActions, withOptimisticConfig } from './useUnifiedRowActions';
import { useUnifiedModelWindow } from './useUnifiedModelWindow';
import { UnifiedModelRow } from './UnifiedModelRow';
import {
  UnifiedQuickConfigFooter,
  type UnifiedQuickConfigLeading,
} from './UnifiedQuickConfigFooter';
import { currentFocusedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { ModelSourceUsageProvider } from './ModelSourceDetails';
import { ModelPoolQuotaSummary } from './ModelPoolQuota';
import type { ProviderGroupUsageOf, ProviderUsageScope } from './useProviderWeeklyQuota';
import {
  anchorKey,
  favoriteMatchesSelection,
  engineOfAgentKind,
  entryMatchesModelId,
  entryWireIds, entryModelIds, readEntryPreference,
  buildUnifiedListSections,
  buildUnifiedRail,
  computeSelectedRowScrollTop,
  enginePreferenceModelIds,
  priceTierOf,
  railItemKey,
  resolveFavoriteRowConfig,
  resolveUnifiedRowConfig,
  resolveStoredModelEntry,
  sameAnchor,
  unavailableFavoriteEntry,
  withRemoteModelGroupRailItems,
  withRemotePluginEngineRailItems,
  type DeviceModelGroupsRailTab,
  type ForeignFavoriteRow,
  type UnifiedAnchor,
  type UnifiedListRow,
  type UnifiedEngine,
  type PluginEngineRailTab,
  type UnifiedRailFilter,
  type UnifiedRailItem,
  type UnifiedRowConfig,
} from './unifiedModelSelection';

/** ☆ 点亮反馈时长(规格 §1.5「点亮 0.7s 反馈后恢复」)。 */
const FAVORITE_FEEDBACK_MS = 700;
/**
 * 「全部」视图的固定 rail —— 模块级常量保证引用稳定,不打穿 sections 的 useMemo。
 * 定宽 sizer 与全量视图共用。
 */
const RAIL_ALL: UnifiedRailFilter = { kind: 'all' };
/** 按厂商分的二级菜单里「全部」那一格的键(不会与厂商的键相撞：厂商的键没有冒号开头)。 */
const BRAND_ALL = ':all';
/** 「全部」那一格顶上的二级页签(2026-12-01 用户裁决)：全部、最近使用、收藏。 */
const ALL_CELL_KEY = 'all';
const ALL_SUB_ALL = ':all';
const ALL_SUB_RECENT = ':recent';
const ALL_SUB_FAVORITES = ':favorites';
/** 「智能路由」那一格(这台电脑的)，和它里面二级菜单的三种项：全部、自己排的路由、某个合并后的供应商(用它的 id)。 */
const ROUTE_CELL: UnifiedRailFilter = { kind: 'model-groups' };
const ROUTE_CELL_KEY = 'model-groups';
const ROUTE_ALL = ':all';
const ROUTE_GROUPS = ':groups';
/** 一个供应商里至少有这么多家厂商的模型，才在列表顶上按厂商分一层；一两家时分了也只是多一排东西。 */
const MODEL_BRAND_TABS_FROM = 3;
/** 定宽 sizer 的行不接交互。 */
const noop = (): void => {};
const NO_FAVORITES: readonly ModelFavoriteItem[] = [];
const NO_RECENT: readonly RecentModelItem[] = [];
const NO_PROVIDERS: readonly ProviderView[] = [];
const VIRTUAL_MODEL_LIST_MIN_ROWS = 80;

function createWidthMeasure(fontFamily: string) {
  const context = typeof CanvasRenderingContext2D === 'undefined'
    ? null
    : document.createElement('canvas').getContext('2d');
  const cache = new Map<string, number>();
  return (label: string, size: number, weight: number) => {
    const font = `${weight} ${size}px ${fontFamily}`;
    const key = `${font}\n${label}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    if (context && context.font !== font) context.font = font;
    const width = context?.measureText(label).width ?? label.length * size;
    cache.set(key, width);
    return width;
  };
}

export interface UnifiedSelectedRow {
  /** 该行**生效**引擎(推荐 ⊕ override ⊕ 会话内 pinnedEngine ⊕ 收藏副本)。 */
  engine: UnifiedEngine;
  /** 该行生效的 Fast(不具备能力时恒 false)。 */
  fast: boolean | 'ultrafast';
  /** 选中的是一条收藏副本时给它的锚点 uid;模型行为 null。 */
  favoriteUid: string | null;
  /**
   * ★该行的**归一化行身份 id**。回调第二参给的是「要发出去的 wire id」,而引擎 override /
   * 收藏 / 选中锚点这类**记住这一行**的事情必须用它 —— 同一逻辑模型在两个引擎下是两条
   * 不同的 wire id,用 wire id 当身份会让「换个引擎再打开」认不出是同一行。
   */
  rowModelId: string;
  /** 该次选中由配置浮层的「恢复推荐」触发；草稿层据此删除 override 而不是重新记忆。 */
  resetToRecommended?: true;
}

export interface UnifiedModelPanelProps {
  /** 「全部」视图且没有搜索词时，列表最上方额外渲染的内容(新任务的「让插件选」)。 */
  pinnedTop?: ReactNode;
  /** pinnedTop 当前有内容：搜索只命中它时不显示空结果。 */
  pinnedTopHasRows?: boolean;
  /** 左侧栏「智能路由」一格里自己排的路由那一部分；不传 = 没有自己排的路由(有合并后的供应商时这一格照样在)。 */
  modelGroupsView?: ReactNode;
  /** 停在「自动」二级标签内时的视图（隐藏重复分组标题）；缺省时复用 modelGroupsView。 */
  modelGroupsAutoView?: ReactNode;
  /** 任务所在电脑上有合并后的供应商：正在看另一台电脑的目录时，`entries` 里没有它们，左栏那一格靠这个留着。 */
  hasMergedRoutes?: boolean;
  /** 打开面板时当前选中的路由归属（自定义路由 / 合并供应商路由），用于默认定位到「智能路由」及对应二级菜单。 */
  initialRouteTarget?: { kind: 'custom'; deviceId?: string } | { kind: 'merged'; providerId: string } | null;
  /**
   * 另一台电脑自己的模式(model-groups.md §6.3)：每台一格，排进那台电脑那一段；选中时列表区显示
   * `renderDeviceModelGroups(deviceId)`。不传 / 空数组就没有这些格。
   */
  deviceModelGroupTabs?: readonly DeviceModelGroupsRailTab[];
  renderDeviceModelGroups?: (deviceId: string) => ReactNode;
  /**
   * 插件提供的执行引擎：传入完整列表（含已隐藏引擎，便于解析收藏），面板按 visiblePluginEngineChoices
   * 派生常规分组与左侧栏格位，并接入统一收藏区与收藏浮层。
   */
  pluginEngines?: PluginEnginesPickerProps;
  onPluginEnginePicked?: () => void;
  /**
   * 插件提供的执行引擎：每个引擎在左侧栏单独一格(名字 + 插件图标)，选中时列表区显示
   * `renderPluginEngine(providerId, deviceId)`。不传 / 空数组就没有这些格(没装任何引擎时)。
   * 带 `deviceId` 的是自己另一台电脑上的引擎，格位排进那台电脑那一段。
   */
  pluginEngineTabs?: readonly PluginEngineRailTab[];
  renderPluginEngine?: (providerId: string, deviceId?: string) => ReactNode;
  /** 「收藏」视图且没有搜索词时，列表最上方额外渲染的内容(收藏的模式)。 */
  favoritesPinned?: ReactNode;
  /** favoritesPinned 当前有内容：只有它时「收藏」不显示空态引导。 */
  favoritesPinnedHasRows?: boolean;
  providers: readonly ProviderView[];
  /**
   * 供应商分组的显示顺序(设置 → 模型供应商的拖动序);缺省 = 目录首见序。
   * device-link 会话不传:被控端顺序由远端快照决定,不套控制端本地偏好。
   */
  providerOrder?: readonly string[];
  /** 参与联合的引擎;调用方给了 vendorKey 时收窄,缺省 = 三个引擎全参与。 */
  agents?: readonly AgentKind[];
  /** 来源解析口径:已建会话 'session'(含停用拷贝),其余 'draft'。 */
  scope: 'draft' | 'session';
  /** 可见性谓词(本机 modelVisibilityPrefs / device-link 被控端快照,由调用方注入)。 */
  isVisible: (providerId: string, model: CatalogModel, agent: AgentKind) => boolean;
  /** 整供应商排除(SSH 远程排除 chat-bridged Codex 源等)。 */
  excludeProvider?: (provider: ProviderView, agent: AgentKind) => boolean;
  /** 从来源栏与模型分组里收起、收藏与最近照常解析的供应商(见 buildUnifiedListSections)。 */
  listHiddenProviderIds?: ReadonlySet<string>;
  /** 单模型排除(SSH 远程排除订阅直连前缀等)。 */
  excludeModel?: (model: CatalogModel, provider: ProviderView, agent: AgentKind) => boolean;
  /**
   * 谓词之外的**外部刷新信号**(可见性偏好版本、deviceId、SSH 排除位…拼成的串)。
   * 谓词是每次 render 新建的闭包,不能进 useMemo 依赖(否则一 hover 就重建整张联合列表);
   * 用调用方给的这个串作为「口径变了」的唯一判据。
   */
  sourceVersion: string;
  query: string;
  /** 传入后在右侧滚动列表顶部渲染紧凑搜索框(随滚动收起,不占左栏上方通栏高度)。 */
  onQueryChange?: (query: string) => void;
  /** 当前选中的 (来源, 模型);providerId 为 null = 跟随默认路由。 */
  selected: { providerId: string | null; modelId: string };
  /** 选中的收藏锚点(M5 接线后由 draft 提供);缺省 = 收藏行不显示选中态。 */
  selectedFavoriteUid?: string | null;
  /** 会话 / 草稿当前真正在用的引擎 —— 判定「这行是不是 live 选中行」。 */
  liveAgentKind: AgentKind | null;
  /** live 选中行的 Fast 实时值(会话 = live;草稿 = 调用方派生)。 */
  fastMode?: boolean | 'ultrafast';
  /** live 选中行的深度实时值(同上)。 */
  selectedEffort?: Effort;
  thinkingEnabled?: boolean;
  onThinkingChangeLive?: (enabled: boolean) => void | boolean | Promise<void | boolean>;
  modelMemory?: ModelMemoryAccessors;
  preferenceStore?: ModelPickerPreferenceStore;
  /** agent 运行时是否具备 Fast 能力(useAgentCapabilities.hasFastMode)。 */
  agentFastModeCapable: (agent: AgentKind) => boolean;
  /** 价格 / 折扣查询。**modelId 传该引擎的 wire id**(报价表按 wire id 索引)。 */
  priceOf: (providerId: string, modelId: string, agent: AgentKind) => ModelPricePresentation | null;
  providerLabel: (providerId: string) => string;
  /**
   * 分组标题与左栏提示用的名字；缺省同 providerLabel。供应商组在这里带上台数
   * (「Anthropic · 供应商组 · 3 台电脑」，provider-groups.md §10)，每行的来源名不带。
   */
  providerHeading?: (providerId: string) => string;
  /**
   * 合并供应商在「智能路由」顶部二级页签里显示的简短名称(不带「· 路由（N 个来源）」与账号详情)；
   * 完整标题留在悬停提示与下方分组标题里。缺省同 providerHeading。
   */
  routeTabLabel?: (providerId: string) => string;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  interactionDisabled?: boolean;
  /** Whose subscription accounts the directory may show: this desktop or its linked device. */
  providerUsage?: ProviderUsageScope | null;
  /**
   * 供应商组那一项的用量读谁(provider-groups.md §10):任务正经组在某台运行时读那台,还没分到电脑时
   * 不显示某一台的配额。缺省 = 都按目录归属读。
   */
  providerGroupUsage?: ProviderGroupUsageOf;
  /** 合并整个供应商的路由那一格显示谁的额度(sourceRouteProviders.ts 的 usageMember)。 */
  routeUsageMember?: (providerId: string) => { provider: ProviderView; agentDeviceId: string | null } | null;
  /** 已存收藏 / 最近记录的来源别名解析(如本机成员并入 `sroute:` 后映射到合并条目)。 */
  resolveStoredProviderAlias?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
  /** 把虚拟供应商行身份(`sroute:`)映射回收藏 / 最近落盘用的真实成员身份。 */
  resolveStoredIdentity?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
  /** 已存插件引擎收藏的来源别名解析(真实成员并入 `sroute:` 合并插件引擎后映射到合并条目)。 */
  resolveStoredPluginEngineAlias?: (
    providerId: string,
    modelId: string,
    deviceId?: string | null,
  ) => { providerId: string; modelId: string } | null;
  /** 把合并插件引擎虚拟行(`sroute:`)映射回收藏落盘用的真实成员身份。 */
  resolveStoredPluginEngineIdentity?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string; deviceId?: string } | null;
  /** 保留付费模型为锁定展示行，并把点击交给统一付费提示。 */
  includePaymentRequired?: boolean;
  paymentRequiredLabel?: string;
  paymentRequiredUnlockLabel?: string;
  onPaymentRequired?: () => void;
  /**
   * 同一锁定行里组织供应商要求本人申请(entry.upstreamAccess)的那一类：换成申请文案，
   * 点击交给调用方的申请提示。缺省时这类行只锁定、不显示文案也不响应点击。
   */
  upstreamApplicationLabel?: string;
  upstreamApplicationUnlockLabel?: string;
  onUpstreamApplicationRequired?: (access: NonNullable<UnifiedModelEntry['upstreamAccess']>) => void;
  /** Settings can pick a Harness without editing model preferences. */
  configurationEnabled?: boolean | 'harness';
  /**
   * 选择真的应用成功后,把该模型记进「最近使用」(见 state/recentModels 的语义边界)。
   * **默认关**:统一面板被对话之外的入口(定时任务 / IM 默认 / Bot / Hook / Worker /
   * 子代理 / 设置页)共用,那些入口的选择是配置动作,不是「用这个模型跑过活」。只有
   * 对话侧的两个入口(ChatInput 的新任务草稿与会话内)显式开启,且远程(SSH /
   * device-link)不传 —— 被控端目录的模型写进本机列表只会得到一行永远不可路由的记录。
   */
  recordRecentUsage?: boolean;
  /**
   * 本机对话入口记住左栏页签与二级菜单(state/modelPickerView.ts)。
   * 与 `recordRecentUsage` 分开传入：临时浏览远程/分享目录时 `recordRecentUsage` 会暂时关掉(防远端模型写入本机「最近」)，
   * 但再点回本机左栏页签时仍要记住用户的选择；缺省时沿用 `recordRecentUsage`。
   */
  rememberView?: boolean;
  isRouteDisabled?: (providerId: string, modelId: string, agent: AgentKind) => boolean;
  /**
   * official = 模型优先的受限入口。忽略全局引擎偏好、模型记忆和收藏配置，
   * 始终使用目录为该模型给出的官方推荐引擎与默认配置。
   */
  selectionPolicy?: 'personalized' | 'official';
  deviceId?: string;
  /**
   * **会话内形态**(规格 §1.6)。传了它 = 这是一个已经在跑的会话:
   *   - 默认展示全部，已有任务把当前模型和同引擎模型提升到「推荐」;
   *   - 已登记跨 Harness 切换(`pendingTarget`)时，列表顶部显示有损切换警示;
   *   - 「全部」里选中一行若生效引擎 ≠ 当前引擎,走 `onCrossEngineSelect`(调用方执行
   *     performAgentSwitch 那条既有事务链路),而不是普通的 onSelect。
   *
   * `onCrossEngineSelect` 与 `currentAgent` 刻意做成**同一个对象里的必填字段**:会话内
   * 「全部 / 供应商」和浮层引擎胶囊都能把一行切到别的引擎,没有处理器就等于放一个
   * 点了什么都不会发生的行 —— 类型层面堵住这种假按钮。
   */
  sessionEngineFilter?: {
    currentAgent: AgentKind;
    /**
     * 任务**正在跑**的引擎(不跟随切换意图)。跨引擎确认与切换路由拿它和行上的生效引擎比。
     * 缺省 = 回落 currentAgent(草稿 / 无 runtime 的入口)。
     */
    runtimeAgent?: AgentKind;
    /** 已登记、下一条消息才落地的切换目标。缺省 = 没有挂着的意图。 */
    pendingTarget?: AgentKind;
    /** Configuration edits keep the menu open after applying the switch. */
    onCrossEngineConfigure?: NonNullable<UnifiedModelPanelProps['sessionEngineFilter']>['onCrossEngineSelect'];
    /**
     * 返回 `false` = 调用方**没有**执行这次切换(典型:跨引擎确认弹窗被取消)。
     * 面板本身不消费返回值,但包在外面的 ModelSelector 靠它决定「收起面板」还是
     * 「把面板留在原地等用户重选」—— 取消后把选择器一起收掉等于惩罚用户的犹豫。
     */
    onCrossEngineSelect: (args: {
      providerId: string;
      modelId: string;
      targetAgent: AgentKind;
      effort: Effort | '';
      /**
       * 目标 Fast(2026-08-17 review)。行 / 收藏副本按**目标引擎**解析并过完能力门控的
       * 那个值 —— 显式给值(含 `false`)时调用方必须原样应用到切换事务,不得按目标记忆
       * 重解析;缺省(拿不到目标配置的入口)才由事务自行解析。
       */
      fast?: boolean | 'ultrafast';
      /**
       * 这次选中的**收藏锚点**(选普通模型行 = null;引擎胶囊 / 恢复推荐 / 删收藏这些
       * 非「选中一行」的动作不带)。会话侧据此在事务真成功后记住「现在选中的是哪条收藏」——
       * 取消 / 失败时锚点一点不动,与 override / 收藏的清理同一条「成功才落」规则。
       */
      favoriteUid?: string | null;
    }) => void | boolean | Promise<void | boolean>;
  };
  /**
   * 列表首行「跟随…」(跟随默认设置 / 自动选择 / 跟随任务 / 跟随辅助模型，§1.2)。
   * 选中 = 不存显式模型、跟随上游;`detail` 写在第二行(「现在是 X」)。
   */
  followSession?: {
    active: boolean;
    label: string;
    detail?: string;
    onFollow: () => void | boolean | Promise<void | boolean>;
  };
  /**
   * 行选中。第 4 个参数是该行**已经合成好的生效配置**(引擎 ⊕ 深度 ⊕ Fast ⊕ 收藏锚点)——
   * 调用方拿到它才能把「模型 + 引擎」当成一件事写下去(M5:草稿的 vendor 就按 `engine` 派生)。
   *
   * 为什么必须由面板回传而不是调用方自己再推一遍:生效引擎 = 推荐(M1) ⊕ 用户 override(M2)
   * ⊕ 会话内 pinnedEngine ⊕ 收藏副本,四路合成的单点实现在 `resolveUnifiedRowConfig`。
   * 调用方重推必然漂移成「行上写着 Codex、写进草稿的却是 Claude」。
   */
  onSelect: (
    providerId: string,
    modelId: string,
    effort: Effort | '',
    config: UnifiedSelectedRow,
  ) => void | boolean | Promise<void | boolean>;
  /** 在没有独立模型记忆的入口应用配置，保持面板打开。 */
  onConfigure?: UnifiedModelPanelProps['onSelect'];
  /**
   * live 选中行改深度 —— 走会话实时状态,不预写记忆(与既有语义一致)。
   * 返回值 = **这次写入真的落下去了没有**(`false` / 抛错 = 没落;返回 void 视为落了)。
   * 「先应用、后清存储」的三个入口(恢复推荐 / 删选中收藏 / 编辑选中收藏)靠它决定要不要收尾。
   */
  onEffortChangeLive?: (effort: Effort) => void | boolean | Promise<void | boolean>;
  /**
   * 清掉当前选中的**收藏锚点**:用户在同模型的**普通模型行**上改了实时深度 / Fast 之后,
   * 正在跑的配置已经不再是那份收藏副本了(2026-08-17 review 第五轮 M2)。
   *
   * 入参形状与 `onSelect` 逐字相同(整行配置 + `favoriteUid: null`),但它**不是一次行选择**:
   * 模型 / 引擎一个字没变,调用方**不要**因此收起面板(用户还在浮层里调档)。草稿把它接到
   * 既有的 favoriteUid 直通链路上,会话等价于 `onSessionFavoriteAnchorChange(null)`。
   */
  onSelectedFavoriteAnchorClear?: (
    providerId: string,
    modelId: string,
    effort: Effort | '',
    config: UnifiedSelectedRow,
  ) => void | boolean | Promise<void | boolean>;
  /**
   * live 选中行改 Fast —— 必须等调用方持久化成功,不预写记忆(device-link 写穿失败会污染
   * 被控端草稿)。返回值语义同 `onEffortChangeLive`。
   */
  onFastModeChangeLive?: (enabled: boolean | 'ultrafast') => void | boolean | Promise<void | boolean>;
  /** 面板容器元素(浮层按它的左 / 右外侧定位)。 */
  panelElement: HTMLElement | null;
  overlayClassName?: string;
  /** deviceId 目录读取中/失败时取代「没有匹配的模型」。 */
  catalogNotice?: ReactNode;
  /** Local catalog pending replaces only the empty state, preserving ready cross-source rows. */
  emptyCatalogNotice?: ReactNode;
  /**
   * 远程 Agent：左侧栏在任务所在电脑的供应商之后列出其他电脑上的供应商。选中那台
   * 电脑上的模型 = Agent 在那台电脑运行，任务和文件仍在原电脑。
   *
   * 面板只管栏位与选中态;列表数据(`providers` / `deviceId` 及各谓词)由调用方随
   * `active` 切到那台电脑的目录 —— 所以 `ready` 为 false 的那几帧列表显示加载态,
   * 绝不拿上一份目录按同名供应商筛出一份「看起来像远程」的列表。
   */
  remoteSources?: {
    /** 普通格(★ / 全部 / 任务所在电脑的供应商)，按任务所在电脑的目录派生。 */
    localRailItems: readonly UnifiedRailItem[];
    localProviders: readonly ProviderView[];
    /** 任务所在电脑的用量归属；null / 缺省 = 控制端本机。与正在浏览的目录无关。 */
    localUsageDeviceId?: string | null;
    localProviderLabel: (providerId: string) => string;
    /** 每台电脑一段:有可用模型的供应商(按那台的目录顺序)。 */
    groups: readonly {
      deviceId: string;
      providers: readonly ProviderView[];
      providerIds: readonly string[];
      /** 那台电脑可远程调用的模型行(收藏区按它解析那台电脑上的收藏)。 */
      entries: readonly UnifiedModelEntry[];
    }[];
    /**
     * 收藏存在哪一份列表里(model-selector-unified §1.5「远程收藏按被控电脑共享」):任务在被控电脑上
     * 时是那台的 deviceId(经设备互联读写);不传 = 本机收藏。浏览其他电脑时,那台的收藏也读写这一份,
     * 运行位置编进 providerId(见 state/agentDeviceFavorites)。
     */
    favoritesDeviceId?: string;
    shareFavoriteSources?: ReadonlyMap<string, ControlledModelFavoriteSource>;
    /** 任务所在电脑自己的设备 id(已知时):收藏里编码成它的条目按普通收藏处理。 */
    homeDeviceId?: string | null;
    /** 在列表里、但目录还在读取或读取失败的电脑:收藏区里它的收藏置灰列出,不丢。 */
    unavailableDeviceIds?: readonly string[];
    /**
     * 浏览任务所在电脑的目录时,在收藏区里选中另一台电脑上的收藏 —— 结果与浏览那台电脑时选中它相同
     * (Agent 在那台运行)。不传 = 收藏区不列其他电脑的收藏。
     */
    onSelectDeviceFavorite?: (selection: {
      deviceId: string;
      providerId: string;
      /** 该行生效引擎的 wire id。 */
      modelId: string;
      effort: Effort | '';
      config: UnifiedSelectedRow;
    }) => void | boolean | Promise<void | boolean>;
    labelOf: (deviceId: string, providerId: string) => string;
    homeUnavailableReasonOf?: (deviceId: string, providerId: string) => string | undefined;
    /** 正在浏览的远程供应商;null = 正在浏览本机目录。 */
    active: { deviceId: string; providerId: string } | null;
    /** 列表数据是否已经是 `active` 那台电脑的目录。 */
    ready: boolean;
    /** `active` 那台的目录读取失败时,列表区显示的提示(含重试)。 */
    failure?: ReactNode;
    status?: ReactNode;
    onActivate: (target: { deviceId: string; providerId: string } | null) => void;
  };
  /**
   * 面板实际宽度不足 400px 时传 true:模型行改用窄排法(价格进第二行、档位缩写、☆ / 自定义悬停才出现),
   * 见 model-selector-unified §1.2 行规则。定宽测量仍按宽排法量。
   */
  narrowRows?: boolean;
  /** Content-width settings pickers size from the full catalog's wide rows. */
  sizeFromCatalog?: boolean;
  /** 窄排法的档位缩写(英文用 compactEnglishEffortLabel,如 Extra High → Extra;其它语言与全称相同)。 */
  compactEffortLabelOf?: (agent: AgentKind, effort: Effort) => string;
  /**
   * 对话入口(composer)的面板形态。传了它,面板底部渲染一条底栏,只放左侧 `leading`
   * (「配置模型」/ 远程电脑名)。推理强度与速度不在底栏调:行尾强度标与配置浮层所有入口都有,
   * 输入框另有胶囊右侧的强度按钮。其它入口(定时任务 / IM / 设置…)不传。
   */
  quickConfig?: {
    leading: UnifiedQuickConfigLeading | null;
  };
}

/**
 * UnifiedModelPanel —— 统一模型选择器(模型优先)的**面板本体**:跨引擎联合列表 +
 * 行配置浮层(model-selector-unified M3 / M4)。
 *
 * 与旧版「先选引擎再选模型」面板的根本区别:
 *   - 行 = **(来源, 模型)**,横跨它能用的所有引擎;引擎由推荐映射自动配好,并在每行右侧
 *     以「引擎图标 + 推理强度 + ⚡」三元组**常驻显示** —— 引擎可见性靠一致的结构位,
 *     不靠出错才提示。
 *   - 高级调整(引擎 / 深度 / Fast / 收藏)收进点击打开的浮层。
 *
 * 数据源:M1 的 `unifiedModelEntries`(纯逻辑,已按生效来源解析候选与能力)+ 调用方注入的
 * 可见性 / 排除谓词。本组件**不自己判定候选引擎或能力**,只做合成与呈现。
 */
export function UnifiedModelPanel(props: UnifiedModelPanelProps) {
  const panelRoot = useRef<HTMLDivElement>(null);
  // The first provider snapshot can arrive while the opening morph is still
  // transparent. Track the shell's paint independently of the initial catalog
  // without unmounting the right-side search input (#12816).
  const painted = useInitialPaint(() => true, panelRoot);
  const deferCatalog = !painted && (() => {
    const localRows = props.providers.reduce((count, provider) =>
      count + Object.values(provider.models).reduce((sum, models) => sum + models.length, 0), 0);
    const remoteRows = props.remoteSources?.groups.reduce((count, group) => count + group.entries.length, 0) ?? 0;
    return localRows + remoteRows >= 80;
  })();
  return <UnifiedModelPanelContent {...props} panelRoot={panelRoot} deferCatalog={deferCatalog} />;
}

function UnifiedModelPanelContent({
  panelRoot,
  deferCatalog,
  pinnedTop,
  pinnedTopHasRows = false,
  modelGroupsView,
  modelGroupsAutoView,
  hasMergedRoutes,
  initialRouteTarget = null,
  deviceModelGroupTabs,
  renderDeviceModelGroups,
  pluginEngines,
  onPluginEnginePicked,
  pluginEngineTabs: pluginEngineTabsProp,
  renderPluginEngine,
  favoritesPinned,
  favoritesPinnedHasRows = false,
  providers,
  providerOrder,
  agents,
  scope,
  isVisible,
  excludeProvider,
  listHiddenProviderIds,
  excludeModel,
  sourceVersion,
  query,
  onQueryChange,
  selected,
  selectedFavoriteUid = null,
  liveAgentKind,
  fastMode = false,
  selectedEffort,
  thinkingEnabled = true,
  onThinkingChangeLive,
  modelMemory,
  preferenceStore,
  agentFastModeCapable,
  priceOf,
  providerLabel,
  providerHeading = providerLabel,
  routeTabLabel,
  effortLabelOf,
  interactionDisabled = false,
  providerUsage = null,
  providerGroupUsage,
  routeUsageMember,
  resolveStoredProviderAlias,
  resolveStoredIdentity,
  resolveStoredPluginEngineAlias,
  resolveStoredPluginEngineIdentity,
  includePaymentRequired = false,
  paymentRequiredLabel,
  paymentRequiredUnlockLabel,
  onPaymentRequired,
  upstreamApplicationLabel,
  upstreamApplicationUnlockLabel,
  onUpstreamApplicationRequired,
  configurationEnabled = true,
  recordRecentUsage = false,
  rememberView: _rememberView,
  selectionPolicy = 'personalized',
  deviceId,
  isRouteDisabled,
  sessionEngineFilter,
  followSession,
  onSelect,
  onConfigure,
  onSelectedFavoriteAnchorClear,
  onEffortChangeLive,
  onFastModeChangeLive,
  panelElement,
  overlayClassName,
  narrowRows = false,
  sizeFromCatalog = false,
  compactEffortLabelOf,
  catalogNotice,
  emptyCatalogNotice,
  remoteSources,
  quickConfig,
}: UnifiedModelPanelProps & { panelRoot: React.RefObject<HTMLDivElement | null>; deferCatalog: boolean }) {
  const { t } = useTranslation();
  const [thinkingMemoryVersion, refreshThinkingMemory] = useState(0);
  const storedFavorites = useModelFavorites();
  const isSharedProvider = isProviderShareAgentDeviceId(deviceId);
  // 远程 Agent:收藏一律读写任务所在电脑那一份(§1.5),浏览其他电脑的目录时也不读那台自己的收藏;
  // 其余入口照旧 —— 远程控制读被控电脑的列表,本机读本机。
  const favoritesListDeviceId = remoteSources
    ? remoteSources.favoritesDeviceId
    : isSharedProvider ? undefined : deviceId;
  const remoteFavorites = useRemoteModelFavorites(favoritesListDeviceId);
  // Request-local drafts still pass through the normal execution-source projections.
  const sharedFavorites = useProviderShareFavorites(
    deviceId,
    storedFavorites,
    preferenceStore?.favorites ?? (remoteSources?.favoritesDeviceId ? remoteFavorites : undefined),
    remoteSources?.shareFavoriteSources,
  );
  const sharedFavoriteSources = useProviderShareFavoriteSources(remoteSources?.shareFavoriteSources);
  const shareFavoriteKeys = useProviderShareFavoriteKeysByDevice(
    remoteSources?.shareFavoriteSources,
    !!favoritesListDeviceId,
  );
  const hasRemoteSources = !!remoteSources;
  const favoritesHomeDeviceId = remoteSources?.homeDeviceId ?? null;
  const homeFavoriteStore: FavoriteStore = preferenceStore
    ? preferenceStore.favorites.store
    : favoritesListDeviceId
      ? remoteFavorites.store
      : LOCAL_MODEL_FAVORITE_STORE;
  const pluginEngineChoiceLabel = usePluginEngineChoiceLabel();
  const pluginEngineModelLabel = usePluginEngineModelLabel();
  const pluginEngineEffortLabel = usePluginEngineEffortLabel();
  const visiblePluginEngines = useMemo(
    () =>
      pluginEngines
        ? { ...pluginEngines, engines: visiblePluginEngineChoices(pluginEngines.engines, pluginEngines.active) }
        : undefined,
    [pluginEngines],
  );
  // 合并插件引擎路由(`sroute:`)收在「智能路由」的二级菜单里，不再单独占左栏；真实插件引擎成员照常保留在左栏。
  const mergedPluginEngines = useMemo(
    () => (visiblePluginEngines?.engines ?? []).filter((engine) => isSourceRouteProviderId(engine.providerId)),
    [visiblePluginEngines],
  );
  const directPluginEngines = useMemo(
    () => (visiblePluginEngines?.engines ?? []).filter((engine) =>
      !isSourceRouteProviderId(engine.providerId)
      && (!isPureHostRoutedPluginEngine(engine) || isSamePluginEngineChoice(pluginEngines?.active, engine))),
    [visiblePluginEngines, pluginEngines?.active],
  );
  const pluginEngineTabs = useMemo<readonly PluginEngineRailTab[] | undefined>(() => {
    if (pluginEngineTabsProp) return pluginEngineTabsProp;
    if (directPluginEngines.length === 0) return undefined;
    return directPluginEngines.map((engine) => ({
      providerId: engine.providerId,
      ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
      name: pluginEngineChoiceLabel(engine),
      ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
      key: engine.key,
      ...(isPluginEngineSelectable(engine) && engine.reportsUsage ? { reportsUsage: true } : {}),
    }));
  }, [pluginEngineTabsProp, directPluginEngines, pluginEngineChoiceLabel]);
  // Plugin engines without an explicit engine.deviceId belong to the task host computer
  // (controlled computer in Device Link, local computer otherwise), independent of remote browsing.
  const pluginUsageScope = useMemo<ProviderUsageScope | null>(
    () =>
      providerUsage === null
        ? null
        : {
            deviceId: remoteSources ? (remoteSources.localUsageDeviceId ?? null) : (providerUsage.deviceId ?? null),
            taskId: providerUsage.taskId,
          },
    [providerUsage, remoteSources],
  );
  const agentDeviceFavorites = useAgentDeviceFavorites({
    deviceId: remoteSources?.active && !isSharedProvider ? deviceId : undefined,
    homeDeviceId: favoritesHomeDeviceId,
    home: preferenceStore?.favorites ?? (remoteSources?.favoritesDeviceId
      ? remoteFavorites
      : { items: storedFavorites, store: LOCAL_MODEL_FAVORITE_STORE }),
  });
  useEffect(() => {
    if (isSharedProvider || hasRemoteSources) ensureProviderShareReceivedStarted();
  }, [isSharedProvider, hasRemoteSources]);
  // 任务所在电脑收藏的跨区分享，本机可能从没加载过那个区域的名单：按它的区域补一次恢复。
  const homeFavoriteItems = remoteSources?.favoritesDeviceId ? remoteFavorites.items : null;
  useEffect(() => {
    if (homeFavoriteItems) requestProviderShareFavoriteRegions(providerShareFavoriteRegionsOf(homeFavoriteItems));
  }, [homeFavoriteItems]);
  const favorites = selectionPolicy === 'official' ? NO_FAVORITES
    : isSharedProvider ? sharedFavorites.items
    : remoteSources ? agentDeviceFavorites.items
    : preferenceStore ? preferenceStore.favorites.items
    : deviceId ? remoteFavorites.items : storedFavorites;
  const storedRecentModels = useRecentModels();
  // official 入口(设置页 / create-agent)刻意不展示「最近」:那里的选择动作不记录(见
  // `recordRecentUsage`)也不该被个人流水影响 —— 与收藏区同一条策略门。
  // 远程目录(device-link 任务 / 远程 Agent 浏览另一台 / 分享供应商)同样不展示:
  // 记录没有设备字段,本机流水拿到被控端目录会把同 provider+modelId 的条目解析成
  // 远端快捷方式(点去另一台跑、点星改远端收藏)。收藏有远端仹本可同步,最近没有,
  // 所以直接隐藏而非换数据源(2026-10-17 review P1)。
  const recentModels = selectionPolicy === 'official' || deviceId ? NO_RECENT : storedRecentModels;
  // 引擎 override / 深度 / Fast 三份 store 的版本号:任一变化都要重算行三元组与浮层
  // (其它窗口的 storage 事件、device-link 推送同样经这两个版本号进来)。远程 Agent 的档位记忆
  // 是另一份 store,版本号并进 memoryVersion。
  const enginePrefsVersion = useModelEnginePrefsVersion();
  const getEngineOverride = preferenceStore?.engines.get ?? getModelEngineOverride;
  const memoryVersion = useProviderModelMemoryVersion() + useAgentDeviceModelMemoryVersion();

  const sessionAgent = sessionEngineFilter?.currentAgent;

  // 打开模型选择器时默认定位到当前选中项所在的那一栏与对应的二级菜单(2026-12-02 用户裁决)：
  // 自定义路由 → 智能路由/自定义路由；合并供应商模型 → 智能路由/该合并供应商；插件引擎 → 该插件引擎；
  // 普通供应商 → 该供应商(聚合供应商同步落到当前模型所属厂商的二级菜单)；跟随/未选/已隐藏栏 → 全部。
  const selectionInitialTarget = useMemo((): { rail: UnifiedRailFilter; subs: Readonly<Record<string, string>> } => {
    if (followSession?.active) return { rail: RAIL_ALL, subs: {} };
    if (initialRouteTarget?.kind === 'custom') {
      return initialRouteTarget.deviceId
        ? { rail: { kind: 'model-groups', deviceId: initialRouteTarget.deviceId }, subs: {} }
        : { rail: ROUTE_CELL, subs: { [ROUTE_CELL_KEY]: ROUTE_GROUPS } };
    }
    if (initialRouteTarget?.kind === 'merged') {
      return { rail: ROUTE_CELL, subs: { [ROUTE_CELL_KEY]: initialRouteTarget.providerId } };
    }
    if (pluginEngines?.active) {
      if (isSourceRouteProviderId(pluginEngines.active.providerId)) {
        return { rail: ROUTE_CELL, subs: { [ROUTE_CELL_KEY]: pluginEngines.active.providerId } };
      }
      return {
        rail: {
          kind: 'plugin-engine',
          providerId: pluginEngines.active.providerId,
          ...(pluginEngines.active.deviceId ? { deviceId: pluginEngines.active.deviceId } : {}),
        },
        subs: {},
      };
    }
    if (selected.providerId && selected.modelId) {
      if (isSourceRouteProviderId(selected.providerId)) {
        return { rail: ROUTE_CELL, subs: { [ROUTE_CELL_KEY]: selected.providerId } };
      }
      const targetRail: UnifiedRailFilter = { kind: 'provider', providerId: selected.providerId };
      const brandKey = modelBrand({ id: selected.modelId })?.key;
      return {
        rail: targetRail,
        subs: brandKey ? { [railItemKey(targetRail)]: brandKey } : {},
      };
    }
    return { rail: RAIL_ALL, subs: {} };
  }, [followSession?.active, initialRouteTarget, pluginEngines?.active, selected.providerId, selected.modelId]);
  const [rail, setRail] = useState<UnifiedRailFilter>(() => selectionInitialTarget.rail);
  // 初始定位到的那一格在目录/路由读回来之前可能还不在左栏里：这段时间先按「全部」展示、不丢掉目标，等它出现；
  // 用户自己点过一格后就按用户点的来。
  const restoredRailKeyRef = useRef<string | null>(
    selectionInitialTarget.rail.kind === 'all' ? null : railItemKey(selectionInitialTarget.rail),
  );
  const railTouchedRef = useRef(false);
  const subTouchedRef = useRef(false);
  const [subPicks, setSubPicks] = useState<Readonly<Record<string, string>>>(() => selectionInitialTarget.subs);
  useEffect(() => {
    if (!railTouchedRef.current) {
      restoredRailKeyRef.current = selectionInitialTarget.rail.kind === 'all' ? null : railItemKey(selectionInitialTarget.rail);
      setRail(selectionInitialTarget.rail);
    }
    if (!subTouchedRef.current) {
      setSubPicks(selectionInitialTarget.subs);
    }
  }, [selectionInitialTarget]);
  // 外部切换引擎后回到默认视图，避免继续按旧引擎过滤。
  const lastSessionAgentRef = useRef(sessionAgent);
  useEffect(() => {
    if (lastSessionAgentRef.current === sessionAgent) return;
    lastSessionAgentRef.current = sessionAgent;
    setRail({ kind: 'all' });
  }, [sessionAgent]);
  const [flyAnchor, setFlyAnchor] = useState<UnifiedAnchor | null>(null);
  const [flyAnchorEl, setFlyAnchorEl] = useState<HTMLElement | null>(null);
  // 行尾强度标点开的小浮层(拉杆 + 速度档):与配置浮层互斥,锚在那枚标上。
  const [quickMenu, setQuickMenu] = useState<{ anchor: UnifiedAnchor; element: HTMLElement } | null>(null);
  const [justFavorited, setJustFavorited] = useState<string | null>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchRowRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Glide highlight on the pointer, the keyboard-focused row, or the row whose config is open.
  const highlightListRef = useMenuPanel(listRef, {
    lockWidth: false,
    options: {
      current: (rows) =>
        currentFocusedRow(rows) ?? rows.find((r) => r.getAttribute('data-state') === 'open'),
    },
  });
  const favoriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const favoriteFeedbackMountedRef = useRef(true);
  // 选中行对齐是程序化滚动,它触发的 scroll 事件不代表用户意图,不该收起浮层。
  const suppressScrollDismissRef = useRef(false);
  const previousSelectionRef = useRef<string | null>(null);
  const previousViewRef = useRef<string | null>(null);

  // 谓词走 ref:它们每次 render 都是新闭包,直接进依赖会让 hover(改 flyAnchor state)
  // 也重建整张联合列表。重算时机由 sourceVersion / providers / agentsKey / scope 决定。
  const predicatesRef = useRef({ isVisible, excludeProvider, excludeModel });
  predicatesRef.current = { isVisible, excludeProvider, excludeModel };
  const agentsKey = agents ? agents.join(',') : 'all';
  // 选中配置与 ChatInput 的展示快照一致:意图期的 model / effort / fast 已是目标值,
  // Harness 也取 pendingTarget。currentAgent 仍用于其它行的默认引擎,
  // runtimeAgent 仍用于切换确认;显示目标不代表运行时已经切换。
  // 待用合并供应商路由(`sroute:`)指向跨引擎目标时，liveAgentKind 表达待用路由的引擎，优先于旧运行会话。
  // keepModel、isLiveRow 与选中行 forceEngine 共用这一口径。
  const liveEngineAgent =
    sessionEngineFilter?.pendingTarget
    ?? (isSourceRouteProviderId(selected.providerId) && liveAgentKind ? liveAgentKind : null)
    ?? sessionAgent
    ?? liveAgentKind;
  /**
   * 选中行豁免(`keepModel`)只对**已建会话**开:
   *   - `scope:'session'` = 面板画的是一个正在跑的会话,它选中的模型即便被下架 / 停用也必须
   *     看得见、换得回来(否则一打开就是空选态);
   *   - `scope:'draft'` 是**新路由**,不可路由的条目留在列表里就是个点了会失败的假按钮,
   *     草稿本身另有校准链路把选择迁到可用模型上,不靠面板兜。
   * 引擎未知(会话元数据还没到)时不传:豁免要按 agent 收窄(见 keepModel 头注),没有
   * agent 就无从收窄,宁可这一帧不豁免 —— 元数据到了自然重算。
   */
  const keepModel =
    scope === 'session' && liveEngineAgent
      ? {
          providerId: selected.providerId,
          modelId: selected.modelId,
          agent: liveEngineAgent,
        }
      : null;
  const keepModelKey = keepModel
    ? `${keepModel.providerId ?? ''}::${keepModel.modelId}::${keepModel.agent}`
    : '';
  /** 联合列表的派生入参。「已隐藏」区复用同一份,只换掉可见性谓词(见 hiddenEntries)。 */
  const entryOptions = (): Parameters<typeof unifiedModelEntries>[0] => ({
        providers,
        ...(!preferenceStore && (modelMemory?.editMany || configurationEnabled === false) ? { aliasPreferences: (providerId: string, agent: AgentKind, modelId: string) => ({
          engine: selectionPolicy === 'personalized' ? getEngineOverride(providerId, modelId) : undefined,
          customThinking: modelMemory?.getThinking?.(agent, providerId, modelId) !== undefined,
          customPrice: (() => { const p = priceOf(providerId, modelId, agent); return p?.kind === 'priced' && p.current.source === 'user-override'; })(),
          effort: modelMemory?.getEffort(agent, providerId, modelId),
          fast: modelMemory?.getFast(agent, providerId, modelId),
          visible: predicatesRef.current.isVisible(providerId, providers.find((p) => p.id === providerId)!.models[agent]!.find((m) => m.id === modelId)!, agent),
        }) } : {}),
        ...(agents ? { agents } : {}),
        isVisible: (providerId, model, agent) =>
          predicatesRef.current.isVisible(providerId, model, agent),
        excludeProvider: (provider, agent) =>
          predicatesRef.current.excludeProvider?.(provider, agent) ?? false,
        excludeModel: (model, provider, agent) =>
          predicatesRef.current.excludeModel?.(model, provider, agent) ?? false,
        includePaymentRequired,
        // 用户整家隐藏的供应商不从数据里剔掉:收藏 / 最近要继续解析到它们,面板自己把
        // 它们从左栏与常规分组收进底部的「已隐藏」区(见 foldedProviderIds / hiddenEntries)。
        includeHiddenProviders: true,
        scope,
        // 选中行豁免:会话正在用的那一条即便被停用或服务端下架,也必须留在列表里 ——
        // 否则选择器一打开就是空选态,用户看不出自己在跑什么、也换不回来。豁免按 agent
        // 收窄(见上面 keepModel 的推导注释与该选项头注)。
        ...(keepModel ? { keepModel } : {}),
  });
  const entries = useMemo(
    () => (deferCatalog ? [] : unifiedModelEntries(entryOptions())),
    // biome-ignore lint/correctness/useExhaustiveDependencies: 谓词经 ref 读取,刷新信号是 sourceVersion(见其注释);agents 以 agentsKey 表达身份;keepModel 以 keepModelKey 表达身份。
    [deferCatalog, providers, agentsKey, scope, sourceVersion, keepModelKey, includePaymentRequired, enginePrefsVersion, memoryVersion, modelMemory, selectionPolicy, configurationEnabled, priceOf, preferenceStore, getEngineOverride],
  );

  // ── 已隐藏区 ──────────────────────────────────────────────────────────────
  // 两种来源并成一个可展开的区:整家隐藏的供应商(ProviderView.hidden)与逐个关掉显示
  // 开关的模型。隐藏只是从常规列表收起,模型照常可选 —— 所以这里不做任何准入判断,
  // 与常规行走同一条 unifiedModelEntries(只是不套可见性谓词)。
  const userHiddenProviderIds = useMemo(
    () => new Set(providers.filter((provider) => provider.hidden === true).map((provider) => provider.id)),
    [providers],
  );
  const foldedProviderIds = useMemo<ReadonlySet<string> | undefined>(() => {
    if (userHiddenProviderIds.size === 0) return listHiddenProviderIds;
    return new Set([...(listHiddenProviderIds ?? []), ...userHiddenProviderIds]);
  }, [listHiddenProviderIds, userHiddenProviderIds]);
  const hiddenEntries = useMemo(
    () => {
      if (deferCatalog) return [];
      // 逐个成员比对:别名合并行(同一逻辑模型的新旧 id)在两次派生里可能选出不同的代表 id,
      // 只比行 id 会把已经列出的模型当成「被隐藏」再列一遍。
      const listed = new Set(entries.flatMap((entry) =>
        entryModelIds(entry).map((modelId) => `${entry.providerId} ${modelId}`)));
      // 整家隐藏的供应商里显示开关开着的模型,两次派生各出一个对象:统一用 entries 里的那个,
      // 收藏 / 最近解析出的行与隐藏区里的行才是同一个对象(行身份按引用比较)。
      const listedByKey = new Map(entries.map((entry) => [`${entry.providerId} ${entry.modelId}`, entry]));
      return unifiedModelEntries({
        ...entryOptions(),
        // 与常规清单唯一的差别:不套逐模型可见性。
        isVisible: () => true,
      }).filter(
        (entry) =>
          // 「运行于」收起的那一份是重复项,不是用户隐藏的,不进这个区。
          !listHiddenProviderIds?.has(entry.providerId) &&
          (userHiddenProviderIds.has(entry.providerId) ||
            !entryModelIds(entry).some((modelId) => listed.has(`${entry.providerId} ${modelId}`))),
      ).map((entry) => listedByKey.get(`${entry.providerId} ${entry.modelId}`) ?? entry);
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: 与 entries 同一组派生入参(entryOptions 经 ref / key 表达身份),entries 变即重算。
    [deferCatalog, entries, listHiddenProviderIds, userHiddenProviderIds],
  );
  /**
   * 收藏与最近的解析目录 = 常规清单 ∪ 被隐藏的模型。隐藏只决定常规分组里列不列,
   * 模型照常可调用,用户存过的收藏和最近不能因此解析不回来(包括在「已隐藏」区里刚点的星)。
   */
  const resolvableEntries = useMemo(() => {
    const known = new Set(entries);
    const extra = hiddenEntries.filter((entry) => !known.has(entry));
    return extra.length > 0 ? [...entries, ...extra] : entries;
  }, [entries, hiddenEntries]);
  const [hiddenExpanded, setHiddenExpanded] = useState(false);

  const localRailItems = remoteSources?.localRailItems;
  const remoteGroups = remoteSources?.groups;
  // 合并后的供应商与插件引擎(`sroute:`)收在「智能路由」那一格里，不占左栏：有它们时这一格就在，哪怕一条自己排的路由都没有。
  const mergedRouteIds = useMemo(
    () => [
      ...new Set([
        ...entries.map((entry) => entry.providerId).filter(isSourceRouteProviderId),
        ...mergedPluginEngines.map((engine) => engine.providerId),
      ]),
    ],
    [entries, mergedPluginEngines],
  );
  const hasModelGroupsView = modelGroupsView !== undefined || mergedRouteIds.length > 0 || !!hasMergedRoutes;
  // 本机的引擎格与另一台电脑上的引擎格分开排：一个字符串键表达两组的身份，目录没变就不重排。
  const pluginEngineTabsKey = JSON.stringify((pluginEngineTabs ?? []).map((tab) => [tab.providerId, tab.deviceId ?? '']));
  const deviceModelGroupTabsKey = (deviceModelGroupTabs ?? []).map((tab) => tab.deviceId).join('\n');
  const railItems = useMemo<UnifiedRailItem[]>(() => {
    // 远程 Agent:本机格按本机目录派生(此刻 entries 可能是某台电脑的目录),
    // 其后每台电脑一段远程供应商格。
    const items: UnifiedRailItem[] = !localRailItems ? buildUnifiedRail(
      entries.filter(entry => !foldedProviderIds?.has(entry.providerId)), undefined, providerOrder,
    ) : [
      ...localRailItems,
      ...(remoteGroups ?? []).flatMap((group) =>
        group.providerIds.map((providerId) => ({
          kind: 'remote-provider' as const,
          deviceId: group.deviceId,
          providerId,
        })),
      ),
    ];
    const engineTabs = (JSON.parse(pluginEngineTabsKey) as Array<[string, string]>)
      .map(([providerId, deviceId]) => ({ providerId, ...(deviceId ? { deviceId } : {}) }));
    const groupTabs = deviceModelGroupTabsKey ? deviceModelGroupTabsKey.split('\n').map((deviceId) => ({ deviceId })) : [];
    if (!hasModelGroupsView && engineTabs.length === 0) return withRemoteModelGroupRailItems(items, groupTabs);
    // 「模型组」紧跟「全部」(和「全部」一样跨供应商)；本机的插件引擎各占一格排在它后面、各供应商格之前。
    const all = items.findIndex((item) => item.kind === 'all');
    const inserted: UnifiedRailItem[] = [
      ...(hasModelGroupsView ? [{ kind: 'model-groups' as const }] : []),
      ...engineTabs.filter((tab) => !tab.deviceId).map((tab) => ({ kind: 'plugin-engine' as const, providerId: tab.providerId })),
    ];
    // 另一台电脑上的引擎排进那台电脑那一段(它的供应商格之后)。
    // 另一台电脑的「模型组」格排在那台电脑那一段最前面。
    return withRemoteModelGroupRailItems(withRemotePluginEngineRailItems(
      [...items.slice(0, all + 1), ...inserted, ...items.slice(all + 1)], engineTabs), groupTabs);
  }, [entries, providerOrder, localRailItems, remoteGroups, hasModelGroupsView, pluginEngineTabsKey, deviceModelGroupTabsKey, foldedProviderIds]);
  // rail 上的筛选目标消失(供应商断开 / 收藏清空)时回落「全部」,避免停在空视图。
  const railListed = rail.kind === 'all' || railItems.some((item) => railItemKey(item) === railItemKey(rail));
  useEffect(() => {
    if (railListed || restoredRailKeyRef.current === railItemKey(rail)) return;
    setRail({ kind: 'all' });
  }, [rail, railListed]);
  // 远程供应商格由调用方受控(它决定列表数据是哪台电脑的目录);本机格仍由面板自己记。
  const remoteActiveDeviceId = remoteSources?.active?.deviceId ?? null;
  const remoteActiveProviderId = remoteSources?.active?.providerId ?? null;
  const remoteRail = useMemo<UnifiedRailFilter | null>(
    () =>
      remoteActiveDeviceId !== null && remoteActiveProviderId !== null
        ? { kind: 'remote-provider', deviceId: remoteActiveDeviceId, providerId: remoteActiveProviderId }
        : null,
    [remoteActiveDeviceId, remoteActiveProviderId],
  );
  const effectiveRail = remoteRail ?? (query.trim() || !railListed ? RAIL_ALL : rail);
  // 切到另一台电脑的途中(或读取失败)列表数据还不是那台的目录:列表区只显示状态,不出行。
  const remoteListPending = remoteRail !== null && !remoteSources?.ready;
  // 「全部」那一格的上方页签(2026-12-01 用户裁决)：全部、最近使用、收藏。搜索时不分(跨所有模型)。
  const hasAllRecentTab = selectionPolicy !== 'official' && !deviceId;
  const hasAllFavoritesTab = selectionPolicy !== 'official';
  const allCellOpen = effectiveRail.kind === 'all' && !query.trim() && (hasAllRecentTab || hasAllFavoritesTab);
  const pickedAllSub = subPicks[ALL_CELL_KEY];
  const allSub = !allCellOpen ? null
    : pickedAllSub === ALL_SUB_RECENT && hasAllRecentTab ? ALL_SUB_RECENT
      : pickedAllSub === ALL_SUB_FAVORITES && hasAllFavoritesTab ? ALL_SUB_FAVORITES
        : ALL_SUB_ALL;
  // 「智能路由」那一格的二级菜单(2026-11-30 用户裁决)：全部、自己排的路由、每个合并后的供应商。合并后的供应商不占
  // 左栏；在这里选它的模型才是交给路由挑来源，在某个成员自己那一格里选就是只用那一家。没有合并后的供应商时这一格
  // 和以前一样只列自己排的路由，不出二级菜单。搜索时不分(搜索本来就跨所有来源)。
  const routeCellOpen = effectiveRail.kind === 'model-groups' && !effectiveRail.deviceId && mergedRouteIds.length > 0;
  const hasUserRoutes = modelGroupsView !== undefined;
  const pickedRouteSub = subPicks[ROUTE_CELL_KEY];
  const routeSub = !routeCellOpen ? null
    : pickedRouteSub === ROUTE_GROUPS && hasUserRoutes ? ROUTE_GROUPS
      : pickedRouteSub && mergedRouteIds.includes(pickedRouteSub) ? pickedRouteSub
        : ROUTE_ALL;
  const selectedMergedPluginEngine = useMemo(
    () => (routeSub !== null && routeSub !== ROUTE_ALL && routeSub !== ROUTE_GROUPS
      ? mergedPluginEngines.find((engine) => engine.providerId === routeSub) ?? null
      : null),
    [routeSub, mergedPluginEngines],
  );
  // 列表按哪一格算：停在某个合并后的供应商/插件引擎上时，就是那个路由自己的列表(它的收藏、它的模型、已隐藏的)；
  // 停在「全部」的「最近 / 收藏」页签上时，按对应子视图筛列表。
  const listRail = useMemo<UnifiedRailFilter>(
    () => (routeSub !== null && routeSub !== ROUTE_ALL && routeSub !== ROUTE_GROUPS && !selectedMergedPluginEngine
      ? { kind: 'provider', providerId: routeSub }
      : selectedMergedPluginEngine
        ? { kind: 'plugin-engine', providerId: selectedMergedPluginEngine.providerId }
        : allSub === ALL_SUB_RECENT
          ? { kind: 'recent' }
          : allSub === ALL_SUB_FAVORITES
            ? { kind: 'favorites' }
            : effectiveRail),
    [routeSub, selectedMergedPluginEngine, allSub, effectiveRail],
  );
  // 二级菜单停在「全部」：只列合并后的供应商那几段(自己排的路由由 modelGroupsView 画在它们前面)。
  const routeAllEntries = useMemo(
    () => (routeSub === ROUTE_ALL ? entries.filter((entry) => isSourceRouteProviderId(entry.providerId)) : null),
    [routeSub, entries],
  );
  const handleRailSelect = useCallback(
    (item: UnifiedRailItem) => {
      railTouchedRef.current = true;
      if (item.kind === 'remote-provider') {
        setRail(RAIL_ALL);
        remoteSources?.onActivate({ deviceId: item.deviceId, providerId: item.providerId });
        return;
      }
      // ★ / 全部回到任务电脑的收藏列表；每条远程收藏按自身来源解析，不能把视图锁在刚浏览的分享。
      if (remoteSources?.active) remoteSources.onActivate(null);
      restoredRailKeyRef.current = null;
      setRail(item);
    },
    [remoteSources],
  );

  // ── 行配置合成 ────────────────────────────────────────────────────────────
  // 「正在用的引擎」的口径 = 上面推 keepModel 时用的那一个(liveEngineAgent),不另起一份。
  // ★ 位置在 sections **之前**是硬要求:同引擎视图的过滤要注入 configOf 解析出的生效引擎
  // (见 sections 的 effectiveEngineOf),声明在后面会在首帧 TDZ 里炸掉。
  /** 这一行是不是**当前会话 / 草稿正在用的那一行**(来源 + 模型 + 引擎三者都对上)。 */
  const isLiveRow = useCallback(
    (entry: UnifiedModelEntry, config: UnifiedRowConfig): boolean =>
      // 外部给的是会话 / 草稿里存的 **wire id**,行身份是归一化 id —— 两头都认
      // (entryMatchesModelId),否则合并行之后选中的模型在列表里不高亮。
      entryMatchesModelId(entry, selected.modelId) &&
      (selected.providerId === null || selected.providerId === entry.providerId) &&
      (liveEngineAgent == null || liveEngineAgent === config.agent),
    [liveEngineAgent, selected.modelId, selected.providerId],
  );

  const resolveStoredEntryWithAlias = useCallback(
    (providerId: string, modelId: string) => {
      // 与列表同一个次序(buildUnifiedListSections)：成员已并进合并的供应商时，存下的记录落在合并后的那一行。
      const alias = resolveStoredProviderAlias?.(providerId, modelId);
      const aliased = alias ? resolveStoredModelEntry(resolvableEntries, alias.providerId, alias.modelId) : null;
      return aliased ?? resolveStoredModelEntry(resolvableEntries, providerId, modelId);
    },
    [resolvableEntries, resolveStoredProviderAlias],
  );

  // 收藏编辑与任务配置分开持久化；选中标记必须核对完整组合，不能只认历史 uid。
  // selected / liveEngineAgent / effort / fast 必须描述同一份实际配置。
  const activeFavoriteUid = useMemo(() => {
    const item = favorites.find((favorite) => favorite.uid === selectedFavoriteUid);
    if (!item) return null;
    const entry = resolveStoredEntryWithAlias(item.providerId, item.modelId);
    return entry &&
      favoriteMatchesSelection({
        entry,
        item,
        selected,
        agent: liveEngineAgent,
        effort: selectedEffort,
        fast: fastMode,
        agentFastModeCapable,
      })
      ? item.uid
      : null;
  }, [
    resolveStoredEntryWithAlias,
    favorites,
    selectedFavoriteUid,
    selected.providerId,
    selected.modelId,
    liveEngineAgent,
    selectedEffort,
    fastMode,
    agentFastModeCapable,
  ]);

  // ★ 引擎那一半(engineOverride / pinnedEngine / forceEngine 的合成与 isSelectedModelRow
  // 判据)在下方 effectiveEngineOf 里有一份**同构副本**(供 sections 过滤,避免把深度 / Fast
  // 的依赖打进列表重建)——改这里的引擎合成必须同步改那边。
  const configOf = useCallback(
    (
      entry: UnifiedModelEntry,
      /** 配置副本条目(收藏 / 最近)—— 只读它自存的引擎 / 深度 / Fast。 */
      copy: ModelConfigCopy | undefined,
      // 定宽 sizer 量的是「全部」视图,必须按那条轨解析,不能继承当前 effectiveRail
      // (否则兼容行被钉成 π 后量到更窄的三元组,切「全部」再弹宽)。
      railForConfig: UnifiedRailFilter,
    ): UnifiedRowConfig => {
      // 收藏 / 最近条目只读它自己存的副本(规格 §1.5),不掺模型默认与记忆。
      if (copy) {
        return resolveFavoriteRowConfig({ entry, item: copy, agentFastModeCapable });
      }
      // 两个版本号只作重算触发器:store 是模块级单例,值本身不进依赖。
      void enginePrefsVersion;
      void memoryVersion;
      // 当前草稿 / 会话**实际在用**的模型行:引擎显示强制与事实一致(正在跑什么就画
      // 什么),不受推荐 / override / pinned 摆布 —— 2026-08-14 实测抓到草稿在 pi 上跑
      // DeepSeek,行上却按推荐回落显示「Claude」。收藏配置被采用时，模型本体同样显示实际配置。
      const isSelectedModelRow =
        entryMatchesModelId(entry, selected.modelId) &&
        (selected.providerId === null || selected.providerId === entry.providerId);
      const personalized = selectionPolicy === 'personalized';
      const resolved = resolveUnifiedRowConfig({
        entry,
        ...(personalized
          ? { engineOverride: entry.aliasEntries ? readEntryPreference(entry, entryModelIds(entry), getEngineOverride) : enginePreferenceModelIds(entry).map(id => getEngineOverride(entry.providerId, id)).find(value => value !== undefined) }
          : {}),
        // ★ 记忆表按 **wire id** 存取(既有消费方的口径),不是行的归一化身份。
        ...(personalized
          ? {
              memoryEffort: (agent: AgentKind) =>
                readEntryPreference(entry, entryWireIds(entry, agent), (pid, id) => modelMemory?.getEffort(agent, pid, id)),
              memoryFast: (agent: AgentKind) =>
                readEntryPreference(entry, entryWireIds(entry, agent), (pid, id) => modelMemory?.getFast(agent, pid, id)),
            }
          : {}),
        agentFastModeCapable,
        // 会话内:无主场(或主场就在当前引擎)的模型默认落在**当前会话引擎**上。
        // 同引擎轨再加一道:未选中行显示/点选都钉在轨上 —— leftover override 不能把
        // π 轨里的 Claude 默认模型改道跨引擎(浮层在该轨也不提供 Harness 切换)。
        // 选中行必须先钉 live 引擎(草稿/另一会话留下的全局 override 不能改写正在跑的那一行)。
        ...(sessionAgent ? { pinnedEngine: engineOfAgentKind(sessionAgent) } : {}),
        ...(() => {
          if (isSelectedModelRow && liveEngineAgent) {
            return { forceEngine: engineOfAgentKind(liveEngineAgent) };
          }
          if (railForConfig.kind === 'engine' && entry.candidates.includes(railForConfig.agent)) {
            return { forceEngine: engineOfAgentKind(railForConfig.agent) };
          }
          return {};
        })(),
      });
      // **选中行读 live 值**,不读全局记忆:已建会话的深度 / Fast 由 DB / runtime 权威,
      // 其它对话改同一个模型的全局预设不该改写正在跑的这一条(与旧版 rowEffortOf /
      // fastOnOf 的选中行分支同语义)。
      const live = isLiveRow(entry, resolved);
      const thinkingCustomized = resolved.agent === 'pi' && resolved.capability?.thinkingToggle === true &&
        (live ? !thinkingEnabled : modelMemory?.getThinking?.(
          resolved.agent, entry.providerId, resolved.wireModelId ?? entry.modelId,
        ) === false);
      const base = thinkingCustomized ? { ...resolved, customized: true } : resolved;
      if (!live) return base;
      const efforts: readonly string[] = base.efforts;
      const liveEffort =
        selectedEffort && efforts.includes(selectedEffort) ? selectedEffort : base.effort;
      const liveFast = base.fastCapable ? fastMode : false;
      if (liveEffort === base.effort && liveFast === base.fast) return base;
      return {
        ...base,
        effort: liveEffort,
        fast: liveFast,
        customized:
          base.customized ||
          !!liveFast ||
          (liveEffort !== null &&
            base.capability?.defaultEffort != null &&
            liveEffort !== base.capability.defaultEffort),
      };
    },
    [
      activeFavoriteUid,
      agentFastModeCapable,
      enginePrefsVersion,
      getEngineOverride,
      fastMode,
      isLiveRow,
      liveEngineAgent,
      memoryVersion,
      thinkingMemoryVersion,
      thinkingEnabled,
      modelMemory,
      selected.modelId,
      selected.providerId,
      selectedEffort,
      selectionPolicy,
      sessionAgent,
    ],
  );

  /**
   * 同引擎视图的生效引擎解析器:给列表做排序优先级(默认/选过的本引擎在前),
   * 并过滤收藏区。详见 buildUnifiedListSections。
   *
   * 这是 `configOf` 的**引擎那一半的同构副本**(2026-08-19 预审 P2-4):不能直接用
   * configOf —— 它的依赖里有 fastMode / selectedEffort / memoryVersion / agentFastModeCapable,
   * 进了 sections 的 useMemo 之后,hover 开浮层、拖档、Fast 开关的每一次 render 都会重建
   * 整张联合列表(连同定宽 sizer 与浮层 repositionKey),正是本文件 predicatesRef 注释里
   * 写在案的那类坑。引擎解析在 resolveUnifiedRowConfig / resolveFavoriteRowConfig 里只由
   * 候选 ⊕ override ⊕ pinned ⊕ 主场 ⊕ forceEngine(以及收藏副本自存的引擎)决定,与深度 /
   * Fast 记忆完全无关 —— 所以这里不传 memoryEffort / memoryFast / agentFastModeCapable,
   * 依赖只收引擎真正相关的几项。
   *
   * 与 configOf 的 override / pinned / 选中行 forceEngine **同构**,但同引擎轨上故意分叉:
   * configOf 把显示/点选钉在轨引擎,这里不钉 —— 否则排序键全变成当前轨,优先/兼容段塌掉。
   */
  const effectiveEngineOf = useCallback(
    (entry: UnifiedModelEntry, favorite?: ModelConfigCopy): UnifiedEngine => {
      if (favorite) {
        // 收藏行引擎 = 副本自存引擎(掉出候选回落推荐)。不传 agentFastModeCapable:
        // 它只影响 fast/fastCapable,不影响 engine。
        return resolveFavoriteRowConfig({ entry, item: favorite }).engine;
      }
      void enginePrefsVersion;
      const isSelectedModelRow =
        entryMatchesModelId(entry, selected.modelId) &&
        (selected.providerId === null || selected.providerId === entry.providerId);
      return resolveUnifiedRowConfig({
        entry,
        ...(selectionPolicy === 'personalized'
          ? { engineOverride: entry.aliasEntries ? readEntryPreference(entry, entryModelIds(entry), getEngineOverride) : enginePreferenceModelIds(entry).map(id => getEngineOverride(entry.providerId, id)).find(value => value !== undefined) }
          : {}),
        ...(sessionAgent ? { pinnedEngine: engineOfAgentKind(sessionAgent) } : {}),
        ...(isSelectedModelRow && liveEngineAgent
          ? { forceEngine: engineOfAgentKind(liveEngineAgent) }
          : {}),
      }).engine;
    },
    [
      activeFavoriteUid,
      enginePrefsVersion,
      getEngineOverride,
      liveEngineAgent,
      selected.modelId,
      selected.providerId,
      selectionPolicy,
      sessionAgent,
    ],
  );

  // ── 收藏区里其他电脑上的收藏(远程 Agent,浏览任务所在电脑的目录时)────────────────
  // 它们与本目录的收藏存在同一份列表里(运行位置编进 providerId),这里按那台电脑的目录解析:
  // 目录在且模型还在 → 正常行;目录还在读 / 读取失败 → 置灰占位行;目录里已经没有 → 本轮不显示(不删)。
  const deviceFavoriteGroups = remoteSources?.groups;
  const unavailableDeviceIds = remoteSources?.unavailableDeviceIds;
  const deviceFavoritesEnabled =
    !!remoteSources?.onSelectDeviceFavorite &&
    !remoteSources.active &&
    selectionPolicy === 'personalized';
  const resolveDeviceFavorite = useMemo(() => {
    if (!deviceFavoritesEnabled) return undefined;
    return (item: ModelFavoriteItem): ForeignFavoriteRow | null => {
      const shareDeviceId = sharedFavoriteSources.get(item.providerId);
      const share = shareDeviceId ? parseProviderShareFavoriteSource(item.providerId) : null;
      const source = share && shareDeviceId
        ? { deviceId: shareDeviceId, providerId: share.providerId }
        : agentDeviceOfFavorite(item.providerId, favoritesHomeDeviceId);
      if (!source) return null;
      const favorite: ModelFavoriteItem = { ...item, providerId: source.providerId };
      const group = deviceFavoriteGroups?.find((candidate) => candidate.deviceId === source.deviceId);
      if (group) {
        const ofProvider = group.entries.filter((candidate) => candidate.providerId === source.providerId);
        const entry = resolveStoredModelEntry(ofProvider, source.providerId, item.modelId);
        return entry ? { entry, favorite, agentDeviceId: source.deviceId } : null;
      }
      return unavailableDeviceIds?.includes(source.deviceId)
        ? {
            entry: unavailableFavoriteEntry(favorite),
            favorite,
            agentDeviceId: source.deviceId,
            unavailable: true,
          }
        : null;
    };
  }, [deviceFavoritesEnabled, favoritesHomeDeviceId, deviceFavoriteGroups, unavailableDeviceIds, sharedFavoriteSources]);

  const resolvePluginFavorite = useMemo(() => {
    if (!pluginEngines || selectionPolicy === 'official') return undefined;
    return (item: ModelFavoriteItem): ResolvedPluginEngineFavorite | null =>
      resolvePluginEngineFavorite(item, pluginEngines.engines, {
        homeDeviceId: favoritesHomeDeviceId,
        sharedFavoriteSources,
        running: pluginEngines.running,
        ...(resolveStoredPluginEngineAlias ? { resolveAlias: resolveStoredPluginEngineAlias } : {}),
      });
  }, [pluginEngines, selectionPolicy, favoritesHomeDeviceId, sharedFavoriteSources, resolveStoredPluginEngineAlias]);
  // 「智能路由 → 全部」的收藏只认这一格里的东西：合并后的供应商的模型、合并后的插件引擎的模型。
  // 收藏解析时只在合并后的供应商里找(存的是成员时由别名落到合并那一行)，其它来源的收藏不进这一页。
  const routeAllResolvableEntries = useMemo(
    () => (routeSub === ROUTE_ALL ? resolvableEntries.filter((entry) => isSourceRouteProviderId(entry.providerId)) : null),
    [routeSub, resolvableEntries],
  );
  const routeAllPluginFavorite = useMemo(() => {
    if (routeSub !== ROUTE_ALL || !resolvePluginFavorite || mergedPluginEngines.length === 0) return undefined;
    return (item: ModelFavoriteItem): ResolvedPluginEngineFavorite | null => {
      const resolved = resolvePluginFavorite(item);
      return resolved && mergedPluginEngines.some((engine) => isSamePluginEngineChoice(engine, resolved.engine))
        ? resolved
        : null;
    };
  }, [routeSub, resolvePluginFavorite, mergedPluginEngines]);
  const defaultPluginModelLabel = t('newChat.pluginEngines.defaultModel');
  const matchesPluginFavorite = useCallback(
    (resolved: ResolvedPluginEngineFavorite, q: string) =>
      matchesPluginEngineFavoriteQuery(resolved, q, defaultPluginModelLabel),
    [defaultPluginModelLabel],
  );

  // 已有任务的「推荐」= 当前模型 + 同引擎模型。
  const liveRecommendation = scope === 'session' && liveEngineAgent
    ? { agent: liveEngineAgent, providerId: selected.providerId, modelId: selected.modelId }
    : null;
  const recommendationKey = liveRecommendation
    ? `${liveRecommendation.agent}\n${liveRecommendation.providerId ?? ''}\n${liveRecommendation.modelId}`
    : '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: recommendationKey 表达推荐口径的身份。
  const recommendation = useMemo(() => liveRecommendation, [recommendationKey]);

  const listedSections = useMemo(
    () =>
      deferCatalog ? [] : routeAllEntries ? buildUnifiedListSections({
        entries: routeAllEntries,
        favorites,
        ...(routeAllPluginFavorite
          ? {
              resolvePluginEngineFavorite: routeAllPluginFavorite,
              matchesPluginEngineFavorite: matchesPluginFavorite,
            }
          : {}),
        query: '',
        rail: RAIL_ALL,
        effectiveEngineOf,
        providerOrder,
        ...(routeAllResolvableEntries && routeAllResolvableEntries !== routeAllEntries
          ? { resolveEntries: routeAllResolvableEntries }
          : {}),
        ...(resolveStoredProviderAlias ? { resolveStoredProviderAlias } : {}),
      }) : buildUnifiedListSections({
        entries,
        favorites,
        recentModels,
        ...(resolveDeviceFavorite ? { resolveForeignFavorite: resolveDeviceFavorite } : {}),
        ...(resolvePluginFavorite
          ? {
              resolvePluginEngineFavorite: resolvePluginFavorite,
              matchesPluginEngineFavorite: matchesPluginFavorite,
            }
          : {}),
        query,
        matchesQuery: (entry, q) => matchesModelName({
          id: entry.modelId, displayName: entry.displayName, description: entry.description,
        }, q, t),
        rail: listRail,
        effectiveEngineOf,
        providerOrder,
        ...(foldedProviderIds?.size ? { listHiddenProviderIds: foldedProviderIds } : {}),
        ...(resolvableEntries !== entries ? { resolveEntries: resolvableEntries } : {}),
        ...(resolveStoredProviderAlias ? { resolveStoredProviderAlias } : {}),
        ...(recommendation ? { recommendation } : {}),
      }),
    [deferCatalog, entries, resolvableEntries, resolveStoredProviderAlias, favorites, recentModels, resolveDeviceFavorite, resolvePluginFavorite, matchesPluginFavorite, query, listRail, routeAllEntries, routeAllResolvableEntries, routeAllPluginFavorite, effectiveEngineOf, providerOrder, t, recommendation, foldedProviderIds],
  );
  // 已隐藏区只跟「全部」与某个供应商的视图走(收藏 / 最近 / 模型组是另一种清单);
  // 搜索时 effectiveRail 已回到「全部」,所以搜索天然覆盖所有被隐藏的模型。
  const hiddenSections = useMemo(
    () =>
      deferCatalog || (listRail.kind !== 'all' && listRail.kind !== 'provider')
        ? []
        : buildUnifiedListSections({
            entries: hiddenEntries,
            favorites: [],
            query,
            matchesQuery: (entry, q) => matchesModelName({
              id: entry.modelId, displayName: entry.displayName, description: entry.description,
            }, q, t),
            rail: listRail,
            effectiveEngineOf,
            providerOrder,
          }).map((section) => ({ ...section, key: `hidden:${section.key}`, hidden: true as const })),
    [deferCatalog, hiddenEntries, query, listRail, effectiveEngineOf, providerOrder, t],
  );
  const hiddenRowCount = hiddenSections.reduce((count, section) => count + section.rows.length, 0);
  // 当前选中的模型就在隐藏区里时直接展开:打开面板必须看得见自己正在用什么。
  const selectedIsHidden = hiddenSections.some((section) =>
    section.rows.some((row) =>
      !row.pluginEngine && row.entry.providerId === selected.providerId && entryMatchesModelId(row.entry, selected.modelId)));
  const hiddenShown = hiddenRowCount > 0 && (hiddenExpanded || selectedIsHidden || query.trim() !== '');
  // 一个供应商里有好几家厂商的模型(Cindy AI 这样的聚合来源)时，列表顶上按厂商分一层(PickerSubTabs)：全部，或某一家。
  // 厂商只是显示上的归类(modelBrand，与设置里「按品牌」同一个判断)，不参与选路、不合并 id。三家以上才出现；
  // 认不出厂商的模型只在「全部」里。搜索时不分(搜索本来就跨所有来源)。
  const brandRailKey = effectiveRail.kind === 'provider' && !query.trim() ? railItemKey(effectiveRail) : null;
  const brandTabs = useMemo<PickerSubTab[] | null>(() => {
    if (!brandRailKey) return null;
    const brands = new Map<string, NonNullable<ReturnType<typeof modelBrand>>>();
    for (const section of listedSections) {
      for (const row of section.rows) {
        const brand = row.pluginEngine ? undefined : modelBrand({ id: row.entry.modelId });
        if (brand && !brands.has(brand.key)) brands.set(brand.key, brand);
      }
    }
    if (brands.size < MODEL_BRAND_TABS_FROM) return null;
    // 图标借用供应商那一套(同一份品牌图形)；没有图形的厂商由它按名字画首字。
    const marks = [...brands.values()].map((brand) => ({
      id: `brand:${brand.key}`, name: localizedBrandName(brand, t), ...(brand.logoKind ? { logoKind: brand.logoKind } : {}),
    })) as unknown as ProviderView[];
    return [
      { key: BRAND_ALL, label: t('newChat.modelSelector.unified.railAll'), icon: <LayoutGrid size={15} /> },
      ...marks.map((mark) => ({
        key: mark.id.slice('brand:'.length), label: mark.name, icon: <ProviderRailMark providerId={mark.id} providers={marks} />,
      })),
    ];
  }, [brandRailKey, listedSections, t]);
  // 每一格各记各的：离开再回来、下次打开选择器，都还停在上次筛的那一家(选中的胶囊写着名字，看得出列表为什么短)。
  // 那一家这次不在了(模型下架)或正在搜索，就是「全部」。
  const pickedBrand = brandRailKey ? subPicks[brandRailKey] : undefined;
  const activeBrand = brandTabs && pickedBrand && brandTabs.some((tab) => tab.key === pickedBrand) ? pickedBrand : BRAND_ALL;
  const pickBrand = useCallback((railKey: string, brand: string) => {
    subTouchedRef.current = true;
    const sub = brand === BRAND_ALL ? null : brand;
    setSubPicks((previous) => Object.fromEntries([
      ...Object.entries(previous).filter(([key]) => key !== railKey),
      ...(sub ? [[railKey, sub] as [string, string]] : []),
    ]));
  }, []);
  const allTabs = useMemo<PickerSubTab[] | null>(() => (allSub === null ? null : [
    { key: ALL_SUB_ALL, label: t('newChat.modelSelector.unified.railAll'), icon: <LayoutGrid size={15} /> },
    ...(hasAllRecentTab ? [{ key: ALL_SUB_RECENT, label: t('newChat.modelSelector.unified.railRecent'), icon: <History size={15} /> }] : []),
    ...(hasAllFavoritesTab ? [{
      key: ALL_SUB_FAVORITES,
      label: t('newChat.modelSelector.unified.railFavorites'),
      icon: <Star size={15} fill={allSub === ALL_SUB_FAVORITES ? 'currentColor' : 'none'} />,
    }] : []),
  ]), [allSub, hasAllRecentTab, hasAllFavoritesTab, t]);
  const routeTabs = useMemo<PickerSubTab[] | null>(() => (routeSub === null ? null : [
    { key: ROUTE_ALL, label: t('newChat.modelSelector.unified.railAll'), icon: <LayoutGrid size={15} /> },
    ...(hasUserRoutes ? [{ key: ROUTE_GROUPS, label: t('modelGroups.picker.autoTab'), icon: <Sparkles size={15} /> }] : []),
    ...mergedRouteIds.map((providerId) => {
      const mergedEngine = mergedPluginEngines.find((engine) => engine.providerId === providerId);
      if (mergedEngine) {
        const full = pluginEngineChoiceLabel(mergedEngine);
        const short = routeTabLabel?.(providerId)?.trim() || full;
        return {
          key: providerId,
          label: short,
          ...(full && full !== short ? { tip: full } : {}),
          icon: (
            <RouteSourceMark markSize={14}>
              <PluginEngineIcon iconDataUrl={mergedEngine.iconDataUrl} size={14} />
            </RouteSourceMark>
          ),
        };
      }
      const full = providerHeading(providerId);
      const short = routeTabLabel?.(providerId)?.trim() || full;
      return {
        key: providerId,
        label: short,
        ...(full && full !== short ? { tip: full } : {}),
        icon: (
          <RouteSourceMark markSize={14}>
            <ProviderRailMark providerId={providerId} providers={providers} />
          </RouteSourceMark>
        ),
      };
    }),
  ]), [routeSub, hasUserRoutes, mergedRouteIds, mergedPluginEngines, pluginEngineChoiceLabel, providerHeading, routeTabLabel, providers, t]);
  const sections = useMemo(() => {
    const all = hiddenShown ? [...listedSections, ...hiddenSections] : listedSections;
    if (activeBrand === BRAND_ALL) return all;
    return all
      .map((section) => ({ ...section, rows: section.rows.filter((row) => !row.pluginEngine && modelBrand({ id: row.entry.modelId })?.key === activeBrand) }))
      .filter((section) => section.rows.length > 0);
  }, [hiddenShown, listedSections, hiddenSections, activeBrand]);

  const closeFlyout = useCallback(() => {
    setFlyAnchor(null);
    setFlyAnchorEl(null);
  }, []);
  useEffect(() => {
    favoriteFeedbackMountedRef.current = true;
    return () => {
      favoriteFeedbackMountedRef.current = false;
      if (favoriteTimerRef.current !== null) clearTimeout(favoriteTimerRef.current);
      favoriteTimerRef.current = null;
    };
  }, []);

  // 切换事务 in-flight 时面板会 interactionDisabled 置灰,但浮层不能收 —— 收了就是
  // 「改思维闪关菜单」(Chris 2026-08-20):改档走 performAgentSwitch → disabled → 浮层没了。

  const isSelectedRow = useCallback(
    (anchor: UnifiedAnchor, entry: UnifiedModelEntry): boolean => {
      if (anchor.kind === 'fav') return false;
      // 最近行 = 配置副本:选中态按**整份配置**核对(同模型不同档位各占一行,不能都打上
      // 选中底色)。与收藏锚点同一条判据,只是没有 uid、以副本身份为锚点。
      if (anchor.kind === 'recent') {
        const item = recentModels.find(
          (candidate) => modelConfigCopyIdentity(candidate) === anchor.key,
        );
        return (
          !!item &&
          favoriteMatchesSelection({
            entry,
            item,
            selected,
            agent: liveEngineAgent,
            effort: selectedEffort,
            fast: fastMode,
            agentFastModeCapable,
          })
        );
      }
      // 会话 / 草稿存的是 wire id;按「行 id 或任一引擎 wire id 命中」解析(合并行契约)。
      return (
        entryMatchesModelId(entry, selected.modelId) &&
        (selected.providerId === null || selected.providerId === anchor.providerId)
      );
    },
    [
      agentFastModeCapable,
      fastMode,
      liveEngineAgent,
      recentModels,
      selected.modelId,
      selected.providerId,
      selectedEffort,
    ],
  );

  /** ☆ 点亮 0.7s 后恢复(规格 §1.5:源头行不持有收藏态,只给一次动作反馈)。 */
  const flashFavorite = (key: string) => {
    // Saving can finish after the picker unmounts, after its timer cleanup ran.
    if (!favoriteFeedbackMountedRef.current) return;
    setJustFavorited(key);
    if (favoriteTimerRef.current !== null) clearTimeout(favoriteTimerRef.current);
    favoriteTimerRef.current = setTimeout(() => {
      favoriteTimerRef.current = null;
      setJustFavorited(null);
    }, FAVORITE_FEEDBACK_MS);
  };

  // ── 写入(引擎 / 深度 / Fast / 收藏 / 选中)────────────────────────────────
  // 这些是**唯一**会改用户数据的地方,集中在一个 hook 里(useUnifiedRowActions),
  // 便于逐条对照规格审:哪一步写 store、哪一步交给调用方、哪一步什么都不写。
  const {
    applyEngine,
    applyEffort,
    applyFast,
    resetToRecommended,
    addFavorite,
    removeFavorite,
    selectRow,
    pending: actionPending,
    optimistic: optimisticConfig,
    runExternal,
  } = useUnifiedRowActions({
    engineStore: preferenceStore?.engines,
    favoriteStore: isSharedProvider
      ? sharedFavorites.store
      : remoteSources ? agentDeviceFavorites.store : preferenceStore ? preferenceStore.favorites.store : deviceId ? remoteFavorites.store : undefined,
    onFavoriteError: () => toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed')),
    interactionDisabled,
    recordRecentUsage,
    resolveStoredIdentity,
    isLiveRow,
    // 两笔实时写入(深度 + Fast)里第二笔失败时回滚第一笔用的原值,以及收藏 live 判定
    // 要比的实时深度 / Fast —— 与 configOf 里「选中行读 live 值」取的是同一个格子。
    liveEffort: selectedEffort,
    liveFast: fastMode,
    liveThinking: thinkingEnabled,
    modelMemory,
    onEffortChangeLive,
    onFastModeChangeLive,
    onThinkingChangeLive,
    onSelect,
    onConfigure,
    onSelectedFavoriteAnchorClear,
    sessionEngineFilter,
    sessionAgent,
    // 「假设引擎 override = engine」的行配置:目标引擎的 wire id / 深度记忆 / Fast 记忆
    // 一次解析齐(applyEngine 的选中行分支用,详见 useUnifiedRowActions)。
    resolveEngineConfig: (entry, engine) =>
      resolveUnifiedRowConfig({
        entry,
        engineOverride: engine,
        memoryEffort: (agent) =>
          readEntryPreference(entry, entryWireIds(entry, agent), (pid, id) => modelMemory?.getEffort(agent, pid, id)),
        memoryFast: (agent) =>
          readEntryPreference(entry, entryWireIds(entry, agent), (pid, id) => modelMemory?.getFast(agent, pid, id)),
        agentFastModeCapable,
      }),
    // 「按这份收藏副本解析该行」——与收藏行渲染(configOf 的 favorite 分支)走**同一个**
    // resolveFavoriteRowConfig:编辑选中收藏的引擎时,新引擎的 wire id / 档位回落 / Fast
    // 能力必须与编辑完之后行上显示的那一份逐字一致(详见 useUnifiedRowActions)。
    // uid 在这里无意义(解析只看配置),配置副本类型直接兼容收藏条目。
    resolveFavoriteConfig: (entry, favorite) =>
      resolveFavoriteRowConfig({ entry, item: favorite, agentFastModeCapable }),
    // 「该行没有收藏语境时的默认配置」:引擎 = 推荐 ⊕ 用户 override ⊕ 会话 pinned(与
    // configOf 的模型行分支同一套合成,少给一路就会算出一个用户从没见过的引擎),
    // **刻意不传 memoryEffort / memoryFast** —— 回落的是「该模型的默认」,不是用户上次在
    // 那个引擎上留下的自定义档;两个记忆访问器缺省时 resolveUnifiedRowConfig 自然给出
    // 目录默认档 + Fast 关。删除当前选中的收藏时按它回落(见 useUnifiedRowActions)。
    resolveDefaultRowConfig: (entry) =>
      resolveUnifiedRowConfig({
        entry,
        ...(selectionPolicy === 'personalized'
          ? { engineOverride: entry.aliasEntries ? readEntryPreference(entry, entryModelIds(entry), getEngineOverride) : enginePreferenceModelIds(entry).map(id => getEngineOverride(entry.providerId, id)).find(value => value !== undefined) }
          : {}),
        agentFastModeCapable,
        ...(sessionAgent ? { pinnedEngine: engineOfAgentKind(sessionAgent) } : {}),
      }),
    selectedFavoriteUid: activeFavoriteUid,
    onFavoriteFlash: flashFavorite,
    onBeforeRemoveFavorite: (anchor) => {
      if (sameAnchor(flyAnchor, anchor)) closeFlyout();
    },
  });

  const pluginFavoriteEncodeOptions = useMemo(
    () => ({
      homeDeviceId: favoritesHomeDeviceId,
      shareFavoriteKeys,
      wireLimit: !!favoritesListDeviceId,
    }),
    [favoritesHomeDeviceId, shareFavoriteKeys, favoritesListDeviceId],
  );
  const selectPluginEngineFavorite = (resolved: ResolvedPluginEngineFavorite) => {
    if (!pluginEngines) return;
    void runExternal(async () => {
      const result = pluginEngines.onSelect({
        providerId: resolved.engine.providerId,
        modelId: resolved.row.id,
        ...(resolved.effort ? { effort: resolved.effort } : {}),
        ...(resolved.engine.deviceId ? { deviceId: resolved.engine.deviceId } : {}),
      });
      const applied = typeof result === 'object' ? await result : result;
      if (applied !== false) onPluginEnginePicked?.();
      return applied;
    });
  };
  const storedPluginFavoriteTarget = (
    engine: PluginEngineChoice,
    modelId?: string,
  ): { providerId: string; modelId: string; deviceId?: string } | null => {
    if (!isSourceRouteProviderId(engine.providerId)) {
      return {
        providerId: engine.providerId,
        modelId: modelId ?? '',
        ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
      };
    }
    if (!resolveStoredPluginEngineIdentity) return null;
    if (modelId !== undefined) {
      return resolveStoredPluginEngineIdentity(engine.providerId, modelId);
    }
    for (const model of engine.models) {
      const target = resolveStoredPluginEngineIdentity(engine.providerId, model.id);
      if (target && pluginEngineFavoriteProviderId(target, pluginFavoriteEncodeOptions) !== null) {
        return target;
      }
    }
    if (engine.defaultModelAllowed !== false) {
      const target = resolveStoredPluginEngineIdentity(engine.providerId, PLUGIN_ENGINE_DEFAULT_MODEL);
      if (target && pluginEngineFavoriteProviderId(target, pluginFavoriteEncodeOptions) !== null) {
        return target;
      }
    }
    return null;
  };
  const pluginEngineFavoritesController: PluginEngineFavoritesController | undefined =
    pluginEngines && selectionPolicy === 'personalized'
      ? {
          canFavorite: (engine, modelId) => {
            const target = storedPluginFavoriteTarget(engine, modelId);
            return !!target && pluginEngineFavoriteProviderId(target, pluginFavoriteEncodeOptions) !== null;
          },
          addFavorite: (engine, modelId, effort, flashKey) => {
            const target = storedPluginFavoriteTarget(engine, modelId);
            if (!target) return;
            const config = pluginEngineFavoriteConfig(
              target,
              target.modelId,
              effort,
              pluginFavoriteEncodeOptions,
            );
            if (!config) return;
            void runExternal(async () => {
              try {
                await homeFavoriteStore.add(config);
                flashFavorite(flashKey);
              } catch {
                toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed'));
                return false;
              }
            });
          },
          removeFavorite: (uid) => {
            if (flyAnchor?.kind === 'fav' && flyAnchor.uid === uid) closeFlyout();
            void runExternal(async () => {
              try {
                await homeFavoriteStore.remove(uid);
              } catch {
                toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed'));
                return false;
              }
            });
          },
          updateFavoriteEffort: (resolved, nextEffort) => {
            if (nextEffort === resolved.effort) return true;
            return runExternal(async () => {
              const live = isPluginEngineFavoriteActive(
                resolved,
                pluginEngines.active,
                pluginEngines.running,
              );
              const selectionBase = {
                providerId: resolved.engine.providerId,
                modelId: resolved.row.id,
                ...(resolved.engine.deviceId ? { deviceId: resolved.engine.deviceId } : {}),
              };
              const applyEffort = pluginEngines.onSelectEffort ?? pluginEngines.onSelect;
              if (live) {
                try {
                  const res = applyEffort({ ...selectionBase, effort: nextEffort });
                  const applied = typeof res === 'object' ? await res : res;
                  if (applied === false) return false;
                } catch {
                  return false;
                }
              }
              try {
                await homeFavoriteStore.update(resolved.favorite.uid, { effort: nextEffort });
              } catch {
                if (live && resolved.effort) {
                  try {
                    await applyEffort({ ...selectionBase, effort: resolved.effort });
                  } catch {
                    // Best-effort rollback; error toast still informs the user.
                  }
                }
                toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed'));
                return false;
              }
            });
          },
          justFavoritedKey: justFavorited,
          configurationEnabled: configurationEnabled === true,
          interactionDisabled: interactionDisabled || actionPending,
        }
      : undefined;

  const harnessOnly = configurationEnabled === 'harness';

  // ── 浮层 ─────────────────────────────────────────────────────────────────
  const flyTarget = useMemo(() => {
    if (!flyAnchor) return null;
    for (const section of sections) {
      for (const row of section.rows) {
        if (sameAnchor(row.anchor, flyAnchor)) return row;
      }
    }
    return null;
  }, [flyAnchor, sections]);

  // 锚点行被过滤掉(搜索 / rail 切换 / 收藏删除)时收起浮层,不留悬空浮层。
  useEffect(() => {
    if (flyAnchor && !flyTarget) closeFlyout();
  }, [closeFlyout, flyAnchor, flyTarget]);

  const quickMenuTarget = useMemo(() => {
    if (!quickMenu) return null;
    for (const section of sections) {
      for (const row of section.rows) {
        if (sameAnchor(row.anchor, quickMenu.anchor)) return row;
      }
    }
    return null;
  }, [quickMenu, sections]);
  useEffect(() => {
    if (quickMenu && !quickMenuTarget) setQuickMenu(null);
  }, [quickMenu, quickMenuTarget]);
  const toggleQuickMenu = (anchor: UnifiedAnchor, element: HTMLElement) => {
    if (configurationEnabled !== true || interactionDisabled) return;
    closeFlyout();
    setQuickMenu((current) => (current && sameAnchor(current.anchor, anchor) ? null : { anchor, element }));
  };

  const revealFlyout = (anchor: UnifiedAnchor, element: HTMLElement, toggle = false) => {
    if (!configurationEnabled || interactionDisabled) return;
    setQuickMenu(null);
    if (toggle && sameAnchor(flyAnchor, anchor)) {
      closeFlyout();
      return;
    }
    setFlyAnchorEl((current) => (current === element ? current : element));
    setFlyAnchor((current) => (sameAnchor(current, anchor) ? current : anchor));
  };

  /** ← 键:开浮层并把焦点送进去(浮层挂载 + 定位要一帧,故在 rAF 后再找可聚焦项)。 */
  const revealFlyoutForKeyboard = (anchor: UnifiedAnchor, element: HTMLElement) => {
    if (!configurationEnabled || interactionDisabled) return;
    revealFlyout(anchor, element);
    requestAnimationFrame(() => {
      const focusable = flyoutRef.current?.querySelector<HTMLElement>(
        'button:not(:disabled), [role="slider"]:not([aria-disabled="true"])',
      );
      focusable?.focus();
    });
  };

  /**
   * 小节标题:收藏 / 最近 / 推荐 / 供应商分组(Chris 2026-08-13 裁决:按供应商,
   * 不按模型家族;组名与模型设置页同一套 providerLabel)。
   */
  const sectionLabel = useCallback((section: (typeof sections)[number]): string =>
    section.kind === 'favorites'
      ? t('newChat.modelSelector.unified.favoritesGroup')
      : section.kind === 'recent'
        ? t('newChat.modelSelector.unified.recentGroup')
        : section.kind === 'recommended'
        ? t('newChat.modelSelector.unified.recommended')
      : section.group
        ? providerHeading(section.group.providerId)
        : '', [providerHeading, t]);

  const quotaProviderOf = (section: (typeof sections)[number]): string | null => {
    if (section.group?.type === 'provider') return section.group.providerId;
    const first = section.rows[0];
    if (!first || first.pluginEngine || section.rows.some(row => row.pluginEngine || row.agentDeviceId || row.entry.providerId !== first.entry.providerId)) return null;
    if (sections.some(other => other.group?.type === 'provider' && other.group.providerId === first.entry.providerId)) return null;
    const firstSourceSection = sections.find(other => other.rows.length > 0 && other.rows.every(row =>
      !row.pluginEngine && !row.agentDeviceId && row.entry.providerId === first.entry.providerId));
    return firstSourceSection === section ? first.entry.providerId : null;
  };
  const favoritesSection = sections.find((section) => section.kind === 'favorites');
  const separateAllPrefix = listRail.kind === 'all' && (!!pinnedTop || !!visiblePluginEngines?.engines.length);
  // 「智能路由 → 全部」的收藏也要压在自己排的路由与合并后的插件引擎上面，所以同样从列表里拿出来画在前缀里。
  const favoritesInPrefix = separateAllPrefix || routeSub === ROUTE_ALL;
  const listSections = useMemo(() => favoritesInPrefix ? sections.filter((section) => section.kind !== 'favorites') : sections, [favoritesInPrefix, sections]);
  const hasVisiblePluginEngineMatch =
    !!visiblePluginEngines &&
    matchPluginEngineRows(
      visiblePluginEngines.engines,
      query,
      (engine) => activePluginEngineModelId(visiblePluginEngines.active, engine),
      defaultPluginModelLabel.toLowerCase(),
    ) > 0;
  /**
   * 「已隐藏」区的入口:折叠时排在列表末尾,展开后变成该区的标题。搜索词或当前选中项
   * 把它强制展开时仍可点,只是收不起来(aria-expanded 如实反映)。
   */
  const hiddenDisclosure = hiddenRowCount > 0 ? (
    <button
      type="button"
      data-hidden-models-toggle
      aria-expanded={hiddenShown}
      title={t('newChat.modelSelector.unified.hiddenGroupHint')}
      onClick={() => setHiddenExpanded((open) => !open)}
      className={cn(
        'mt-1 flex w-full items-center gap-1 rounded-[8px] px-2.5 py-1.5 text-left text-12 font-medium leading-[1.33]',
        'text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-[var(--surface-hover)]',
      )}
    >
      <ChevronRight
        size={12}
        aria-hidden
        className={cn('shrink-0 transition-transform motion-reduce:transition-none', hiddenShown && 'rotate-90')}
      />
      <span className="truncate">
        {t('newChat.modelSelector.unified.hiddenGroup', { count: hiddenRowCount })}
      </span>
    </button>
  ) : null;
  const hasRows = sections.some((section) => section.rows.length > 0);
  // Search must not switch renderers, and growing a live list must not replace
  // a focused row or an open flyout's anchor. Keep the window once it is active.
  const hasLargeCatalog = resolvableEntries.length + favorites.length + recentModels.length >= VIRTUAL_MODEL_LIST_MIN_ROWS;
  const [windowed, setWindowed] = useState(hasLargeCatalog);
  const waitingForWindow = hasLargeCatalog && !windowed && !flyAnchor;
  useLayoutEffect(() => {
    if (waitingForWindow && !listRef.current?.contains(document.activeElement)) setWindowed(true);
  }, [waitingForWindow]);
  const windowEnabled = windowed && hasRows && !remoteListPending && !catalogNotice && effectiveRail.kind !== 'model-groups' && effectiveRail.kind !== 'plugin-engine';
  // Locked rows share one shape; only the copy and the click target depend on why they are locked.
  const lockedRowLabels = (entry: UnifiedModelEntry) =>
    entry.upstreamAccess
      ? { label: upstreamApplicationLabel, unlockLabel: upstreamApplicationUnlockLabel }
      : { label: paymentRequiredLabel, unlockLabel: paymentRequiredUnlockLabel };
  const lockedRowProps = (entry: UnifiedModelEntry, interactive: boolean) => {
    const paymentRequired = entry.availability === 'requires_payment';
    const { label, unlockLabel } = lockedRowLabels(entry);
    const access = entry.upstreamAccess;
    const onLocked = access
      ? onUpstreamApplicationRequired && (() => onUpstreamApplicationRequired(access))
      : onPaymentRequired;
    return {
      paymentRequired,
      ...(label ? { paymentRequiredLabel: label } : {}),
      ...(unlockLabel ? { paymentRequiredUnlockLabel: unlockLabel } : {}),
      ...(interactive && onLocked ? { onPaymentRequired: onLocked } : {}),
    };
  };
  const rowIsDisabled = (row: UnifiedListRow, knownConfig?: UnifiedRowConfig) => {
    if (interactionDisabled || actionPending || row.unavailable) return true;
    if (!isRouteDisabled || row.agentDeviceId || row.pluginEngine) return false;
    const config = knownConfig ?? withOptimisticConfig(
      row.anchor, configOf(row.entry, row.favorite ?? row.recent, effectiveRail), optimisticConfig,
    );
    return isRouteDisabled(row.entry.providerId, config.wireModelId ?? row.entry.modelId, config.agent);
  };
  const modelWindow = useUnifiedModelWindow({
    enabled: windowEnabled,
    sections: listSections,
    scrollRef,
    listRef,
    searchRowRef,
    flyAnchor: flyAnchor ?? quickMenu?.anchor ?? null,
    isRowDisabled: rowIsDisabled,
    onNavigate: () => { needsEnsureVisibleRef.current = false; },
  });

  // 打开或切视图时，把模型本体的当前行对齐到可视高度 35% 处；收藏可以滚出顶部。
  // 触发面不变:选中项自身变化(用户刚点了一行)不做任何对齐,否则点完列表会当场跳位;
  // **只有视图本身变化**(rail 切换 / 搜索词变化 / 首次打开)才对齐 —— 数据刷新
  // (目录轮询 / 收藏增删)不夺走用户的滚动位置(2026-08-13 实测:浏览到列表深处时,
  // 后台目录刷新重建 sections 会把人拽回顶部的选中行)。
  const viewKey = `${railItemKey(listRail)}::${query.trim().toLowerCase()}`;
  /**
   * 「需要保证选中行可见」在途标记 —— 对齐不是一次性动作:面板在 morph 弹层里,
   * 首开那一帧列表高度还是 pill 的裁切态,按它算滚动必错且此后不再重算,选中行
   * 就停在可视区外(Chris 2026-08-14 实测:「当前模型必须可见」)。置位后由
   * ResizeObserver 在每次尺寸变化时重新对齐,直到选中行真正可见;用户手动滚动
   * 立即放弃(不跟用户抢滚动条)。
   */
  const needsEnsureVisibleRef = useRef(false);
  const ensureSelectedVisible = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !needsEnsureVisibleRef.current) return;
    if (el.clientHeight < 1) return; // 还没有真实布局,等下一次尺寸回调。
    if (query.trim()) {
      el.scrollTop = 0;
      needsEnsureVisibleRef.current = false;
      return;
    }
    let rowTop: number;
    let rowBottom: number;
    if (windowEnabled) {
      const selectedIndex = modelWindow.items.findIndex((item) => item.row && isSelectedRow(item.row.anchor, item.row.entry));
      const geometry = modelWindow.virtualizer.measurementsCache[selectedIndex];
      if (!geometry) {
        if (selectedIndex < 0) {
          el.scrollTop = 0;
          needsEnsureVisibleRef.current = false;
        }
        return;
      }
      const item = modelWindow.items[selectedIndex];
      rowTop = geometry.start + (item?.row && item.rowIndex > 0 ? 4 : 0);
      rowBottom = geometry.end;
    } else {
      const row = el.querySelector<HTMLElement>('[data-model-selected="true"]');
      if (!row) {
        el.scrollTop = 0;
        needsEnsureVisibleRef.current = false;
        return;
      }
      const listRect = el.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      rowTop = rowRect.top - listRect.top + el.scrollTop;
      rowBottom = rowRect.bottom - listRect.top + el.scrollTop;
    }
    // 「行是所在组第一行时把组标题一起露出来」的老逻辑已随居中一并去掉:居中天然在行上方
    // 留出半屏内容,组标题不会再被裁在视口外,多一条特例只会让收敛条件更难对。
    const alignment = computeSelectedRowScrollTop({
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      headerInset: 0,
      rowTop,
      rowBottom,
    });
    // 只滚动、不抢焦点(DESIGN.md §14.2:弹层打开焦点在搜索框)。打开/改搜索词时
    // 把焦点搬到选中行,第一个字符就会把搜索框失焦。勾选与居中已经能让收藏行可见;
    // 键盘在行上 ←/Enter 仍由行自己的 tabIndex 接手。
    if (alignment.oversized) {
      // 行比可视区还高:此刻只能顶对齐,但**保持在途**(2026-08-19 预审 P1-3)——morph 生长
      // 途中的一串中间尺寸都可能暂时「装不下一行」,在这里收工的话面板长开后不再复核,
      // 选中行就钉在顶部、上方收藏被顶出,正是要修的原症状。不会振荡:顶对齐目标随尺寸
      // 单调稳定、写入有 >1 阈值,长开后自然改走下面的居中并按其条件收工;真正的极矮
      // 面板不再有尺寸回调,标记挂着也没有下一次工作。
      if (Math.abs(alignment.scrollTop - el.scrollTop) > 1) {
        suppressScrollDismissRef.current = true;
        el.scrollTop = alignment.scrollTop;
      }
      return;
    }
    if (Math.abs(alignment.scrollTop - el.scrollTop) <= 1) {
      // 已经居中(容器也有真实高度)→ 收工。
      needsEnsureVisibleRef.current = false;
      return;
    }
    const before = el.scrollTop;
    suppressScrollDismissRef.current = true;
    el.scrollTop = alignment.scrollTop;
    // 夹紧后位置基本不动(已经贴着列表头 / 尾,没得再滚)→ 收工。少了这一条,短列表里
    // 目标与实际永远差一截,ResizeObserver 每次回调都会重试一遍。判据带 1px 容差
    // (2026-08-19 预审 P2-9):HiDPI 下 scrollTop 是小数,写整数读回小数,严格相等永远
    // 不成立,在途标记就摘不下来,还会一直占用 suppressScrollDismiss 吞掉用户滚动。
    if (Math.abs(el.scrollTop - before) <= 1) {
      suppressScrollDismissRef.current = false;
      needsEnsureVisibleRef.current = false;
      return;
    }
    // morph 生长期间尺寸还会变,保持在途,交给下一次尺寸回调复核。
  }, [windowEnabled, modelWindow.items, modelWindow.virtualizer, isSelectedRow, query]);
  useEffect(() => {
    if (deferCatalog) return;
    const el = scrollRef.current;
    if (!el) return;
    // 内容集合变了(切视图 / 搜索 / 数据刷新)→ 通知 morph 宿主重量一次面板尺寸:
    // 增长方向被 min-h-0 钳制链挡住,宿主的 ResizeObserver 看不到(收缩才看得到),
    // 不吱声的话切回大视图面板永远卡在小尺寸(2026-08-14 实机自查)。
    el.dispatchEvent(new CustomEvent(MORPH_CONTENT_RESIZE_EVENT, { bubbles: true }));
    const raf = requestAnimationFrame(() => {
      const selectionKey = `${selected.providerId ?? ''}::${selected.modelId}::${selectedFavoriteUid ?? ''}`;
      const previous = previousSelectionRef.current;
      previousSelectionRef.current = selectionKey;
      const previousView = previousViewRef.current;
      previousViewRef.current = viewKey;
      if (previous !== null && previous !== selectionKey) {
        needsEnsureVisibleRef.current = false;
        flashScrollbar(el);
        return;
      }
      if (previousView !== null && previousView === viewKey) return;
      needsEnsureVisibleRef.current = true;
      ensureSelectedVisible();
      flashScrollbar(el);
    });
    return () => cancelAnimationFrame(raf);
  }, [
    deferCatalog,
    ensureSelectedVisible,
    sections,
    viewKey,
    selected.modelId,
    selected.providerId,
    selectedFavoriteUid,
  ]);
  // Recheck the estimated offscreen position when its DOM measurements arrive.
  useEffect(() => {
    if (!windowEnabled || !needsEnsureVisibleRef.current) return;
    const raf = requestAnimationFrame(ensureSelectedVisible);
    return () => cancelAnimationFrame(raf);
  }, [windowEnabled, modelWindow.virtualItems, ensureSelectedVisible]);
  // morph 生长 / 窗口变化期间尺寸每变一次就复核一次对齐(仅在途标记置位时做事)。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!needsEnsureVisibleRef.current) return;
      requestAnimationFrame(ensureSelectedVisible);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ensureSelectedVisible]);

  /**
   * 行 L2 显示 provider 来源而不是模型描述(2026-09-16 实测裁决)。
   * 收藏 / 最近 / 全部三个视图一致:它们都是「跨来源的快捷清单」,行上必须说清
   * 这一条是哪家供的(同名模型跨来源价格不同);单来源视图(供应商轨)不需要重复来源。
   */
  const showsSourceRow =
    listRail.kind === 'all' ||
    listRail.kind === 'recent' ||
    listRail.kind === 'favorites' ||
    routeSub === ROUTE_ALL;

  /**
   * 行内价格的派生(设计稿 v4 定稿 F 样式):付费行显示 $ 档串,折扣行亮段按
   * 折后价比例填充并尾随 ↓X%;限免显示淡染小徽标;无报价不渲染节点。
   * 价格按**该行生效引擎的 wire id**查(同一逻辑模型换引擎可能换一条报价)。
   *
   * The width probe and visible rows use the same effective quote.
   */
  const priceDisplayOf = useCallback(
    (
      entry: UnifiedModelEntry,
      config: UnifiedRowConfig,
    ): NonNullable<Parameters<typeof UnifiedModelRow>[0]['priceDisplay']> | null => {
      const price = priceOf(entry.providerId, config.wireModelId ?? entry.modelId, config.agent);
      // 接入方式由来源区域说明,行内不重复标注。订阅价值估算不作为按量报价展示。
      const rowProvider = providers.find((item) => item.id === entry.providerId);
      const subscriptionRow =
        rowProvider?.access?.kind === 'subscription' &&
        (price === null ||
          price.kind !== 'priced' ||
          price.current.source === 'subscription-reference');
      if (subscriptionRow) return null;
      if (price?.kind === 'free') return { kind: 'free' };
      if (price?.kind !== 'priced') return null;
      // 符号个数按**标准价**判(original;折扣不改变模型的价格档),点亮几格按折扣比例
      // 取整；费用统一使用中性色。
      const basis = price.original ?? price.current;
      const discountPct = price.discount !== undefined ? Math.round(price.discount * 100) : 0;
      return {
        kind: 'tier',
        tier: priceTierOf(basis.outputPerMtok, basis.currency),
        // 档串符号跟**报价币种**走(设计稿:中文报价是 ¥¥¥)。
        symbol: basis.currency === 'CNY' ? '¥' : '$',
        ...(discountPct > 0 && discountPct < 100
          ? {
              discountPct,
              paidPct: 100 - discountPct,
              title: t(
                'newChat.modelSelector.pricing.discount',
                modelPriceDiscountLabelValues(price.discount ?? 0),
              ),
            }
          : {}),
      };
    },
    [priceOf, providers, t],
  );

  /**
   * 「全部 / 收藏」聚合行第二行的来源名。只有任务所在电脑自己目录里的 Cindy AI(xd)不带来源、
   * 保留单行简介(model-catalog-runtime.md);分享来的目录、正在浏览的其他电脑目录里的 xd 与其他
   * 供应商一样写来源,否则同名模型分不清来自哪里(#6110)。可见行与定宽 sizer 共用这一个判断。
   * 外来收藏(renderDeviceFavoriteRow)始终带来源,不经这里。
   */
  const ownCatalog = !isSharedProvider && !remoteSources?.active;
  const aggregateSourceLabel = (providerId: string): string | undefined =>
    ownCatalog && providerId === 'xd' ? undefined : providerLabel(providerId);

  /**
   * 收藏区里另一台电脑上的收藏(见 resolveDeviceFavorite)。与本目录的行刻意分开画:
   *   - 来源名带那台电脑(同浏览那台时的「供应商 · 电脑」),图标 / 账号 / 用量都按那台的目录读,
   *     不拿本目录同 id 的供应商顶替;
   *   - 不出配置浮层 —— 浮层里的引擎 / 档位 / 价格都按当前目录解析,换到这里会画错;要调配置去那台
   *     电脑的目录里调(同一条收藏在那里照样列出)。☆ 取消收藏照常可用;
   *   - 选中交给调用方的 onSelectDeviceFavorite(Agent 在那台运行),不经本目录的选中 / 跨引擎链路。
   * `sizer` = 定宽 sizer 里的那一份:只量宽,不接交互、不读用量。
   */
  type RowNavigationProps = Pick<ComponentProps<typeof UnifiedModelRow>, 'tabIndex' | 'position'>;
  const renderDeviceFavoriteRow = (row: UnifiedListRow, sizer: boolean, navigation?: RowNavigationProps): ReactNode => {
    const rowDeviceId = row.agentDeviceId!;
    const favorite = row.favorite!;
    const group = remoteSources?.groups.find((candidate) => candidate.deviceId === rowDeviceId);
    const rowProviders = group?.providers ?? NO_PROVIDERS;
    const provider = rowProviders.find((candidate) => candidate.id === row.entry.providerId);
    const label = remoteSources?.labelOf(rowDeviceId, row.entry.providerId) ?? row.entry.providerId;
    // 档位与 Fast 只看那台目录的能力:本机引擎的 Fast 运行时能力与那台电脑无关。
    const config = resolveFavoriteRowConfig({ entry: row.entry, item: favorite });
    const key = anchorKey(row.anchor);
    const rowElement = (
      <UnifiedModelRow
        key={key}
        narrow={narrowRows}
        {...(compactEffortLabelOf ? { compactEffortLabelOf } : {})}
        {...navigation}
        measurementOnly={sizer}
        entry={row.entry}
        anchor={row.anchor}
        config={config}
        sourceLabel={
          row.unavailable
            ? t('newChat.modelSelector.unified.remoteFavoriteUnavailable', { source: label })
            : label
        }
        sourceNotice={remoteSources?.homeUnavailableReasonOf?.(rowDeviceId, row.entry.providerId)}
        selected={false}
        active={false}
        isFavoriteRow
        justFavorited={false}
        configurationEnabled={configurationEnabled}
        customizable={false}
        interactionDisabled={sizer || interactionDisabled || actionPending || !!row.unavailable}
        {...lockedRowProps(row.entry, !sizer)}
        effortLabelOf={effortLabelOf}
        providers={rowProviders}
        onReveal={noop}
        onRevealForKeyboard={noop}
        onSelect={
          sizer
            ? noop
            : () =>
                void runExternal(() =>
                  remoteSources?.onSelectDeviceFavorite?.({
                    deviceId: rowDeviceId,
                    providerId: row.entry.providerId,
                    modelId: config.wireModelId ?? row.anchor.modelId,
                    effort: config.effort ?? '',
                    config: {
                      engine: config.engine,
                      fast: config.fast,
                      favoriteUid: favorite.uid,
                      rowModelId: row.anchor.modelId,
                    },
                  }),
                )
        }
        onStar={
          sizer
            ? noop
            : selectionPolicy === 'personalized'
              ? () => removeFavorite(row.anchor, row.entry)
              : undefined
        }
      />
    );
    if (sizer) return rowElement;
    return (
      <ModelSourceUsageProvider
        key={key}
        isolated
        providers={provider ? [provider] : NO_PROVIDERS}
        scope={{ deviceId: rowDeviceId, taskId: rowDeviceId === providerUsage?.deviceId ? providerUsage.taskId : undefined }}
        {...(providerGroupUsage
          ? { groupUsageOf: (providerId: string) => providerGroupUsage(rowDeviceId, providerId) }
          : {})}
      >
        {rowElement}
      </ModelSourceUsageProvider>
    );
  };

  /**
   * 定宽 sizer 的内容:**rail = 全部 + 空搜索**的完整 sections(Chris 2026-08-19 实测:
   * 「一次打开内切 rail 视图,面板弹开一些,感觉有点怪」)。
   *
   * 病根:面板容器是 `w-max`(按最宽内容量宽),而 MorphPopover 的 stickyWidth 只进不退。
   * 会话内默认停在「同引擎」视图 —— 那是**最窄**的一份内容;用户切到「全部 / 供应商」时
   * 多出跨引擎警示行与更宽的行集,面板于是在一次打开内二次撑宽。
   *
   * Rank the full catalog with text metrics and give `w-max` one actual row
   * and group label. A windowed All view needs the probe as well because most
   * of its rows have no DOM. For content-width settings pickers, the probe stays mounted
   * across the responsive threshold, and the visible list follows its width. Otherwise
   * swapping the probe or changing a row's layout can move the panel back across the threshold.
   */
  const widthSizerActive =
    !deferCatalog && (sizeFromCatalog || narrowRows || windowed || listRail.kind !== 'all' || query.trim() !== '');
  const widthSizerSections = useMemo(
    () =>
      widthSizerActive
        ? buildUnifiedListSections({
            entries: resolvableEntries,
            favorites,
            recentModels,
            ...(resolveDeviceFavorite ? { resolveForeignFavorite: resolveDeviceFavorite } : {}),
            ...(resolvePluginFavorite ? { resolvePluginEngineFavorite: resolvePluginFavorite } : {}),
            query: '',
            rail: RAIL_ALL,
            effectiveEngineOf,
            providerOrder,
            ...(listHiddenProviderIds?.size ? { listHiddenProviderIds } : {}),
            ...(resolveStoredProviderAlias ? { resolveStoredProviderAlias } : {}),
          })
        : [],
    [widthSizerActive, resolvableEntries, resolveStoredProviderAlias, favorites, recentModels, resolveDeviceFavorite, resolvePluginFavorite, effectiveEngineOf, providerOrder, listHiddenProviderIds],
  );
  const widthSizerRef = useRef<HTMLDivElement>(null);
  const [widthMeasure, setWidthMeasure] = useState<ReturnType<typeof createWidthMeasure> | null>(null);
  useLayoutEffect(() => {
    const probe = widthSizerRef.current;
    if (!probe) return;
    let family = '';
    const update = (fontsChanged = false) => {
      const next = getComputedStyle(probe).fontFamily || 'sans-serif';
      if (family === next && !fontsChanged) return;
      family = next;
      setWidthMeasure(() => createWidthMeasure(family));
    };
    const onFontsLoaded = () => update(true);
    const onResize = () => update();
    update();
    document.fonts?.addEventListener('loadingdone', onFontsLoaded);
    window.addEventListener('resize', onResize);
    return () => {
      document.fonts?.removeEventListener('loadingdone', onFontsLoaded);
      window.removeEventListener('resize', onResize);
    };
  }, [widthSizerActive]);
  const widthCandidates = useMemo(() => {
    if (!widthMeasure) return null;
    let widestLabel = '';
    let labelWidth = -1;
    let widestRow: UnifiedListRow | undefined;
    let rowWidth = -1;
    for (const section of widthSizerSections) {
      const label = sectionLabel(section);
      const width = widthMeasure(label, 12, 500);
      if (width > labelWidth) {
        widestLabel = label;
        labelWidth = width;
      }
      for (const row of section.rows) {
        const { entry } = row;
        const config = row.agentDeviceId && row.favorite
          ? resolveFavoriteRowConfig({ entry, item: row.favorite })
          : configOf(entry, row.favorite ?? row.recent, RAIL_ALL);
        const price = row.agentDeviceId ? null : priceDisplayOf(entry, config);
        const name = widthMeasure(localizedModelName(entry.displayName, t), 14, 500);
        const effort = configurationEnabled === true && config.effort ? 4 + widthMeasure(effortLabelOf(config.agent, config.effort), 12, 400) : 0;
        const fast = configurationEnabled === true && config.fast ? 15 : 0;
        const star = selectionPolicy === 'personalized' ? 28 : 0;
        const customize = configurationEnabled && !row.agentDeviceId && !row.recent ? 28 : 0;
        const badge = price?.kind === 'free'
          ? 24 + widthMeasure(t('newChat.modelSelector.pricing.free'), 10, 500)
          : price?.tier
            ? 8 + widthMeasure((price.symbol ?? '$').repeat(price.tier), 11, 600) + 0.5 * price.tier
              + (price.discountPct !== undefined ? 20 + widthMeasure(`↓${price.discountPct}%`, 10, 500) : 0)
            : 0;
        const locked = entry.upstreamAccess
          ? { label: upstreamApplicationLabel, unlockLabel: upstreamApplicationUnlockLabel }
          : { label: paymentRequiredLabel, unlockLabel: paymentRequiredUnlockLabel };
        const payment = entry.availability === 'requires_payment'
          ? (locked.label ? 38 + widthMeasure(locked.label, 10, 400) : 0)
            + (locked.unlockLabel ? 8 + widthMeasure(locked.unlockLabel, 11, 500) : 0)
          : 0;
        // Rank by the first line's flex slots. The winning row still uses the
        // real CSS to size the panel, including the native scrollbar gutter.
        const primary = 58 + name + Math.min(118, 12 + effort + fast) + star + customize + badge + payment;
        const description = !row.agentDeviceId && ownCatalog && entry.providerId === 'xd'
          && localizedModelDescription({ id: entry.modelId, group: entry.group }, t);
        const secondary = description
          ? 50 + Math.min(widthMeasure(providerHeading(entry.providerId), 12, 400), widthMeasure('0', 12, 400) * 30)
          : 0;
        const width = Math.max(primary, secondary);
        if (width > rowWidth) {
          widestRow = row;
          rowWidth = width;
        }
      }
    }
    return { label: widestLabel, row: widestRow };
  }, [widthMeasure, widthSizerSections, sectionLabel, configOf, priceDisplayOf, configurationEnabled,
    effortLabelOf, selectionPolicy, paymentRequiredLabel, paymentRequiredUnlockLabel,
    upstreamApplicationLabel, upstreamApplicationUnlockLabel, ownCatalog, providerHeading, t]);

  const renderSectionLabel = (section: (typeof sections)[number]) => {
    const label = sectionLabel(section);
    const quotaProvider = quotaProviderOf(section);
    // 非供应商分组(「推荐」「收藏」「最近」)承载单一来源的额度时带来源名，避免「推荐  41%」看不出是谁的额度。
    const quotaSourceName = quotaProvider && section.group?.type !== 'provider'
      ? providerHeading(quotaProvider)
      : undefined;
    return (
      <div
        data-group-label={label}
        {...(section.group?.type === 'provider'
          ? { 'data-group-provider': section.group.providerId }
          : {})}
        // Shared menu group label (DESIGN §4 Menu text): 12px / 500 meta.
        className="flex flex-wrap items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]"
      >
        <span className="truncate">{label}</span>
        {quotaProvider && <ModelPoolQuotaSummary providerId={quotaProvider} {...(quotaSourceName ? { sourceName: quotaSourceName } : {})} />}
      </div>
    );
  };
  const renderOption = (row: UnifiedListRow, navigation?: RowNavigationProps) => {
    if (row.pluginEngine) {
      return (
        <PluginEngineFavoriteRow
          key={anchorKey(row.anchor)}
          resolved={row.pluginEngine}
          {...navigation}
          anchor={row.anchor}
          active={sameAnchor(flyAnchor, row.anchor)}
          usageScope={pluginUsageScope}
          configurationEnabled={configurationEnabled === true}
          interactionDisabled={interactionDisabled || actionPending}
          onSelect={() => selectPluginEngineFavorite(row.pluginEngine!)}
          {...(selectionPolicy === 'personalized' && pluginEngineFavoritesController
            ? { onRemove: () => pluginEngineFavoritesController.removeFavorite(row.pluginEngine!.favorite.uid) }
            : {})}
          onReveal={revealFlyout}
          onRevealForKeyboard={revealFlyoutForKeyboard}
          {...(pluginEngineFavoritesController ? {
            onQuickConfig: toggleQuickMenu,
            quickConfigOpen: !!quickMenu && sameAnchor(quickMenu.anchor, row.anchor),
          } : {})}
        />
      );
    }
    if (row.agentDeviceId) return renderDeviceFavoriteRow(row, false, navigation);
    const config = withOptimisticConfig(
      row.anchor,
      configOf(row.entry, row.favorite ?? row.recent, effectiveRail),
      optimisticConfig,
    );
    const key = anchorKey(row.anchor);
    const priceDisplay = priceDisplayOf(row.entry, config);
    /**
     * 最近行按**解析后的整份配置**匹配收藏(2026-09-16 裁决:最近也是配置副本):
     * 同一来源 + 同一模型下,引擎 / 深度 / Fast 解析后一致就点亮星标;
     * 点星把它存进收藏 / 从收藏里移除。
     * 前两维(来源 + 模型)必须先圈定(2026-09-16 review P0):只看三元组的话,
     * 另一个型号的收藏只要引擎 / 深度 / Fast 巧合一致就会被误命中,点星删掉的是
     * 用户根本没点的那条收藏。三元组用**解析值**而不是存储字面量比:两边都可能是
     * 「跟随推荐」的缺省字段 —— 按字面量会比出「一边有 effort、一边没有」的假不匹配。
     */
    const matchingFavorite = row.recent
      ? favorites.find((favorite) => {
          if (resolveStoredEntryWithAlias(favorite.providerId, favorite.modelId) !== row.entry) return false;
          const favoriteConfig = resolveFavoriteRowConfig({
            entry: row.entry,
            item: favorite,
            agentFastModeCapable,
          });
          return (
            favoriteConfig.engine === config.engine &&
            favoriteConfig.effort === config.effort &&
            favoriteConfig.fast === config.fast
          );
        })
      : undefined;
    const recentRow = !!row.recent;
    // 最近行本身不持有收藏态:命中的收藏就是它的星标与**选中锚点**
    // (点击=按这份副本配置应用,同收藏副本语义 —— 带上 uid,锚点/星标才一致)。
    const starredFavorite = row.favorite ?? matchingFavorite;
    return (
      <UnifiedModelRow
        key={key}
        narrow={narrowRows}
        {...(compactEffortLabelOf ? { compactEffortLabelOf } : {})}
        {...navigation}
        entry={row.entry}
        anchor={row.anchor}
        config={config}
        {...(showsSourceRow
          ? { sourceLabel: aggregateSourceLabel(row.entry.providerId) }
          : {})}
        sourceNotice={remoteActiveDeviceId
          ? remoteSources?.homeUnavailableReasonOf?.(remoteActiveDeviceId, row.entry.providerId)
          : undefined}
        selected={isSelectedRow(row.anchor, row.entry)}
        active={sameAnchor(flyAnchor, row.anchor)}
        isFavoriteRow={!!starredFavorite}
        justFavorited={justFavorited === key}
        {...(priceDisplay ? { priceDisplay } : {})}

        configurationEnabled={configurationEnabled}
        // 最近行是只读的配置副本(流水账):不在这一页改配置,也没有配置浮层
        // (引擎 / 深度 / Fast 由记录时的选择决定,改配置走模型行或收藏)。
        // 不出配置浮层的行(最近行只读副本、设置类入口)一律 customizable=false：
        // 按钮、← 快捷键与右键浮层都由这一个闸门收掉，不宣告存在却无响应。
        customizable={!!configurationEnabled && !recentRow}
        interactionDisabled={rowIsDisabled(row, config)}
        {...lockedRowProps(row.entry, true)}
        effortLabelOf={effortLabelOf}
        providers={providers}
        onReveal={recentRow ? noop : revealFlyout}
        onRevealForKeyboard={recentRow ? noop : revealFlyoutForKeyboard}
        // 星标行的点击与收藏行同构:带上命中的那条收藏,选中态才不只停在「配置像」上。
        onSelect={() => selectRow(row.anchor, config, starredFavorite, row.entry)}
        // 行尾强度标的小浮层:凡是能调配置的入口都给(对话、定时任务、IM、Hook、Worker、插件任务等)。
        {...(configurationEnabled === true && !recentRow ? {
          onQuickConfig: toggleQuickMenu,
          quickConfigOpen: !!quickMenu && sameAnchor(quickMenu.anchor, row.anchor),
        } : {})}
        onStar={
          selectionPolicy === 'personalized'
            ? recentRow
              ? () =>
                  matchingFavorite
                    ? removeFavorite(
                        {
                          kind: 'fav',
                          uid: matchingFavorite.uid,
                          providerId: matchingFavorite.providerId,
                          modelId: matchingFavorite.modelId,
                        },
                        row.entry,
                      )
                    : addFavorite(row.anchor, config)
              : () =>
                  row.favorite
                    ? removeFavorite(row.anchor, row.entry)
                    : addFavorite(row.anchor, config)
            : undefined
        }
      />
    );
  };

  const renderSection = (section: (typeof sections)[number], previous?: (typeof sections)[number]) => (
    <div key={section.key} role="group" aria-label={sectionLabel(section)}>
      {section.hidden && !previous?.hidden ? hiddenDisclosure : null}
      {renderSectionLabel(section)}
      {section.rows.map((row) => renderOption(row))}
    </div>
  );
  const visibleGroups = new Map<number, typeof modelWindow.virtualItems>();
  for (const measurement of modelWindow.virtualItems) {
    const index = modelWindow.items[measurement.index]!.sectionIndex;
    const group = visibleGroups.get(index);
    if (group) group.push(measurement);
    else visibleGroups.set(index, [measurement]);
  }

  const listPrefix = (
    <>
      {/* 「跟随会话」行(opt-in,仅 scheduler heartbeat):置于最顶,不属于任何分组。 */}
      {followSession && (
        <>
          <button
            type="button"
            disabled={interactionDisabled || actionPending}
            onClick={() => void runExternal(followSession.onFollow)}
            role="option"
            aria-selected={followSession.active}
            data-follow-session-row
            {...menuRowAttrs({ checked: followSession.active, disabled: interactionDisabled })}
            className={cn(
              COMPOSER_MENU_ROW,
              'flex w-full items-center justify-between px-3 py-2 text-left',
              // Model menu exception (DESIGN §4): the chosen row keeps its fill and check.
              followSession.active && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
              interactionDisabled && 'cursor-not-allowed opacity-50',
            )}
          >
            {withMenuLabels(
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-medium leading-5">{followSession.label}</span>
                {followSession.detail && (
                  <span data-follow-detail className="truncate text-12 font-normal leading-[1.4] text-[var(--text-secondary)]">
                    {followSession.detail}
                  </span>
                )}
              </span>,
            )}
            {followSession.active && (
              <Check size={15} className="ml-2 shrink-0 text-[var(--model-item-check)]" />
            )}
          </button>
          <div className="mx-1 my-1 h-px bg-[var(--cmd-palette-border)]" />
        </>
      )}
      {/* 只在已登记跨 Harness 切换时提示如何接续;浏览「全部」或同 Harness 换模型不提示。 */}
      {sessionEngineFilter?.pendingTarget && (
        <div
          role="note"
          data-cross-engine-warning
          title={t('newChat.modelSelector.unified.crossEngineWarning')}
          className={cn(
            'flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]',
            // 警示行**不参与撑宽**(Chris 2026-08-19:切到「全部」时面板又弹开一截)。
            // `truncate` 只管画的时候截断,`max-content` 布局(面板是 w-max)算的却是
            // 全文宽度 —— 这一行因此成了整块面板里最宽的内容。`w-0 min-w-full` 是经典
            // 手法:宽度基数取 0(对 max-content 贡献 0),再用 min-width:100% 在终局
            // 吃满已经定下来的可用宽,视觉上仍是整行。
            'w-0 min-w-full',
          )}
        >
          <TriangleAlert size={12} className="shrink-0" />
          <span className="min-w-0 break-words">
            {t('newChat.modelSelector.unified.crossEngineWarning')}
          </span>
        </div>
      )}
      {favoritesListDeviceId && remoteFavorites.error ? <div role="status" className="px-3 py-2 text-13 text-[var(--text-secondary)]">{t(favoritesSyncFailureI18nKey(remoteFavorites.errorCode))}</div> : null}
      {separateAllPrefix && !catalogNotice && !remoteListPending && (
        <>
          {favoritesSection ? renderSection(favoritesSection) : null}
          {pinnedTop ?? null}
          {visiblePluginEngines && visiblePluginEngines.engines.length > 0 ? (
            <PluginEnginesSection
              picker={visiblePluginEngines}
              query={query}
              usageScope={pluginUsageScope}
              showsSourceRow={showsSourceRow}
              onPicked={() => onPluginEnginePicked?.()}
              {...(pluginEngineFavoritesController ? { favorites: pluginEngineFavoritesController } : {})}
              panelElement={panelElement}
              {...(overlayClassName !== undefined ? { overlayClassName } : {})}
            />
          ) : null}
        </>
      )}
      {favoritesPinned && listRail.kind === 'favorites' && !query.trim() ? favoritesPinned : null}
      {!remoteListPending && remoteRail !== null ? remoteSources?.status : null}
      {/* 「智能路由」停在「全部」时：收藏置顶，再是自己排的路由，然后才是合并后的插件引擎与合并后的供应商。 */}
      {routeTabs && routeSub === ROUTE_ALL && !remoteListPending && !catalogNotice ? (
        <>
          {favoritesSection ? renderSection(favoritesSection) : null}
          {modelGroupsView ?? null}
          {visiblePluginEngines && mergedPluginEngines.length > 0 ? (
            <PluginEnginesSection
              picker={{ ...visiblePluginEngines, engines: mergedPluginEngines }}
              query=""
              usageScope={pluginUsageScope}
              showsSourceRow={showsSourceRow}
              onPicked={() => onPluginEnginePicked?.()}
              {...(pluginEngineFavoritesController ? { favorites: pluginEngineFavoritesController } : {})}
              panelElement={panelElement}
              {...(overlayClassName !== undefined ? { overlayClassName } : {})}
            />
          ) : null}
        </>
      ) : null}
    </>
  );

  // 右侧列表顶部固定的二级页签(2026-12-01 用户裁决)：不随列表滚动消失；搜索时隐藏。
  const pinnedSubTabs = deferCatalog ? null
    : allTabs && allSub !== null && !remoteListPending ? (
      <PickerSubTabs
        tabs={allTabs}
        active={allSub}
        onSelect={(sub) => pickBrand(ALL_CELL_KEY, sub)}
        disabled={interactionDisabled}
        label={t('newChat.modelSelector.unified.railAll')}
        className="px-2.5 py-2"
      />
    ) : brandTabs && brandRailKey && !remoteListPending && !catalogNotice ? (
      <PickerSubTabs
        tabs={brandTabs}
        active={activeBrand}
        onSelect={(brand) => pickBrand(brandRailKey, brand)}
        disabled={interactionDisabled}
        label={t('newChat.modelSelector.unified.brandTabs')}
        className="px-2.5 py-2"
      />
    ) : routeTabs && routeSub !== null && !remoteListPending && !catalogNotice ? (
      <PickerSubTabs
        tabs={routeTabs}
        active={routeSub}
        onSelect={(sub) => pickBrand(ROUTE_CELL_KEY, sub)}
        disabled={interactionDisabled}
        label={t('modelGroups.title')}
        className="px-2.5 py-2"
      />
    ) : null;

  const panelContent = (
    <div
      ref={panelRoot}
      className={cn(
        'flex min-h-0 min-w-0 shrink',
        deferCatalog && '[[data-morph-side]_&]:w-[min(460px,calc(100vw-48px))] [[data-morph-side]_&]:max-w-full',
      )}
      style={{ height: '428px' }}
    >
      <UnifiedModelRail
        providerUsage={providerUsage}
        {...(providerGroupUsage ? { providerGroupUsage } : {})}
        {...(routeUsageMember ? { routeUsageMember } : {})}
        items={railItems}
        active={effectiveRail}
        onSelect={handleRailSelect}
        providers={providers}
        providerLabel={providerHeading}
        interactionDisabled={interactionDisabled || actionPending}
        {...(pluginEngineTabs?.length ? { pluginEngineTabs } : {})}
        {...(deviceModelGroupTabs?.length ? { modelGroupDeviceTabs: deviceModelGroupTabs } : {})}
        {...(remoteSources
          ? {
              remoteSources: {
                localProviders: remoteSources.localProviders,
                localUsageDeviceId: remoteSources.localUsageDeviceId,
                localProviderLabel: remoteSources.localProviderLabel,
                providersOf: (deviceId: string) =>
                  remoteSources.groups.find((group) => group.deviceId === deviceId)?.providers ?? [],
                labelOf: remoteSources.labelOf,
              },
            }
          : {})}
      />

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {pinnedSubTabs ? (
          <div
            data-pinned-sub-tabs
            className="w-0 min-w-full shrink-0 border-b border-[var(--model-dropdown-border)]"
          >
            {pinnedSubTabs}
          </div>
        ) : null}
        <div
          ref={scrollRef}
          data-model-list-scroll
          className={cn(
            'relative',
            // 设计稿 .model-list:8px 内边距、行与行之间无额外间距(行自身 py 8 提供呼吸感)。
            // 底部加宽到 12px:滚到底时最后一行不贴着面板底边/footer(Chris 2026-08-13:
            // 「最底部稍微放宽一点高度」)。
            'morph-panel-list-scroll flex min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain p-2 pb-3 [scrollbar-gutter:stable]',
            // Give the scroll area the width resolved from the probe, without feeding its
            // filtered or responsive rows back into the panel's intrinsic measurement.
            sizeFromCatalog && widthCandidates?.row && 'w-0 min-w-full',
            'overflow-x-hidden',
            // min-h-0 是能不能滚到底的关键:flex item 的默认 min-height:auto 会让它按内容
            // 撑开、拒绝收缩,于是超出面板的部分被外层裁掉且**滚不到**(2026-08-13 实测:
            // 列表翻不到最下面)。加上 min-h-0 后,面板高度受限时列表自己收缩并内部滚动,
            // 底部的「连接来源」footer 是同级兄弟,始终留在列表下方、不盖住最后一行。
            'min-h-0',
            windowEnabled && '[overflow-anchor:none]',
          )}
          // Body height is independent of filtered results; min-h-0 still permits
          // the popover's viewport constraint to shrink this scroll area.
          // onWheel:模态对话框(添加伙伴 / 伙伴设置等)里 react-remove-scroll 在
          // document 拦浮层滚轮,不放行的话列表只能靠拖滚动条(原理见 helper 注释)。
          onWheel={stopWheelPropagation}
          onScroll={() => {
            // 点击打开的配置保持展开；浮层宿主在滚动时重新定位。
            // 程序化对齐不取消在途的选中行定位。
            if (suppressScrollDismissRef.current) {
              suppressScrollDismissRef.current = false;
              return;
            }
            // 用户亲手滚动 → 放弃在途的「保证选中行可见」,不跟用户抢滚动条。
            needsEnsureVisibleRef.current = false;
          }}
        >
          {/* 搜索框作为右侧滚动区域的首行(2026-12-01 用户裁决)：不占通栏高度，随列表自然滚出顶部。 */}
          {onQueryChange ? (
            <div ref={searchRowRef} data-model-search-row className="w-0 min-w-full shrink-0 pb-1.5">
              <SearchInput
                surface="panel"
                disabled={interactionDisabled}
                value={query}
                onChange={onQueryChange}
                placeholder={t('newChat.modelSelector.search.placeholderAll')}
                aria-label={t('newChat.modelSelector.search.placeholderAll')}
              />
            </div>
          ) : null}
          <div
            ref={highlightListRef}
            role="listbox"
            aria-label={t('newChat.modelSelector.modelListAria')}
            tabIndex={windowed ? -1 : undefined}
            onKeyDown={windowEnabled ? modelWindow.onKeyDown : undefined}
            onFocusCapture={windowEnabled ? modelWindow.onFocus : undefined}
            onBlurCapture={windowEnabled ? modelWindow.onBlur : waitingForWindow ? (event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setWindowed(true);
            } : undefined}
            {...menuPanelAttrs}
            className="relative flex min-w-0 flex-1 flex-col"
          >
            <MenuHighlightLayer />
            <div ref={modelWindow.prefixRef} className="shrink-0">{deferCatalog ? null : listPrefix}</div>
            {deferCatalog ? (
              <div
                role="status"
                className="flex flex-1 items-center justify-center gap-1.5 px-3 text-13 text-[var(--text-tertiary)]"
              >
                <Spinner size={14} />
                {t('newChat.modelSelector.trigger.loading')}
              </div>
            ) : effectiveRail.kind === 'model-groups' && (routeSub === null || routeSub === ROUTE_GROUPS) ? (
            (effectiveRail.deviceId
              ? renderDeviceModelGroups?.(effectiveRail.deviceId)
              : routeSub === ROUTE_GROUPS
                ? (modelGroupsAutoView ?? modelGroupsView)
                : modelGroupsView) ?? null
          ) : effectiveRail.kind === 'model-groups' && selectedMergedPluginEngine && visiblePluginEngines ? (
            <>
              {favoritesSection ? renderSection(favoritesSection) : null}
              <PluginEnginesSection
                picker={{ ...visiblePluginEngines, engines: [selectedMergedPluginEngine] }}
                query=""
                usageScope={pluginUsageScope}
                showsSourceRow={false}
                onPicked={() => onPluginEnginePicked?.()}
                {...(pluginEngineFavoritesController ? { favorites: pluginEngineFavoritesController } : {})}
                panelElement={panelElement}
                {...(overlayClassName !== undefined ? { overlayClassName } : {})}
              />
            </>
          ) : effectiveRail.kind === 'plugin-engine' ? (
            <>
              {favoritesSection ? renderSection(favoritesSection) : null}
              {visiblePluginEngines ? (
                <PluginEnginesSection
                  picker={{
                    ...visiblePluginEngines,
                    engines: visiblePluginEngines.engines.filter((engine) =>
                      isSamePluginEngineChoice(engine, {
                        providerId: effectiveRail.providerId,
                        deviceId: effectiveRail.deviceId,
                      }),
                    ),
                  }}
                  query=""
                  usageScope={pluginUsageScope}
                  showsSourceRow={false}
                  onPicked={() => onPluginEnginePicked?.()}
                  {...(pluginEngineFavoritesController ? { favorites: pluginEngineFavoritesController } : {})}
                  panelElement={panelElement}
                  {...(overlayClassName !== undefined ? { overlayClassName } : {})}
                />
              ) : (
                renderPluginEngine?.(effectiveRail.providerId, effectiveRail.deviceId) ?? null
              )}
            </>
          ) : remoteListPending ? (
            remoteSources?.failure ?? (
              <div
                role="status"
                className="flex items-center justify-center gap-1.5 px-3 py-6 text-13 text-[var(--text-tertiary)]"
              >
                <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
                  <Loader2 size={13} />
                </span>
                {t('newChat.modelSelector.unified.remoteLoading')}
              </div>
            )
          ) : catalogNotice ? (
            <>
              {(listRail.kind === 'all' || listRail.kind === 'favorites') && favoritesSection ? renderSection(favoritesSection) : null}
              {listRail.kind === 'all' && pinnedTop ? pinnedTop : null}
              {listRail.kind === 'all' && visiblePluginEngines && visiblePluginEngines.engines.length > 0 ? (
                <PluginEnginesSection
                  picker={visiblePluginEngines}
                  query={query}
                  usageScope={pluginUsageScope}
                  showsSourceRow={showsSourceRow}
                  onPicked={() => onPluginEnginePicked?.()}
                  {...(pluginEngineFavoritesController ? { favorites: pluginEngineFavoritesController } : {})}
                  panelElement={panelElement}
                  {...(overlayClassName !== undefined ? { overlayClassName } : {})}
                />
              ) : null}
              {catalogNotice}
            </>
          ) : !hasRows && hiddenRowCount === 0 && !(routeSub === ROUTE_ALL && (hasUserRoutes || mergedPluginEngines.length > 0)) && !(listRail.kind === 'all' && (pinnedTopHasRows || hasVisiblePluginEngineMatch))
            && !(favoritesPinnedHasRows && listRail.kind === 'favorites' && !query.trim()) ? (
            emptyCatalogNotice ?? (
              // 与跨 Harness 提示一样,空态文案在已定宽的面板内换行,不参与 max-content 撑宽。
              <div className="w-0 min-w-full px-3 py-6 text-center text-13 text-[var(--text-tertiary)]">
                {/* 最近 / ★ 视图的空态是引导语,不是「没有匹配」(设计稿 favEmpty;两格常驻后必经)。 */}
                {!query.trim() && listRail.kind === 'favorites'
                  ? t('newChat.modelSelector.unified.favoritesEmpty')
                  : !query.trim() && listRail.kind === 'recent'
                    ? t('newChat.modelSelector.unified.recentEmpty')
                    : t('newChat.modelSelector.search.noResults')}
              </div>
            )
          ) : (
            windowEnabled ? (
              <>
              <div
                ref={modelWindow.canvasRef}
                className="relative w-full shrink-0"
                style={{ height: modelWindow.virtualizer.getTotalSize() }}
              >
                {Array.from(visibleGroups, ([index, items]) => {
                  const section = listSections[index]!;
                  return (
                    <div key={section.key} role="group" aria-label={sectionLabel(section)} className="absolute inset-x-0 top-0">
                      {items.map((measurement) => {
                        const item = modelWindow.items[measurement.index]!;
                        return (
                          <div
                            key={item.key}
                            ref={modelWindow.virtualizer.measureElement}
                            className="absolute inset-x-0"
                            style={{
                              top: measurement.start - modelWindow.scrollMargin,
                              paddingTop: item.row && item.rowIndex > 0 ? 4 : undefined,
                            }}
                            data-index={measurement.index}
                            data-window-key={item.key}
                          >
                            {item.row ? renderOption(item.row, {
                              tabIndex: modelWindow.entryKey === item.key ? 0 : -1,
                              position: { index: item.rowIndex + 1, total: section.rows.length },
                            }) : <>
                              {section.hidden && !listSections[index - 1]?.hidden ? hiddenDisclosure : null}
                              {renderSectionLabel(section)}
                            </>}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
              {hiddenShown ? null : hiddenDisclosure}
              </>
            ) : <>{listSections.map((section, index) => renderSection(section, listSections[index - 1]))}{hiddenShown ? null : hiddenDisclosure}</>
          )}
          </div>
        </div>
        {/* 定宽 sizer(见 widthSizerSections 的说明):不可见、零高度、不进 listbox,
          只为让 `w-max` 从第一帧起就按**最宽视图**(rail=all + 空搜索)量宽。
          行复用 `<UnifiedModelRow measurementOnly>` 的排版:固定尺寸图标/按钮只留占位,
          不挂来源配额订阅、不生成交互节点或选中标记,自动对齐不会挑中它。
          横向 padding / scrollbar-gutter 与真列表逐字一致,量出来的才是同一条宽度;
          同样复用 morph-panel-list-scroll 的 8px 滚动条,避免全局 12px gutter 在首次过滤时撑宽。
          **纵向 padding 一点不能带**(2026-08-19 预审 P1-2):border-box 下 h-0 只把内容盒
          钳到 0,纵向 padding 仍占真实高度 —— 带上真列表的 p-2 pb-3 会让 sizer 占 20px,
          把「切视图宽度抖」换成「切视图高度抖」。纵向本来就与量宽无关。 */}
        {widthSizerActive && (
          <div
            ref={widthSizerRef}
            aria-hidden
            role="presentation"
            data-width-sizer
            className="morph-panel-list-scroll invisible h-0 overflow-hidden px-2 [scrollbar-gutter:stable]"
          >
            {widthCandidates && (
              <>
                <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33]">
                  <span className="truncate">{widthCandidates.label}</span>
                </div>
                {widthCandidates.row && ((row) => {
                  if (row.pluginEngine) {
                    return (
                      <PluginEngineFavoriteRow
                        key={anchorKey(row.anchor)}
                        resolved={row.pluginEngine}
                        anchor={row.anchor}
                        active={false}
                        measurementOnly
                        configurationEnabled={configurationEnabled === true}
                        interactionDisabled
                        onSelect={noop}
                        onRemove={noop}
                        onReveal={noop}
                        onRevealForKeyboard={noop}
                      />
                    );
                  }
                  if (row.agentDeviceId) return renderDeviceFavoriteRow(row, true);
                  const config = configOf(row.entry, row.favorite ?? row.recent, RAIL_ALL);
                  const priceDisplay = priceDisplayOf(row.entry, config);
                  return (
                    <UnifiedModelRow
                      key={anchorKey(row.anchor)}
                      measurementOnly
                      entry={row.entry}
                      anchor={row.anchor}
                      config={config}
                      sourceLabel={aggregateSourceLabel(row.entry.providerId)}
                      selected={false}
                      active={false}
                      isFavoriteRow={!!row.favorite}
                      justFavorited={false}
                      {...(priceDisplay ? { priceDisplay } : {})}

                      configurationEnabled={configurationEnabled}
                      customizable={!!configurationEnabled && !row.recent}
                      interactionDisabled
                      {...lockedRowProps(row.entry, false)}
                      effortLabelOf={effortLabelOf}
                      providers={providers}
                      onReveal={noop}
                      onRevealForKeyboard={noop}
                      onSelect={noop}
                      onStar={selectionPolicy === 'personalized' ? noop : undefined}
                    />
                  );
                })(widthCandidates.row)}
              </>
            )}
          </div>
        )}
      </div>

      {flyTarget && configurationEnabled && (
        <UnifiedFlyoutHost
          anchorEl={flyAnchorEl}
          panelElement={panelElement}
          flyoutRef={flyoutRef}
          // 列表结构变了(在浮层里点 ☆ 插入收藏小节 → 锚点行整体下移)就重算浮层位置,
          // 否则它停在旧坐标上脱锚。sections 的引用只在真正重建列表时才变。
          repositionKey={sections}
          {...(overlayClassName !== undefined ? { className: overlayClassName } : {})}
          onDismiss={closeFlyout}
        >
          {(() => {
            const target = flyTarget;
            if (target.pluginEngine) {
              const pluginTarget = target.pluginEngine;
              return (
                <PluginEngineModelConfig
                  engine={pluginTarget.engine}
                  row={pluginTarget.row}
                  label={pluginEngineModelLabel(pluginTarget.row)}
                  effort={pluginTarget.effort}
                  effortLabel={pluginEngineEffortLabel}
                  state="favorite"
                  disabled={interactionDisabled || actionPending}
                  onChange={(effort) =>
                    pluginEngineFavoritesController?.updateFavoriteEffort(pluginTarget, effort)
                  }
                  onRemoveFavorite={() =>
                    pluginEngineFavoritesController?.removeFavorite(pluginTarget.favorite.uid)
                  }
                />
              );
            }
            // 深度 / Fast 写入在途时显示目标值,松手即停在新档(见 withOptimisticConfig)。
            const config = withOptimisticConfig(
              target.anchor,
               configOf(target.entry, target.favorite ?? target.recent, effectiveRail),
              optimisticConfig,
            );
            const state: ModelConfigFlyoutState = target.favorite
              ? 'favorite'
              : config.customized
                ? 'customized'
                : 'recommended';
            return (
              <ModelConfigFlyout
                overlayContentClassName={overlayClassName}
                entry={target.entry}
                deviceId={deviceId}
                config={config}
                state={state}
                sourceLabel={providerLabel(target.entry.providerId)}
                price={priceOf(
                  target.entry.providerId,
                  config.wireModelId ?? target.entry.modelId,
                  config.agent,
                )}
                effortLabelOf={effortLabelOf}
                justFavorited={justFavorited === anchorKey(target.anchor)}
                disabled={
                  interactionDisabled ||
                  actionPending ||
                  !!isRouteDisabled?.(
                    target.entry.providerId,
                    config.wireModelId ?? target.entry.modelId,
                    config.agent,
                  )
                }
                harnessOnly={harnessOnly}
                engineLocked={!harnessOnly && effectiveRail.kind === 'engine'}
                pluginHarnesses={pluginEngines ? matchingHostRoutedPluginHarnesses(
                  pluginEngines.engines,
                  target.entry,
                  deviceId,
                  providers.find((item) => item.id === target.entry.providerId),
                ).map((engine) => {
                  const routedProviderId = pluginEngineHostRoutedProviderId(engine.key, target.entry.providerId);
                  const routedModelId = resolveHostRoutedPluginHarnessModelId(
                    engine,
                    target.entry,
                    config.agent,
                    config.wireModelId ?? target.entry.modelId,
                  );
                  return {
                    engine,
                    active: pluginEngines.active?.providerId === routedProviderId
                      && (pluginEngines.active.deviceId ?? null) === (engine.deviceId ?? null),
                    onSelect: () => {
                      void runExternal(async () => {
                        const result = pluginEngines.onSelect({
                          providerId: routedProviderId,
                          modelId: routedModelId,
                          permissionMode: engine.defaultPermissionMode,
                          ...(config.effort && isPluginEngineEffort(config.effort) ? { effort: config.effort } : {}),
                          ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
                        });
                        const applied = typeof result === 'object' ? await result : result;
                        if (applied !== false) onPluginEnginePicked?.();
                        return applied;
                      });
                    },
                  };
                }) : undefined}
                onEngineChange={(engine) => {
                  if (harnessOnly) {
                    const next = resolveUnifiedRowConfig({ entry: target.entry, forceEngine: engine });
                    if (next.engine !== engine || rowIsDisabled(target, next)) return;
                    // Use the same selection path as the model row, including its wire id and device.
                    void selectRow(target.anchor, next, undefined, target.entry);
                    return;
                  }
                  if (effectiveRail.kind === 'engine') return;
                  applyEngine(target.anchor, target.entry, config, engine);
                }}
                onEffortChange={(effort) =>
                  applyEffort(target.anchor, target.entry, config, effort)
                }
                onFastChange={(enabled) => applyFast(target.anchor, target.entry, config, enabled)}
                // Favorites/recents are configuration copies whose existing
                // schema does not contain thinking. Do not edit live state or
                // global model memory while inspecting one of those copies.
                thinking={target.favorite || target.recent ? undefined : {
                  enabled: isLiveRow(target.entry, config) ? thinkingEnabled
                    : modelMemory?.getThinking?.(config.agent, target.entry.providerId,
                        config.wireModelId ?? target.entry.modelId) ?? true,
                  disabled: isLiveRow(target.entry, config) ? !onThinkingChangeLive : !modelMemory?.setThinking,
                  onChange: enabled => {
                    // Use the panel's write lock and the caller's existing owner-aware
                    // route. A rejected live write must not prewrite model memory.
                    void runExternal(async () => {
                      if (isLiveRow(target.entry, config)) return onThinkingChangeLive?.(enabled);
                      modelMemory?.setThinking?.(config.agent, target.entry.providerId,
                        config.wireModelId ?? target.entry.modelId, enabled);
                      refreshThinkingMemory(value => value + 1);
                    });
                  },
                }}
                onResetToRecommended={() => {
                  void Promise.resolve(resetToRecommended(target.anchor, target.entry, config))
                    .finally(() => refreshThinkingMemory(value => value + 1));
                }}
                onAddFavorite={() => addFavorite(target.anchor, config)}
                onRemoveFavorite={() => removeFavorite(target.anchor, target.entry)}
              />
            );
          })()}
        </UnifiedFlyoutHost>
      )}
    </div>
  );
  // 底栏只留左侧入口(「配置模型」/ 远程电脑名);强度与速度由行尾标、配置浮层和输入框旁的强度按钮调。
  const quickFooter = quickConfig ? <UnifiedQuickConfigFooter leading={quickConfig.leading} /> : null;
  const quickMenuPopover = quickMenu && quickMenuTarget && !quickMenuTarget.agentDeviceId
    ? (() => {
        const target = quickMenuTarget;
        const close = () => setQuickMenu(null);
        if (target.pluginEngine) {
          // 收藏区里插件引擎的一条收藏:只有强度(引擎没有 Fast),改的是这条收藏副本。
          const pluginTarget = target.pluginEngine;
          return (
            <EffortQuickMenuPopover
              anchor={quickMenu.element}
              label={`${pluginEngineModelLabel(pluginTarget.row)} ${t('newChat.modelSelector.options')}`}
              className={overlayClassName}
              onClose={close}
            >
              <EffortQuickMenu
                efforts={pluginTarget.row.efforts}
                effort={pluginTarget.effort}
                recommended={pluginTarget.row.defaultEffort ?? null}
                labelOf={(effort) => (isPluginEngineEffort(effort) ? pluginEngineEffortLabel(effort) : effort)}
                onEffortChange={(effort) => isPluginEngineEffort(effort)
                  ? (pluginEngineFavoritesController?.updateFavoriteEffort(pluginTarget, effort) ?? false)
                  : false}
                speed={null}
                disabled={interactionDisabled || actionPending}
              />
            </EffortQuickMenuPopover>
          );
        }
        const config = withOptimisticConfig(
          target.anchor,
          configOf(target.entry, target.favorite ?? target.recent, effectiveRail),
          optimisticConfig,
        );
        const thinkingToggle = config.agent === 'pi' && config.capability?.thinkingToggle === true;
        return (
          <EffortQuickMenuPopover
            anchor={quickMenu.element}
            label={`${localizedModelName(target.entry.displayName, t)} ${t('newChat.modelSelector.options')}`}
            className={overlayClassName}
            onClose={close}
          >
            <EffortQuickMenu
              efforts={thinkingToggle ? [] : config.efforts}
              effort={config.effort}
              recommended={config.capability?.defaultEffort ?? null}
              labelOf={(effort) => effortLabelOf(config.agent, effort)}
              onEffortChange={(effort) => applyEffort(target.anchor, target.entry, config, effort)}
              speed={config.fastCapable
                ? {
                    value: config.fast,
                    ultrafast: config.capability?.supportsUltrafastMode === true,
                    onChange: (enabled) => applyFast(target.anchor, target.entry, config, enabled),
                  }
                : null}
              disabled={
                interactionDisabled ||
                !!isRouteDisabled?.(target.entry.providerId, config.wireModelId ?? target.entry.modelId, config.agent)
              }
            />
          </EffortQuickMenuPopover>
        );
      })()
    : null;
  return (
    <ModelSourceUsageProvider
      providers={providers}
      scope={providerUsage}
      {...(providerGroupUsage
        ? {
            groupUsageOf: (providerId: string) =>
              providerGroupUsage(remoteSources?.active?.deviceId ?? null, providerId),
          }
        : {})}
    >
      {panelContent}
      {quickFooter}
      {quickMenuPopover}
    </ModelSourceUsageProvider>
  );
}
