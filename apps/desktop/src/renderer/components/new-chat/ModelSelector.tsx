import { getGroupedUpstreamAccess, upstreamApplicationForModel, UpstreamApplicationGuide, useUpstreamApplicationDialog } from './UpstreamApplicationGuide';
import { ModelIconMark } from './ModelIconMark';
export { ModelIconMark, ProviderMark } from './ModelIconMark';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { isAntigravityEngine, pluginEngineHarnessIconDataUrl, pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { compactModelDisplayName, listedSourceFolds, type CatalogModel } from '@cindy/model-providers';
import { deviceDisplayName } from '@/lib/deviceName';
import { ProviderShareQuotaViewingContext, useProviderShareQuotaViewing } from '@/features/provider-share/useProviderShareWeeklyQuota';
import { SpeedIcon } from './SpeedIcon';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SearchInput } from '@/components/ui/search-input';
import { DisplayPricingDetails } from '@/components/DisplayPricingDetails';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { localizedModelDescription } from '@/lib/modelDescriptions';
import { localizedModelName, matchesModelName, workerCatalogDisplayName } from '@/lib/modelDisplayNames';
import {
  getModelDisplayNameCacheGeneration,
  readCachedModelDisplayName,
  recordModelDisplayName,
} from '@/state/modelDisplayNameCache';
import {
  useCallback,
  useState,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import {
  autoUpdate,
  flip,
  limitShift,
  offset,
  shift,
  size,
  useFloating,
} from '@floating-ui/react-dom';
import { DismissableLayer } from '@radix-ui/react-dismissable-layer';
import { useFocusGuards } from '@radix-ui/react-focus-guards';
import { FocusScope } from '@radix-ui/react-focus-scope';
import {
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  Unplug,
  WifiOff,
  Zap,
  Lock,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { flashScrollbar } from '@/lib/scrollbarAutoHide';
import { toast } from '@/lib/toast';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip, TooltipShortcutKbd } from '@/components/ui/tooltip';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { MorphPopover } from '@/components/ui/morph-popover';
import { ComposerEffortTrigger, type ComposerEffortShortcut } from './ComposerEffortTrigger';
import { codexEffortDescription, hasCodexSubagentEffortDistinction } from './EffortQuickMenu';
import { Select } from '@/components/ui/select';
import { currentFocusedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  menuSkipAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { agentOptionOf } from './agentOptions';
import type { SelectableVendor } from '@/lib/agentVendors';
import { FastModeToggle } from './FastModeToggle';
import {
  UnifiedModelPanel,
  type UnifiedModelPanelProps,
  type UnifiedSelectedRow,
} from './UnifiedModelPanel';
import { matchPluginModels, PluginModelIcon, PluginModelsSection, type PluginModelsPickerProps } from './PluginModelsSection';
import { useFavoritePluginModelCount } from '@/features/cc-agent/pluginModelFavorites';
import {
  expandMergedSources,
  MODEL_GROUPS_DEFAULTS,
  modelGroupCandidateEffort,
  modelGroupRouteEffort,
  modelGroupUniformEffort,
  resolveModelGroupCandidateEffort,
  sanitizeModelGroupRouteEffort,
  type ModelGroupAgentKind,
} from '../../../shared/modelGroups';
import { attachedSourceRouteForPluginEngine, isSourceRouteProviderId, sourceRouteCatalogName, sourceRouteSourceCount } from '@/features/model-groups/sourceRouteProviders';
import { SourceRouteModelMark } from './ModelIconMark';
import { MixedBalanceProvider } from './MixedBalance';
import {
  applyDraftRouteTaskEffort,
  applyDraftSourceRouteAttach,
  buildPanelModelGroups,
  resolveModelSelectorDeviceGroups,
  resolveModelSelectorRoutingMode,
  resolveModelSelectorTriggerRouting,
  useModelSelectorSmartRouting,
} from './modelSelectorSmartRouting';
import { refreshModelGroups } from '@/features/model-groups/modelGroupsClient';
import { buildModelGroupPickerRows, matchModelGroupRows, MODEL_GROUP_EFFORTS, ModelGroupIcon, ModelGroupsPickerSection, useFavoriteModelGroupCount, useModelGroupPickerRows, type ModelGroupQuickEffortConfig, type ModelGroupsPickerProps } from './ModelGroupsPickerSection';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import {
  isHostModelXaiSubscription,
  isPluginEngineEffort,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  supportsPluginEngineHostProvider,
} from '../../../shared/pluginEngines';
import {
  pluginEngineQuickSpeed,
  PluginEngineSessionPanel,
  usePluginEngineChoiceLabel,
  usePluginEngineEffortLabel,
  usePluginEngineSpeedLabel,
  type PluginEnginePendingSelection,
  type PluginEngineSessionPickerProps,
  type PluginEnginesPickerProps,
} from './PluginEnginesSection';
import {
  pluginEngineModelRows,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  findPluginEngineForDisplay,
  pluginEngineModelName,
  boundByokPluginEffort,
  pluginEngineSpeedField,
  resolvePluginEngineEffort,
  resolvePluginEngineFastMode,
  type PluginEngineChoice,
} from '@/lib/pluginEngineSelection';
import { parsePluginEngineProviderId } from '../../../shared/pluginEngineProviderId';
import type { PluginEngineEffort } from '../../../shared/pluginEngines';
import { stopWheelPropagation } from '@/lib/stopWheelPropagation';
import type { ProviderGroupUsageOf, ProviderUsageScope } from './useProviderWeeklyQuota';
import { ThinkingToggle } from './ThinkingToggle';
import { useModelDiscoveryPending } from './useModelDiscoveryPending';
import { VendorSegmentedSwitcher } from './VendorSegmentedSwitcher';
import {
  evictDeviceCapabilities,
  prefetchDeviceCapabilities,
  useAgentCapabilities,
  type AgentKind,
} from '@/hooks/useAgentCapabilities';
import { useApiKey } from '@/hooks/useApiKey';
import { useConnectedSource } from '@/hooks/useConnectedSource';
import { hostRemoteTargetKindOfAgentDevice, useHostClientTargets } from '@/hooks/useHostClientTargets';
import { useGatewayModelPricing, useReferenceModelPricing } from '@/hooks/useModelPricing';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { retryProviderShareCatalog } from '@/lib/remoteCatalogSnapshot';
import { clearRoutedCatalogNegativeCache } from '@/lib/routedCatalogAvailability';
import { useModelAccessStatus } from '@/hooks/useModelAccessStatus';
import { requestPluginEnginesRefresh, retainActivePluginEnginePicker } from '@/hooks/usePluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { withSubscriptionDisplayModels } from '@/lib/localCatalogSnapshot';
import { LocalModelCatalogNotice } from './LocalModelCatalogNotice';
import { PROVIDER_TITLE_KEY, providerDisplayName as sharedProviderDisplayName } from '@/lib/providerDisplayName';
import {
  evictDeviceProviders,
  prefetchDeviceProviders,
  useDeviceProviders,
} from '@/hooks/useDeviceProviders';
import { requestRemoteDeviceProviderModelsAutoRefresh } from '@/lib/remoteProviderModelAutoRefresh';
import { isCatalogAuthorizationPending, isCatalogQueueBusy, isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';
import { useDevicesProviders } from '@/hooks/useDevicesProviders';
import { modelCatalogKey, parseModelCatalogKey, type ControlledModelFavoriteSource } from '../../../shared/controlledModelCatalog';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { buildUnifiedRail, remoteAgentProviders, type UnifiedRowConfig } from './unifiedModelSelection';
import { buildUnavailableViaSources } from './providerUseSelector';
import {
  readDeviceLinkDeviceList,
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListAuthoritative,
} from '@/features/device-link/useDeviceLinkDeviceList';
import { useProviderUseView } from '@/hooks/useProviderUseView';
import { remoteModelVersionMismatch } from '@cindy/maker-shared/agent-input-projection';
import {
  collectRemoteProviderGroups,
  providerGroupMemberOfRoute,
  remoteProviderEntryKey,
  type RemoteProviderGroupEntry,
} from '@/lib/remoteProviderGroups';
import { providerGroupDeviceCount, type ProviderGroupConfig } from '../../../shared/providerGroup';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { isProviderAccessDeniedError, isScopedPeer, providerSharePickerState, readProviderShareGroupSize } from '@cindy/device-link';
import { SharedProviderGroupStatus } from '@/features/provider-share/SharedProviderGroupStatus';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { providerShareAgentDeviceId } from '@/features/provider-share/providerShareFormat';
import { modelPriceDiscountLabelValues, modelPriceDetailRows } from '@/lib/modelPriceFormat';
import { resolveModelPricePresentation } from '@/lib/modelPricePresentation';
import {
  filterChatBridgedCodexProviders,
  isLocalOnlyProviderForAgent,
  isDeviceModelVisible,
  resolveVisibleModelAgentKind,
  selectVisibleModels,
} from '@/lib/providerModels';
import type { Effort } from '@/lib/userPreferences.types';
import type { SessionRuntimeProfileProjection } from '@/lib/ccAgent.types';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import {
  CHATGPT_MODEL_PREFIX,
  XAI_MODEL_PREFIX,
  isSubscriptionDirectModel,
} from '../../../shared/subscriptionModels';
import { extractIpcError } from '@/utils/ipcError';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import { seedDefaultFavorite } from '@/state/modelFavorites';
import { useProviderModelMemoryVersion } from '@/state/providerModelMemory';
import { useDeviceLinkModelMirrorVersion } from '@/state/deviceLinkModelMirror';
import { useAgentDeviceModelMemoryVersion } from '@/state/agentDeviceModelMemory';
import {
  connectedProvidersForAgent,
  chatEligibleSourcesForModel,
  actualSourceIdForModel,
  effectiveSourceIdForModel,
  displayNameOfStoredModelId,
  findCatalogModel,
  nativeDefaultSourceId,
  getModel,
  isCustomRoutedProvider,
  isCodexGatewayWireModel,
  movedCindyAutoSourceId,
  modelProtocolComparison,
  modelSupportsFastMode,
  providerOffersModel,
  providerWireProtocolForApi,
  resolveCodexCompatibilityWireProtocol,
  sourcesForModel,
  unifiedModelEntries,
  visibleModelUnion,
  withEffectiveModelContextWindows,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';
import { compactEnglishEffortLabel } from '@cindy/maker-shared/agent-capabilities';
import type { ModelAccessAccountTier } from '../../../shared/modelAccess';
import { applyProviderOrder } from '../../../shared/providerOrder';
import type { ModelPricingCatalog } from '../../../shared/regionalMoney';
import { buildProviderSections, isSelectedSourceDisconnected, withFollowedAccountSource } from './sourceSwitch';
import type { ModelPickerPreferenceStore } from './modelPickerPreferences';
import { mergeSshCodexCatalog, sshCodexReadinessErrorKeys, type SshCodexCatalog } from '@/lib/sshCodexCatalog';

import './ModelSelector.css';

const MAX_PREFETCH_REMOTE_CATALOGS = 8;
const REMOTE_CATALOG_WARM_RETRY_MS = 15_000;
const failedRemoteCatalogWarmAt = new WeakMap<DataOwnerGeneration, Map<string, number>>();
const warmingRemoteCatalogKeys = new WeakMap<DataOwnerGeneration, Set<string>>();

function shareProviderIdOfDevice(
  device: { deviceId: string; favoriteSource?: { providerId: string } },
  receivedShares?: readonly { shareId: string; providerId: string }[],
): string {
  if (!isProviderShareAgentDeviceId(device.deviceId)) return '';
  return device.favoriteSource?.providerId
    || receivedShares?.find((share) => providerShareAgentDeviceId(share.shareId) === device.deviceId)?.providerId
    || '';
}

function isPluginEngineShareDevice(
  device: { deviceId: string; favoriteSource?: { providerId: string } },
  receivedShares?: readonly { shareId: string; providerId: string }[],
  pluginEngines?: readonly { deviceId?: string }[],
): boolean {
  if (!isProviderShareAgentDeviceId(device.deviceId)) return false;
  const providerId = shareProviderIdOfDevice(device, receivedShares);
  if (providerId !== '') return pluginEngineKeyFromProviderId(providerId) !== null;
  return !!pluginEngines?.some((engine) => engine.deviceId === device.deviceId);
}

function orderedRemoteCatalogKeys(
  devices: readonly { deviceId: string; favoriteSource?: { providerId: string } }[] | undefined,
  catalogHostDeviceId?: string,
  pluginEngines?: readonly { deviceId?: string }[],
): string[] {
  if (!devices?.length) return [];
  const shares: string[] = [];
  const others: string[] = [];
  for (const device of devices) {
    if (isPluginEngineShareDevice(device, undefined, pluginEngines)) continue;
    const key = modelCatalogKey(device.deviceId, catalogHostDeviceId);
    if (!key) continue;
    if (isProviderShareAgentDeviceId(device.deviceId)) shares.push(key);
    else others.push(key);
  }
  return [...shares, ...others].slice(0, MAX_PREFETCH_REMOTE_CATALOGS);
}

function warmRemoteModelCatalogs(keys: readonly string[]): void {
  if (keys.length === 0) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const owner = getDataOwnerGeneration();
  let failed = failedRemoteCatalogWarmAt.get(owner);
  if (!failed) {
    failed = new Map();
    failedRemoteCatalogWarmAt.set(owner, failed);
  }
  let active = warmingRemoteCatalogKeys.get(owner);
  if (!active) {
    active = new Set();
    warmingRemoteCatalogKeys.set(owner, active);
  }
  const now = Date.now();
  for (const key of keys) {
    if (active.has(key)) continue;
    const failedAt = failed.get(key);
    if (failedAt !== undefined && now - failedAt < REMOTE_CATALOG_WARM_RETRY_MS) continue;
    active.add(key);
    void Promise.resolve(prefetchDeviceProviders(key))
      .then((payload) => {
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (payload === null) {
          failed.set(key, Date.now());
          return;
        }
        failed.delete(key);
        if (payload && remoteAgentProviders(payload.providers).length > 0) {
          return prefetchDeviceCapabilities(key);
        }
        return undefined;
      })
      .finally(() => {
        active.delete(key);
      });
  }
}

const MODEL_DISCOVERY_INDICATOR_DELAY_MS = 300;

export const UNIFIED_COMPACT_PANEL_MAX_WIDTH_PX = 460;
export const UNIFIED_COMPACT_PANEL_WIDTH_CLASS =
  'w-max min-w-[max(300px,100%)] max-w-[min(460px,calc(100vw-48px))]';
export const UNIFIED_NARROW_ROW_PANEL_WIDTH_PX = 400;
export const UNIFIED_COMPOSER_PANEL_WIDTH_CLASS = 'w-[min(460px,calc(100vw-48px))]';

export type ModelTagDensity = 'full' | 'subscription' | 'hidden';

export interface EffortChangeOptions {
  serializedByPanel?: boolean;
}

export function modelTagDensityForWidth(width: number | null): ModelTagDensity {
  if (width === null || width > UNIFIED_COMPACT_PANEL_MAX_WIDTH_PX) return 'full';
  if (width >= 370) return 'subscription';
  return 'hidden';
}

export { categorize, CATEGORY_LABEL_KEY, type ModelCategory } from './sourceSwitch';

export interface ModelMemoryAccessors {
  supportsAgent?: (agent: AgentKind) => boolean;
  editMany?: (ops: readonly import('@/state/providerModelMemory').ProviderModelMemoryEdit[]) => boolean;
  getEffort: (agent: AgentKind, providerId: string, modelId: string) => Effort | undefined;
  setEffort: (agent: AgentKind, providerId: string, modelId: string, effort: Effort) => void;
  setChoice?: (agent: AgentKind, providerId: string, modelId: string, effort: Effort) => void;
  getFast: (agent: AgentKind, providerId: string, modelId: string) => boolean | 'ultrafast' | undefined;
  setFast: (agent: AgentKind, providerId: string, modelId: string, enabled: boolean | 'ultrafast') => void;
  getThinking?: (agent: AgentKind, providerId: string, modelId: string) => boolean | undefined;
  setThinking?: (agent: AgentKind, providerId: string, modelId: string, enabled: boolean) => void;
  clearThinking?: (agent: AgentKind, providerId: string, modelId: string) => void;
  clearEffort?: (agent: AgentKind, providerId: string, modelId: string) => void;
  clearFast?: (agent: AgentKind, providerId: string, modelId: string) => void;
}

const MODEL_OPTIONS_SIDE_OFFSET = 8;
const MODEL_OPTIONS_COLLISION_PADDING = 8;
const MODEL_OPTIONS_COLLISION_BOUNDARY: Element[] = [];

interface ModelOptionsFloatingPanelProps {
  anchor: HTMLElement;
  panelRef: Ref<HTMLDivElement>;
  className?: string;
  onCancelClose: () => void;
  onScheduleClose: () => void;
  onDismiss: () => void;
  children: ReactNode;
}

function ModelOptionsFloatingPanel({
  anchor,
  panelRef,
  className,
  onCancelClose,
  onScheduleClose,
  onDismiss,
  children,
}: ModelOptionsFloatingPanelProps) {
  useFocusGuards();
  const { refs, floatingStyles, isPositioned, placement } = useFloating<HTMLElement>({
    strategy: 'fixed',
    placement: 'left',
    transform: false,
    open: true,
    elements: { reference: anchor },
    whileElementsMounted: (reference, floating, update) =>
      autoUpdate(reference, floating, update, { animationFrame: false }),
    middleware: [
      offset({ mainAxis: MODEL_OPTIONS_SIDE_OFFSET, alignmentAxis: 0 }),
      shift({
        mainAxis: true,
        crossAxis: false,
        limiter: limitShift(),
        padding: MODEL_OPTIONS_COLLISION_PADDING,
        boundary: MODEL_OPTIONS_COLLISION_BOUNDARY,
        altBoundary: false,
      }),
      flip({
        padding: MODEL_OPTIONS_COLLISION_PADDING,
        boundary: MODEL_OPTIONS_COLLISION_BOUNDARY,
        altBoundary: false,
      }),
      size({
        padding: MODEL_OPTIONS_COLLISION_PADDING,
        boundary: MODEL_OPTIONS_COLLISION_BOUNDARY,
        altBoundary: false,
        apply: ({ elements, availableHeight }) => {
          elements.floating.style.setProperty(
            '--radix-popover-content-available-height',
            `${availableHeight}px`,
          );
        },
      }),
    ],
  });

  const placedSide = placement.startsWith('left') ? 'left' : 'right';

  return createPortal(
    <div
      ref={refs.setFloating}
      data-radix-popper-content-wrapper=""
      className={cn('z-dropdown w-[248px]', className)}
      style={{
        ...floatingStyles,
        visibility: isPositioned ? undefined : 'hidden',
        pointerEvents: isPositioned ? undefined : 'none',
        ...WINDOW_NO_DRAG_STYLE,
      }}
    >
      <FocusScope
        asChild
        loop
        trapped={false}
        onMountAutoFocus={(event) => event.preventDefault()}
        onUnmountAutoFocus={(event) => event.preventDefault()}
      >
        <DismissableLayer
          asChild
          disableOutsidePointerEvents={false}
          deferPointerDownOutside
          onDismiss={onDismiss}
        >
          <div
            ref={panelRef}
            role="dialog"
            data-state="open"
            data-side={placedSide}
            data-testid="model-options-floating-panel"
            onWheel={stopWheelPropagation}
            onPointerEnter={onCancelClose}
            onPointerLeave={onScheduleClose}
            onFocusCapture={onCancelClose}
            onBlurCapture={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              onScheduleClose();
            }}
            className={cn(
              'w-full overflow-hidden rounded-xl p-2 shadow-[shadow:var(--shadow-menu)] outline-none duration-100',
              'animate-float-in border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
              className,
            )}
            style={{ transformOrigin: placedSide === 'left' ? 'right center' : 'left center' }}
          >
            {children}
          </div>
        </DismissableLayer>
      </FocusScope>
    </div>,
    document.body,
  );
}

function providerDisplayName(p: ProviderView, t: (key: string) => string): string {
  return sharedProviderDisplayName(p, t);
}

function modelDisplayProvider(
  providers: ProviderView[], providerId: string | null | undefined,
  modelId: string, agent: AgentKind, actualRoute: boolean,
): ProviderView | undefined {
  if (providerId) return providers.find((provider) => provider.id === providerId);
  const resolveSource = actualRoute ? actualSourceIdForModel : effectiveSourceIdForModel;
  const eligible = providers.filter((provider) => {
    const model = findCatalogModel(provider, modelId, agent, { exact: true });
    return model && resolveSource([provider], provider.id, model.id, agent) === provider.id;
  });
  const defaultId = nativeDefaultSourceId(eligible, agent);
  return eligible.find((provider) => provider.id === defaultId);
}

function hostRoutedPluginEngineModelName(
  provider: ProviderView,
  engine: PluginEngineChoice | null,
  modelId: string,
): string | undefined {
  const hostProviderId = provider.id;
  if (!engine || !supportsPluginEngineHostProvider(
    engine, hostProviderId, id => isHostModelXaiSubscription(id, provider),
  )) return undefined;
  if (hostProviderId.startsWith('byok-')) {
    if (provider.source !== 'organization') return undefined;
    if (engine.boundByokModels !== undefined) return engine.boundByokModels[hostProviderId]?.includes(modelId)
      ? provider.byokPluginModels?.find(model => model.id === modelId)?.name : undefined;
    const model = findCatalogModel(provider, modelId, 'claude-code', { exact: true });
    return model && modelProtocolComparison(provider, { 'claude-code': model }).forAgent('claude-code')?.outbound === 'anthropic-messages'
      ? model.name : undefined;
  }

  const protocols = engine.hostModelRouting?.protocols;
  if (!protocols?.length) return undefined;
  const agents = ['codex', 'pi', 'claude-code'] as const;
  const models: Partial<Record<AgentKind, CatalogModel>> = {};
  for (const agent of agents) {
    const model = findCatalogModel(provider, modelId, agent, { exact: true });
    if (model) models[agent] = model;
  }
  const comparison = modelProtocolComparison(provider, models);
  for (const agent of agents) {
    const protocol = providerWireProtocolForApi(comparison.forAgent(agent)?.outbound);
    if (protocols.some(supported => supported === protocol)) return models[agent]?.name;
  }
  let match: Pick<CatalogModel, 'id' | 'name'> | undefined;
  for (const agent of agents) {
    for (const model of provider.models[agent] ?? []) {
      const binding = model.selectedInterface;
      if (binding?.wireModelId !== modelId) continue;
      const protocol = providerWireProtocolForApi(binding.api);
      if (!protocols.some(supported => supported === protocol)) continue;
      if (match && (match.id !== model.id || match.name !== model.name)) return undefined;
      match = model;
    }
  }
  return match?.name;
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : Number(k.toFixed(0))}K`;
  }
  return String(tokens);
}

interface RowModel {
  id: string;
  displayName: string;
  description?: string;
  contextWindow: number;
  efforts: readonly Effort[];
  displayEfforts?: readonly Effort[];
  defaultEffort: Effort | null;
  effortDisplayNames?: Partial<Record<string, string>>;
  supportsFastMode?: boolean;
  thinkingToggle?: boolean;
  codexCompatibilityWireProtocol?: 'openai-chat' | 'anthropic-messages';
  icon?: string;
  availability?: 'available' | 'requires_payment';
  upstreamAccess?: CatalogModel['upstreamAccess'];
  upstreamGuide?: CatalogModel['upstreamGuide'];
}

type Translate = (key: string, options?: { defaultValue?: string }) => string;

export function modelEffortLabel(
  t: Translate,
  m: Pick<RowModel, 'effortDisplayNames'> | null | undefined,
  e: Effort,
  agentDisplayName?: string,
): string {
  return t(`effortLevels.${e}`, {
    defaultValue: m?.effortDisplayNames?.[e] ?? agentDisplayName ?? e,
  });
}

export function modelCompactEffortLabel(
  language: string,
  t: Translate,
  m: Pick<RowModel, 'effortDisplayNames'> | null | undefined,
  e: Effort,
  agentDisplayName?: string,
): string {
  const fullLabel = modelEffortLabel(t, m, e, agentDisplayName);
  return language.toLowerCase().startsWith('en')
    ? compactEnglishEffortLabel(e, fullLabel)
    : fullLabel;
}

function resolvedTranslationLanguage(
  i18n: { resolvedLanguage?: string; language?: string } | undefined,
): string {
  return i18n?.resolvedLanguage ?? i18n?.language ?? '';
}

function ModelPromotionBadge({ children }: { children: ReactNode }) {
  return (
    <Badge data-model-promotion-badge tone="accent">
      {children}
    </Badge>
  );
}

function RemoteModelLoadNotice({
  status,
  onRetry,
  compact = false,
  message,
}: {
  status: 'loading' | 'error';
  onRetry: () => void;
  compact?: boolean;
  message?: string;
}) {
  const { t } = useTranslation();
  if (status === 'loading') {
    return (
      <div
        className={cn(
          'flex items-center gap-1.5 text-[var(--text-tertiary)]',
          compact ? 'px-3 pt-0.5 text-12' : 'justify-center px-3 py-6 text-13',
        )}
      >
        <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
          <Loader2 size={compact ? 12 : 14} />
        </span>
        <span>{t('newChat.modelSelector.remoteLoading')}</span>
      </div>
    );
  }
  return (
    <ErrorNotice
      role="alert"
      className="mx-1"
      message={message ?? t('newChat.modelSelector.remoteLoadFailed')}
      actions={
        <Button size="sm" compact onClick={onRetry}>
          <RefreshCw size={12} />
          {t('newChat.modelSelector.retryRemoteModels')}
        </Button>
      }
    />
  );
}

export interface ModelSelectorAgentIdentity {
  vendorKey: 'cc' | 'codex' | 'pi';
  state: 'current' | 'pending';
}

export function resolveModelSelectorAgentIdentity(
  runtimeAgentKind: AgentKind | null | undefined,
  pendingTarget: AgentKind | null | undefined,
): ModelSelectorAgentIdentity | undefined {
  const toVendorKey = (kind: AgentKind): 'cc' | 'codex' | 'pi' =>
    kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc';
  if (pendingTarget) {
    return {
      vendorKey: toVendorKey(pendingTarget),
      state: 'pending',
    };
  }
  if (!runtimeAgentKind) return undefined;
  return {
    vendorKey: toVendorKey(runtimeAgentKind),
    state: 'current',
  };
}

export type UnifiedSelectionAgentDevice = {
  deviceId: string;
  name: string;
} | null;

export interface ProvidersNavigationTarget {
  shareId: string;
}

export interface RemoteAgentRelocation {
  providerId: string;
  modelId: string;
  agent: AgentKind;
  effort?: Effort;
  fast: boolean | 'ultrafast';
  agentDevice: UnifiedSelectionAgentDevice;
  retryQueuedSend: boolean;
}

export interface RemoteAgentSelectorOptions {
  devices: readonly { deviceId: string; name: string; favoriteSource?: ControlledModelFavoriteSource }[];
  selectedDeviceId: string | null;
  homeDeviceId?: string;
  catalogHostDeviceId?: string;
  homeDeviceName?: string;
  selfDeviceId?: string | null;
  currentAgentDeviceId?: string | null;
  localModelMemory?: ModelMemoryAccessors;
  deviceModelMemory?: (deviceId: string) => ModelMemoryAccessors;
  onRelocate?: (selection: RemoteAgentRelocation) => Promise<boolean>;
  readProviderGroup?: () => Promise<RemoteProviderGroupEntry | null>;
}

export interface FollowOption {
  active: boolean;
  allowEffortChange?: boolean;
  label: string;
  detail?: string;
  badge?: string;
}

export type ModelSelectorPurpose =
  | 'chat'
  | 'task-config'
  | 'remote-worker-default'
  | 'im-config'
  | 'one-shot'
  | 'model-only'
  | 'route-source';


export type ModelSelectorLocalOnlyReason =
  | 'subagent-in-parent-task'
  | 'one-shot-local-request';

export type ModelSelectorSource =
  | { remoteAgent: RemoteAgentSelectorOptions | undefined; localOnlyReason?: never }
  | { remoteAgent?: never; localOnlyReason: ModelSelectorLocalOnlyReason };

export type ModelSelectorProps = ModelSelectorBaseProps & ModelSelectorSource;

export interface ModelSelectorBaseProps {
  purpose: ModelSelectorPurpose;
  allowHostOwnDevice?: boolean;
  openRequest?: number;
  switchWaitingForCompaction?: boolean;
  toggleRequest?: number;
  changeCue?: number;
  shortcut?: string;
  draftModelPending?: boolean;
  onOpenRequestConsumed?: (nonce: number) => void;
  onPickerIdleClose?: () => void;
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  'aria-required'?: boolean;
  error?: boolean;
  preferenceStore?: ModelPickerPreferenceStore;
  'data-setting-id'?: string;
  pluginModels?: PluginModelsPickerProps;
  modelGroups?: ModelGroupsPickerProps;
  readModelGroupDevices?: ModelSelectorContentBaseProps['readModelGroupDevices'];
  pluginEngines?: PluginEnginesPickerProps;
  pluginEngineSession?: PluginEngineSessionPickerProps;
  pluginEnginePending?: PluginEnginePendingSelection;
  providersOverride?: ProviderView[];
  providersOverrideState?: { status: 'loading' | 'error' | 'ready'; refresh: () => void };
  taskSourceProvider?: ProviderView;
  sshCodex?: SshCodexCatalog;
  currentSelection?: SessionRuntimeProfileProjection;
  selectionPreparation?: 'pending' | 'preparing' | 'failed';
  onReconnectSource?: () => void;
  modelId: string;
  effort: Effort;
  onModelChange: (modelId: string) => void | boolean | Promise<void | boolean>;
  onModelConfigure?: (modelId: string) => void | boolean | Promise<void | boolean>;
  onEffortChange: (
    effort: Effort,
    options?: EffortChangeOptions,
  ) => void | boolean | Promise<void | boolean>;
  currentProviderId?: string | null;
  onProviderChange?: (
    providerId: string | null,
    reconciledModelId?: string,
    reconciledEffort?: Effort,
    reconciledFast?: boolean | 'ultrafast',
  ) => void | boolean | Promise<void | boolean>;
  onProviderConfigure?: (
    providerId: string | null,
    reconciledModelId?: string,
    reconciledEffort?: Effort,
    reconciledFast?: boolean | 'ultrafast',
  ) => void | boolean | Promise<void | boolean>;
  onNavigateToProviders?: (target?: ProvidersNavigationTarget) => void;
  sourceDisconnected?: boolean;
  draftModelWarning?: string | null;
  silentSwitchTarget?: AgentKind;
  checkSavedSource?: boolean;
  preserveDraftModel?: boolean;
  actualRoute?: boolean;
  subscriptionTaskId?: string;
  taskStarted?: boolean;
  fastMode?: boolean | 'ultrafast';
  onFastModeChange?: (enabled: boolean | 'ultrafast') => void | boolean | Promise<void | boolean>;
  thinkingEnabled?: boolean;
  onThinkingChange?: (enabled: boolean) => void | boolean | Promise<void | boolean>;
  modelMemory?: ModelMemoryAccessors;
  vendorKey?: 'cc' | 'codex' | 'pi';
  agentIdentity?: ModelSelectorAgentIdentity;
  optimisticModelSelection?: boolean;
  deviceId?: string;
  agentDevice?: { deviceId: string; name: string | null } | null;
  excludeSubscriptionDirect?: boolean;
  excludeChatBridgedCodex?: boolean;
  switching?: boolean;
  disabled?: boolean;
  dense?: boolean;
  compactToolbar?: boolean;
  ultraCompactToolbar?: boolean;
  composerRef?: { readonly current: HTMLElement | null };
  triggerVariant?: 'toolbar' | 'field';
  engineIconOnly?: boolean;
  visualVariant?: 'default' | 'create-agent';
  useMorphPopover?: boolean;
  showEffortShortcut?: boolean;
  showEffortField?: boolean;
  restoreFocusTarget?: () => HTMLElement | null;
  popoverSide?: 'top' | 'bottom';
  configurationEnabled?: UnifiedModelPanelProps['configurationEnabled'];
  fastModeConfigurable?: boolean | readonly AgentKind[];
  unifiedPanel?: boolean;
  sessionEngineFilter?: UnifiedModelPanelProps['sessionEngineFilter'];
  unifiedAgents?: readonly AgentKind[];
  unifiedSelectionPolicy?: UnifiedModelPanelProps['selectionPolicy'];
  recordRecentUsage?: boolean;
  quickConfig?: ModelSelectorContentBaseProps['quickConfig'];
  engineMarkVendor?: SelectableVendor | null;
  selectedFavoriteUid?: string | null;
  onSessionFavoriteAnchorChange?: ModelSelectorContentProps['onSessionFavoriteAnchorChange'];
  onUnifiedSelect?: ModelSelectorContentProps['onUnifiedSelect'];
  placeholder?: string;
  fallbackOption?: FollowOption & { onSelect: () => void | boolean | Promise<void | boolean> };
  reselectEmitsChange?: boolean;
  unknownModelLabel?: (modelId: string) => string;
  resolvedTriggerSource?: {
    modelName: string;
    provider?: ProviderView | undefined;
    sourceName?: string;
    effort?: string;
    effortDisplayName?: string;
    modelIcon?: string;
    providerLogoKind?: ProviderView['logoKind'];
  };
  unknownModelDescription?: string;
  ariaContext?: string;
  agentSwitch?: {
    currentVendor: 'cc' | 'codex' | 'pi';
    onSwitch: (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      modelId: string,
      providerId: string | null,
    ) => void | boolean | Promise<void | boolean>;
  };
}

export type ModelSelectorContentProps = ModelSelectorContentBaseProps & ModelSelectorSource;

export interface ModelSelectorContentBaseProps {
  purpose: ModelSelectorPurpose;
  allowHostOwnDevice?: boolean;
  pluginModels?: PluginModelsPickerProps;
  pluginEngines?: PluginEnginesPickerProps;
  modelGroups?: ModelGroupsPickerProps;
  readModelGroupDevices?(): void | (() => void);
  providersOverride?: ProviderView[];
  providersOverrideState?: ModelSelectorProps['providersOverrideState'];
  taskSourceProvider?: ModelSelectorProps['taskSourceProvider'];
  sshCodex?: SshCodexCatalog;
  modelId: string;
  effort: Effort;
  onModelChange: (modelId: string) => void | boolean | Promise<void | boolean>;
  onEffortChange: (
    effort: Effort,
    options?: EffortChangeOptions,
  ) => void | boolean | Promise<void | boolean>;
  fastMode?: boolean | 'ultrafast';
  onFastModeChange?: (enabled: boolean | 'ultrafast') => void | boolean | Promise<void | boolean>;
  thinkingEnabled?: boolean;
  onThinkingChange?: (enabled: boolean) => void | boolean | Promise<void | boolean>;
  modelMemory?: ModelMemoryAccessors;
  preferenceStore?: ModelPickerPreferenceStore;
  vendorKey?: 'cc' | 'codex' | 'pi';
  deviceId?: string;
  excludeSubscriptionDirect?: boolean;
  excludeChatBridgedCodex?: boolean;
  onDismiss?: () => void;
  dismissGenerationRef?: React.RefObject<number>;
  actualRoute?: boolean;
  subscriptionTaskId?: string;
  taskStarted?: boolean;
  overlayContentClassName?: string;
  currentProviderId?: string | null;
  onProviderChange?: (
    providerId: string | null,
    reconciledModelId?: string,
    reconciledEffort?: Effort,
    reconciledFast?: boolean | 'ultrafast',
  ) => void | boolean | Promise<void | boolean>;
  onModelConfigure?: (modelId: string) => void | boolean | Promise<void | boolean>;
  onProviderConfigure?: (
    providerId: string | null,
    reconciledModelId?: string,
    reconciledEffort?: Effort,
    reconciledFast?: boolean | 'ultrafast',
  ) => void | boolean | Promise<void | boolean>;
  onNavigateToProviders?: (target?: ProvidersNavigationTarget) => void;
  followSession?: FollowOption & { onFollow: () => void | boolean | Promise<void | boolean> };
  configurationEnabled?: UnifiedModelPanelProps['configurationEnabled'];
  revealSelectedConfig?: number | null;
  onRevealSelectedConfigConsumed?: (request: number) => void;
  fastModeConfigurable?: boolean | readonly AgentKind[];
  unifiedPanel?: boolean;
  sessionEngineFilter?: UnifiedModelPanelProps['sessionEngineFilter'];
  unifiedAgents?: readonly AgentKind[];
  unifiedSelectionPolicy?: UnifiedModelPanelProps['selectionPolicy'];
  recordRecentUsage?: boolean;
  quickConfig?: {
    device?: { deviceId: string; name: string | null } | null;
    onManageDeviceProviders?: (deviceId: string, target?: ProvidersNavigationTarget) => void;
  };
  selectedFavoriteUid?: string | null;
  onSessionFavoriteAnchorChange?: (
    anchor: {
      uid: string;
      wireModelId: string;
      engine: 'cc' | 'codex' | 'pi';
      providerId: string;
    } | null,
  ) => void;
  onUnifiedSelect?: (selection: {
    providerId: string;
    modelId: string;
    effort?: Effort;
    engine: 'cc' | 'codex' | 'pi';
    fast: boolean | 'ultrafast';
    favoriteUid: string | null;
    fromRecent?: true;
    effortChosen?: true;
    resetToRecommended?: true;
    agentDevice?: UnifiedSelectionAgentDevice;
  }) => void | boolean | Promise<void | boolean>;
  reselectEmitsChange?: boolean;
  pointerRevealRequiresIntent?: boolean;
  optionsPanelUsesLayoutPositioning?: boolean;
  agentSwitch?: {
    currentVendor: 'cc' | 'codex' | 'pi';
    onSwitch: (
      targetAgentKind: 'claude-code' | 'codex' | 'pi',
      modelId: string,
      providerId: string | null,
    ) => void | boolean | Promise<void | boolean>;
  };
  discoveringModels?: boolean;
  interactionDisabled?: boolean;
}

function vendorKeyToAgentKind(v?: 'cc' | 'codex' | 'pi'): AgentKind | null {
  if (v === 'cc') return 'claude-code';
  if (v === 'codex') return 'codex';
  if (v === 'pi') return 'pi';
  return null;
}

export type RemoteModelListStatus = 'idle' | 'loading' | 'ready' | 'error';

interface RemoteCapabilityLoadState {
  capabilities: unknown | null;
  loading?: boolean;
  error?: string | null;
}

interface RemoteProviderLoadState {
  loading?: boolean;
  error?: string | null;
  unsupported?: boolean;
  providers?: readonly unknown[];
}

function isTemporaryFailureWithSnapshot(error: string | null | undefined, hasSnapshot: boolean): boolean {
  return hasSnapshot && !isCatalogAuthorizationPending(error) && isTemporaryCatalogFailure(error);
}

function remoteCatalogFailureMessage(t: Translate, share: boolean, errors: Array<string | null | undefined>): string | undefined {
  const codes = errors.map(error => error ? extractIpcError(new Error(error))?.code : undefined);
  if (codes.includes('REMOTE_AGENT_SHARE_REMOVED')) return t('chat.remoteError.REMOTE_AGENT_SHARE_REMOVED');
  if (codes.includes('REMOTE_AGENT_SHARE_PAUSED')) return t('chat.remoteError.REMOTE_AGENT_SHARE_PAUSED');
  if (codes.includes('DEVICE_LINK_ACCESS_REVOKED')) return t('settings.remoteControl.accessRevokedByPeer');
  if (codes.includes('REMOTE_AGENT_SHARE_UNAVAILABLE')) return t('chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE');
  if (codes.includes('DEVICE_LINK_DEVICE_OFFLINE')) return t(share ? 'providerShare.received.offlineNote' : 'remoteDesktop.shortcut.offline');
  if (errors.some(isCatalogAuthorizationPending)) return t('chat.remoteError.MODEL_CATALOG_UNCONFIRMED');
  if (errors.some(isCatalogQueueBusy)) return t('newChat.modelSelector.remoteBusy');
  if (share && codes.includes('DEVICE_LINK_CHANNEL_NOT_ALLOWED')) return t('providerShare.picker.hostOutdated');
  return undefined;
}

function isOptionalRemotePiUnavailable(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.includes("Agent 'pi' is not registered");
}

export function resolveRemoteModelListStatus({
  deviceId,
  agentKind,
  cc,
  codex,
  pi,
  providers,
}: {
  deviceId?: string;
  agentKind: AgentKind | null;
  cc: RemoteCapabilityLoadState;
  codex: RemoteCapabilityLoadState;
  pi: RemoteCapabilityLoadState;
  providers: RemoteProviderLoadState;
}): RemoteModelListStatus {
  if (!deviceId) return 'idle';
  const required = agentKind
    ? [agentKind === 'claude-code' ? cc : agentKind === 'codex' ? codex : pi]
    : isOptionalRemotePiUnavailable(pi.error) && pi.capabilities == null
      ? [cc, codex]
      : [cc, codex, pi];
  if (required.some((state) => !!state.error
    && !isTemporaryFailureWithSnapshot(state.error, state.capabilities != null))) return 'error';
  if (providers.error && !providers.unsupported
    && !isTemporaryFailureWithSnapshot(providers.error, (providers.providers?.length ?? 0) > 0)) return 'error';
  const hasProviderSnapshot = providers.unsupported === true || (providers.providers?.length ?? 0) > 0;
  if (required.some((state) => state.capabilities == null)) {
    return 'loading';
  }
  if (providers.loading && !hasProviderSnapshot) {
    return 'loading';
  }
  return 'ready';
}

export function ModelSelectorContent(props: ModelSelectorContentProps) {
  const gatewayPricing = useGatewayModelPricing();
  const referencePricing = useReferenceModelPricing();
  const { accountTier } = useModelAccessStatus();
  return (
    <ModelSelectorContentView
      {...props}
      gatewayPricing={gatewayPricing}
      referencePricing={referencePricing}
      modelAccessAccountTier={accountTier}
    />
  );
}

const NO_MODEL_SELECTION = { providerId: null, modelId: '' } as const;

function ModelSelectorContentView({
  pluginModels,
  modelGroups: modelGroupsProp,
  readModelGroupDevices,
  pluginEngines,
  providersOverride,
  providersOverrideState,
  taskSourceProvider,
  sshCodex,
  modelId,
  effort,
  onModelChange,
  onModelConfigure,
  onEffortChange,
  fastMode = false,
  onFastModeChange,
  thinkingEnabled = true,
  onThinkingChange,
  modelMemory: modelMemoryProp,
  preferenceStore,
  vendorKey,
  deviceId: deviceIdProp,
  remoteAgent,
  excludeSubscriptionDirect,
  excludeChatBridgedCodex,
  onDismiss,
  dismissGenerationRef,
  actualRoute = false,
  subscriptionTaskId,
  taskStarted = false,
  overlayContentClassName,
  currentProviderId: currentProviderIdProp,
  onProviderChange,
  onProviderConfigure,
  onNavigateToProviders,
  followSession,
  configurationEnabled = true,
  revealSelectedConfig = null,
  onRevealSelectedConfigConsumed,
  fastModeConfigurable = true,
  unifiedPanel: useUnifiedPanel = true,
  sessionEngineFilter,
  unifiedAgents: requestedUnifiedAgents,
  unifiedSelectionPolicy = 'personalized',
  recordRecentUsage = false,
  quickConfig,
  purpose,
  allowHostOwnDevice = false,
  selectedFavoriteUid = null,
  onSessionFavoriteAnchorChange,
  onUnifiedSelect: onUnifiedSelectProp,
  reselectEmitsChange = false,
  pointerRevealRequiresIntent = false,
  optionsPanelUsesLayoutPositioning = false,
  agentSwitch,
  discoveringModels = false,
  interactionDisabled = false,
  pickerOpen = true,
  pendingSelection = false,
  fallbackAgentDeviceId = null,
  activeRouteEffort,
  gatewayPricing,
  referencePricing,
  modelAccessAccountTier,
}: ModelSelectorContentProps & {
  pickerOpen?: boolean;
  pendingSelection?: boolean;
  fallbackAgentDeviceId?: string | null;
  activeRouteEffort?: ModelGroupQuickEffortConfig | null;
  gatewayPricing: ModelPricingCatalog | null;
  referencePricing: ModelPricingCatalog | null;
  modelAccessAccountTier: ModelAccessAccountTier | null;
}) {
  const confirmDialog = useOptionalConfirmDialog();
  const pickerGeneration = useRef(0);
  useLayoutEffect(() => () => {
    pickerGeneration.current += 1;
  }, [pickerOpen, subscriptionTaskId]);
  const hasPluginEngines = (pluginEngines?.engines.length ?? 0) > 0;
  const readCatalogue = pluginEngines?.readCatalogue
    ?? (hasPluginEngines ? requestPluginEnginesRefresh : undefined);
  useEffect(() => retainActivePluginEnginePicker(readCatalogue), [readCatalogue]);
  const resolveCurrentSourceId = actualRoute ? actualSourceIdForModel : effectiveSourceIdForModel;
  const { t, i18n } = useTranslation();
  const favoritePluginModelCount = useFavoritePluginModelCount(pluginModels?.models ?? []);
  const { received: receivedShares } = useProviderShareReceived();
  const remoteAgentDeviceId = remoteAgent?.selectedDeviceId ?? null;
  const draftActivePluginEngine = modelGroupsProp?.onAttach && !modelGroupsProp.managedMeta?.pendingSwitch
    ? pluginEngines?.active ?? null
    : null;
  const routingMode = useMemo(
    () =>
      resolveModelSelectorRoutingMode({
        modelGroups: modelGroupsProp,
        hasUnifiedSelect: !!onUnifiedSelectProp,
        providersOverride: !!providersOverride,
        sshCatalog: sshCodex !== undefined,
        currentProviderId: currentProviderIdProp,
        modelId,
        remoteAgentDeviceId,
        activePluginEngine: draftActivePluginEngine,
        catalogHostDeviceId: remoteAgent?.catalogHostDeviceId,
        homeDeviceId: remoteAgent?.homeDeviceId,
        deviceIdProp,
      }),
    [
      modelGroupsProp,
      onUnifiedSelectProp,
      providersOverride,
      sshCodex,
      currentProviderIdProp,
      modelId,
      remoteAgentDeviceId,
      draftActivePluginEngine,
      remoteAgent?.catalogHostDeviceId,
      remoteAgent?.homeDeviceId,
      deviceIdProp,
    ],
  );
  const { activeSourceRouteAtOpen, customModelGroupActiveAtOpen } = routingMode;
  const homeDeviceId = remoteAgent?.homeDeviceId;
  const rememberView = recordRecentUsage && !homeDeviceId && !deviceIdProp;
  const remoteAgentDevices = remoteAgent?.devices;
  const currentProviderIsPluginEngine = pluginEngineKeyFromProviderId(currentProviderIdProp) !== null;
  const remoteProviderAgentDevices = useMemo(
    () => remoteAgentDevices?.filter((device) => !isPluginEngineShareDevice(device, receivedShares, pluginEngines?.engines)),
    [remoteAgentDevices, receivedShares, pluginEngines?.engines],
  );
  const remoteAgentDeviceIsPluginShare = !!remoteAgentDeviceId && (
    (isProviderShareAgentDeviceId(remoteAgentDeviceId) && currentProviderIsPluginEngine)
    || !!remoteAgentDevices?.some(
      (device) => device.deviceId === remoteAgentDeviceId
        && isPluginEngineShareDevice(device, receivedShares, pluginEngines?.engines),
    )
  );
  const selectionCatalogDeviceId = activeSourceRouteAtOpen || customModelGroupActiveAtOpen ? null : remoteAgentDeviceId;
  const preferredBrowseDeviceId =
    followSession?.active || pluginEngines?.active || remoteAgentDeviceIsPluginShare || activeSourceRouteAtOpen || customModelGroupActiveAtOpen
      ? null
      : remoteAgentDeviceId;
  const [remoteBrowse, setRemoteBrowse] = useState<{
    deviceId: string;
    providerId: string | null;
  } | null>(() =>
    preferredBrowseDeviceId
      ? { deviceId: preferredBrowseDeviceId, providerId: currentProviderIdProp ?? null }
      : null,
  );
  const lastPreferredBrowseDeviceIdRef = useRef(preferredBrowseDeviceId);
  useEffect(() => {
    if (lastPreferredBrowseDeviceIdRef.current === preferredBrowseDeviceId) return;
    lastPreferredBrowseDeviceIdRef.current = preferredBrowseDeviceId;
    setRemoteBrowse((current) =>
      (current?.deviceId ?? null) === preferredBrowseDeviceId
        ? current
        : preferredBrowseDeviceId
          ? { deviceId: preferredBrowseDeviceId, providerId: null }
          : null,
    );
  }, [preferredBrowseDeviceId]);
  const deviceId = remoteAgent ? (remoteBrowse?.deviceId ?? homeDeviceId) : deviceIdProp;
  const catalogDeviceId = modelCatalogKey(deviceId, remoteAgent?.catalogHostDeviceId);
  const recordRecentModelsOnSelect = recordRecentUsage && !deviceId;
  const browsingSelectedCatalog =
    !remoteAgent || (remoteBrowse?.deviceId ?? null) === remoteAgentDeviceId;
  const browsingSelectionCatalog =
    !remoteAgent || (remoteBrowse?.deviceId ?? null) === selectionCatalogDeviceId;
  const modelMemory = preferenceStore?.memoryForLocation
    ? preferenceStore.memoryForLocation(remoteBrowse?.deviceId ?? null)
    : !remoteAgent || browsingSelectedCatalog
      ? (preferenceStore?.memory ?? modelMemoryProp)
      : remoteBrowse
        ? remoteAgent.deviceModelMemory?.(remoteBrowse.deviceId)
        : remoteAgent.localModelMemory;
  const browsingShareId =
    remoteAgent && !homeDeviceId ? providerShareIdOfAgentDeviceId(deviceId) : null;
  const showProvidersEntry = !!onNavigateToProviders && (!deviceId || browsingShareId !== null);
  const navigateToProviders = () =>
    onNavigateToProviders?.(browsingShareId ? { shareId: browsingShareId } : undefined);
  const manageDeviceProviders = quickConfig?.onManageDeviceProviders;
  const remoteProvidersManage = (targetDeviceId: string, shareId: string | null) =>
    manageDeviceProviders && !isScopedPeer(targetDeviceId) && !isProviderShareAgentDeviceId(targetDeviceId)
      ? {
          manage: {
            disabled: interactionDisabled,
            onClick: () => manageDeviceProviders(targetDeviceId, shareId ? { shareId } : undefined),
          },
        }
      : {};
  const [paneElement, setPaneElement] = useState<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const bindPaneElement = useCallback((node: HTMLDivElement | null) => {
    setPaneElement(node);
  }, []);
  useEffect(() => {
    if (!paneElement || typeof ResizeObserver === 'undefined') {
      setPaneWidth(null);
      return;
    }
    setPaneWidth(paneElement.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === paneElement) ?? entries[0];
      if (entry) setPaneWidth(entry.contentRect.width);
    });
    observer.observe(paneElement);
    return () => observer.disconnect();
  }, [paneElement]);
  const modelTagDensity = modelTagDensityForWidth(paneWidth ?? 320);
  const narrowRows = paneWidth !== null && paneWidth < UNIFIED_NARROW_ROW_PANEL_WIDTH_PX;
  const [browseVendor, setBrowseVendor] = useState<'cc' | 'codex' | 'pi'>(
    agentSwitch?.currentVendor ?? vendorKey ?? 'cc',
  );
  const handleBrowseVendorChange = (next: 'cc' | 'codex' | 'pi') => {
    if (!interactionDisabled) setBrowseVendor(next);
  };
  useEffect(() => {
    if (agentSwitch) setBrowseVendor(agentSwitch.currentVendor);
  }, [agentSwitch?.currentVendor]);
  const browsing = !!agentSwitch && browseVendor !== agentSwitch.currentVendor;
  const agentKind = agentSwitch
    ? vendorKeyToAgentKind(browseVendor)
    : vendorKeyToAgentKind(vendorKey);
  const unifiedAgents = (browsingSelectedCatalog ? requestedUnifiedAgents : undefined) ??
    (vendorKey && agentKind && !onUnifiedSelectProp && !sessionEngineFilter ? [agentKind] : undefined);
  const browseTargetLabel =
    browseVendor === 'codex' ? 'Codex' : browseVendor === 'pi' ? 'Pi' : 'Claude Code';
  const enqueueAgentSwitch = (
    targetAgentKind: 'claude-code' | 'codex' | 'pi',
    targetModelId: string,
    targetProviderId: string | null,
  ) => {
    if (!agentSwitch) return;
    void agentSwitch.onSwitch(targetAgentKind, targetModelId, targetProviderId);
  };
  const cc = useAgentCapabilities('claude-code', catalogDeviceId);
  const codex = useAgentCapabilities('codex', catalogDeviceId);
  const pi = useAgentCapabilities('pi', catalogDeviceId);
  const { hasSavedKey, canReadKey } = useApiKey();
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(catalogDeviceId);
  const homeDeviceProviders = useDeviceProviders(homeDeviceId);
  const remoteDisable = useRemoteProviderDisable();
  const remoteAgentBrowsing = remoteAgent !== undefined && remoteBrowse !== null;
  const catalogTargetDeviceId = deviceId ? (parseModelCatalogKey(deviceId)?.agentDeviceId ?? deviceId) : null;
  const remoteAgentCatalogOnly = !remoteAgent && Boolean(fallbackAgentDeviceId && catalogTargetDeviceId === fallbackAgentDeviceId);
  const filterRemoteInvocationOnly = remoteAgentBrowsing || remoteAgentCatalogOnly;
  const activeRemoteAgentDeviceId = remoteAgentDeviceId ?? fallbackAgentDeviceId;
  const remoteCatalogProviders = useMemo(
    () =>
      filterRemoteInvocationOnly
        ? remoteAgentProviders(remoteProviders.providers).filter(provider =>
          !catalogTargetDeviceId || !remoteDisable.isDisabled(catalogTargetDeviceId, provider.id)
            || (activeRemoteAgentDeviceId === catalogTargetDeviceId && currentProviderIdProp === provider.id))
        : remoteProviders.providers.map(withEffectiveModelContextWindows),
    [filterRemoteInvocationOnly, remoteProviders.providers, remoteDisable, activeRemoteAgentDeviceId, catalogTargetDeviceId, currentProviderIdProp],
  );
  const sshCodexProviders = sshCodex?.providers;
  const sshCatalogProviders = useMemo(
    () => (sshCodexProviders ? mergeSshCodexCatalog(localProviders.providers, sshCodexProviders) : null),
    [localProviders.providers, sshCodexProviders],
  );
  const localTaskProviders = useMemo(
    () => withFollowedAccountSource(localProviders.providers.map(withSubscriptionDisplayModels), taskSourceProvider ?? null),
    [localProviders.providers, taskSourceProvider],
  );
  const listedProviders = deviceId
    ? remoteCatalogProviders
    : providersOverride ?? sshCatalogProviders ?? localTaskProviders;
  const rawHomeSourceRouteConfig = routingMode.homeSourceRouteConfig;
  const [autoPrioritySnapshot, setAutoPrioritySnapshot] = useState(() => ({
    open: pickerOpen, priorities: rawHomeSourceRouteConfig?.autoModelPriorities,
  }));
  if (autoPrioritySnapshot.open !== pickerOpen) {
    setAutoPrioritySnapshot({
      open: pickerOpen,
      priorities: pickerOpen ? rawHomeSourceRouteConfig?.autoModelPriorities : autoPrioritySnapshot.priorities,
    });
  }
  const missingLocalAutoPriorities = pickerOpen && !homeDeviceId && !remoteAgent?.catalogHostDeviceId && !deviceIdProp
    && !rawHomeSourceRouteConfig?.autoModelPriorities
    && rawHomeSourceRouteConfig?.sourceRoutes?.some((route) => route.strategy === 'expiring' && !route.hidden);
  useEffect(() => {
    if (missingLocalAutoPriorities) void refreshModelGroups();
  }, [missingLocalAutoPriorities]);
  const frozenAutoPriorities = autoPrioritySnapshot.priorities;
  const homeSourceRouteConfig = useMemo(() => {
    if (!rawHomeSourceRouteConfig || frozenAutoPriorities === rawHomeSourceRouteConfig.autoModelPriorities) {
      return rawHomeSourceRouteConfig;
    }
    return { ...rawHomeSourceRouteConfig, autoModelPriorities: frozenAutoPriorities };
  }, [rawHomeSourceRouteConfig, frozenAutoPriorities]);
  const homeBaseProviders = homeDeviceId ? homeDeviceProviders.providers : localProviders.providers;
  useLayoutEffect(() => {
    if (!pickerOpen) return undefined;
    const stop = readModelGroupDevices?.();
    return typeof stop === 'function' ? stop : undefined;
  }, [pickerOpen, readModelGroupDevices]);
  const smartRouting = useModelSelectorSmartRouting({
    modelGroupsProp,
    pendingSelection,
    routingMode: homeSourceRouteConfig === rawHomeSourceRouteConfig
      ? routingMode
      : { ...routingMode, homeSourceRouteConfig },
    onUnifiedSelectProp,
    currentProviderIdProp,
    modelId,
    remoteAgent,
    remoteBrowseActive: remoteBrowse !== null,
    listedProviders,
    homeBaseProviders,
    pluginEngines,
    t,
  });
  const {
    mergedSourceRoutesEnabled,
    effectiveModelGroupsActive,
    sourceRoutes,
    homeSourceRoutes,
    sourceRoutePluginEngines,
    currentProviderId,
    shownModelId,
    activeSourceRoute,
    pendingManagedRoute,
    pendingSourceRouteAgent,
    effectivePluginEngines,
    resolveStoredProviderAlias,
    resolveStoredIdentity,
    resolveStoredPluginAlias,
    resolveStoredPluginIdentity,
    onUnifiedSelect,
    checkSourceRouteVisibility,
    tryPickMergedBuiltIn,
    wrapSessionEngineFilter,
  } = smartRouting;
  const providers = sourceRoutes.providers;
  const sshCodexActive = sshCodex !== undefined;
  const mixedCatalog = !!providersOverride || sshCodexActive;
  const providerUsageScope = useMemo<ProviderUsageScope | null>(
    () => !deviceId && mixedCatalog ? null : ({ deviceId: deviceId ?? null,
      taskId: (!remoteAgent || !remoteBrowse) ? subscriptionTaskId : undefined }),
    [deviceId, mixedCatalog, subscriptionTaskId, remoteAgent, remoteBrowse],
  );
  const unifiedPanel = useUnifiedPanel && (configurationEnabled === 'harness' || remoteAgent !== undefined || !(deviceId && remoteProviders.unsupported));
  const providersLoading = deviceId ? remoteProviders.loading : !providersOverride && localProviders.loading;
  const sharedCatalog = isProviderShareAgentDeviceId(deviceId);
  const emptyShare = sharedCatalog && !remoteProviders.loading && !remoteProviders.unsupported
    && !remoteProviders.error && remoteProviders.providers.length === 0;
  const remoteModelListStatus = emptyShare ? 'error' : resolveRemoteModelListStatus({
    deviceId,
    agentKind,
    cc,
    codex,
    pi,
    providers: remoteProviders,
  });
  const relevantAgentErrors = agentKind
    ? [agentKind === 'claude-code' ? cc.error : agentKind === 'codex' ? codex.error : pi.error]
    : [cc.error, codex.error, pi.error];
  const remoteFailureMessage = remoteModelListStatus === 'error'
    ? remoteCatalogFailureMessage(t, sharedCatalog, [remoteProviders.error, ...relevantAgentErrors])
      ?? (emptyShare ? t('newChat.modelSelector.remoteEmpty') : undefined)
    : undefined;
  const retryRemoteModels = useCallback(() => {
    if (!catalogDeviceId) return;
    if (isProviderShareAgentDeviceId(deviceId)) {
      void retryProviderShareCatalog(catalogDeviceId).catch(() => undefined);
      return;
    }
    clearRoutedCatalogNegativeCache(catalogDeviceId);
    evictDeviceCapabilities(catalogDeviceId);
    evictDeviceProviders(catalogDeviceId);
    void Promise.allSettled([
      prefetchDeviceCapabilities(catalogDeviceId),
      prefetchDeviceProviders(catalogDeviceId),
    ]);
  }, [catalogDeviceId, deviceId]);

  const visibilityVersion = useModelVisibilityVersion();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<{ providerId: string | null; modelId: string } | null>(
    null,
  );
  const [optionsAnchor, setOptionsAnchor] = useState<HTMLElement | null>(null);
  const [editTick, setEditTick] = useState(0);
  const bump = () => setEditTick((n) => n + 1);
  const storeVersion =
    editTick +
    useProviderModelMemoryVersion() +
    useDeviceLinkModelMirrorVersion() +
    useAgentDeviceModelMemoryVersion();
  void storeVersion;

  const listRef = useRef<HTMLDivElement | null>(null);
  const highlightOptions = {
    current: (rows: readonly HTMLElement[]) =>
      currentFocusedRow(rows) ?? rows.find((r) => r.getAttribute('data-state') === 'open'),
  };
  const legacyListHighlightRef = useMenuPanel(listRef, { lockWidth: false, options: highlightOptions });
  const configHighlightRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: { current: currentFocusedRow },
  });
  const configPanelRef = useRef<HTMLDivElement>(null);
  const previousSelectionRef = useRef<{ modelId: string; sourceId: string | null } | null>(null);
  const suppressScrollDismissRef = useRef(false);
  const closeOptionsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const closeOptionsPanel = useCallback(() => {
    setEditing(null);
    setOptionsAnchor(null);
  }, []);

  const hoverIntentArmedRef = useRef(false);
  const hoverIntentBaseRef = useRef<{ x: number; y: number } | null>(null);
  const detachedAnchorRecoveryRef = useRef<{
    providerId: string | null;
    modelId: string;
  } | null>(null);
  useEffect(() => {
    if (!pointerRevealRequiresIntent) return;
    const onMove = (e: PointerEvent) => {
      if (!hoverIntentBaseRef.current) {
        hoverIntentBaseRef.current = { x: e.screenX, y: e.screenY };
        return;
      }
      const dx = e.screenX - hoverIntentBaseRef.current.x;
      const dy = e.screenY - hoverIntentBaseRef.current.y;
      if (dx * dx + dy * dy >= 16) {
        hoverIntentArmedRef.current = true;
        detachedAnchorRecoveryRef.current = null;
        document.removeEventListener('pointermove', onMove, true);
      }
    };
    document.addEventListener('pointermove', onMove, true);
    return () => document.removeEventListener('pointermove', onMove, true);
  }, [pointerRevealRequiresIntent]);

  const cancelOptionsClose = () => {
    if (closeOptionsTimerRef.current === null) return;
    clearTimeout(closeOptionsTimerRef.current);
    closeOptionsTimerRef.current = null;
  };
  const scheduleOptionsClose = () => {
    cancelOptionsClose();
    closeOptionsTimerRef.current = setTimeout(() => {
      closeOptionsTimerRef.current = null;
      closeOptionsPanel();
    }, 80);
  };

  useEffect(() => {
    if (!editing) return;
    const onAnyScroll = (event: Event) => {
      if (configPanelRef.current?.contains(event.target as Node)) return;
      cancelOptionsClose();
      closeOptionsPanel();
    };
    document.addEventListener('scroll', onAnyScroll, true);
    return () => document.removeEventListener('scroll', onAnyScroll, true);
  }, [closeOptionsPanel, editing]);

  useEffect(
    () => () => {
      if (closeOptionsTimerRef.current !== null) clearTimeout(closeOptionsTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!interactionDisabled) return;
    if (closeOptionsTimerRef.current !== null) {
      clearTimeout(closeOptionsTimerRef.current);
      closeOptionsTimerRef.current = null;
    }
    closeOptionsPanel();
  }, [closeOptionsPanel, interactionDisabled]);

  const unifiedIsVisible = useCallback(
    (
      providerId: string,
      model: { id: string; defaultEnabled?: boolean },
      agent: AgentKind,
    ): boolean => {
      if (providersOverride || (sshCodexActive && agent === 'codex')) return true;
      const checkHost = (memberProviderId: string, memberModel: { id: string; defaultEnabled?: boolean }, memberAgent: AgentKind) =>
        deviceId
          ? isDeviceModelVisible(remoteProviders.modelVisibilityOverrides, memberAgent, memberProviderId, memberModel)
          : isModelEnabled(memberAgent, memberProviderId, memberModel);
      const mergedVisible = checkSourceRouteVisibility(providerId, model, agent, checkHost, 'active');
      if (mergedVisible !== null) return mergedVisible;
      return checkHost(providerId, model, agent);
    },
    [providersOverride, sshCodexActive, deviceId, remoteProviders.modelVisibilityOverrides, visibilityVersion, checkSourceRouteVisibility],
  );
  const unifiedExcludeProvider = useMemo(
    () =>
      excludeChatBridgedCodex
        ? (provider: ProviderView, agent: AgentKind): boolean =>
            isLocalOnlyProviderForAgent(provider, agent)
        : undefined,
    [excludeChatBridgedCodex],
  );
  const unifiedExcludeModel = useMemo(
    () =>
      excludeSubscriptionDirect
        ? (model: { id: string }): boolean => isSubscriptionDirectModel(model.id)
        : undefined,
    [excludeSubscriptionDirect],
  );
  const unifiedScope: 'draft' | 'session' = actualRoute ? 'session' : 'draft';
  const unifiedAgentsKey = unifiedAgents ? unifiedAgents.join(',') : 'all';

  const routedFavoriteSources = useMemo(() => remoteAgent?.catalogHostDeviceId
    ? new Map((remoteAgentDevices ?? []).flatMap(device => device.favoriteSource
      ? [[device.deviceId, device.favoriteSource] as const] : []))
    : undefined, [remoteAgentDevices, remoteAgent?.catalogHostDeviceId]);
  const remoteAgentDeviceIds = useMemo(
    () => (remoteProviderAgentDevices ?? []).map((device) => device.deviceId),
    [remoteProviderAgentDevices],
  );
  const remoteCatalogKeys = useMemo(
    () => remoteAgentDeviceIds.map(id => modelCatalogKey(id, remoteAgent?.catalogHostDeviceId)!),
    [remoteAgentDeviceIds, remoteAgent?.catalogHostDeviceId],
  );
  const scopedCatalogs = useDevicesProviders(remoteCatalogKeys, { retainDisplaySnapshot: true });
  const remoteDeviceCatalogs = useMemo(() => new Map(remoteAgentDeviceIds.map((id, index) =>
    [id, scopedCatalogs.get(remoteCatalogKeys[index])!] as const)), [remoteAgentDeviceIds, remoteCatalogKeys, scopedCatalogs]);
  const localProviderGroups = useLocalProviderGroups();
  const remoteProviderGroups = useMemo(
    () => collectRemoteProviderGroups(
      [
        ...(remoteProviderAgentDevices ?? []).flatMap((device) => {
          const catalog = remoteDeviceCatalogs.get(device.deviceId);
          return catalog ? [{ deviceId: device.deviceId, providers: catalog.providers }] : [];
        }),
        ...(homeDeviceId ? [{ deviceId: homeDeviceId, providers: homeDeviceProviders.providers }] : []),
      ],
      homeDeviceId ? {} : localProviderGroups,
    ),
    [remoteProviderAgentDevices, remoteDeviceCatalogs, homeDeviceId, homeDeviceProviders.providers, localProviderGroups],
  );
  const groupEntryAt = useCallback(
    (entry: RemoteProviderGroupEntry | undefined | null): RemoteProviderGroupEntry | null =>
      entry ? (entry.deviceId === homeDeviceId ? { deviceId: null, providerId: entry.providerId } : entry) : null,
    [homeDeviceId],
  );
  const readProviderGroup = remoteAgent?.readProviderGroup;
  const [boundGroup, setBoundGroup] = useState<RemoteProviderGroupEntry | null>(null);
  useEffect(() => {
    if (!readProviderGroup) {
      setBoundGroup(null);
      return;
    }
    let cancelled = false;
    readProviderGroup().then(
      (entry) => !cancelled && setBoundGroup(entry),
      () => !cancelled && setBoundGroup(null),
    );
    return () => {
      cancelled = true;
    };
  }, [readProviderGroup, remoteAgentDeviceId, currentProviderId]);
  const boundEntry = useMemo(() => {
    if (!boundGroup) return null;
    const visible = boundGroup.deviceId === null
      ? homeDeviceId
        ? remoteProviderGroups.groups.has(remoteProviderEntryKey(homeDeviceId, boundGroup.providerId))
        : localProviderGroups[boundGroup.providerId] !== undefined
      : remoteProviderGroups.groups.has(remoteProviderEntryKey(boundGroup.deviceId, boundGroup.providerId));
    return visible ? boundGroup : null;
  }, [boundGroup, homeDeviceId, localProviderGroups, remoteProviderGroups]);
  const stayInGroup =
    boundEntry !== null &&
    !(boundEntry.deviceId === remoteAgentDeviceId && boundEntry.providerId === currentProviderId);
  const [remoteBrowseTouched, setRemoteBrowseTouched] = useState(false);
  const [groupBrowseShown, setGroupBrowseShown] = useState<string | null>(null);
  const browseHiddenEntry = remoteBrowse
    ? groupEntryAt(remoteProviderGroups.memberOf.get(remoteProviderEntryKey(
        remoteBrowse.deviceId,
        remoteBrowse.providerId ?? (remoteBrowse.deviceId === remoteAgentDeviceId ? (currentProviderId ?? '') : ''),
      )))
    : null;
  const boundEntryKey = boundEntry ? remoteProviderEntryKey(boundEntry.deviceId ?? '', boundEntry.providerId) : null;
  const groupBrowseTarget =
    browseHiddenEntry ??
    (stayInGroup && !remoteBrowseTouched && groupBrowseShown !== boundEntryKey ? boundEntry : null);
  if (groupBrowseTarget) {
    if (boundEntryKey !== null && groupBrowseShown !== boundEntryKey) setGroupBrowseShown(boundEntryKey);
    setRemoteBrowse(
      groupBrowseTarget.deviceId
        ? { deviceId: groupBrowseTarget.deviceId, providerId: groupBrowseTarget.providerId }
        : null,
    );
  }
  const browsingBoundGroupEntry =
    stayInGroup && boundEntry !== null && (remoteBrowse?.deviceId ?? null) === boundEntry.deviceId;
  const runLocationFold = useMemo(() => {
    const hiddenRemote = new Set<string>();
    const hiddenLocal = new Set<string>();
    const taskDeviceId = homeDeviceId ?? (!remoteAgent ? deviceId : undefined);
    const taskProviders = taskDeviceId ? (homeDeviceId ? homeDeviceProviders : remoteProviders).providers : localProviders.providers;
    const others = (remoteAgentDevices ?? []).flatMap((device) => {
      if (isProviderShareAgentDeviceId(device.deviceId) || device.deviceId === taskDeviceId) return [];
      const providers = remoteAgentProviders(remoteDeviceCatalogs.get(device.deviceId)?.providers ?? []);
      for (const provider of providers) {
        if (remoteDisable.isDisabled(device.deviceId, provider.id)
          && !(remoteAgentDeviceId === device.deviceId && currentProviderId === provider.id))
          hiddenRemote.add(remoteProviderEntryKey(device.deviceId, provider.id));
      }
      return [{ deviceId: device.deviceId, providers: providers.filter(provider =>
        !remoteProviderGroups.hidden.has(remoteProviderEntryKey(device.deviceId, provider.id))
        && !hiddenRemote.has(remoteProviderEntryKey(device.deviceId, provider.id))) }];
    });
    const folds = listedSourceFolds({
      base: taskProviders,
      baseExempt: (providerId) => taskDeviceId
        ? remoteProviderGroups.groups.has(remoteProviderEntryKey(taskDeviceId, providerId))
        : !!localProviderGroups[providerId],
      others,
      current: currentProviderIdProp ? { deviceId: remoteAgentDeviceId, providerId: currentProviderIdProp } : null,
      honorRunLocation: true,
    });
    for (const id of folds.hiddenBase) hiddenLocal.add(id);
    for (const [otherDeviceId, ids] of folds.hiddenOther)
      for (const id of ids) hiddenRemote.add(remoteProviderEntryKey(otherDeviceId, id));
    const unavailableReasons = new Map<string, string>();
    const homeName = taskDeviceId ? deviceDisplayName(taskDeviceId, remoteAgent?.homeDeviceName) : null;
    for (const [key, baseProviderId] of folds.askBeforeUse) {
      const split = key.indexOf('\n');
      const baseProvider = taskProviders.find((provider) => provider.id === baseProviderId);
      const provider = baseProvider ? providerDisplayName(baseProvider, t) : baseProviderId;
      const reason = homeName
        ? t('newChat.modelSelector.discoveredCopy.unavailableOn', { device: homeName, provider })
        : t('newChat.modelSelector.discoveredCopy.unavailableHere', { provider });
      unavailableReasons.set(remoteProviderEntryKey(key.slice(0, split), key.slice(split + 1)), reason);
    }
    return { hiddenRemote, hiddenLocal, unavailableReasons };
  }, [remoteAgent, deviceId, remoteProviders.providers, remoteAgentDevices, homeDeviceId, homeDeviceProviders.providers,
    localProviders.providers, localProviderGroups, remoteDeviceCatalogs,
    remoteAgentDeviceId, currentProviderIdProp, remoteDisable, remoteProviderGroups.hidden, remoteProviderGroups.groups, t]);
  const remoteAgentGroups = useMemo(() => {
    if (!remoteProviderAgentDevices) return [];
    return remoteProviderAgentDevices.flatMap((device) => {
      const catalog = remoteDeviceCatalogs.get(device.deviceId);
      const shared = catalog
        ? remoteAgentProviders(catalog.providers).filter(
          (provider) => !remoteProviderGroups.hidden.has(remoteProviderEntryKey(device.deviceId, provider.id))
            && (!remoteDisable.isDisabled(device.deviceId, provider.id)
              || (remoteAgentDeviceId === device.deviceId && currentProviderIdProp === provider.id)),
        )
        : [];
      if (shared.length === 0 && isProviderShareAgentDeviceId(device.deviceId)
        && (!catalog || catalog.loading || catalog.error || catalog.providers.length === 0)) {
        return [{ deviceId: device.deviceId, providers: [], providerIds: [shareProviderIdOfDevice(device, receivedShares)], entries: [] }];
      }
      if (!catalog || shared.length === 0) return [];
      const entries = unifiedModelEntries({
        providers: shared,
        isVisible: (providerId, model, agent) =>
          isDeviceModelVisible(catalog.modelVisibilityOverrides, agent, providerId, model),
        includePaymentRequired: true,
        includeHiddenProviders: true,
        scope: 'draft',
      });
      const hiddenThere = new Set(shared.filter((provider) => provider.hidden === true).map((provider) => provider.id));
      const providerIds = [...new Set(entries.map((entry) => entry.providerId))].filter(
        (providerId) =>
          !runLocationFold.hiddenRemote.has(remoteProviderEntryKey(device.deviceId, providerId)) &&
          ((!hiddenThere.has(providerId) && !remoteDisable.isHidden(device.deviceId, providerId)) ||
            (remoteAgentDeviceId === device.deviceId && currentProviderIdProp === providerId)),
      );
      if (entries.length > 0) return [{ deviceId: device.deviceId, providers: shared, providerIds, entries }];
      if (isProviderShareAgentDeviceId(device.deviceId) && shared.length > 0) {
        const listed = shared.map((provider) => provider.id).filter((providerId) =>
          !runLocationFold.hiddenRemote.has(remoteProviderEntryKey(device.deviceId, providerId))
          && ((!hiddenThere.has(providerId) && !remoteDisable.isHidden(device.deviceId, providerId))
            || (remoteAgentDeviceId === device.deviceId && currentProviderIdProp === providerId)));
        if (listed.length > 0) return [{ deviceId: device.deviceId, providers: shared, providerIds: listed, entries: [] }];
      }
      return [];
    });
  }, [remoteProviderAgentDevices, remoteDeviceCatalogs, remoteProviderGroups, runLocationFold, remoteDisable, remoteAgentDeviceId, currentProviderIdProp,
    receivedShares, homeSourceRoutes]);
  useEffect(() => {
    if (!remoteAgent || !remoteBrowse || remoteBrowseTouched) return;
    if (!remoteAgentDevices?.some((device) => device.deviceId === remoteBrowse.deviceId)) return;
    if (remoteProviders.loading || (remoteProviders.error && !remoteProviders.unsupported)) return;
    const targetProviderId =
      remoteBrowse.providerId ??
      (remoteBrowse.deviceId === remoteAgentDeviceId ? (currentProviderIdProp ?? null) : null);
    const sharedProviders = remoteAgentProviders(remoteProviders.providers);
    const hasRemoteProvider = targetProviderId
      ? sharedProviders.some((provider) => provider.id === targetProviderId)
      : sharedProviders.length > 0;
    if (hasRemoteProvider) return;
    setRemoteBrowse(null);
  }, [
    remoteAgent,
    remoteAgentDevices,
    remoteAgentDeviceId,
    currentProviderIdProp,
    remoteBrowse,
    remoteBrowseTouched,
    remoteProviders.loading,
    remoteProviders.error,
    remoteProviders.unsupported,
    remoteProviders.providers,
  ]);
  const warmCapabilityKeysKey = useMemo(
    () => remoteAgentGroups
      .filter((group) => group.entries.length > 0)
      .map((group) => modelCatalogKey(group.deviceId, remoteAgent?.catalogHostDeviceId))
      .filter((key): key is string => !!key)
      .join('\n'),
    [remoteAgentGroups, remoteAgent?.catalogHostDeviceId],
  );
  useEffect(() => {
    if (!warmCapabilityKeysKey) return;
    for (const key of warmCapabilityKeysKey.split('\n')) {
      void prefetchDeviceCapabilities(key);
    }
  }, [warmCapabilityKeysKey]);
  const deviceModelGroupChoices = useMemo(
    () =>
      resolveModelSelectorDeviceGroups({
        devices: modelGroupsProp?.devices,
        remoteAgentGroups,
        pluginEngines: pluginEngines?.engines,
        active: effectiveModelGroupsActive,
      }),
    [modelGroupsProp?.devices, remoteAgentGroups, pluginEngines?.engines, effectiveModelGroupsActive],
  );
  const modelGroups = useMemo(
    () =>
      buildPanelModelGroups({
        modelGroups: modelGroupsProp,
        mergedSourceRoutesEnabled,
        devices: deviceModelGroupChoices,
      }),
    [modelGroupsProp, mergedSourceRoutesEnabled, deviceModelGroupChoices],
  );
  const modelGroupRows = useModelGroupPickerRows(modelGroups?.config ?? MODEL_GROUPS_DEFAULTS);
  const favoriteModelGroupCount = useFavoriteModelGroupCount(
    modelGroups?.config ?? MODEL_GROUPS_DEFAULTS,
    preferenceStore?.modelGroupFavorites?.items,
  );
  const localProviderUseEnabled = pickerOpen && !homeDeviceId && !remoteAgent?.catalogHostDeviceId && !deviceIdProp;
  const providerUseView = useProviderUseView(localProviderUseEnabled);
  const deviceLinkList = useDeviceLinkDeviceList();
  const deviceLinkAuthoritative = useDeviceLinkDeviceListAuthoritative();
  const unavailableViaSources = useMemo(
    () => (localProviderUseEnabled
      ? buildUnavailableViaSources({
          view: providerUseView,
          deviceList: deviceLinkList,
          authoritative: deviceLinkAuthoritative,
          t,
        })
      : []),
    [localProviderUseEnabled, providerUseView, deviceLinkList, deviceLinkAuthoritative, t],
  );
  const remoteAgentUnavailableDeviceIds = useMemo(
    () =>
      (remoteAgentDevices ?? []).flatMap((device) => {
        if (isProviderShareAgentDeviceId(device.deviceId)) return [];
        const catalog = remoteDeviceCatalogs.get(device.deviceId);
        return !catalog || catalog.loading || catalog.error ? [device.deviceId] : [];
      }),
    [remoteAgentDevices, remoteDeviceCatalogs],
  );
  const hasRemoteAgent = remoteAgent !== undefined;
  const homeProviders = homeSourceRoutes.providers;
  const homeModelVisibilityOverrides = homeDeviceProviders.modelVisibilityOverrides;
  const remoteAgentLocalRailItems = useMemo(() => {
    if (!hasRemoteAgent) return undefined;
    void visibilityVersion;
    const checkHost = homeDeviceId
      ? (providerId: string, model: { id: string; defaultEnabled?: boolean }, agent: AgentKind) =>
          isDeviceModelVisible(homeModelVisibilityOverrides, agent, providerId, model)
      : (providerId: string, model: { id: string; defaultEnabled?: boolean }, agent: AgentKind) =>
          isModelEnabled(agent, providerId, model);
    const entries = unifiedModelEntries({
      providers: homeProviders.filter((provider) => !runLocationFold.hiddenLocal.has(provider.id)),
      isVisible: (providerId, model, agent) =>
        checkSourceRouteVisibility(providerId, model, agent, checkHost, 'home') ?? checkHost(providerId, model, agent),
      includePaymentRequired: true,
      scope: 'draft',
    });
    return buildUnifiedRail(entries, undefined, homeDeviceId ? undefined : localProviders.providerOrder);
  }, [
    hasRemoteAgent,
    homeDeviceId,
    homeProviders,
    homeModelVisibilityOverrides,
    localProviders.providerOrder,
    visibilityVersion,
    runLocationFold,
    checkSourceRouteVisibility,
  ]);
  const localGroupsApply = (remoteAgent ? true : !deviceId) && !homeDeviceId && !mixedCatalog;
  const withLocalGroupSize = useCallback(
    (providerId: string, label: string): string => {
      const config = localGroupsApply ? localProviderGroups[providerId] : undefined;
      return config
        ? t('newChat.modelSelector.unified.providerGroupLabel', {
          provider: label,
          group: t('settings.providers.remote.groupBadge', { count: providerGroupDeviceCount(config.members) }),
        })
        : label;
    },
    [localGroupsApply, localProviderGroups, t],
  );
  const remoteAgentLocalLabel = useCallback(
    (providerId: string): string => {
      const provider = homeProviders.find((entry) => entry.id === providerId);
      return withLocalGroupSize(providerId, provider ? providerDisplayName(provider, t) : providerId);
    },
    [homeProviders, t, withLocalGroupSize],
  );
  const remoteAgentLabelOf = useCallback(
    (targetDeviceId: string, providerId: string): string => {
      const device = remoteAgentDevices?.find((entry) => entry.deviceId === targetDeviceId);
      if (!providerId) return deviceDisplayName(targetDeviceId, device?.name);
      const provider = remoteAgentGroups
        .find((group) => group.deviceId === targetDeviceId)
        ?.providers.find((entry) => entry.id === providerId);
      const groupMembers = remoteProviderGroups.groups.get(remoteProviderEntryKey(targetDeviceId, providerId))?.members;
      const groupSize = groupMembers ? providerGroupDeviceCount(groupMembers) : readProviderShareGroupSize(provider);
      const values = {
        provider: provider ? providerDisplayName(provider, t) : providerId,
        device: deviceDisplayName(targetDeviceId, device?.name),
      };
      return groupSize != null
        ? t('newChat.modelSelector.unified.railRemoteProviderGroup', {
          ...values,
          group: t('settings.providers.remote.groupBadge', { count: groupSize }),
        })
        : t('newChat.modelSelector.unified.railRemoteProvider', values);
    },
    [remoteAgentDevices, remoteAgentGroups, remoteProviderGroups, t],
  );
  const selfDeviceId = remoteAgent?.selfDeviceId ?? null;
  const currentAgentDeviceId = remoteAgent?.currentAgentDeviceId ?? null;
  const { clientMode: hostClientMode, agentDeviceUnavailable, providerGroupsUnavailable } = useHostClientTargets();
  const selectsTaskRoute = purpose === 'chat' || purpose === 'task-config' || purpose === 'im-config'
    || purpose === 'one-shot' || purpose === 'route-source';
  const sourceBlockedReason = useCallback(
    (targetDeviceId: string | null, providerId: string): string | undefined => {
      if (homeDeviceId) return undefined;
      if (targetDeviceId) {
        if (allowHostOwnDevice && hostRemoteTargetKindOfAgentDevice(targetDeviceId) === 'device') return undefined;
        return targetDeviceId === selfDeviceId || targetDeviceId === currentAgentDeviceId
          ? undefined
          : agentDeviceUnavailable(targetDeviceId) ?? undefined;
      }
      return providerGroupsUnavailable && localGroupsApply && localProviderGroups[providerId]
        ? providerGroupsUnavailable
        : undefined;
    },
    [selfDeviceId, homeDeviceId, currentAgentDeviceId, allowHostOwnDevice, agentDeviceUnavailable, providerGroupsUnavailable, localGroupsApply, localProviderGroups],
  );
  const providerGroupUsage = useCallback<ProviderGroupUsageOf>(
    (directoryDeviceId, providerId) => {
      if (mixedCatalog) return null;
      let config: ProviderGroupConfig | undefined;
      if (directoryDeviceId !== null) {
        config = remoteProviderGroups.groups.get(remoteProviderEntryKey(directoryDeviceId, providerId));
      } else if (homeDeviceId) {
        config = remoteProviderGroups.groups.get(remoteProviderEntryKey(homeDeviceId, providerId));
      } else if (remoteAgent || !deviceIdProp) {
        config = localProviderGroups[providerId];
      }
      if (!config) return null;
      if (!taskStarted || !currentProviderId) return { kind: 'unassigned' };
      if (boundEntry && !(boundEntry.deviceId === directoryDeviceId && boundEntry.providerId === providerId)) {
        return { kind: 'unassigned' };
      }
      const member = providerGroupMemberOfRoute(
        config,
        directoryDeviceId,
        { agentDeviceId: remoteAgentDeviceId, providerId: currentProviderId },
        homeDeviceId ?? selfDeviceId,
      );
      if (!member) return { kind: 'unassigned' };
      const location = member.agentDeviceId;
      if (location === null) {
        const provider = (homeDeviceId ? homeDeviceProviders.providers : localProviders.providers).find(
          (entry) => entry.id === member.providerId,
        );
        return {
          kind: 'running',
          deviceName: homeDeviceId ? deviceDisplayName(homeDeviceId, remoteAgent?.homeDeviceName) : null,
          usage: provider ? { provider, scope: { deviceId: homeDeviceId ?? null } } : null,
        };
      }
      const deviceName = deviceDisplayName(location, remoteAgentDevices?.find((device) => device.deviceId === location)?.name);
      if (isProviderShareAgentDeviceId(location)) return { kind: 'running', deviceName, usage: null };
      const provider = remoteDeviceCatalogs
        .get(location)
        ?.providers.find((entry) => entry.id === member.providerId);
      return {
        kind: 'running',
        deviceName,
        usage: provider ? { provider, scope: { deviceId: location } } : null,
      };
    },
    [
      mixedCatalog,
      remoteProviderGroups,
      homeDeviceId,
      remoteAgent,
      deviceIdProp,
      localProviderGroups,
      taskStarted,
      currentProviderId,
      boundEntry,
      remoteAgentDeviceId,
      selfDeviceId,
      homeDeviceProviders.providers,
      localProviders.providers,
      remoteAgentDevices,
      remoteDeviceCatalogs,
    ],
  );

  useEffect(() => {
    if (!unifiedPanel || deviceId || mixedCatalog || unifiedSelectionPolicy === 'official') return;
    const entries = unifiedModelEntries({
      providers,
      ...(unifiedAgents ? { agents: unifiedAgents } : {}),
      isVisible: unifiedIsVisible,
      ...(unifiedExcludeProvider ? { excludeProvider: unifiedExcludeProvider } : {}),
      ...(unifiedExcludeModel ? { excludeModel: unifiedExcludeModel } : {}),
      scope: unifiedScope,
    });
    for (const entry of entries) {
      const provider = providers.find((item) => item.id === entry.providerId);
      if (!provider) continue;
      const markedAgents = entry.candidates.filter((agent) => {
        const wireId = entry.capabilities[agent]?.wireModelId ?? entry.modelId;
        const marked = getModel(provider, wireId, agent)?.newSessionDefault;
        return Array.isArray(marked) && marked.includes(agent as 'claude-code' | 'codex');
      });
      if (markedAgents.length === 0) continue;
      const markedAgent = markedAgents.includes(entry.recommended)
        ? entry.recommended
        : markedAgents[0]!;
      const stored = resolveStoredIdentity(entry.providerId, entry.modelId);
      if (isSourceRouteProviderId(entry.providerId) && !stored) continue;
      seedDefaultFavorite({
        providerId: stored?.providerId ?? entry.providerId,
        modelId: stored?.modelId ?? entry.modelId,
        agent: markedAgent === 'claude-code' ? 'cc' : markedAgent === 'codex' ? 'codex' : 'pi',
      });
      break;
    }
  }, [
    providers,
    resolveStoredIdentity,
    mixedCatalog,
    unifiedPanel,
    deviceId,
    unifiedIsVisible,
    unifiedExcludeProvider,
    unifiedExcludeModel,
    unifiedScope,
    unifiedAgentsKey,
    unifiedSelectionPolicy,
  ]);

  const visibleModels = useMemo(
    () =>
      selectVisibleModels({
        agentKind,
        deviceId,
        providers,
        deviceCcModels: cc.capabilities?.availableModels ?? [],
        deviceCodexModels: codex.capabilities?.availableModels ?? [],
        devicePiModels: pi.capabilities?.availableModels ?? [],
        excludeSubscriptionDirect,
        excludeChatBridgedCodex,
      }),
    [
      agentKind,
      deviceId,
      providers,
      cc.capabilities,
      codex.capabilities,
      pi.capabilities,
      excludeSubscriptionDirect,
      excludeChatBridgedCodex,
    ],
  );

  const currentModel = visibleModels.find((m) => m.id === modelId);

  const currentAgentKind: AgentKind | null = useMemo(() => {
    if (agentKind) return agentKind;
    if (!currentModel) return null;
    return resolveVisibleModelAgentKind({
      modelId: currentModel.id,
      agentKind,
      ccModels: cc.capabilities?.availableModels ?? [],
      codexModels: codex.capabilities?.availableModels ?? [],
      piModels: pi.capabilities?.availableModels ?? [],
      providers,
    });
  }, [agentKind, cc.capabilities, codex.capabilities, pi.capabilities, currentModel, providers]);

  const remoteClaudeSession = !!remoteAgent && actualRoute
    && (sessionEngineFilter?.currentAgent ?? currentAgentKind) === 'claude-code';
  const devices = remoteClaudeSession && pickerOpen ? readDeviceLinkDeviceList() : null;
  const remoteWindowNoticeOf = remoteClaudeSession
    ? (entry: UnifiedModelEntry, config: UnifiedRowConfig, rowDeviceId: string | null): ReactNode => {
        if (config.agent !== 'claude-code') return undefined;
        const capability = entry.capabilities['claude-code'];
        if (!capability) return undefined;
        const merged = sourceRoutes.hit(entry.providerId, capability.wireModelId);
        const supplier = merged ? merged.candidate.agentDeviceId : rowDeviceId;
        if (!supplier || supplier === homeDeviceId
          || isProviderShareAgentDeviceId(supplier) || isScopedPeer(supplier)) return undefined;
        const catalog = merged
          ? smartRouting.sourceRouteRemoteCatalogs.get(modelCatalogKey(supplier, routingMode.sourceRouteCatalogHostId)!)
          : supplier === deviceId ? remoteProviders : remoteDeviceCatalogs.get(supplier);
        const verified = !catalog?.providerContinuity?.stale && capability.contextWindowVerified
          && Number.isFinite(capability.contextWindow) && capability.contextWindow > 0;
        if (verified) return undefined;
        const versions = remoteModelVersionMismatch(devices, homeDeviceId, supplier);
        return (
          <>
            <span>{t('newChat.modelSelector.unified.windowUnverified')}</span>
            {versions && ' · '}
            {versions && <span>{t('chat.errorBanner.remoteModelVersions', versions)}</span>}
          </>
        );
      }
    : undefined;

  const effortMeta = useMemo(() => {
    const levels =
      currentAgentKind === 'claude-code'
        ? (cc.capabilities?.effortLevels ?? [])
        : currentAgentKind === 'codex'
          ? (codex.capabilities?.effortLevels ?? [])
          : currentAgentKind === 'pi'
            ? (pi.capabilities?.effortLevels ?? [])
            : [];
    return new Map(levels.map((e) => [e.id, e.displayName]));
  }, [currentAgentKind, cc.capabilities, codex.capabilities, pi.capabilities]);
  const effortLabelFor = (m: RowModel, e: Effort) => modelEffortLabel(t, m, e, effortMeta.get(e));
  const compactEffortLabelFor = (m: RowModel, e: Effort) =>
    modelCompactEffortLabel(resolvedTranslationLanguage(i18n), t, m, e, effortMeta.get(e));

  const hasFastModeCap = useMemo(() => {
    if (currentAgentKind === 'claude-code') return !!cc.capabilities?.hasFastMode;
    if (currentAgentKind === 'codex') return !!codex.capabilities?.hasFastMode;
    if (currentAgentKind === 'pi') return !!pi.capabilities?.hasFastMode;
    return false;
  }, [currentAgentKind, cc.capabilities, codex.capabilities, pi.capabilities]);
  const sourcesEnabled = !!onProviderChange;
  const connected = useMemo(() => {
    if (!sourcesEnabled || !currentAgentKind) return [];
    const candidates = connectedProvidersForAgent(providers, currentAgentKind);
    return filterChatBridgedCodexProviders(
      candidates,
      currentAgentKind,
      excludeChatBridgedCodex === true,
    );
  }, [sourcesEnabled, providers, currentAgentKind, excludeChatBridgedCodex]);
  const effectiveCurrentAgentKind =
    pendingManagedRoute && modelGroupsProp?.managedMeta?.isSourceRoute && isSourceRouteProviderId(currentProviderId)
      ? (pendingSourceRouteAgent ?? currentAgentKind)
      : currentAgentKind;
  const activeSourceId = useMemo(
    () =>
      effectiveCurrentAgentKind
        ? resolveCurrentSourceId(providers, currentProviderId, shownModelId, effectiveCurrentAgentKind)
        : null,
    [providers, currentProviderId, shownModelId, effectiveCurrentAgentKind, resolveCurrentSourceId],
  );
  const currentModelProvider = useMemo(
    () =>
      activeSourceId ? providers.find((provider) => provider.id === activeSourceId) : undefined,
    [activeSourceId, providers],
  );
  const currentCatalogModel =
    currentModelProvider && currentAgentKind
      ? getModel(currentModelProvider, shownModelId, currentAgentKind)
      : undefined;
  const isCurrentModelHidden =
    !browsing &&
    !!currentAgentKind &&
    !!currentModelProvider &&
    (deviceId
      ? !isDeviceModelVisible(
          remoteProviders.modelVisibilityOverrides,
          currentAgentKind,
          currentModelProvider.id,
          { id: modelId, defaultEnabled: currentCatalogModel?.defaultEnabled },
        )
      : !isModelEnabled(currentAgentKind, currentModelProvider.id, {
          id: modelId,
          defaultEnabled: currentCatalogModel?.defaultEnabled,
        }));

  const fastEditable = (providerId: string | null, m: RowModel): boolean => {
    if (!onFastModeChange || !hasFastModeCap || !currentAgentKind) return false;
    const provider = providers.find((p) => p.id === (providerId ?? activeSourceId));
    return modelSupportsFastMode(provider, m.id, currentAgentKind);
  };

  const pricePresentationOf = (
    providerId: string | null,
    id: string,
    agentOverride?: AgentKind | null,
  ) => {
    if (deviceId) return null;
    const priceAgentKind = agentOverride === undefined ? currentAgentKind : agentOverride;
    const effectiveProviderId =
      providerId ??
      (priceAgentKind
        ? resolveCurrentSourceId(providers, currentProviderId, id, priceAgentKind)
        : null);
    return resolveModelPricePresentation({
      providerId: effectiveProviderId,
      modelId: id,
      agent: priceAgentKind,
      providers,
      gatewayPricing,
      referencePricing,
    });
  };
  const subscriptionDirectDisabledReason = (id: string): string | null => {
    if (!excludeSubscriptionDirect || !isSubscriptionDirectModel(id)) return null;
    return id.startsWith(CHATGPT_MODEL_PREFIX)
      ? t('newChat.modelSelector.subscriptionDirectDisabled.chatgpt')
      : id.startsWith(XAI_MODEL_PREFIX)
        ? t('newChat.modelSelector.subscriptionDirectDisabled.xai')
        : t('newChat.modelSelector.subscriptionDirectDisabled.generic');
  };
  const modelDisabledOf = (provider: ProviderView | null, id: string, rowAgent?: AgentKind): boolean => {
    if (!deviceId) {
      if (subscriptionDirectDisabledReason(id)) return true;
      if (isCustomRoutedProvider(provider)) return false;
      if (provider?.id === 'xd' && canReadKey === false) return !provider.connected;
      return isCodexGatewayWireModel(id) && !hasSavedKey;
    }
    if (remoteModelListStatus !== 'ready') return true;
    if (remoteProviders.unsupported) return false;
    const rowAgentKind = rowAgent ?? resolveVisibleModelAgentKind({
      modelId: id,
      agentKind,
      ccModels: cc.capabilities?.availableModels ?? [],
      codexModels: codex.capabilities?.availableModels ?? [],
      piModels: pi.capabilities?.availableModels ?? [],
      providers,
    });
    if (!rowAgentKind) return true;
    if (rowAgentKind === 'pi' && !pi.capabilities && isOptionalRemotePiUnavailable(pi.error)) return true;
    const candidates = provider ? [provider] : providers;
    return !candidates.some(
      (provider) =>
        provider.connected &&
        !provider.suspended &&
        provider.agents.includes(rowAgentKind) &&
        provider.routing?.[rowAgentKind]?.disabled !== true &&
        providerOffersModel(provider, id, rowAgentKind) &&
        getModel(provider, id, rowAgentKind)?.disabled !== true,
    );
  };

  const sectionProviders = useMemo(() => {
    if (!currentAgentKind || !activeSourceId) return connected;
    if (connected.some((p) => p.id === activeSourceId)) return connected;
    const actual = providers.find((p) => p.id === activeSourceId);
    if (!actual?.connected || !actual.agents.includes(currentAgentKind)) return connected;
    return [...connected, actual];
  }, [connected, providers, activeSourceId, currentAgentKind]);
  const orderedSectionProviders = useMemo(
    () =>
      deviceId
        ? sectionProviders
        : applyProviderOrder(sectionProviders, localProviders.providerOrder),
    [deviceId, localProviders.providerOrder, sectionProviders],
  );
  const suspendedActiveSourceId = sectionProviders === connected ? null : activeSourceId;
  const sections = useMemo(() => {
    if (!sourcesEnabled || !currentAgentKind) return null;
    if (sectionProviders.length === 0) return null;
    const restrictSuspended = (pid: string, mid: string): boolean =>
      !(suspendedActiveSourceId && pid === suspendedActiveSourceId && mid !== modelId);
    return buildProviderSections({
      providers: orderedSectionProviders,
      agent: currentAgentKind,
      selectedModelId: modelId,
      selectedProviderId: activeSourceId,
      isVisible: deviceId
        ? (pid, mid) => {
            if (!restrictSuspended(pid, mid)) return false;
            const p = sectionProviders.find((x) => x.id === pid);
            const cat = p ? getModel(p, mid, currentAgentKind) : undefined;
            return isDeviceModelVisible(
              remoteProviders.modelVisibilityOverrides,
              currentAgentKind,
              pid,
              { id: mid, defaultEnabled: cat?.defaultEnabled },
            );
          }
        : (pid, mid) => {
            if (!restrictSuspended(pid, mid)) return false;
            const p = sectionProviders.find((x) => x.id === pid);
            const cat = p ? getModel(p, mid, currentAgentKind) : undefined;
            return isModelEnabled(currentAgentKind, pid, {
              id: mid,
              defaultEnabled: cat?.defaultEnabled,
            });
          },
      includePaymentRequired: true,
    }).map((section) => ({
      ...section,
      models: section.models.filter((model) => matchesModelName(model, query, t)),
    })).filter((section) => section.models.length > 0);
  }, [
    sourcesEnabled,
    sectionProviders,
    orderedSectionProviders,
    suspendedActiveSourceId,
    currentAgentKind,
    modelId,
    activeSourceId,
    t,
    query,
    visibilityVersion,
    deviceId,
    remoteProviders.modelVisibilityOverrides,
  ]);

  const flatModels = useMemo(() => {
    if (sections) return null;
    const q = query.trim().toLowerCase();
    const base =
      browsing && agentKind
        ? visibleModels.filter((m) => sourcesForModel(providers, m.id, agentKind).length > 0)
        : visibleModels;
    const selectableIds = deviceId
      ? remoteProviders.modelVisibilityOverrides === undefined && !filterRemoteInvocationOnly
        ? null
        : new Set(
            (agentKind ? [agentKind] : (['claude-code', 'codex', 'pi'] as const)).flatMap((agent) =>
              visibleModelUnion(providers, agent, (providerId, model) =>
                remoteProviders.modelVisibilityOverrides === undefined
                  ? true
                  : isDeviceModelVisible(
                      remoteProviders.modelVisibilityOverrides,
                      agent,
                      providerId,
                      model,
                    ),
              ).map((model) => model.id),
            ),
          )
      : new Set(
          (agentKind ? [agentKind] : (['claude-code', 'codex', 'pi'] as const)).flatMap((agent) =>
            visibleModelUnion(providers, agent, (providerId, model) =>
              isModelEnabled(agent, providerId, model),
            ).map((model) => model.id),
          ),
        );
    const selectable = selectableIds
      ? base.filter(
          (model) => selectableIds.has(model.id) || (isCurrentModelHidden && model.id === modelId),
        )
      : base;
    if (!q) return selectable;
    return selectable.filter(
      (m) => matchesModelName(m, q, t),
    );
  }, [
    sections,
    visibleModels,
    t,
    query,
    browsing,
    agentKind,
    providers,
    deviceId,
    isCurrentModelHidden,
    modelId,
    visibilityVersion,
    remoteProviders.modelVisibilityOverrides,
    filterRemoteInvocationOnly,
  ]);

  const isSelectedRow = (providerId: string | null, id: string): boolean =>
    !browsing && id === modelId && (providerId === null || providerId === activeSourceId);

  const fastOnOf = (providerId: string | null, m: RowModel): boolean | 'ultrafast' => {
    if (!fastEditable(providerId, m)) return false;
    if (isSelectedRow(providerId, m.id)) return fastMode;
    if (!currentAgentKind || !providerId) return false;
    return modelMemory?.getFast(currentAgentKind, providerId, m.id) ?? false;
  };

  const rowEffortOf = (providerId: string | null, m: RowModel): Effort | null => {
    if (!m.efforts || m.efforts.length === 0) return null;
    if (isSelectedRow(providerId, m.id)) {
      return m.efforts.includes(effort) ? effort : (m.defaultEffort ?? m.efforts[0]);
    }
    const pe =
      currentAgentKind && providerId
        ? modelMemory?.getEffort(currentAgentKind, providerId, m.id)
        : undefined;
    const cand = pe ?? m.defaultEffort ?? undefined;
    return cand && m.efforts.includes(cand) ? cand : (m.defaultEffort ?? m.efforts[0] ?? null);
  };

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      const previousSelection = previousSelectionRef.current;
      const selectionChanged =
        previousSelection !== null &&
        (previousSelection.modelId !== modelId || previousSelection.sourceId !== activeSourceId);
      previousSelectionRef.current = { modelId, sourceId: activeSourceId };
      if (selectionChanged) {
        flashScrollbar(el);
        return;
      }
      const sel = el.querySelector<HTMLElement>('[data-model-selected="true"]');
      if (sel) {
        const listRect = el.getBoundingClientRect();
        const selectedRect = sel.getBoundingClientRect();
        const delta =
          selectedRect.top < listRect.top
            ? selectedRect.top - listRect.top
            : selectedRect.bottom > listRect.bottom
              ? selectedRect.bottom - listRect.bottom
              : 0;
        const next = Math.max(0, el.scrollTop + delta);
        if (Math.abs(delta) > 1 && next !== el.scrollTop) {
          suppressScrollDismissRef.current = true;
          el.scrollTop = next;
        }
      }
      flashScrollbar(el);
    });
    return () => cancelAnimationFrame(raf);
  }, [sections, flatModels, modelId, activeSourceId]);

  const handleRowSelect = (
    providerId: string | null,
    id: string,
    dismiss = true,
    effortOverride?: Effort,
    fastOverride?: boolean | 'ultrafast',
  ): void | boolean | Promise<void | boolean> => {
    if (interactionDisabled) return false;
    const dismissAfterSelection = () => {
      if (!dismiss) return;
      closeOptionsPanel();
      onDismiss?.();
    };
    if (browsing && agentSwitch) {
      enqueueAgentSwitch(
        browseVendor === 'codex' ? 'codex' : browseVendor === 'pi' ? 'pi' : 'claude-code',
        id,
        providerId,
      );
      dismissAfterSelection();
      return;
    }
    const selectedModel = sections
      ? sections
          .find((section) => section.provider.id === providerId)
          ?.models.find((m) => m.id === id)
      : flatModels?.find((m) => m.id === id);
    const reconciledEffort =
      effortOverride ??
      (selectedModel ? (rowEffortOf(providerId, selectedModel) ?? '') : undefined);
    const writeProvider = dismiss ? onProviderChange : (onProviderConfigure ?? onProviderChange);
    const writeModel = dismiss ? onModelChange : (onModelConfigure ?? onModelChange);
    if (isSelectedRow(providerId, id)) {
      let reselectApplied: void | boolean | Promise<void | boolean> = undefined;
      if (reselectEmitsChange) {
        if (sections && providerId) {
          reselectApplied = fastOverride !== undefined
            ? writeProvider?.(providerId, id, reconciledEffort, fastOverride)
            : writeProvider?.(providerId, id, reconciledEffort);
        } else {
          reselectApplied = writeModel(id);
        }
      }
      dismissAfterSelection();
      return reselectApplied;
    }
    if (sections && providerId) {
      const applied =
        fastOverride !== undefined
          ? writeProvider?.(providerId, id, reconciledEffort, fastOverride)
          : writeProvider?.(providerId, id, reconciledEffort);
      dismissAfterSelection();
      return applied;
    }
    const applied = writeModel(id);
    dismissAfterSelection();
    return applied;
  };

  const runLiveWrite = async (
    call: () => void | boolean | Promise<void | boolean>,
  ): Promise<boolean> => {
    try {
      return (await call()) !== false;
    } catch {
      return false;
    }
  };

  const applyLiveRowConfig = async (
    targetEffort: Effort | undefined,
    targetFast: boolean | 'ultrafast',
  ): Promise<boolean> => {
    const previousEffort = effort;
    let effortWritten = false;
    if (targetEffort && targetEffort !== previousEffort) {
      if (!(await runLiveWrite(() => onEffortChange(targetEffort)))) return false;
      effortWritten = true;
    }
    if (onFastModeChange && targetFast !== (fastMode ?? false)) {
      const fastChange = onFastModeChange;
      if (!(await runLiveWrite(() => fastChange(targetFast)))) {
        if (effortWritten) await runLiveWrite(() => onEffortChange(previousEffort));
        return false;
      }
    }
    return true;
  };

  const applyUnifiedSessionSelect = async (args: {
    providerId: string;
    wireModelId: string;
    effort: Effort | undefined;
    config: UnifiedSelectedRow;
    dismiss?: boolean;
  }): Promise<boolean> => {
    const anchor = args.config.favoriteUid
      ? {
          uid: args.config.favoriteUid,
          wireModelId: args.wireModelId,
          engine: args.config.engine,
          providerId: args.providerId,
        }
      : null;
    const liveAgentKind = sessionEngineFilter?.currentAgent ?? currentAgentKind;
    if (
      anchor &&
      !reselectEmitsChange &&
      !pluginEngines?.active &&
      !effectiveModelGroupsActive &&
      !modelGroupsProp?.managedMeta &&
      isSelectedRow(args.providerId, args.wireModelId) &&
      liveAgentKind !== null &&
      vendorKeyToAgentKind(args.config.engine) === liveAgentKind
    ) {
      if (!(await applyLiveRowConfig(args.effort, args.config.fast))) return false;
      onSessionFavoriteAnchorChange?.(anchor);
      if (args.dismiss !== false) {
        closeOptionsPanel();
        onDismiss?.();
      }
      return true;
    }
    const dismissGeneration = dismissGenerationRef?.current;
    const applied = await runLiveWrite(async () => {
      const providerWriter =
        args.dismiss === false ? (onProviderConfigure ?? onProviderChange) : onProviderChange;
      if (providerWriter) {
        return providerWriter(args.providerId, args.wireModelId, args.effort ?? '', args.config.fast);
      }
      const modelWriter = args.dismiss === false ? (onModelConfigure ?? onModelChange) : onModelChange;
      if ((await modelWriter(args.wireModelId)) === false) return false;
      return applyLiveRowConfig(args.effort, args.config.fast);
    });
    if (!applied) return false;
    onSessionFavoriteAnchorChange?.(anchor);
    if (args.dismiss !== false && (!dismissGenerationRef || dismissGenerationRef.current === dismissGeneration)) {
      closeOptionsPanel();
      onDismiss?.();
    }
    return true;
  };
  const editingModel: RowModel | null = useMemo(() => {
    if (!editing) return null;
    if (sections) {
      const sec = sections.find((s) => s.provider.id === editing.providerId);
      return sec?.models.find((m) => m.id === editing.modelId) ?? null;
    }
    return flatModels?.find((m) => m.id === editing.modelId) ?? null;
  }, [editing, sections, flatModels]);

  useEffect(() => {
    if (!optionsPanelUsesLayoutPositioning || !editing) return;
    if (!editingModel || (optionsAnchor !== null && !optionsAnchor.isConnected)) {
      const anchorDetached = optionsAnchor !== null && !optionsAnchor.isConnected;
      if (anchorDetached) {
        detachedAnchorRecoveryRef.current = editing;
      }
      closeOptionsPanel();
    }
  }, [closeOptionsPanel, editing, editingModel, optionsAnchor, optionsPanelUsesLayoutPositioning]);

  const connectedOptionsAnchor = optionsAnchor?.isConnected ? optionsAnchor : null;

  const editingIsActive =
    !browsing &&
    !!editing &&
    editing.modelId === modelId &&
    (editing.providerId === null || editing.providerId === activeSourceId);
  const editingProviderId = editing?.providerId ?? null;
  const inactiveProviderCanSelectEffort =
    !editingIsActive && !!editingProviderId && !!onProviderChange;
  const inactiveProviderHasMemory =
    !editingIsActive && !!modelMemory && !!currentAgentKind && !!editingProviderId;
  const canConfigure =
    !interactionDisabled &&
    configurationEnabled === true &&
    !!editingModel &&
    (editingIsActive || inactiveProviderCanSelectEffort || inactiveProviderHasMemory);
  const editShowFast =
    canConfigure &&
    (editingIsActive || inactiveProviderHasMemory) &&
    !!editingModel &&
    fastEditable(editingProviderId, editingModel);
  const editThinkingToggle =
    canConfigure && currentAgentKind === 'pi' && editingModel?.thinkingToggle === true;
  const editHasEfforts =
    canConfigure && ((editingModel?.displayEfforts ?? editingModel?.efforts)?.length ?? 0) > 0 && !editThinkingToggle;

  const editEffortValue: Effort | null = editingModel
    ? rowEffortOf(editingProviderId, editingModel)
    : null;
  const editFastValue: boolean | 'ultrafast' = editingModel
    ? editingIsActive
      ? fastMode
      : ((currentAgentKind && editingProviderId
          ? modelMemory?.getFast(currentAgentKind, editingProviderId, editingModel.id)
          : undefined) ?? false)
    : false;

  const handleEditEffort = (e: Effort) => {
    if (interactionDisabled || !editing || !editingModel) return;
    if (editingIsActive) {
      onEffortChange(e);
    } else {
      if (currentAgentKind && editing.providerId) {
        modelMemory?.setEffort(currentAgentKind, editing.providerId, editingModel.id, e);
      }
      bump();
      handleRowSelect(editing.providerId, editingModel.id, false, e);
    }
  };
  const handleEditFast = (enabled: boolean) => {
    if (interactionDisabled || !editing || !editingModel) return;
    if (editingIsActive) {
      void onFastModeChange?.(enabled);
    } else {
      if (currentAgentKind && editing.providerId) {
        modelMemory?.setFast(currentAgentKind, editing.providerId, editingModel.id, enabled);
      }
      handleRowSelect(editing.providerId, editingModel.id, false);
    }
    bump();
  };

  const editingProvider = useMemo(() => {
    if (!editingModel || !currentAgentKind) return undefined;
    const providerId =
      editingProviderId ??
      resolveCurrentSourceId(providers, currentProviderId, editingModel.id, currentAgentKind);
    return providerId ? providers.find((provider) => provider.id === providerId) : undefined;
  }, [
    editingModel,
    currentAgentKind,
    editingProviderId,
    providers,
    currentProviderId,
    resolveCurrentSourceId,
  ]);
  const editingDisplayPricingModel = editingProvider && editingModel && currentAgentKind
    ? findCatalogModel(editingProvider, editingModel.id, currentAgentKind, { exact: true }) : undefined;
  const editingPricePresentation = editingModel
    ? pricePresentationOf(editingProvider?.id ?? editingProviderId, editingModel.id)
    : null;
  const editingCodexCompatibilityProtocol = editingProvider
    ? resolveCodexCompatibilityWireProtocol(editingProvider, currentAgentKind, editingModel)
    : null;
  const editingDiscount =
    editingPricePresentation?.kind === 'priced' ? editingPricePresentation.discount : undefined;
  const editingPromotionLabel =
    editingPricePresentation?.kind === 'free'
      ? t('newChat.modelSelector.pricing.free')
      : editingDiscount !== undefined
        ? t(
            'newChat.modelSelector.pricing.discount',
            modelPriceDiscountLabelValues(editingDiscount),
          )
        : null;

  const editingDescription = editingModel ? localizedModelDescription(editingModel, t) : undefined;
  const configPanel = editingModel ? (
    <div
      ref={configHighlightRef}
      role="group"
      aria-label={`${localizedModelName(editingModel.displayName, t)} ${t('newChat.modelSelector.options')}`}
      {...menuPanelAttrs}
      className="relative flex flex-col gap-0.5"
    >
      <MenuHighlightLayer />
      <div {...menuSkipAttrs} className="flex flex-col gap-1 px-2 py-1.5">
        <span className="min-w-0 text-14 font-medium text-[var(--model-item-text)]">
          {localizedModelName(editingModel.displayName, t)}
        </span>
        {editingDescription && (
          <span className="line-clamp-2 text-12 font-normal leading-[1.4] text-[var(--text-secondary)]">
            {editingDescription}
          </span>
        )}
      </div>
      {(editShowFast || editHasEfforts || editThinkingToggle) && (
        <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />
      )}
      {editShowFast && (
        <div {...menuSkipAttrs} className="px-0.5">
          <FastModeToggle
            enabled={!!editFastValue}
            onToggle={() => handleEditFast(!editFastValue)}
            hideIcon
            accentVar="var(--text-primary)"
            thumbVar="var(--surface-on-card)"
          />
        </div>
      )}
      {editShowFast && (editHasEfforts || editThinkingToggle) && (
        <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />
      )}
      {editThinkingToggle && editingModel && (
        <div {...menuSkipAttrs} className="px-0.5">
          <ThinkingToggle
            enabled={
              editingIsActive
                ? thinkingEnabled
                : currentAgentKind && editingProviderId
                  ? (modelMemory?.getThinking?.(
                      currentAgentKind,
                      editingProviderId,
                      editingModel.id,
                    ) ?? true)
                  : true
            }
            onToggle={() => {
              const next = editingIsActive
                ? !thinkingEnabled
                : !(currentAgentKind && editingProviderId
                    ? (modelMemory?.getThinking?.(
                        currentAgentKind,
                        editingProviderId,
                        editingModel.id,
                      ) ?? true)
                    : true);
              if (currentAgentKind && editingProviderId) {
                modelMemory?.setThinking?.(
                  currentAgentKind,
                  editingProviderId,
                  editingModel.id,
                  next,
                );
              }
              if (editingIsActive) void onThinkingChange?.(next);
              bump();
            }}
            label={t('newChat.modelSelector.thinking')}
            hideIcon
            accentVar="var(--text-primary)"
            thumbVar="var(--surface-on-card)"
          />
        </div>
      )}
      {editThinkingToggle && editHasEfforts && (
        <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />
      )}
      {editHasEfforts && (
        <>
          <div className="px-2 pb-0.5 pt-1">
            <span className="text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]">
              {t('newChat.modelSelector.effortLabel')}
            </span>
          </div>
          {(editingModel.displayEfforts ?? editingModel.efforts).map((e) => {
            const available = editingModel.efforts.includes(e);
            const selected = editEffortValue === e;
            return (
              <button
                type="button"
                key={e}
                disabled={!available}
                onClick={() => available && handleEditEffort(e)}
                role="option"
                aria-selected={selected}
                {...menuRowAttrs({ checked: selected, disabled: !available })}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'flex w-full items-center justify-between px-3 py-2 text-left',
                  selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
                  !available && 'cursor-not-allowed opacity-45',
                )}
              >
                {withMenuLabels(<span className="truncate">{effortLabelFor(editingModel, e)}</span>)}
                {selected && (
                  <Check size={15} className="ml-2 shrink-0 text-[var(--model-item-check)]" />
                )}
              </button>
            );
          })}
        </>
      )}
      {(editShowFast || editHasEfforts) && (
        <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />
      )}
      {editingDisplayPricingModel?.displayPricing && editingDisplayPricingModel.currency && (
        <div {...menuSkipAttrs} className="max-h-72 overflow-y-auto border-t border-[var(--model-dropdown-border)] pt-2.5">
          <DisplayPricingDetails model={editingDisplayPricingModel} />
        </div>
      )}
      {!editingDisplayPricingModel?.displayPricing && editingPricePresentation && (
        <>
          <div {...menuSkipAttrs} className="px-2 pb-1 pt-1">
            <div
              className={cn(
                'flex items-center gap-1.5 text-11 font-medium text-[var(--text-tertiary)]',
                editingPricePresentation.kind === 'priced' && 'mb-1.5',
              )}
            >
              <span>{t('newChat.modelSelector.pricing.title')}</span>
              {editingPromotionLabel && (
                <span data-model-tags className="ml-auto flex shrink-0 items-center">
                  <ModelPromotionBadge>{editingPromotionLabel}</ModelPromotionBadge>
                </span>
              )}
            </div>
            {editingPricePresentation.kind === 'priced' && (
              <>
                <div className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-12 leading-[1.4]">
                  {modelPriceDetailRows(
                    editingPricePresentation.current,
                    editingPricePresentation.original,
                  ).map((row) => (
                    <div key={row.kind} className="contents">
                      <span className="text-[var(--text-secondary)]">
                        {t(`newChat.modelSelector.pricing.${row.kind}`)}
                      </span>
                      <span className="flex items-center justify-end gap-1.5 tabular-nums">
                        <span className="text-[var(--model-item-text)]">{row.value}</span>
                        {row.originalValue && (
                          <span className="text-[var(--text-tertiary)] line-through">
                            {row.originalValue}
                          </span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
                <div className="mt-1.5 text-11 leading-[1.4] text-[var(--text-tertiary)]">
                  {editingPricePresentation.current.source === 'subscription-reference'
                    ? t('newChat.modelSelector.pricing.subscriptionEstimate')
                    : editingPricePresentation.current.approximate
                      ? t('newChat.modelSelector.pricing.fixedFx')
                      : t('newChat.modelSelector.pricing.perMillion')}
                </div>
              </>
            )}
          </div>
          <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />
        </>
      )}
      <div className="px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-11 font-normal leading-[1.4] text-[var(--text-tertiary)]">
          {editingProvider && (
            <span>
              {t('newChat.modelSelector.source.viaSource', {
                source: providerDisplayName(editingProvider, t),
              })}
            </span>
          )}
          {editingModel.contextWindow > 0 && (
            <span>
              {t('newChat.modelSelector.meta.context', {
                value: formatContextWindow(editingModel.contextWindow),
              })}
            </span>
          )}
          {editingModel.supportsFastMode && (
            <span>{t('newChat.modelSelector.meta.fastBadge')}</span>
          )}
        </div>
        {editingCodexCompatibilityProtocol && (
          <div className="mt-0.5 text-11 font-normal leading-[1.4] text-[var(--text-tertiary)]">
            {t('newChat.modelSelector.meta.codexCompatibilityMode')}
          </div>
        )}
      </div>
    </div>
  ) : null;

  const showPaymentRequired = () => {
    if (!confirmDialog) return;
    void confirmDialog
      .confirm({
        title: t('newChat.modelSelector.paymentRequired.title'),
        description: t('newChat.modelSelector.paymentRequired.description'),
        confirmText: t('newChat.modelSelector.paymentRequired.action'),
        cancelText: t('commonUi.confirmDialog.cancel'),
      })
      .then((accepted) => {
        if (!accepted) return;
        window.location.hash = '#/settings?tab=billing';
      });
  };

  const showUpstreamApplicationRequired = useUpstreamApplicationDialog();

  const sourceRouteLabel = (providerId: string, modelId: string): string | undefined => {
    const route = sourceRoutes.hit(providerId, modelId)?.route;
    if (!route) return undefined;
    return t('modelGroups.picker.sourceCount', {
      name: t('settings.providers.tasksInUse.smartRouting'),
      count: sourceRouteSourceCount(route),
    });
  };
  const renderModelItem = (provider: ProviderView | null, model: RowModel, grouped = false) => {
    const providerId = provider?.id ?? null;
    const isSelected = isSelectedRow(providerId, model.id);
    const statusProvider = provider ?? (isSelected ? currentModelProvider : undefined);
    const displayName = localizedModelName(model.displayName, t);
    const routeLabel = providerId ? sourceRouteLabel(providerId, model.id) : undefined;
    const showModelId = !routeLabel && isCustomRoutedProvider(statusProvider) && model.id !== displayName;
    const isSubscriptionModel = statusProvider?.access?.kind === 'subscription';
    const selectedCatalogModel =
      statusProvider && currentAgentKind
        ? getModel(statusProvider, model.id, currentAgentKind)
        : undefined;
    const isHiddenSelectedModel =
      isSelected &&
      !!statusProvider &&
      !!currentAgentKind &&
      (deviceId
        ? !isDeviceModelVisible(
            remoteProviders.modelVisibilityOverrides,
            currentAgentKind,
            statusProvider.id,
            { id: model.id, defaultEnabled: selectedCatalogModel?.defaultEnabled },
          )
        : !isModelEnabled(currentAgentKind, statusProvider.id, {
            id: model.id,
            defaultEnabled: selectedCatalogModel?.defaultEnabled,
          }));
    const disabled = interactionDisabled || modelDisabledOf(provider, model.id);
    const paymentRequired = model.availability === 'requires_payment';
    const upstreamAccess = provider ? upstreamApplicationForModel(provider.id, model) : undefined;
    const lockedUnlockLabel = t('newChat.modelSelector.paymentRequired.unlock');
    const openLocked = () => provider && upstreamAccess
      ? showUpstreamApplicationRequired(displayName, providerDisplayName(provider, t), upstreamAccess)
      : showPaymentRequired();
    const disabledReason = subscriptionDirectDisabledReason(model.id);
    const rowEffort = configurationEnabled === true ? rowEffortOf(providerId, model) : null;
    const rowFastOn = configurationEnabled === true ? fastOnOf(providerId, model) : false;
    const rowPrice = pricePresentationOf(providerId, model.id);
    const rowPromotionLabel =
      rowPrice?.kind === 'free'
        ? t('newChat.modelSelector.pricing.free')
        : rowPrice?.kind === 'priced' && rowPrice.discount !== undefined
          ? t(
              'newChat.modelSelector.pricing.discount',
              modelPriceDiscountLabelValues(rowPrice.discount),
            )
          : null;
    const showSubscriptionTag =
      isSubscriptionModel && (!isHiddenSelectedModel || modelTagDensity !== 'hidden');
    const showPromotionTag =
      !!rowPromotionLabel && (!isHiddenSelectedModel || modelTagDensity === 'full');
    const hasOptions = !disabled && !paymentRequired;
    const isEditingThis =
      !!editing && editing.modelId === model.id && editing.providerId === providerId;
    const revealOptions = (anchor: HTMLDivElement) => {
      cancelOptionsClose();
      if (!hasOptions) {
        closeOptionsPanel();
        return;
      }
      setOptionsAnchor((current) => (current === anchor ? current : anchor));
      setEditing((current) =>
        current?.providerId === providerId && current.modelId === model.id
          ? current
          : { providerId, modelId: model.id },
      );
    };
    const revealOptionsByPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
      const recoveryTarget = detachedAnchorRecoveryRef.current;
      const isDetachedAnchorRecovery =
        optionsPanelUsesLayoutPositioning &&
        recoveryTarget?.providerId === providerId &&
        recoveryTarget.modelId === model.id;
      if (
        pointerRevealRequiresIntent &&
        !hoverIntentArmedRef.current &&
        !isDetachedAnchorRecovery &&
        event.nativeEvent.isTrusted
      )
        return;
      if (isDetachedAnchorRecovery) detachedAnchorRecoveryRef.current = null;
      revealOptions(event.currentTarget);
    };
    return (
      <Popover
        key={`${providerId ?? ''}::${model.id}`}
        open={isEditingThis}
        onOpenChange={(open) => {
          if (!open && isEditingThis) closeOptionsPanel();
        }}
      >
        <PopoverAnchor asChild>
          <div
            role="option"
            aria-selected={isSelected}
            aria-disabled={disabled ? true : undefined}
            aria-label={
              upstreamAccess ? displayName : paymentRequired
                ? [displayName, showModelId ? model.id : null, lockedUnlockLabel].filter(Boolean).join(' · ')
                : undefined
            }
            title={disabledReason ?? undefined}
            data-upstream-application-row={upstreamAccess ? true : undefined}
            data-model-selected={isSelected ? 'true' : undefined}
            data-model-options-active={isEditingThis ? 'true' : undefined}
            tabIndex={disabled ? -1 : 0}
            onPointerEnter={revealOptionsByPointer}
            onPointerMove={revealOptionsByPointer}
            onPointerLeave={scheduleOptionsClose}
            onFocus={(event) => revealOptions(event.currentTarget)}
            onBlur={(event) => {
              if (configPanelRef.current?.contains(event.relatedTarget as Node | null)) return;
              scheduleOptionsClose();
            }}
            onClick={() => {
              if (disabled) return;
              if (paymentRequired) {
                openLocked();
                return;
              }
              handleRowSelect(providerId, model.id);
            }}
            onKeyDown={(ev) => {
              if (ev.target !== ev.currentTarget || disabled) return;
              if (paymentRequired && (ev.key === 'Enter' || ev.key === ' ')) {
                ev.preventDefault();
                openLocked();
                return;
              }
              if (ev.key === 'ArrowLeft' && hasOptions) {
                ev.preventDefault();
                revealOptions(ev.currentTarget);
                requestAnimationFrame(() => {
                  configPanelRef.current
                    ?.querySelector<HTMLElement>('button:not(:disabled)')
                    ?.focus();
                });
                return;
              }
              if (ev.key !== 'Enter' && ev.key !== ' ') return;
              ev.preventDefault();
              handleRowSelect(providerId, model.id);
            }}
            {...menuRowAttrs()}
            data-state={isEditingThis ? 'open' : isSelected ? 'checked' : undefined}
            className={cn(
              COMPOSER_MENU_ROW,
              'group/row flex w-full cursor-pointer flex-col px-3 py-2',
              isSelected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
              upstreamAccess ? 'text-[var(--text-disabled-tertiary)]' : (disabled || paymentRequired) && 'opacity-50',
            )}
          >
            <div className="flex w-full items-center justify-between">
              <span className="flex min-w-0 flex-1 items-center gap-2.5">
                {routeLabel ? (
                  <SourceRouteModelMark modelId={model.id} className="text-[var(--text-secondary)]" />
                ) : provider && (
                  <ModelIconMark
                    icon={model.icon}
                    providerId={provider.id}
                    name={provider.name}
                    routing={provider.routing}
                    logoKind={upstreamAccess && provider.logoKind === 'openai-spectrum' ? 'openai' : provider.logoKind}
                    customIcon={upstreamAccess ? undefined : provider.customIcon}
                    colorClass={upstreamAccess ? 'text-[var(--text-disabled-tertiary)]' : 'text-[var(--text-secondary)]'}
                    withMargin={false}
                    dense
                  />
                )}
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className={cn('truncate font-medium leading-5', upstreamAccess && 'text-[var(--text-secondary)]')}>
                      {displayName}
                    </span>
                    {!upstreamAccess && rowEffort && (
                      <span
                        aria-label={effortLabelFor(model, rowEffort)}
                        title={effortLabelFor(model, rowEffort)}
                        className="shrink-0 text-13 font-normal text-[var(--text-tertiary)]"
                      >
                        {compactEffortLabelFor(model, rowEffort)}
                      </span>
                    )}
                    {!upstreamAccess && rowFastOn && (
                      <Zap
                        size={13}
                        className="shrink-0 text-[var(--text-tertiary)]"
                        aria-label={t('newChat.modelSelector.meta.fastBadge')}
                      />
                    )}
                  </span>
                  {!upstreamAccess && (paymentRequired ||
                    isHiddenSelectedModel ||
                    showSubscriptionTag ||
                    showPromotionTag) && (
                    <span data-model-tags className="ml-auto flex shrink-0 items-center gap-1.5">
                      {paymentRequired && (
                        <span
                          data-payment-required-unlock
                          className="invisible shrink-0 select-none text-11 font-medium text-[var(--text-secondary)] group-hover/row:visible group-focus-within/row:visible"
                        >
                          {lockedUnlockLabel}
                        </span>
                      )}
                      {paymentRequired && (
                        <Badge data-payment-required-badge icon={<Lock size={11} />}>
                          {t('newChat.modelSelector.paymentRequired.badge')}
                        </Badge>
                      )}
                      {isHiddenSelectedModel && (
                        <span
                          data-model-hidden-label
                          className="shrink-0 select-none text-11 font-normal text-[var(--text-tertiary)]"
                        >
                          {t('newChat.modelSelector.hidden')}
                        </span>
                      )}
                      {showSubscriptionTag && (
                        <Badge
                          aria-label={t('settings.providers.models.subscription')}
                          title={t('settings.providers.models.subscription')}
                        >
                          {t('newChat.modelSelector.meta.subscriptionBadgeCompact', {
                            defaultValue: t('settings.providers.models.subscription'),
                          })}
                        </Badge>
                      )}
                      {showPromotionTag && rowPromotionLabel && (
                        <ModelPromotionBadge>{rowPromotionLabel}</ModelPromotionBadge>
                      )}
                    </span>
                  )}
                </span>
              </span>
              {upstreamAccess && <Lock size={12} className="ml-2 shrink-0" aria-hidden />}
              {!upstreamAccess && isSelected && (
                <span className="ml-2 flex shrink-0 items-center">
                  <Check size={15} className="shrink-0 text-[var(--model-item-check)]" />
                </span>
              )}
            </div>
            {upstreamAccess && !grouped && <UpstreamApplicationGuide access={upstreamAccess} className="pl-[26px] pt-1" disabled={disabled} />}
            {!upstreamAccess && (routeLabel || showModelId) && (
              <div className="w-0 min-w-full break-words pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                {routeLabel ?? model.id}
              </div>
            )}
          </div>
        </PopoverAnchor>
        {!optionsPanelUsesLayoutPositioning && isEditingThis && configPanel && (
          <PopoverContent
            ref={configPanelRef}
            side="left"
            align="center"
            sideOffset={MODEL_OPTIONS_SIDE_OFFSET}
            collisionPadding={MODEL_OPTIONS_COLLISION_PADDING}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onPointerEnter={cancelOptionsClose}
            onPointerLeave={scheduleOptionsClose}
            onFocusCapture={cancelOptionsClose}
            onBlurCapture={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              scheduleOptionsClose();
            }}
            className={cn(
              'w-[248px] overflow-hidden rounded-xl p-2 shadow-[shadow:var(--shadow-menu)] duration-100',
              'border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
              overlayContentClassName,
            )}
          >
            {configPanel}
          </PopoverContent>
        )}
      </Popover>
    );
  };

  const emptyState =
    !unifiedPanel &&
    sourcesEnabled &&
    !deviceId &&
    currentAgentKind &&
    !providersLoading &&
    connected.length === 0 ? (
      <div className="flex flex-col gap-3.5 p-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--model-item-hover)]">
            <Unplug size={16} className="text-[var(--text-secondary)]" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-medium text-[var(--model-item-text)]">
              {t('newChat.modelSelector.source.emptyTitle')}
            </span>
            <span className="text-12 font-normal text-[var(--text-secondary)]">
              {t('newChat.modelSelector.source.emptyDesc')}
            </span>
          </div>
        </div>
        {onNavigateToProviders && (
          <button
            type="button"
            disabled={interactionDisabled}
            onClick={() => onNavigateToProviders()}
            className={cn(
              'flex h-[34px] w-full items-center justify-center rounded-lg',
              'bg-[var(--accent-cta-bg)] transition-opacity hover:opacity-90',
            )}
          >
            <span className="text-13 font-medium text-[var(--accent-pure-cta-fg)]">
              {t('newChat.modelSelector.source.connectCta')}
            </span>
          </button>
        )}
      </div>
    ) : null;

  const unifiedProviderLabel = useCallback(
    (providerId: string): string => {
      const provider = providers.find((entry) => entry.id === providerId);
      return provider ? providerDisplayName(provider, t) : providerId;
    },
    [providers, t],
  );
  const unifiedProviderHeading = useCallback(
    (providerId: string): string => withLocalGroupSize(providerId, unifiedProviderLabel(providerId)),
    [unifiedProviderLabel, withLocalGroupSize],
  );
  const unifiedRouteTabLabel = useCallback(
    (providerId: string): string =>
      sourceRoutes.shortName(providerId)
      ?? homeSourceRoutes.shortName(providerId)
      ?? sourceRoutePluginEngines.shortName(providerId)
      ?? unifiedProviderHeading(providerId),
    [sourceRoutes, homeSourceRoutes, sourceRoutePluginEngines, unifiedProviderHeading],
  );
  const unifiedEffortLabel = useCallback(
    (agent: AgentKind, value: Effort): string => {
      const levels =
        agent === 'claude-code'
          ? (cc.capabilities?.effortLevels ?? [])
          : agent === 'codex'
            ? (codex.capabilities?.effortLevels ?? [])
            : (pi.capabilities?.effortLevels ?? []);
      return modelEffortLabel(t, null, value, levels.find((e) => e.id === value)?.displayName);
    },
    [cc.capabilities, codex.capabilities, pi.capabilities, t],
  );
  const unifiedCompactEffortLabel = useCallback(
    (agent: AgentKind, value: Effort): string => {
      const full = unifiedEffortLabel(agent, value);
      return resolvedTranslationLanguage(i18n).toLowerCase().startsWith('en')
        ? compactEnglishEffortLabel(value, full)
        : full;
    },
    [unifiedEffortLabel, i18n],
  );
  const unifiedAgentFastCapable = useCallback(
    (agent: AgentKind): boolean =>
      (typeof fastModeConfigurable === 'boolean' ? fastModeConfigurable : fastModeConfigurable.includes(agent)) && !!(onFastModeChange || onUnifiedSelect) && (agent === 'claude-code'
        ? !!cc.capabilities?.hasFastMode
        : agent === 'codex'
          ? !!codex.capabilities?.hasFastMode
          : !!pi.capabilities?.hasFastMode),
    [cc.capabilities, codex.capabilities, pi.capabilities, onFastModeChange, onUnifiedSelect, fastModeConfigurable],
  );

  if (providersOverrideState && providersOverrideState.status !== 'ready') {
    return <RemoteModelLoadNotice status={providersOverrideState.status} onRetry={providersOverrideState.refresh} />;
  }
  const sshCodexApplicable = unifiedPanel
    ? (!unifiedAgents || unifiedAgents.includes('codex'))
    : currentAgentKind === 'codex';
  const sshCodexPending =
    sshCodexApplicable && (sshCodex?.status === 'loading' || sshCodex?.status === 'error')
      ? sshCodex.status
      : null;
  const sshCodexMessage = sshCodex?.readinessError ? t(sshCodexReadinessErrorKeys[sshCodex.readinessError]) : undefined;
  if (sshCodex && sshCodexPending && !unifiedPanel && currentAgentKind === 'codex') {
    return <RemoteModelLoadNotice status={sshCodexPending} message={sshCodexMessage} onRetry={sshCodex.refresh} />;
  }
  const sshCodexNotice = sshCodex && sshCodexPending
    ? <RemoteModelLoadNotice compact status={sshCodexPending} message={sshCodexMessage} onRetry={sshCodex.refresh} /> : null;

  const localCatalogNotice = !deviceId && !providersOverride && localProviders.error
    ? <LocalModelCatalogNotice failure={localProviders.error} onRetry={localProviders.refetch} /> : null;
  if (localCatalogNotice && (localProviders.loading || emptyState)) {
    return (
      <div className="flex w-[320px] max-w-full flex-col">
        <div className={emptyState ? 'p-2 pb-0' : 'p-2'}>{localCatalogNotice}</div>
        {emptyState}
      </div>
    );
  }
  if (emptyState) return emptyState;

  const hasAnyModel = sections ? sections.length > 0 : (flatModels?.length ?? 0) > 0;
  const trimmedQuery = query.trim();
  const remoteStatusInList =
    deviceId && (remoteModelListStatus === 'loading' || remoteModelListStatus === 'error')
      ? remoteModelListStatus
      : null;
  const showRemoteStatusFooter =
    remoteStatusInList !== null && (hasAnyModel || trimmedQuery.length > 0);

  const searchField = (
    <SearchInput
      surface="panel"
      disabled={interactionDisabled}
      value={query}
      onChange={setQuery}
      placeholder={t('newChat.modelSelector.search.placeholderAll')}
      aria-label={t('newChat.modelSelector.search.placeholderAll')}
    />
  );

  if (unifiedPanel) {
    const remoteActiveProviderId = remoteBrowse
      ? (remoteBrowse.providerId ??
        (browsingSelectedCatalog ? activeSourceId : null) ??
        remoteAgentGroups.find((group) => group.deviceId === remoteBrowse.deviceId)?.providerIds[0] ??
        null)
      : null;
    const browsedShareOffline = !!remoteBrowse && isProviderShareAgentDeviceId(remoteBrowse.deviceId)
      && receivedShares.some((share) => providerShareAgentDeviceId(share.shareId) === remoteBrowse.deviceId
        && providerSharePickerState(share) === 'offline');
    const browsedShareOfflineNote = browsedShareOffline
      ? <div role="status" className="px-3 py-2 text-13 text-[var(--text-secondary)]">{t('providerShare.received.offlineNote')}</div>
      : null;
    const browsedShareGroupSize = remoteBrowse && isProviderShareAgentDeviceId(remoteBrowse.deviceId)
      ? readProviderShareGroupSize(remoteAgentGroups.find((group) => group.deviceId === remoteBrowse.deviceId)
        ?.providers.find((provider) => provider.id === remoteActiveProviderId))
      : null;
    const remoteBrowseDevice: UnifiedSelectionAgentDevice = remoteBrowse
      ? {
          deviceId: remoteBrowse.deviceId,
          name:
            remoteAgentDevices?.find((device) => device.deviceId === remoteBrowse.deviceId)?.name ||
            remoteBrowse.deviceId,
        }
      : null;
    const withAgentDevice = remoteAgent ? { agentDevice: remoteBrowseDevice } : {};
    const panelSelection = browsingSelectionCatalog
      ? {
          providerId: configurationEnabled === 'harness' ? (currentProviderId ?? null) : activeSourceId,
          modelId: configurationEnabled === 'harness' ? modelId : shownModelId,
        }
      : browsingBoundGroupEntry
        ? { providerId: boundEntry!.providerId, modelId }
        : { providerId: null, modelId: '' };
    const browsingLiveCatalog = browsingSelectedCatalog || browsingSelectionCatalog || browsingBoundGroupEntry;
    const currentAgentDevice: UnifiedSelectionAgentDevice = remoteAgentDeviceId
      ? {
          deviceId: remoteAgentDeviceId,
          name:
            remoteAgentDevices?.find((device) => device.deviceId === remoteAgentDeviceId)?.name ||
            remoteAgentDeviceId,
        }
      : null;
    const relocate =
      remoteAgent?.onRelocate && !onUnifiedSelect && !browsingSelectedCatalog
        ? remoteAgent.onRelocate
        : undefined;
    const relocateRow = (
      row: { providerId: string; modelId: string; agent: AgentKind; effort?: Effort; fast: boolean | 'ultrafast' },
      dismiss: boolean,
    ): Promise<boolean> =>
      runLiveWrite(() =>
        relocate!(
          browsingBoundGroupEntry && row.providerId === boundEntry!.providerId && currentProviderId
            ? { ...row, providerId: currentProviderId, agentDevice: currentAgentDevice, retryQueuedSend: dismiss }
            : { ...row, agentDevice: remoteBrowseDevice, retryQueuedSend: dismiss },
        ),
      ).then((applied) => {
        if (applied && dismiss) {
          closeOptionsPanel();
          onDismiss?.();
        }
        return applied;
      });
    const activateRemoteSource = (target: { deviceId: string; providerId: string } | null) => {
      closeOptionsPanel();
      setRemoteBrowseTouched(true);
      setRemoteBrowse(target && !target.providerId ? { deviceId: target.deviceId, providerId: null } : target);
      if (!target) return;
      const catalog = remoteDeviceCatalogs.get(target.deviceId);
      if (!catalog?.providers.length || catalog.retained) return;
      const key = modelCatalogKey(target.deviceId, remoteAgent?.catalogHostDeviceId);
      if (key) void prefetchDeviceProviders(key, { revalidate: true });
    };
    const selectDeviceFavorite: NonNullable<
      NonNullable<UnifiedModelPanelProps['remoteSources']>['onSelectDeviceFavorite']
    > = ({ deviceId: targetDeviceId, providerId, modelId: id, effort: rowEffort, config: rowConfig }) => {
      const rowEffortValue = rowEffort === '' ? undefined : rowEffort;
      const agentDevice = {
        deviceId: targetDeviceId,
        name: deviceDisplayName(targetDeviceId, undefined, remoteAgentDevices ?? []),
      };
      const dismissIfApplied = (applied: boolean) => {
        if (applied) {
          closeOptionsPanel();
          onDismiss?.();
        }
        return applied;
      };
      if (onUnifiedSelect) {
        return runLiveWrite(() =>
          onUnifiedSelect({
            providerId,
            modelId: id,
            ...(rowEffortValue ? { effort: rowEffortValue } : {}),
            engine: rowConfig.engine,
            fast: rowConfig.fast,
            favoriteUid: rowConfig.favoriteUid,
            agentDevice,
          }),
        ).then(dismissIfApplied);
      }
      const agent = vendorKeyToAgentKind(rowConfig.engine);
      const inBoundGroup =
        stayInGroup && boundEntry?.deviceId === targetDeviceId && boundEntry.providerId === providerId;
      const onRelocate = remoteAgent?.onRelocate;
      if (onRelocate && agent && targetDeviceId !== remoteAgentDeviceId && !inBoundGroup) {
        return runLiveWrite(() =>
          onRelocate({
            providerId,
            modelId: id,
            agent,
            ...(rowEffortValue ? { effort: rowEffortValue } : {}),
            fast: rowConfig.fast,
            agentDevice,
            retryQueuedSend: true,
          }),
        ).then(dismissIfApplied);
      }
      activateRemoteSource({ deviceId: targetDeviceId, providerId });
      return false;
    };
    const baseSessionEngineFilter =
      sessionEngineFilter && relocate
        ? {
            ...sessionEngineFilter,
            onCrossEngineSelect: (args: Parameters<NonNullable<typeof sessionEngineFilter>['onCrossEngineSelect']>[0]) =>
              relocateRow(
                {
                  providerId: args.providerId,
                  modelId: args.modelId,
                  agent: args.targetAgent,
                  ...(args.effort ? { effort: args.effort } : {}),
                  fast: (args.fast === 'ultrafast' ? 'ultrafast' : args.fast === true),
                },
                true,
              ),
            onCrossEngineConfigure: (args: Parameters<NonNullable<typeof sessionEngineFilter>['onCrossEngineSelect']>[0]) =>
              relocateRow(
                {
                  providerId: args.providerId,
                  modelId: args.modelId,
                  agent: args.targetAgent,
                  ...(args.effort ? { effort: args.effort } : {}),
                  fast: (args.fast === 'ultrafast' ? 'ultrafast' : args.fast === true),
                },
                false,
              ),
          }
        : sessionEngineFilter;
    const dismissMergedPick = () => {
      closeOptionsPanel();
      onDismiss?.();
    };
    const panelSessionEngineFilter = wrapSessionEngineFilter(
      baseSessionEngineFilter,
      dismissMergedPick,
    );
    return (
      <div className="flex max-h-full min-h-0 w-full min-w-0">
        <div
          ref={bindPaneElement}
          data-model-tag-density={modelTagDensity}
          data-unified-model-panel="true"
          className={cn(
            'flex min-h-0 grow flex-col',
            'max-h-[min(560px,calc(100vh-120px))]',
            quickConfig
              ? UNIFIED_COMPOSER_PANEL_WIDTH_CLASS
              : UNIFIED_COMPACT_PANEL_WIDTH_CLASS,
          )}
        >
          {localCatalogNotice && <div className="shrink-0 p-2">{localCatalogNotice}</div>}
          {sshCodexNotice && <div className="shrink-0 p-2">{sshCodexNotice}</div>}
          <MixedBalanceProvider
            config={rawHomeSourceRouteConfig}
            enabled={pickerOpen && !homeDeviceId && !deviceIdProp && !remoteAgent?.catalogHostDeviceId && !providersOverride && !sshCatalogProviders}
          >
          <UnifiedModelPanel
            quotaOpen={pickerOpen && !deviceId && !providersOverride && !sshCatalogProviders && !remoteAgent?.catalogHostDeviceId}
            onQueryChange={setQuery}
            {...(browsedShareOffline && !query.trim() ? { emptyCatalogNotice: <></> } : {})}
            {...(!deviceId && !providersOverride && localProviders.loading && !localProviders.error && providers.length === 0
              ? {
                  emptyCatalogNotice: (
                    <div role="status" className="flex items-center justify-center gap-1.5 px-3 py-6 text-13 text-[var(--text-tertiary)]">
                      <Spinner size={14} />
                      {t('newChat.modelSelector.trigger.loading')}
                    </div>
                  ),
                }
              : {})}
            {...(pluginModels || modelGroups ? {
              pinnedTop: (
                <>
                  {pluginModels && (
                    <PluginModelsSection
                      picker={pluginModels}
                      query={query}
                      onPicked={() => onDismiss?.()}
                      allowFavorites={unifiedSelectionPolicy === 'personalized'}
                    />
                  )}
                  {modelGroups && (
                    <ModelGroupsPickerSection
                      picker={modelGroups}
                      detachGeneration={pickerGeneration}
                      query={query}
                      onPicked={() => onDismiss?.()}
                      variant={query.trim() ? 'search' : 'all'}
                      activeEffort={activeRouteEffort ?? null}
                      overlayClassName={overlayContentClassName}
                      favoritesOverride={preferenceStore?.modelGroupFavorites}
                    />
                  )}
                  {modelGroups && query.trim() && deviceModelGroupChoices.map((device) => (
                    <ModelGroupsPickerSection key={`model-groups:${device.deviceId}`} picker={modelGroups} query={query}
                      deviceId={device.deviceId} onPicked={() => onDismiss?.()} variant="search"
                      activeEffort={activeRouteEffort ?? null}
                      overlayClassName={overlayContentClassName}
                      favoritesOverride={preferenceStore?.modelGroupFavorites} />
                  ))}
                </>
              ),
              pinnedTopHasRows: (pluginModels ? matchPluginModels(pluginModels.models, query).length > 0 : false)
                || (!!modelGroups && !query.trim() && !!modelGroups.managedMeta && !!modelGroups.onDetach)
                || (!!modelGroups && matchModelGroupRows(modelGroupRows, query) > 0)
                || (!!modelGroups && !!query.trim() && deviceModelGroupChoices.some((device) =>
                  matchModelGroupRows(buildModelGroupPickerRows(device.config, t, device.deviceId), query) > 0)),
            } : {})}
            {...(modelGroups && (modelGroupRows.length > 0 || (!!modelGroups.managedMeta && !!modelGroups.onDetach)) ? {
              modelGroupsView: (
                <ModelGroupsPickerSection
                  picker={modelGroups}
                  detachGeneration={pickerGeneration}
                  query=""
                  onPicked={() => onDismiss?.()}
                  activeEffort={activeRouteEffort ?? null}
                  overlayClassName={overlayContentClassName}
                  favoritesOverride={preferenceStore?.modelGroupFavorites}
                />
              ),
              modelGroupsAutoView: (
                <ModelGroupsPickerSection
                  picker={modelGroups}
                  detachGeneration={pickerGeneration}
                  query=""
                  onPicked={() => onDismiss?.()}
                  hideSectionTitle
                  activeEffort={activeRouteEffort ?? null}
                  overlayClassName={overlayContentClassName}
                  favoritesOverride={preferenceStore?.modelGroupFavorites}
                />
              ),
            } : {})}
            {...(homeSourceRoutes.providers.some((provider) => isSourceRouteProviderId(provider.id))
              || sourceRoutePluginEngines.engines.some((engine) => isSourceRouteProviderId(engine.providerId))
              ? { hasMergedRoutes: true }
              : {})}
            {...((() => {
              const customRouteSelected =
                !followSession?.active
                && !pluginModels?.active
                && (
                  (!!modelGroups?.managedMeta && !modelGroups.managedMeta.isSourceRoute)
                  || (!!effectiveModelGroupsActive && !activeSourceRoute && !modelGroups?.managedMeta?.isSourceRoute)
                );
              if (customRouteSelected) {
                const targetDeviceId = effectiveModelGroupsActive?.deviceId;
                return { initialRouteTarget: { kind: 'custom' as const, ...(targetDeviceId ? { deviceId: targetDeviceId } : {}) } };
              }
              if (!followSession?.active && !pluginModels?.active && activeSourceRoute) {
                const mergedId = isSourceRouteProviderId(currentProviderId)
                  ? currentProviderId
                  : isSourceRouteProviderId(effectivePluginEngines?.active?.providerId)
                    ? effectivePluginEngines!.active!.providerId
                    : null;
                if (mergedId) return { initialRouteTarget: { kind: 'merged' as const, providerId: mergedId } };
              }
              return {};
            })())}
            {...((modelGroups && modelGroupRows.length > 0) || (pluginModels && unifiedSelectionPolicy === 'personalized') ? {
              favoritesPinned: (
                <>
                  {pluginModels && unifiedSelectionPolicy === 'personalized' && (
                    <PluginModelsSection picker={pluginModels} query="" onPicked={() => onDismiss?.()} variant="favorites" />
                  )}
                  {modelGroups && modelGroupRows.length > 0 && (
                    <ModelGroupsPickerSection
                      picker={modelGroups}
                      query=""
                      onPicked={() => onDismiss?.()}
                      variant="favorites"
                      activeEffort={activeRouteEffort ?? null}
                      overlayClassName={overlayContentClassName}
                      favoritesOverride={preferenceStore?.modelGroupFavorites}
                    />
                  )}
                </>
              ),
              favoritesPinnedHasRows:
                (modelGroups && modelGroupRows.length > 0 ? favoriteModelGroupCount > 0 : false)
                || (pluginModels && unifiedSelectionPolicy === 'personalized' ? favoritePluginModelCount > 0 : false),
            } : {})}
            {...(modelGroups && deviceModelGroupChoices.length ? {
              deviceModelGroupTabs: deviceModelGroupChoices.map((device) => ({ deviceId: device.deviceId, name: device.name })),
              renderDeviceModelGroups: (deviceId: string) => (
                <ModelGroupsPickerSection picker={modelGroups} query="" deviceId={deviceId} onPicked={() => onDismiss?.()}
                  activeEffort={activeRouteEffort ?? null}
                  overlayClassName={overlayContentClassName}
                  favoritesOverride={preferenceStore?.modelGroupFavorites} />
              ),
            } : {})}
            {...(effectivePluginEngines && (effectivePluginEngines.engines.length > 0
              || (!deviceId && providers.some(provider => provider.byokPluginModels?.length))) ? {
              pluginEngines: effectivePluginEngines,
              onPluginEnginePicked: () => onDismiss?.(),
            } : {})}
            {...(!remoteAgentBrowsing && deviceId && (remoteModelListStatus === 'loading' || remoteModelListStatus === 'error')
              ? {
                  catalogNotice: (
                    <RemoteModelLoadNotice
                      status={remoteModelListStatus}
                      onRetry={retryRemoteModels}
                      message={remoteFailureMessage}
                    />
                  ),
                }
              : {})}
            deviceId={deviceId}
            {...(remoteWindowNoticeOf ? { rowNoticeOf: remoteWindowNoticeOf } : {})}
            providerUsage={providerUsageScope}
            providerGroupUsage={providerGroupUsage}
            routeUsageMember={remoteAgent ? homeSourceRoutes.usageMember : sourceRoutes.usageMember}
            resolveStoredProviderAlias={resolveStoredProviderAlias}
            resolveStoredIdentity={resolveStoredIdentity}
            resolveStoredPluginEngineAlias={resolveStoredPluginAlias}
            resolveStoredPluginEngineIdentity={resolveStoredPluginIdentity}
            providers={providers}
            {...((!remoteAgent || !deviceId || (homeDeviceId && !remoteBrowse)) && runLocationFold.hiddenLocal.size > 0
              ? { listHiddenProviderIds: runLocationFold.hiddenLocal }
              : {})}
            providerOrder={deviceId ? undefined : localProviders.providerOrder}
            {...(unifiedAgents ? { agents: unifiedAgents } : {})}
            scope={unifiedScope}
            isVisible={unifiedIsVisible}
            {...(unifiedExcludeProvider ? { excludeProvider: unifiedExcludeProvider } : {})}
            {...(unifiedExcludeModel ? { excludeModel: unifiedExcludeModel } : {})}
            sourceVersion={[
              visibilityVersion,
              deviceId ?? '',
              excludeSubscriptionDirect ? 1 : 0,
              excludeChatBridgedCodex ? 1 : 0,
              remoteProviders.modelVisibilityOverrides ? 'ov' : 'no-ov',
              sshCodexActive ? 'ssh' : '',
            ].join('|')}
            query={query}
            narrowRows={narrowRows}
            {...(hostClientMode && selectsTaskRoute
              ? { sourceBlockedReason }
              : {})}
            sizeFromCatalog={purpose !== 'chat' && !quickConfig}
            compactEffortLabelOf={unifiedCompactEffortLabel}
            selected={(followSession?.active && !followSession.allowEffortChange) || pluginModels?.active
              || (!!modelGroups?.managedMeta && !modelGroups.managedMeta.isSourceRoute)
              || (effectiveModelGroupsActive && !activeSourceRoute && !modelGroups?.managedMeta?.isSourceRoute)
              || effectivePluginEngines?.active ? NO_MODEL_SELECTION : panelSelection}
            selectedFavoriteUid={browsingSelectionCatalog && !pluginModels?.active
              && !(!!modelGroups?.managedMeta && !modelGroups.managedMeta.isSourceRoute)
              && !(effectiveModelGroupsActive && !activeSourceRoute && !modelGroups?.managedMeta?.isSourceRoute)
              && !effectivePluginEngines?.active
              ? selectedFavoriteUid : null}
            liveAgentKind={
              !browsingLiveCatalog || (unifiedSelectionPolicy === 'official' && configurationEnabled !== 'harness')
                ? null
                : effectiveCurrentAgentKind
            }
            fastMode={unifiedSelectionPolicy === 'official' || !browsingLiveCatalog ? false : fastMode}
            selectedEffort={
              unifiedSelectionPolicy === 'official' || !browsingLiveCatalog
                ? undefined
                : pendingManagedRoute && modelGroupsProp?.managedMeta?.isSourceRoute && isSourceRouteProviderId(currentProviderId)
                  ? (modelGroupsProp.managedMeta.deferredEffort as Effort | undefined)
                  : effort
            }
            {...(modelMemory ? { modelMemory } : {})}
            {...(preferenceStore ? { preferenceStore } : {})}
            {...(unavailableViaSources.length > 0 ? { unavailableViaSources } : {})}
            {...(remoteAgent && remoteAgentLocalRailItems
              ? {
                  remoteSources: {
                    localRailItems: remoteAgentLocalRailItems,
                    localProviders: homeProviders,
                    localUsageDeviceId: homeDeviceId ?? null,
                    localProviderLabel: remoteAgentLocalLabel,
                    groups: remoteAgentGroups,
                    labelOf: remoteAgentLabelOf,
                    homeUnavailableReasonOf: (deviceId: string, providerId: string) =>
                      runLocationFold.unavailableReasons.get(remoteProviderEntryKey(deviceId, providerId)),
                    ...(homeDeviceId ? { favoritesDeviceId: homeDeviceId } : {}),
                    shareFavoriteSources: routedFavoriteSources,
                    homeDeviceId: homeDeviceId ?? selfDeviceId,
                    unavailableDeviceIds: remoteAgentUnavailableDeviceIds,
                    onSelectDeviceFavorite: selectDeviceFavorite,
                    active: remoteBrowse
                      ? { deviceId: remoteBrowse.deviceId, providerId: remoteActiveProviderId ?? '' }
                      : null,
                    ready:
                      remoteBrowse === null ||
                      (remoteModelListStatus === 'ready' && remoteActiveProviderId !== null),
                    ...(remoteBrowse && remoteActiveProviderId && browsedShareGroupSize !== null
                      ? {
                          status: <>
                            {browsedShareOfflineNote}
                            <SharedProviderGroupStatus
                              key={JSON.stringify([remoteBrowse.deviceId, remoteActiveProviderId])}
                              deviceId={modelCatalogKey(remoteBrowse.deviceId, remoteAgent.catalogHostDeviceId) ?? remoteBrowse.deviceId}
                              providerId={remoteActiveProviderId}
                              initialSize={browsedShareGroupSize}
                              compact
                            />
                          </>,
                        }
                      : browsedShareOfflineNote ? { status: browsedShareOfflineNote } : {}),
                    ...(remoteBrowse && remoteModelListStatus === 'error'
                      ? {
                          failure: (
                            <RemoteModelLoadNotice
                              status="error"
                              onRetry={retryRemoteModels}
                              compact
                              message={remoteFailureMessage}
                            />
                          ),
                        }
                      : {}),
                    onActivate: activateRemoteSource,
                  },
                }
              : {})}
            agentFastModeCapable={unifiedAgentFastCapable}
            priceOf={(providerId, id, agent) => pricePresentationOf(providerId, id, agent)}
            providerLabel={
              remoteBrowse
                ? (providerId: string) => remoteAgentLabelOf(remoteBrowse.deviceId, providerId)
                : unifiedProviderLabel
            }
            {...(remoteBrowse ? {} : { providerHeading: unifiedProviderHeading })}
            routeTabLabel={unifiedRouteTabLabel}
            sourceRouteLabel={sourceRouteLabel}
            effortLabelOf={unifiedEffortLabel}
            interactionDisabled={interactionDisabled}
            includePaymentRequired
            paymentRequiredLabel={t('newChat.modelSelector.paymentRequired.badge')}
            paymentRequiredUnlockLabel={t('newChat.modelSelector.paymentRequired.unlock')}
            onPaymentRequired={showPaymentRequired}
            configurationEnabled={configurationEnabled}
            revealSelectedConfig={revealSelectedConfig}
            onRevealSelectedConfigConsumed={onRevealSelectedConfigConsumed}
            selectionPolicy={unifiedSelectionPolicy}
            recordRecentUsage={recordRecentModelsOnSelect}
            rememberView={rememberView}
            isRouteDisabled={(providerId, id, rowAgent) => providersOverride || (sshCodexActive && rowAgent === 'codex') ? false : modelDisabledOf(providers.find((provider) => provider.id === providerId) ?? null, id, rowAgent)}
            {...(panelSessionEngineFilter ? { sessionEngineFilter: panelSessionEngineFilter } : {})}
            {...(followSession ? { followSession: {
              ...followSession,
              onFollow: async () => {
                if (!(await runLiveWrite(followSession.onFollow))) return false;
                closeOptionsPanel();
                onDismiss?.();
                return true;
              },
            } } : {})}
            onSelect={(providerId, id, rowEffort, rowConfig) => {
              const rowEffortValue = rowEffort === '' ? undefined : rowEffort;
              if (onUnifiedSelect) {
                return runLiveWrite(() =>
                  onUnifiedSelect({
                    providerId,
                    modelId: id,
                    ...(rowEffortValue ? { effort: rowEffortValue } : {}),
                    engine: rowConfig.engine,
                    fast: rowConfig.fast,
                    favoriteUid: rowConfig.favoriteUid,
                    ...(rowConfig.fromRecent ? { fromRecent: true as const } : {}),
                    ...(rowConfig.effortChosen && modelGroupsProp?.onAttachSourceModel ? { effortChosen: true as const } : {}),
                    ...(rowConfig.resetToRecommended
                      ? { resetToRecommended: true as const }
                      : {}),
                    ...withAgentDevice,
                  }),
                ).then((applied) => {
                  if (applied) {
                    closeOptionsPanel();
                    onDismiss?.();
                  }
                  return applied;
                });
              }
              const mergedPicked = tryPickMergedBuiltIn(providerId, id, {
                effort: rowEffortValue,
                fast: rowConfig.fast,
                onCommitted: dismissMergedPick,
              });
              if (mergedPicked !== null) return mergedPicked;
              if (relocate) {
                const agent = vendorKeyToAgentKind(rowConfig.engine);
                if (!agent) return false;
                return relocateRow(
                  {
                    providerId,
                    modelId: id,
                    agent,
                    ...(rowEffortValue ? { effort: rowEffortValue } : {}),
                    fast: rowConfig.fast,
                  },
                  true,
                );
              }
              return applyUnifiedSessionSelect({
                providerId,
                wireModelId: id,
                effort: rowEffortValue,
                config: rowConfig,
              });
            }}
            onConfigure={(providerId, id, rowEffort, rowConfig) => {
              const nextEffort = rowEffort === '' ? undefined : rowEffort;
              if (onUnifiedSelect) {
                return onUnifiedSelect({
                  providerId,
                  modelId: id,
                  ...(nextEffort ? { effort: nextEffort } : {}),
                  engine: rowConfig.engine,
                  fast: rowConfig.fast,
                  favoriteUid: rowConfig.favoriteUid,
                  ...(rowConfig.effortChosen && modelGroupsProp?.onAttachSourceModel ? { effortChosen: true as const } : {}),
                  ...(rowConfig.resetToRecommended ? { resetToRecommended: true as const } : {}),
                  ...withAgentDevice,
                });
              }
              const mergedConfigured = tryPickMergedBuiltIn(providerId, id, {
                effort: nextEffort,
                fast: rowConfig.fast,
              });
              if (mergedConfigured !== null) return mergedConfigured;
              if (relocate) {
                const agent = vendorKeyToAgentKind(rowConfig.engine);
                if (!agent) return false;
                return relocateRow(
                  {
                    providerId,
                    modelId: id,
                    agent,
                    ...(nextEffort ? { effort: nextEffort } : {}),
                    fast: rowConfig.fast,
                  },
                  false,
                );
              }
              return applyUnifiedSessionSelect({
                providerId,
                wireModelId: id,
                effort: nextEffort,
                config: rowConfig,
                dismiss: false,
              });
            }}
            onSelectedFavoriteAnchorClear={(providerId, id, rowEffort, rowConfig) => {
              const rowEffortValue = rowEffort === '' ? undefined : rowEffort;
              if (onUnifiedSelect) {
                return onUnifiedSelect({
                  providerId,
                  modelId: id,
                  ...(rowEffortValue ? { effort: rowEffortValue } : {}),
                  engine: rowConfig.engine,
                  fast: rowConfig.fast,
                  favoriteUid: null,
                  ...withAgentDevice,
                });
              }
              if (relocate) return;
              onSessionFavoriteAnchorChange?.(null);
            }}
            {...(onEffortChange
              ? {
                  onEffortChangeLive: (effort: Effort) =>
                    onEffortChange(effort, { serializedByPanel: true }),
                }
              : {})}
            {...(onFastModeChange ? { onFastModeChangeLive: onFastModeChange } : {})}
            thinkingEnabled={thinkingEnabled}
            {...(onThinkingChange ? { onThinkingChangeLive: onThinkingChange } : {})}
            panelElement={paneElement}
            {...(overlayContentClassName !== undefined
              ? { overlayClassName: overlayContentClassName }
              : {})}
            {...(quickConfig ? {
              quickConfig: {
                leading: quickConfig.device
                  ? {
                      kind: 'device' as const,
                      deviceId: quickConfig.device.deviceId,
                      name: quickConfig.device.name,
                      ...remoteProvidersManage(
                        quickConfig.device.deviceId,
                        providerShareIdOfAgentDeviceId(catalogTargetDeviceId),
                      ),
                    }
                  : onNavigateToProviders
                    ? {
                        kind: 'connect' as const,
                        disabled: interactionDisabled,
                        onClick: navigateToProviders,
                        ...(remoteBrowse && !isProviderShareAgentDeviceId(remoteBrowse.deviceId)
                          ? {
                              browsing: {
                                deviceId: remoteBrowse.deviceId,
                                name: remoteAgentDevices?.find((device) => device.deviceId === remoteBrowse.deviceId)?.name ?? null,
                              },
                            }
                          : {}),
                      }
                    : null,
              },
            } : {})}
          />
          </MixedBalanceProvider>
          {!quickConfig && showProvidersEntry && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--model-dropdown-border)] px-3.5 py-2">
              <button
                type="button"
                disabled={interactionDisabled}
                onClick={navigateToProviders}
                className={cn(
                  'flex min-w-0 items-center gap-1.5 text-13 text-[var(--text-secondary)]',
                  'transition-colors hover:text-[var(--text-primary)]',
                  interactionDisabled && 'cursor-not-allowed opacity-50',
                )}
              >
                <Plus size={14} className="shrink-0" />
                <span className="truncate">{t('newChat.modelSelector.source.connect')}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const pane = (
    <div
      ref={bindPaneElement}
      data-model-tag-density={modelTagDensity}
      className={cn(
        'flex w-[320px] min-w-full shrink-0 flex-col gap-1.5 p-2',
      )}
    >
      {agentSwitch && (
        <>
          <VendorSegmentedSwitcher
            value={browseVendor}
            onChange={(next) => {
              if (next !== 'orca') void handleBrowseVendorChange(next);
            }}
            dense
            width={304}
            className="mx-auto"
          />
          {browsing && (
            <div className="px-2 pb-0.5 text-12 text-[var(--text-tertiary)]">
              {t('newChat.modelSelector.agentSwitch.hint', { agent: browseTargetLabel })}
            </div>
          )}
          <div className="mx-1 h-px bg-[var(--model-dropdown-border)]" />
        </>
      )}
      {followSession && (
        <>
          <button
            type="button"
            disabled={interactionDisabled}
            onClick={() => {
              followSession.onFollow();
              onDismiss?.();
            }}
            role="option"
            aria-selected={followSession.active}
            data-state={followSession.active ? 'checked' : undefined}
            className={cn(
              COMPOSER_MENU_ROW,
              'flex w-full items-center justify-between px-3 py-2',
              'hover:bg-sidebar-item-hover focus-visible:bg-sidebar-item-hover',
              followSession.active && 'bg-sidebar-item-hover',
            )}
          >
            {withMenuLabels(<span>{followSession.label}</span>)}
            {followSession.active && (
              <Check size={16} className="ml-2 shrink-0 text-[var(--model-item-check)]" />
            )}
          </button>
          <div className="mx-1 h-px bg-[var(--model-dropdown-border)]" />
        </>
      )}
      {searchField}
      {localCatalogNotice}

      <div
        ref={legacyListHighlightRef}
        {...menuPanelAttrs}
        className="morph-panel-list-scroll relative -mr-2 flex max-h-[300px] flex-col gap-0.5 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
        role="listbox"
        aria-label={t('newChat.modelSelector.modelListAria')}
        onScroll={() => {
          if (suppressScrollDismissRef.current) {
            suppressScrollDismissRef.current = false;
            return;
          }
          if (editing) closeOptionsPanel();
        }}
      >
        <MenuHighlightLayer />
        {!hasAnyModel ? (
          remoteStatusInList && trimmedQuery.length === 0 ? (
            <RemoteModelLoadNotice
              status={remoteStatusInList}
              onRetry={retryRemoteModels}
              message={remoteFailureMessage}
            />
          ) : discoveringModels && trimmedQuery.length === 0 ? null : (
            <div className="px-3 py-6 text-center text-13 text-[var(--text-tertiary)]">
              {t(
                deviceId && remoteModelListStatus === 'ready' && trimmedQuery.length === 0
                  ? 'newChat.modelSelector.remoteEmpty'
                  : 'newChat.modelSelector.search.noResults',
              )}
            </div>
          )
        ) : sections ? (
          sections
            .filter((sec) => sec.models.length > 0)
            .map((sec, index) => {
              const access = getGroupedUpstreamAccess(sec.models, model => upstreamApplicationForModel(sec.provider.id, model));
              return <div
                key={sec.provider.id}
                role="group"
                aria-label={providerDisplayName(sec.provider, t)}
              >
                {index > 0 && <div className="mx-1 my-1 h-px bg-[var(--model-dropdown-border)]" />}
                <div className="flex min-w-0 items-center gap-2 px-3 pb-0.5 pt-1 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                  <span className="min-w-0 truncate">{providerDisplayName(sec.provider, t)}</span>
                  {!deviceId && sec.provider.id === 'xd' && modelAccessAccountTier === 'free' && (
                    <Badge data-testid="cindy-ai-model-group-free-tier-badge" className="ml-auto">
                      {t('settings.providers.xd.accountTier.free')}
                    </Badge>
                  )}
                </div>
                {access && <div className="px-3 pb-1">
                  <UpstreamApplicationGuide access={access} provider={providerDisplayName(sec.provider, t)} disabled={interactionDisabled} />
                </div>}
                <div className="flex flex-col gap-0.5">
                  {sec.models.map((m) => renderModelItem(sec.provider, m, !!access))}
                </div>
              </div>
            })
        ) : (
          (flatModels ?? []).map((m) => renderModelItem(null, m))
        )}
      </div>

      {showRemoteStatusFooter && remoteStatusInList && (
        <RemoteModelLoadNotice
          status={remoteStatusInList}
          onRetry={retryRemoteModels}
          compact
          message={remoteFailureMessage}
        />
      )}

      {discoveringModels && (
        <div className="flex items-center gap-1.5 px-3 pt-0.5 text-12 text-[var(--text-tertiary)]">
          <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
            <Loader2 size={12} />
          </span>
          <span className="truncate">{t('newChat.modelSelector.discovering')}</span>
        </div>
      )}

      {showProvidersEntry && (
        <>
          <div className="mx-1 h-px bg-[var(--model-dropdown-border)]" />
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={interactionDisabled}
              onClick={navigateToProviders}
              className={cn(
                COMPOSER_MENU_ROW,
                'flex min-w-0 items-center gap-1.5 px-3 py-2',
                'hover:bg-sidebar-item-hover focus-visible:bg-sidebar-item-hover',
              )}
            >
              <Plus size={14} className="shrink-0 text-[var(--text-tertiary)]" />
              <span className="truncate text-13 font-normal text-[var(--text-tertiary)]">
                {t('newChat.modelSelector.source.connect')}
              </span>
            </button>
          </div>
        </>
      )}

      {optionsPanelUsesLayoutPositioning && connectedOptionsAnchor && configPanel && (
        <ModelOptionsFloatingPanel
          anchor={connectedOptionsAnchor}
          panelRef={configPanelRef}
          className={overlayContentClassName}
          onCancelClose={cancelOptionsClose}
          onScheduleClose={scheduleOptionsClose}
          onDismiss={closeOptionsPanel}
        >
          {configPanel}
        </ModelOptionsFloatingPanel>
      )}
    </div>
  );

  return pane;
}

const TAIL_RETRY_WIDTH_DELTA = 16;

export interface TriggerTailResetKeyInput {
  dense: boolean;
  compactToolbar: boolean;
  ultraCompactToolbar: boolean;
  engineIconOnly: boolean;
  showSourceWarning: boolean;
  showSourceIssue?: boolean;
  sourceIssueLabel?: string | null;
  showingPlaceholder: boolean;
  isBudget: boolean;
  selectionPreparation?: 'pending' | 'preparing' | 'failed' | null;
  draftModelWarning?: boolean;
  draftModelPending?: boolean;
  triggerRemoteModelLoading?: boolean;
  triggerRemoteModelLoadFailed?: boolean;
  followResolved?: boolean;
  showEffortShortcut?: boolean;
  language: string;
  displayedEngineMarkVendor: string | null | undefined;
  modelId: string;
  modelLabelContent: string;
  effort: string | null | undefined;
  effortLabel?: string | null;
  triggerFastOn: boolean | string;
  fallbackBadge: string | null | undefined;
  triggerEngineProviderId: string | null | undefined;
  triggerEngineName: string | null | undefined;
  triggerEngineKnownModelName?: boolean;
  triggerEngineModelId: string | null | undefined;
  triggerEngineModelLabel: string | null | undefined;
  triggerEngineEffort: string | null | undefined;
  triggerEngineEffortLabel: string | null | undefined;
  triggerEnginePending: boolean;
  activePluginModelName: string | null | undefined;
  shownModelGroupRowName: string | null | undefined;
  shownModelGroupName?: string | null;
  agentName: string | null | undefined;
  managedCustomCompactModelName: string | null | undefined;
  shownModelGroupEffortLabel: string | null | undefined;
}

export function buildTriggerTailResetKey(input: TriggerTailResetKeyInput): string {
  const preparationIndicator =
    input.selectionPreparation === 'preparing' || input.selectionPreparation === 'failed'
      ? input.selectionPreparation
      : '';
  return [
    input.dense ? '1' : '0',
    input.compactToolbar ? '1' : '0',
    input.ultraCompactToolbar ? '1' : '0',
    input.engineIconOnly ? '1' : '0',
    input.showSourceWarning ? '1' : '0',
    input.showSourceIssue ? '1' : '0',
    input.sourceIssueLabel ?? '',
    input.showingPlaceholder ? '1' : '0',
    input.isBudget ? '1' : '0',
    preparationIndicator,
    input.draftModelWarning ? '1' : '0',
    input.draftModelPending ? '1' : '0',
    input.triggerRemoteModelLoading ? '1' : '0',
    input.triggerRemoteModelLoadFailed ? '1' : '0',
    input.followResolved ? '1' : '0',
    input.showEffortShortcut ? '1' : '0',
    input.language,
    input.displayedEngineMarkVendor ?? '',
    input.modelId,
    input.modelLabelContent,
    input.effort ?? '',
    input.effortLabel ?? '',
    String(input.triggerFastOn),
    input.fallbackBadge ?? '',
    input.triggerEngineProviderId ?? '',
    input.triggerEngineName ?? '',
    input.triggerEngineKnownModelName ? '1' : '0',
    input.triggerEngineModelId ?? '',
    input.triggerEngineModelLabel ?? '',
    input.triggerEngineEffort ?? '',
    input.triggerEngineEffortLabel ?? '',
    input.triggerEnginePending ? '1' : '0',
    input.activePluginModelName ?? '',
    input.shownModelGroupRowName ?? '',
    input.shownModelGroupName ?? '',
    input.agentName ?? '',
    input.managedCustomCompactModelName ?? '',
    input.shownModelGroupEffortLabel ?? '',
  ].join('|');
}

export function useTailCollapse(
  enabled: boolean,
  composerRef: { readonly current: HTMLElement | null } | undefined,
  labelRef: { current: HTMLElement | null },
  resetKey: string,
): boolean {
  const [collapsed, setCollapsedState] = useState(false);
  const collapsedRef = useRef(false);
  const lastResetKeyRef = useRef(resetKey);
  const lastMeasuredLabelRef = useRef<HTMLElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedComposerRef = useRef<HTMLElement | null>(null);
  const observedLabelRef = useRef<HTMLElement | null>(null);
  const composerWidthRef = useRef(0);
  const setCollapsed = useCallback((next: boolean) => {
    if (collapsedRef.current === next) return;
    collapsedRef.current = next;
    setCollapsedState(next);
  }, []);
  useLayoutEffect(() => {
    if (!enabled) {
      lastResetKeyRef.current = resetKey;
      lastMeasuredLabelRef.current = null;
      setCollapsed(false);
      return;
    }
    if (lastResetKeyRef.current !== resetKey) {
      lastResetKeyRef.current = resetKey;
      if (collapsed) {
        setCollapsed(false);
        return;
      }
    }
    if (collapsed) return;
    const label = labelRef.current;
    lastMeasuredLabelRef.current = label;
    if (label && label.scrollWidth > label.clientWidth + 1) setCollapsed(true);
  }, [enabled, collapsed, resetKey, labelRef, setCollapsed]);
  useLayoutEffect(() => {
    const observer = observerRef.current;
    if (!observer) return;
    const currentComposer = enabled ? (composerRef?.current ?? null) : null;
    if (observedComposerRef.current !== currentComposer) {
      if (observedComposerRef.current) observer.unobserve(observedComposerRef.current);
      observedComposerRef.current = currentComposer;
      if (currentComposer) {
        composerWidthRef.current = currentComposer.clientWidth;
        observer.observe(currentComposer);
      }
    }
    const currentLabel = enabled ? labelRef.current : null;
    if (observedLabelRef.current !== currentLabel) {
      if (observedLabelRef.current) observer.unobserve(observedLabelRef.current);
      observedLabelRef.current = currentLabel;
      if (currentLabel) {
        observer.observe(currentLabel);
        if (
          !collapsedRef.current &&
          lastMeasuredLabelRef.current !== currentLabel &&
          currentLabel.scrollWidth > currentLabel.clientWidth + 1
        ) {
          lastMeasuredLabelRef.current = currentLabel;
          setCollapsed(true);
        }
      }
    }
  });
  useEffect(() => {
    if (!enabled || typeof ResizeObserver === 'undefined') return;
    const initialComposer = composerRef?.current ?? null;
    const initialLabel = labelRef.current;
    composerWidthRef.current = 0;
    const observer = new ResizeObserver(() => {
      const label = labelRef.current;
      if (!label) return;
      const composer = observedComposerRef.current;
      const nextWidth = composer ? composer.clientWidth : composerWidthRef.current;
      const widened = composer && composerWidthRef.current > 0
        ? nextWidth - composerWidthRef.current >= TAIL_RETRY_WIDTH_DELTA
        : false;
      composerWidthRef.current = nextWidth;
      if (collapsedRef.current) {
        if (widened) setCollapsed(false);
      } else if (label.scrollWidth > label.clientWidth + 1) {
        setCollapsed(true);
      }
    });
    observerRef.current = observer;
    if (initialComposer) {
      observedComposerRef.current = initialComposer;
      observer.observe(initialComposer);
    }
    if (initialLabel) {
      observedLabelRef.current = initialLabel;
      observer.observe(initialLabel);
    }
    return () => {
      observer.disconnect();
      observerRef.current = null;
      observedComposerRef.current = null;
      observedLabelRef.current = null;
    };
  }, [composerRef, enabled, labelRef, setCollapsed]);
  return enabled && collapsed;
}

export function ModelSelector({
  switchWaitingForCompaction = false,
  openRequest = 0,
  toggleRequest = 0,
  changeCue = 0,
  shortcut,
  onOpenRequestConsumed,
  onPickerIdleClose,
  pluginModels,
  modelGroups,
  readModelGroupDevices,
  pluginEngines,
  pluginEngineSession,
  pluginEnginePending,
  providersOverride,
  providersOverrideState,
  taskSourceProvider,
  sshCodex,
  modelId: selectedModelId,
  draftModelPending = false,
  currentSelection,
  selectionPreparation,
  optimisticModelSelection,
  onReconnectSource,
  effort,
  onModelChange,
  onModelConfigure,
  onEffortChange,
  fastMode,
  onFastModeChange,
  thinkingEnabled,
  onThinkingChange,
  modelMemory,
  vendorKey,
  agentIdentity,
  deviceId,
  remoteAgent,
  agentDevice = null,
  excludeSubscriptionDirect,
  excludeChatBridgedCodex,
  switching = false,
  disabled = false,
  dense: denseProp = false,
  compactToolbar = false,
  ultraCompactToolbar = false,
  composerRef,
  triggerVariant = 'toolbar',
  engineIconOnly = false,
  visualVariant = 'default',
  useMorphPopover = false,
  showEffortShortcut = false,
  showEffortField = false,
  restoreFocusTarget,
  popoverSide = 'top',
  configurationEnabled = true,
  fastModeConfigurable = true,
  unifiedPanel: useUnifiedPanel = true,
  sessionEngineFilter,
  unifiedAgents,
  unifiedSelectionPolicy = 'personalized',
  engineMarkVendor = null,
  recordRecentUsage = false,
  quickConfig,
  purpose,
  localOnlyReason,
  allowHostOwnDevice = false,
  selectedFavoriteUid = null,
  onSessionFavoriteAnchorChange,
  onUnifiedSelect,
  fallbackOption,
  placeholder,
  reselectEmitsChange = false,
  unknownModelLabel,
  resolvedTriggerSource,
  unknownModelDescription,
  ariaContext,
  id,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  'aria-required': ariaRequired,
  error = false,
  preferenceStore,
  'data-setting-id': settingId,
  currentProviderId,
  sourceDisconnected = false,
  draftModelWarning,
  silentSwitchTarget,
  checkSavedSource = false,
  preserveDraftModel = false,
  actualRoute = false,
  subscriptionTaskId,
  taskStarted = false,
  onProviderChange,
  onProviderConfigure,
  onNavigateToProviders,
  agentSwitch,
}: ModelSelectorProps) {
  const dense = denseProp && triggerVariant !== 'field';
  const modelId = draftModelPending ? '' : selectedModelId;
  const { t, i18n } = useTranslation();
  const pluginEngineChoiceLabel = usePluginEngineChoiceLabel();
  const pluginEngineEffortLabel = usePluginEngineEffortLabel();
  const pluginEngineSpeedLabel = usePluginEngineSpeedLabel();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const sshCodexRefresh = sshCodex?.refresh;
  const sshCodexSelectable = useUnifiedPanel
    ? (!unifiedAgents || unifiedAgents.includes('codex'))
    : vendorKeyToAgentKind(agentIdentity?.vendorKey ?? vendorKey) === 'codex';
  const pluginEngineSessionActive = !!pluginEngineSession && !pluginEngines;
  const localByokPluginSession = !pluginEngineSession?.agentDeviceId
    && parsePluginEngineProviderId(pluginEngineSession?.providerId)?.hostProviderId?.startsWith('byok-') === true;
  const [keepOpenForAgentSwitch, setKeepOpenForAgentSwitch] = useState(false);
  const dismissGenerationRef = useRef(0);
  useProviderShareQuotaViewing(open || keepOpenForAgentSwitch);
  const discovery = useModelDiscoveryPending();
  const resetDiscovery = discovery.reset;
  const [showDiscoveryPending, setShowDiscoveryPending] = useState(false);
  const showDiscoveryPendingRef = useRef(false);
  const discoveryIndicatorTimerRef = useRef<number | null>(null);
  const resetDiscoveryPresentation = useCallback((): void => {
    if (discoveryIndicatorTimerRef.current !== null) {
      window.clearTimeout(discoveryIndicatorTimerRef.current);
      discoveryIndicatorTimerRef.current = null;
    }
    if (!showDiscoveryPendingRef.current) return;
    showDiscoveryPendingRef.current = false;
    setShowDiscoveryPending(false);
  }, []);
  useEffect(() => {
    resetDiscoveryPresentation();
    if (!discovery.pending) return;
    const timer = window.setTimeout(() => {
      discoveryIndicatorTimerRef.current = null;
      showDiscoveryPendingRef.current = true;
      setShowDiscoveryPending(true);
    }, MODEL_DISCOVERY_INDICATOR_DELAY_MS);
    discoveryIndicatorTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (discoveryIndicatorTimerRef.current === timer) {
        discoveryIndicatorTimerRef.current = null;
      }
    };
  }, [discovery.pending, resetDiscoveryPresentation]);
  const revealConfigCounterRef = useRef(0);
  const [revealConfigRequest, setRevealConfigRequest] = useState<number | null>(null);
  const handleRevealSelectedConfigConsumed = useCallback((request: number) => {
    setRevealConfigRequest((current) => (current === request ? null : current));
  }, []);
  const setOpenWithoutAutoRefresh = useCallback(
    (next: boolean): void => {
      openRef.current = next;
      if (!next) {
        setRevealConfigRequest(null);
        resetDiscovery();
        resetDiscoveryPresentation();
      }
      setOpen(next);
    },
    [resetDiscovery, resetDiscoveryPresentation],
  );
  useLayoutEffect(() => {
    if (!switchWaitingForCompaction) return;
    dismissGenerationRef.current += 1;
    setKeepOpenForAgentSwitch(false);
    setOpenWithoutAutoRefresh(false);
  }, [switchWaitingForCompaction, setOpenWithoutAutoRefresh]);
  const compactionWaitMessage = switchWaitingForCompaction
    ? t('newChat.chatInput.agentSwitch.waitingForCompaction')
    : undefined;
  useEffect(() => {
    if (!compactionWaitMessage) return;
    const id = toast.loading(compactionWaitMessage);
    return () => toast.dismiss(id);
  }, [compactionWaitMessage]);
  const remoteModelListStatusRef = useRef<RemoteModelListStatus>('idle');
  const handleOpenChange = useCallback(
    (next: boolean): void => {
      const nextOpen = disabled ? false : next;
      const wasOpen = openRef.current;
      openRef.current = nextOpen;
      if (nextOpen && !wasOpen && providersOverrideState) {
        providersOverrideState.refresh();
      } else if (nextOpen && !wasOpen && deviceId && !providersOverride && !pluginEngineSessionActive) {
        void requestRemoteDeviceProviderModelsAutoRefresh(deviceId);
        if (remoteModelListStatusRef.current === 'ready') {
          void Promise.allSettled([
            prefetchDeviceProviders(deviceId, { revalidate: true }),
            prefetchDeviceCapabilities(deviceId),
          ]);
        }
      } else if (nextOpen && !wasOpen && !deviceId && !providersOverride && !pluginEngineSessionActive) {
        if (sshCodexSelectable) sshCodexRefresh?.();
        discovery.begin(() =>
          window.electronAPI.maker.requestProviderModelsAutoRefresh('model-selector-open'),
        );
      } else if (nextOpen && !wasOpen && !deviceId && !providersOverride && localByokPluginSession) {
        void window.electronAPI.maker.requestProviderModelsAutoRefresh('model-selector-open').catch(() => undefined);
      }
      if (!nextOpen) {
        setRevealConfigRequest(null);
        discovery.reset();
        resetDiscoveryPresentation();
      }
      setOpen(nextOpen);
    },
    [deviceId, disabled, discovery, resetDiscoveryPresentation, providersOverride, providersOverrideState, sshCodexRefresh,
      sshCodexSelectable, pluginEngineSessionActive, localByokPluginSession],
  );

  const consumedOpenRequest = useRef(0);
  useEffect(() => {
    if (!openRequest || consumedOpenRequest.current === openRequest || disabled) return;
    consumedOpenRequest.current = openRequest;
    dismissGenerationRef.current += 1;
    handleOpenChange(true);
    onOpenRequestConsumed?.(openRequest);
  }, [openRequest, disabled, handleOpenChange, onOpenRequestConsumed]);

  const pickerActive = open || keepOpenForAgentSwitch || switching;
  const prevPickerActiveRef = useRef(false);
  useEffect(() => {
    const wasActive = prevPickerActiveRef.current;
    prevPickerActiveRef.current = pickerActive;
    if (wasActive && !pickerActive) onPickerIdleClose?.();
  }, [pickerActive, onPickerIdleClose]);

  const consumedToggleRequest = useRef(0);
  useEffect(() => {
    if (!toggleRequest || consumedToggleRequest.current === toggleRequest || disabled) return;
    consumedToggleRequest.current = toggleRequest;
    handleOpenChange(!openRef.current);
  }, [toggleRequest, disabled, handleOpenChange]);

  useEffect(() => {
    const composer = composerRef?.current;
    if (!composer || !(open || keepOpenForAgentSwitch) || typeof ResizeObserver === 'undefined') return;
    let width = composer.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = composer.clientWidth;
      if (nextWidth === width) return;
      width = nextWidth;
      dismissGenerationRef.current += 1;
      setKeepOpenForAgentSwitch(false);
      handleOpenChange(false);
    });
    observer.observe(composer);
    return () => observer.disconnect();
  }, [composerRef, open, keepOpenForAgentSwitch, handleOpenChange]);

  const contentSessionEngineFilter = useMemo(() => {
    if (!sessionEngineFilter) return undefined;
    const { onCrossEngineSelect, onCrossEngineConfigure } = sessionEngineFilter;
    const switchEngine = async (
      args: Parameters<typeof onCrossEngineSelect>[0],
      configuring: boolean,
    ): Promise<boolean> => {
      const dismissGeneration = dismissGenerationRef.current;
      setKeepOpenForAgentSwitch(true);
      try {
        const applied = await (configuring && onCrossEngineConfigure
          ? onCrossEngineConfigure(args)
          : onCrossEngineSelect(args));
        if (dismissGenerationRef.current === dismissGeneration) {
          setOpenWithoutAutoRefresh(configuring || applied === false);
        }
        return applied !== false;
      } catch {
        if (dismissGenerationRef.current === dismissGeneration) setOpenWithoutAutoRefresh(true);
        return false;
      } finally {
        setKeepOpenForAgentSwitch(false);
      }
    };
    return {
      ...sessionEngineFilter,
      onCrossEngineSelect: (args: Parameters<typeof onCrossEngineSelect>[0]) =>
        switchEngine(args, false),
      onCrossEngineConfigure: (args: Parameters<typeof onCrossEngineSelect>[0]) =>
        switchEngine(args, true),
    };
  }, [sessionEngineFilter, setOpenWithoutAutoRefresh]);

  const agentKind = vendorKeyToAgentKind(agentIdentity?.vendorKey ?? vendorKey);
  const closedRemoteTrigger = !!deviceId && !open && !keepOpenForAgentSwitch;
  const closedRemoteFallbackTrigger = closedRemoteTrigger && !!fallbackOption?.active && !modelId;
  const closedRemotePluginTrigger =
    closedRemoteTrigger &&
    (!!pluginEnginePending || !!pluginEngineSession || (!actualRoute && !!pluginEngines?.active)) &&
    !modelGroups?.managedMeta?.pendingSwitch;
  const closedRemoteSkipCapabilities = closedRemotePluginTrigger || closedRemoteFallbackTrigger;
  const activeTriggerPluginProviderId =
    pluginEnginePending?.providerId ??
    pluginEngineSession?.providerId ??
    (!actualRoute ? pluginEngines?.active?.providerId : undefined);
  const closedRemotePluginNeedsHostProviders =
    !!pluginEngineHostProviderIdFromProviderId(activeTriggerPluginProviderId);
  const cc = useAgentCapabilities(
    !closedRemoteTrigger || (!closedRemoteSkipCapabilities && (!agentKind || agentKind === 'claude-code'))
      ? 'claude-code'
      : null,
    deviceId,
  );
  const codex = useAgentCapabilities(
    !closedRemoteTrigger || (!closedRemoteSkipCapabilities && (!agentKind || agentKind === 'codex'))
      ? 'codex'
      : null,
    deviceId,
  );
  const pi = useAgentCapabilities(
    !closedRemoteTrigger || (!closedRemoteSkipCapabilities && (!agentKind || agentKind === 'pi'))
      ? 'pi'
      : null,
    deviceId,
  );
  const gatewayPricing = useGatewayModelPricing();
  const referencePricing = useReferenceModelPricing();
  const { accountTier: modelAccessAccountTier } = useModelAccessStatus();
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(
    (closedRemotePluginTrigger && !closedRemotePluginNeedsHostProviders) || closedRemoteFallbackTrigger
      ? undefined
      : deviceId,
  );
  const sshCodexProviders = sshCodex?.providers;
  const sshCatalogProviders = useMemo(
    () => (sshCodexProviders ? mergeSshCodexCatalog(localProviders.providers, sshCodexProviders) : null),
    [localProviders.providers, sshCodexProviders],
  );
  const localTaskProviders = useMemo(
    () => withFollowedAccountSource(localProviders.providers.map(withSubscriptionDisplayModels), taskSourceProvider ?? null),
    [localProviders.providers, taskSourceProvider],
  );
  const providers = deviceId
    ? remoteProviders.providers
    : providersOverride ?? sshCatalogProviders ?? localTaskProviders;
  const sshCodexCurrent = sshCodex !== undefined && agentKind === 'codex';
  const unifiedPanel = useUnifiedPanel && (remoteAgent !== undefined || !(deviceId && remoteProviders.unsupported));
  const remoteModelListStatus = resolveRemoteModelListStatus({
    deviceId: closedRemoteSkipCapabilities ? undefined : deviceId,
    agentKind,
    cc,
    codex,
    pi,
    providers: remoteProviders,
  });
  remoteModelListStatusRef.current = remoteModelListStatus;
  const remoteModelLoading = (draftModelPending && !!deviceId) || providersOverrideState?.status === 'loading' ||
    (sshCodexCurrent && sshCodex?.status === 'loading') || (!!deviceId && remoteModelListStatus === 'loading');
  const localModelLoading = (draftModelPending && !deviceId) || (!deviceId && !providersOverride && !sshCodexCurrent && !localProviders.loadFailed && (
    localProviders.loading ||
    (agentKind === 'codex' ? codex.loading : agentKind === 'pi' ? pi.loading : cc.loading)
  ));
  const visibleModels = useMemo(
    () =>
      selectVisibleModels({
        agentKind,
        deviceId,
        providers,
        deviceCcModels: cc.capabilities?.availableModels ?? [],
        deviceCodexModels: codex.capabilities?.availableModels ?? [],
        devicePiModels: pi.capabilities?.availableModels ?? [],
        excludeSubscriptionDirect,
        excludeChatBridgedCodex,
      }),
    [
      agentKind,
      deviceId,
      providers,
      cc.capabilities,
      codex.capabilities,
      pi.capabilities,
      excludeSubscriptionDirect,
      excludeChatBridgedCodex,
    ],
  );

  const routeProvider = currentProviderId ? providers.find((p) => p.id === currentProviderId) : undefined;
  const unconfirmedList = !!actualRoute && !deviceId && !providersOverride && !sshCodexCurrent &&
    routeProvider?.subscriptionReadUnavailable === true && !routeProvider.suspended && !routeProvider.removed;
  const routeModel = routeProvider && agentKind ? getModel(routeProvider, modelId, agentKind) : undefined;
  const currentModel = routeModel
    ? { ...routeModel, displayName: routeModel.name, id: modelId }
    : visibleModels.find((m) => m.id === modelId);
  const agentCapabilities = agentKind === 'claude-code' ? cc : agentKind === 'codex' ? codex : pi;
  const confirmedRemoteModel = actualRoute && agentIdentity?.state === 'current' && !!currentModel &&
    agentCapabilities.capabilities != null && !agentCapabilities.error &&
    !isProviderAccessDeniedError(remoteProviders.error);
  const remoteModelLoadFailed = providersOverrideState?.status === 'error' ||
    (sshCodexCurrent && sshCodex?.status === 'error') ||
    (!!deviceId && remoteModelListStatus === 'error' && !confirmedRemoteModel);
  const managedAutoSwitchTrigger =
    !!actualRoute &&
    (modelGroups?.managedMeta?.autoSwitch === true || modelGroups?.managedMeta?.pendingSwitch === true) &&
    !selectionPreparation &&
    !optimisticModelSelection &&
    !pluginEnginePending &&
    !providersOverride &&
    !sshCodexCurrent;
  const triggerRemoteModelLoadFailed = remoteModelLoadFailed && !managedAutoSwitchTrigger;
  const displayProvider = agentKind
    ? modelDisplayProvider(providers, currentProviderId, modelId, agentKind, actualRoute)
    : undefined;
  const managedRouteLocalFallback = managedAutoSwitchTrigger && remoteModelLoadFailed && agentKind
    ? localProviders.providers
        .map((provider) => {
          const model = findCatalogModel(provider, modelId, agentKind, { exact: true });
          return model ? { provider, model } : undefined;
        })
        .find((match) => match !== undefined)
    : undefined;
  const localFallbackName = (!actualRoute && deviceId && remoteModelListStatus === 'ready' && agentKind
    ? localProviders.providers
        .map((provider) => findCatalogModel(provider, modelId, agentKind, { exact: true })?.name)
        .find((name) => name !== undefined)
    : undefined) ?? managedRouteLocalFallback?.model.name;
  const actualRouteLocalFallbackName = actualRoute && deviceId && remoteModelLoading && !draftModelPending && agentKind
    ? (currentProviderId
        ? findCatalogModel(
            localProviders.providers.find((provider) => provider.id === currentProviderId),
            modelId,
            agentKind,
            { exact: true },
          )?.name
        : undefined) ??
      localProviders.providers
        .filter((provider) => provider.source === 'builtin')
        .map((provider) => findCatalogModel(provider, modelId, agentKind, { exact: true })?.name)
        .find((name) => name !== undefined)
    : undefined;
  const providerCatalogName = agentKind ? findCatalogModel(displayProvider, modelId, agentKind)?.name : undefined;
  const catalogName = providerCatalogName ?? currentModel?.displayName;
  const nameToCache = currentProviderId == null ? catalogName : providerCatalogName;
  const labelKey = JSON.stringify([deviceId ?? null, currentProviderId ?? null, agentKind, modelId]);
  const lastModelName = useRef<{ key: string; name: string | undefined } | null>(null);
  const nameCacheKey = useMemo(
    () => (agentKind && modelId && !providersOverride && !sshCodexCurrent
      ? { deviceId: deviceId ?? null, providerId: currentProviderId ?? null, agentKind, modelId }
      : null),
    [agentKind, modelId, providersOverride, sshCodexCurrent, deviceId, currentProviderId],
  );
  const nameCacheGeneration = getModelDisplayNameCacheGeneration();
  const catalogPending = remoteModelLoading || localModelLoading || unconfirmedList;
  const canBorrowModelName = catalogPending || (managedAutoSwitchTrigger && remoteModelLoadFailed);
  const cachedModelName = nameCacheKey && canBorrowModelName && !triggerRemoteModelLoadFailed && catalogName === undefined
    ? readCachedModelDisplayName(nameCacheKey)
    : undefined;
  const silentSwitchModel = silentSwitchTarget && routeProvider && silentSwitchTarget !== agentKind
    ? getModel(routeProvider, modelId, silentSwitchTarget)
    : undefined;
  const modelName = (silentSwitchModel?.silentSwitch === true ? silentSwitchModel.name : undefined)
    ?? catalogName
    ?? localFallbackName
    ?? ((!managedAutoSwitchTrigger || canBorrowModelName) && lastModelName.current?.key === labelKey
      ? lastModelName.current.name : undefined)
    ?? cachedModelName
    ?? actualRouteLocalFallbackName;
  useEffect(() => {
    if (catalogName !== undefined) {
      lastModelName.current = { key: labelKey, name: catalogName };
      if (nameCacheKey && nameToCache !== undefined) {
        recordModelDisplayName(nameCacheKey, nameToCache, nameCacheGeneration);
        if (currentProviderId == null && displayProvider?.id && providerCatalogName !== undefined) {
          recordModelDisplayName(
            { ...nameCacheKey, providerId: displayProvider.id },
            providerCatalogName,
            nameCacheGeneration,
          );
        }
      }
    } else if (lastModelName.current?.key !== labelKey) {
      lastModelName.current = { key: labelKey, name: undefined };
    }
  }, [labelKey, catalogName, nameCacheKey, nameToCache, currentProviderId, displayProvider?.id, providerCatalogName]);
  const efforts = currentModel?.efforts ?? [];

  const currentAgentKind: AgentKind | null = useMemo(() => {
    if (agentKind) return agentKind;
    if (!currentModel) return null;
    if (providers.some((p) => providerOffersModel(p, currentModel.id, 'claude-code'))) {
      return 'claude-code';
    }
    if (providers.some((p) => providerOffersModel(p, currentModel.id, 'codex'))) {
      return 'codex';
    }
    return null;
  }, [currentModel, providers, agentKind]);

  const effortMeta = useMemo(() => {
    const levels =
      currentAgentKind === 'claude-code'
        ? (cc.capabilities?.effortLevels ?? [])
        : currentAgentKind === 'codex'
          ? (codex.capabilities?.effortLevels ?? [])
          : [];
    return new Map(levels.map((e) => [e.id, e.displayName]));
  }, [currentAgentKind, cc.capabilities, codex.capabilities]);
  const labelOf = (e: Effort) => modelEffortLabel(t, currentModel, e, effortMeta.get(e));

  const { hasConnectedSource, loading: providersLoading } = useConnectedSource(
    currentAgentKind,
    modelId,
  );
  const activeSourceId = useMemo<string | null>(
    () =>
      currentAgentKind
        ? (actualRoute ? actualSourceIdForModel : effectiveSourceIdForModel)(
            providers,
            currentProviderId,
            modelId,
            currentAgentKind,
          )
        : null,
    [providers, currentAgentKind, currentProviderId, modelId, actualRoute],
  );
  const draftActivePluginEngine = !pluginEngineSession && !pluginEnginePending ? pluginEngines?.active ?? null : null;
  const triggerRouting = resolveModelSelectorTriggerRouting({
    modelGroups,
    pendingSelection: !!selectionPreparation || !!optimisticModelSelection || !!pluginEnginePending,
    hasUnifiedSelect: !!onUnifiedSelect,
    providersOverride: !!providersOverride,
    sshCatalog: sshCodex !== undefined,
    checkSavedSource: !!checkSavedSource,
    currentProviderId: draftActivePluginEngine ? draftActivePluginEngine.providerId : currentProviderId,
    activeSourceId: draftActivePluginEngine ? draftActivePluginEngine.providerId : activeSourceId,
    modelId: draftActivePluginEngine ? draftActivePluginEngine.modelId : modelId,
    agentDeviceId: draftActivePluginEngine
      ? (draftActivePluginEngine.deviceId ?? null)
      : (remoteAgent?.selectedDeviceId ?? agentDevice?.deviceId ?? null),
    activePluginEngine: modelGroups?.onAttach && !modelGroups.managedMeta?.pendingSwitch
      ? draftActivePluginEngine
      : null,
    t,
  });
  const {
    effectiveTriggerModelGroup,
    activeSourceRouteName,
    activeManagedRouteName,
    activeRouteBadgeName,
    shownModelGroupRow,
  } = triggerRouting;
  const nativeSourceRouteModelId = activeRouteBadgeName && !draftActivePluginEngine && !pluginEngineSession && !pluginEnginePending
    ? modelId : null;
  const triggerModelName = (nativeSourceRouteModelId ? sourceRouteCatalogName(nativeSourceRouteModelId) : undefined)
    ?? resolvedTriggerSource?.modelName ?? modelName;
  const workerModelName = (purpose === 'task-config' || purpose === 'remote-worker-default') && modelId && triggerModelName
    ? workerCatalogDisplayName(modelId, triggerModelName) : triggerModelName;
  const localizedName = workerModelName ? localizedModelName(workerModelName, t) : undefined;
  const triggerRemoteModelLoading =
    remoteModelLoading && !(actualRoute && Boolean(modelId) && !draftModelPending && Boolean(localizedName));
  const unknownLabel = modelId && unknownModelLabel ? unknownModelLabel(modelId).trim() : '';
  const followResolved = !!fallbackOption?.active && !!fallbackOption.badge && !!localizedName;
  const followLabelShown = !!fallbackOption?.active && !followResolved;
  const managedAutoSwitchFallbackLabel = managedAutoSwitchTrigger && remoteModelLoadFailed
    ? ((modelId ? displayNameOfStoredModelId(modelId) : null) || modelGroups?.managedMeta?.routeName || null)
    : null;
  const displayLabel = followLabelShown && fallbackOption
    ? fallbackOption.label
    : (localizedName ??
      (triggerRemoteModelLoading ? t('newChat.modelSelector.remoteLoading') : null) ??
      (draftModelPending ? t('newChat.modelSelector.trigger.loading') : null) ??
      (triggerRemoteModelLoadFailed ? t('newChat.modelSelector.remoteLoadFailedShort') : null) ??
      managedAutoSwitchFallbackLabel ??
      (unknownLabel !== '' ? unknownLabel : null) ??
      (preserveDraftModel && modelId ? displayNameOfStoredModelId(modelId) : null) ??
      (unconfirmedList ? modelId : null) ??
      (modelId
        ? t(localModelLoading
            ? 'newChat.modelSelector.trigger.loading'
            : 'newChat.modelSelector.trigger.unresolved')
        : placeholder ?? t('newChat.modelSelector.trigger.placeholder')));
  const showingPlaceholder = !modelId && !fallbackOption?.active && !preserveDraftModel;
  const agentName =
    agentIdentity && !followLabelShown
      ? agentIdentity.vendorKey === 'cc'
        ? t('newChat.modelSelector.trigger.agent.claudeCode')
        : agentIdentity.vendorKey === 'pi'
          ? t('newChat.modelSelector.trigger.agent.pi')
          : t('newChat.modelSelector.trigger.agent.codex')
      : null;
  const baseDisplayIdentityLabel = agentName
    ? `${agentName} · ${displayLabel}`
    : displayLabel;
  const remoteStatusLabel = currentModel
    ? triggerRemoteModelLoading
      ? t('newChat.modelSelector.remoteLoading')
      : triggerRemoteModelLoadFailed
        ? t('newChat.modelSelector.remoteLoadFailedShort')
        : null
    : null;
  const displayIdentityLabel = remoteStatusLabel
    ? `${baseDisplayIdentityLabel} · ${remoteStatusLabel}`
    : baseDisplayIdentityLabel;
  const noSource =
    !draftModelPending &&
    !providersOverride &&
    !sshCodexCurrent &&
    !actualRoute &&
    !preserveDraftModel &&
    !!onProviderChange &&
    !!onNavigateToProviders &&
    !deviceId &&
    !!currentAgentKind &&
    !providersLoading &&
    !hasConnectedSource &&
    !providers.some(provider => !provider.suspended && !provider.removed &&
      provider.subscriptionDisplayModels?.[currentAgentKind]?.length);
  const triggerProvider = actualRoute && routeProvider
    ? routeProvider
    : providers.find((provider) => provider.id === activeSourceId);
  const triggerProviderModel = triggerProvider && currentAgentKind
    ? getModel(triggerProvider, modelId, currentAgentKind)
    : undefined;
  const activeThinkingToggle =
    currentAgentKind === 'pi' &&
    triggerProviderModel?.thinkingToggle === true;
  const fallbackResolvedEffort = !efforts.length && resolvedTriggerSource?.effort
    ? (resolvedTriggerSource.effort as Effort)
    : null;
  const showEffort =
    !followLabelShown &&
    !activeThinkingToggle &&
    ((efforts.length > 0 && efforts.includes(effort)) || fallbackResolvedEffort !== null);
  const displayEffort = fallbackResolvedEffort ?? effort;
  const fullEffortLabel = showEffort
    ? (fallbackResolvedEffort
        ? modelEffortLabel(t, currentModel, fallbackResolvedEffort, resolvedTriggerSource?.effortDisplayName)
        : labelOf(effort))
    : activeThinkingToggle && thinkingEnabled
      ? t('newChat.modelSelector.thinking')
      : null;
  const effortLabel = showEffort
    ? modelCompactEffortLabel(
        resolvedTranslationLanguage(i18n),
        t,
        currentModel,
        displayEffort,
        fallbackResolvedEffort ? resolvedTriggerSource?.effortDisplayName : effortMeta.get(effort),
      )
    : null;
  const triggerActiveProvider = triggerProvider;
  const fallbackMarkProvider = !resolvedTriggerSource && !activeSourceId ? managedRouteLocalFallback?.provider : undefined;
  const markSourceId = draftModelPending
    ? null
    : (resolvedTriggerSource
        ? (currentProviderId ?? (resolvedTriggerSource.modelIcon || resolvedTriggerSource.providerLogoKind ? 'remote' : null))
        : (activeSourceId ?? fallbackMarkProvider?.id ?? null));
  const markProvider = resolvedTriggerSource ? resolvedTriggerSource.provider : (triggerActiveProvider ?? fallbackMarkProvider);
  const triggerModelIcon = resolvedTriggerSource
    ? (resolvedTriggerSource.modelIcon ?? (markProvider && agentKind ? getModel(markProvider, modelId, agentKind)?.icon : undefined))
    : (triggerProviderModel?.icon ?? managedRouteLocalFallback?.model.icon);
  const markProviderLogoKind = resolvedTriggerSource?.providerLogoKind ?? markProvider?.logoKind;
  const disconnectedProvider = currentProviderId
    ? providers.find((p) => p.id === currentProviderId)
    : undefined;
  const disconnectedModelIcon =
    disconnectedProvider && currentAgentKind
      ? getModel(disconnectedProvider, modelId, currentAgentKind)?.icon
      : undefined;
  const triggerFastSupported =
    triggerActiveProvider && currentAgentKind
      ? modelSupportsFastMode(triggerActiveProvider, modelId, currentAgentKind)
      : !!currentModel?.supportsFastMode;
  const triggerFastOn = triggerFastSupported ? fastMode ?? false : false;
  const canCheckSavedSource = checkSavedSource && !deviceId && !localModelLoading
    && !localProviders.loadFailed && !routeProvider?.subscriptionReadUnavailable;
  const movedAutoSource = canCheckSavedSource && currentAgentKind && modelId !== 'auto'
    && movedCindyAutoSourceId(providers, { agent: currentAgentKind, model: modelId, providerId: currentProviderId ?? null });
  const savedSourceDisconnected = canCheckSavedSource && !movedAutoSource && isSelectedSourceDisconnected({
    providers,
    agent: currentAgentKind,
    modelId,
    selectedProviderId: currentProviderId,
    providersLoading: false,
  });
  const pendingMergedRoute = modelGroups?.managedMeta?.pendingSwitch && modelGroups.managedMeta.isSourceRoute
    ? modelGroups.config.routes.find((route) => route.id === modelGroups.managedMeta?.selection.id)
    : undefined;
  const pendingRouteModelId = pendingMergedRoute?.candidates.some((candidate) => !candidate.off && candidate.agentKind !== 'acp')
    ? pendingMergedRoute.parent?.model : undefined;
  const pendingRouteModelName = pendingRouteModelId ? sourceRouteCatalogName(pendingRouteModelId) : undefined;
  const shownModelGroupName = pendingRouteModelName
    ? localizedModelName(pendingRouteModelName, t) : shownModelGroupRow?.name;
  const routeCatalogHostId = remoteAgent?.catalogHostDeviceId ?? remoteAgent?.homeDeviceId ?? deviceId;
  const pendingRouteCatalogKeys = [...new Set((pendingMergedRoute?.candidates ?? []).flatMap((candidate) => {
    if (candidate.off || candidate.agentKind === 'acp' || !candidate.agentDeviceId) return [];
    const key = modelCatalogKey(candidate.agentDeviceId, routeCatalogHostId);
    return key ? [key] : [];
  }))];
  const pendingRouteCatalogs = useDevicesProviders(pendingRouteCatalogKeys, { retainDisplaySnapshot: true });
  const pendingRouteProvidersAt = (candidateDeviceId?: string) => {
    if (!candidateDeviceId) return providers;
    const key = modelCatalogKey(candidateDeviceId, routeCatalogHostId);
    const catalog = key ? pendingRouteCatalogs.get(key) : undefined;
    return catalog ? remoteAgentProviders(catalog.providers) : [];
  };
  const isManagedCustomRoute = !!modelGroups?.managedMeta && !modelGroups.managedMeta.isSourceRoute;
  const managedCustomPendingSwitch = isManagedCustomRoute && modelGroups?.managedMeta?.pendingSwitch === true;
  const managedCustomSettled = isManagedCustomRoute && !managedCustomPendingSwitch;
  const managedCustomPluginEngine = managedCustomSettled && !pluginEnginePending && pluginEngineSession
    ? pluginEngineSession
    : null;
  const managedCustomPluginEffort = managedCustomPluginEngine
    ? resolvePluginEngineEffort(
        managedCustomPluginEngine.engine,
        managedCustomPluginEngine.modelId,
        managedCustomPluginEngine.effort,
        'session',
      )
    : null;
  const managedCustomPluginCompactEffort = managedCustomPluginEffort
    ? modelCompactEffortLabel(resolvedTranslationLanguage(i18n), t, null, managedCustomPluginEffort)
    : null;
  const managedCustomPluginFullEffort = managedCustomPluginEffort
    ? modelEffortLabel(t, null, managedCustomPluginEffort)
    : null;
  const managedCustomActualModelName = managedCustomSettled
    ? (managedCustomPluginEngine
        ? pluginEngineModelName(managedCustomPluginEngine.engine, managedCustomPluginEngine.modelId) ?? null
        : localizedName ?? null)
    : null;
  const managedCustomCompactModelName = managedCustomActualModelName
    ? compactModelDisplayName(managedCustomActualModelName)
    : null;
  const deferredRouteEffort = modelGroups?.managedMeta?.pendingSwitch ? modelGroups.managedMeta.deferredEffort : null;
  const deferredRouteEffortLabel = deferredRouteEffort
    ? t(`effortLevels.${deferredRouteEffort}`, { defaultValue: deferredRouteEffort })
    : undefined;
  const managedSelection = modelGroups?.managedMeta?.selection;
  const managedRouteConfig = managedSelection?.deviceId
    ? modelGroups?.devices?.find((device) => device.deviceId === managedSelection.deviceId)?.config
    : modelGroups?.config;
  const managedRoute = managedSelection && managedRouteConfig?.routes.find((item) => item.id === managedSelection.id);
  const pendingUniformEffort = managedCustomPendingSwitch && managedRoute
    ? modelGroupUniformEffort(managedRoute) as Effort | null
    : null;
  const pendingSourceEffortLabel = pendingUniformEffort
    ? t(`effortLevels.${pendingUniformEffort}`, { defaultValue: pendingUniformEffort })
    : managedCustomPendingSwitch && managedRoute ? t('modelGroups.picker.customEffort') : undefined;
  const routeTaskEffort = shownModelGroupRow && !isManagedCustomRoute
    ? sanitizeModelGroupRouteEffort(modelGroups?.taskEffort?.value)
    : null;
  const shownModelGroupEffortLabel = managedCustomSettled
    ? (managedCustomPluginEngine ? managedCustomPluginCompactEffort : effortLabel) ?? undefined
    : managedCustomPendingSwitch
      ? deferredRouteEffortLabel ?? pendingSourceEffortLabel
      : modelGroups?.managedMeta?.pendingSwitch ? deferredRouteEffortLabel : routeTaskEffort
        ? t(`effortLevels.${routeTaskEffort}`, { defaultValue: routeTaskEffort })
        : shownModelGroupRow?.effortLabel;
  const shownModelGroupFullEffortLabel = managedCustomSettled
    ? (managedCustomPluginEngine ? managedCustomPluginFullEffort : fullEffortLabel)
    : shownModelGroupEffortLabel ?? null;
  const pendingManagedRouteSwitch = modelGroups?.managedMeta?.pendingSwitch === true && !pluginEnginePending;
  const showSourceDisconnected = !noSource && !!currentProviderId && !pendingManagedRouteSwitch &&
    (savedSourceDisconnected || (sourceDisconnected && (actualRoute || !activeSourceRouteName)));
  const selectedSourceUnavailable = showSourceDisconnected && disconnectedProvider?.connected === true &&
    !!currentAgentKind && chatEligibleSourcesForModel([disconnectedProvider], modelId, currentAgentKind, { includeDisabled: true }).length === 0;
  const lastConfirmedAt = unconfirmedList ? routeProvider?.subscriptionModelsConfirmedAt : undefined;
  const showStaleList = !pendingManagedRouteSwitch && unconfirmedList && (showSourceDisconnected || lastConfirmedAt !== undefined);
  const staleUnreachable = showStaleList && routeProvider?.subscriptionReadUnreachable === true;
  const showSourceIssue = !draftModelPending && (showSourceDisconnected || showStaleList);
  const silentSwitchAgent = silentSwitchTarget && silentSwitchModel?.silentSwitch === true &&
    selectedSourceUnavailable && !showStaleList
    ? agentOptionOf(silentSwitchTarget === 'claude-code' ? 'cc' : silentSwitchTarget)
    : null;
  const showSourceWarning = showSourceIssue && !silentSwitchAgent;
  const issueColor = showStaleList ? 'text-[var(--text-secondary)]' : 'text-[var(--error-fg)]';
  const IssueIcon = staleUnreachable ? WifiOff : showStaleList ? Clock3 : selectedSourceUnavailable ? CircleAlert : Unplug;
  const unreachableVendorKey = routeProvider?.subscriptionAccountPool
    ? PROVIDER_TITLE_KEY[routeProvider.subscriptionAccountPool] : undefined;
  const sourceIssueLabel = staleUnreachable
    ? t('newChat.modelSelector.source.unreachable', {
      source: unreachableVendorKey ? t(unreachableVendorKey) : routeProvider ? providerDisplayName(routeProvider, t) : currentProviderId,
    })
    : t(showStaleList ? 'newChat.modelSelector.source.unconfirmed' : selectedSourceUnavailable
      ? 'newChat.modelSelector.source.unavailable'
      : 'newChat.modelSelector.source.disconnected');
  const sourceIssueHeaderLabel = staleUnreachable ? t('newChat.modelSelector.source.unreachableDetail') : sourceIssueLabel;
  const baseAriaLabel = noSource
    ? t('newChat.modelSelector.source.connect')
    : showSourceWarning
      ? `${sourceIssueLabel}: ${displayIdentityLabel}`
      : silentSwitchAgent
        ? t('newChat.modelSelector.trigger.pendingAria', {
            agent: silentSwitchAgent.label,
            model: displayLabel,
          })
      : agentIdentity?.state === 'pending' && agentName
        ? fullEffortLabel
          ? t('newChat.modelSelector.trigger.pendingAriaWithEffort', {
              agent: agentName,
              model: displayLabel,
              effort: fullEffortLabel,
            })
          : t('newChat.modelSelector.trigger.pendingAria', {
              agent: agentName,
              model: displayLabel,
            })
        : fullEffortLabel
          ? t('newChat.modelSelector.trigger.ariaWithEffort', {
              model: displayIdentityLabel,
              effort: fullEffortLabel,
            })
          : t('newChat.modelSelector.trigger.aria', { model: displayIdentityLabel });
  const describeSelection = (selection: SessionRuntimeProfileProjection): string => {
    const provider = modelDisplayProvider(providers, selection.providerId, selection.model, selection.agentKind, true);
    const model = findCatalogModel(provider, selection.model, selection.agentKind);
    const selectionKey = JSON.stringify([deviceId ?? null, selection.providerId, selection.agentKind, selection.model]);
    const name = selectionKey === labelKey ? localizedName : model?.name ? localizedModelName(model.name, t) : undefined;
    const vendor = selection.agentKind === 'claude-code' ? 'Claude Code' : selection.agentKind === 'pi' ? 'Pi' : 'Codex';
    return [vendor, name ?? t('newChat.modelSelector.trigger.placeholder'), provider ? providerDisplayName(provider, t) : selection.providerId,
      selection.effort ? modelEffortLabel(t, model, selection.effort) : null,
      selection.fastMode ? t(selection.fastMode === 'ultrafast' ? 'newChat.modelSelector.speed.ultrafast' : 'newChat.modelSelector.meta.fastBadge') : null].filter(Boolean).join(' · ');
  };
  const pendingRouteTitle = shownModelGroupRow && modelGroups?.managedMeta?.pendingSwitch
    ? [shownModelGroupName, deferredRouteEffortLabel,
        t('modelGroups.picker.routeDecides', { name: modelGroups.managedMeta.routeName })].filter(Boolean).join(' · ')
    : null;
  const pluginEngineModelLabel = (knownName: string | null | undefined, pluginModelId: string): string =>
    knownName ?? (!pluginModelId || pluginModelId === PLUGIN_ENGINE_DEFAULT_MODEL
      ? t('newChat.pluginEngines.defaultModel')
      : t('newChat.modelSelector.trigger.unresolved'));
  const currentRouteDescription = !pendingRouteTitle ? null : pluginEngineSession
    ? [pluginEngineSession.engineName, pluginEngineModelLabel(
        pluginEngineModelName(pluginEngineSession.engine, pluginEngineSession.modelId) ?? pluginEngineSession.modelName,
        pluginEngineSession.modelId,
      )].join(' · ')
    : currentSelection ? describeSelection(currentSelection) : null;
  const pendingSelectionTitle = pendingRouteTitle
    ? currentRouteDescription
      ? t('newChat.modelSelector.trigger.currentAndNext', { current: currentRouteDescription, next: pendingRouteTitle })
      : pendingRouteTitle
    : silentSwitchAgent && currentAgentKind
    ? t('newChat.modelSelector.trigger.currentAndNext', {
        current: `${agentOptionOf(currentAgentKind === 'claude-code' ? 'cc' : currentAgentKind).label} · ${displayLabel}`,
        next: `${silentSwitchAgent.label} · ${displayLabel}`,
      })
    : currentSelection && (agentIdentity?.state === 'pending' || selectionPreparation) && currentAgentKind
    ? t('newChat.modelSelector.trigger.currentAndNext', {
        current: describeSelection(currentSelection),
        next: describeSelection({ agentKind: currentAgentKind, model: modelId, providerId: currentProviderId ?? null, effort: showEffort ? effort : null, fastMode: triggerFastOn }),
      })
    : null;
  const agentDeviceLabel = activeManagedRouteName
    ? t('modelGroups.picker.managedBy', { name: activeManagedRouteName })
    : activeSourceRouteName
    ? t('modelGroups.picker.routeDecides', { name: activeSourceRouteName })
    : agentDevice
    ? agentDevice.name
      ? t('newChat.modelSelector.trigger.agentDevice', { device: agentDevice.name })
      : t('newChat.modelSelector.trigger.agentDeviceUnnamed')
    : null;
  const withAgentDeviceLabel = (label: string): string =>
    agentDeviceLabel ? `${label} · ${agentDeviceLabel}` : label;
  const activePluginModel = pluginModels?.active ?? null;
  const triggerTitleBase = withAgentDeviceLabel(pendingSelectionTitle
    ? `${pendingSelectionTitle}${showSourceWarning ? ` · ${sourceIssueLabel}` : ''}`
    : showSourceWarning ? baseAriaLabel : displayIdentityLabel);
  const effortForBoundRoute = (engine: PluginEngineChoice | null | undefined, providerId: string, modelId: string, requested?: unknown) => {
    const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
    return boundByokPluginEffort(engine, providers.find(provider => provider.id === hostProviderId), modelId, requested);
  };
  const resolveTriggerEffort = (
    engine: PluginEngineChoice | null | undefined, providerId: string, modelId: string, requested?: unknown,
    purpose: 'session' | 'new-task' = 'new-task',
  ) => {
    const boundEffort = effortForBoundRoute(engine, providerId, modelId, requested);
    return boundEffort ? boundEffort.effort : resolvePluginEngineEffort(engine, modelId, requested, purpose);
  };
  const resolveTriggerSpeed = (
    engine: PluginEngineChoice | null | undefined, providerId: string, modelId: string, requested: unknown,
  ) => !pluginEngineHostProviderIdFromProviderId(providerId) && resolvePluginEngineFastMode(engine, modelId, requested);
  const selectedTriggerEngine: {
    name: string;
    engine: PluginEngineChoice | null;
    iconDataUrl?: string;
    providerId: string;
    modelId: string;
    effort: PluginEngineEffort | null;
    fastMode: boolean | 'ultrafast';
    pending?: boolean;
  } | null = pluginEnginePending
    ? {
        name: pluginEnginePending.engineName,
        engine: pluginEnginePending.engine,
        iconDataUrl: pluginEnginePending.engine?.iconDataUrl,
        providerId: pluginEnginePending.providerId,
        modelId: pluginEnginePending.modelId,
        effort: resolveTriggerEffort(pluginEnginePending.engine, pluginEnginePending.providerId, pluginEnginePending.modelId, pluginEnginePending.effort),
        fastMode: resolveTriggerSpeed(pluginEnginePending.engine, pluginEnginePending.providerId, pluginEnginePending.modelId, pluginEnginePending.fastMode),
        pending: true,
      }
    : pluginEngineSession && !shownModelGroupRow
    ? {
        name: pluginEngineSession.engineName,
        engine: pluginEngineSession.engine,
        iconDataUrl: pluginEngineSession.engine?.iconDataUrl ?? pluginEngineSession.iconDataUrl ?? undefined,
        providerId: pluginEngineSession.providerId,
        modelId: pluginEngineSession.modelId,
        effort: pluginEngineSession.engine
          ? resolveTriggerEffort(pluginEngineSession.engine, pluginEngineSession.providerId, pluginEngineSession.modelId, pluginEngineSession.effort, 'session')
          : (pluginEngineSession.resolvedEffort ?? null),
        fastMode: !!pluginEngineSession.speedConfigurable
          && resolveTriggerSpeed(pluginEngineSession.engine, pluginEngineSession.providerId, pluginEngineSession.modelId, pluginEngineSession.fastMode),
      }
    : (() => {
        const active = shownModelGroupRow ? null : pluginEngines?.active;
        if (!active) return null;
        const engine = findPluginEngineForDisplay(pluginEngines?.engines, active);
        return {
          name: activeSourceRouteName
            ?? (engine
              ? pluginEngineChoiceLabel(engine)
              : resolvedTriggerSource?.sourceName ?? t('newChat.pluginEngines.genericName')),
          engine: engine ?? null,
          iconDataUrl: engine?.iconDataUrl,
          providerId: active.providerId,
          modelId: active.modelId,
          effort: configurationEnabled === true
            ? resolveTriggerEffort(engine, active.providerId, active.modelId, active.effort)
            : null,
          fastMode: configurationEnabled === true && !!pluginEngines?.speedConfigurable
            && resolveTriggerSpeed(engine, active.providerId, active.modelId, active.fastMode),
        };
      })();
  const triggerHostProviderId = pluginEngineHostProviderIdFromProviderId(selectedTriggerEngine?.providerId);
  const hostProvider = triggerHostProviderId ? providers.find(item => item.id === triggerHostProviderId) : undefined;
  const routedHarness = triggerHostProviderId && !triggerHostProviderId.startsWith('byok-')
    && !deviceId && !pluginEngineSession?.agentDeviceId && !activeRouteBadgeName
    && selectedTriggerEngine?.engine && !selectedTriggerEngine.engine.deviceId
    && isAntigravityEngine(selectedTriggerEngine.engine)
    && (!hostProvider || (hostProvider.source === 'user' && !hostProvider.auth.native && hostProvider.access?.kind !== 'subscription'))
      ? selectedTriggerEngine.engine : null;
  const routedSourceName = routedHarness && hostProvider?.name.trim() ? providerDisplayName(hostProvider, t) : null;
  const triggerEngine = routedHarness && selectedTriggerEngine
    ? {
        ...selectedTriggerEngine,
        name: [pluginEngineHarnessName(routedHarness), routedSourceName].filter(Boolean).join(' · '),
        iconDataUrl: pluginEngineHarnessIconDataUrl(routedHarness),
      }
    : selectedTriggerEngine;
  const triggerEngineEffortLabel = triggerEngine?.effort
    ? modelCompactEffortLabel(resolvedTranslationLanguage(i18n), t, null, triggerEngine.effort)
    : null;
  const triggerEngineFullEffortLabel = triggerEngine?.effort
    ? modelEffortLabel(t, null, triggerEngine.effort)
    : null;
  const triggerEngineSpeedLabel = triggerEngine?.fastMode ? pluginEngineSpeedLabel(triggerEngine.fastMode) : null;
  const shownTriggerFast = triggerEngine ? triggerEngine.fastMode : triggerFastOn;
  const hostModelName = triggerEngine && hostProvider
    ? hostRoutedPluginEngineModelName(hostProvider, triggerEngine.engine, triggerEngine.modelId)
    : undefined;
  const fallbackSessionModelName = !triggerEngine?.engine && !triggerEngine?.pending
    ? (pluginEngineSession?.modelName ?? null)
    : null;
  const triggerEngineKnownModelName = triggerEngine
    ? triggerHostProviderId
      ? (() => {
          const resolvedHostName = hostModelName ?? fallbackSessionModelName ?? undefined;
          return resolvedHostName && localizedModelName(resolvedHostName, t);
        })()
      : pluginEngineModelName(triggerEngine.engine, triggerEngine.modelId)
        ?? (!triggerEngine.engine ? (fallbackSessionModelName ?? resolvedTriggerSource?.modelName ?? null) : null)
    : null;
  const showBoundModelRemoved = pluginEngineSession?.bindingRemoved === true && triggerEngine != null
    && !triggerEngine.pending && !triggerEngineKnownModelName && triggerHostProviderId?.startsWith('byok-');
  const triggerEngineModelLabel = showBoundModelRemoved
    ? t('chat.errorBanner.chooseAnotherModel')
    : triggerEngine ? pluginEngineModelLabel(triggerEngineKnownModelName, triggerEngine.modelId) : null;
  const triggerEngineIsDraftRoute = !!activeSourceRouteName && !pluginEnginePending && !pluginEngineSession;
  const triggerTitle = triggerEngine
    ? [
        triggerEngine.pending
          ? t('newChat.modelSelector.trigger.agent.pending', { agent: triggerEngine.name })
          : triggerEngine.name,
        triggerEngineModelLabel,
        triggerEngineFullEffortLabel,
        triggerEngineSpeedLabel,
        (triggerEngineIsDraftRoute || (!!activeManagedRouteName && !triggerEngine.pending)) ? agentDeviceLabel : null,
      ].filter(Boolean).join(' · ')
    : activePluginModel
    ? `${activePluginModel.name} · ${activePluginModel.pluginName}`
    : shownModelGroupRow
      ? pendingSelectionTitle ?? (managedCustomSettled
          ? [shownModelGroupRow.name, managedCustomActualModelName, shownModelGroupFullEffortLabel].filter(Boolean).join(' · ')
          : [shownModelGroupRow.name, shownModelGroupRow.hint].filter(Boolean).join(' · '))
      : triggerTitleBase;
  const accessibleLabel = triggerEngine
    ? triggerEngine.pending
      ? t('newChat.modelSelector.trigger.pendingAria', {
          agent: triggerEngine.name,
          model: [triggerEngineModelLabel, triggerEngineFullEffortLabel, triggerEngineSpeedLabel]
            .filter(Boolean).join(' · '),
        })
      : t('newChat.modelSelector.trigger.aria', { model: triggerTitle })
    : activePluginModel || shownModelGroupRow || (pendingSelectionTitle && !silentSwitchAgent)
      ? triggerTitle
      : withAgentDeviceLabel(baseAriaLabel);
  const ariaLabel = ariaContext ? `${ariaContext}:${accessibleLabel}` : accessibleLabel;
  const budgetSourceId = markSourceId ?? currentProviderId ?? null;
  const budgetProvider = markProvider ?? routeProvider;
  const isBudget =
    !followLabelShown &&
    !showingPlaceholder &&
    isCodexGatewayWireModel(modelId) &&
    !isCustomRoutedProvider(budgetProvider) &&
    (budgetSourceId === null || budgetSourceId === 'xd');
  const isFieldTrigger = triggerVariant === 'field';
  const modelDescription = unknownLabel && !localizedName &&
    !remoteModelLoading && !triggerRemoteModelLoadFailed && !fallbackOption?.active
    ? unknownModelDescription : undefined;
  const modelLabelContent = modelDescription && modelId ? modelId : displayLabel;
  const followDetail = fallbackOption?.detail ??
    (fallbackOption?.active && localizedName && !fallbackOption.label.includes(localizedName)
      ? t('newChat.modelSelector.follow.current', { model: localizedName })
      : undefined);
  const followBadge = followResolved && fallbackOption?.badge ? (
    <Badge size="xs" data-follow-badge className="ml-1 shrink-0">{fallbackOption.badge}</Badge>
  ) : null;
  const isCreateAgentVariant = visualVariant === 'create-agent';
  const isCompactToolbar = compactToolbar && !isFieldTrigger;
  const isUltraCompactToolbar = ultraCompactToolbar && isCompactToolbar;
  const fieldShowsBuiltinModel = isFieldTrigger && !!modelId && !followLabelShown &&
    !shownModelGroupRow && !triggerEngine && !activePluginModel;
  const markVendor = draftModelPending
    ? null
    : (engineMarkVendor ??
        (fieldShowsBuiltinModel
          ? agentIdentity ? (agentIdentity.state !== 'pending' ? agentIdentity.vendorKey : null) : vendorKey ?? null
          : null));
  const displayedEngineMarkVendor = silentSwitchAgent?.vendor ?? markVendor;
  const engineMarkOption = silentSwitchAgent ?? (markVendor ? agentOptionOf(markVendor) : null);
  const showTriggerTail = (engineMarkOption || !!triggerEngine || !!shownModelGroupRow) ? !isUltraCompactToolbar : !isCompactToolbar;
  const pillLabelRef = useRef<HTMLSpanElement | null>(null);
  const collapseTriggerTail = useTailCollapse(
    showTriggerTail && !isFieldTrigger,
    composerRef,
    pillLabelRef,
    buildTriggerTailResetKey({
      dense,
      compactToolbar,
      ultraCompactToolbar,
      engineIconOnly,
      showSourceWarning,
      showSourceIssue,
      sourceIssueLabel,
      showingPlaceholder,
      isBudget,
      selectionPreparation,
      draftModelWarning: Boolean(draftModelWarning),
      draftModelPending,
      triggerRemoteModelLoading,
      triggerRemoteModelLoadFailed,
      followResolved,
      showEffortShortcut,
      language: resolvedTranslationLanguage(i18n),
      displayedEngineMarkVendor,
      modelId,
      modelLabelContent,
      effort,
      effortLabel,
      triggerFastOn: shownTriggerFast,
      fallbackBadge: fallbackOption?.badge,
      triggerEngineProviderId: triggerEngine?.engine?.providerId,
      triggerEngineName: triggerEngine?.name,
      triggerEngineKnownModelName: Boolean(triggerEngineKnownModelName),
      triggerEngineModelId: triggerEngine?.modelId,
      triggerEngineModelLabel,
      triggerEngineEffort: triggerEngine?.effort,
      triggerEngineEffortLabel,
      triggerEnginePending: Boolean(triggerEngine?.pending),
      activePluginModelName: activePluginModel?.name,
      shownModelGroupRowName: shownModelGroupRow?.name,
      shownModelGroupName,
      agentName,
      managedCustomCompactModelName,
      shownModelGroupEffortLabel,
    }),
  );
  const showTriggerTailContent = showTriggerTail && !collapseTriggerTail;
  const engineMarkLabel = engineIconOnly && engineMarkOption
    ? displayedEngineMarkVendor === 'cc' ? t('newChat.modelSelector.trigger.agent.claudeCode') : engineMarkOption.label
    : undefined;
  const engineMarkNode = engineMarkOption ? (
    <span
      data-composer-engine-mark={displayedEngineMarkVendor}
      className="flex shrink-0 items-center"
      aria-hidden={engineMarkLabel ? undefined : true}
      role={engineMarkLabel ? 'img' : undefined}
      aria-label={engineMarkLabel}
      title={engineMarkLabel}
    >
      <engineMarkOption.Mark
        size={isCreateAgentVariant ? 11 : dense ? 11 : 12}
        className={cn(
          'ml-1 shrink-0',
          isCreateAgentVariant
            ? 'text-[var(--create-agent-control-icon)]'
            : 'text-[var(--composer-pill-icon)]',
        )}
      />
    </span>
  ) : null;
  const agentIdentityPrefix =
    agentName &&
    !engineIconOnly &&
    !isCompactToolbar &&
    !engineMarkOption ? (
      <>
        <span
          className={cn(
            'shrink-0 font-normal text-[var(--model-trigger-meta)]',
            isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
          )}
        >
          {agentName}
        </span>
        <span
          className={cn(
            'shrink-0 font-normal text-[var(--model-trigger-meta)]',
            isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
          )}
          aria-hidden="true"
        >
          ·
        </span>
      </>
    ) : null;
  const morphEnabled = useMorphPopover && !isFieldTrigger;
  const isDraftCustomRoute = !!shownModelGroupRow && !isManagedCustomRoute && !modelGroups?.managedMeta?.pendingSwitch;
  const effortField = showEffortField && isFieldTrigger;
  const fieldEngine = (effortField || engineIconOnly) && fieldShowsBuiltinModel ? engineMarkOption : null;
  const shortcutAllowed = (effortField || (showEffortShortcut && morphEnabled)) && configurationEnabled === true &&
    showTriggerTailContent && !draftModelPending && (isDraftCustomRoute || (!noSource && !showSourceIssue && !triggerRemoteModelLoading && !triggerRemoteModelLoadFailed));
  const shortcutEfforts = triggerProviderModel?.efforts ?? (effortField ? efforts : []);
  const shortcutSpeedCapable = triggerFastSupported && !!currentAgentKind &&
    (typeof fastModeConfigurable === 'boolean' ? fastModeConfigurable : fastModeConfigurable.includes(currentAgentKind)) &&
    !!(currentAgentKind === 'claude-code' ? cc.capabilities?.hasFastMode
      : currentAgentKind === 'codex' ? codex.capabilities?.hasFastMode : pi.capabilities?.hasFastMode);
  const activeRouteEffort: ModelGroupQuickEffortConfig | null = (() => {
    if (!shownModelGroupRow || configurationEnabled !== true || activePluginModel || triggerEngine) return null;
    const routeDefaultLabel = t('modelGroups.picker.routeDefault');
    const routeLabelOf = (value: Effort) => t(`effortLevels.${value}`, { defaultValue: value });
    const routeSettingsAction = (routeId?: string, routeDeviceId?: string) => (
      modelGroups?.onManage && !routeDeviceId
        ? {
            label: t('modelGroups.picker.routeSettings'),
            onClick: () => modelGroups.onManage?.(routeId),
          }
        : null
    );
    if (!isManagedCustomRoute) {
      if (modelGroups?.managedMeta?.pendingSwitch && modelGroups.managedMeta.isSourceRoute) {
        if (noSource || showSourceIssue || triggerRemoteModelLoading || triggerRemoteModelLoadFailed) return null;
        const uniform = pendingMergedRoute ? modelGroupUniformEffort(pendingMergedRoute) : null;
        let resolvedEfforts: readonly Effort[] = [];
        let resolvedDefault: Effort | null = null;
        let resolvedCatalogModel: CatalogModel | null = null;
        let resolvedLabelOf = routeLabelOf;
        for (const candidate of pendingMergedRoute?.candidates ?? []) {
          if (candidate.off) continue;
          if (candidate.agentKind === 'acp') {
            const candidateEngine = pluginEngines?.engines.find((item) =>
              item.providerId === candidate.providerId
              && (item.deviceId ?? null) === (candidate.agentDeviceId ?? null));
            const row = candidateEngine
              ? pluginEngineModelRows(candidateEngine, candidate.model, 'new-task').find((item) => item.id === candidate.model)
              : undefined;
            if (row && row.efforts.length >= 2) {
              resolvedEfforts = row.efforts;
              resolvedDefault = (row.defaultEffort ?? null) as Effort | null;
              resolvedLabelOf = (value: Effort) => (isPluginEngineEffort(value) ? pluginEngineEffortLabel(value) : routeLabelOf(value));
              break;
            }
          } else {
            const candidateAgent: AgentKind = candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind;
            const candidateProvider = pendingRouteProvidersAt(candidate.agentDeviceId).find((item) => item.id === candidate.providerId);
            const candidateModel = candidateProvider ? getModel(candidateProvider, candidate.model, candidateAgent) : undefined;
            if (candidateModel?.efforts && candidateModel.efforts.length >= 2) {
              resolvedEfforts = candidateModel.efforts;
              resolvedDefault = (candidateModel.defaultEffort ?? null) as Effort | null;
              resolvedCatalogModel = candidateModel;
              resolvedLabelOf = (value: Effort) => modelEffortLabel(t, candidateModel, value);
              break;
            }
          }
        }
        if (resolvedEfforts.length < 2 && deferredRouteEffort) {
          resolvedEfforts = MODEL_GROUP_EFFORTS as readonly Effort[];
        }
        const chosenEffort = (deferredRouteEffort ?? uniform ?? resolvedDefault ?? null) as Effort | null;
        if (resolvedEfforts.length < 2 || !chosenEffort || !resolvedEfforts.includes(chosenEffort)) return null;
        const routeTaskHint = t('modelGroups.picker.taskEffortHint');
        const pendingSelection = modelGroups.managedMeta.selection;
        return {
          label: deferredRouteEffortLabel
            ?? modelCompactEffortLabel(resolvedTranslationLanguage(i18n), t, resolvedCatalogModel, chosenEffort),
          title: t('newChat.modelSelector.unified.routeTaskEffort', { name: modelGroups.managedMeta.routeName }),
          efforts: resolvedEfforts,
          effort: chosenEffort,
          recommended: (uniform && resolvedEfforts.includes(uniform as Effort) ? uniform : resolvedDefault) as Effort | null,
          ...(uniform && resolvedEfforts.includes(uniform as Effort) ? { recommendedLabel: routeDefaultLabel } : {}),
          labelOf: resolvedLabelOf,
          onEffortChange: (value: Effort) => onEffortChange(value),
          hint: routeTaskHint,
          action: routeSettingsAction(pendingMergedRoute?.parent?.id ?? pendingSelection.id, pendingSelection.deviceId),
          disabled: switching || disabled,
        };
      }
      const control = modelGroups?.taskEffort;
      const active = modelGroups?.active;
      if (!control || !active || activeSourceRouteName) return null;
      const route = (active.deviceId
        ? modelGroups?.devices?.find((device) => device.deviceId === active.deviceId)?.config
        : modelGroups?.config
      )?.routes.find((item) => item.id === active.id);
      if (!route || route.parent) return null;
      const routeDefault = modelGroupRouteEffort(route) as Effort;
      const hasSourceOverrides = modelGroupUniformEffort(route) !== routeDefault;
      const activeEffortValue = routeTaskEffort ?? routeDefault;
      return {
        label: routeLabelOf(activeEffortValue),
        title: t('newChat.modelSelector.unified.routeTaskEffort', { name: route.name }),
        efforts: MODEL_GROUP_EFFORTS as readonly Effort[],
        effort: activeEffortValue,
        recommended: routeDefault,
        recommendedLabel: routeDefaultLabel,
        canCommitCurrent: hasSourceOverrides && routeTaskEffort === null,
        ...(hasSourceOverrides && routeTaskEffort !== null
          ? {
              resetAction: {
                label: t('modelGroups.settings.sourceEffortFollow'),
                onClick: () => control.onChange(null),
              },
            }
          : {}),
        labelOf: routeLabelOf,
        onEffortChange: (value: Effort) => control.onChange(value === routeDefault && !hasSourceOverrides ? null : value),
        hint: t('modelGroups.picker.draftEffortHint'),
        action: routeSettingsAction(route.id, active.deviceId),
        disabled: switching || disabled,
      };
    }
    const taskHint = t('modelGroups.picker.taskEffortHint');
    const managedRouteAction = routeSettingsAction(managedSelection?.id, managedSelection?.deviceId);
    if (managedCustomPendingSwitch) {
      if (noSource || showSourceIssue || triggerRemoteModelLoading || triggerRemoteModelLoadFailed) return null;
      const uniform = pendingUniformEffort;
      const taskOverride = sanitizeModelGroupRouteEffort(deferredRouteEffort) as Effort | null;
      const customEffortLabel = t('modelGroups.picker.customEffort');
      const activeEffortValue: Effort | null = taskOverride ?? uniform;
      const resetDeferredEffort = modelGroups?.onResetDeferredEffort
        ?? (managedSelection && modelGroups?.onSelect ? () => modelGroups.onSelect(managedSelection) : undefined);
      return {
        label: activeEffortValue ? routeLabelOf(activeEffortValue) : customEffortLabel,
        title: t('newChat.modelSelector.unified.routeTaskEffort', { name: shownModelGroupRow.name }),
        efforts: MODEL_GROUP_EFFORTS as readonly Effort[],
        effort: activeEffortValue,
        recommended: uniform,
        ...(uniform ? { recommendedLabel: routeDefaultLabel } : {}),
        ...(uniform === null ? { unselectedLabel: customEffortLabel } : {}),
        ...(uniform === null && taskOverride !== null && resetDeferredEffort
          ? {
              resetAction: {
                label: t('modelGroups.picker.restoreCustomEffort'),
                onClick: () => {
                  void resetDeferredEffort();
                },
              },
            }
          : {}),
        labelOf: routeLabelOf,
        onEffortChange: (value: Effort) => {
          if (uniform !== null && value === uniform && taskOverride !== null && modelGroups?.onResetDeferredEffort) {
            return modelGroups.onResetDeferredEffort();
          }
          return onEffortChange(value);
        },
        hint: taskHint,
        action: managedRouteAction,
        disabled: switching || disabled,
      };
    }
    const expandedManagedRoute = managedRoute && managedRouteConfig
      ? expandMergedSources(managedRoute, managedRouteConfig)
      : managedRoute;
    const runningAgentKind: ModelGroupAgentKind | null = managedCustomPluginEngine
      ? 'acp'
      : currentAgentKind === 'claude-code'
        ? 'cc'
        : currentAgentKind;
    const runningProviderId = managedCustomPluginEngine
      ? managedCustomPluginEngine.engine?.providerId
      : currentProviderId;
    const runningModelId = managedCustomPluginEngine
      ? managedCustomPluginEngine.modelId
      : modelId;
    const runningDeviceId = managedCustomPluginEngine
      ? (managedCustomPluginEngine.engine?.deviceId ?? null)
      : (remoteAgent?.selectedDeviceId ?? agentDevice?.deviceId ?? null);
    const matchedCandidate = expandedManagedRoute?.candidates.find((item) =>
      !item.off
      && item.agentKind === runningAgentKind
      && item.providerId === runningProviderId
      && item.model === runningModelId
      && (item.agentDeviceId ?? null) === runningDeviceId
    ) ?? expandedManagedRoute?.candidates.find((item) =>
      !item.off
      && item.agentKind === runningAgentKind
      && item.providerId === runningProviderId
      && item.model === runningModelId
    );
    const rawRouteDefaultEffort = managedRoute
      ? (matchedCandidate
          ? modelGroupCandidateEffort(managedRoute, matchedCandidate)
          : modelGroupRouteEffort(managedRoute))
      : null;
    if (managedCustomPluginEngine) {
      const engine = managedCustomPluginEngine.engine;
      if (!engine || !managedCustomPluginEffort || !managedCustomPluginCompactEffort) return null;
      const engineRow = pluginEngineModelRows(engine, managedCustomPluginEngine.modelId, 'session')
        .find((item) => item.id === managedCustomPluginEngine.modelId);
      if (!engineRow || engineRow.efforts.length < 2) return null;
      const clampedRouteDefault = rawRouteDefaultEffort
        ? resolveModelGroupCandidateEffort({ effort: rawRouteDefaultEffort }, {}, engineRow.efforts)
        : undefined;
      return {
        label: managedCustomPluginCompactEffort,
        title: managedCustomPluginFullEffort ?? managedCustomPluginCompactEffort,
        efforts: engineRow.efforts,
        effort: managedCustomPluginEffort,
        recommended: (clampedRouteDefault ?? engineRow.defaultEffort ?? null) as Effort | null,
        ...(clampedRouteDefault ? { recommendedLabel: routeDefaultLabel } : {}),
        labelOf: (value: Effort) => (isPluginEngineEffort(value) ? pluginEngineEffortLabel(value) : value),
        onEffortChange: (value: Effort) => {
          if (!isPluginEngineEffort(value)) return false;
          return managedCustomPluginEngine.onSelectEffort
            ? managedCustomPluginEngine.onSelectEffort(value)
            : managedCustomPluginEngine.onSelectModel(managedCustomPluginEngine.modelId, value);
        },
        hint: taskHint,
        action: managedRouteAction,
        disabled: switching || disabled,
      };
    }
    if (noSource || showSourceIssue || triggerRemoteModelLoading || remoteModelLoadFailed) return null;
    if (!effortLabel || shortcutEfforts.length < 2 || !shortcutEfforts.some((level) => level === effort) ||
        (!effortField && !triggerProvider?.connected)) return null;
    const clampedRouteDefault = rawRouteDefaultEffort
      ? resolveModelGroupCandidateEffort({ effort: rawRouteDefaultEffort }, {}, shortcutEfforts)
      : undefined;
    return {
      label: effortLabel,
      title: fullEffortLabel ?? effortLabel,
      efforts: shortcutEfforts,
      effort,
      recommended: (clampedRouteDefault ?? triggerProviderModel?.defaultEffort ?? null) as Effort | null,
      ...(clampedRouteDefault ? { recommendedLabel: routeDefaultLabel } : {}),
      labelOf,
      onEffortChange: (level: Effort) => onEffortChange(level),
      hint: taskHint,
      action: managedRouteAction,
      disabled: switching || disabled,
    };
  })();

  const effortShortcut: ComposerEffortShortcut | null = (() => {
    if (!shortcutAllowed) return null;
    const lang = resolvedTranslationLanguage(i18n);
    if (triggerEngine) {
      const engine = triggerEngine.engine;
      if (!engine) return null;
      const session = !pluginEnginePending && pluginEngineSession ? pluginEngineSession : null;
      const byokEffort = effortForBoundRoute(engine, triggerEngine.providerId, triggerEngine.modelId);
      const row = byokEffort
        ?? pluginEngineModelRows(engine, triggerEngine.modelId, session ? 'session' : 'new-task')
        .find((item) => item.id === triggerEngine.modelId);
      const speedConfigurable = (session ?? pluginEngines)?.speedConfigurable === true;
      const speedRow = speedConfigurable && row && 'speeds' in row ? row : null;
      const speedShown = (speedRow?.speeds?.length ?? 0) > 1;
      const shortcutLabel = triggerEngineEffortLabel ?? (speedShown ? pluginEngineSpeedLabel(triggerEngine.fastMode) : null);
      if (!shortcutLabel) return null;
      const adjust = pluginEngines?.onSelectEffort ?? pluginEngines?.onSelectConfigure ?? pluginEngines?.onSelect;
      if (!row || (row.efforts.length < (effortField ? 1 : 2) && !speedShown) || !(session || adjust)) return null;
      const modelId = triggerEngine.modelId;
      const providerId = byokEffort ? triggerEngine.providerId : engine.providerId;
      const attachedDraftRoute = () => (activeSourceRouteName && effectiveTriggerModelGroup && modelGroups
        ? attachedSourceRouteForPluginEngine(modelGroups.config, effectiveTriggerModelGroup, {
            providerId, modelId, deviceId: engine.deviceId,
          })
        : null);
      return {
        kind: 'engine' as const,
        label: shortcutLabel,
        title: [triggerEngineFullEffortLabel ?? shortcutLabel, triggerEngineEffortLabel ? triggerEngineSpeedLabel : null]
          .filter(Boolean).join(' · '),
        efforts: row.efforts,
        effort: triggerEngine.effort,
        recommended: row.defaultEffort ?? null,
        labelOf: (value: Effort) => (isPluginEngineEffort(value) ? pluginEngineEffortLabel(value) : value),
        compactLabelOf: (value: Effort) => modelCompactEffortLabel(lang, t, null, value),
        onEffortChange: (value: Effort) => {
          if (!isPluginEngineEffort(value)) return false;
          if (session) {
            return session.onSelectEffort
              ? session.onSelectEffort(value)
              : (session.onSelectModelConfigure ?? session.onSelectModel)(modelId, value);
          }
          const verifiedRoute = attachedDraftRoute();
          if (pluginEngines?.onSelectEffort) {
            const applied = pluginEngines.onSelectEffort({
              providerId, modelId, effort: value,
              ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
              ...pluginEngineSpeedField(speedRow, triggerEngine.fastMode),
            });
            return applyDraftRouteTaskEffort(
              applied,
              verifiedRoute ? value : undefined,
              modelGroups?.taskEffort?.onChange,
            );
          }
          const applied = adjust!({
            providerId, modelId, effort: value,
            ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
            ...pluginEngineSpeedField(speedRow, triggerEngine.fastMode),
          });
          return verifiedRoute && modelGroups?.onAttach
            ? applyDraftSourceRouteAttach(applied, verifiedRoute.id, modelGroups.onAttach, value)
            : applied;
        },
        speed: pluginEngineQuickSpeed(speedRow, triggerEngine.fastMode, (fastMode) => {
          if (session) {
            return session.onSelectSpeed
              ? session.onSelectSpeed(fastMode)
              : (session.onSelectModelConfigure ?? session.onSelectModel)(modelId, triggerEngine.effort ?? undefined, fastMode);
          }
          if (pluginEngines?.onSelectSpeed) return pluginEngines.onSelectSpeed(fastMode);
          const effort = pluginEngines?.active?.effort;
          const verifiedRoute = pluginEngines?.onSelectEffort ? null : attachedDraftRoute();
          const applied = adjust!({
            providerId, modelId, fastMode,
            ...(effort ? { effort } : {}),
            ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
          });
          return verifiedRoute && modelGroups?.onAttach
            ? applyDraftSourceRouteAttach(applied, verifiedRoute.id, modelGroups.onAttach, modelGroups.taskEffort?.value ?? undefined)
            : applied;
        }),
      };
    }
    if (activePluginModel) return null;
    if (shownModelGroupRow) {
      if (!activeRouteEffort) return null;
      return {
        kind: 'route' as const,
        label: activeRouteEffort.label,
        title: activeRouteEffort.title,
        efforts: activeRouteEffort.efforts,
        effort: activeRouteEffort.effort,
        recommended: activeRouteEffort.recommended,
        ...(activeRouteEffort.recommendedLabel ? { recommendedLabel: activeRouteEffort.recommendedLabel } : {}),
        ...(activeRouteEffort.unselectedLabel ? { unselectedLabel: activeRouteEffort.unselectedLabel } : {}),
        canCommitCurrent: activeRouteEffort.canCommitCurrent,
        labelOf: activeRouteEffort.labelOf,
        compactLabelOf: (value: Effort) => modelCompactEffortLabel(lang, t, null, value),
        onEffortChange: activeRouteEffort.onEffortChange,
        speed: null,
        ...(activeRouteEffort.hint ? { hint: activeRouteEffort.hint } : {}),
        ...(activeRouteEffort.resetAction ? { resetAction: activeRouteEffort.resetAction } : {}),
        ...(activeRouteEffort.action ? { action: activeRouteEffort.action } : {}),
      };
    }
    if (modelGroups?.managedMeta?.pendingSwitch) return null;
    if (!effortLabel || shortcutEfforts.length < (effortField ? 1 : 2) || !shortcutEfforts.some((level) => level === effort) ||
      !triggerProvider?.connected) return null;
    const canRevealEngines =
      morphEnabled &&
      unifiedPanel &&
      !(pluginEngineSession && pluginEngineSessionActive);
    return {
      kind: 'model' as const,
      label: effortLabel,
      title: fullEffortLabel ?? effortLabel,
      efforts: shortcutEfforts,
      effort,
      recommended: triggerProviderModel?.defaultEffort ?? null,
      labelOf,
      compactLabelOf: (value: Effort) => modelCompactEffortLabel(lang, t, currentModel, value, effortMeta.get(value)),
      ...(hasCodexSubagentEffortDistinction(currentAgentKind, shortcutEfforts)
        ? {
            descriptionOf: (value: Effort) => codexEffortDescription(t, currentAgentKind, shortcutEfforts, value),
          }
        : {}),
      onEffortChange: (level: Effort) => onEffortChange(level),
      speed: shortcutSpeedCapable && onFastModeChange
        ? {
            value: triggerFastOn,
            ultrafast: triggerProviderModel?.supportsUltrafastMode === true,
            onChange: onFastModeChange,
          }
        : null,
      ...(canRevealEngines
        ? {
            action: {
              label: t('newChat.modelSelector.viewAvailableEngines'),
              onClick: () => {
                const nextRequest = ++revealConfigCounterRef.current;
                setRevealConfigRequest(nextRequest);
                handleOpenChange(true);
              },
            },
          }
        : {}),
    };
  })();
  const splitEffortTrigger = effortShortcut !== null;
  const splitPillChromeActive = morphEnabled && splitEffortTrigger;
  const seenChangeCueRef = useRef(changeCue);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const [playingCue, setPlayingCue] = useState<number | null>(null);
  const changeCueOverlayRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = (matches: boolean) => {
      setPrefersReducedMotion(matches);
      if (matches) setPlayingCue(null);
    };
    sync(mql.matches);
    const onChange = (event: MediaQueryListEvent) => sync(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
  }, []);
  useEffect(() => {
    if (changeCue === seenChangeCueRef.current) return;
    seenChangeCueRef.current = changeCue;
    const reducedNow =
      prefersReducedMotion ||
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
        : false);
    if (changeCue > 0 && !reducedNow) {
      setPlayingCue(changeCue);
    } else {
      setPlayingCue(null);
    }
  }, [changeCue, prefersReducedMotion]);
  useEffect(() => {
    const el = changeCueOverlayRef.current;
    if (!el || playingCue === null) return;
    const onAnimationCancel = (event: Event) => {
      if (event.target !== event.currentTarget) return;
      const animationName = (event as AnimationEvent).animationName;
      if (animationName && animationName !== 'model-selector-change-cue') return;
      setPlayingCue((current) => (current === playingCue ? null : current));
    };
    el.addEventListener('animationcancel', onAnimationCancel);
    return () => {
      el.removeEventListener('animationcancel', onAnimationCancel);
    };
  }, [playingCue]);
  const changeCueOverlay = playingCue !== null && !prefersReducedMotion ? (
    <span
      ref={changeCueOverlayRef}
      key={playingCue}
      className="model-selector-change-cue"
      data-testid="model-selector-change-cue"
      aria-hidden="true"
      onAnimationEnd={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.animationName && event.animationName !== 'model-selector-change-cue') return;
        setPlayingCue((current) => (current === playingCue ? null : current));
      }}
    />
  ) : null;
  const effortMenuLabel = t('newChat.modelSelector.effortLabel');
  const effortShortcutLabel = effortShortcut?.kind === 'route' && !isManagedCustomRoute
    ? effortShortcut.title
    : `${effortMenuLabel} · ${effortShortcut?.title ?? ''}`;
  const triggerAriaLabel = effortShortcut?.kind === 'model' && !pendingSelectionTitle
    ? t('newChat.modelSelector.trigger.aria', { model: displayIdentityLabel })
    : ariaLabel;
  const toolbarPillChrome =
    'rounded-full border border-transparent bg-transparent hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]';
  const budgetGradientStyle: CSSProperties | undefined = isBudget
    ? {
        background: 'var(--model-budget-gradient)',
        WebkitBackgroundClip: 'text',
        backgroundClip: 'text',
        color: 'transparent',
      }
    : undefined;

  const controlledWarmKeys = useMemo(
    () => (!actualRoute && remoteAgent?.catalogHostDeviceId
      ? orderedRemoteCatalogKeys(remoteAgent.devices, remoteAgent.catalogHostDeviceId, pluginEngines?.engines)
      : []),
    [actualRoute, remoteAgent?.catalogHostDeviceId, remoteAgent?.devices, pluginEngines?.engines],
  );
  const controlledWarmKeysKey = controlledWarmKeys.join('\n');
  useEffect(() => {
    if (disabled || !controlledWarmKeysKey) return;
    warmRemoteModelCatalogs(controlledWarmKeysKey.split('\n'));
  }, [disabled, controlledWarmKeysKey]);
  const triggerWarmKeys = useMemo(
    () => orderedRemoteCatalogKeys(remoteAgent?.devices, remoteAgent?.catalogHostDeviceId, pluginEngines?.engines),
    [remoteAgent?.devices, remoteAgent?.catalogHostDeviceId, pluginEngines?.engines],
  );
  const handleTriggerWarmIntent = useCallback(() => {
    if (disabled || switching || openRef.current || triggerWarmKeys.length === 0) return;
    warmRemoteModelCatalogs(triggerWarmKeys);
  }, [disabled, switching, triggerWarmKeys]);

  const triggerSummaryLine = draftModelWarning
    ? draftModelWarning
    : followResolved
      ? `${triggerTitle} · ${fallbackOption?.badge}`
      : triggerTitle;
  const triggerNativeTitle = draftModelWarning ?? [
    followResolved ? `${triggerTitle} · ${fallbackOption?.badge}` : triggerTitle,
    modelDescription,
  ].filter(Boolean).join('\n');
  const fieldModelLabel = fieldEngine && !engineIconOnly ? `${fieldEngine.label} · ${modelLabelContent}` : modelLabelContent;
  const fieldNativeTitle = effortField && !draftModelWarning && !triggerNativeTitle.includes(fieldModelLabel)
    ? [fieldModelLabel, triggerNativeTitle].filter(Boolean).join('\n') : triggerNativeTitle;
  const useShortcutTip = Boolean(shortcut && morphEnabled);

  const triggerButton = (
    <button
      id={id}
      data-setting-id={settingId}
      data-model-field={isFieldTrigger ? '' : undefined}
      type="button"
      disabled={switching || disabled}
      aria-describedby={ariaDescribedBy}
      aria-invalid={error ? true : ariaInvalid}
      aria-required={ariaRequired}
      onMouseDown={morphEnabled ? (event) => event.preventDefault() : undefined}
      onPointerEnter={handleTriggerWarmIntent}
      onFocus={handleTriggerWarmIntent}
      onClick={morphEnabled ? () => handleOpenChange(!openRef.current) : undefined}
      aria-expanded={open && !disabled}
      aria-haspopup="listbox"
      title={useShortcutTip ? undefined : fieldNativeTitle}
      className={cn(
        'flex min-w-0 max-w-full items-center gap-1 transition-colors',
        !splitPillChromeActive && 'relative',
        isFieldTrigger
          ? cn(
              'w-full border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-3',
              effortField ? 'overflow-hidden rounded-lg' : 'rounded-full',
              'h-9',
              'hover:bg-[var(--surface-hover-soft)]',
              (error || ariaInvalid === true) &&
                'border-[var(--error-border)] focus-visible:border-[var(--error-fg)] focus-visible:ring-[var(--error-fg)]',
            )
          : splitEffortTrigger
            ? 'h-full shrink overflow-hidden rounded-full pl-2.5 pr-0.5 hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]'
            : cn(
              'max-w-full shrink px-2.5',
              'h-[30px] overflow-hidden',
              'min-w-[72px]',
              toolbarPillChrome,
            ),
        (switching || disabled) && 'pointer-events-none opacity-50',
      )}
      aria-label={draftModelWarning ? `${triggerAriaLabel} · ${draftModelWarning}` : triggerAriaLabel}
    >
      {(selectionPreparation === 'preparing' || selectionPreparation === 'failed') && (
        <span className="flex shrink-0 items-center gap-1 text-12 text-[var(--model-trigger-meta)]" role="status">
          {selectionPreparation === 'preparing' ? <Spinner size={12} /> : <CircleAlert size={12} aria-hidden />}
          {t(`newChat.modelSelector.preparation.${selectionPreparation}`)}
        </span>
      )}
      {draftModelWarning && (
        <CircleAlert size={14} className="shrink-0 text-[var(--error-fg)]" aria-hidden />
      )}
      {triggerEngine ? (
        <>
          <span data-plugin-engine-trigger className="flex shrink-0 items-center"
            aria-hidden={engineIconOnly ? undefined : true}
            role={engineIconOnly ? 'img' : undefined}
            aria-label={engineIconOnly ? triggerEngine.name : undefined}
            title={engineIconOnly ? triggerEngine.name : undefined}>
            {activeRouteBadgeName && !triggerEngine.pending ? (
              <span
                className={cn(
                  'mr-1.5 inline-flex',
                  isCreateAgentVariant
                    ? 'text-[var(--create-agent-control-icon)]'
                    : 'text-[var(--model-trigger-text)]',
                )}
              >
                <RouteSourceMark markSize={isCreateAgentVariant ? 12 : dense ? 12.3 : 13}>
                  <PluginEngineIcon
                    size={isCreateAgentVariant ? 12 : dense ? 12.3 : 13}
                    iconDataUrl={engineIconOnly ? undefined : triggerEngine.iconDataUrl}
                    className="text-current"
                  />
                </RouteSourceMark>
              </span>
            ) : triggerEngine.engine?.deviceId && !triggerEngineIsDraftRoute ? (
              <RemoteSourceMark
                markSize={isCreateAgentVariant ? 12 : dense ? 12.3 : 13}
                className={cn(
                  'mr-1.5',
                  isCreateAgentVariant
                    ? 'text-[var(--create-agent-control-icon)]'
                    : 'text-[var(--model-trigger-text)]',
                )}
              >
                <PluginEngineIcon
                  size={isCreateAgentVariant ? 12 : dense ? 12.3 : 13}
                  iconDataUrl={engineIconOnly ? undefined : triggerEngine.iconDataUrl}
                  className="text-current"
                />
              </RemoteSourceMark>
            ) : (
              <PluginEngineIcon
                size={isCreateAgentVariant ? 12 : dense ? 12.3 : 13}
                iconDataUrl={engineIconOnly ? undefined : triggerEngine.iconDataUrl}
                className={cn(
                  'mr-1.5',
                  isCreateAgentVariant
                    ? 'text-[var(--create-agent-control-icon)]'
                    : 'text-[var(--model-trigger-text)]',
                )}
              />
            )}
          </span>
          {!engineIconOnly && (routedSourceName || (!isCompactToolbar && !triggerEngineKnownModelName)) && (
            <>
              <span
                className={cn(
                  'min-w-0 max-w-[50%] truncate font-normal text-[var(--model-trigger-meta)]',
                  isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
                )}
              >
                {routedSourceName ?? triggerEngine.name}
              </span>
              <span
                className={cn(
                  'shrink-0 font-normal text-[var(--model-trigger-meta)]',
                  isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
                )}
                aria-hidden="true"
              >
                ·
              </span>
            </>
          )}
          <span
            ref={pillLabelRef}
            className={cn(
              'min-w-0 font-normal',
              isCreateAgentVariant
                ? 'truncate'
                : isFieldTrigger
                  ? 'max-w-[260px] truncate'
                  : 'truncate',
              isCreateAgentVariant ? 'text-[var(--create-agent-control-text)]' : 'text-[var(--text-primary)]',
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
          >
            {triggerEngineModelLabel}
          </span>
          {triggerEngineEffortLabel && showTriggerTailContent && !splitEffortTrigger && (
            <>
              <span
                className={cn(
                  'shrink-0 font-normal',
                  isCreateAgentVariant ? 'text-[var(--create-agent-control-text)]' : 'text-[var(--model-trigger-meta)]',
                  isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
                )}
                aria-hidden="true"
              >
                ·
              </span>
              <span
                data-plugin-engine-trigger-effort
                title={triggerEngineFullEffortLabel ?? undefined}
                className={cn(
                  'min-w-0 font-normal',
                  isCreateAgentVariant ? 'text-[var(--create-agent-control-text)]' : 'text-[var(--text-primary)]',
                  isCreateAgentVariant
                    ? 'truncate'
                    : isFieldTrigger
                      ? 'max-w-[120px] shrink-0 truncate'
                      : 'shrink-0 whitespace-nowrap',
                  isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
                )}
              >
                {triggerEngineEffortLabel}
              </span>
            </>
          )}
          {triggerEngine.fastMode && showTriggerTailContent && !splitEffortTrigger && (
            <SpeedIcon
              mode={triggerEngine.fastMode}
              size={isCreateAgentVariant ? 11 : dense ? 12 : 13}
              className={cn(
                'ml-0.5 shrink-0',
                isCreateAgentVariant
                  ? 'text-[var(--create-agent-control-icon)]'
                  : 'text-[var(--composer-pill-icon)]',
              )}
            />
          )}
        </>
      ) : activePluginModel ? (
        <>
          <PluginModelIcon model={activePluginModel} size={14} />
          <span ref={pillLabelRef} className={cn('min-w-0 truncate font-medium text-[var(--text-primary)]', dense ? 'text-12' : 'text-13')}>
            {activePluginModel.name}
          </span>
        </>
      ) : shownModelGroupRow ? (
        <>
          {engineIconOnly ? (
            <span className="inline-flex shrink-0" role="img" aria-label={shownModelGroupRow.name} title={shownModelGroupRow.name}>
              <PluginEngineIcon size={14} className="text-current" />
            </span>
          ) : (() => {
            if (!modelGroups?.managedMeta?.pendingSwitch || !modelGroups.managedMeta.isSourceRoute) {
              return <ModelGroupIcon size={14} />;
            }
            const iconColor = isCreateAgentVariant
              ? 'text-[var(--create-agent-control-icon)]'
              : 'text-[var(--model-trigger-text)]';
            const iconSize = isCreateAgentVariant ? 12 : dense ? 12.3 : 13;
            for (const candidate of pendingMergedRoute?.candidates ?? []) {
              if (candidate.off) continue;
              if (candidate.agentKind === 'acp') {
                const candidateEngine = pluginEngines?.engines.find((item) =>
                  item.providerId === candidate.providerId
                  && (item.deviceId ?? null) === (candidate.agentDeviceId ?? null));
                if (!candidateEngine) continue;
                return (
                  <span className={cn('mr-1.5 inline-flex', iconColor)} aria-hidden="true">
                    <RouteSourceMark markSize={iconSize}>
                      <PluginEngineIcon size={iconSize} iconDataUrl={candidateEngine.iconDataUrl} className="text-current" />
                    </RouteSourceMark>
                  </span>
                );
              }
              const candidateProvider = pendingRouteProvidersAt(candidate.agentDeviceId).find((item) => item.id === candidate.providerId);
              if (!candidateProvider) continue;
              return (
                <span className={cn('mr-1.5 inline-flex', iconColor)} aria-hidden="true">
                  <SourceRouteModelMark modelId={pendingRouteModelId ?? candidate.model} size={iconSize} />
                </span>
              );
            }
            return <ModelGroupIcon size={14} />;
          })()}
          <span ref={pillLabelRef} className={cn('min-w-0 truncate font-medium text-[var(--text-primary)]', dense ? 'text-12' : 'text-13')}>
            {shownModelGroupName}
          </span>
          {managedCustomCompactModelName && !isCompactToolbar && (
            <span
              data-model-group-trigger-model
              className={cn('min-w-0 shrink truncate font-normal text-[var(--model-trigger-meta)]', dense ? 'text-12' : 'text-13')}
            >
              ({managedCustomCompactModelName})
            </span>
          )}
          {shownModelGroupEffortLabel && showTriggerTailContent && !splitEffortTrigger && (
            <>
              <span className={cn('shrink-0 font-normal text-[var(--model-trigger-meta)]', dense ? 'text-12' : 'text-13')} aria-hidden="true">
                ·
              </span>
              <span
                data-model-group-trigger-effort
                className={cn('shrink-0 whitespace-nowrap font-normal text-[var(--text-primary)]', dense ? 'text-12' : 'text-13')}
              >
                {shownModelGroupEffortLabel}
              </span>
            </>
          )}
        </>
      ) : noSource ? (
        <>
          <PlugZap
            size={isCreateAgentVariant ? 11 : 13}
            className={cn(
              'mr-0.5 shrink-0',
              isCreateAgentVariant
                ? 'text-[var(--create-agent-control-icon)]'
                : 'text-[var(--text-primary)]',
            )}
          />
          <span
            className={cn(
              'min-w-0 font-medium',
              isCreateAgentVariant
                ? 'text-[var(--create-agent-control-text)]'
                : 'text-[var(--text-primary)]',
              isCreateAgentVariant
                  ? 'truncate'
                  : cn('truncate', isFieldTrigger ? 'max-w-[260px]' : ''),
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
          >
            {t('newChat.modelSelector.source.connect')}
          </span>
        </>
      ) : showSourceIssue && currentProviderId ? (
        <>
          <ModelIconMark
            icon={disconnectedModelIcon}
            providerId={currentProviderId}
            name={disconnectedProvider?.name}
            routing={disconnectedProvider?.routing}
            logoKind={disconnectedProvider?.logoKind}
            customIcon={disconnectedProvider?.customIcon}
            colorClass={silentSwitchAgent
              ? (isCreateAgentVariant ? 'text-[var(--create-agent-control-icon)]' : undefined)
              : issueColor}
          />
          {agentIdentityPrefix}
          <span
            ref={pillLabelRef}
            className={cn(
              'min-w-0 font-normal text-[var(--text-primary)]',
              isCreateAgentVariant
                ? 'truncate'
                : isFieldTrigger
                  ? 'max-w-[260px] truncate'
                  : 'truncate',
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
          >
            {modelLabelContent}
          </span>
          {followBadge}
          {showTriggerTailContent && engineMarkNode}
          {showSourceWarning && !draftModelWarning && (
            <>
              <IssueIcon size={dense ? 11 : 12} className={cn('ml-0.5 shrink-0', issueColor)} aria-hidden />
              {!isCompactToolbar && (
                <span
                  className={cn(
                    'shrink-0 font-medium', issueColor,
                    dense ? 'text-11' : 'text-12',
                  )}
                >
                  {sourceIssueLabel}
                </span>
              )}
            </>
          )}
        </>
      ) : (
        <>
          {!currentModel && (triggerRemoteModelLoading || draftModelPending) && (
            <span className="inline-flex shrink-0 animate-spinner text-[var(--text-tertiary)] motion-reduce:animate-none">
              <Loader2 size={dense ? 12 : 13} />
            </span>
          )}
          {!currentModel && triggerRemoteModelLoadFailed && (
            <CircleAlert size={dense ? 12 : 13} className="shrink-0 text-[var(--error-fg)]" />
          )}
          {fieldEngine && (engineIconOnly || (!activeRouteBadgeName && !agentDevice)) ? engineMarkNode : activeRouteBadgeName && (nativeSourceRouteModelId || markSourceId) ? (
            <span className={cn('mr-1.5 inline-flex', isCreateAgentVariant ? 'text-[var(--create-agent-control-icon)]' : 'text-[var(--model-trigger-text)]')}>
              {nativeSourceRouteModelId ? (
                <SourceRouteModelMark modelId={nativeSourceRouteModelId} />
              ) : markSourceId && (
                <RouteSourceMark markSize={14}>
                  <ModelIconMark
                    icon={triggerModelIcon}
                    providerId={markSourceId}
                    name={markProvider?.name}
                    routing={markProvider?.routing}
                    logoKind={markProvider?.logoKind}
                    customIcon={markProvider?.customIcon}
                    colorClass="text-current"
                    withMargin={false}
                  />
                </RouteSourceMark>
              )}
            </span>
          ) : !markSourceId && activeRouteBadgeName && managedAutoSwitchTrigger ? (
            <ModelGroupIcon size={14} />
          ) : markSourceId && agentDevice ? (
            <RemoteSourceMark
              className={cn(
                'mr-1.5',
                isCreateAgentVariant
                  ? 'text-[var(--create-agent-control-icon)]'
                  : 'text-[var(--model-trigger-text)]',
              )}
            >
              <ModelIconMark
                icon={triggerModelIcon}
                providerId={markSourceId}
                name={markProvider?.name}
                routing={markProvider?.routing}
                logoKind={markProvider?.logoKind}
                customIcon={markProvider?.customIcon}
                colorClass="text-current"
                withMargin={false}
              />
            </RemoteSourceMark>
          ) : markSourceId ? (
            <ModelIconMark
              icon={triggerModelIcon}
              providerId={markSourceId}
              name={markProvider?.name}
              routing={markProvider?.routing}
              logoKind={markProviderLogoKind}
              customIcon={markProvider?.customIcon}
              colorClass={
                isCreateAgentVariant ? 'text-[var(--create-agent-control-icon)]' : undefined
              }
            />
          ) : null}
          {agentIdentityPrefix}
          <span
            ref={pillLabelRef}
            className={cn(
              'min-w-0 font-normal',
              isCreateAgentVariant
                ? 'truncate'
                : isFieldTrigger
                  ? 'max-w-[260px] truncate'
                  : 'truncate',
              !isBudget &&
                (isCreateAgentVariant
                  ? 'text-[var(--create-agent-control-text)]'
                  : showingPlaceholder
                    ? 'text-[var(--text-tertiary)]'
                    : 'text-[var(--text-primary)]'),
              isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
            )}
            style={budgetGradientStyle}
          >
            {fieldModelLabel}
          </span>
          {followBadge}
          {showTriggerTailContent && !splitEffortTrigger && !fieldEngine && engineMarkNode}
          {effortLabel && showTriggerTailContent && !splitEffortTrigger && (
            <>
              {(!engineMarkOption || (fieldEngine && !effortField)) && (
                <span
                  className={cn(
                    'shrink-0 font-normal',
                    isCreateAgentVariant
                      ? 'text-[var(--create-agent-control-text)]'
                      : 'text-[var(--model-trigger-meta)]',
                    isCreateAgentVariant
                      ? 'shrink-0 text-12'
                      : dense
                        ? 'shrink-0 text-12'
                        : 'shrink-0 text-13',
                  )}
                  aria-hidden="true"
                >
                  ·
                </span>
              )}
              <span
                title={fullEffortLabel ?? undefined}
                className={cn(
                  'min-w-0 font-normal',
                  isCreateAgentVariant
                    ? 'text-[var(--create-agent-control-text)]'
                    : 'text-[var(--text-primary)]',
                  isCreateAgentVariant
                    ? 'truncate'
                    : isFieldTrigger
                      ? 'max-w-[120px] shrink-0 truncate'
                      : 'shrink-0 whitespace-nowrap',
                  isCreateAgentVariant ? 'text-12' : dense ? 'text-12' : 'text-13',
                )}
              >
                {effortLabel}
              </span>
            </>
          )}
          {triggerFastOn && showTriggerTailContent && !splitEffortTrigger && (
            <SpeedIcon
              mode={triggerFastOn}
              size={isCreateAgentVariant ? 11 : dense ? 12 : 13}
              className={cn(
                'ml-0.5 shrink-0',
                isCreateAgentVariant
                  ? 'text-[var(--create-agent-control-icon)]'
                  : 'text-[var(--composer-pill-icon)]',
              )}
            />
          )}
          {currentModel && triggerRemoteModelLoading && (
            <span className="ml-0.5 inline-flex shrink-0 animate-spinner text-[var(--text-tertiary)] motion-reduce:animate-none">
              <Loader2 size={dense ? 11 : 12} />
            </span>
          )}
          {currentModel && triggerRemoteModelLoadFailed && (
            <CircleAlert
              size={dense ? 11 : 12}
              className="ml-0.5 shrink-0 text-[var(--error-fg)]"
            />
          )}
        </>
      )}
      <ChevronDown
        size={isCreateAgentVariant ? 8 : dense ? 13 : 14}
        className={cn(
          'shrink-0',
          isCreateAgentVariant
            ? 'text-[var(--create-agent-control-icon)]'
            : 'text-[var(--composer-pill-icon)]' ,
          isFieldTrigger && 'ml-auto',
        )}
      />
      {!splitPillChromeActive && changeCueOverlay}
    </button>
  );

  const trigger = useShortcutTip ? (
    <Tip
      text={
        !draftModelWarning && modelDescription ? (
          <span className="flex flex-col gap-0.5">
            <span className="inline-flex items-center justify-between gap-2 font-medium">
              <span>{triggerSummaryLine}</span>
              <TooltipShortcutKbd shortcut={shortcut} />
            </span>
            <span className="text-[color-mix(in_srgb,var(--tooltip-text)_82%,transparent)]">
              {modelDescription}
            </span>
          </span>
        ) : (
          triggerSummaryLine
        )
      }
      shortcut={!draftModelWarning && modelDescription ? undefined : shortcut}
      side="top"
      controlledOpen={open || keepOpenForAgentSwitch ? false : undefined}
      contentClassName="max-w-[320px] whitespace-normal break-words text-left"
    >
      {triggerButton}
    </Tip>
  ) : (
    triggerButton
  );

  const content = pluginEngineSession && pluginEngineSessionActive ? (
    <PluginEngineSessionPanel
      picker={pluginEngineSession}
      disabled={switching || disabled}
      deviceId={deviceId}
      usageScope={!deviceId && providersOverride ? null : { deviceId: deviceId ?? null }}
      selectionPolicy={unifiedSelectionPolicy}
      onPicked={() => setOpenWithoutAutoRefresh(false)}
      {...(quickConfig ? { widthClassName: UNIFIED_COMPOSER_PANEL_WIDTH_CLASS } : {})}
    />
  ) : (
    <>
      {showSourceWarning && (showStaleList || onReconnectSource) && !deviceId && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-3 py-2" role="status">
          <div className="min-w-0 text-12 text-[var(--text-secondary)]">
            <div className="truncate">{disconnectedProvider ? providerDisplayName(disconnectedProvider, t) : currentProviderId} · {sourceIssueHeaderLabel}</div>
            {lastConfirmedAt !== undefined && (
              <time dateTime={new Date(lastConfirmedAt).toISOString()}>
                {t('newChat.modelSelector.source.lastConfirmed', { time: new Date(lastConfirmedAt).toLocaleString(i18n.language) })}
              </time>
            )}
          </div>
          <button type="button" className="shrink-0 text-12 text-[var(--text-primary)] hover:underline"
            disabled={showStaleList && discovery.pending}
            onClick={() => {
              if (showStaleList && currentProviderId) {
                discovery.begin(() => currentProviderId === 'openai' || currentProviderId === 'anthropic'
                  ? window.electronAPI.maker.refreshBuiltinProviderModels(currentProviderId)
                  : window.electronAPI.maker.rediscoverModels(currentProviderId));
              } else {
                setOpenWithoutAutoRefresh(false);
                onReconnectSource?.();
              }
            }}>
            {t(showStaleList ? 'newChat.modelSelector.retryRemoteModels' : selectedSourceUnavailable ? 'newChat.modelSelector.source.manage' : 'newChat.modelSelector.source.reconnect')}
          </button>
        </div>
      )}
    <ModelSelectorContentView
      purpose={purpose}
      allowHostOwnDevice={allowHostOwnDevice}
      pickerOpen={open || keepOpenForAgentSwitch}
      modelId={modelId}
      effort={effort}
      onModelChange={onModelChange}
      onModelConfigure={onModelConfigure}
      onEffortChange={onEffortChange}
      fastMode={fastMode}
      onFastModeChange={onFastModeChange}
      thinkingEnabled={thinkingEnabled}
      onThinkingChange={onThinkingChange}
      modelMemory={modelMemory}
      {...(preferenceStore ? { preferenceStore } : {})}
      vendorKey={vendorKey}
      deviceId={deviceId}
      {...(localOnlyReason ? { localOnlyReason } : { remoteAgent })}
      fallbackAgentDeviceId={agentDevice?.deviceId ?? null}
      excludeSubscriptionDirect={excludeSubscriptionDirect}
      excludeChatBridgedCodex={excludeChatBridgedCodex}
      onDismiss={() => setOpenWithoutAutoRefresh(false)}
      dismissGenerationRef={dismissGenerationRef}
      actualRoute={actualRoute}
      subscriptionTaskId={subscriptionTaskId}
      taskStarted={taskStarted}
      currentProviderId={currentProviderId}
      onProviderChange={onProviderChange}
      onProviderConfigure={onProviderConfigure}
      onNavigateToProviders={onNavigateToProviders}
      configurationEnabled={configurationEnabled}
      revealSelectedConfig={revealConfigRequest}
      onRevealSelectedConfigConsumed={handleRevealSelectedConfigConsumed}
      fastModeConfigurable={fastModeConfigurable}
      providersOverride={providersOverride}
      providersOverrideState={providersOverrideState}
      {...(taskSourceProvider ? { taskSourceProvider } : {})}
      sshCodex={sshCodex}
      unifiedPanel={unifiedPanel}
      sessionEngineFilter={contentSessionEngineFilter}
      unifiedAgents={unifiedAgents}
      unifiedSelectionPolicy={unifiedSelectionPolicy}
      recordRecentUsage={recordRecentUsage}
      {...(quickConfig ? { quickConfig } : {})}
      selectedFavoriteUid={selectedFavoriteUid}
      onSessionFavoriteAnchorChange={onSessionFavoriteAnchorChange}
      onUnifiedSelect={onUnifiedSelect}
      {...(pluginModels ? { pluginModels } : {})}
      {...(modelGroups ? { modelGroups } : {})}
      pendingSelection={!!selectionPreparation || !!optimisticModelSelection || !!pluginEnginePending}
      activeRouteEffort={activeRouteEffort}
      readModelGroupDevices={readModelGroupDevices}
      {...(pluginEngines ? { pluginEngines } : {})}
      reselectEmitsChange={reselectEmitsChange}
      pointerRevealRequiresIntent={morphEnabled}
      optionsPanelUsesLayoutPositioning={isCreateAgentVariant}
      agentSwitch={agentSwitch}
      discoveringModels={showDiscoveryPending && discovery.pending}
      interactionDisabled={switching || disabled}
      gatewayPricing={gatewayPricing}
      referencePricing={referencePricing}
      modelAccessAccountTier={modelAccessAccountTier}
      followSession={
        fallbackOption
          ? {
              active: fallbackOption.active,
              allowEffortChange: fallbackOption.allowEffortChange,
              label: fallbackOption.label,
              ...(followDetail ? { detail: followDetail } : {}),
              onFollow: fallbackOption.onSelect,
            }
          : undefined
      }
    />
    </>
  );

  if (morphEnabled) {
    return (
      <MorphPopover
        motion="fade"
        open={open || keepOpenForAgentSwitch}
        onOpenChange={handleOpenChange}
        side={popoverSide}
        align="end"
        wrapperClassName="min-w-0 max-w-full shrink"
        panelClassName="flex min-h-0 flex-col p-0"
        stickyWidth
        panelAriaLabel={ariaLabel}
        {...(restoreFocusTarget ? { restoreFocusTarget } : {})}
        trigger={effortShortcut ? (
          <span className={cn('relative inline-flex h-[30px] min-w-0 max-w-full items-center', toolbarPillChrome)}>
            {trigger}
            <ComposerEffortTrigger
              shortcut={effortShortcut}
              ariaLabel={effortShortcutLabel}
              menuLabel={effortMenuLabel}
              popoverSide={popoverSide}
              dense={dense}
              disabled={switching || disabled}
              engineMarkNode={engineMarkNode}
              triggerFastOn={shownTriggerFast}
              onOpenPopover={() => {
                if (openRef.current) setOpenWithoutAutoRefresh(false);
                if (deviceId && !providersOverride && !providersOverrideState && !pluginEngineSessionActive) {
                  void requestRemoteDeviceProviderModelsAutoRefresh(deviceId);
                  void prefetchDeviceProviders(deviceId, { revalidate: true });
                }
              }}
            />
            {changeCueOverlay}
          </span>
        ) : trigger}
      >
        <ProviderShareQuotaViewingContext.Provider value={open || keepOpenForAgentSwitch}>
          {content}
        </ProviderShareQuotaViewingContext.Provider>
      </MorphPopover>
    );
  }

  const modelField = (
    <ModelSelectorPopover
      open={open || keepOpenForAgentSwitch}
      onOpenChange={handleOpenChange}
      side={popoverSide}
      trigger={trigger}
    >
      {content}
    </ModelSelectorPopover>
  );
  if (!effortField) return modelField;
  const effortFieldLabel = t('newChat.modelSelector.effortLabel');
  return (
    <div className="flex w-full min-w-0 flex-wrap items-end gap-1.5">
      <div className="grid min-w-0 max-w-full flex-[1_1_200px] grid-cols-[minmax(0,1fr)] gap-1.5">
        <span className="text-12 text-[var(--text-secondary)]">{ariaContext ?? t('orca.rolePill.modelLabel')}</span>
        {modelField}
      </div>
      <div className="grid w-[60px] shrink-0 grid-cols-[minmax(0,1fr)] gap-1.5">
        <span className="break-words text-12 text-[var(--text-secondary)]">{effortFieldLabel}</span>
        <Select size="compact" label={effortFieldLabel} placeholder={effortShortcut?.label ?? '—'}
          className="gap-1 px-2"
          disabled={switching || disabled || !effortShortcut || effortShortcut.efforts.length < 2}
          value={effortShortcut?.effort || ''}
          options={effortShortcut?.efforts.map((value) => ({ value, label: effortShortcut.labelOf(value) }))}
          onValueChange={(value) => {
            const picked = effortShortcut?.efforts.find((entry) => entry === value);
            if (picked) void effortShortcut?.onEffortChange(picked);
          }} />
      </div>
    </div>
  );
}

function ModelSelectorPopover({ open, onOpenChange, side, trigger, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: ModelSelectorBaseProps['popoverSide'];
  trigger: React.ReactElement;
  children: React.ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        data-model-selector-popover=""
        inert={!open}
        side={side}
        align="end"
        sideOffset={4}
        collisionPadding={8}
        onOpenAutoFocus={(event) => {
          const input = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('input, textarea');
          if (!input) return;
          event.preventDefault();
          input.focus({ preventScroll: true });
        }}
        className={cn(
          'w-auto min-w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-16px)]',
          'flex min-h-0 max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden rounded-xl p-0',
          'bg-[var(--model-dropdown-bg)]',
          'border border-[var(--model-dropdown-border)]',
        )}
      >
        <ProviderShareQuotaViewingContext.Provider value={open}>
          {children}
        </ProviderShareQuotaViewingContext.Provider>
      </PopoverContent>
    </Popover>
  );
}
