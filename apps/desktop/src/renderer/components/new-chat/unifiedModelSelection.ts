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
import { sortModelsForManagement } from '@/components/settings/modelManagementPresentation';

export { resolveStoredModelEntry };

export type UnifiedEngine = SelectableVendor;

export function agentKindOfEngine(engine: UnifiedEngine): AgentKind {
  return engine === 'cc' ? 'claude-code' : engine === 'codex' ? 'codex' : 'pi';
}

export function engineOfAgentKind(agent: AgentKind): UnifiedEngine {
  return agent === 'codex' ? 'codex' : agent === 'pi' ? 'pi' : 'cc';
}

export type UnifiedAnchor =
  | { kind: 'model'; providerId: string; modelId: string }
  | { kind: 'fav'; uid: string; providerId: string; modelId: string }
  | { kind: 'recent'; key: string; providerId: string; modelId: string };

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

export function wireModelIdOf(entry: UnifiedModelEntry, agent: AgentKind): string {
  return entry.capabilities[agent]?.wireModelId ?? entry.modelId;
}

export function entryWireIds(entry: UnifiedModelEntry, agent: AgentKind): string[] {
  return [...new Set((entry.aliasEntries ?? [entry]).flatMap((member) =>
    member.capabilities[agent] ? [member.capabilities[agent]!.wireModelId] : []))];
}

export function entryModelIds(entry: UnifiedModelEntry): string[] {
  return [...new Set((entry.aliasEntries ?? [entry]).map((member) => member.modelId))];
}

export function readEntryPreference<T>(entry: UnifiedModelEntry, ids: readonly string[],
  read: (providerId: string, modelId: string) => T | undefined): T | undefined {
  const values = [...new Set(ids.map((id) => read(entry.providerId, id)).filter((value) => value !== undefined))];
  return values.length === 1 ? values[0] : undefined;
}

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

export interface UnifiedRowConfig {
  engine: UnifiedEngine;
  agent: AgentKind;
  efforts: readonly Effort[];
  effort: Effort | null;
  rememberedEffort?: Effort;
  fast: boolean | 'ultrafast';
  fastCapable: boolean;
  customized: boolean;
  capability: UnifiedAgentCapability | null;
  wireModelId: string | null;
  storedModelId?: string;
}

export interface ResolveRowConfigArgs {
  entry: UnifiedModelEntry;
  engineOverride?: UnifiedEngine | undefined;
  memoryEffort?: (agent: AgentKind) => Effort | undefined;
  memoryFast?: (agent: AgentKind) => boolean | 'ultrafast' | undefined;
  agentFastModeCapable?: (agent: AgentKind) => boolean;
  pinnedEngine?: UnifiedEngine | undefined;
  forceEngine?: UnifiedEngine | undefined;
}

function pickEffort(
  capability: UnifiedAgentCapability | null,
  remembered: Effort | undefined,
): Effort | null {
  const efforts: readonly string[] = capability?.efforts ?? [];
  if (efforts.length === 0) return null;
  if (remembered && efforts.includes(remembered)) return remembered;
  const fallback: string | null = capability?.defaultEffort ?? null;
  return fallback && efforts.includes(fallback) ? fallback : (efforts[0] ?? null);
}

export function resolveUnifiedRowConfig(args: ResolveRowConfigArgs): UnifiedRowConfig {
  const { entry, engineOverride, memoryEffort, memoryFast, agentFastModeCapable } = args;
  const candidateEngines = entry.candidates.map(engineOfAgentKind);
  const overrideUsable = engineOverride !== undefined && candidateEngines.includes(engineOverride);
  const pinned =
    args.pinnedEngine !== undefined &&
    candidateEngines.includes(args.pinnedEngine) &&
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
  const rememberedEffort = memoryEffort?.(agent);
  const effort = pickEffort(capability, rememberedEffort);
  const fastCapable =
    capability?.supportsFastMode === true && (agentFastModeCapable?.(agent) ?? true);
  const requestedFast = memoryFast?.(agent) ?? false;
  const fast = fastCapable && (requestedFast !== 'ultrafast' || capability?.supportsUltrafastMode) ? requestedFast : false;
  const customized =
    (overrideUsable && engineOverride !== baseline) ||
    (effort !== null && capability?.defaultEffort != null && effort !== capability.defaultEffort) ||
    !!fast;
  return {
    engine,
    agent,
    efforts: capability?.efforts ?? [],
    effort,
    ...(rememberedEffort && effort === rememberedEffort ? { rememberedEffort } : {}),
    fast,
    fastCapable,
    customized,
    capability,
    wireModelId: capability?.wireModelId ?? null,
    ...(entry.enginePreferenceId ? { storedModelId: entry.enginePreferenceId } : {}),
  };
}

export function resolveFavoriteRowConfig(args: {
  entry: UnifiedModelEntry;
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
    customized: false,
    capability,
    wireModelId: capability?.wireModelId ?? null,
    ...(entry.enginePreferenceId ? { storedModelId: entry.enginePreferenceId } : {}),
  };
}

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

export type UnifiedRailItem =
  | { kind: 'recent' }
  | { kind: 'favorites' }
  | { kind: 'engine'; agent: AgentKind }
  | { kind: 'all' }
  | { kind: 'model-groups'; deviceId?: string }
  | { kind: 'plugin-engine'; providerId: string; deviceId?: string }
  | { kind: 'provider'; providerId: string }
  | { kind: 'remote-provider'; deviceId: string; providerId: string };

export type UnifiedRailFilter = UnifiedRailItem
  | { kind: 'recommended'; agent: AgentKind; providerId: string | null; modelId: string };

export interface PluginEngineRailTab {
  providerId: string;
  deviceId?: string;
  name: string;
  iconDataUrl?: string;
  key?: string;
  reportsUsage?: boolean;
  accountPool?: boolean;
}

export function railItemDeviceId(item: UnifiedRailItem): string | null {
  if (item.kind === 'remote-provider') return item.deviceId;
  return item.kind === 'plugin-engine' || item.kind === 'model-groups' ? (item.deviceId ?? null) : null;
}

export interface DeviceModelGroupsRailTab {
  deviceId: string;
  name: string;
}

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

export function remoteAgentProviders(providers: readonly ProviderView[]): ProviderView[] {
  return providers.filter((provider) => provider.remoteInvocationEnabled === true).map(remoteInvocationModels);
}

export function railProviderFilterId(item: UnifiedRailItem): string | null {
  return item.kind === 'provider' || item.kind === 'remote-provider' ? item.providerId : null;
}

export function railItemKey(item: UnifiedRailFilter): string {
  if (item.kind === 'provider') return `provider:${item.providerId}`;
  if (item.kind === 'remote-provider') return `remote:${item.deviceId}:${item.providerId}`;
  if (item.kind === 'engine') return `engine:${item.agent}`;
  if (item.kind === 'plugin-engine') {
    return item.deviceId ? `plugin-engine:${item.deviceId}:${item.providerId}` : `plugin-engine:${item.providerId}`;
  }
  if (item.kind === 'model-groups' && item.deviceId) return `model-groups:${item.deviceId}`;
  return item.kind;
}

export function buildUnifiedRail(
  entries: readonly Pick<ModelDisplayEntry, 'providerId'>[],
  sessionAgent?: AgentKind,
  providerOrder?: readonly string[],
): UnifiedRailItem[] {
  const items: UnifiedRailItem[] = [];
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
  for (const providerId of ordered.filter((id) => !isSourceRouteProviderId(id))) {
    items.push({ kind: 'provider', providerId });
  }
  return items;
}

export interface BuiltInUnifiedListRow {
  boundPluginOnly?: never;
  anchor: UnifiedAnchor;
  entry: UnifiedModelEntry;
  favorite?: ModelFavoriteItem;
  recent?: RecentModelItem;
  agentDeviceId?: string;
  unavailable?: true;
  pluginEngine?: ResolvedPluginEngineFavorite;
}

export type ModelDisplayEntry = Pick<UnifiedModelEntry,
  'providerId' | 'modelId' | 'displayName' | 'description' | 'group' | 'sortOrder' | 'icon' | 'availability' | 'upstreamAccess' | 'upstreamGuide' | 'capabilities'>;

export type BoundPluginDisplayEntry = ModelDisplayEntry & { recommended?: never };

export type UnifiedListRow = BuiltInUnifiedListRow | (
  Omit<BuiltInUnifiedListRow, 'entry' | 'boundPluginOnly' | 'favorite' | 'recent' | 'agentDeviceId' | 'pluginEngine'> & {
    entry: BoundPluginDisplayEntry;
    boundPluginOnly: true;
    favorite?: ModelFavoriteItem;
    recent?: never;
    agentDeviceId?: never;
    pluginEngine?: never;
  }
);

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

export interface ForeignFavoriteRow {
  entry: UnifiedModelEntry;
  favorite: ModelFavoriteItem;
  agentDeviceId: string;
  unavailable?: true;
}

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
  group?: { type: 'provider'; providerId: string };
  hidden?: true;
  rows: UnifiedListRow[];
}

function matchesQuery(entry: ModelDisplayEntry, q: string): boolean {
  if (!q) return true;
  return (
    entry.displayName.toLowerCase().includes(q) ||
    entry.modelId.toLowerCase().includes(q) ||
    (entry.description?.toLowerCase().includes(q) ?? false)
  );
}

export const UNIFIED_RECENT_MODELS_LIMIT = 5;

type EnginePreferenceResolver = (
  entry: UnifiedModelEntry,
  favorite?: ModelConfigCopy,
) => UnifiedEngine;

function prefersEngineRail(
  entry: UnifiedModelEntry,
  railAgent: AgentKind,
  effectiveEngineOf?: EnginePreferenceResolver,
): boolean {
  if (effectiveEngineOf) return effectiveEngineOf(entry) === engineOfAgentKind(railAgent);
  return entry.nativeAgent === null || entry.nativeAgent === railAgent;
}

function clusterByProvider<T extends ModelDisplayEntry>(
  entries: readonly T[],
  providerOrder?: readonly string[],
): { providerId: string; items: T[] }[] {
  const clusterOrder: string[] = [];
  const clusters = new Map<string, T[]>();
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
  const ordered = [...byOrder.filter(isSourceRouteProviderId), ...byOrder.filter((id) => !isSourceRouteProviderId(id))];
  return ordered.map((providerId) => {
    const cluster = clusters.get(providerId)!;
    if (isSourceRouteProviderId(providerId)) {
      return {
        providerId,
        items: [...cluster].sort(
          (a, b) =>
            (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY),
        ),
      };
    }
    const items = cluster.map((item) => ({
      item,
      id: item.modelId,
      name: item.displayName,
      sortOrder: item.sortOrder,
    }));
    return {
      providerId,
      items: sortModelsForManagement(items).map(({ item }) => item),
    };
  });
}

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

export function buildUnifiedListSections(args: {
  entries: readonly UnifiedModelEntry[];
  favorites: readonly ModelFavoriteItem[];
  recentModels?: readonly RecentModelItem[] | undefined;
  query: string;
  matchesQuery?: (entry: ModelDisplayEntry, query: string) => boolean;
  boundPluginEntries?: readonly BoundPluginDisplayEntry[];
  rail: UnifiedRailFilter;
  effectiveEngineOf?: (entry: UnifiedModelEntry, favorite?: ModelConfigCopy) => UnifiedEngine;
  providerOrder?: readonly string[];
  resolveForeignFavorite?: (item: ModelFavoriteItem) => ForeignFavoriteRow | null;
  resolveBoundPluginFavorite?: (item: ModelFavoriteItem) => BoundPluginDisplayEntry | null;
  resolvePluginEngineFavorite?: (item: ModelFavoriteItem) => ResolvedPluginEngineFavorite | null;
  matchesPluginEngineFavorite?: (resolved: ResolvedPluginEngineFavorite, query: string) => boolean;
  listHiddenProviderIds?: ReadonlySet<string>;
  resolveEntries?: readonly UnifiedModelEntry[];
  resolveStoredProviderAlias?: (
    providerId: string,
    modelId: string,
  ) => { providerId: string; modelId: string } | null;
}): UnifiedListSection[] {
  const { entries, favorites, effectiveEngineOf } = args;
  const q = args.query.trim().toLowerCase();
  const rail: UnifiedRailFilter = q ? { kind: 'all' } : args.rail;
  const matches = args.matchesQuery ?? matchesQuery;

  if (rail.kind === 'recommended') {
    const visible = entries.filter((entry) => !args.listHiddenProviderIds?.has(entry.providerId));
    const current = visible.find((entry) =>
      entryMatchesModelId(entry, rail.modelId) &&
      (rail.providerId === null || entry.providerId === rail.providerId));
    const engine = engineOfAgentKind(rail.agent);
    const recommended = clusterByProvider(visible, args.providerOrder)
      .flatMap((cluster) => cluster.items)
      .filter((entry) => entry !== current && entry.availability !== 'requires_payment' &&
        (effectiveEngineOf?.(entry) ?? resolveUnifiedRowConfig({ entry }).engine) === engine);
    if (current) recommended.unshift(current);
    if (!recommended.length) return [];
    return [{
      key: 'recommended',
      kind: 'recommended',
      rows: recommended.map((entry) => ({
        anchor: { kind: 'model', providerId: entry.providerId, modelId: entry.modelId },
        entry,
      })),
    }];
  }

  const resolvePool = args.resolveEntries ?? entries;
  const resolveStoredEntry = (providerId: string, modelId: string) => {
    const alias = args.resolveStoredProviderAlias?.(providerId, modelId);
    const aliased = alias ? resolveStoredModelEntry(resolvePool, alias.providerId, alias.modelId) : null;
    return aliased ?? resolveStoredModelEntry(resolvePool, providerId, modelId);
  };

  const sections: UnifiedListSection[] = [];

  const favRows: UnifiedListRow[] = [];
  for (const item of favorites) {
    const boundFavorite = args.resolveBoundPluginFavorite?.(item);
    if (boundFavorite) {
      if ((rail.kind !== 'all' && rail.kind !== 'favorites') || !matches(boundFavorite, q)) continue;
      favRows.push({
        anchor: { kind: 'fav', uid: item.uid, providerId: item.providerId, modelId: item.modelId },
        entry: boundFavorite,
        favorite: item,
        boundPluginOnly: true,
      });
      continue;
    }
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
    const entry = resolveStoredEntry(item.providerId, item.modelId);
    if (!entry) continue;
    const railProviderId = railProviderFilterId(rail);
    if (railProviderId !== null && entry.providerId !== railProviderId) continue;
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
  if (rail.kind === 'favorites' || rail.kind === 'plugin-engine') {
    if (favRows.length > 0) {
      sections.push({ key: 'favorites', kind: 'favorites', rows: favRows });
    }
    return sections;
  }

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

  if (favRows.length > 0) {
    sections.push({ key: 'favorites', kind: 'favorites', rows: favRows });
  }

  const groupProviderId = railProviderFilterId(rail);
  const visible = entries.filter(
    (entry) =>
      matches(entry, q) &&
      !args.listHiddenProviderIds?.has(entry.providerId) &&
      (groupProviderId === null || entry.providerId === groupProviderId) &&
      (rail.kind !== 'engine' || entry.candidates.includes(rail.agent)),
  );
  const boundEntries = (rail.kind === 'all' || rail.kind === 'provider')
    ? (args.boundPluginEntries ?? []).filter(entry => matches(entry, q) &&
      !args.listHiddenProviderIds?.has(entry.providerId) &&
      (groupProviderId === null || entry.providerId === groupProviderId))
    : [];
  const arranged = rail.kind === 'engine'
    ? arrangeEngineRailClusters(clusterByProvider(visible, args.providerOrder), rail.agent, effectiveEngineOf)
    : clusterByProvider<UnifiedModelEntry | BoundPluginDisplayEntry>([...visible, ...boundEntries], args.providerOrder);
  for (const cluster of arranged) {
    sections.push({
      key: `group:provider:${cluster.providerId}`,
      kind: 'group',
      group: { type: 'provider' as const, providerId: cluster.providerId },
      rows: cluster.items.map((entry): UnifiedListRow => {
        const anchor = { kind: 'model' as const, providerId: entry.providerId, modelId: entry.modelId };
        return entry.recommended === undefined
          ? { anchor, entry, boundPluginOnly: true }
          : { anchor, entry };
      }),
    });
  }
  return sections;
}

export interface SelectedRowAlignment {
  scrollTop: number;
  oversized: boolean;
}

export function computeSelectedRowScrollTop(args: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  headerInset: number;
  rowTop: number;
  rowBottom: number;
}): SelectedRowAlignment {
  const maxScrollTop = Math.max(0, args.scrollHeight - args.clientHeight);
  const clamp = (value: number): number => Math.round(Math.min(Math.max(0, value), maxScrollTop));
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

export const UNIFIED_FLYOUT_GAP = 4;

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

  const panelMaxTop = panel.bottom - size.height;
  let top = Math.min(anchor.top - rowOffset, panelMaxTop);
  top = Math.max(top, Math.min(panel.top, panelMaxTop));
  const viewportMaxTop = Math.max(margin, viewport.height - size.height - margin);
  top = Math.min(Math.max(margin, top), viewportMaxTop);
  return { left, top, side };
}

export function priceTierOf(outputPerMtok: number, currency: string): 1 | 2 | 3 {
  const usd = currency === 'CNY' ? outputPerMtok / 7 : outputPerMtok;
  if (usd <= 3) return 1;
  if (usd <= 15) return 2;
  return 3;
}

export function enginePreferenceModelIds(entry: UnifiedModelEntry): string[] {
  return entry.enginePreferenceId
    ? [...new Set([entry.enginePreferenceId, ...(entry.legacyEnginePreferenceId ? [entry.legacyEnginePreferenceId] : [])])]
    : [entry.modelId];
}
