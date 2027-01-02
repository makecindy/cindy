import { isGroupQuotaProvider } from './byokGroupQuotaPresentation';
import { useByokGroupQuota } from './useByokGroupQuota';
import { getGroupedUpstreamAccess, upstreamApplicationForModel, UpstreamApplicationGuide, upstreamPluginPreparation, useUpstreamApplicationDialog } from './UpstreamApplicationGuide';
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
  boundByokPluginEffort,
  isPluginEngineSelectable,
  isPureHostRoutedPluginEngine,
  isSamePluginEngineChoice,
  matchingHostRoutedPluginHarnesses,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  resolveHostRoutedPluginHarnessModelId,
  visiblePluginEngineChoices,
  type PluginEngineChoice,
} from '@/lib/pluginEngineSelection';
import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { pluginEngineHarnessIconDataUrl, pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import {
  type PluginEngineEffort,
  isPluginEngineEffort,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineHostRoutedProviderId,
  resolveHostRoutedPluginHarnessEfforts,
} from '../../../shared/pluginEngines';
import {
  boundByokEngineMessage,
  boundByokUnavailableKey,
  BoundByokPluginSettingsButton,
  findUnavailableBoundByokEngine,
} from '@/components/BoundByokEngineDetails';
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
  pluginEngineQuickSpeed,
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
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { favoritesSyncFailureI18nKey } from './favoritesSyncFailure';
import { Check, ChevronRight, History, LayoutGrid, Loader2, Sparkles, Star, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useInitialPaint } from '@/hooks/useInitialPaint';
import { SearchInput } from '@/components/ui/search-input';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

import {
  unifiedModelEntries,
  isModelSelectableForNewRoute,
  type CatalogModel,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { cn } from '@/lib/utils';
import { modelPriceDiscountLabelValues, type ModelPricePresentation } from '@/lib/modelPriceFormat';
import type { Effort } from '@/lib/userPreferences.types';
import {
  getModelEngineOverride,
  getModelEnginePrefsOwner,
  getModelPluginPreference,
  setModelPluginPreference,
  setModelEngineOverride,
  useModelEnginePrefsVersion,
} from '@/state/modelEnginePrefs';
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
import type { ModelMemoryAccessors } from './ModelSelector';
import type { ModelPickerPreferenceStore } from './modelPickerPreferences';
import { ProviderRailMark, UnifiedFlyoutHost } from './UnifiedFlyoutHost';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { PickerSubTabs, type PickerSubTab } from './PickerSubTabs';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import {
  EffortQuickMenu,
  EffortQuickMenuPopover,
  codexEffortDescription,
  hasCodexSubagentEffortDistinction,
} from './EffortQuickMenu';
import { useEffortQuickMenuState, type EffortScrubOutcome } from './useEffortScrubGesture';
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
import { ModelSourceUsageProvider, type PickerBalanceSource } from './ModelSourceDetails';
import { PluginAccountPreviewProvider, type PluginAccountPreviewTarget } from './ModelPickerAccount';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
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
  type BuiltInUnifiedListRow,
  type BoundPluginDisplayEntry,
  type ModelDisplayEntry,
  type UnifiedEngine,
  type PluginEngineRailTab,
  type UnifiedRailFilter,
  type UnifiedRailItem,
  type UnifiedRowConfig,
} from './unifiedModelSelection';

const FAVORITE_FEEDBACK_MS = 700;
const RAIL_ALL: UnifiedRailFilter = { kind: 'all' };
const BRAND_ALL = ':all';
const ALL_CELL_KEY = 'all';
const ALL_SUB_ALL = ':all';
const ALL_SUB_RECENT = ':recent';
const ALL_SUB_FAVORITES = ':favorites';
const ROUTE_CELL: UnifiedRailFilter = { kind: 'model-groups' };
const ROUTE_CELL_KEY = 'model-groups';
const ROUTE_ALL = ':all';
const ROUTE_GROUPS = ':groups';
const MODEL_BRAND_TABS_FROM = 3;
const noop = (): void => {};
function boundPluginDisplayEntry(providerId: string, modelId: string, model?: CatalogModel): BoundPluginDisplayEntry {
  return {
    providerId,
    modelId,
    displayName: model?.name ?? modelId,
    ...(model?.icon === undefined ? {} : { icon: model.icon }),
    ...(model?.group === undefined ? {} : { group: model.group }),
    ...(model?.sortOrder === undefined ? {} : { sortOrder: model.sortOrder }),
    ...(model?.description === undefined ? {} : { description: model.description }),
    ...(model?.availability === undefined ? {} : { availability: model.availability }),
    ...(model?.upstreamAccess ? { upstreamAccess: model.upstreamAccess } : {}),
    ...(model?.upstreamGuide ? { upstreamGuide: model.upstreamGuide } : {}),
    capabilities: {},
  };
}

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
  engine: UnifiedEngine;
  fast: boolean | 'ultrafast';
  favoriteUid: string | null;
  rowModelId: string;
  fromRecent?: true;
  effortChosen?: true;
  resetToRecommended?: true;
}

export interface UnifiedModelPanelProps {
  pinnedTop?: ReactNode;
  pinnedTopHasRows?: boolean;
  modelGroupsView?: ReactNode;
  modelGroupsAutoView?: ReactNode;
  hasMergedRoutes?: boolean;
  initialRouteTarget?: { kind: 'custom'; deviceId?: string } | { kind: 'merged'; providerId: string } | null;
  deviceModelGroupTabs?: readonly DeviceModelGroupsRailTab[];
  renderDeviceModelGroups?: (deviceId: string) => ReactNode;
  pluginEngines?: PluginEnginesPickerProps;
  onPluginEnginePicked?: () => void;
  pluginEngineTabs?: readonly PluginEngineRailTab[];
  renderPluginEngine?: (providerId: string, deviceId?: string) => ReactNode;
  favoritesPinned?: ReactNode;
  favoritesPinnedHasRows?: boolean;
  providers: readonly ProviderView[];
  quotaOpen?: boolean;
  providerOrder?: readonly string[];
  agents?: readonly AgentKind[];
  scope: 'draft' | 'session';
  isVisible: (providerId: string, model: CatalogModel, agent: AgentKind) => boolean;
  excludeProvider?: (provider: ProviderView, agent: AgentKind) => boolean;
  listHiddenProviderIds?: ReadonlySet<string>;
  excludeModel?: (model: CatalogModel, provider: ProviderView, agent: AgentKind) => boolean;
  sourceVersion: string;
  query: string;
  onQueryChange?: (query: string) => void;
  selected: { providerId: string | null; modelId: string };
  selectedFavoriteUid?: string | null;
  liveAgentKind: AgentKind | null;
  fastMode?: boolean | 'ultrafast';
  selectedEffort?: Effort;
  thinkingEnabled?: boolean;
  onThinkingChangeLive?: (enabled: boolean) => void | boolean | Promise<void | boolean>;
  modelMemory?: ModelMemoryAccessors;
  preferenceStore?: ModelPickerPreferenceStore;
  agentFastModeCapable: (agent: AgentKind) => boolean;
  priceOf: (providerId: string, modelId: string, agent: AgentKind | null) => ModelPricePresentation | null;
  providerLabel: (providerId: string) => string;
  sourceRouteLabel?: (providerId: string, modelId: string) => string | undefined;
  providerHeading?: (providerId: string) => string;
  routeTabLabel?: (providerId: string) => string;
  effortLabelOf: (agent: AgentKind, effort: Effort) => string;
  interactionDisabled?: boolean;
  providerUsage?: ProviderUsageScope | null;
  providerGroupUsage?: ProviderGroupUsageOf;
  routeUsageMember?: (providerId: string) => { provider: ProviderView; agentDeviceId: string | null } | null;
  resolveStoredProviderAlias?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
  resolveStoredIdentity?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
  resolveStoredPluginEngineAlias?: (
    providerId: string,
    modelId: string,
    deviceId?: string | null,
  ) => { providerId: string; modelId: string } | null;
  resolveStoredPluginEngineIdentity?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string; deviceId?: string } | null;
  includePaymentRequired?: boolean;
  paymentRequiredLabel?: string;
  paymentRequiredUnlockLabel?: string;
  onPaymentRequired?: () => void;
  configurationEnabled?: boolean | 'harness';
  recordRecentUsage?: boolean;
  rememberView?: boolean;
  revealSelectedConfig?: number | null;
  onRevealSelectedConfigConsumed?: (request: number) => void;
  isRouteDisabled?: (providerId: string, modelId: string, agent: AgentKind) => boolean;
  selectionPolicy?: 'personalized' | 'official';
  deviceId?: string;
  sessionEngineFilter?: {
    currentAgent: AgentKind;
    runtimeAgent?: AgentKind;
    pendingTarget?: AgentKind;
    onCrossEngineConfigure?: NonNullable<UnifiedModelPanelProps['sessionEngineFilter']>['onCrossEngineSelect'];
    onCrossEngineSelect: (args: {
      providerId: string;
      modelId: string;
      targetAgent: AgentKind;
      effort: Effort | '';
      fast?: boolean | 'ultrafast';
      favoriteUid?: string | null;
    }) => void | boolean | Promise<void | boolean>;
  };
  followSession?: {
    active: boolean;
    label: string;
    detail?: string;
    onFollow: () => void | boolean | Promise<void | boolean>;
  };
  onSelect: (
    providerId: string,
    modelId: string,
    effort: Effort | '',
    config: UnifiedSelectedRow,
  ) => void | boolean | Promise<void | boolean>;
  onConfigure?: UnifiedModelPanelProps['onSelect'];
  onEffortChangeLive?: (effort: Effort) => void | boolean | Promise<void | boolean>;
  onSelectedFavoriteAnchorClear?: (
    providerId: string,
    modelId: string,
    effort: Effort | '',
    config: UnifiedSelectedRow,
  ) => void | boolean | Promise<void | boolean>;
  onFastModeChangeLive?: (enabled: boolean | 'ultrafast') => void | boolean | Promise<void | boolean>;
  panelElement: HTMLElement | null;
  overlayClassName?: string;
  catalogNotice?: ReactNode;
  emptyCatalogNotice?: ReactNode;
  warningNotice?: string | null;
  rowNoticeOf?: (entry: UnifiedModelEntry, config: UnifiedRowConfig, deviceId: string | null) => ReactNode;
  remoteSources?: {
    localRailItems: readonly UnifiedRailItem[];
    localProviders: readonly ProviderView[];
    localUsageDeviceId?: string | null;
    localProviderLabel: (providerId: string) => string;
    groups: readonly {
      deviceId: string;
      providers: readonly ProviderView[];
      providerIds: readonly string[];
      entries: readonly UnifiedModelEntry[];
    }[];
    favoritesDeviceId?: string;
    shareFavoriteSources?: ReadonlyMap<string, ControlledModelFavoriteSource>;
    homeDeviceId?: string | null;
    unavailableDeviceIds?: readonly string[];
    onSelectDeviceFavorite?: (selection: {
      deviceId: string;
      providerId: string;
      modelId: string;
      effort: Effort | '';
      config: UnifiedSelectedRow;
    }) => void | boolean | Promise<void | boolean>;
    labelOf: (deviceId: string, providerId: string) => string;
    homeUnavailableReasonOf?: (deviceId: string, providerId: string) => string | undefined;
    active: { deviceId: string; providerId: string } | null;
    ready: boolean;
    failure?: ReactNode;
    status?: ReactNode;
    onActivate: (target: { deviceId: string; providerId: string } | null) => void;
  };
  narrowRows?: boolean;
  sourceBlockedReason?: (deviceId: string | null, providerId: string) => string | undefined;
  sizeFromCatalog?: boolean;
  compactEffortLabelOf?: (agent: AgentKind, effort: Effort) => string;
  quickConfig?: {
    leading: UnifiedQuickConfigLeading | null;
  };
}

function BoundByokUnavailableEngineRow({ engine }: { engine: PluginEngineChoice }) {
  const { t } = useTranslation();
  const reasonId = useId();
  const message = boundByokEngineMessage(engine);
  return (
    <div role="group" aria-label={engine.name}
      className="mt-1 rounded-lg border border-[var(--model-dropdown-border)] px-1.5 py-1">
      <button type="button" disabled aria-describedby={reasonId}
        className="flex min-h-7 w-full min-w-0 cursor-not-allowed items-center gap-1.5 text-left text-12 font-medium text-[var(--text-secondary)]">
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center grayscale" aria-hidden>
          <PluginEngineIcon iconDataUrl={engine.iconDataUrl} size={12} />
        </span>
        <span className="min-w-0 [overflow-wrap:anywhere]">{engine.name}</span>
      </button>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-[22px]">
        <p id={reasonId} className="min-w-0 grow basis-44 text-12 leading-[1.33333] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {message || t('newChat.pluginEngines.unavailable')}
        </p>
        <BoundByokPluginSettingsButton instanceId={engine.ghostId} />
      </div>
    </div>
  );
}

export function UnifiedModelPanel(props: UnifiedModelPanelProps) {
  const panelRoot = useRef<HTMLDivElement>(null);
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
  quotaOpen = false,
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
  sourceRouteLabel,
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
  configurationEnabled = true,
  recordRecentUsage = false,
  rememberView: _rememberView,
  revealSelectedConfig = null,
  onRevealSelectedConfigConsumed,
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
  sourceBlockedReason,
  sizeFromCatalog = false,
  compactEffortLabelOf,
  catalogNotice,
  emptyCatalogNotice,
  warningNotice = null,
  rowNoticeOf,
  remoteSources,
  quickConfig,
}: UnifiedModelPanelProps & { panelRoot: React.RefObject<HTMLDivElement | null>; deferCatalog: boolean }) {
  const { t } = useTranslation();
  const [thinkingMemoryVersion, refreshThinkingMemory] = useState(0);
  const storedFavorites = useModelFavorites();
  const isSharedProvider = isProviderShareAgentDeviceId(deviceId);
  const favoritesListDeviceId = remoteSources
    ? remoteSources.favoritesDeviceId
    : isSharedProvider ? undefined : deviceId;
  const remoteFavorites = useRemoteModelFavorites(favoritesListDeviceId);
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
      ...(engine.accounts ? { accountPool: true } : {}),
    }));
  }, [pluginEngineTabsProp, directPluginEngines, pluginEngineChoiceLabel]);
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
  const selfDeviceId = useOptionalAuthDeviceId();
  const pluginAccountTargets = useMemo(() => {
    if (pluginUsageScope === null) return [];
    const targets = new Map<string, PluginAccountPreviewTarget>();
    for (const engine of pluginEngines?.engines ?? []) {
      if (!engine.accounts || !engine.reportsUsage || !isPluginEngineSelectable(engine)) continue;
      const scopedDevice = engine.deviceId ?? pluginUsageScope.deviceId ?? null;
      const deviceId = scopedDevice === selfDeviceId ? null : scopedDevice;
      if (isProviderShareAgentDeviceId(deviceId)) continue;
      targets.set(JSON.stringify([deviceId, engine.providerId]), { deviceId, providerId: engine.providerId });
    }
    return [...targets.values()];
  }, [pluginEngines?.engines, pluginUsageScope, selfDeviceId]);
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
  const recentModels = selectionPolicy === 'official' || deviceId ? NO_RECENT : storedRecentModels;
  const enginePrefsVersion = useModelEnginePrefsVersion();
  const getEngineOverride = preferenceStore?.engines.get ?? getModelEngineOverride;
  const memoryVersion = useProviderModelMemoryVersion() + useAgentDeviceModelMemoryVersion();

  const sessionAgent = sessionEngineFilter?.currentAgent;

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
  const lastSessionAgentRef = useRef(sessionAgent);
  useEffect(() => {
    if (lastSessionAgentRef.current === sessionAgent) return;
    lastSessionAgentRef.current = sessionAgent;
    setRail({ kind: 'all' });
  }, [sessionAgent]);
  const [flyAnchor, setFlyAnchor] = useState<UnifiedAnchor | null>(null);
  const [flyAnchorEl, setFlyAnchorEl] = useState<HTMLElement | null>(null);
  const [revealPinAnchor, setRevealPinAnchor] = useState<UnifiedAnchor | null>(null);
  const [justFavorited, setJustFavorited] = useState<string | null>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const highlightListRef = useMenuPanel(listRef, {
    lockWidth: false,
    options: {
      current: (rows) =>
        currentFocusedRow(rows) ?? rows.find((r) => r.getAttribute('data-state') === 'open'),
    },
  });
  const favoriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const favoriteFeedbackMountedRef = useRef(true);
  const previousSelectionRef = useRef<string | null>(null);
  const previousViewRef = useRef<string | null>(null);

  const predicatesRef = useRef({ isVisible, excludeProvider, excludeModel });
  predicatesRef.current = { isVisible, excludeProvider, excludeModel };
  const agentsKey = agents ? agents.join(',') : 'all';
  const liveEngineAgent =
    sessionEngineFilter?.pendingTarget
    ?? (isSourceRouteProviderId(selected.providerId) && liveAgentKind ? liveAgentKind : null)
    ?? sessionAgent
    ?? liveAgentKind;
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
        includeHiddenProviders: true,
        scope,
        ...(keepModel ? { keepModel } : {}),
  });
  const entries = useMemo(
    () => (deferCatalog ? [] : unifiedModelEntries(entryOptions())),
    [deferCatalog, providers, agentsKey, scope, sourceVersion, keepModelKey, includePaymentRequired, enginePrefsVersion, memoryVersion, modelMemory, selectionPolicy, configurationEnabled, priceOf, preferenceStore, getEngineOverride],
  );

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
      const listed = new Set(entries.flatMap((entry) =>
        entryModelIds(entry).map((modelId) => `${entry.providerId} ${modelId}`)));
      const listedByKey = new Map(entries.map((entry) => [`${entry.providerId} ${entry.modelId}`, entry]));
      return unifiedModelEntries({
        ...entryOptions(),
        isVisible: () => true,
      }).filter(
        (entry) =>
          !listHiddenProviderIds?.has(entry.providerId) &&
          (userHiddenProviderIds.has(entry.providerId) ||
            !entryModelIds(entry).some((modelId) => listed.has(`${entry.providerId} ${modelId}`))),
      ).map((entry) => listedByKey.get(`${entry.providerId} ${entry.modelId}`) ?? entry);
    },
    [deferCatalog, entries, listHiddenProviderIds, userHiddenProviderIds],
  );
  const resolvableEntries = useMemo(() => {
    const known = new Set(entries);
    const extra = hiddenEntries.filter((entry) => !known.has(entry));
    return extra.length > 0 ? [...entries, ...extra] : entries;
  }, [entries, hiddenEntries]);
  const hasPluginPicker = pluginEngines !== undefined;
  const boundPluginEntries = useMemo<BoundPluginDisplayEntry[]>(() => {
    if (deferCatalog || deviceId || !hasPluginPicker) return [];
    return providers.flatMap(provider => {
      if (!provider.byokPluginEngine || provider.suspended || provider.hidden) return [];
      const builtInIds = new Set(Object.values(provider.models).flatMap(models => models?.map(model => model.id) ?? []));
      const listedIds = new Set(entries.filter(entry => entry.providerId === provider.id).flatMap(entryModelIds));
      return (provider.byokPluginModels ?? []).filter(model =>
        model.byokPluginOnly !== false && !builtInIds.has(model.id) && !listedIds.has(model.id) &&
        model.defaultEnabled !== false && isModelSelectableForNewRoute(model.byokPluginOnly === true && model.upstreamAccess?.state === 'requires_application'
          ? { ...model, availability: 'available' } : model)
      ).map(model => boundPluginDisplayEntry(provider.id, model.id, model));
    });
  }, [deferCatalog, deviceId, entries, hasPluginPicker, providers]);
  const ownCatalog = !isSharedProvider && !remoteSources?.active;
  const quotaProviderIds = useMemo(() => new Set(providers.filter(isGroupQuotaProvider).map(provider => provider.id)), [providers]);
  const canShowQuota = (entry: ModelDisplayEntry) => quotaProviderIds.has(entry.providerId)
    && entry.availability !== 'requires_payment' && !entry.upstreamAccess;
  const groupQuota = useByokGroupQuota(panelRoot, quotaOpen && ownCatalog,
    entries.some(canShowQuota) || boundPluginEntries.some(canShowQuota));
  const catalogProviderOrder = useMemo(() => boundPluginEntries.length
    ? [...(providerOrder ?? []), ...providers.map(provider => provider.id)]
    : providerOrder, [boundPluginEntries.length, providerOrder, providers]);
  const [hiddenExpanded, setHiddenExpanded] = useState(false);

  const localRailItems = remoteSources?.localRailItems;
  const remoteGroups = remoteSources?.groups;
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
  const pluginEngineTabsKey = JSON.stringify((pluginEngineTabs ?? []).map((tab) => [tab.providerId, tab.deviceId ?? '']));
  const deviceModelGroupTabsKey = (deviceModelGroupTabs ?? []).map((tab) => tab.deviceId).join('\n');
  const railItems = useMemo<UnifiedRailItem[]>(() => {
    const localCatalog = buildUnifiedRail(
      [...entries, ...boundPluginEntries].filter(entry => !foldedProviderIds?.has(entry.providerId)), undefined, catalogProviderOrder,
    );
    const localProviderIds = new Set((localRailItems ?? []).map(railItemKey));
    const boundProviderIds = new Set(boundPluginEntries.map(entry => entry.providerId));
    const items: UnifiedRailItem[] = !localRailItems ? localCatalog : [
      ...localRailItems,
      ...localCatalog.filter(item => item.kind === 'provider' && boundProviderIds.has(item.providerId) && !localProviderIds.has(railItemKey(item))),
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
    const all = items.findIndex((item) => item.kind === 'all');
    const inserted: UnifiedRailItem[] = [
      ...(hasModelGroupsView ? [{ kind: 'model-groups' as const }] : []),
      ...engineTabs.filter((tab) => !tab.deviceId).map((tab) => ({ kind: 'plugin-engine' as const, providerId: tab.providerId })),
    ];
    return withRemoteModelGroupRailItems(withRemotePluginEngineRailItems(
      [...items.slice(0, all + 1), ...inserted, ...items.slice(all + 1)], engineTabs), groupTabs);
  }, [entries, boundPluginEntries, catalogProviderOrder, localRailItems, remoteGroups, hasModelGroupsView, pluginEngineTabsKey, deviceModelGroupTabsKey, foldedProviderIds]);
  const railListed = rail.kind === 'all' || railItems.some((item) => railItemKey(item) === railItemKey(rail));
  useEffect(() => {
    if (railListed || restoredRailKeyRef.current === railItemKey(rail)) return;
    setRail({ kind: 'all' });
  }, [rail, railListed]);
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
  const remoteListPending = remoteRail !== null && !remoteSources?.ready;
  const remoteBlockedReason = remoteActiveDeviceId ? sourceBlockedReason?.(remoteActiveDeviceId, remoteActiveProviderId ?? '') : undefined;
  const remoteBlockedNotice = remoteBlockedReason ? (
    <div role="status" data-remote-target-blocked="" className="px-3 py-2 text-12 text-[var(--text-secondary)]">
      {remoteBlockedReason}
    </div>
  ) : null;
  const hasAllRecentTab = selectionPolicy !== 'official' && !deviceId;
  const hasAllFavoritesTab = selectionPolicy !== 'official';
  const allCellOpen = effectiveRail.kind === 'all' && !query.trim() && (hasAllRecentTab || hasAllFavoritesTab);
  const pickedAllSub = subPicks[ALL_CELL_KEY];
  const allSub = !allCellOpen ? null
    : pickedAllSub === ALL_SUB_RECENT && hasAllRecentTab ? ALL_SUB_RECENT
      : pickedAllSub === ALL_SUB_FAVORITES && hasAllFavoritesTab ? ALL_SUB_FAVORITES
        : ALL_SUB_ALL;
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
      if (remoteSources?.active) remoteSources.onActivate(null);
      restoredRailKeyRef.current = null;
      setRail(item);
    },
    [remoteSources],
  );

  const isLiveRow = useCallback(
    (entry: UnifiedModelEntry, config: UnifiedRowConfig): boolean =>
      entryMatchesModelId(entry, selected.modelId) &&
      (selected.providerId === null || selected.providerId === entry.providerId) &&
      (liveEngineAgent == null || liveEngineAgent === config.agent),
    [liveEngineAgent, selected.modelId, selected.providerId],
  );

  const resolveStoredEntryWithAlias = useCallback(
    (providerId: string, modelId: string) => {
      const alias = resolveStoredProviderAlias?.(providerId, modelId);
      const aliased = alias ? resolveStoredModelEntry(resolvableEntries, alias.providerId, alias.modelId) : null;
      return aliased ?? resolveStoredModelEntry(resolvableEntries, providerId, modelId);
    },
    [resolvableEntries, resolveStoredProviderAlias],
  );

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

  const configOf = useCallback(
    (
      entry: UnifiedModelEntry,
      copy: ModelConfigCopy | undefined,
      railForConfig: UnifiedRailFilter,
    ): UnifiedRowConfig => {
      if (copy) {
        return resolveFavoriteRowConfig({ entry, item: copy, agentFastModeCapable });
      }
      void enginePrefsVersion;
      void memoryVersion;
      const isSelectedModelRow =
        entryMatchesModelId(entry, selected.modelId) &&
        (selected.providerId === null || selected.providerId === entry.providerId);
      const personalized = selectionPolicy === 'personalized';
      const resolved = resolveUnifiedRowConfig({
        entry,
        ...(personalized
          ? { engineOverride: entry.aliasEntries ? readEntryPreference(entry, entryModelIds(entry), getEngineOverride) : enginePreferenceModelIds(entry).map(id => getEngineOverride(entry.providerId, id)).find(value => value !== undefined) }
          : {}),
        ...(personalized
          ? {
              memoryEffort: (agent: AgentKind) =>
                readEntryPreference(entry, entryWireIds(entry, agent), (pid, id) => modelMemory?.getEffort(agent, pid, id)),
              memoryFast: (agent: AgentKind) =>
                readEntryPreference(entry, entryWireIds(entry, agent), (pid, id) => modelMemory?.getFast(agent, pid, id)),
            }
          : {}),
        agentFastModeCapable,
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

  const effectiveEngineOf = useCallback(
    (entry: UnifiedModelEntry, favorite?: ModelConfigCopy): UnifiedEngine => {
      if (favorite) {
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
    return (item: ModelFavoriteItem, { localOnly = false } = {}): ResolvedPluginEngineFavorite | null =>
      resolvePluginEngineFavorite(item, pluginEngines.engines, {
        localOnly,
        homeDeviceId: favoritesHomeDeviceId,
        sharedFavoriteSources,
        providers,
        running: pluginEngines.running,
        speedConfigurable: pluginEngines.speedConfigurable,
        ...(resolveStoredPluginEngineAlias ? { resolveAlias: resolveStoredPluginEngineAlias } : {}),
      });
  }, [pluginEngines, selectionPolicy, favoritesHomeDeviceId, sharedFavoriteSources, providers, resolveStoredPluginEngineAlias]);
  const resolveBoundPluginFavorite = useCallback((item: ModelFavoriteItem): BoundPluginDisplayEntry | null => {
    if (deviceId || selectionPolicy !== 'personalized') return null;
    const providerId = pluginEngineHostProviderIdFromProviderId(item.providerId);
    if (!providerId?.startsWith('byok-')) return null;
    const resolved = resolvePluginFavorite?.(item);
    if (
      resolved
      && resolved.engine.boundByokModels === undefined
      && entries.some(entry =>
        entry.providerId === providerId
        && entry.candidates.includes('claude-code')
        && entryMatchesModelId(entry, item.modelId),
      )
    ) return null;
    const provider = providers.find(candidate => candidate.id === providerId);
    const model = provider?.byokPluginModels?.find(candidate => candidate.id === item.modelId);
    return boundPluginDisplayEntry(providerId, item.modelId, model);
  }, [deviceId, selectionPolicy, providers, resolvePluginFavorite, entries]);
  const routeAllResolvableEntries = useMemo(
    () => (routeSub === ROUTE_ALL ? resolvableEntries.filter((entry) => isSourceRouteProviderId(entry.providerId)) : null),
    [routeSub, resolvableEntries],
  );
  const routeAllPluginFavorite = useMemo(() => {
    if (routeSub !== ROUTE_ALL || !resolvePluginFavorite || mergedPluginEngines.length === 0) return undefined;
    return (item: ModelFavoriteItem): ResolvedPluginEngineFavorite | null => {
      const resolved = resolvePluginFavorite(item, { localOnly: true });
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
        boundPluginEntries,
        favorites,
        recentModels,
        resolveBoundPluginFavorite,
        ...(resolveDeviceFavorite ? { resolveForeignFavorite: resolveDeviceFavorite } : {}),
        ...(resolvePluginFavorite
          ? {
              resolvePluginEngineFavorite: resolvePluginFavorite,
              matchesPluginEngineFavorite: matchesPluginFavorite,
            }
          : {}),
        query,
        matchesQuery: (entry, q) => {
          if (matchesModelName({ id: entry.modelId, displayName: entry.displayName, description: entry.description }, q, t)) return true;
          if ('recommended' in entry) return false;
          const provider = providers.find(item => item.id === entry.providerId);
          return [provider?.name, provider?.byokPluginEngine?.name].some(value => value?.toLowerCase().includes(q));
        },
        rail: listRail,
        effectiveEngineOf,
        providerOrder: catalogProviderOrder,
        ...(foldedProviderIds?.size ? { listHiddenProviderIds: foldedProviderIds } : {}),
        ...(resolvableEntries !== entries ? { resolveEntries: resolvableEntries } : {}),
        ...(resolveStoredProviderAlias ? { resolveStoredProviderAlias } : {}),
      }),
    [deferCatalog, entries, boundPluginEntries, providers, resolvableEntries, resolveStoredProviderAlias, favorites, recentModels, resolveDeviceFavorite, resolvePluginFavorite, resolveBoundPluginFavorite, matchesPluginFavorite, query, listRail, routeAllEntries, routeAllResolvableEntries, routeAllPluginFavorite, effectiveEngineOf, providerOrder, catalogProviderOrder, t, foldedProviderIds],
  );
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
  const selectedIsHidden = hiddenSections.some((section) =>
    section.rows.some((row) =>
      !row.boundPluginOnly && !row.pluginEngine && row.entry.providerId === selected.providerId && entryMatchesModelId(row.entry, selected.modelId)));
  const hiddenShown = hiddenRowCount > 0 && (hiddenExpanded || selectedIsHidden || query.trim() !== '');
  const brandRailKey = effectiveRail.kind === 'provider' && !query.trim() ? railItemKey(effectiveRail) : null;
  const brandTabs = useMemo<PickerSubTab[] | null>(() => {
    if (!brandRailKey) return null;
    const brands = new Map<string, NonNullable<ReturnType<typeof modelBrand>>>();
    for (const section of listedSections) {
      for (const row of section.rows) {
        const brand = modelBrand({ id: row.entry.modelId });
        if (brand && !brands.has(brand.key)) brands.set(brand.key, brand);
      }
    }
    if (brands.size < MODEL_BRAND_TABS_FROM) return null;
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
      .map((section) => ({ ...section, rows: section.rows.filter((row) => modelBrand({ id: row.entry.modelId })?.key === activeBrand) }))
      .filter((section) => section.rows.length > 0);
  }, [hiddenShown, listedSections, hiddenSections, activeBrand]);

  const favoriteBalanceSources = useMemo(() => {
    const sources: PickerBalanceSource[] = [];
    const seen = new Map<string, Set<string>>();
    for (const section of sections) {
      for (const row of section.rows) {
        const deviceId = row.agentDeviceId;
        if (!deviceId || row.unavailable) continue;
        const providerId = row.entry.providerId;
        const provider = remoteGroups?.find(group => group.deviceId === deviceId)?.providers.find(item => item.id === providerId);
        if (!provider || seen.get(deviceId)?.has(providerId)) continue;
        const deviceProviders = seen.get(deviceId) ?? new Set<string>();
        deviceProviders.add(providerId);
        seen.set(deviceId, deviceProviders);
        sources.push({ provider, deviceId, group: providerGroupUsage?.(deviceId, providerId) });
      }
    }
    return sources;
  }, [sections, remoteGroups, providerGroupUsage]);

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

  const isSelectedRow = useCallback(
    (anchor: UnifiedAnchor, entry: UnifiedModelEntry): boolean => {
      if (anchor.kind === 'fav') return false;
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

  const flashFavorite = (key: string) => {
    if (!favoriteFeedbackMountedRef.current) return;
    setJustFavorited(key);
    if (favoriteTimerRef.current !== null) clearTimeout(favoriteTimerRef.current);
    favoriteTimerRef.current = setTimeout(() => {
      favoriteTimerRef.current = null;
      setJustFavorited(null);
    }, FAVORITE_FEEDBACK_MS);
  };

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
    resolveFavoriteConfig: (entry, favorite) =>
      resolveFavoriteRowConfig({ entry, item: favorite, agentFastModeCapable }),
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
        ...(resolved.fastMode !== undefined ? { fastMode: resolved.fastMode } : {}),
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
  const removePluginEngineFavorite = (uid: string) => {
    if (flyAnchor?.kind === 'fav' && flyAnchor.uid === uid) closeFlyout();
    void runExternal(async () => {
      try {
        await homeFavoriteStore.remove(uid);
      } catch {
        toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed'));
        return false;
      }
    });
  };
  const updatePluginEngineFavorite = (
    resolved: ResolvedPluginEngineFavorite,
    patch: { effort?: PluginEngineEffort; fast?: FastMode },
  ) => {
    if (!pluginEngines) return false;
    return runExternal(async () => {
      const live = isPluginEngineFavoriteActive(
        resolved,
        pluginEngines.active,
        pluginEngines.running,
      );
      const selectionOf = (effort: PluginEngineEffort | null, fastMode: FastMode | undefined) => ({
        providerId: resolved.engine.providerId,
        modelId: resolved.row.id,
        ...(resolved.engine.deviceId ? { deviceId: resolved.engine.deviceId } : {}),
        ...(effort ? { effort } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
      });
      const applyConfig = pluginEngines.onSelectEffort ?? pluginEngines.onSelectConfigure ?? pluginEngines.onSelect;
      if (live) {
        try {
          const res = patch.effort === undefined && patch.fast !== undefined && pluginEngines.onSelectSpeed
            ? pluginEngines.onSelectSpeed(patch.fast)
            : applyConfig(selectionOf(patch.effort ?? resolved.effort, patch.fast ?? resolved.fastMode));
          const applied = typeof res === 'object' ? await res : res;
          if (applied === false) return false;
        } catch {
          return false;
        }
      }
      try {
        await homeFavoriteStore.update(resolved.favorite.uid, patch);
      } catch {
        if (live && (resolved.effort || resolved.fastMode !== undefined)) {
          try {
            if (patch.effort === undefined && resolved.fastMode !== undefined && pluginEngines.onSelectSpeed) {
              await pluginEngines.onSelectSpeed(resolved.fastMode);
            } else await applyConfig(selectionOf(resolved.effort, resolved.fastMode));
          } catch {
          }
        }
        toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed'));
        return false;
      }
    });
  };
  const pluginEngineFavoritesController: PluginEngineFavoritesController | undefined =
    pluginEngines && selectionPolicy === 'personalized'
      ? {
          canFavorite: (engine, modelId) => {
            const target = storedPluginFavoriteTarget(engine, modelId);
            return !!target && pluginEngineFavoriteProviderId(target, pluginFavoriteEncodeOptions) !== null;
          },
          addFavorite: (engine, modelId, effort, flashKey, fastMode) => {
            const target = storedPluginFavoriteTarget(engine, modelId);
            if (!target) return;
            const config = pluginEngineFavoriteConfig(
              target,
              target.modelId,
              effort,
              pluginFavoriteEncodeOptions,
              fastMode,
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
          removeFavorite: removePluginEngineFavorite,
          updateFavoriteEffort: (resolved, nextEffort) =>
            nextEffort === resolved.effort ? true : updatePluginEngineFavorite(resolved, { effort: nextEffort }),
          updateFavoriteSpeed: (resolved, fastMode) =>
            fastMode === resolved.fastMode ? true : updatePluginEngineFavorite(resolved, { fast: fastMode }),
          justFavoritedKey: justFavorited,
          configurationEnabled: configurationEnabled === true,
          interactionDisabled: interactionDisabled || actionPending,
        }
      : undefined;

  const harnessOnly = configurationEnabled === 'harness';

  const flyTarget = useMemo(() => {
    if (!flyAnchor) return null;
    for (const section of sections) {
      for (const row of section.rows) {
        if (sameAnchor(row.anchor, flyAnchor)) return row;
      }
    }
    return null;
  }, [flyAnchor, sections]);

  const flyTargetLocked = flyTarget?.entry.upstreamAccess?.state === 'requires_application';
  useEffect(() => {
    if (flyAnchor && (!flyTarget || flyTargetLocked)) closeFlyout();
  }, [closeFlyout, flyAnchor, flyTarget, flyTargetLocked]);

  const quickMenu = useEffortQuickMenuState<UnifiedAnchor>(sameAnchor, {
    onBeforeOpen: closeFlyout,
  });

  const quickMenuTarget = useMemo(() => {
    if (!quickMenu.active) return null;
    for (const section of sections) {
      for (const row of section.rows) {
        if (sameAnchor(row.anchor, quickMenu.active.key)) return row;
      }
    }
    return null;
  }, [quickMenu.active, sections]);
  const quickMenuTargetLocked = quickMenuTarget?.entry.upstreamAccess?.state === 'requires_application';
  useEffect(() => {
    if (quickMenu.active && (!quickMenuTarget || quickMenuTargetLocked)) quickMenu.close();
  }, [quickMenu.active, quickMenu.close, quickMenuTarget, quickMenuTargetLocked]);
  const toggleQuickMenu = (anchor: UnifiedAnchor, element: HTMLElement) => {
    if (configurationEnabled !== true || interactionDisabled) return;
    quickMenu.toggle(anchor, element);
  };
  const openQuickMenuForScrub = (anchor: UnifiedAnchor, element: HTMLElement, initialPos: number) => {
    if (configurationEnabled !== true || interactionDisabled) return;
    quickMenu.openForScrub(anchor, element, initialPos);
  };
  const endQuickMenuScrub = (anchor: UnifiedAnchor, outcome: EffortScrubOutcome) => {
    quickMenu.endScrub(anchor, outcome);
  };

  const revealFlyout = useCallback((anchor: UnifiedAnchor, element: HTMLElement, toggle = false, force = false) => {
    if ((!configurationEnabled && !force) || interactionDisabled) return;
    quickMenu.close();
    if (toggle && sameAnchor(flyAnchor, anchor)) {
      closeFlyout();
      return;
    }
    setFlyAnchorEl((current) => (current === element ? current : element));
    setFlyAnchor((current) => (sameAnchor(current, anchor) ? current : anchor));
  }, [closeFlyout, configurationEnabled, flyAnchor, interactionDisabled, quickMenu]);

  const revealFlyoutForKeyboard = (anchor: UnifiedAnchor, element: HTMLElement, force = false) => {
    if ((!configurationEnabled && !force) || interactionDisabled) return;
    revealFlyout(anchor, element, false, force);
    requestAnimationFrame(() => {
      const focusable = flyoutRef.current?.querySelector<HTMLElement>(
        'button:not(:disabled), [role="slider"]:not([aria-disabled="true"])',
      );
      focusable?.focus();
    });
  };

  const sectionLabel = useCallback((section: (typeof sections)[number]): string =>
    section.kind === 'favorites'
      ? t('newChat.modelSelector.unified.favoritesGroup')
      : section.kind === 'recent'
        ? t('newChat.modelSelector.unified.recentGroup')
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
  const hasLargeCatalog = resolvableEntries.length + boundPluginEntries.length + favorites.length + recentModels.length >= VIRTUAL_MODEL_LIST_MIN_ROWS;
  const [windowed, setWindowed] = useState(hasLargeCatalog);
  const waitingForWindow = hasLargeCatalog && !windowed && !flyAnchor;
  useLayoutEffect(() => {
    if (waitingForWindow && !listRef.current?.contains(document.activeElement)) setWindowed(true);
  }, [waitingForWindow]);
  const windowEnabled = windowed && hasRows && !remoteListPending && !catalogNotice && effectiveRail.kind !== 'model-groups' && effectiveRail.kind !== 'plugin-engine';
  const showUpstreamApplication = useUpstreamApplicationDialog();
  const rowUpstreamAccess = ({ entry, boundPluginOnly, agentDeviceId }: UnifiedListRow) => {
    if (entry.upstreamAccess?.state !== 'requires_application') return undefined;
    const provider = deviceId || agentDeviceId ? undefined : providers.find(item => item.id === entry.providerId);
    const modelIds = boundPluginOnly ? [entry.modelId] : entryModelIds(entry);
    return upstreamApplicationForModel(entry.providerId, entry, upstreamPluginPreparation(provider, modelIds));
  };
  const lockedRowProps = (row: UnifiedListRow, interactive: boolean, grouped = false) => {
    const { entry } = row;
    const paymentRequired = entry.availability === 'requires_payment';
    const access = rowUpstreamAccess(row);
    if (access) return {
      paymentRequired,
      upstreamApplication: { access, grouped },
      ...(interactive ? { onPaymentRequired: () => showUpstreamApplication(localizedModelName(entry.displayName, t), providerLabel(entry.providerId), access) } : {}),
    };
    return {
      paymentRequired,
      ...(paymentRequiredLabel ? { paymentRequiredLabel } : {}),
      ...(paymentRequiredUnlockLabel ? { paymentRequiredUnlockLabel } : {}),
      ...(interactive && onPaymentRequired ? { onPaymentRequired } : {}),
    };
  };
  const focusedProviderAccess = listRail.kind === 'provider'
    ? getGroupedUpstreamAccess(sections.flatMap(section => section.rows), row =>
        row.entry.providerId === listRail.providerId ? rowUpstreamAccess(row) : undefined)
    : undefined;
  const groupAccess = (section: (typeof sections)[number]) => !focusedProviderAccess && section.group?.type === 'provider'
    ? getGroupedUpstreamAccess(section.rows, rowUpstreamAccess)
    : undefined;
  const boundSelected = useCallback((row: Extract<UnifiedListRow, { boundPluginOnly: true }>) => {
    const active = pluginEngines?.active;
    if (!active || active.deviceId || active.modelId !== row.entry.modelId) return false;
    if (row.favorite) return listRail.kind === 'favorites' && active.providerId === row.favorite.providerId;
    return pluginEngineHostProviderIdFromProviderId(active.providerId) === row.entry.providerId;
  }, [pluginEngines?.active, listRail.kind]);
  const rowBlockedReason = (row: UnifiedListRow) =>
    row.pluginEngine ? undefined : sourceBlockedReason?.(row.agentDeviceId ?? remoteActiveDeviceId, row.entry.providerId);
  const rowIsDisabled = (row: UnifiedListRow, knownConfig?: UnifiedRowConfig) => {
    if (interactionDisabled || actionPending || row.unavailable || rowBlockedReason(row)) return true;
    if (!isRouteDisabled || row.boundPluginOnly || row.agentDeviceId || row.pluginEngine || row.entry.upstreamAccess) return false;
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
    flyAnchor: flyAnchor ?? revealPinAnchor ?? quickMenu.active?.key ?? null,
    isRowDisabled: rowIsDisabled,
    onNavigate: () => { needsEnsureVisibleRef.current = false; },
  });

  const viewKey = `${railItemKey(listRail)}::${query.trim().toLowerCase()}`;
  const needsEnsureVisibleRef = useRef(false);
  const ensureSelectedVisible = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !needsEnsureVisibleRef.current) return;
    if (el.clientHeight < 1) return;
    if (query.trim()) {
      el.scrollTop = 0;
      needsEnsureVisibleRef.current = false;
      return;
    }
    let rowTop: number;
    let rowBottom: number;
    let firstRow: boolean;
    let rowMounted = true;
    if (windowEnabled) {
      const selectedIndex = modelWindow.items.findIndex((item) => item.row && (item.row.boundPluginOnly ? boundSelected(item.row) : isSelectedRow(item.row.anchor, item.row.entry)));
      const geometry = modelWindow.virtualizer.measurementsCache[selectedIndex];
      if (!geometry) {
        if (selectedIndex < 0) {
          el.scrollTop = 0;
          needsEnsureVisibleRef.current = false;
        }
        return;
      }
      const item = modelWindow.items[selectedIndex];
      firstRow = !!item?.row && item.sectionIndex === 0 && item.rowIndex === 0;
      rowMounted = modelWindow.virtualizer.elementsCache.has(geometry.key);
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
      firstRow = row === el.querySelector('[role="option"]');
    }
    if (firstRow && rowBottom <= el.clientHeight) {
      el.scrollTop = 0;
      needsEnsureVisibleRef.current = !rowMounted;
      return;
    }
    const alignment = computeSelectedRowScrollTop({
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      headerInset: 0,
      rowTop,
      rowBottom,
    });
    if (alignment.oversized) {
      if (Math.abs(alignment.scrollTop - el.scrollTop) > 1) {
        el.scrollTop = alignment.scrollTop;
      }
      return;
    }
    if (Math.abs(alignment.scrollTop - el.scrollTop) <= 1) {
      needsEnsureVisibleRef.current = !rowMounted;
      return;
    }
    const before = el.scrollTop;
    el.scrollTop = alignment.scrollTop;
    if (Math.abs(el.scrollTop - before) <= 1) {
      needsEnsureVisibleRef.current = false;
      return;
    }
  }, [windowEnabled, modelWindow.items, modelWindow.virtualizer, isSelectedRow, boundSelected, query]);
  useEffect(() => {
    if (deferCatalog) return;
    const el = scrollRef.current;
    if (!el) return;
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
    groupQuota,
    sections,
    viewKey,
    selected.modelId,
    selected.providerId,
    selectedFavoriteUid,
  ]);
  useEffect(() => {
    if (!windowEnabled || !needsEnsureVisibleRef.current) return;
    const raf = requestAnimationFrame(ensureSelectedVisible);
    return () => cancelAnimationFrame(raf);
  }, [windowEnabled, modelWindow.virtualItems, ensureSelectedVisible]);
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

  const handledRevealRequestRef = useRef<number | null>(null);
  const switchedViewForRevealRef = useRef<number | null>(null);
  const mountedAnchorAttemptRef = useRef<number | null>(null);
  useEffect(() => {
    if (typeof revealSelectedConfig !== 'number' || revealSelectedConfig <= 0) {
      setRevealPinAnchor(null);
      return;
    }
    if (
      handledRevealRequestRef.current === revealSelectedConfig ||
      deferCatalog ||
      remoteListPending ||
      (waitingForWindow && !listRef.current?.contains(document.activeElement))
    ) return;
    const consume = () => {
      setRevealPinAnchor(null);
      handledRevealRequestRef.current = revealSelectedConfig;
      onRevealSelectedConfigConsumed?.(revealSelectedConfig);
    };
    if (!configurationEnabled || interactionDisabled) {
      consume();
      return;
    }
    const targetRow = sections
      .flatMap((section) => section.rows)
      .find(
        (row) =>
          !row.favorite &&
          !row.recent &&
          !row.pluginEngine &&
          !row.boundPluginOnly &&
          !row.agentDeviceId &&
          isSelectedRow(row.anchor, row.entry),
      );
    if (!targetRow) {
      if (query.trim() !== '') {
        consume();
        return;
      }
      const canonicalEntry = [...entries, ...hiddenEntries].find(
        (entry) =>
          entryMatchesModelId(entry, selected.modelId) &&
          (selected.providerId === null || selected.providerId === entry.providerId),
      );
      if (!canonicalEntry || switchedViewForRevealRef.current === revealSelectedConfig) {
        consume();
        return;
      }
      if (remoteSources?.active) {
        if (remoteSources.active.providerId !== canonicalEntry.providerId) {
          switchedViewForRevealRef.current = revealSelectedConfig;
          railTouchedRef.current = true;
          subTouchedRef.current = true;
          restoredRailKeyRef.current = null;
          remoteSources.onActivate({ deviceId: remoteSources.active.deviceId, providerId: canonicalEntry.providerId });
        } else {
          consume();
        }
        return;
      }
      switchedViewForRevealRef.current = revealSelectedConfig;
      railTouchedRef.current = true;
      subTouchedRef.current = true;
      restoredRailKeyRef.current = null;
      if (isSourceRouteProviderId(canonicalEntry.providerId) && hasModelGroupsView) {
        setRail(ROUTE_CELL);
        setSubPicks((previous) => ({ ...previous, [ROUTE_CELL_KEY]: canonicalEntry.providerId }));
      } else if (railItems.some((item) => item.kind === 'provider' && item.providerId === canonicalEntry.providerId)) {
        const targetRail: UnifiedRailFilter = { kind: 'provider', providerId: canonicalEntry.providerId };
        const targetKey = railItemKey(targetRail);
        setRail(targetRail);
        setSubPicks((previous) => {
          const next = { ...previous };
          delete next[ALL_CELL_KEY];
          delete next[targetKey];
          return next;
        });
      } else {
        setRail(RAIL_ALL);
        setSubPicks((previous) => {
          const next = { ...previous };
          delete next[ALL_CELL_KEY];
          return next;
        });
      }
      return;
    }
    if (targetRow.unavailable || targetRow.entry.availability === 'requires_payment') {
      consume();
      return;
    }
    const targetAnchorKey = anchorKey(targetRow.anchor);
    const anchorEl =
      Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-unified-anchor]') ?? []).find(
        (node) => node.getAttribute('data-unified-anchor') === targetAnchorKey,
      ) ?? null;
    if (!anchorEl) {
      if (windowEnabled && mountedAnchorAttemptRef.current !== revealSelectedConfig) {
        mountedAnchorAttemptRef.current = revealSelectedConfig;
        setRevealPinAnchor(targetRow.anchor);
        const index = modelWindow.items.findIndex((item) => item.row && anchorKey(item.row.anchor) === targetAnchorKey);
        if (index >= 0) modelWindow.virtualizer.scrollToIndex(index, { align: 'center' });
        return;
      }
      consume();
      return;
    }
    consume();
    anchorEl.scrollIntoView?.({ block: 'nearest' });
    revealFlyout(targetRow.anchor, anchorEl, false, false);
  }, [
    configurationEnabled, deferCatalog, entries, hasModelGroupsView, hiddenEntries,
    interactionDisabled, isSelectedRow, modelWindow.items, modelWindow.virtualItems,
    modelWindow.virtualizer, onRevealSelectedConfigConsumed, query, railItems, remoteListPending,
    remoteSources, revealFlyout, revealPinAnchor, revealSelectedConfig, sections,
    selected.modelId, selected.providerId, waitingForWindow, windowEnabled,
  ]);

  const showsSourceRow =
    listRail.kind === 'all' ||
    listRail.kind === 'recent' ||
    listRail.kind === 'favorites' ||
    routeSub === ROUTE_ALL;

  const priceDisplayOf = useCallback(
    (
      entry: ModelDisplayEntry,
      config: UnifiedRowConfig | null,
    ): NonNullable<Parameters<typeof UnifiedModelRow>[0]['priceDisplay']> | null => {
      const price = priceOf(entry.providerId, config?.wireModelId ?? entry.modelId, config?.agent ?? null);
      const rowProvider = providers.find((item) => item.id === entry.providerId);
      const subscriptionRow =
        rowProvider?.access?.kind === 'subscription' &&
        (price === null ||
          price.kind !== 'priced' ||
          price.current.source === 'subscription-reference');
      if (subscriptionRow) return null;
      if (price?.kind === 'free') return { kind: 'free' };
      if (price?.kind !== 'priced') return null;
      const basis = price.original ?? price.current;
      const discountPct = price.discount !== undefined ? Math.round(price.discount * 100) : 0;
      return {
        kind: 'tier',
        tier: priceTierOf(basis.outputPerMtok, basis.currency),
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

  const quotaFor = (entry: ModelDisplayEntry, config: UnifiedRowConfig | null) => {
    if (!groupQuota || !canShowQuota(entry)) return undefined;
    const id = config?.wireModelId ?? entry.modelId;
    const group = groupQuota.models.get(id);
    return group && { group, otherPeriod: groupQuota.otherPeriod.get(id), currency: groupQuota.currency, consoleUsageUrl: groupQuota.consoleUsageUrl };
  };
  const aggregateSourceLabel = (providerId: string): string | undefined =>
    ownCatalog && providerId === 'xd' ? undefined : providerLabel(providerId);

  type RowNavigationProps = Pick<ComponentProps<typeof UnifiedModelRow>, 'tabIndex' | 'position'>;
  const renderDeviceFavoriteRow = (row: BuiltInUnifiedListRow, sizer: boolean, navigation?: RowNavigationProps): ReactNode => {
    const rowDeviceId = row.agentDeviceId!;
    const favorite = row.favorite!;
    const group = remoteSources?.groups.find((candidate) => candidate.deviceId === rowDeviceId);
    const rowProviders = group?.providers ?? NO_PROVIDERS;
    const provider = rowProviders.find((candidate) => candidate.id === row.entry.providerId);
    const label = remoteSources?.labelOf(rowDeviceId, row.entry.providerId) ?? row.entry.providerId;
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
        sourceNotice={rowBlockedReason(row) ?? remoteSources?.homeUnavailableReasonOf?.(rowDeviceId, row.entry.providerId)}
        modelNotice={rowNoticeOf?.(row.entry, config, rowDeviceId)}
        selected={false}
        active={false}
        isFavoriteRow
        justFavorited={false}
        configurationEnabled={configurationEnabled}
        customizable={false}
        interactionDisabled={sizer || interactionDisabled || actionPending || !!row.unavailable || !!rowBlockedReason(row)}
        {...lockedRowProps(row, !sizer)}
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

  const widthSizerActive =
    !deferCatalog && (sizeFromCatalog || narrowRows || windowed || listRail.kind !== 'all' || query.trim() !== '');
  const widthSizerSections = useMemo(
    () =>
      widthSizerActive
        ? buildUnifiedListSections({
            entries: resolvableEntries,
            boundPluginEntries,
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
    [widthSizerActive, resolvableEntries, boundPluginEntries, resolveStoredProviderAlias, favorites, recentModels, resolveDeviceFavorite, resolvePluginFavorite, effectiveEngineOf, providerOrder, listHiddenProviderIds],
  );
  const widthSizerRef = useRef<HTMLDivElement>(null);
  const [sizingFont, setSizingFont] = useState(() => {
    if (!widthSizerActive || typeof document === 'undefined') return null;
    const family = getComputedStyle(document.body).fontFamily || 'sans-serif';
    return { family, measure: createWidthMeasure(family) };
  });
  const widthMeasure = sizingFont?.measure;
  useLayoutEffect(() => {
    const probe = widthSizerRef.current;
    if (!probe) return;
    const update = (fontsChanged = false) => {
      const next = getComputedStyle(probe).fontFamily || 'sans-serif';
      setSizingFont(current => current?.family === next && !fontsChanged
        ? current
        : { family: next, measure: createWidthMeasure(next) });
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
        const config = row.boundPluginOnly ? null : row.agentDeviceId && row.favorite
          ? resolveFavoriteRowConfig({ entry: row.entry, item: row.favorite })
          : configOf(row.entry, row.favorite ?? row.recent, RAIL_ALL);
        const price = row.agentDeviceId ? null : priceDisplayOf(entry, config);
        const name = widthMeasure(localizedModelName(entry.displayName, t), 14, 500);
        const effort = configurationEnabled === true && config?.effort ? 4 + widthMeasure(effortLabelOf(config.agent, config.effort), 12, 400) : 0;
        const fast = configurationEnabled === true && config?.fast ? 15 : 0;
        const star = selectionPolicy === 'personalized' ? 28 : 0;
        const customize = configurationEnabled && !row.agentDeviceId && !row.recent ? 28 : 0;
        const badge = price?.kind === 'free'
          ? 24 + widthMeasure(t('newChat.modelSelector.pricing.free'), 10, 500)
          : price?.tier
            ? 8 + widthMeasure((price.symbol ?? '$').repeat(price.tier), 11, 600) + 0.5 * price.tier
              + (price.discountPct !== undefined ? 20 + widthMeasure(`↓${price.discountPct}%`, 10, 500) : 0)
            : 0;
        const payment = entry.availability === 'requires_payment' && !entry.upstreamAccess
          ? (paymentRequiredLabel ? 38 + widthMeasure(paymentRequiredLabel, 10, 400) : 0)
            + (paymentRequiredUnlockLabel ? 8 + widthMeasure(paymentRequiredUnlockLabel, 11, 500) : 0)
          : 0;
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
    ownCatalog, providerHeading, t]);

  const renderSectionLabel = (section: (typeof sections)[number]) => {
    const label = sectionLabel(section);
    const quotaProvider = quotaProviderOf(section);
    const quotaSourceName = quotaProvider && section.group?.type !== 'provider'
      ? providerHeading(quotaProvider)
      : undefined;
    const access = groupAccess(section);
    return (
      <>
        <div
          data-group-label={label}
          {...(section.group?.type === 'provider'
            ? { 'data-group-provider': section.group.providerId }
            : {})}
          className="flex flex-wrap items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]"
        >
          <span className="truncate">{label}</span>
          {quotaProvider && <ModelPoolQuotaSummary providerId={quotaProvider} {...(quotaSourceName ? { sourceName: quotaSourceName } : {})} />}
        </div>
        {access && section.group && <div className="px-2.5 pb-1">
          <UpstreamApplicationGuide access={access} provider={providerLabel(section.group.providerId)} disabled={interactionDisabled || actionPending} />
        </div>}
      </>
    );
  };
  const rememberPlugin = selectionPolicy === 'personalized' && !preferenceStore && !deviceId && configurationEnabled === true;
  const hostRoutedPluginOptions = (
    entry: UnifiedModelEntry | BoundPluginDisplayEntry, config: UnifiedRowConfig | null, copy?: ModelConfigCopy,
  ) => {
    if (!pluginEngines) return [];
    const provider = providers.find(item => item.id === entry.providerId);
    if (!config && !provider?.connected) return [];
    const preferenceId = !rememberPlugin || copy ? undefined
      : entry.recommended === undefined ? entry.modelId : enginePreferenceModelIds(entry)[0];
    const preference = preferenceId ? getModelPluginPreference(entry.providerId, preferenceId) : undefined;
    const owner = getModelEnginePrefsOwner();
    const current = pluginEngines.active;
    const options = matchingHostRoutedPluginHarnesses(pluginEngines.engines, entry, deviceId, provider).map(engine => {
      const routedProviderId = pluginEngineHostRoutedProviderId(engine.key, entry.providerId);
      const routedModelId = resolveHostRoutedPluginHarnessModelId(
        engine, entry, config?.agent, config?.wireModelId ?? entry.modelId,
      );
      const active = (!copy || !config) && current?.providerId === routedProviderId && current.modelId === routedModelId &&
        (current.deviceId ?? null) === (engine.deviceId ?? null);
      const saved = preference?.pluginKey === engine.key;
      const requested = copy?.effort ?? (saved ? preference.effort : config?.effort);
      const activeEffort = active ? current?.effort : undefined;
      const bound = boundByokPluginEffort(engine, provider, routedModelId, copy?.effort ?? activeEffort ?? requested);
      const { efforts, defaultEffort } = resolveHostRoutedPluginHarnessEfforts(engine, entry, config?.agent);
      const byokEffort = bound ?? (config ? {
        efforts, defaultEffort: defaultEffort || null,
        effort: efforts.find(value => value === requested) ?? (defaultEffort || null),
      } : null);
      const choose = (effort: PluginEngineEffort | null, effortOnly = false) => runExternal(async () => {
        if (effortOnly && !active && preferenceId && saved) {
          if (owner !== getModelEnginePrefsOwner()) return false;
          setModelPluginPreference(entry.providerId, preferenceId, engine.key, effort);
          return true;
        }
        const apply = effortOnly
          ? (active
              ? (pluginEngines.onSelectEffort ?? pluginEngines.onSelectConfigure ?? pluginEngines.onSelect)
              : (pluginEngines.onSelectConfigure ?? pluginEngines.onSelect))
          : pluginEngines.onSelect;
        const result = await apply({
          providerId: routedProviderId,
          modelId: routedModelId,
          permissionMode: engine.defaultPermissionMode,
          ...(effort ? { effort } : {}),
          ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
        });
        if (result !== false && preferenceId && owner === getModelEnginePrefsOwner()) {
          setModelPluginPreference(entry.providerId, preferenceId, engine.key, effort);
        }
        if (result !== false && !effortOnly) onPluginEnginePicked?.();
        return result;
      });
      return {
        engine,
        providerId: routedProviderId,
        modelId: routedModelId,
        saved,
        live: active,
        active,
        ...(byokEffort ? { byokEffort, onSelectEffort: (effort: PluginEngineEffort) => choose(effort, true) } : {}),
        onSelect: (effortOverride?: PluginEngineEffort | null) => {
          void choose(effortOverride !== undefined
            ? effortOverride
            : byokEffort ? byokEffort.effort : config?.effort && isPluginEngineEffort(config.effort) ? config.effort : null);
        },
      };
    });
    if (preference && !options.some(option => option.live)) {
      for (const option of options) option.active = option.saved;
    }
    return options;
  };
  const pluginRowChoice = (entry: UnifiedModelEntry, config: UnifiedRowConfig, copy: boolean) => {
    if (copy || effectiveRail.kind === 'engine' || !pluginEngines || selectionPolicy !== 'personalized') return;
    const saved = rememberPlugin && getModelPluginPreference(entry.providerId, enginePreferenceModelIds(entry)[0]!);
    const live = pluginEngines.active;
    if (!saved && (!live || !entryMatchesModelId(entry, live.modelId) ||
      pluginEngineHostProviderIdFromProviderId(live.providerId) !== entry.providerId)) return;
    const option = hostRoutedPluginOptions(entry, config).find(candidate => candidate.active);
    if (!option) return;
    const effort = option.byokEffort?.effort ?? null;
    const favorite = favorites.find(item => item.providerId === option.providerId &&
      item.modelId === option.modelId && (item.effort ?? null) === effort);
    return { option, effort, favorite };
  };
  const saveActiveHostRoutedFavorite = (
    entry: UnifiedModelEntry,
    config: UnifiedRowConfig | null,
    flashKey: string,
  ): boolean => {
    const activePluginHarness = hostRoutedPluginOptions(entry, config).find(option => option.active);
    if (activePluginHarness) {
      if (!pluginEngineFavoritesController || !isPluginEngineSelectable(activePluginHarness.engine)) return true;
      const routedProviderId = activePluginHarness.providerId
        ?? pluginEngineHostRoutedProviderId(activePluginHarness.engine.key, entry.providerId);
      const routedModelId = activePluginHarness.modelId
        ?? resolveHostRoutedPluginHarnessModelId(activePluginHarness.engine, entry, config?.agent, config?.wireModelId ?? entry.modelId);
      const favoriteTarget = { ...activePluginHarness.engine, providerId: routedProviderId };
      if (!pluginEngineFavoritesController.canFavorite(favoriteTarget, routedModelId)) return true;
      const effort = activePluginHarness.byokEffort?.effort
        ?? (config?.effort && isPluginEngineEffort(config.effort) ? config.effort : null);
      pluginEngineFavoritesController.addFavorite(favoriteTarget, routedModelId, effort, flashKey);
      return true;
    }
    const activePluginSelection = pluginEngines?.active;
    if (!activePluginSelection || deviceId || (activePluginSelection.deviceId ?? null) !== null) return false;
    if (pluginEngineHostProviderIdFromProviderId(activePluginSelection.providerId) !== entry.providerId) return false;
    const activeRoutedModelIds = new Set([
      ...entryModelIds(entry),
      ...entry.candidates.flatMap(agent => entryWireIds(entry, agent)),
    ]);
    return activeRoutedModelIds.has(activePluginSelection.modelId);
  };
  const boundPluginOptions = (row: Extract<UnifiedListRow, { boundPluginOnly: true }>, provider: ProviderView | undefined) => {
    if (!provider?.connected || !provider.byokPluginEngine || provider.hidden || provider.suspended ||
      (provider.byokPluginInstallState && provider.byokPluginInstallState !== 'installed')) return [];
    const model = provider.byokPluginModels?.find(candidate => candidate.id === row.entry.modelId);
    if (!model || model.defaultEnabled === false || model.upstreamAccess?.state === 'requires_application'
      || !isModelSelectableForNewRoute(model)) return [];
    const options = hostRoutedPluginOptions(row.entry, null, row.favorite);
    const favorite = row.favorite;
    return favorite
      ? options.filter(option => option.providerId === favorite.providerId && option.engine.availability.state === 'available')
      : options;
  };
  const renderBoundOption = (row: Extract<UnifiedListRow, { boundPluginOnly: true }>, measurementOnly: boolean, navigation?: RowNavigationProps, grouped = false) => {
    const provider = providers.find(item => item.id === row.entry.providerId);
    const options = boundPluginOptions(row, provider);
    const mainOption = options.find(option => option.active) ?? options[0];
    const unavailable = !measurementOnly && provider
      ? findUnavailableBoundByokEngine(pluginEngines?.engines ?? [], provider, row.entry.modelId)
      : undefined;
    const iconDataUrl = mainOption?.engine.iconDataUrl ?? unavailable?.iconDataUrl;
    const priceDisplay = priceDisplayOf(row.entry, null);
    const controller = pluginEngineFavoritesController;
    const favorite = row.favorite ?? (mainOption
      ? favorites.find(item => item.providerId === mainOption.providerId && item.modelId === row.entry.modelId)
      : undefined);
    const favoriteEffortValue = row.favorite?.effort;
    const favoriteEffort = favoriteEffortValue && isPluginEngineEffort(favoriteEffortValue)
      && mainOption?.byokEffort?.efforts.some(effort => effort === favoriteEffortValue)
      ? favoriteEffortValue
      : null;
    const effort = configurationEnabled === true ? (favoriteEffort ?? mainOption?.byokEffort?.effort ?? null) : null;
    const favoriteTarget = mainOption?.engine.availability.state === 'available'
      ? { ...mainOption.engine, providerId: mainOption.providerId }
      : null;
    const locked = row.entry.upstreamAccess?.state === 'requires_application';
    const selectionUnavailable = !!row.favorite && !mainOption;
    return (
      <UnifiedModelRow
        key={anchorKey(row.anchor)}
        {...navigation}
        entry={row.entry}
        anchor={row.anchor}
        config={null}
        groupQuota={quotaFor(row.entry, null)}
        {...lockedRowProps(row, !measurementOnly, grouped)}
        pluginMark={<>
          {measurementOnly ? <span className="h-3 w-3 shrink-0" /> : <PluginEngineIcon iconDataUrl={iconDataUrl} size={12} />}
          {effort && <span className="truncate">{pluginEngineEffortLabel(effort)}</span>}
        </>}
        narrow={narrowRows}
        measurementOnly={measurementOnly}
        selected={!measurementOnly && !locked && boundSelected(row)}
        active={sameAnchor(flyAnchor, row.anchor)}
        isFavoriteRow={!!favorite}
        justFavorited={false}
        interactionDisabled={measurementOnly || rowIsDisabled(row)}
        selectionUnavailable={selectionUnavailable}
        customizable={!selectionUnavailable}
        sourceNotice={selectionUnavailable ? t('newChat.pluginEngines.unavailable') : undefined}
        {...(favorite ? { onStar: () => removePluginEngineFavorite(favorite.uid) }
          : controller && favoriteTarget && controller.canFavorite(favoriteTarget, row.entry.modelId)
            ? { onStar: () => controller.addFavorite(favoriteTarget, row.entry.modelId, effort, anchorKey(row.anchor)) }
            : {})}
        effortLabelOf={effortLabelOf}
        providers={providers}
        {...(priceDisplay ? { priceDisplay } : {})}
        onReveal={(anchor, element, toggle) => revealFlyout(anchor, element, toggle, true)}
        onRevealForKeyboard={(anchor, element) => revealFlyoutForKeyboard(anchor, element, true)}
        onSelect={(element) => {
          if (options.length === 1 && mainOption?.engine.availability.state === 'available') mainOption.onSelect(favoriteEffort ?? undefined);
          else revealFlyout(row.anchor, element, false, true);
        }}
      />
    );
  };
  const renderOption = (row: UnifiedListRow, navigation?: RowNavigationProps, grouped = false) => {
    if (row.boundPluginOnly) return renderBoundOption(row, false, navigation, grouped);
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
            quickConfigOpen: quickMenu.isOpen(row.anchor),
            quickEffortScrub: {
              onEffortChange: (effort) => pluginEngineFavoritesController.updateFavoriteEffort(row.pluginEngine!, effort),
              onScrubStart: openQuickMenuForScrub,
              onScrubMove: quickMenu.updateScrubPos,
              onScrubEnd: endQuickMenuScrub,
            },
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
    const starredFavorite = row.favorite ?? matchingFavorite;
    const plugin = pluginRowChoice(row.entry, config, !!starredFavorite || recentRow);
    const pluginFavorite = plugin?.favorite;
    const pluginEffort = plugin?.effort && configurationEnabled === true ? pluginEngineEffortLabel(plugin.effort) : null;
    const pluginLabel = plugin && pluginEngineHarnessName(plugin.option.engine);
    return (
      <UnifiedModelRow
        key={key}
        narrow={narrowRows}
        {...(compactEffortLabelOf ? { compactEffortLabelOf } : {})}
        {...navigation}
        entry={row.entry}
        anchor={row.anchor}
        config={config}
        pluginLabel={pluginEffort ? [pluginLabel, pluginEffort].join(' · ') : pluginLabel}
        pluginMark={plugin && <>
          <PluginEngineIcon iconDataUrl={pluginEngineHarnessIconDataUrl(plugin.option.engine)} size={12} />
          <span className="truncate">{pluginLabel}</span>
        </>}
        sourceLabel={sourceRouteLabel?.(row.entry.providerId, config.wireModelId ?? row.entry.modelId)
          ?? (showsSourceRow ? aggregateSourceLabel(row.entry.providerId) : undefined)}
        sourceNotice={rowBlockedReason(row) ?? (remoteActiveDeviceId
          ? remoteSources?.homeUnavailableReasonOf?.(remoteActiveDeviceId, row.entry.providerId)
          : undefined)}
        modelNotice={rowNoticeOf?.(row.entry, config, deviceId ?? null)}
        selected={!row.entry.upstreamAccess && (plugin ? plugin.option.live : isSelectedRow(row.anchor, row.entry))}
        active={sameAnchor(flyAnchor, row.anchor)}
        isFavoriteRow={!!starredFavorite || !!pluginFavorite}
        justFavorited={justFavorited === key}
        {...(priceDisplay ? { priceDisplay } : {})}

        configurationEnabled={configurationEnabled}
        customizable={!!configurationEnabled && !recentRow}
        interactionDisabled={rowIsDisabled(row, config)}
        {...lockedRowProps(row, true, grouped)}
        groupQuota={quotaFor(row.entry, config)}
        effortLabelOf={effortLabelOf}
        providers={providers}
        onReveal={recentRow ? noop : revealFlyout}
        onRevealForKeyboard={recentRow ? noop : revealFlyoutForKeyboard}
        onSelect={() => plugin
          ? plugin.option.onSelect(plugin.option.live ? pluginEngines?.active?.effort ?? null : plugin.effort)
          : selectRow(row.anchor, config, starredFavorite, row.entry)}
        {...(configurationEnabled === true && !recentRow && !plugin ? {
          onQuickConfig: toggleQuickMenu,
          quickConfigOpen: quickMenu.isOpen(row.anchor),
          quickEffortScrub: {
            onEffortChange: (effort) => applyEffort(row.anchor, row.entry, config, effort),
            onScrubStart: openQuickMenuForScrub,
            onScrubMove: quickMenu.updateScrubPos,
            onScrubEnd: endQuickMenuScrub,
          },
        } : {})}
        onStar={
          selectionPolicy === 'personalized'
            ? pluginFavorite ? () => removePluginEngineFavorite(pluginFavorite.uid) : recentRow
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
                    : saveActiveHostRoutedFavorite(row.entry, config, key) || addFavorite(row.anchor, config)
            : undefined
        }
      />
    );
  };

  const renderSection = (section: (typeof sections)[number], previous?: (typeof sections)[number]) => {
    const grouped = !!(focusedProviderAccess || groupAccess(section));
    return (
      <div key={section.key} role="group" aria-label={sectionLabel(section)}>
        {section.hidden && !previous?.hidden ? hiddenDisclosure : null}
        {renderSectionLabel(section)}
        {section.rows.map((row) => renderOption(row, undefined, grouped))}
      </div>
    );
  };
  const visibleGroups = new Map<number, typeof modelWindow.virtualItems>();
  for (const measurement of modelWindow.virtualItems) {
    const index = modelWindow.items[measurement.index]!.sectionIndex;
    const group = visibleGroups.get(index);
    if (group) group.push(measurement);
    else visibleGroups.set(index, [measurement]);
  }

  const boundPluginUnavailable = (provider: ProviderView, modelId: string) => {
    const unavailable = findUnavailableBoundByokEngine(pluginEngines?.engines ?? [], provider, modelId);
    if (unavailable) return <BoundByokUnavailableEngineRow engine={unavailable} />;
    return (
      <div className="flex items-center justify-between gap-2 px-2 py-1 text-12 text-[var(--text-secondary)]">
        <span className="min-w-0">
          {provider.byokPluginEngine?.name || t('newChat.pluginEngines.genericName')} · {t(boundByokUnavailableKey(provider))}
        </span>
        {!provider.byokPluginBindingInvalid && provider.byokPluginInstallState !== 'installing' && provider.byokPluginInstallState !== 'installed' && (
          <Button size="sm" variant="secondary" disabled={interactionDisabled || actionPending}
            onClick={() => void runExternal(async () => {
              const status = await window.electronAPI.modelAccess.retryByok(provider.byokPluginEngine?.pluginId);
              if (status.bindingRetry !== 'unconfirmed') return true;
              toast.warning(t('newChat.pluginEngines.byokBindingUnconfirmed'));
              return false;
            })}>
            {t(provider.byokPluginInstallState === 'confirmation-required' ? 'newChat.pluginEngines.byokReviewInstall' : 'newChat.pluginEngines.byokRetryInstall')}
          </Button>
        )}
      </div>
    );
  };
  const listPrefix = (
    <>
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
      {sessionEngineFilter?.pendingTarget && (
        <div
          role="note"
          data-cross-engine-warning
          title={t('newChat.modelSelector.unified.crossEngineWarning')}
          className={cn(
            'flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]',
            'w-0 min-w-full',
          )}
        >
          <TriangleAlert size={12} className="shrink-0" />
          <span className="min-w-0 break-words">
            {t('newChat.modelSelector.unified.crossEngineWarning')}
          </span>
        </div>
      )}
      {warningNotice && (
        <div
          role="note"
          data-model-window-warning
          className={cn(
            'flex items-start gap-1.5 px-2.5 pb-1 pt-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]',
            'w-0 min-w-full',
          )}
        >
          <TriangleAlert size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{warningNotice}</span>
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
              configurationEnabled={configurationEnabled === true}
              interactionDisabled={interactionDisabled || actionPending}
              panelElement={panelElement}
              {...(overlayClassName !== undefined ? { overlayClassName } : {})}
            />
          ) : null}
        </>
      )}
      {favoritesPinned && listRail.kind === 'favorites' && !query.trim() ? favoritesPinned : null}
      {!remoteListPending && remoteRail !== null ? remoteBlockedNotice ?? remoteSources?.status : null}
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
              configurationEnabled={configurationEnabled === true}
              interactionDisabled={interactionDisabled || actionPending}
              panelElement={panelElement}
              {...(overlayClassName !== undefined ? { overlayClassName } : {})}
            />
          ) : null}
        </>
      ) : null}
    </>
  );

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
        {...(sourceBlockedReason ? {
          blockedNoteOf: (item: UnifiedRailItem) => item.kind === 'remote-provider'
            ? sourceBlockedReason(item.deviceId, item.providerId)
            : item.kind === 'provider' ? sourceBlockedReason(null, item.providerId) : undefined,
        } : {})}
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
        {onQueryChange ? (
          <div data-model-search-row className="morph-panel-list-scroll w-0 min-w-full shrink-0 overflow-hidden p-2 pb-1.5 [scrollbar-gutter:stable]">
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
          ref={scrollRef}
          data-model-list-scroll
          className={cn(
            'relative',
            'morph-panel-list-scroll flex min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain px-2 pb-3 [scrollbar-gutter:stable]',
            !onQueryChange && 'pt-2',
            sizeFromCatalog && widthCandidates?.row && 'w-0 min-w-full',
            'overflow-x-hidden',
            'min-h-0',
            windowEnabled && '[overflow-anchor:none]',
          )}
          onWheel={(event) => {
            stopWheelPropagation(event);
            needsEnsureVisibleRef.current = false;
          }}
          onPointerDown={() => { needsEnsureVisibleRef.current = false; }}
        >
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
            <div ref={modelWindow.prefixRef} className="shrink-0">
              {focusedProviderAccess && listRail.kind === 'provider' && (
                <div className="px-2.5 pb-1">
                  <UpstreamApplicationGuide access={focusedProviderAccess} provider={providerLabel(listRail.providerId)} disabled={interactionDisabled || actionPending} />
                </div>
              )}
              {deferCatalog ? null : listPrefix}
            </div>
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
                configurationEnabled={configurationEnabled === true}
                interactionDisabled={interactionDisabled || actionPending}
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
                  configurationEnabled={configurationEnabled === true}
                  interactionDisabled={interactionDisabled || actionPending}
                  panelElement={panelElement}
                  {...(overlayClassName !== undefined ? { overlayClassName } : {})}
                />
              ) : (
                renderPluginEngine?.(effectiveRail.providerId, effectiveRail.deviceId) ?? null
              )}
            </>
          ) : remoteListPending ? (
            remoteBlockedNotice ?? remoteSources?.failure ?? (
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
                  configurationEnabled={configurationEnabled === true}
                  interactionDisabled={interactionDisabled || actionPending}
                  panelElement={panelElement}
                  {...(overlayClassName !== undefined ? { overlayClassName } : {})}
                />
              ) : null}
              {catalogNotice}
            </>
          ) : !hasRows && hiddenRowCount === 0 && !(routeSub === ROUTE_ALL && (hasUserRoutes || mergedPluginEngines.length > 0)) && !(listRail.kind === 'all' && (pinnedTopHasRows || hasVisiblePluginEngineMatch))
            && !(favoritesPinnedHasRows && listRail.kind === 'favorites' && !query.trim()) ? (
            emptyCatalogNotice ?? (
              <div className="w-0 min-w-full px-3 py-6 text-center text-13 text-[var(--text-tertiary)]">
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
                  const grouped = !!(focusedProviderAccess || groupAccess(section));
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
                            }, grouped) : <>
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
                  if (row.boundPluginOnly) return renderBoundOption(row, true);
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
                      sourceLabel={sourceRouteLabel?.(row.entry.providerId, config.wireModelId ?? row.entry.modelId) ?? aggregateSourceLabel(row.entry.providerId)}
                      selected={false}
                      active={false}
                      isFavoriteRow={!!row.favorite}
                      justFavorited={false}
                      {...(priceDisplay ? { priceDisplay } : {})}

                      configurationEnabled={configurationEnabled}
                      customizable={!!configurationEnabled && !row.recent}
                      interactionDisabled
                      {...lockedRowProps(row, false)}
                      groupQuota={quotaFor(row.entry, config)}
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

      {flyTarget && !flyTargetLocked && flyAnchorEl && (configurationEnabled || flyTarget.boundPluginOnly) && (
        <UnifiedFlyoutHost
          anchorEl={flyAnchorEl}
          panelElement={panelElement}
          flyoutRef={flyoutRef}
          repositionKey={sections}
          {...(overlayClassName !== undefined ? { className: overlayClassName } : {})}
          onDismiss={closeFlyout}
        >
          {(() => {
            const target = flyTarget;
            if (target.boundPluginOnly) {
              const provider = providers.find(item => item.id === target.entry.providerId);
              const options = boundPluginOptions(target, provider);
              return (
                <ModelConfigFlyout
                  entry={target.entry}
                  deviceId={deviceId}
                  config={null}
                  state="recommended"
                  sourceLabel={providerLabel(target.entry.providerId)}
                  price={priceOf(target.entry.providerId, target.entry.modelId, null)}
                  effortLabelOf={effortLabelOf}
                  disabled={interactionDisabled || actionPending}
                  harnessOnly
                  pluginHarnesses={options}
                  boundPluginUnavailable={provider && !options.length
                    ? boundPluginUnavailable(provider, target.entry.modelId) : undefined}
                  onEngineChange={noop}
                  onEffortChange={noop}
                  onFastChange={noop}
                  onResetToRecommended={noop}
                  onAddFavorite={noop}
                  onRemoveFavorite={noop}
                />
              );
            }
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
                  fastMode={pluginTarget.fastMode}
                  onSpeedChange={(fastMode) =>
                    pluginEngineFavoritesController?.updateFavoriteSpeed?.(pluginTarget, fastMode) ?? false
                  }
                  onRemoveFavorite={() =>
                    pluginEngineFavoritesController?.removeFavorite(pluginTarget.favorite.uid)
                  }
                />
              );
            }
            const config = withOptimisticConfig(
              target.anchor,
               configOf(target.entry, target.favorite ?? target.recent, effectiveRail),
              optimisticConfig,
            );
            const plugin = pluginRowChoice(target.entry, config, !!target.favorite || !!target.recent);
            const state: ModelConfigFlyoutState = target.favorite || plugin?.favorite
              ? 'favorite'
              : plugin || config.customized
                ? 'customized'
                : 'recommended';
            const pluginHarnesses = hostRoutedPluginOptions(target.entry, config, target.favorite ?? target.recent);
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
                boundPluginUnavailable={!deviceId && pluginEngines ? (() => {
                  const provider = providers.find(item => item.id === target.entry.providerId);
                  if (!provider?.byokPluginEngine || !provider.byokPluginModels?.some(model => model.id === target.entry.modelId)) return undefined;
                  return matchingHostRoutedPluginHarnesses(pluginEngines.engines, target.entry, deviceId, provider)
                    .some(engine => engine.boundByokModels !== undefined) && provider.byokPluginInstallState !== 'confirmation-required'
                    ? undefined : boundPluginUnavailable(provider, target.entry.modelId);
                })() : undefined}
                pluginHarnesses={pluginHarnesses}
                onEngineChange={(engine) => {
                  if (harnessOnly) {
                    const next = resolveUnifiedRowConfig({ entry: target.entry, forceEngine: engine });
                    if (next.engine !== engine || rowIsDisabled(target, next)) return;
                    void selectRow(target.anchor, next, undefined, target.entry);
                    return;
                  }
                  if (effectiveRail.kind === 'engine') return;
                  if (plugin?.option.live && rememberPlugin) {
                    const next = resolveUnifiedRowConfig({ entry: target.entry, forceEngine: engine });
                    if (next.engine !== engine || rowIsDisabled(target, next)) return;
                    const owner = getModelEnginePrefsOwner();
                    const key = enginePreferenceModelIds(target.entry)[0]!;
                    void Promise.resolve(selectRow(target.anchor, next, undefined, target.entry)).then(applied => {
                      if (applied !== false && owner === getModelEnginePrefsOwner()) {
                        setModelEngineOverride(target.entry.providerId, key, engine);
                      }
                    });
                    return;
                  }
                  applyEngine(target.anchor, target.entry, config, engine);
                }}
                onEffortChange={(effort) =>
                  applyEffort(target.anchor, target.entry, config, effort)
                }
                onFastChange={(enabled) => applyFast(target.anchor, target.entry, config, enabled)}
                thinking={target.favorite || target.recent ? undefined : {
                  enabled: isLiveRow(target.entry, config) ? thinkingEnabled
                    : modelMemory?.getThinking?.(config.agent, target.entry.providerId,
                        config.wireModelId ?? target.entry.modelId) ?? true,
                  disabled: isLiveRow(target.entry, config) ? !onThinkingChangeLive : !modelMemory?.setThinking,
                  onChange: enabled => {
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
                onAddFavorite={() => {
                  if (saveActiveHostRoutedFavorite(target.entry, config, anchorKey(target.anchor))) return;
                  addFavorite(target.anchor, config);
                }}
                onRemoveFavorite={() => plugin?.favorite ? removePluginEngineFavorite(plugin.favorite.uid) : removeFavorite(target.anchor, target.entry)}
              />
            );
          })()}
        </UnifiedFlyoutHost>
      )}
    </div>
  );
  const quickFooter = quickConfig ? <UnifiedQuickConfigFooter leading={quickConfig.leading} /> : null;
  const quickMenuPopover = quickMenu.active && quickMenuTarget && !quickMenuTargetLocked && !quickMenuTarget.boundPluginOnly && !quickMenuTarget.agentDeviceId
    ? (() => {
        const activeQuickMenu = quickMenu.active;
        const target = quickMenuTarget;
        const close = () => quickMenu.closeIf(activeQuickMenu.key);
        if (target.pluginEngine) {
          const pluginTarget = target.pluginEngine;
          return (
            <EffortQuickMenuPopover
              anchor={activeQuickMenu.element}
              label={`${pluginEngineModelLabel(pluginTarget.row)} ${t('newChat.modelSelector.options')}`}
              className={overlayClassName}
              scrubbing={activeQuickMenu.scrubbing}
              scrubbingRef={quickMenu.scrubbingRef}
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
                speed={pluginEngineQuickSpeed(pluginTarget.row, pluginTarget.fastMode, (fastMode) =>
                  pluginEngineFavoritesController?.updateFavoriteSpeed?.(pluginTarget, fastMode) ?? false)}
                disabled={interactionDisabled || actionPending}
                externalDragChannel={quickMenu.dragChannel}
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
            anchor={activeQuickMenu.element}
            label={`${localizedModelName(target.entry.displayName, t)} ${t('newChat.modelSelector.options')}`}
            className={overlayClassName}
            scrubbing={activeQuickMenu.scrubbing}
            scrubbingRef={quickMenu.scrubbingRef}
            onClose={close}
          >
            <EffortQuickMenu
              efforts={thinkingToggle ? [] : config.efforts}
              effort={config.effort}
              recommended={config.capability?.defaultEffort ?? null}
              labelOf={(effort) => effortLabelOf(config.agent, effort)}
              descriptionOf={
                hasCodexSubagentEffortDistinction(config.agent, config.efforts)
                  ? (effort) => codexEffortDescription(t, config.agent, config.efforts, effort)
                  : undefined
              }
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
              externalDragChannel={quickMenu.dragChannel}
            />
          </EffortQuickMenuPopover>
        );
      })()
    : null;
  return (
    <ModelSourceUsageProvider
      providers={providers}
      scope={providerUsage}
      favoriteBalanceSources={favoriteBalanceSources}
      {...(providerGroupUsage
        ? {
            groupUsageOf: (providerId: string) =>
              providerGroupUsage(remoteSources?.active?.deviceId ?? null, providerId),
          }
        : {})}
    >
      <PluginAccountPreviewProvider targets={pluginAccountTargets}>
        {panelContent}
        {quickFooter}
        {quickMenuPopover}
      </PluginAccountPreviewProvider>
    </ModelSourceUsageProvider>
  );
}
