import { ModelSwitchFailure } from "./ModelSwitchFailure";
import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import { deviceDisplayName, knownMobileDeviceName } from "@/device-link/deviceName";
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
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { NATIVE_SHEET_DISMISS_FALLBACK_MS } from "./nativeModalPresentation";
import * as ExpoCrypto from "expo-crypto";
import {
  agentDeviceFavoriteSource,
  type PresenceSnapshot,
  isModelGroupFavoriteProviderId,
  MODEL_GROUP_FAVORITE_PROVIDER_ID,
  MODEL_GROUP_FAVORITE_WIRE_AGENT,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  PLUGIN_ENGINE_FAVORITE_WIRE_AGENT,
  providerShareFavoriteWireKey,
} from "@cindy/device-link";
import { useTranslation } from "react-i18next";
import { remoteModelVersionMismatch } from "@cindy/maker-shared/agent-input-projection";
import type { MobileProviderMarkProps } from "./MobileProviderMark";
import type { AgentKind } from "@cindy/model-providers/types";
import { isModelVisible } from "@cindy/model-providers/sections";
import type { ProviderView } from "@cindy/model-providers/registry";
import { listedSourceFolds, sameRunLocationProvider } from "@cindy/model-providers/subscription-identity";
import { resolveStoredModelEntry, type UnifiedModelEntry } from "@cindy/model-providers/unified-selection";
import {
  buildAgentCapabilitiesCacheKey,
  getCachedAgentCapabilities,
  subscribeAgentCapabilities,
} from "./agentCapabilitiesCache";
import { isRetryableAgentCapabilitiesError } from "./loadMobileAgentCapabilities";
import { ModelComputerUnresponsiveError } from "./modelSelectionCapabilities";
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
  pluginEngineHostProviderIdFromProviderId,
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
import { useDraftModelMemoryVersion } from "./draftModelMemory";
import { mergedModelMemory, modelSourceOf } from "./mergedModelMemory";
import type { MobileModelMemoryAccessors } from "./modelMemoryStore";
import {
  hydrateRemoteAgentModelMemory,
  remoteAgentModelMemoryFor,
  useRemoteAgentModelMemoryVersion,
} from "./remoteAgentModelMemory";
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

type PluginEngineModelChoice = Pick<UnifiedMobilePluginEngineRow, "providerId" | "deviceId" | "modelId">;

interface FavoriteTarget {
  source: string | null;
  modelId: string;
  matches(item: MobileModelFavorite): boolean;
}

const NO_REMOTE_CATALOGS: readonly RemoteAgentCatalog[] = [];
const BRAND_ALL = "all";
const MODEL_BRAND_TABS_FROM = 3;

function scopeDeviceId(scope: string): string {
  try {
    const device = (JSON.parse(scope) as unknown[])[1];
    return typeof device === "string" ? device : "";
  } catch {
    return "";
  }
}

function seedCapsFromCache(
  deviceId: string,
  agents: readonly AgentKind[],
  activeAgentKind: AgentKind,
  activeCapabilities: MobileAgentCapabilities | null,
): Partial<Record<AgentKind, MobileAgentCapabilities>> {
  const seeded: Partial<Record<AgentKind, MobileAgentCapabilities>> = {};
  if (deviceId) {
    for (const agent of agents) {
      const cached = getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agent));
      if (cached) seeded[agent] = cached;
    }
  }
  if (activeCapabilities) {
    seeded[activeAgentKind] = activeCapabilities;
  }
  return seeded;
}

const wireModelIdOf = (entry: UnifiedModelEntry, agent: AgentKind) =>
  entry.capabilities[agent]?.wireModelId ?? entry.modelId;

function hasRememberedParameters(
  memory: MobileModelMemoryAccessors | undefined,
  entry: UnifiedModelEntry,
  agents: readonly AgentKind[],
): boolean {
  return !!memory && agents.some((agent) => {
    const modelId = entry.capabilities[agent]?.wireModelId;
    return modelId !== undefined && (
      memory.getEffort(agent, entry.providerId, modelId) !== undefined ||
      memory.getFast(agent, entry.providerId, modelId) !== undefined
    );
  });
}

function rememberParameters(
  memory: MobileModelMemoryAccessors | undefined,
  next: MobileModelConfiguration,
  previous: MobileModelConfiguration,
): void {
  if (!memory) return;
  const { agent, providerId, modelId, effort, fast } = next;
  const switchedAgent = agent !== previous.agent;
  if (effort && (switchedAgent || effort !== previous.effort)) memory.setEffort(agent, providerId, modelId, effort);
  if (switchedAgent || fast !== previous.fast) memory.setFast(agent, providerId, modelId, fast);
}

function forgetParameters(
  memory: MobileModelMemoryAccessors | undefined,
  entry: UnifiedModelEntry,
  agents: readonly AgentKind[],
): void {
  for (const agent of agents) {
    const capability = entry.capabilities[agent];
    if (!capability) continue;
    memory?.clearEffort(
      agent,
      entry.providerId,
      capability.wireModelId,
      capability.defaultEffort ?? capability.efforts[0],
    );
    memory?.clearFast(agent, entry.providerId, capability.wireModelId, false);
  }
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

export interface UnifiedMobileRemoteOptions {
  catalogs: readonly RemoteAgentCatalog[];
  selectedDeviceId: string | null;
  hostDeviceId?: string;
  getPresenceSnapshots?: () => readonly Pick<PresenceSnapshot, 'deviceId' | 'online' | 'appVersion'>[];
  hostDeviceName?: string | null;
  providerGroup?: {
    bound: MobileProviderGroupEntry | null;
    running: { deviceId: string | null; providerId: string | null };
  };
}

export type MobileModelPickerSource = { remote: UnifiedMobileRemoteOptions | undefined };

export type UnifiedMobilePickerOptions = UnifiedMobilePickerBaseOptions & MobileModelPickerSource;

export interface UnifiedMobileFallbackOption {
  title: string;
  subtitle?: string;
  selected: boolean;
  onSelect(): Promise<boolean> | boolean | void;
}

export interface UnifiedMobilePickerBaseOptions {
  preferenceScope?: 'request';
  fallbackOption?: UnifiedMobileFallbackOption;
  warningNotice?: string | null;
  catalogDeviceLabel?: string | null;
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
  capabilitiesDeviceId?: string | null;
  agents: readonly AgentKind[];
  loadCapabilities(agent: AgentKind, isCurrent: () => boolean): Promise<MobileAgentCapabilities>;
  onSelect(
    configuration: MobileModelConfiguration,
    source?: { deviceId: string | null },
  ): Promise<boolean>;
  pluginEngines?: UnifiedMobilePluginEngineOptions;
  modelGroups?: UnifiedMobileModelGroupOptions;
}

export interface UnifiedMobileModelGroupRow {
  id: string;
  title: string;
  subtitle: string;
  selected: boolean;
  favorited?: boolean;
  effort?: string;
  effortLabel?: string;
  followRouteLabel?: string;
}

export interface UnifiedMobileModelGroupRowEffort {
  efforts: readonly string[];
  hint?: string | null;
  onPick(id: string, effort: string | null): Promise<boolean> | boolean;
}

export interface UnifiedMobileModelGroupManagedMeta {
  routeName: string;
  isSourceRoute?: boolean;
}

export interface UnifiedMobileModelGroupQuickEffort {
  efforts: readonly string[];
  effort: string;
  effortLabel: string;
  recommendedEffort?: string;
  customOption?: { label: string; onSelect(): Promise<boolean | void> | boolean | void };
  hint?: string | null;
  onChange(effort: string): Promise<boolean | void> | boolean | void;
}

export interface UnifiedMobileModelGroupOptions {
  unsupported?: boolean;
  rows: readonly UnifiedMobileModelGroupRow[];
  onSelect(id: string): Promise<boolean> | boolean;
  managedMeta?: UnifiedMobileModelGroupManagedMeta | null;
  onDetach?: () => Promise<boolean> | boolean;
  quickEffort?: UnifiedMobileModelGroupQuickEffort | null;
  rowEffort?: UnifiedMobileModelGroupRowEffort | null;
  sourceRoutesPayload?: HostModelGroupsPayload | null;
  activeRouteId?: string | null;
  memberPinned?: boolean;
  pendingSourceRoute?: { routeId: string; deferredEffort?: string | null; deferredFastMode?: boolean | 'ultrafast' } | null;
  onPickMerged?: (
    routeId: string,
    config: MobileModelConfiguration,
    options?: { taskEffort?: true; speedOnly?: true },
  ) => Promise<boolean> | boolean;
  onAttach?: (routeId: string | null) => void;
}

export interface UnifiedMobilePluginEngineOptions {
  engines: readonly MobilePluginEngine[];
  active: MobilePluginEngineSelection | null;
  onSelect(selection: MobilePluginEngineSelection): Promise<boolean> | boolean;
  onConfigure?(selection: MobilePluginEngineSelection): Promise<boolean> | boolean;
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
  windowNotice?: string;
  costMarks: string | null;
  effortLabel: string;
  quotaLabel: string | null;
  providerMark: MobileProviderMarkProps;
  originLabel?: string;
  remoteDevice?: { deviceId: string; name: string };
}
export interface UnifiedMobileQuickOptions {
  efforts: readonly string[];
  speeds: readonly ("standard" | "fast" | "ultrafast")[];
}
export interface UnifiedMobileRowFavorite<Row> {
  savedOf(row: Row): boolean | null;
  onToggle(row: Row): void;
}
export interface UnifiedMobileQuota {
  remaining?: number;
  cycleRemaining?: number;
  label: string;
  summary?: string;
  sourceName?: string;
  resetSoon?: boolean;
  reset?: { remaining: number; time: string; level: 'normal' | 'warn' | 'crit' };
  resetParts?: string[];
  resetDescription?: string;
  members?: { remaining?: number; cycleRemaining?: number; label: string }[];
  mixed?: { expiringLeft?: number; cycleRemaining?: number };
}
export type UnifiedMobileFavoriteItem =
  | { kind: "model"; row: UnifiedMobileRow }
  | { kind: "pluginEngine"; row: UnifiedMobilePluginEngineRow }
  | { kind: "modelGroup"; row: UnifiedMobileModelGroupRow };

function favoriteBrand(item: UnifiedMobileFavoriteItem): ModelBrand | undefined {
  if (item.kind === "modelGroup") return undefined;
  return modelBrand({ id: item.kind === "model" ? item.row.entry.modelId : item.row.modelId });
}

export interface UnifiedMobileGroup {
  key: string;
  title: string;
  rows: UnifiedMobileRow[];
  items?: UnifiedMobileFavoriteItem[];
  quota?: UnifiedMobileQuota;
}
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
    routeBlock?: true;
    remote?: { deviceId: string; deviceName: string; providerLabel: string };
  }[];
  groups: UnifiedMobileGroup[];
  otherModels?: {
    count: number;
    expanded: boolean;
    groups: UnifiedMobileGroup[];
    onToggle(): void;
  };
  modelGroups?: {
    title?: string;
    unsupportedNotice?: string;
    rows: readonly UnifiedMobileModelGroupRow[];
    onSelect(id: string): void;
    onToggleFavorite?: (id: string) => void;
    managedMeta?: UnifiedMobileModelGroupManagedMeta;
    onDetach?: () => void;
    quickEffort?: UnifiedMobileModelGroupQuickEffort | null;
    rowEffort?: { efforts: readonly string[]; hint?: string | null; onPick(id: string, effort: string | null): void };
  };
  fallbackOption?: {
    title: string;
    subtitle?: string;
    selected: boolean;
    onSelect(): void;
  };
  warningNotice?: string | null;
  catalogDeviceLabel?: string | null;
  pluginEngines?: {
    groups: UnifiedMobilePluginEngineGroup[];
    onSelect(row: UnifiedMobilePluginEngineRow, effort?: PluginEngineEffort): void;
    onOptions?(row: UnifiedMobilePluginEngineRow): void;
    onQuickEffort?(row: UnifiedMobilePluginEngineRow, effort: PluginEngineEffort): void;
    favorite?: UnifiedMobileRowFavorite<UnifiedMobilePluginEngineRow>;
  };
  subTabs?: {
    label: string;
    tabs: readonly UnifiedMobileSubTab[];
    active: string;
    onSelect(key: string): void;
  };
  rowQuick?: {
    optionsOf(row: UnifiedMobileRow): UnifiedMobileQuickOptions | null;
    onChange(row: UnifiedMobileRow, config: MobileModelConfiguration): void;
    favorite?: UnifiedMobileRowFavorite<UnifiedMobileRow>;
  };
  busy: boolean;
  selectingModelKey?: string;
  error: string | null;
  errorDisclosure?: { label: string; onPress(): void; expanded: boolean };
  loading: boolean;
  emptyHint: string;
  onSelect(row: UnifiedMobileRow): void;
  onOptions(row: UnifiedMobileRow): void;
  options?: {
    row: UnifiedMobileRow;
    agents: AgentKind[];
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
const EMPTY_MODEL_GROUP_ROWS: readonly UnifiedMobileModelGroupRow[] = [];
const CAPABILITY_RETRY_DELAYS_MS = [500, 1000, 2000, 4000] as const;

export const UnifiedModelPickerSheet = memo(function UnifiedModelPickerSheet(
  p: ModelPickerSheetProps & { unified: UnifiedMobilePickerOptions },
) {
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
});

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
    deviceId?: string;
  } | null>(null);
  const [remoteConfigs, setRemoteConfigs] = useState<
    ReadonlyMap<string, MobileModelConfiguration>
  >(new Map());
  const [subPicks, setSubPicks] = useState<Readonly<Record<string, string>>>({});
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
  const [pluginEfforts, setPluginEfforts] = useState<
    ReadonlyMap<string, PluginEngineEffort>
  >(new Map());
  const [pluginFavoriteEdit, setPluginFavoriteEdit] = useState<{
    original: MobileModelFavorite;
    effort: PluginEngineEffort | null;
  } | null>(null);
  const capabilityDeviceId = p.unified.capabilitiesDeviceId ?? (p.unified.remote?.hostDeviceId || scopeDeviceId(p.unified.scope));
  const [notice, setNotice] = useState<string | null>(null);
  const [caps, setCaps] = useState<
    Partial<Record<AgentKind, MobileAgentCapabilities>>
  >(() => seedCapsFromCache(capabilityDeviceId, p.unified.agents, p.agentKind, p.capabilities));
  const [pendingAction, setPendingAction] = useState<{ modelKey?: string } | null>(null);
  const lock = p.lockRef;
  const opening = useRef(0);
  const [error, setError] = useState<string | ModelSwitchFailure | null>(null);
  const [expandedFailure, setExpandedFailure] = useState<ModelSwitchFailure | null>(null);
  const failure = error instanceof ModelSwitchFailure ? error : null;
  const expanded = !!failure && failure === expandedFailure;
  const customModelGroupManaged = !!p.unified.modelGroups?.managedMeta && !p.unified.modelGroups.managedMeta.isSourceRoute;
  const modelGroupActive = customModelGroupManaged
    || (!!p.unified.modelGroups?.rows.some((row) => row.selected) && !p.unified.modelGroups?.managedMeta);
  const rawPluginEngines = p.unified.pluginEngines;
  const rawPluginEnginesRef = useRef(rawPluginEngines);
  rawPluginEnginesRef.current = rawPluginEngines;
  const hasPluginEngines = !!rawPluginEngines;
  const rawPluginEngineList = rawPluginEngines?.engines;
  const rawPluginActive = rawPluginEngines?.active ?? null;
  const rawPluginActiveProviderId = rawPluginActive?.providerId ?? null;
  const rawPluginActiveModelId = rawPluginActive?.modelId ?? null;
  const rawPluginActiveEffort = rawPluginActive?.effort;
  const rawPluginActiveDeviceId = rawPluginActive?.deviceId;
  const stablePluginEngineSelect = useCallback(
    (selection: MobilePluginEngineSelection) =>
      rawPluginEnginesRef.current?.onSelect(selection) ?? false,
    [],
  );
  const hasPluginEngineConfigure = !!rawPluginEngines?.onConfigure;
  const stablePluginEngineConfigure = useCallback(
    (selection: MobilePluginEngineSelection) =>
      (rawPluginEnginesRef.current?.onConfigure ?? rawPluginEnginesRef.current?.onSelect)?.(selection) ?? false,
    [],
  );
  const stablePluginActive = useMemo<MobilePluginEngineSelection | null>(
    () => (!modelGroupActive && rawPluginActiveProviderId && rawPluginActiveModelId
      ? {
          providerId: rawPluginActiveProviderId,
          modelId: rawPluginActiveModelId,
          ...(rawPluginActiveEffort !== undefined ? { effort: rawPluginActiveEffort } : {}),
          ...(rawPluginActiveDeviceId !== undefined ? { deviceId: rawPluginActiveDeviceId } : {}),
        }
      : null),
    [modelGroupActive, rawPluginActiveProviderId, rawPluginActiveModelId, rawPluginActiveEffort, rawPluginActiveDeviceId],
  );
  const pluginEngineOptions = useMemo<UnifiedMobilePluginEngineOptions | undefined>(
    () => (hasPluginEngines && rawPluginEngineList
      ? {
          engines: rawPluginEngineList,
          active: stablePluginActive,
          onSelect: stablePluginEngineSelect,
          ...(hasPluginEngineConfigure ? { onConfigure: stablePluginEngineConfigure } : {}),
        }
      : undefined),
    [hasPluginEngines, rawPluginEngineList, stablePluginActive, stablePluginEngineSelect, hasPluginEngineConfigure, stablePluginEngineConfigure],
  );
  const onPluginEnginesOpen = rawPluginEngines?.onOpen;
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
  const hasHostProviders = p.providers.length > 0;
  const agentsKey = p.unified.agents.join(",");
  const loadCapabilitiesRef = useRef(p.unified.loadCapabilities);
  loadCapabilitiesRef.current = p.unified.loadCapabilities;
  const loadedCapabilityAgentsRef = useRef<Set<AgentKind>>(new Set());
  const permanentCapabilityErrorAgentsRef = useRef<Set<AgentKind>>(new Set());
  const capabilityRetryTimersRef = useRef<Map<AgentKind, ReturnType<typeof setTimeout>>>(new Map());
  const capabilityRetryAttemptsRef = useRef<Map<AgentKind, number>>(new Map());
  const [capabilityRetryNonce, setCapabilityRetryNonce] = useState(0);
  const clearCapabilityRetryTimers = useCallback(() => {
    for (const timer of capabilityRetryTimersRef.current.values()) clearTimeout(timer);
    capabilityRetryTimersRef.current.clear();
  }, []);
  useEffect(() => {
    if (!p.visible) return;
    if (rememberRemote) void hydrateRemoteAgentModelMemory();
    opening.current += 1;
    loadedCapabilityAgentsRef.current.clear();
    permanentCapabilityErrorAgentsRef.current.clear();
    capabilityRetryAttemptsRef.current.clear();
    clearCapabilityRetryTimers();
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
    setCaps(seedCapsFromCache(capabilityDeviceId, p.unified.agents, p.agentKind, p.capabilities));
    return () => {
      opening.current += 1;
      clearCapabilityRetryTimers();
    };
  }, [p.visible, p.unified.scope, capabilityDeviceId, rememberRemote, clearCapabilityRetryTimers]);
  useEffect(() => {
    if (!p.visible || !capabilityDeviceId) return;
    const openGen = opening.current;
    const unsubscribes = p.unified.agents.map((agent) =>
      subscribeAgentCapabilities(capabilityDeviceId, agent, (next) => {
        if (opening.current !== openGen) return;
        if (next) {
          const pendingTimer = capabilityRetryTimersRef.current.get(agent);
          if (pendingTimer !== undefined) {
            clearTimeout(pendingTimer);
            capabilityRetryTimersRef.current.delete(agent);
          }
          capabilityRetryAttemptsRef.current.delete(agent);
          permanentCapabilityErrorAgentsRef.current.delete(agent);
          setCaps((current) => (current[agent] === next ? current : { ...current, [agent]: next }));
        } else {
          setCaps((current) => (current[agent] ? { ...current, [agent]: undefined } : current));
          loadedCapabilityAgentsRef.current.delete(agent);
          setCapabilityRetryNonce((value) => value + 1);
        }
      }),
    );
    return () => {
      for (const stop of unsubscribes) stop();
    };
  }, [p.visible, p.unified.scope, capabilityDeviceId, agentsKey]);
  useEffect(() => {
    if (!p.visible || !p.capabilities) return;
    setCaps((current) =>
      current[p.agentKind] === p.capabilities ? current : { ...current, [p.agentKind]: p.capabilities },
    );
  }, [p.visible, p.agentKind, p.capabilities]);
  useEffect(() => {
    if (!p.visible) return;
    const openGen = opening.current;
    const pendingAgents = p.unified.agents.filter(
      (agent) =>
        !loadedCapabilityAgentsRef.current.has(agent)
        && !permanentCapabilityErrorAgentsRef.current.has(agent),
    );
    if (!pendingAgents.length) return;
    for (const agent of pendingAgents) {
      const existingTimer = capabilityRetryTimersRef.current.get(agent);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        capabilityRetryTimersRef.current.delete(agent);
      }
      loadedCapabilityAgentsRef.current.add(agent);
      void loadCapabilitiesRef
        .current(agent, () => opening.current === openGen)
        .then((value) => {
          if (opening.current !== openGen) return;
          capabilityRetryAttemptsRef.current.delete(agent);
          permanentCapabilityErrorAgentsRef.current.delete(agent);
          setCaps((current) => ({ ...current, [agent]: value }));
        })
        .catch((err: unknown) => {
          if (opening.current !== openGen) return;
          loadedCapabilityAgentsRef.current.delete(agent);
          if (!isRetryableAgentCapabilitiesError(err)) {
            permanentCapabilityErrorAgentsRef.current.add(agent);
            return;
          }
          const attempt = capabilityRetryAttemptsRef.current.get(agent) ?? 0;
          if (attempt >= CAPABILITY_RETRY_DELAYS_MS.length) return;
          capabilityRetryAttemptsRef.current.set(agent, attempt + 1);
          const timer = setTimeout(() => {
            capabilityRetryTimersRef.current.delete(agent);
            if (opening.current !== openGen) return;
            setCapabilityRetryNonce((value) => value + 1);
          }, CAPABILITY_RETRY_DELAYS_MS[attempt]!);
          capabilityRetryTimersRef.current.set(agent, timer);
        });
    }
  }, [
    p.visible,
    p.unified.scope,
    rememberRemote,
    agentsKey,
    p.capabilities,
    p.providersReady,
    hasHostProviders,
    capabilityRetryNonce,
  ]);
  const remoteCatalogs = p.unified.remote?.catalogs ?? NO_REMOTE_CATALOGS;
  const selectedDeviceId = p.unified.remote?.selectedDeviceId ?? null;
  const modelGroupOptions = p.unified.modelGroups;
  const remoteProvidersByDevice = useMemo(() => {
    const map = new Map<string, readonly ProviderView[]>();
    for (const catalog of remoteCatalogs) map.set(catalog.deviceId, catalog.providers);
    return map;
  }, [remoteCatalogs]);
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
  const pendingSourceDeferredEffort = modelGroupOptions?.pendingSourceRoute?.deferredEffort ?? null;
  const pendingSourceDeferredFastMode = modelGroupOptions?.pendingSourceRoute?.deferredFastMode ?? false;
  const pendingMergedPluginActive = useMemo<MobilePluginEngineSelection | null>(
    () => (pendingMergedVirtualProviderId &&
      pendingMergedVirtualModelId &&
      sourceRoutePluginEngines.engines.some((engine) => !engine.deviceId && engine.providerId === pendingMergedVirtualProviderId)
      ? {
          providerId: pendingMergedVirtualProviderId,
          modelId: pendingMergedVirtualModelId,
          ...(isPluginEngineEffort(pendingSourceDeferredEffort)
            ? { effort: pendingSourceDeferredEffort }
            : {}),
        }
      : null),
    [pendingMergedVirtualProviderId, pendingMergedVirtualModelId, sourceRoutePluginEngines.engines, pendingSourceDeferredEffort],
  );
  const pendingMergedSource = useMemo(
    () => (!pendingMergedPluginActive &&
      pendingMergedVirtualProviderId &&
      pendingMergedVirtualModelId &&
      sourceRoutes.providers.some((provider) => provider.id === pendingMergedVirtualProviderId)
      ? {
          providerId: pendingMergedVirtualProviderId,
          modelId: pendingMergedVirtualModelId,
          effort: pendingSourceDeferredEffort,
          fast: pendingSourceDeferredFastMode,
        }
      : null),
    [pendingMergedPluginActive, pendingMergedVirtualProviderId, pendingMergedVirtualModelId, sourceRoutes.providers, pendingSourceDeferredEffort, pendingSourceDeferredFastMode],
  );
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
  const mixedMemberName = (deviceId: string | null, providerId: string) => {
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
  const rawGroupInfo = p.unified.remote?.providerGroup;
  const hasGroupInfo = !!rawGroupInfo;
  const hasGroupBound = !!rawGroupInfo?.bound;
  const groupBoundDeviceId = rawGroupInfo?.bound?.deviceId ?? null;
  const groupBoundProviderId = rawGroupInfo?.bound?.providerId ?? null;
  const groupRunningDeviceId = rawGroupInfo?.running.deviceId ?? null;
  const groupRunningProviderId = rawGroupInfo?.running.providerId ?? null;
  const groupInfo = useMemo(
    () => (hasGroupInfo
      ? {
          bound: hasGroupBound && groupBoundProviderId !== null
            ? { deviceId: groupBoundDeviceId, providerId: groupBoundProviderId }
            : null,
          running: { deviceId: groupRunningDeviceId, providerId: groupRunningProviderId },
        }
      : undefined),
    [hasGroupInfo, hasGroupBound, groupBoundDeviceId, groupBoundProviderId, groupRunningDeviceId, groupRunningProviderId],
  );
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
    const identity = quota?.accountIdentity;
    return identity === null ? "" : identity;
  };
  const versionNotices = useMemo(() => {
    const notices = new Map<string, { host: string; supplier: string }>();
    if (!p.visible || !p.existingSessionRoute || p.agentKind !== 'claude-code' || !hostDeviceId) return notices;
    const devices = p.unified.remote?.getPresenceSnapshots?.();
    if (!devices) return notices;
    for (const { deviceId } of remoteCatalogs) {
      if (isProviderShareAgentDeviceId(deviceId)) continue;
      const versions = remoteModelVersionMismatch(devices, hostDeviceId, deviceId);
      if (versions) notices.set(deviceId, versions);
    }
    return notices;
  }, [p.visible, p.existingSessionRoute, p.agentKind, hostDeviceId, p.unified.remote, remoteCatalogs]);
  const windowNotice = (
    entry: UnifiedModelEntry,
    config: MobileModelConfiguration,
    provider?: ProviderView | null,
    remoteDeviceId?: string | null,
    verifiedSize?: string,
  ) => {
    if (config.agent === 'claude-code') {
      const capability = entry.capabilities['claude-code'];
      if (!capability || !p.existingSessionRoute) return undefined;
      const deviceId = remoteDeviceId ?? sourceRoutes.hit(entry.providerId, capability.wireModelId, config.agent)?.candidate.agentDeviceId;
      if (!deviceId || deviceId === hostDeviceId || isProviderShareAgentDeviceId(deviceId)) return undefined;
      const verified = !remoteCatalogById.get(deviceId)?.providerContinuity?.stale
        && capability.contextWindowVerified && Number.isFinite(capability.contextWindow) && capability.contextWindow > 0;
      const inDeviceTab = remoteDeviceId && filter === remoteFilterId(deviceId, entry.providerId) && !p.unified.warningNotice;
      const versions = !inDeviceTab && versionNotices.get(deviceId);
      return [verified ? verifiedSize : t("models.picker.windowUnverified"), versions && t("message.queue.remoteModelVersions", versions)]
        .filter(Boolean).join(" · ") || undefined;
    }
    if (config.agent !== 'pi') return undefined;
    const capability = entry.capabilities.pi;
    if (!capability || capability.contextWindowVerified) return undefined;
    const source = isMobileSourceRouteProviderId(entry.providerId)
      ? sourceRoutes.hit(entry.providerId, capability.wireModelId, 'pi')?.providerSource
      : provider?.source;
    if (source !== 'user') return undefined;
    const limit = capability.contextWindowOverride;
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) return undefined;
    return t("models.picker.windowUnverified");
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
      ? resolveMobileSourceRouteStoredIdentity(sourceRoutes, entry.providerId, wireModelIdOf(entry, entry.recommended), entry.recommended)
      : { providerId: entry.providerId, modelId: entry.modelId, agentDeviceId: null };
  const memoryAt = (agentDeviceId: string | null): MobileModelMemoryAccessors | undefined =>
    agentDeviceId
      ? (rememberRemote ? remoteAgentModelMemoryFor(agentDeviceId) : undefined)
      : p.modelMemory;
  const memoryOf = (entry: UnifiedModelEntry, agentDeviceId?: string) =>
    isMobileSourceRouteProviderId(entry.providerId)
      ? mergedModelMemory((agent) => {
          if (agent === "acp") return null;
          const hit = sourceRoutes.hit(entry.providerId, wireModelIdOf(entry, agent), agent);
          return hit && { current: { ...modelSourceOf(hit.candidate), agent }, route: hit.route };
        }, memoryAt)
      : memoryAt(agentDeviceId ?? null);
  const pluginMemoryOf = ({ providerId, deviceId, modelId }: PluginEngineModelChoice) =>
    isMobileSourceRouteProviderId(providerId)
      ? mergedModelMemory(() => {
          const hit = sourceRoutePluginEngines.hit(providerId, modelId);
          return hit && { current: modelSourceOf(hit.candidate), route: hit.route };
        }, memoryAt)
      : memoryAt(deviceId ?? null);
  const makeRow = (
    entry: UnifiedModelEntry,
    favorite?: MobileModelFavorite,
  ): UnifiedMobileRow => {
    const provider = displayProviderById.get(entry.providerId);
    const routed = isMobileSourceRouteProviderId(entry.providerId);
    const enginePrefStored = routed ? routedEnginePrefIdentity(entry) : null;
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
      memory: memoryOf(entry),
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
      windowNotice: windowNotice(entry, config, provider),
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
      const config =
        (!selected && !favorite ? remoteConfigs.get(key) : undefined) ??
        resolveMobileModelConfig(entry, {
          favorite,
          live: selected
            ? { ...selection, providerId: directory.sourceId ?? "" }
            : undefined,
          pinned: p.existingSessionRoute ? p.agentKind : undefined,
          memory: memoryAt(catalog.deviceId),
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
        windowNotice: windowNotice(entry, config, provider, catalog.deviceId),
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
        isAntigravityEngine(engine),
      );
    const pluginEngineLabelsLocal = {
      defaultModel: t("models.pluginEngines.defaultModel"),
      effort: (effort: PluginEngineEffort) =>
        t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
      modelQuota: pluginEngineModelQuotaLocal,
    };
    const mergedFavoriteRow = (item: MobileModelFavorite, entry: UnifiedModelEntry, deviceId?: string) => {
      const merged = sourceRoutes.mergedOf(entry.providerId, wireModelIdOf(entry, item.agent), deviceId);
      if (!merged) return null;
      const mergedEntry = resolveStoredModelEntry(entries, merged.providerId, merged.modelId);
      return mergedEntry && sourceRoutes.hit(mergedEntry.providerId, wireModelIdOf(mergedEntry, item.agent), item.agent)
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
    hostDeviceId,
    filter,
    versionNotices,
    p.unified.warningNotice,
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
      isAntigravityEngine(engine),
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
    const shownFavorites = all || listFilter === "favorites" ? favoriteItems : favoriteItems.filter((item) =>
      item.kind === "pluginEngine"
        ? pluginEngineFilterId(item.row.providerId, item.row.deviceId) === listFilter
          || (!item.row.deviceId && displayProviderById.has(listFilter)
            && pluginEngineHostProviderIdFromProviderId(item.row.providerId) === listFilter)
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
    displayProviderById,
    p.existingSessionRoute,
    p.agentKind,
    otherChoiceActive,
    poolQuotaCache,
    mixedBalances,
    remoteCatalogById,
    t,
  ]);
  const showOther = otherExpanded ?? (!!deferredTrimmed || selectedInOther);
  const pluginEffortKey = (choice: PluginEngineModelChoice) =>
    `${pluginEngineChoiceKey(choice)}#${choice.modelId}`;
  const rememberedPluginEffort = (choice: PluginEngineModelChoice) =>
    pluginEfforts.get(pluginEffortKey(choice))
      ?? pluginMemoryOf(choice)?.getEffort("acp", choice.providerId, choice.modelId);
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
        const rowsWithOverrides = group.rows.map((pluginRow) => {
          if (pluginRow.selected) return pluginRow;
          const remembered = rememberedPluginEffort(pluginRow);
          const effort = pluginRow.efforts.find((offered) => offered === remembered);
          return effort ? { ...pluginRow, effort, effortLabel: pluginEngineLabels.effort(effort) } : pluginRow;
        });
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
      sourceRoutePluginEngines,
      p.modelMemory,
      rememberRemote,
      draftMemoryVersion,
      remoteMemoryVersion,
      pluginEngineQuotas,
      mixedBalances,
      now,
      i18n?.language,
      t,
    ],
  );
  const sourceRow = target
    ? (target.deviceId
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
  const row = sourceRow && {
    ...sourceRow,
    key: target?.uid ?? sourceRow.key,
    config: favoriteEdit?.config ?? target?.config ?? sourceRow.config,
    favorite: originFavorite,
  };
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
  const favoriteTargetOf = (value: UnifiedMobileRow): FavoriteTarget => {
    const { entry, config, favorite: origin, remoteDevice } = value;
    const merged = !remoteDevice && isMobileSourceRouteProviderId(entry.providerId);
    const member = merged && !origin
      ? resolveMobileSourceRouteStoredIdentity(sourceRoutes, entry.providerId, wireModelIdOf(entry, config.agent), config.agent)
      : null;
    const providerId = member?.providerId ?? entry.providerId;
    const deviceId = remoteDevice?.deviceId ?? member?.agentDeviceId;
    const source = merged && !member
      ? origin?.providerId ?? null
      : deviceId ? encodeRemoteFavoriteSource(deviceId, providerId) : providerId;
    const modelId = merged
      ? (origin?.modelId ?? member?.modelId ?? entry.modelId)
      : entry.enginePreferenceId ?? entry.modelId;
    return {
      source,
      modelId,
      matches: (item) => {
        if (merged && favoriteItemsAll.some((shown) =>
          shown.kind === "model"
          && shown.row.favorite?.uid === item.uid
          && shown.row.entry === entry
          && sameConfiguration(shown.row.config, config))) return true;
        if (item.providerId !== source || (merged && !member)) return false;
        const listed = deviceId
          ? remoteDirectories.find((directory) => directory.catalog.deviceId === deviceId)?.entries ?? []
          : resolvableEntries;
        const storedEntry = (stored: string) => resolveStoredModelEntry(listed, providerId, stored);
        const itemEntry = storedEntry(item.modelId);
        const sameModel = item.modelId === member?.modelId
          || (itemEntry !== undefined && itemEntry === (member ? storedEntry(member.modelId) : entry));
        if (!sameModel) return false;
        const capability = entry.capabilities[item.agent];
        return sameConfiguration({
          ...item,
          providerId: config.providerId,
          modelId: config.modelId,
          effort: item.effort || (capability?.defaultEffort ?? capability?.efforts[0] ?? ""),
        }, config);
      },
    };
  };
  const savedFavoriteOf = ({ source, matches }: FavoriteTarget) =>
    source === null ? undefined : prefs.value.favorites.find(matches);
  const favoritedOf = (target: FavoriteTarget) =>
    target.source === null ? null : savedFavoriteOf(target) !== undefined;
  const favoritesInMenu = prefs.favoritesReady && p.unified.preferenceScope !== "request";
  const favoriteTarget = row && favoriteTargetOf(row);
  const favoriteToRemove =
    row && originFavorite && sameConfiguration(
      resolveMobileModelConfig(row.entry, {
        favorite: originFavorite,
        fastCapable: row.remoteDevice ? () => true : fastCapable,
      }),
      row.config,
    ) ? originFavorite : favoriteTarget && savedFavoriteOf(favoriteTarget);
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
  const canReset =
    !!row &&
    (!sameConfiguration(row.config, recommendedConfig!) ||
      (enginePrefResetTarget !== null &&
        prefs.value.engines[
          modelKey(enginePrefResetTarget.providerId, enginePrefResetTarget.modelId)
        ] !== undefined) ||
      hasRememberedParameters(memoryOf(row.entry, row.remoteDevice?.deviceId), row.entry, resetAgents));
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
    const effort = pluginFavoriteEdit
      ? pluginFavoriteEdit.effort
      : pluginTarget.effort !== undefined
        ? pluginTarget.effort
        : originPluginFavorite
          ? resolvePluginEngineEffort(activePluginEngine, pluginTarget.modelId, originPluginFavorite.effort)
          : resolvePluginEngineEffort(
              activePluginEngine,
              pluginTarget.modelId,
              selected ? effectivePluginEngineOptions?.active?.effort : rememberedPluginEffort(pluginTarget),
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
  const pluginFavoriteTargetOf = (value: UnifiedMobilePluginEngineRow): FavoriteTarget => {
    const engine = effectivePluginEngineOptions?.engines.find((item) => isSamePluginEngineChoice(item, value));
    const merged = isMobileSourceRouteProviderId(value.providerId);
    const member = merged ? sourceRoutePluginEngines.hit(value.providerId, value.modelId)?.candidate : undefined;
    const concreteEngine = merged
      ? member && pluginEngineOptions?.engines.find((item) =>
          isSamePluginEngineChoice(item, { providerId: member.providerId, deviceId: member.agentDeviceId }))
      : engine;
    const source = concreteEngine ? pluginEngineFavoriteWireKey(concreteEngine) : null;
    const modelId = member?.model ?? value.modelId;
    return {
      source,
      modelId,
      matches: (item) =>
        (merged && favoriteItemsAll.some((shown) =>
          shown.kind === "pluginEngine"
          && shown.row.favorite?.uid === item.uid
          && isSamePluginEngineChoice(shown.row, value)
          && shown.row.modelId === value.modelId
          && shown.row.effort === value.effort))
        || (item.providerId === source
          && item.modelId === modelId
          && resolvePluginEngineEffort(engine, value.modelId, item.effort) === value.effort),
    };
  };
  const pluginFavoriteTarget = activePluginRow && pluginFavoriteTargetOf(activePluginRow);
  const pluginFavoriteToRemove =
    activePluginRow &&
    activePluginEngine &&
    originPluginFavorite &&
    resolvePluginEngineEffort(activePluginEngine, activePluginRow.modelId, originPluginFavorite.effort) ===
      activePluginRow.effort
      ? originPluginFavorite
      : pluginFavoriteTarget && savedFavoriteOf(pluginFavoriteTarget);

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
  const computerNameOf = (deviceId: string) => deviceDisplayName(
    deviceId,
    remoteCatalogs.find((catalog) => catalog.deviceId === deviceId)?.name
      ?? (deviceId === capabilityDeviceId ? p.unified.catalogDeviceLabel ?? p.unified.remote?.hostDeviceName : undefined),
  );
  const transact = async (
    action: (isCurrent: () => boolean) => Promise<void>,
    options?: { requirePrefsReady?: boolean; modelKey?: string },
  ) => {
    if (lock.current || p.disabled || (options?.requirePrefsReady && !prefs.ready)) return;
    lock.current = true;
    const generation = opening.current;
    const isCurrent = () => generation === opening.current;
    setPendingAction({ modelKey: options?.modelKey });
    setExpandedFailure(null);
    setError(null);
    setNotice(null);
    try {
      await action(isCurrent);
    } catch (cause) {
      if (!isCurrent()) return;
      if (cause instanceof ModelSwitchFailure) setError(cause);
      else if (cause instanceof ModelComputerUnresponsiveError) {
        setError(t("models.unified.computerUnresponsive", { device: computerNameOf(cause.deviceId) }));
      } else setError(t(options?.modelKey ? "models.switchOutcome.failed" : "models.unified.saveFailed"));
    } finally {
      lock.current = false;
      setPendingAction(null);
      p.onIdle();
    }
  };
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
        ? sourceRoutes.hit(row.entry.providerId, wireModelIdOf(row.entry, row.config.agent), row.config.agent)
        : null;
      if (mergedHit) {
        const concreteConfig: MobileModelConfiguration = {
          ...row.config,
          providerId: mergedHit.candidate.providerId,
          modelId: mergedHit.candidate.model,
        };
        if (modelGroupOptions?.onPickMerged) {
          const applied = await modelGroupOptions.onPickMerged(mergedHit.route.id, concreteConfig);
          if (!isCurrent()) return;
          if (applied !== false) p.onClose();
          else setError(t("models.unified.saveFailed"));
          return;
        }
        const applied = await p.unified.onSelect(concreteConfig, {
          deviceId: mergedHit.candidate.agentDeviceId ?? null,
        });
        if (!isCurrent()) return;
        if (applied) {
          modelGroupOptions?.onAttach?.(mergedHit.route.id);
          p.onClose();
        } else {
          setError(t("models.unified.saveFailed"));
        }
        return;
      }
      const [config, source] = boundRoute(row, row.config) ?? [
        row.config,
        { deviceId: row.remoteDevice?.deviceId ?? null },
      ];
      const applied = await p.unified.onSelect(config, source);
      if (!isCurrent()) return;
      if (applied) {
        modelGroupOptions?.onAttach?.(null);
        p.onClose();
      } else {
        setError(t("models.unified.saveFailed"));
      }
    }, { modelKey: row.key });
  };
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
      if (!isCurrent()) return;
      if (applied !== false) p.onClose();
      else setError(t("models.unified.saveFailed"));
    }, { modelKey: `modelGroup:${id}` });
  };
  const rowEffortOptions = modelGroupOptions?.rowEffort;
  const pickModelGroupEffort = rowEffortOptions
    ? (id: string, effort: string | null) => {
        void transact(async (isCurrent) => {
          const applied = await rowEffortOptions.onPick(id, effort);
          if (applied === false && isCurrent()) {
            setError(t("models.unified.saveFailed"));
          }
        });
      }
    : undefined;
  const toggleFavorite = (
    { source, modelId }: Pick<FavoriteTarget, "source" | "modelId">,
    config: Pick<MobileModelConfiguration, "agent" | "effort" | "fast">,
    saved: MobileModelFavorite | undefined,
  ) => {
    if (!prefs.favoritesReady || source === null) return;
    void transact(async (isCurrent) => {
      await prefs.save(
        saved
          ? { ...prefs.value, favorites: prefs.value.favorites.filter((item) => item.uid !== saved.uid) }
          : addModelFavorite(prefs.value, { ...config, providerId: source, modelId }, createFavoriteUid()),
      );
      if (isCurrent()) setNotice(t(saved ? "models.unified.favoriteRemoved" : "models.unified.favoriteSaved"));
    }, { requirePrefsReady: true });
  };
  const toggleModelGroupFavorite = (id: string) =>
    toggleFavorite(
      { source: MODEL_GROUP_FAVORITE_PROVIDER_ID, modelId: id },
      { agent: MODEL_GROUP_MOBILE_WIRE_AGENT, effort: "", fast: false },
      prefs.value.favorites.find((item) => isModelGroupFavoriteProviderId(item.providerId) && item.modelId === id),
    );
  const pluginFavoriteConfig = (value: UnifiedMobilePluginEngineRow) =>
    ({ agent: PLUGIN_ENGINE_MOBILE_WIRE_AGENT, effort: value.effort ?? "", fast: false }) as const;
  const rowFavorite: UnifiedMobileRowFavorite<UnifiedMobileRow> = {
    savedOf: (value) => favoritedOf(favoriteTargetOf(value)),
    onToggle: (value) => {
      const target = favoriteTargetOf(value);
      toggleFavorite(target, value.config, savedFavoriteOf(target));
    },
  };
  const pluginRowFavorite: UnifiedMobileRowFavorite<UnifiedMobilePluginEngineRow> = {
    savedOf: (value) => favoritedOf(pluginFavoriteTargetOf(value)),
    onToggle: (value) => {
      const target = pluginFavoriteTargetOf(value);
      toggleFavorite(target, pluginFavoriteConfig(value), savedFavoriteOf(target));
    },
  };
  const detachModelGroup = modelGroupOptions?.onDetach
    ? () => {
        const detach = modelGroupOptions.onDetach;
        if (!detach) return;
        void transact(async (isCurrent) => {
          const detached = await detach();
          if (detached === false && isCurrent()) {
            setError(t("models.unified.saveFailed"));
          }
        });
      }
    : undefined;
  const rememberPluginEffort = (choice: PluginEngineModelChoice, effort: PluginEngineEffort) =>
    pluginMemoryOf(choice)?.setEffort("acp", choice.providerId, choice.modelId, effort);
  const forgetPluginEffortOverride = (choice: PluginEngineModelChoice) =>
    setPluginEfforts((current) => {
      const key = pluginEffortKey(choice);
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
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
      if (applied !== false && effort !== undefined) rememberPluginEffort(row, effort);
      if (applied !== false && isCurrent()) {
        forgetPluginEffortOverride(row);
        if (effort === undefined) p.onClose();
      } else if (applied === false && isCurrent()) {
        setError(t("models.unified.saveFailed"));
      }
    }, { modelKey: `pluginEngine:${row.key}` });
  };
  const quickPluginEngineEffort = (pluginRow: UnifiedMobilePluginEngineRow, effort: PluginEngineEffort) => {
    if (pluginRow.disabled || pluginRow.favorite || !pluginRow.efforts.includes(effort)) return;
    if (pluginRow.selected) {
      selectPluginEngine(pluginRow, effort);
      return;
    }
    if (lock.current || p.disabled) return;
    setPluginEfforts((current) => new Map(current).set(pluginEffortKey(pluginRow), effort));
    rememberPluginEffort(pluginRow, effort);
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
        if (applied !== false) rememberPluginEffort(activePluginRow, nextEffort);
        if (applied !== false && isCurrent()) {
          forgetPluginEffortOverride(activePluginRow);
          setPluginTarget((current) => (current ? { ...current, effort: nextEffort } : current));
          setNotice(savedNotice);
        } else if (applied === false && isCurrent()) {
          setError(t("models.unified.saveFailed"));
        }
      });
      return;
    }
    if (lock.current || p.disabled) return;
    setPluginEfforts((current) => new Map(current).set(pluginEffortKey(activePluginRow), nextEffort));
    rememberPluginEffort(activePluginRow, nextEffort);
    setPluginTarget((current) => (current ? { ...current, effort: nextEffort } : current));
    setNotice(savedNotice);
  };
  const detailRow = row;
  const change = (config: MobileModelConfiguration, reset = false, quickRow?: UnifiedMobileRow) => {
    const row = quickRow ?? detailRow;
    if (!row) return;
    const detail = !quickRow;
    if (detail && favoriteEdit) {
      if (!lock.current && !p.disabled)
        setFavoriteEdit({ ...favoriteEdit, config });
      return;
    }
    const remoteDevice = row.remoteDevice;
    if (remoteDevice) {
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
        ) {
          if (isCurrent()) setError(t("models.unified.saveFailed"));
          return;
        }
        if (!isCurrent()) return;
        if (reset) forgetParameters(memoryAt(remoteDevice.deviceId), row.entry, resetAgents);
        else rememberParameters(memoryAt(remoteDevice.deviceId), config, row.config);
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
    const apply = async (next: MobileModelConfiguration) => {
      const mergedHit = sourceRoutes.hit(row.entry.providerId, wireModelIdOf(row.entry, next.agent), next.agent);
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
      if (previousConfig && !(await apply(config))) {
        if (isCurrent()) setError(t("models.unified.saveFailed"));
        return;
      }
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
        if (reset) forgetParameters(memoryOf(row.entry), row.entry, resetAgents);
        else rememberParameters(memoryOf(row.entry), config, row.config);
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
  const windowSize = cap?.contextWindow
    ? t("models.picker.contextSuffix", { size: `${Math.round(cap.contextWindow / 1000)}K` })
    : undefined;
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
    const weightedMemberById = new Map(weightedPool.members.map((item) => [item.id, item]));
    const weightedMemberOf = (index: number) => {
      const id = quota.members![index]!.id ?? String(index);
      return weightedMemberById.get(id);
    };
    const shownRemaining = quota.members.map((member, index) => {
      const ext = extractedMembers[index];
      if (ext !== null) {
        return Math.round(weightedPool.shortThrottled ? ext.usableNowPercent : ext.cycleRemainingPercent);
      }
      return weightedPool.shortThrottled
        ? (member.remaining ?? null)
        : (member.cycleRemaining ?? member.remaining ?? null);
    });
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
      const showCycleCountdown = resetSoon || !weightedPool.shortThrottled;
      let memberResetsAt = member.resetsAt;
      let countdownWindowMinutes = member.windowMinutes;
      if (showCycleCountdown) {
        memberResetsAt = overviewInputs[index]!.resetsAt;
        countdownWindowMinutes = ext?.mainWindow?.windowMinutes ?? (member.shortThrottled ? null : member.windowMinutes);
      } else if (ext?.shortWindow && ext.lockedByShortPercent > 0) {
        const { resetsAtMs, windowMinutes } = ext.shortWindow;
        memberResetsAt = resetsAtMs === null ? null : resetsAtMs / 1000;
        countdownWindowMinutes = windowMinutes;
      }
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
  const hasManagedMeta = Boolean(modelGroupOptions?.managedMeta);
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
    hasManagedMeta,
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
  const shownRemoteFilter = useMemo(
    () => viewFilters.find((item) => item.id === shownFilter)?.remote,
    [viewFilters, shownFilter],
  );
  const shownRemoteCatalog = shownRemoteFilter
    ? remoteCatalogById.get(shownRemoteFilter.deviceId)
    : undefined;
  const autoRetriedShareRef = useRef<string | null>(null);
  useEffect(() => {
    if (!p.visible || query.trim()) {
      autoRetriedShareRef.current = null;
      return;
    }
    const catalog = shownRemoteCatalog;
    const retryKey = catalog ? `${p.unified.scope}\0${catalog.deviceId}` : null;
    if (!catalog || retryKey !== autoRetriedShareRef.current) {
      autoRetriedShareRef.current = null;
    }
    if (
      !catalog
      || !catalog.shareSource
      || catalog.shareSource.offline
      || catalog.status !== "error"
      || catalog.providers.length > 0
      || !catalog.onRetry
      || !retryKey
    ) {
      return;
    }
    if (autoRetriedShareRef.current === retryKey) return;
    autoRetriedShareRef.current = retryKey;
    catalog.onRetry();
  }, [p.visible, p.unified.scope, query, shownRemoteCatalog]);
  const selectedCatalogStatus = selectedCatalog?.status;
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
  const rowFavoriteRef = useRef(rowFavorite);
  rowFavoriteRef.current = rowFavorite;
  const rowQuick = useMemo<NonNullable<UnifiedMobilePickerViewProps["rowQuick"]>>(
    () => ({
      optionsOf: (item) => quickOptionsRef.current(item),
      onChange: (item, config) => changeRef.current(config, false, item),
      ...(favoritesInMenu
        ? {
            favorite: {
              savedOf: (item) => rowFavoriteRef.current.savedOf(item),
              onToggle: (item) => rowFavoriteRef.current.onToggle(item),
            },
          }
        : {}),
    }),
    [favoritesInMenu],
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
    if (value === shownFilter) {
      const catalog = shownRemoteCatalog;
      if (
        catalog?.shareSource
        && !catalog.shareSource.offline
        && catalog.status === "error"
        && catalog.providers.length === 0
        && catalog.onRetry
      ) {
        autoRetriedShareRef.current = `${p.unified.scope}\0${catalog.deviceId}`;
        catalog.onRetry();
      }
    }
    setFilter(value);
    setOtherExpanded(null);
  }, [p.unified.scope, shownFilter, shownRemoteCatalog]);
  const brandFilterId = !deferredTrimmed && displayProviderById.has(shownFilter) ? shownFilter : null;
  const { shownGroups, brandTabs, activeBrand } = useMemo(() => {
    const brandsInView = new Map<string, ModelBrand>();
    if (brandFilterId) {
      const addBrand = (brand: ModelBrand | undefined) => {
        if (brand && !brandsInView.has(brand.key)) brandsInView.set(brand.key, brand);
      };
      for (const group of groups) {
        if (group.items) {
          for (const item of group.items) addBrand(favoriteBrand(item));
        } else {
          for (const row of group.rows) addBrand(modelBrand({ id: row.entry.modelId }));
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
            ...(group.items ? { items: group.items.filter((item) => favoriteBrand(item)?.key === active) } : {}),
          }))
          .filter((group) => group.rows.length > 0 || !!group.items?.length);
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
    hasManagedMeta,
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
  const fallbackOptionRef = useRef(fallbackOption);
  fallbackOptionRef.current = fallbackOption;
  const transactRef = useRef(transact);
  transactRef.current = transact;
  const onCloseRef = useRef(p.onClose);
  onCloseRef.current = p.onClose;
  const handleClose = useCallback(() => {
    onCloseRef.current();
  }, []);
  const handleSelectFallbackOption = useCallback(() => {
    const currentFallback = fallbackOptionRef.current;
    if (!currentFallback) return;
    void transactRef.current(async (isCurrent) => {
      const applied = await currentFallback.onSelect();
      if (!isCurrent()) return;
      if (applied !== false) onCloseRef.current();
      else setError(t("models.unified.saveFailed"));
    }, { modelKey: "fallback" });
  }, [t]);
  const hasFallbackOption = !!fallbackOption;
  const fallbackTitle = fallbackOption?.title ?? "";
  const fallbackSubtitle = fallbackOption?.subtitle;
  const shownFallbackOption = useMemo<UnifiedMobilePickerViewProps["fallbackOption"]>(
    () => (hasFallbackOption && (
      !deferredNeedle
      || `${fallbackTitle} ${fallbackSubtitle ?? ""}`
        .toLocaleLowerCase()
        .includes(deferredNeedle)
    )
      ? {
          title: fallbackTitle,
          ...(fallbackSubtitle ? { subtitle: fallbackSubtitle } : {}),
          selected: fallbackSelected,
          onSelect: handleSelectFallbackOption,
        }
      : undefined),
    [hasFallbackOption, deferredNeedle, fallbackTitle, fallbackSubtitle, fallbackSelected, handleSelectFallbackOption],
  );
  const selectModelGroupRef = useRef(selectModelGroup);
  selectModelGroupRef.current = selectModelGroup;
  const handleSelectModelGroup = useCallback((id: string) => {
    selectModelGroupRef.current(id);
  }, []);
  const toggleModelGroupFavoriteRef = useRef(toggleModelGroupFavorite);
  toggleModelGroupFavoriteRef.current = toggleModelGroupFavorite;
  const handleToggleModelGroupFavorite = useCallback((id: string) => {
    toggleModelGroupFavoriteRef.current(id);
  }, []);
  const detachModelGroupRef = useRef(detachModelGroup);
  detachModelGroupRef.current = detachModelGroup;
  const handleDetachModelGroup = useCallback(() => {
    detachModelGroupRef.current?.();
  }, []);
  const modelGroupQuickEffortRef = useRef(modelGroupOptions?.quickEffort);
  modelGroupQuickEffortRef.current = modelGroupOptions?.quickEffort;
  const handleModelGroupQuickEffortChange = useCallback((effort: string) => {
    const onChange = modelGroupQuickEffortRef.current?.onChange;
    if (!onChange) return;
    void transactRef.current(async (isCurrent) => {
      const applied = await onChange(effort);
      if (applied === false && isCurrent()) {
        setError(t("models.unified.saveFailed"));
      }
    });
  }, [t]);
  const handleModelGroupQuickEffortCustomSelect = useCallback(() => {
    const onSelect = modelGroupQuickEffortRef.current?.customOption?.onSelect;
    if (!onSelect) return;
    void transactRef.current(async (isCurrent) => {
      const applied = await onSelect();
      if (applied === false && isCurrent()) {
        setError(t("models.unified.saveFailed"));
      }
    });
  }, [t]);
  const pickModelGroupEffortRef = useRef(pickModelGroupEffort);
  pickModelGroupEffortRef.current = pickModelGroupEffort;
  const handlePickModelGroupEffort = useCallback((id: string, effort: string | null) => {
    pickModelGroupEffortRef.current?.(id, effort);
  }, []);
  const selectPluginEngineRef = useRef(selectPluginEngine);
  selectPluginEngineRef.current = selectPluginEngine;
  const handleSelectPluginEngine = useCallback((item: UnifiedMobilePluginEngineRow, effort?: PluginEngineEffort) => {
    selectPluginEngineRef.current(item, effort);
  }, []);
  const openPluginEngineOptionsRef = useRef(openPluginEngineOptions);
  openPluginEngineOptionsRef.current = openPluginEngineOptions;
  const handleOpenPluginEngineOptions = useCallback((item: UnifiedMobilePluginEngineRow) => {
    openPluginEngineOptionsRef.current(item);
  }, []);
  const quickPluginEngineEffortRef = useRef(quickPluginEngineEffort);
  quickPluginEngineEffortRef.current = quickPluginEngineEffort;
  const handleQuickPluginEngineEffort = useCallback((item: UnifiedMobilePluginEngineRow, effort: PluginEngineEffort) => {
    quickPluginEngineEffortRef.current(item, effort);
  }, []);
  const pluginRowFavoriteRef = useRef(pluginRowFavorite);
  pluginRowFavoriteRef.current = pluginRowFavorite;
  const stablePluginRowFavorite = useMemo<UnifiedMobileRowFavorite<UnifiedMobilePluginEngineRow> | undefined>(
    () => (favoritesInMenu
      ? {
          savedOf: (item) => pluginRowFavoriteRef.current.savedOf(item),
          onToggle: (item) => pluginRowFavoriteRef.current.onToggle(item),
        }
      : undefined),
    [favoritesInMenu],
  );
  const backStateRef = useRef({ favoriteEdit, pluginFavoriteEdit, hasRow: Boolean(row) });
  backStateRef.current = { favoriteEdit, pluginFavoriteEdit, hasRow: Boolean(row) };
  const handleBack = useCallback(() => {
    if (lock.current) return;
    const currentBack = backStateRef.current;
    if (currentBack.favoriteEdit) setFavoriteEdit(null);
    else if (currentBack.pluginFavoriteEdit) setPluginFavoriteEdit(null);
    else if (currentBack.hasRow) setTarget(null);
    else setPluginTarget(null);
    setError(null);
    setNotice(null);
  }, [lock]);
  const hasDetailPage = Boolean(row || activePluginRow);
  const matchedHostRoutedHarnesses =
    row && pluginEngineOptions && !row.remoteDevice
      ? [
          ...matchingHostRoutedPluginHarnesses(pluginEngineOptions.engines, row.entry, null, provider),
          ...pluginEngineOptions.engines.filter((engine) => engine.boundByok
            && pluginEngineHostProviderIdFromProviderId(engine.providerId) === row.entry.providerId
            && engine.models.some((model) => model.id === row.config.modelId)),
        ].map((engine) => {
          const routedProviderId = engine.boundByok
            ? engine.providerId
            : pluginEngineHostRoutedProviderId(engine.key, row.entry.providerId);
          const wireModelId = engine.boundByok
            ? row.config.modelId
            : resolveHostRoutedPluginHarnessModelId(engine, row.entry, row.config.agent, row.config.modelId);
          const effort = engine.boundByok
            ? resolvePluginEngineEffort(engine, wireModelId, undefined)
            : row.config.effort;
          const selected =
            effectivePluginEngineOptions?.active?.providerId === routedProviderId
            && effectivePluginEngineOptions?.active?.modelId === wireModelId;
          return {
            key: routedProviderId,
            name: engine.name,
            ...(engine.iconDataUrl ? { iconDataUrl: engine.iconDataUrl } : {}),
            selected,
            onSelect: () => {
              void transact(async (isCurrent) => {
                const applied = await pluginEngineOptions.onSelect({
                  providerId: routedProviderId,
                  modelId: wireModelId,
                  ...(isPluginEngineEffort(effort) ? { effort } : {}),
                });
                if (!isCurrent()) return;
                if (applied !== false) {
                  modelGroupOptions?.onAttach?.(null);
                  p.onClose();
                } else {
                  setError(t("models.unified.saveFailed"));
                }
              });
            },
          };
        })
      : [];
  const showModelGroupsSection = Boolean(
    (all || (shownFilter === MODEL_GROUPS_FILTER_ID && (smartRouteSubPick === BRAND_ALL || smartRouteSubPick === "custom")))
    && (modelGroupRows.length || modelGroupOptions?.managedMeta || modelGroupOptions?.unsupported),
  );
  const versions = shownRemoteCatalog ? versionNotices.get(shownRemoteCatalog.deviceId) : null;
  const managedMetaRouteName = modelGroupOptions?.managedMeta?.routeName;
  const managedMetaIsSourceRoute = modelGroupOptions?.managedMeta?.isSourceRoute;
  const stableManagedMeta = useMemo(
    () => (showModelGroupsSection && managedMetaRouteName
      ? {
          routeName: managedMetaRouteName,
          ...(managedMetaIsSourceRoute !== undefined ? { isSourceRoute: managedMetaIsSourceRoute } : {}),
        }
      : undefined),
    [showModelGroupsSection, managedMetaRouteName, managedMetaIsSourceRoute],
  );
  const rawQuickEffort = modelGroupOptions?.quickEffort ?? null;
  const quickEffortEfforts = rawQuickEffort?.efforts;
  const quickEffortValue = rawQuickEffort?.effort;
  const quickEffortLabel = rawQuickEffort?.effortLabel;
  const quickEffortRecommended = rawQuickEffort?.recommendedEffort;
  const quickEffortHint = rawQuickEffort?.hint;
  const quickEffortCustomLabel = rawQuickEffort?.customOption?.label;
  const viewModelGroupQuickEffort = useMemo<UnifiedMobileModelGroupQuickEffort | undefined>(
    () => (rawQuickEffort && quickEffortEfforts && quickEffortValue !== undefined && quickEffortLabel !== undefined
      ? {
          efforts: quickEffortEfforts,
          effort: quickEffortValue,
          effortLabel: quickEffortLabel,
          ...(quickEffortRecommended !== undefined ? { recommendedEffort: quickEffortRecommended } : {}),
          ...(quickEffortHint !== undefined ? { hint: quickEffortHint } : {}),
          onChange: handleModelGroupQuickEffortChange,
          ...(quickEffortCustomLabel !== undefined
            ? {
                customOption: {
                  label: quickEffortCustomLabel,
                  onSelect: handleModelGroupQuickEffortCustomSelect,
                },
              }
            : {}),
        }
      : undefined),
    [
      rawQuickEffort !== null,
      quickEffortEfforts,
      quickEffortValue,
      quickEffortLabel,
      quickEffortRecommended,
      quickEffortHint,
      quickEffortCustomLabel,
      handleModelGroupQuickEffortChange,
      handleModelGroupQuickEffortCustomSelect,
    ],
  );
  const rowEffortEfforts = rowEffortOptions?.efforts;
  const rowEffortHint = rowEffortOptions?.hint ?? null;
  const hasRowEffort = Boolean(rowEffortOptions && pickModelGroupEffort && rowEffortOptions.efforts.length >= 2);
  const viewModelGroupRowEffort = useMemo(
    () => (hasRowEffort && rowEffortEfforts
      ? {
          efforts: rowEffortEfforts,
          hint: rowEffortHint,
          onPick: handlePickModelGroupEffort,
        }
      : undefined),
    [hasRowEffort, rowEffortEfforts, rowEffortHint, handlePickModelGroupEffort],
  );
  const modelGroupsUnsupported = Boolean(modelGroupOptions?.unsupported);
  const hasDetachModelGroup = Boolean(detachModelGroup);
  const modelGroupSectionTitle = showModelGroupsSection
    ? shownFilter === MODEL_GROUPS_FILTER_ID
      ? (hasSmartRouteSubTabs && smartRouteSubPick === BRAND_ALL ? t("models.modelGroups.picker.customRoutes") : undefined)
      : t("models.modelGroups.title")
    : undefined;
  const viewModelGroups = useMemo<UnifiedMobilePickerViewProps["modelGroups"]>(
    () => (showModelGroupsSection || hasModelGroupFavoriteRows
      ? {
          ...(modelGroupSectionTitle ? { title: modelGroupSectionTitle } : {}),
          rows: showModelGroupsSection ? modelGroupRows : EMPTY_MODEL_GROUP_ROWS,
          ...(showModelGroupsSection && modelGroupsUnsupported ? {
            unsupportedNotice: t("deviceLink.remoteError.capabilityUnavailable"),
          } : {}),
          onSelect: handleSelectModelGroup,
          ...(prefs.favoritesReady ? { onToggleFavorite: handleToggleModelGroupFavorite } : {}),
          ...(stableManagedMeta ? { managedMeta: stableManagedMeta } : {}),
          ...(showModelGroupsSection && hasDetachModelGroup ? { onDetach: handleDetachModelGroup } : {}),
          ...(viewModelGroupQuickEffort ? { quickEffort: viewModelGroupQuickEffort } : {}),
          ...(viewModelGroupRowEffort ? { rowEffort: viewModelGroupRowEffort } : {}),
        }
      : undefined),
    [
      showModelGroupsSection,
      hasModelGroupFavoriteRows,
      modelGroupSectionTitle,
      modelGroupRows,
      modelGroupsUnsupported,
      t,
      handleSelectModelGroup,
      prefs.favoritesReady,
      handleToggleModelGroupFavorite,
      stableManagedMeta,
      hasDetachModelGroup,
      handleDetachModelGroup,
      viewModelGroupQuickEffort,
      viewModelGroupRowEffort,
    ],
  );
  const viewPluginEngines = useMemo<UnifiedMobilePickerViewProps["pluginEngines"]>(
    () => (pluginEngineOptions && (pluginEngineGroups.length || hasPluginFavoriteRows)
      ? {
          groups: pluginEngineGroups,
          onSelect: handleSelectPluginEngine,
          onOptions: handleOpenPluginEngineOptions,
          onQuickEffort: handleQuickPluginEngineEffort,
          ...(stablePluginRowFavorite ? { favorite: stablePluginRowFavorite } : {}),
        }
      : undefined),
    [
      pluginEngineOptions,
      pluginEngineGroups,
      hasPluginFavoriteRows,
      handleSelectPluginEngine,
      handleOpenPluginEngineOptions,
      handleQuickPluginEngineEffort,
      stablePluginRowFavorite,
    ],
  );
  const errorDisclosure = useMemo<UnifiedMobilePickerViewProps["errorDisclosure"]>(
    () => (failure?.detail
      ? {
          label: t(expanded ? "session.tail.hideErrorDetails" : "session.tail.showErrorDetails"),
          onPress: () => setExpandedFailure(expanded ? null : failure),
          expanded,
        }
      : undefined),
    [failure, expanded, t],
  );
  const viewOptions: UnifiedMobilePickerViewProps["options"] = row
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
          windowNotice(row.entry, row.config, provider, row.remoteDevice?.deviceId, windowSize) ?? windowSize,
        ]
          .filter(Boolean)
          .join(" · "),
        price: price ? `${price.title}\n${price.amountsLine}` : null,
        favoritesDisabled: !prefs.favoritesReady || favoriteTarget!.source === null,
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
                  item.uid !== original.uid && favoriteTarget!.matches(item),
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
                      modelId: item.providerId === favoriteTarget!.source
                        ? favoriteTarget!.modelId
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
          }, { requirePrefsReady: true });
        },
        onFavorite: () => {
          if (!favoriteEdit) toggleFavorite(favoriteTarget!, row.config, favoriteToRemove);
        },
        onReset: () => change(recommendedConfig!, true),
      }
    : undefined;
  const viewPluginEngineOptions: UnifiedMobilePickerViewProps["pluginEngineOptions"] =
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
          favoritesDisabled: !prefs.favoritesReady || pluginFavoriteTarget!.source === null,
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
                    item.uid !== original.uid && pluginFavoriteTarget!.matches(item),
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
            }, { requirePrefsReady: true });
          },
          onFavorite: () => {
            if (pluginFavoriteEdit) return;
            toggleFavorite(pluginFavoriteTarget!, pluginFavoriteConfig(activePluginRow), pluginFavoriteToRemove);
          },
        }
      : undefined;
  return (
    <UnifiedModelPickerView
      visible={p.visible}
      {...(viewSubTabs ? { subTabs: viewSubTabs } : {})}
      onClose={handleClose}
      onClosed={p.onClosed}
      onBack={hasDetailPage ? handleBack : undefined}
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
      {...(viewModelGroups ? { modelGroups: viewModelGroups } : {})}
      {...(shownFallbackOption ? { fallbackOption: shownFallbackOption } : {})}
      warningNotice={p.unified.warningNotice ?? (versions ? t('message.queue.remoteModelVersions', versions) : null)}
      catalogDeviceLabel={knownMobileDeviceName(
        hostDeviceId ?? '',
        p.unified.catalogDeviceLabel ?? p.unified.remote?.hostDeviceName,
      ) ?? null}
      {...(viewPluginEngines ? { pluginEngines: viewPluginEngines } : {})}
      busy={!!pendingAction || !!p.disabled}
      selectingModelKey={pendingAction?.modelKey}
      errorDisclosure={errorDisclosure}
      error={error instanceof ModelSwitchFailure
        ? expanded && error.detail ? error.message + "\n\n" + error.detail : error.message
        : error ?? (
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
      loading={!query.trim() && shownRemoteCatalog ? shownRemoteCatalog.status === "loading" : !!p.loading}
      emptyHint={!query.trim() && offlineShareFilterIds.has(shownFilter)
        ? t("providerShare.picker.offlineNote")
        : allFavoritesSub
          ? t("models.unified.favoritesEmpty")
          : (p.emptyHint ?? t("models.picker.noResults"))}
      onSelect={handleSelectRow}
      onOptions={handleOpenOptions}
      options={viewOptions}
      pluginEngineOptions={viewPluginEngineOptions}
    />
  );
}
