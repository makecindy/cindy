import {
  codexSourceQuota,
  accountQuotaExhaustedResetMs,
  quotaResetText,
  quotaWindowsExhaustedResetMs,
  quotaWindowsExhaustedState,
  type RouteTraces,
  type SourceAvailabilityContext,
} from './sourceAvailability';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Monitor, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isAntigravityEngine, isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  GENERIC_BUCKET_KEYS,
  isCodexBucketStale,
  matchCodexBucketEntryForModel,
  type BucketSnapshotLike,
} from '@cindy/maker-shared/codex-usage-buckets';
import { earliestExpiringPerAccount, labelHasModelScope, windowsRemainingPercent, type PluginWindowMatchOptions } from '@cindy/maker-shared/mixed-balance';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isOpenAiSubscriptionProvider } from '@cindy/model-providers';
import { isGeminiModel, recognizedModelFamily } from '@cindy/model-providers/model-identity';
import {
  computeWeightedQuotaPool,
  extractAccountQuotaState,
  isShortQuotaWindow,
  isSinglePluginQuotaPool,
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  quotaWindowGroupKey,
  type QuotaPoolMemberInput,
  type QuotaPoolWindow,
  type WeightedQuotaMemberResult,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { capacityGroupPoolKey, capacityIsOnePool, capacityIsPerQuotaGroup, capacityPlanLabel } from '@cindy/maker-shared/subscription-capacity';
import { verifiedCodexQuota, verifiedQuotaMember } from './verifiedCodexQuota';
import { verifiedPluginQuota } from './verifiedPluginQuota';
import { isOpenAiQuotaShare } from '../../../shared/providerShareInsights';
import { isSameAccountRemoteOpenAiSubscription } from '../../../shared/providerQuotaSource';
import { creditsBackupOf, mergeCreditsBackups, singleRemoteCreditsAccount, type CreditsBackup } from './creditsBackup';

import { agentOptionOf } from '@/components/new-chat/agentOptions';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import type { ProviderOpener } from '@/components/settings/ProviderLink';
import type { UsageCardAccount, UsageCardExpiring } from '@/components/status/usageCardModel';
import { useModelGroupCandidateNames } from '@/features/model-groups/modelGroupsClient';
import {
  accountLeftPercent,
  accountResetSoon,
  accountUsageCard,
  remoteAccountPoolKey,
  shareAccountQuotaWindows,
  shareAccountUsageCard,
  useRemoteProviderAccountPools,
  useShareQuotaAccounts,
  type RemoteAccountPoolTarget,
  type ShareQuotaView,
} from '@/features/model-groups/providerAccountPools';
import {
  useModelGroupsTarget,
  useRouteAccountPools,
  useRouteDevices,
  useRouteDevicesProviders,
  useRoutePluginEngines,
  useRouteProviderGroupsState,
  useRouteProviders,
} from '@/features/model-groups/modelGroupsTarget';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';
import { createLogger } from '@/lib/logger';
import { averageRemainingPercent } from '@/lib/quotaHeadline';
import {
  clampPluginQuotaPercent,
  effectivePluginWindowMinutes,
  parsePluginQuotaWindowLabel,
  PLUGIN_WEEKLY_WINDOW_MINUTES,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';

import type { ModelGroupDecision } from '../../../shared/modelGroupDecisions';
import {
  isMergedRouteSource,
  modelGroupCandidateKey,
  modelGroupSourceKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSource,
  type ModelGroupSourceRoute,
  type ModelGroupTraceEntry,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups';
import {
  providerGroupPhysicalDeviceKey,
  withLocalProviderGroupAccounts,
  type ProviderGroupConfig,
  type ProviderGroupMember,
} from '../../../shared/providerGroup';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { isPayAsYouGoProvider } from '../../../shared/providerQuotaSource';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import { remoteProviderGroupOf } from '../../../shared/remoteProviderGroups';
import { isSubscriptionProvider, isUnusedDefaultAccount, type SubscriptionAccountView, type SubscriptionPoolView } from '../../../shared/subscriptionAccounts';

const log = createLogger('relationGraph');
const CODEX_SEPARATE_BUCKET_MODEL_RE = /(?:^|[-/\s_])codex[-\s_]?spark(?:$|[-/\s_])/i;
const GENERIC_CODEX_BUCKET_LABELS = new Set(['codex', 'openai', 'chatgpt']);

export type CandidateRef = Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId' | 'merged'>;
export type CandidateNames = ReturnType<typeof useModelGroupCandidateNames>;

export function decisionCandidate(item: ModelGroupDecision): CandidateRef | null {
  return item.outcome === 'routed' && item.agentKind && item.providerId && item.model
    ? {
        agentKind: item.agentKind,
        providerId: item.providerId,
        model: item.model,
        ...(item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}),
        ...(item.accountId ? { accountId: item.accountId } : {}),
      }
    : null;
}

export type NodeKind = 'route' | 'source' | 'via' | 'account';
export interface MapNode {
  id: string;
  kind: NodeKind;
  name: string;
  open?: () => void;
  openLabel?: string;
  candidate?: CandidateRef;
  merged?: NonNullable<CandidateRef['merged']>;
  referenceModelName?: string;
  accountAliasKey?: string;
  verifiedAccountKey?: string;
  left?: number | null;
  quotaParts?: ReadonlyMap<string, number>;
  poolMembers?: readonly QuotaPoolMemberInput[];
  poolSummary?: WeightedQuotaPoolResult | null;
  payg?: boolean;
  detail?: string;
  provider?: boolean;
  quotaModels?: { id: string; displayName: string }[];
  geminiScope?: boolean;
  scopedLeft?: Record<string, number>;
  scopedExhausted?: Record<string, boolean>;
  icon?: ReactNode;
  usageCard?: UsageCardAccount | null;
  resetSoon?: ResetSoonAccount[];
  scopedResetSoon?: ResetSoonAccount[];
  sameAs?: string;
  credits?: CreditsBackup | null;
  remoteCredits?: CreditsBackup | null;
  subscriptionQuota?: ReturnType<typeof codexSourceQuota>;
}
export type ResetSoonAccount = UsageCardExpiring;
export interface StandaloneProvider {
  providerId: string;
  name: string;
  agentDeviceId?: string;
  location?: string;
  iconDataUrl?: string;
  pickedAccounts?: ReadonlyMap<string, boolean>;
}
export interface ProviderRouteView { route: ModelGroupSourceRoute; children: ModelGroupRoute[] }

export function visibleProviderRoutes(config: ModelGroupsConfig): ProviderRouteView[] {
  return (config.sourceRoutes ?? []).filter((route) => !route.hidden)
    .map((route) => ({ route, children: config.routes.filter((child) => child.parent?.id === route.id) }))
    .filter((item) => item.children.length > 0);
}

export const memberKey = (item: { agentDeviceId?: string; providerId: string; accountId?: string }) => modelGroupSourceKey(item);
export const mapMemberKey = (item: { agentDeviceId?: string; providerId: string; accountId?: string }, accounts?: ReadonlyMap<string, boolean>) => {
  if (!item.accountId || item.agentDeviceId) return memberKey(item);
  const base = memberKey({ providerId: item.providerId });
  return accounts ? `${base}\u0001${[...accounts].sort(([a], [b]) => a.localeCompare(b)).map(([id, off]) => `${id}:${off ? 1 : 0}`).join('\u0001')}` : base;
};

function isGoogleGeminiModel(model: { id?: string | null; displayName?: string | null }): boolean {
  return isGeminiModel(model);
}

function geminiModelsFromWindows(
  windows: readonly { label?: string | null; models?: readonly string[] }[] | null | undefined,
): { id: string; displayName: string }[] {
  const seen = new Set<string>();
  const models: { id: string; displayName: string }[] = [];
  for (const window of windows ?? []) {
    if (!Array.isArray(window.models)) continue;
    const geminiGroup = /\bgemini\b/i.test(parsePluginQuotaWindowLabel(window.label ?? '').groupName ?? '');
    for (const rawId of window.models) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      if (!geminiGroup && !isGoogleGeminiModel({ id })) continue;
      seen.add(id);
      models.push({ id, displayName: id });
    }
  }
  return models.length > 0 ? models : [{ id: 'gemini', displayName: 'Gemini' }];
}

function isGeminiProviderRoute(
  route: ModelGroupSourceRoute,
  isAntigravity: (source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId'>) => boolean,
): boolean {
  if (route.id === 'auto:antigravity') return true;
  const merged = route.sources.filter((source) => !source.off && !source.sameModelsOnly);
  return merged.length > 0 && merged.some(isAntigravity) && merged.every((source) => isAntigravity(source) || source.providerId === 'google');
}

export function quotaProbes(userRoutes: readonly ModelGroupRoute[], providerRoutes: readonly ProviderRouteView[]): ModelGroupRoute[] {
  const probes = [...userRoutes];
  for (const { route, children } of providerRoutes) {
    const geminiRoute = isGeminiProviderRoute(route, (source) => isAntigravityProviderId(source.providerId));
    const ordered = geminiRoute
      ? [
          ...children.filter((child) => child.candidates.some((candidate) => isGoogleGeminiModel({ id: candidate.model, displayName: child.name }))),
          ...children.filter((child) => !child.candidates.some((candidate) => isGoogleGeminiModel({ id: candidate.model, displayName: child.name }))),
        ]
      : children;
    const covered = new Set<string>();
    for (const child of ordered) {
      const fresh = child.candidates.filter((candidate) => !covered.has(memberKey(candidate)));
      if (fresh.length === 0) continue;
      for (const candidate of child.candidates) covered.add(memberKey(candidate));
      probes.push(child);
    }
  }
  return probes;
}
export interface MapEdge {
  from: string;
  to: string;
  off?: boolean;
  unavailable?: string;
  back?: boolean;
  creditsManagedByPool?: true;
  displayOnly?: 'remoteGroup' | 'localAccount';
  scopedMembers?: readonly string[];
  scopedMemberAccounts?: Readonly<Record<string, readonly string[]>>;
}

export const nodeId = (kind: NodeKind, key: string) => `${kind}:${key}`;

export function mapEdgeKey(edge: Pick<MapEdge, 'from' | 'to'>): string {
  return `${edge.from}>${edge.to}`;
}

interface EdgeScope {
  key: string;
  ownerId: string;
  members: ReadonlySet<string>;
  memberAccounts?: Readonly<Record<string, ReadonlySet<string>>>;
}

function scopeFromEdge(edge: MapEdge): EdgeScope | null {
  if (!edge.back || !edge.scopedMembers) return null;
  const memberAccounts = edge.scopedMemberAccounts
    ? Object.fromEntries(Object.entries(edge.scopedMemberAccounts).map(([memberId, ids]) => [memberId, new Set(ids)]))
    : undefined;
  return {
    key: mapEdgeKey(edge),
    ownerId: edge.to,
    members: new Set(edge.scopedMembers),
    ...(memberAccounts ? { memberAccounts } : {}),
  };
}

function forwardAllowed(edge: MapEdge, scope: EdgeScope | null): boolean {
  if (!scope) return true;
  if (edge.from === scope.ownerId) return scope.members.has(edge.to);
  const allowedAccounts = scope.memberAccounts?.[edge.from];
  if (allowedAccounts) return allowedAccounts.has(edge.to);
  return true;
}

function indexEdges(edges: readonly MapEdge[], side: 'from' | 'to'): ReadonlyMap<string, readonly MapEdge[]> {
  const index = new Map<string, MapEdge[]>();
  for (const edge of edges) {
    const key = edge[side];
    const group = index.get(key);
    if (group) group.push(edge);
    else index.set(key, [edge]);
  }
  return index;
}

export function createRelationGraphTraversal(edges: readonly MapEdge[], nodes: ReadonlyMap<string, MapNode>) {
  const outgoing = indexEdges(edges, 'from');
  const incoming = indexEdges(edges, 'to');
  return {
    related: (id: string) => relatedGraph(id, outgoing, incoming),
    accountBalance: (id: string) => scopedAccountBalance(id, outgoing, nodes),
    accountLeft: (id: string) => new Map(
      [...scopedAccountBalance(id, outgoing, nodes)].map(([account, balance]) => [account, balance.left]),
    ),
  };
}

function relatedGraph(
  id: string,
  outgoing: ReadonlyMap<string, readonly MapEdge[]>,
  incoming: ReadonlyMap<string, readonly MapEdge[]>,
): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set([id]);
  const activeEdges = new Set<string>();

  const fwdQueue: Array<{ at: string; scope: EdgeScope | null }> = [{ at: id, scope: null }];
  const fwdSeen = new Set<string>([`${id}\u0000`]);
  while (fwdQueue.length > 0) {
    const { at, scope } = fwdQueue.shift()!;
    for (const edge of outgoing.get(at) ?? []) {
      if (!forwardAllowed(edge, scope)) continue;
      const nextScope = scopeFromEdge(edge) ?? scope;
      const stateKey = `${edge.to}\u0000${nextScope?.key ?? ''}`;
      activeEdges.add(mapEdgeKey(edge));
      nodes.add(edge.to);
      if (fwdSeen.has(stateKey)) continue;
      fwdSeen.add(stateKey);
      fwdQueue.push({ at: edge.to, scope: nextScope });
    }
  }

  const bwdQueue: Array<{ at: string; viaMember: string | null; viaAccount: string | null }> = [
    { at: id, viaMember: null, viaAccount: null },
  ];
  const bwdSeen = new Set<string>([`${id}\u0000\u0000`]);
  while (bwdQueue.length > 0) {
    const { at, viaMember, viaAccount } = bwdQueue.shift()!;
    for (const edge of incoming.get(at) ?? []) {
      if (edge.back && edge.scopedMembers && viaMember) {
        if (!edge.scopedMembers.includes(viaMember)) continue;
        const allowedAccounts = edge.scopedMemberAccounts?.[viaMember];
        if (viaAccount && allowedAccounts && !allowedAccounts.includes(viaAccount)) continue;
      }
      let nextViaMember = viaMember;
      let nextViaAccount = viaAccount;
      if (edge.back) {
        nextViaMember = null;
        nextViaAccount = null;
      } else if (at.startsWith('account:')) {
        nextViaAccount = at;
      } else if (at.startsWith('source:')) {
        nextViaMember = at;
      }
      const stateKey = `${edge.from}\u0000${nextViaMember ?? ''}\u0000${nextViaAccount ?? ''}`;
      activeEdges.add(mapEdgeKey(edge));
      nodes.add(edge.from);
      if (bwdSeen.has(stateKey)) continue;
      bwdSeen.add(stateKey);
      bwdQueue.push({ at: edge.from, viaMember: nextViaMember, viaAccount: nextViaAccount });
    }
  }

  return { nodes, edges: activeEdges };
}

function accountDisplayPercent(left: number, member?: WeightedQuotaMemberResult): number {
  const raw = member?.mainWindow?.remainingPercent;
  if (raw == null || raw <= 0 || raw >= 1 || (member?.shortWindow?.remainingPercent ?? 1) <= 0) return left;
  return member?.usableNowPercent === left ? raw : left;
}

function sourceDisplayPercent(node: MapNode): number | null {
  const left = node.subscriptionQuota?.left ?? node.left ?? null;
  const members = node.poolSummary?.members;
  return left != null && members?.length === 1 ? accountDisplayPercent(left, members[0]) : left;
}

type ScopedAccountBalance = { left: number | null; exhausted?: boolean };

function mergeScopedBalance(node: MapNode, id: string, left: number, exhausted?: boolean) {
  node.scopedLeft ??= {};
  const values = node.scopedLeft;
  const previous = values[id];
  if (previous !== undefined && previous < left) return;
  values[id] = left;
  if (exhausted !== undefined) {
    node.scopedExhausted ??= {};
    node.scopedExhausted[id] = exhausted || (previous === left && node.scopedExhausted[id] === true);
  } else if (node.scopedExhausted && previous !== left) {
    delete node.scopedExhausted[id];
  }
}

function scopedAccountBalance(
  id: string,
  next: ReadonlyMap<string, readonly MapEdge[]>,
  nodes: ReadonlyMap<string, MapNode>,
): Map<string, ScopedAccountBalance> {
  const active = new Map<string, { scopes: Set<string>; whole: boolean }>();
  const inactive: typeof active = new Map();
  const visited = new Set<string>();
  const walk = (at: string, leftScope: string | null, edgeScope: EdgeScope | null, isOff: boolean) => {
    const key = `${at}\u0000${leftScope ?? ''}\u0000${edgeScope?.key ?? ''}\u0000${isOff}`;
    if (visited.has(key)) return;
    visited.add(key);
    const node = nodes.get(at);
    const within = edgeScope && leftScope ? leftScope : (node?.scopedLeft ? at : leftScope);
    if (node?.kind === 'account') {
      const reached = isOff ? inactive : active;
      const entry = reached.get(at) ?? { scopes: new Set<string>(), whole: false };
      if (within) entry.scopes.add(within);
      else entry.whole = true;
      reached.set(at, entry);
      return;
    }
    for (const edge of next.get(at) ?? []) {
      if (!forwardAllowed(edge, edgeScope)) continue;
      walk(edge.to, within, scopeFromEdge(edge) ?? edgeScope, isOff || Boolean(edge.off));
    }
  };
  walk(id, null, null, false);
  const out = new Map<string, ScopedAccountBalance>();
  for (const [account, entry] of new Map([...inactive, ...active])) {
    if (entry.whole) continue;
    const scopes = [...entry.scopes].map(scope => nodes.get(scope));
    const balances = scopes.map(scope => scope?.scopedLeft?.[account]).filter((value): value is number => value != null && Number.isFinite(value));
    const left = balances.length ? Math.min(...balances) : null;
    const exhausted = scopes.filter(scope => (scope?.scopedLeft?.[account] ?? null) === left)
      .flatMap(scope => {
        const state = scope?.scopedExhausted?.[account];
        return state === undefined ? [] : [state];
      });
    out.set(account, { left, ...(exhausted.length ? { exhausted: exhausted.includes(true) } : {}) });
  }
  return out;
}

export function reachableCredits(edges: readonly MapEdge[], nodes: ReadonlyMap<string, MapNode>): (id: string) => CreditsBackup | null {
  const next = new Map<string, MapEdge[]>();
  for (const edge of edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge]);
  const cache = new Map<string, CreditsBackup | null>();
  return (id) => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    const found = new Map<string, CreditsBackup>();
    const visited = new Set<string>();
    const walk = (at: string, scope: EdgeScope | null) => {
      const key = `${at}\u0000${scope?.key ?? ''}`;
      if (visited.has(key)) return;
      visited.add(key);
      const own = nodes.get(at)?.credits;
      if (own) found.set(at, own);
      for (const edge of next.get(at) ?? []) {
        if (edge.displayOnly || edge.off || edge.unavailable || !forwardAllowed(edge, scope)) continue;
        walk(edge.to, scopeFromEdge(edge) ?? scope);
      }
    };
    walk(id, null);
    const merged = mergeCreditsBackups(found.values());
    cache.set(id, merged);
    return merged;
  };
}


export function leftOf(quota: ModelGroupTraceQuota | null | undefined, now: number): number | null {
  if (!quota || (quota.resetAtMs !== null && quota.resetAtMs <= now)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - quota.usedPercent)));
}

export interface LiveSourceQuota {
  quota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  names: ReadonlyMap<string, string>;
  traces: RouteTraces;
}

const EMPTY_LIVE_SOURCE_QUOTA: LiveSourceQuota = {
  quota: new Map(),
  names: new Map(),
  traces: new Map(),
};
const liveSourceQuotaCache = createOwnerScopedLruCache<string, LiveSourceQuota>(64);

export function useLiveSourceQuota(routes: readonly ModelGroupRoute[], refreshKey: unknown = null, passive = false, collectTraces = false): LiveSourceQuota {
  const routesKey = routes
    .map((route) => `${route.id}\u0001${route.candidates.map((candidate) => modelGroupCandidateKey(candidate)).join('\u0002')}`)
    .join('\u0003');
  const foreground = useLiveQuotaForeground(routesKey.length > 0);
  const target = useModelGroupsTarget();
  const targetResolve = target?.resolve;
  const cacheKey = routesKey.length > 0 && !targetResolve
    ? JSON.stringify([routesKey, passive, collectTraces])
    : null;
  const ownerForCache = getDataOwnerGeneration();
  const [liveState, setLiveState] = useState<{ cacheKey: string | null; value: LiveSourceQuota }>(() => ({
    cacheKey,
    value: (cacheKey ? liveSourceQuotaCache.get(cacheKey, ownerForCache) : undefined) ?? EMPTY_LIVE_SOURCE_QUOTA,
  }));
  const live = liveState.cacheKey === cacheKey
    ? liveState.value
    : ((cacheKey ? liveSourceQuotaCache.get(cacheKey, ownerForCache) : undefined) ?? EMPTY_LIVE_SOURCE_QUOTA);
  useEffect(() => {
    const owner = getDataOwnerGeneration();
    const setLive = (updater: (previous: LiveSourceQuota) => LiveSourceQuota) => {
      setLiveState((previous) => {
        const base = previous.cacheKey === cacheKey
          ? previous.value
          : ((cacheKey ? liveSourceQuotaCache.get(cacheKey, owner) : undefined) ?? EMPTY_LIVE_SOURCE_QUOTA);
        const next = updater(base);
        if (cacheKey && isDataOwnerGenerationCurrent(owner)) {
          liveSourceQuotaCache.set(cacheKey, next, owner);
        }
        return { cacheKey, value: next };
      });
    };
    let cancelled = false;
    const ids = routesKey ? routesKey.split('\u0003').map((entry) => entry.split('\u0001')[0]) : [];
    let settled = false;
    const api = targetResolve ? { resolve: targetResolve } : window.electronAPI?.modelGroups;
    if (!api?.resolve || ids.length === 0 || !foreground) return undefined;
    const invalidated = new Set<string>();
    const deviceKeys = new Map<string, Set<string>>();
    const deviceRoutes = new Map<string, Set<string>>();
    for (const route of routes) {
      for (const candidate of route.candidates) {
        if (!candidate.agentDeviceId) continue;
        const routes = deviceRoutes.get(candidate.agentDeviceId) ?? new Set<string>();
        routes.add(route.id);
        deviceRoutes.set(candidate.agentDeviceId, routes);
      }
    }
    const revisions = new Map<string, number>();
    const offPresence = window.electronAPI?.deviceLink?.onPresenceChanged?.(({ deviceId, online }) => {
      const affected = deviceRoutes.get(deviceId);
      if (!affected || cancelled) return;
      if (online) {
        if (invalidated.delete(deviceId) && !passive) void read(false, deviceId, [...affected]);
        return;
      }
      invalidated.add(deviceId);
      revisions.set(deviceId, (revisions.get(deviceId) ?? 0) + 1);
      const keys = deviceKeys.get(deviceId);
      if (!keys?.size) return;
      setLive((previous) => {
        const quota = new Map(previous.quota);
        for (const key of keys) quota.delete(key);
        return { ...previous, quota, traces: new Map([...previous.traces].map(([id, entries]) => [id, entries.filter(entry => entry.agentDeviceId !== deviceId)])) };
      });
    });
    const read = (cachedQuota: boolean, device?: string, routeIds = ids) => {
      const started = new Map(revisions);
      return Promise.all(routeIds.map((id) => Promise.resolve()
      .then(() => api.resolve({ selection: { type: 'route', id }, dryRun: true, ...(cachedQuota ? { cachedQuota: true } : {}), ...(passive ? { passiveQuota: true } : {}) }))
      .catch((error: unknown) => { log.warn('model group source quota unavailable', error); return null; })))
      .then((results) => {
        if (cancelled || (cachedQuota && settled)) return;
        if (!cachedQuota) settled = true;
        const nextQuota = new Map<string, ModelGroupTraceQuota | null>();
        const nextNames = new Map<string, string>();
        const nextTraces = new Map<string, ModelGroupTraceEntry[]>();
        for (const [index, result] of results.entries()) {
          const entries: ModelGroupTraceEntry[] = [];
          const record = collectTraces && !(result?.outcome === 'routed' && result.exceptions?.some(exception => exception.viaRouteName));
          if (collectTraces) nextTraces.set(routeIds[index]!, entries);
          for (const entry of result?.trace ?? []) {
            const key = modelGroupCandidateKey(entry);
            if (entry.agentDeviceId) {
              if ((device && device !== entry.agentDeviceId) || invalidated.has(entry.agentDeviceId) ||
                started.get(entry.agentDeviceId) !== revisions.get(entry.agentDeviceId)) continue;
              const keys = deviceKeys.get(entry.agentDeviceId) ?? new Set<string>();
              keys.add(key);
              deviceKeys.set(entry.agentDeviceId, keys);
            } else if (device) continue;
            if (record) entries.push(entry);
            const ownRemoteCodex = entry.agentKind === 'codex' && entry.agentDeviceId && !isProviderShareAgentDeviceId(entry.agentDeviceId);
            if ((!ownRemoteCodex || (!cachedQuota && entry.why !== 'unavailable')) && !nextQuota.get(key)) {
              nextQuota.set(key, entry.quota ?? null);
            }
            if (entry.sourceName && !nextNames.has(memberKey(entry))) {
              nextNames.set(memberKey(entry), entry.sourceName);
            }
          }
        }
        setLive((previous) => {
          const traces = device ? new Map(previous.traces) : new Map(nextTraces);
          for (const [id, entries] of nextTraces) {
            const kept = previous.traces.get(id)?.filter(entry => device
              ? entry.agentDeviceId !== device
              : entry.agentDeviceId && !invalidated.has(entry.agentDeviceId) && started.get(entry.agentDeviceId) !== revisions.get(entry.agentDeviceId));
            if (device || kept?.length) traces.set(id, [...(kept ?? []), ...entries]);
          }
          const mergedNames = new Map(previous.names);
          for (const [key, value] of nextNames) mergedNames.set(key, value);
          if (device) {
            if (started.get(device) !== revisions.get(device) || invalidated.has(device)) return previous;
            const quota = new Map(previous.quota);
            for (const key of deviceKeys.get(device) ?? []) quota.delete(key);
            for (const [key, value] of nextQuota) quota.set(key, value);
            return { quota, traces, names: mergedNames };
          }
          for (const changedDevice of revisions.keys()) {
            if (!invalidated.has(changedDevice) && started.get(changedDevice) !== revisions.get(changedDevice)) {
              for (const key of deviceKeys.get(changedDevice) ?? []) {
                if (previous.quota.has(key)) nextQuota.set(key, previous.quota.get(key) ?? null);
              }
            }
          }
          return { quota: nextQuota, traces, names: mergedNames };
        });
      });
    };
    void read(true);
    if (!passive) void read(false);
    return () => { cancelled = true; offPresence?.(); };
  }, [routesKey, refreshKey, foreground, passive, collectTraces, targetResolve, cacheKey]);
  return live;
}


export const SHARE_ACCOUNT_CELLS = 12;

export function withEngineWhenAmbiguous(
  nodes: MapNode[],
  harnessNameOf?: (candidate: CandidateRef) => string | undefined,
): MapNode[] {
  const keyOf = (node: MapNode) => `${node.name}\u0000${node.detail ?? ''}`;
  const seen = new Map<string, number>();
  for (const node of nodes) seen.set(keyOf(node), (seen.get(keyOf(node)) ?? 0) + 1);
  return nodes.map((node) => (node.candidate && !node.provider && (seen.get(keyOf(node)) ?? 0) > 1
    ? {
        ...node,
        name: `${node.name} · ${
          node.candidate.agentKind === 'acp'
            ? (harnessNameOf?.(node.candidate) ?? node.candidate.providerId)
            : agentOptionOf(node.candidate.agentKind).label
        }`,
      }
    : node));
}


type RemoteGroupQuotaMember = { deviceId: string | null; providerId: string };
type RemoteGroupQuotaMembers = ReadonlyMap<string, readonly RemoteGroupQuotaMember[]>;

function isRemoteGroupComputer(deviceId: string | null | undefined, selfDeviceId: string | null): deviceId is string {
  return !!deviceId && deviceId !== selfDeviceId && !isProviderShareAgentDeviceId(deviceId) && !isSharedTaskPeer(deviceId);
}

export interface RelationGraphInput {
  userRoutes: readonly ModelGroupRoute[];
  providerRoutes: readonly ProviderRouteView[];
  standalone: readonly StandaloneProvider[];
  pools: ReadonlyMap<string, SubscriptionPoolView>;
  remotePools: ReadonlyMap<string, SubscriptionPoolView>;
  remoteGroupQuotaMembers?: RemoteGroupQuotaMembers;
  shareQuota: ReadonlyMap<string, ShareQuotaView>;
  providerGroups: Readonly<Record<string, ProviderGroupConfig>>;
  providerName(id: string): string | null;
  providerIcon(id: string, iconDataUrl?: string): ReactNode;
  payAsYouGo(id: string, agent: Exclude<ModelGroupCandidate['agentKind'], 'acp'>): boolean;
  decisions: readonly ModelGroupDecision[];
  liveQuota: ReadonlyMap<string, ModelGroupTraceQuota | null>;
  liveNames: ReadonlyMap<string, string>;
  onOpenRoute(id: string): void;
  onOpenSourceRoute?(id: string): void;
  providerOpener: ProviderOpener | null;
  namesOf: CandidateNames;
  t: TFunction;
  locale: string | undefined;
  availability?: {
    candidate(route: ModelGroupRoute, candidate: ModelGroupCandidate, context: SourceAvailabilityContext): string | null | undefined;
    source(source: ModelGroupSource, context: SourceAvailabilityContext): string | null | undefined;
  };
  scopedModel?: PluginQuotaModelRef | null;
}

export interface RelationGraphGroup {
  key: string;
  title: string;
  routes: MapNode[];
  sources: MapNode[];
}
export interface RelationGraphResult {
  groups: RelationGraphGroup[];
  accounts: MapNode[];
  edges: MapEdge[];
  nowMs: number;
  nextQuotaResetAtMs: number | null;
}

export function buildRelationGraph(input: RelationGraphInput): RelationGraphResult {
    const {
      userRoutes, providerRoutes, standalone, shareQuota, providerGroups, providerName, providerIcon, payAsYouGo,
      liveQuota, liveNames, namesOf, onOpenRoute, onOpenSourceRoute, providerOpener, t, locale, scopedModel = null,
    } = input;
    const now = Date.now();
    const accountPools = [...input.pools.values(), ...input.remotePools.values()];
    const resolveCodexQuota = verifiedCodexQuota(accountPools);
    const resolvePluginQuota = verifiedPluginQuota(accountPools);
    const resolveAccount = (account: SubscriptionAccountView) => resolvePluginQuota(resolveCodexQuota(account));
    const normalizePools = (source: ReadonlyMap<string, SubscriptionPoolView>) => new Map(
      Array.from(source, ([key, pool]) => [key, {
        ...pool, accounts: pool.accounts.map(resolveAccount),
      }] as const),
    );
    const pools = normalizePools(input.pools);
    const remotePools = normalizePools(input.remotePools);
    const sources = new Map<string, MapNode>();
    const list: MapEdge[] = [];
    const accounts = new Map<string, MapNode>();
    const openProvider = (source: { providerId: string; agentDeviceId?: string }, name: string): Pick<MapNode, 'open' | 'openLabel'> => {
      const open = providerOpener?.({ providerId: source.providerId, ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}) });
      return open ? { open, openLabel: t('modelGroups.overview.openProvider', { name }) } : {};
    };
    const openAccounts = (providerId: string, name: string) => openProvider({ providerId }, name);
    type Landing = { drawn: boolean; read: boolean };
    const resetSoonOf = (
      account: SubscriptionAccountView | undefined, name: string, model: PluginQuotaModelRef | null = scopedModel,
      options?: PluginWindowMatchOptions,
    ): Pick<MapNode, 'resetSoon'> => {
      const soon = account && !account.paused ? accountResetSoon(account, now, model, options) : null;
      return soon ? { resetSoon: [{ key: '', name, ...soon }] } : {};
    };
    const edgeResetAtMs = new Map<string, number>();
    let nextQuotaResetAtMs: number | null = null;
    const hiddenShareResetAtMs = new Map<string, number | null>();
    const trackQuotaReset = (resetAtMs: number | null) => {
      if (resetAtMs !== null && Number.isFinite(resetAtMs) && resetAtMs > now
        && (nextQuotaResetAtMs === null || resetAtMs < nextQuotaResetAtMs)) {
        nextQuotaResetAtMs = resetAtMs;
      }
    };
    const recordEdgeReset = (from: string, to: string, resetAtMs: number | null | undefined) => {
      if (resetAtMs == null || !Number.isFinite(resetAtMs) || resetAtMs <= now) return;
      const key = `${from}>${to}`;
      const existing = edgeResetAtMs.get(key);
      if (existing === undefined || resetAtMs < existing) edgeResetAtMs.set(key, resetAtMs);
      trackQuotaReset(resetAtMs);
    };
    type EdgeQuotaScope = {
      models?: readonly PluginQuotaModelRef[];
      geminiFallback?: boolean;
      geminiOnly?: boolean;
    };
    const nativeMemberModels = new Map<string, Set<string>>();
    const scopeForNode = (node?: MapNode): EdgeQuotaScope => {
      if (!node) return scopedModel ? { models: [scopedModel] } : {};
      const nativeModels = nativeMemberModels.get(node.id);
      if (nativeModels?.size) return { models: [...nativeModels].map((id) => ({ id })) };
      if (node.quotaModels?.length) {
        return { models: node.quotaModels, ...(node.geminiScope ? { geminiFallback: true } : {}) };
      }
      if (!node.provider && node.candidate && !scopedModel) {
        return { models: [{ id: node.candidate.model, displayName: namesOf(node.candidate).modelName }] };
      }
      if (scopedModel) return { models: [scopedModel] };
      return node.geminiScope ? { geminiFallback: true } : {};
    };
    const accountFamilyOf = (providerId: string, account: SubscriptionAccountView): string =>
      account.usage?.claude ? 'claude'
        : account.usage?.codex ? 'codex'
          : providerId;
    const isAntigravitySource = (source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId'>, fallbackName?: string | null): boolean => {
      if (isAntigravityProviderId(source.providerId, fallbackName ?? providerName(source.providerId) ?? undefined)) return true;
      const engine = namesOf({
        agentKind: 'acp',
        providerId: source.providerId,
        model: '',
        ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
      }).pluginEngine;
      return engine ? isAntigravityEngine(engine) : false;
    };
    const matchOptionsFor = (knownMultiPool: boolean): PluginWindowMatchOptions | undefined =>
      (knownMultiPool ? { strictModelMatch: true, knownMultiPool: true } : undefined);
    const accountEdgeUnavailable = (
      account: SubscriptionAccountView,
      providerId: string,
      providerLabel: string,
      agentDeviceId: string | undefined,
      scope: EdgeQuotaScope = {},
      allowRemoteCredits = false,
    ): { reason?: string; resetAtMs: number | null } => {
      if (account.apiKey) return { resetAtMs: null };
      if (account.status === 'signed-out') return { reason: t('modelGroups.settings.notConnected'), resetAtMs: null };
      const knownMultiPool = isAntigravitySource({ providerId, ...(agentDeviceId ? { agentDeviceId } : {}) }, providerLabel);
      const matchOptions = matchOptionsFor(knownMultiPool);
      const models = scope.geminiOnly
        ? geminiModelsFromWindows(account.usage?.plugin?.windows)
        : scope.models;
      if (scope.geminiOnly && (!models || models.length === 0)) return { resetAtMs: null };
      const fallbackModels = scope.geminiFallback ? geminiModelsFromWindows(account.usage?.plugin?.windows) : undefined;
      const resetAtMs = accountQuotaExhaustedResetMs(account, {
        nowMs: now,
        models,
        fallbackModels,
        matchOptions,
        allowLocalCredits: !agentDeviceId,
      });
      if (allowRemoteCredits) return { resetAtMs };
      return resetAtMs === null
        ? { resetAtMs: null }
        : { reason: quotaResetText(resetAtMs, t, now, locale), resetAtMs };
    };
    const accountNode = (key: string, make: () => Omit<MapNode, 'id' | 'kind'>): MapNode => {
      let node = accounts.get(key);
      if (!node) {
        const made = make();
        const id = nodeId('account', key);
        const poolMembers = made.poolMembers?.length === 1 ? [{ ...made.poolMembers[0]!, id }] : made.poolMembers;
        node = { id, kind: 'account', ...made, ...(poolMembers ? { poolMembers } : {}), icon: made.icon ?? <UserRound size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" /> };
        accounts.set(key, node);
      }
      return node;
    };
    const leaf = (from: string, key: string, make: () => Omit<MapNode, 'id' | 'kind'>, paused: boolean, unavailable?: string, creditsManagedByPool?: true): MapNode => {
      const node = accountNode(key, make);
      list.push({ from, to: node.id, off: paused, unavailable, ...(creditsManagedByPool ? { creditsManagedByPool } : {}) });
      return node;
    };
    const addAccounts = (from: string, providerId: string, providerName: string, only?: ReadonlyMap<string, boolean>, allOff = false, scope?: EdgeQuotaScope): Landing => {
      const pool = pools.get(providerId);
      if (!pool || (only ? !pool.accounts.some((account) => only.has(account.id)) : pool.accounts.length < 2)) return { drawn: false, read: false };
      let read = false;
      pool.accounts.forEach((account, index) => {
        if (only && !only.has(account.id)) return;
        const routeOff = allOff || only?.get(account.id) === true;
        const paused = routeOff || account.paused;
        const fromAvailability = !routeOff && input.availability
          ? input.availability.source({ providerId, accountId: account.id }, { resolveAccount, models: scope?.models })
            ?? (account.paused ? t('settings.remoteControl.v2.providers.status.paused') : undefined)
          : undefined;
        const quota = !paused ? accountEdgeUnavailable(account, providerId, providerName, undefined, scope) : { resetAtMs: null };
        const reason = fromAvailability ?? quota.reason;
        const node = leaf(from, `${providerId}\u0000${account.id}`, accountCell(providerId, providerName, account, index),
          paused, reason ?? undefined, !only ? true : undefined);
        if (!paused && quota.resetAtMs !== null) recordEdgeReset(from, node.id, quota.resetAtMs);
        if (node.left != null) read = true;
      });
      return { drawn: true, read };
    };
    const tightestModelOf = (
      providerId: string,
      account: SubscriptionAccountView,
      models: readonly PluginQuotaModelRef[],
      options?: { knownMultiPool?: boolean; geminiFallback?: boolean },
    ) => {
      const matchOptions = matchOptionsFor(Boolean(options?.knownMultiPool));
      const pickFrom = (list: readonly PluginQuotaModelRef[]) => {
        let tightest: { model: PluginQuotaModelRef; left: number; raw: number } | null = null;
        for (const model of list) {
          const left = accountLeftPercent(account, t, now, model, matchOptions);
          if (left === null || (tightest && left > tightest.left)) continue;
          const raw = list.length > 1 && left <= 1
            ? extractAccountQuotaState({ family: accountFamilyOf(providerId, account), usage: account.usage, model }, now)?.usableNowPercent ?? left
            : left;
          if (!tightest || left < tightest.left || raw < tightest.raw) tightest = { model, left, raw };
        }
        return tightest;
      };
      const hit = pickFrom(models);
      if (hit || !options?.geminiFallback) return hit;
      return pickFrom(geminiModelsFromWindows(account.usage?.plugin?.windows));
    };
    const poolMemberForAccount = (
      id: string,
      providerId: string,
      account: SubscriptionAccountView,
      label: string,
      model?: PluginQuotaModelRef | null,
      options?: PluginWindowMatchOptions,
    ): QuotaPoolMemberInput => ({
      id,
      dedupeKey: verifiedQuotaMember(account, model, now, options) ?? account.accountKey ?? null,
      name: label,
      family: accountFamilyOf(providerId, account),
      plan: capacityPlanLabel(accountFamilyOf(providerId, account), account),
      usage: account.usage ?? null,
      capacity: account.capacity ?? null,
      model: model ?? null,
      off: account.paused,
      payAsYouGo: Boolean(account.apiKey),
      hasCreditsBackup: Boolean(account.usage?.codex?.credits?.hasCredits || account.usage?.codex?.credits?.unlimited),
    });
    const readShareQuota = (
      account: ShareQuotaView['accounts'][number],
      models: readonly PluginQuotaModelRef[],
      geminiFallback = false,
    ) => {
      let effectiveModels = models;
      let windows = shareAccountQuotaWindows(account, now, effectiveModels);
      if (windows.length === 0 && geminiFallback) {
        effectiveModels = geminiModelsFromWindows(account.windows);
        windows = shareAccountQuotaWindows(account, now, effectiveModels);
      }
      const queriedModels = new Set(
        effectiveModels.map((item) => item.id?.trim().toLowerCase()).filter((id): id is string => Boolean(id)),
      );
      const poolWindows: QuotaPoolWindow[] = windows.map((window) => {
        const narrowedModels = window.models?.length && queriedModels.size > 0
          ? window.models.filter((id) => queriedModels.has(id.trim().toLowerCase()))
          : window.models;
        const forwardedModels = narrowedModels && narrowedModels.length > 0 ? narrowedModels : window.models;
        return {
          remainingPercent: window.remainingPercent,
          resetsAtMs: window.resetsAt,
          windowMinutes: window.windowMinutes && window.windowMinutes > 0 ? window.windowMinutes : window.kind === 'session' ? 300 : 10_080,
          kind: window.kind,
          label: window.label,
          groupKey: effectiveModels.length === 1 ? '' : undefined,
          ...(forwardedModels ? { models: forwardedModels } : {}),
        };
      });
      return {
        account: { ...account, windows },
        poolWindows,
        multiPoolAggregation: effectiveModels.length > 0 ? ('tightest' as const) : ('highest' as const),
      };
    };
    const isCodexShareSource = (candidate: CandidateRef): boolean => {
      if (pluginEngineKeyFromProviderId(candidate.providerId)) return false;
      if (isOpenAiQuotaShare(candidate.providerId)) return true;
      if (candidate.providerId === 'xai' || candidate.providerId === 'anthropic') return false;
      const provider = namesOf({
        ...candidate,
        agentKind: candidate.agentKind === 'acp' ? 'codex' : candidate.agentKind,
      }).provider;
      if (provider) {
        if (
          provider.auth?.native === 'xai'
          || provider.auth?.native === 'claude'
          || provider.subscriptionPool === 'anthropic'
          || provider.subscriptionAccountPool === 'anthropic'
        ) {
          return false;
        }
        if (
          isOpenAiSubscriptionProvider(provider)
          || provider.subscriptionPool === 'openai'
          || provider.subscriptionAccountPool === 'openai'
        ) {
          return true;
        }
      }
      return recognizedModelFamily(candidate.model || scopedModel?.id || '') === 'openai';
    };
    const observedSeparateCodexBuckets: Record<string, BucketSnapshotLike> = {};
    let observedSeparateBucketCount = 0;
    for (const pool of [...pools.values(), ...remotePools.values()]) {
      for (const account of pool.accounts) {
        for (const [key, bucket] of Object.entries(account.usage?.codex?.buckets ?? {})) {
          if (GENERIC_BUCKET_KEYS.has(key) || isCodexBucketStale(bucket, now)) continue;
          const normalizedName = (bucket.limitName ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
          if (!normalizedName || GENERIC_CODEX_BUCKET_LABELS.has(normalizedName)) continue;
          observedSeparateCodexBuckets[`b${observedSeparateBucketCount++}`] = bucket;
        }
      }
    }
    const isSeparateCodexBucketModel = (model: PluginQuotaModelRef): boolean => {
      const strippedId = (model.id?.trim() ?? '').replace(/^(?:chatgpt|openai)\//i, '');
      const displayName = model.displayName?.trim() ?? '';
      if (CODEX_SEPARATE_BUCKET_MODEL_RE.test(strippedId) || CODEX_SEPARATE_BUCKET_MODEL_RE.test(displayName)) {
        return true;
      }
      if (observedSeparateBucketCount === 0) return false;
      return Boolean(
        (strippedId && matchCodexBucketEntryForModel(observedSeparateCodexBuckets, strippedId, now))
        || (displayName && matchCodexBucketEntryForModel(observedSeparateCodexBuckets, displayName, now)),
      );
    };
    const shareAccountExhaustedResetMs = (
      account: ShareQuotaView['accounts'][number],
      scope?: EdgeQuotaScope,
      options?: { knownMultiPool?: boolean; requireModelScoped?: boolean },
    ): number | null => {
      const knownMultiPool = options?.knownMultiPool === true;
      const requireModelScoped = options?.requireModelScoped === true;
      const evaluateModels = (list: readonly PluginQuotaModelRef[]) => {
        const perModel = list.map((model) => {
          const poolWindows = readShareQuota(account, [model]).poolWindows;
          return requireModelScoped && isSeparateCodexBucketModel(model)
            ? poolWindows.filter((window) => Array.isArray(window.models)
              || window.kind === 'scoped'
              || Boolean(window.label?.trim()))
            : poolWindows;
        });
        const anyMatched = perModel.some((windows) => windows.length > 0);
        if (!anyMatched || perModel.some((windows) => windows.length === 0)) {
          return { anyMatched, resetAtMs: null as number | null };
        }
        let earliest: number | null = null;
        for (const windows of perModel) {
          const state = quotaWindowsExhaustedState(windows, now);
          if (!state.exhausted) return { anyMatched: true, resetAtMs: null as number | null };
          if (state.resetAtMs !== null && (earliest === null || state.resetAtMs < earliest)) earliest = state.resetAtMs;
        }
        return { anyMatched: true, resetAtMs: earliest };
      };
      if (scope?.geminiOnly) {
        const geminiModels = geminiModelsFromWindows(account.windows);
        return geminiModels.length > 0 ? evaluateModels(geminiModels).resetAtMs : null;
      }
      const rawModels = scope?.models?.length ? scope.models : scopedModel ? [scopedModel] : [];
      const models = rawModels.filter((model) => {
        const id = model.id?.trim() ?? '';
        return id ? id !== 'default' : Boolean(model.displayName?.trim());
      });
      if (models.length > 0) {
        const primary = evaluateModels(models);
        if (primary.anyMatched || !scope?.geminiFallback) return primary.resetAtMs;
        const fallback = geminiModelsFromWindows(account.windows);
        return fallback.length > 0 ? evaluateModels(fallback).resetAtMs : null;
      }
      if (scope?.geminiFallback) {
        const fallback = geminiModelsFromWindows(account.windows);
        return fallback.length > 0 ? evaluateModels(fallback).resetAtMs : null;
      }
      const rawWindows = readShareQuota(account, []).poolWindows;
      const unscopedWindows = rawWindows.filter((window) => !Array.isArray(window.models)
        && window.kind !== 'scoped'
        && (!knownMultiPool || !parsePluginQuotaWindowLabel(window.label ?? '').groupName));
      return quotaWindowsExhaustedResetMs(unscopedWindows, now);
    };
    const scopedAccountCard = (account: SubscriptionAccountView, cardOptions: Parameters<typeof accountUsageCard>[1], options?: PluginWindowMatchOptions): UsageCardAccount | null => {
      const model = cardOptions.model;
      if (!model || !options?.knownMultiPool || !account.usage?.plugin) return accountUsageCard(account, cardOptions);
      const plugin = account.usage.plugin;
      const { windows } = selectPluginWindowsForModel(plugin.windows, model, now, { ...options, includeExpired: false });
      const scopedWindows = windows.map((window) => ({ ...window, ...(window.models ? { models: [...window.models] } : { models: undefined }) }));
      const card = accountUsageCard({ ...account, usage: { ...account.usage, plugin: { ...plugin, windows: scopedWindows } } }, cardOptions);
      return card && windows.length === 0 ? { ...card, emptyText: t('modelGroups.overview.balance.unreadable') } : card;
    };

    const isLivePluginWindow = (window: PluginQuotaWindow): boolean =>
      Number.isFinite(window.remainingPercent) && (window.resetsAt === undefined || window.resetsAt > now);

    const focusAntigravityAccountToGemini = (
      account: SubscriptionAccountView,
    ): { account: SubscriptionAccountView; focused: PluginQuotaWindow[] | null; capacityGroupName: string | null; canReadCapacity: boolean } => {
      const plugin = account.usage?.plugin;
      const windows = plugin?.windows;
      if (!plugin || !windows || windows.length < 2) return { account, focused: null, capacityGroupName: null, canReadCapacity: false };
      const liveWindows = windows.filter(isLivePluginWindow);
      if (liveWindows.length < 2) return { account, focused: null, capacityGroupName: null, canReadCapacity: false };
      const picked = new Set<PluginQuotaWindow>();
      for (const model of geminiModelsFromWindows(liveWindows)) {
        const selected = selectPluginWindowsForModel(liveWindows, model, now, {
          strictModelMatch: true,
          includeExpired: false,
          knownMultiPool: true,
        });
        if (!selected.matchedModel) continue;
        for (const window of selected.windows) picked.add(window);
      }
      const focused = liveWindows.filter((window) => picked.has(window));
      if (focused.length === 0 || focused.length === liveWindows.length) return { account, focused: null, capacityGroupName: null, canReadCapacity: false };
      const accountGroups = liveWindows.map((window) => parsePluginQuotaWindowLabel(window.label).groupName);
      const focusedGroupNames = [
        ...new Set(focused.map((window) => parsePluginQuotaWindowLabel(window.label).groupName).filter((name): name is string => Boolean(name))),
      ];
      const capacityGroupName = capacityIsOnePool(accountGroups)
        ? null
        : focusedGroupNames.length === 1
          ? focusedGroupNames[0]!
          : null;
      const selectedPoolKey = capacityGroupName ? capacityGroupPoolKey(capacityGroupName) : null;
      const inSelectedCapacityGroup = (window: PluginQuotaWindow): boolean => {
        const name = parsePluginQuotaWindowLabel(window.label).groupName;
        return name !== null && capacityGroupPoolKey(name) === selectedPoolKey;
      };
      const canReadCapacity = isSinglePluginQuotaPool(liveWindows) || (
        capacityIsPerQuotaGroup(accountGroups)
        && selectedPoolKey !== null
        && focused.every(inSelectedCapacityGroup)
        && isSinglePluginQuotaPool(liveWindows.filter(inSelectedCapacityGroup))
      );
      return {
        account: {
          ...account,
          usage: {
            ...account.usage,
            plugin: { ...plugin, windows: focused },
          },
        },
        focused,
        capacityGroupName,
        canReadCapacity,
      };
    };

    const focusedAntigravityPoolMember = (
      id: string,
      providerId: string,
      originalAccount: SubscriptionAccountView,
      focusedAccount: SubscriptionAccountView,
      label: string,
      focused: readonly PluginQuotaWindow[],
      capacityGroupName: string | null,
      canReadCapacity: boolean,
      options?: PluginWindowMatchOptions,
    ): QuotaPoolMemberInput => {
      const singleScope = canReadCapacity && isSinglePluginQuotaPool(focused);
      const poolWindows: QuotaPoolWindow[] = focused.map((window) => {
        const mins = effectivePluginWindowMinutes(window) ?? PLUGIN_WEEKLY_WINDOW_MINUTES;
        return {
          remainingPercent: clampPluginQuotaPercent(window.remainingPercent),
          resetsAtMs: typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0 ? window.resetsAt : null,
          windowMinutes: mins,
          kind: isShortQuotaWindow({ windowMinutes: mins }) ? 'session' : mins >= 6 * 1440 && mins <= 8 * 1440 ? 'week' : 'custom',
          label: window.label,
          groupKey: singleScope ? '' : quotaWindowGroupKey(window),
          ...(window.models ? { models: window.models } : {}),
        };
      });
      return {
        id,
        dedupeKey: verifiedQuotaMember(focusedAccount, scopedModel, now, options) ?? originalAccount.accountKey ?? null,
        name: label,
        family: accountFamilyOf(providerId, originalAccount),
        plan: capacityPlanLabel(accountFamilyOf(providerId, originalAccount), originalAccount),
        windows: poolWindows,
        multiPoolAggregation: 'highest',
        capacity: canReadCapacity ? (originalAccount.capacity ?? null) : null,
        capacityGroupName,
        off: originalAccount.paused,
        payAsYouGo: Boolean(originalAccount.apiKey),
        hasCreditsBackup: Boolean(originalAccount.usage?.codex?.credits?.hasCredits || originalAccount.usage?.codex?.credits?.unlimited),
      };
    };

    const locations = new Map<string, Map<string | null, string>>();
    const sameLogin = new Map<string, { key: string; make: () => Omit<MapNode, 'id' | 'kind'>; deviceId?: string; location?: string }>();
    const accountCell = (providerId: string, providerLabel: string, account: SubscriptionAccountView, index: number,
      where?: { agentDeviceId?: string; location?: string; iconDataUrl?: string; remoteCredits?: CreditsBackup | null },
      model = scopedModel) => () => {
      const label = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
      const knownMultiPool = isAntigravitySource({ providerId, ...(where ? { agentDeviceId: where.agentDeviceId } : {}) }, providerLabel);
      const matchOptions = matchOptionsFor(knownMultiPool);
      const focusedDefault = !scopedModel && knownMultiPool ? focusAntigravityAccountToGemini(account) : null;
      const defaultAccount = focusedDefault?.account ?? account;
      const left = accountLeftPercent(defaultAccount, t, now, model, matchOptions);
      const subscriptionQuota = !where || where.remoteCredits !== undefined ? codexSourceQuota(account, model?.id, now) : null;
      const key = verifiedQuotaMember(defaultAccount, model, now, matchOptions);
      const memberId = `${where?.agentDeviceId ?? 'local'}\u0000${providerId}\u0000${account.id}`;
      const member = focusedDefault?.focused
        ? focusedAntigravityPoolMember(
            memberId,
            providerId,
            account,
            defaultAccount,
            label,
            focusedDefault.focused,
            focusedDefault.capacityGroupName,
            focusedDefault.canReadCapacity,
            matchOptions,
          )
        : poolMemberForAccount(memberId, providerId, defaultAccount, label, model, matchOptions);
      return {
        name: label,
        ...(where?.location ? { detail: where.location } : {}),
        left,
        ...(subscriptionQuota ? { subscriptionQuota } : {}),
        ...(key && left != null ? { quotaParts: new Map([[key, left]]) } : {}),
        poolMembers: [member],
        usageCard: scopedAccountCard(account, { providerName: providerLabel, label, t, nowMs: now, locale, model }, matchOptions),
        ...resetSoonOf(defaultAccount, label, model, matchOptions),
        ...(account.accountKey ? { verifiedAccountKey: account.accountKey } : {}),
        ...(!where ? { credits: creditsBackupOf(account) }
          : where.remoteCredits !== undefined ? { remoteCredits: where.remoteCredits } : {}),
        icon: providerIcon(providerId, where?.iconDataUrl),
        ...(where ? openProvider({ providerId, agentDeviceId: where.agentDeviceId }, providerLabel) : openAccounts(providerId, providerLabel)),
      };
    };
    for (const [providerId, pool] of pools) {
      pool.accounts.forEach((account, index) => {
        if (account.accountKey && !sameLogin.has(account.accountKey)) {
          sameLogin.set(account.accountKey, { key: `${providerId}\u0000${account.id}`, make: accountCell(providerId, providerName(providerId) ?? providerId, account, index) });
        }
      });
    }
    const addRemoteAccounts = (
      from: string, agentDeviceId: string, providerId: string, providerLabel: string,
      location?: string, allOff = false, iconDataUrl?: string, scope?: EdgeQuotaScope,
      allowRemoteCredits = false,
    ): Landing => {
      const listed = (remotePools.get(remoteAccountPoolKey({ deviceId: agentDeviceId, providerId }))?.accounts ?? [])
        .map((account, index) => ({ account, index }))
        .filter(({ account }) => !isUnusedDefaultAccount(account));
      if (listed.length === 0) return { drawn: false, read: false };
      const provider = namesOf({ agentDeviceId, providerId, agentKind: 'codex', model: '' }).provider;
      const showRemoteCredits = isSameAccountRemoteOpenAiSubscription(agentDeviceId, provider);
      let read = false;
      for (const { account, index } of listed) {
        const own = {
          key: `${agentDeviceId}\u0000${providerId}\u0000${account.id}`,
          deviceId: agentDeviceId,
          location,
          make: accountCell(providerId, providerLabel, account, index, {
            agentDeviceId,
            location,
            ...(showRemoteCredits ? { remoteCredits: creditsBackupOf(account) } : {}),
            ...(iconDataUrl ? { iconDataUrl } : {}),
          }),
        };
        const cell = (account.accountKey ? sameLogin.get(account.accountKey) : undefined) ?? own;
        if (account.accountKey && cell === own) sameLogin.set(account.accountKey, own);
        const paused = allOff || !!account.paused;
        const quota = !paused
          ? accountEdgeUnavailable(account, providerId, providerLabel, agentDeviceId, scope, allowRemoteCredits)
          : { resetAtMs: null };
        const node = leaf(from, cell.key, cell.make, paused, quota.reason);
        if (cell !== own && !cell.deviceId && location) {
          const devices = locations.get(node.id) ?? new Map<string | null, string>([[null, t('providerGroup.member.local')]]);
          devices.set(agentDeviceId, location);
          locations.set(node.id, devices);
        }
        if (!paused && quota.resetAtMs !== null) recordEdgeReset(from, node.id, quota.resetAtMs);
        if (node.left != null) read = true;
      }
      return { drawn: true, read };
    };
    const settled = new Map<string, number | null>();
    const settledPool = new Map<string, WeightedQuotaPoolResult | null>();
    const settledMembers = new Map<string, readonly QuotaPoolMemberInput[]>();
    const addShareAccounts = (
      from: string, candidate: CandidateRef, shareId: string, providerLabel: string,
      location?: string, scope?: EdgeQuotaScope, poolId = from,
    ): Landing => {
      const view = shareQuota.get(shareId);
      if (!view || view.accounts.length < 2) return { drawn: false, read: false };
      const shareOptions = {
        knownMultiPool: isAntigravitySource(candidate, providerLabel),
        requireModelScoped: isCodexShareSource(candidate),
      };
      const readDefaultShareQuota = (entry: ShareQuotaView['accounts'][number]) => {
        if (scopedModel) return readShareQuota(entry, [scopedModel]);
        if (shareOptions.knownMultiPool && entry.windows.length >= 2) {
          const liveWindows = entry.windows.filter(
            (window) => Number.isFinite(window.remainingPercent) && (window.resetsAt === null || window.resetsAt > now),
          );
          if (liveWindows.length >= 2) {
            const liveEntry = { ...entry, windows: liveWindows };
            const geminiWindows = shareAccountQuotaWindows(liveEntry, now, geminiModelsFromWindows(liveWindows));
            const matchedGemini = geminiWindows.some((window) => Array.isArray(window.models) || labelHasModelScope(window.label));
            if (matchedGemini && geminiWindows.length < liveWindows.length) {
              return readShareQuota({ ...entry, windows: geminiWindows }, []);
            }
          }
        }
        return readShareQuota(entry, []);
      };
      let read = false;
      const shareMembers: QuotaPoolMemberInput[] = [];
      view.accounts.forEach((account, index) => {
        const label = t('providerShare.insights.account', { number: index + 1 });
        const shareMemberId = `${candidate.agentDeviceId}\u0000${candidate.providerId}\u0000#${index}`;
        const reading = readDefaultShareQuota(account);
        const member: QuotaPoolMemberInput = {
          id: shareMemberId,
          dedupeKey: nodeId('account', shareMemberId),
          family: candidate.providerId,
          plan: account.capacityTier ?? null,
          name: label,
          windows: reading.poolWindows,
          multiPoolAggregation: reading.multiPoolAggregation,
        };
        shareMembers.push(member);
        const shareLeft = windowsRemainingPercent(reading.poolWindows, reading.multiPoolAggregation);
        if (shareLeft != null) read = true;
        if (index >= SHARE_ACCOUNT_CELLS) return;
        const resetAtMs = shareAccountExhaustedResetMs(account, scope, shareOptions);
        const unavailable = resetAtMs === null ? undefined : quotaResetText(resetAtMs, t, now, locale);
        const node = leaf(from, shareMemberId, () => ({
          name: label,
          ...(location ? { detail: location } : {}),
          left: shareLeft,
          poolMembers: [member],
          usageCard: shareAccountUsageCard(scopedModel ? reading.account : account, { title: `${providerLabel} · ${label}`, t }),
          ...openProvider(candidate, providerLabel),
        }), false, unavailable);
        if (resetAtMs !== null) recordEdgeReset(from, node.id, resetAtMs);
      });
      settledMembers.set(poolId, shareMembers);
      if (view.partial) {
        hiddenShareResetAtMs.set(from, null);
      } else if (view.accounts.length > SHARE_ACCOUNT_CELLS) {
        let earliest: number | null = null;
        for (const account of view.accounts.slice(SHARE_ACCOUNT_CELLS)) {
          const resetAtMs = shareAccountExhaustedResetMs(account, scope, shareOptions);
          if (resetAtMs === null) {
            earliest = null;
            break;
          }
          earliest = Math.min(earliest ?? resetAtMs, resetAtMs);
        }
        hiddenShareResetAtMs.set(from, earliest);
      }
      return { drawn: true, read };
    };
    type RemoteGroupAccount = RemoteGroupQuotaMember & {
      account: SubscriptionAccountView;
      index: number;
      left: number | null;
      model: PluginQuotaModelRef;
      unavailable?: string;
    };
    const remoteGroupAccounts = new Map<string, { node: MapNode; candidate: CandidateRef; accounts: RemoteGroupAccount[] }>();
    const settleRemoteGroup = (
      node: MapNode,
      candidate: CandidateRef,
      members: readonly RemoteGroupQuotaMember[],
    ): Landing => {
      const models = node.quotaModels ?? (node.provider
        ? [scopedModel ?? { id: null }]
        : [{ id: candidate.model, displayName: namesOf(candidate).modelName }]);
      const display: RemoteGroupAccount[] = [];
      remoteGroupAccounts.set(node.id, { node, candidate, accounts: display });
      const rows = members.flatMap(({ deviceId, providerId }) => {
        const pool = deviceId ? remotePools.get(remoteAccountPoolKey({ deviceId, providerId })) : pools.get(providerId);
        return (pool?.accounts ?? []).flatMap((account, index) => {
          if (isUnusedDefaultAccount(account) || account.paused || account.apiKey
            || account.status === 'signed-out' || account.status === 'unavailable') return [];
          const reading = tightestModelOf(providerId, account, models);
          const reset = reading?.left === 0 ? accountQuotaExhaustedResetMs(account, { nowMs: now, models, allowLocalCredits: false }) : null;
          display.push({
            deviceId, providerId, account, index, left: reading?.left ?? null, model: reading?.model ?? models[0] ?? { id: null },
            ...(reset != null ? { unavailable: quotaResetText(reset, t, now, locale) } : {}),
          });
          if (!reading) return [];
          const key = nodeId('account', deviceId
            ? `${deviceId}\u0000${providerId}\u0000${account.id}`
            : `${providerId}\u0000${account.id}`);
          const name = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
          const member = poolMemberForAccount(key, providerId, account, name, reading.model);
          return [{
            key, name, left: reading.left, soon: accountResetSoon(account, now, reading.model),
            member: { ...member, hasCreditsBackup: false },
          }];
        });
      });
      const poolMembers = rows.map((row) => row.member);
      const summary = computeWeightedQuotaPool(poolMembers, now);
      const poolById = new Map(summary.members.map((member) => [member.id, member]));
      settledMembers.set(node.id, poolMembers);
      settledPool.set(node.id, summary);
      settled.set(node.id, summary.usableNowPercent);
      node.scopedResetSoon = rows.flatMap(({ key, name, soon }) =>
        soon && poolById.has(key) ? [{ key, name, ...soon }] : []);
      for (const member of summary.members) {
        trackQuotaReset(member.mainWindow?.resetsAtMs ?? null);
        trackQuotaReset(member.shortWindow?.resetsAtMs ?? null);
      }
      node.usageCard = {
        title: node.detail ? `${node.name} · ${node.detail}` : node.name,
        ...(node.scopedResetSoon.length > 0 ? { expiring: node.scopedResetSoon } : {}),
        ...(summary.usableNowPercent == null ? { emptyText: t('modelGroups.overview.balance.unreadable') }
          : { identity: t('quotaCard.remainingPercent', { percent: summary.usableNowPercent }) }),
        windows: rows.flatMap(({ key, name, left }) => {
          const member = poolById.get(key);
          if (!member) return [];
          const recovery = left === 0 && member.lockedByShortPercent > 0 ? memberRecoveryTargetPercent(member, now) : null;
          return [{
            key, title: name, showRemaining: true, window: { utilization: 100 - left },
            ...(recovery != null ? { cycleRemainingPercent: recovery } : {}),
            ...(summary.hasWeightedCapacity && member.sharePercent > 0 ? { sharePercent: member.sharePercent } : {}),
          }];
        }),
      };
      return { drawn: false, read: summary.usableNowPercent != null };
    };
    const remoteCreditsAllowedNodes = new Set<string>();
    const addRemoteLanding = (node: MapNode, candidate: CandidateRef): Landing => {
      if (!candidate.agentDeviceId) return { drawn: false, read: false };
      const names = namesOf(candidate);
      const scope = scopeForNode(node);
      const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
      if (shareId) return addShareAccounts(node.id, candidate, shareId, names.sourceName, names.location, scope);
      const groupMembers = input.remoteGroupQuotaMembers?.get(remoteAccountPoolKey({
        deviceId: candidate.agentDeviceId, providerId: candidate.providerId,
      }));
      if (groupMembers) return settleRemoteGroup(node, candidate, groupMembers);
      let allowRemoteCredits = false;
      if (isSameAccountRemoteOpenAiSubscription(candidate.agentDeviceId, names.provider)) {
        const pool = remotePools.get(remoteAccountPoolKey({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId }));
        const model = node.provider ? scopedModel?.id : candidate.model;
        const single = singleRemoteCreditsAccount(names.provider, pool);
        const quota = codexSourceQuota(single, model, now);
        node.remoteCredits = quota?.credits ?? null;
        node.subscriptionQuota = quota;
        allowRemoteCredits = !candidate.accountId
          && remoteCreditsAllowedNodes.has(node.id)
          && Boolean(single && pool?.configured && (single.status === 'ready' || single.status === 'limited') && quota?.credits);
      }
      return addRemoteAccounts(
        node.id,
        candidate.agentDeviceId,
        candidate.providerId,
        names.sourceName,
        names.location,
        false,
        names.pluginEngine?.iconDataUrl,
        scope,
        allowRemoteCredits,
      );
    };
    const addConnections = (from: string, groupId: string, groupName: string, items: readonly ProviderGroupMember[], scope?: EdgeQuotaScope): Landing => {
      let read = false;
      for (const member of items) {
        const own = member.kind === 'local' ? pools.get(member.providerId) : undefined;
        const only = own?.accounts.length === 1 ? own.accounts[0] : undefined;
        const label = (member.kind === 'local' ? providerName(member.providerId) : null) ?? member.providerName ?? member.label ?? member.providerId;
        const quota = !member.paused && only ? accountEdgeUnavailable(only, member.providerId, label, undefined, scope) : { resetAtMs: null };
        const defaultAccount = !scopedModel && only && isAntigravitySource({ providerId: member.providerId }, label)
          ? focusAntigravityAccountToGemini(only).account
          : only;
        const node = leaf(from, `${groupId}\u0000${member.key}`, () => ({
          name: label,
          ...(only ? { accountAliasKey: `${member.providerId}\0${only.id}` } : {}),
          left: defaultAccount ? accountLeftPercent(defaultAccount, t, now, scopedModel) : null,
          usageCard: only ? accountUsageCard(only, { providerName: groupName, label, t, nowMs: now, locale }) : null,
          ...resetSoonOf(defaultAccount, label),
          credits: creditsBackupOf(only),
          icon: (member.kind === 'local' ? providerIcon(member.providerId) : null) ?? providerIcon(groupId), ...openAccounts(groupId, groupName),
        }), member.paused, quota.reason);
        if (!member.paused && quota.resetAtMs !== null) recordEdgeReset(from, node.id, quota.resetAtMs);
        if (node.left != null) read = true;
      }
      return { drawn: items.length > 0, read };
    };
    const addLanding = (from: string, providerId: string, name: string, scope?: EdgeQuotaScope): Landing => {
      const group = providerGroups[providerId];
      if (!group) return addAccounts(from, providerId, name, undefined, false, scope);
      const members = withLocalProviderGroupAccounts(group, providerId).members;
      const byDevice = new Map<string, ProviderGroupMember[]>();
      for (const member of members) {
        const key = providerGroupPhysicalDeviceKey(member);
        byDevice.set(key, [...(byDevice.get(key) ?? []), member]);
      }
      const local = members.filter((member) => member.kind === 'local');
      const localLanding = (off = false) => (local.length >= 2 ? addConnections(from, providerId, name, local, scope) : addAccounts(from, providerId, name, undefined, off, scope));
      if (byDevice.size < 2) return localLanding();
      let read = false;
      for (const [device, items] of byDevice) {
        const first = items[0]!;
        const off = items.every((member) => member.paused);
        const where = first.kind === 'local' ? t('providerGroup.member.local') : first.label || first.providerName || first.providerId;
        let landed = first.kind === 'local' ? localLanding(off)
          : items.length >= 2 ? addConnections(from, providerId, name, items, scope)
            : first.kind === 'device' && first.agentDeviceId
              ? addRemoteAccounts(from, first.agentDeviceId, first.providerId, name, where, off, undefined, scope)
              : { drawn: false, read: false };
        if (!landed.drawn) {
          const only = first.kind === 'local' && pools.get(providerId)?.accounts.length === 1 ? pools.get(providerId)!.accounts[0] : undefined;
          const quota = !off && only ? accountEdgeUnavailable(only, providerId, name, undefined, scope) : { resetAtMs: null };
          const defaultAccount = !scopedModel && only && isAntigravitySource({ providerId }, name)
            ? focusAntigravityAccountToGemini(only).account
            : only;
          const node = leaf(from, `${providerId}\u0000computer\u0000${device}`, () => ({
            name: where,
            ...(only ? { accountAliasKey: `${providerId}\0${only.id}` } : {}),
            left: defaultAccount ? accountLeftPercent(defaultAccount, t, now, scopedModel) : null,
            usageCard: only ? accountUsageCard(only, { providerName: name, label: only.identity || where, t, nowMs: now, locale }) : null,
            ...resetSoonOf(defaultAccount, only?.identity || where),
            credits: creditsBackupOf(only),
            icon: <Monitor size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />, ...openAccounts(providerId, name),
          }), off, quota.reason);
          if (!off && quota.resetAtMs !== null) recordEdgeReset(from, node.id, quota.resetAtMs);
          landed = { drawn: true, read: node.left != null };
        }
        if (landed.read) read = true;
      }
      return { drawn: true, read };
    };
    const named = (candidate: CandidateRef, model?: string): Pick<MapNode, 'name' | 'detail'> => {
      const accountName = candidate.accountId ? liveNames.get(memberKey(candidate)) : undefined;
      const names = namesOf(candidate, accountName ? { sourceName: accountName } : undefined);
      const lead = model ? `${model} · ` : '';
      return names.location ? { name: `${lead}${names.sourceName}`, detail: names.location } : { name: `${lead}${names.sourceLabel}` };
    };
    const isMetered = (candidate: CandidateRef) => !candidate.agentDeviceId && candidate.agentKind !== 'acp'
      && payAsYouGo(candidate.providerId, candidate.agentKind);
    const source = (candidate: CandidateRef) => {
      const key = modelGroupCandidateKey(candidate);
      const id = nodeId('source', key);
      if (!sources.has(key)) {
        const names = namesOf(candidate);
        sources.set(key, { id, kind: 'source', ...named(candidate, names.modelName), candidate, payg: isMetered(candidate), left: leftOf(liveQuota.get(key), now) });
      }
      return id;
    };
    const owners = new Map(providerRoutes.map((item) => [item.route.id, item]));
    const references = new Map<string, MapNode & { merged: NonNullable<CandidateRef['merged']> }>();
    const referenceTargets = new Map<string, { owner: ProviderRouteView; child?: ModelGroupRoute }>();
    const placed = new Map<string, number>();
    const reference = (candidate: CandidateRef & { merged: NonNullable<CandidateRef['merged']> }) => {
      const key = modelGroupCandidateKey(candidate);
      const id = nodeId('source', key);
      if (!references.has(key)) {
        const owner = owners.get(candidate.merged.id)!;
        const child = owner.children.find((item) => (item.parent?.model ?? item.id) === candidate.merged.model);
        const { merged, ...member } = candidate;
        const activeSourceCount = (child ? child.candidates : owner.route.sources).filter((item) => !item.off).length;
        const modelName = child?.name ?? namesOf(member).modelName;
        references.set(key, {
          id, kind: 'source', merged, candidate: member, sameAs: nodeId('route', owner.route.id),
          referenceModelName: modelName,
          name: `${modelName} · ${owner.route.name}`,
          detail: [t('modelGroups.settings.routeTypeProvider'), t('modelGroups.sourceCount', { count: activeSourceCount })].join(' · '),
          ...(onOpenSourceRoute ? { open: () => onOpenSourceRoute(owner.route.id), openLabel: t('modelGroups.overview.openRoute', { name: owner.route.name }) } : {}),
        });
        referenceTargets.set(id, { owner, ...(child ? { child } : {}) });
        placed.set(id, placed.size);
      }
      return id;
    };
    const routes: MapNode[] = userRoutes.map((route) => {
      const id = nodeId('route', route.id);
      for (const candidate of route.candidates) {
        const merged = candidate.merged && owners.has(candidate.merged.id) ? candidate.merged : null;
        const to = merged ? reference({ ...candidate, merged }) : source(candidate);
        if (!placed.has(to)) placed.set(to, placed.size);
        if (!candidate.off && !merged && candidate.agentDeviceId && !candidate.accountId && candidate.allowCredits === true) {
          remoteCreditsAllowedNodes.add(to);
        }
        list.push({ from: id, to, off: candidate.off, unavailable: candidate.off ? undefined : input.availability?.candidate(route, candidate, { resolveAccount }) || undefined });
      }
      return { id, kind: 'route', name: route.name, open: () => onOpenRoute(route.id), openLabel: t('modelGroups.overview.openRoute', { name: route.name }) };
    });
    for (const node of sources.values()) {
      const candidate = node.candidate!;
      const hostProviderId = !candidate.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(candidate.providerId) : null;
      const effectiveProviderId = hostProviderId ?? candidate.providerId;
      Object.assign(node, openProvider(hostProviderId ? { ...candidate, providerId: hostProviderId } : candidate, namesOf(candidate).sourceLabel));
      if (candidate.agentDeviceId) {
        addRemoteLanding(node, candidate);
        continue;
      }
      const name = namesOf(candidate).sourceLabel;
      const scope = scopeForNode(node);
      if (candidate.accountId) addAccounts(node.id, effectiveProviderId, name, new Map([[candidate.accountId!, false]]), false, scope);
      else addLanding(node.id, effectiveProviderId, name, scope);
    }
    const members = new Map<string, MapNode>();
    const memberAccounts = new Map<string, Map<string, boolean>>();
    const ownerResolvers = new Map<string, (candidate: CandidateRef) => { memberId: string; accountNodeId?: string }>();
    const providerNodes: MapNode[] = [];
    for (const { route, children } of providerRoutes) {
      const id = nodeId('route', route.id);
      const geminiRoute = isGeminiProviderRoute(route, (source) => isAntigravitySource(source, route.name));
      const off = new Set(route.sources.filter((item) => item.off).map(memberKey));
      const sameOnly = new Set(route.sources.filter((item) => item.sameModelsOnly).map(memberKey));
      const routeCandidates = children.flatMap((child) => child.candidates);
      const routeAccounts = new Map<string, Map<string, boolean>>();
      for (const candidate of routeCandidates) {
        if (!candidate.accountId || candidate.agentDeviceId) continue;
        const provider = memberKey({ providerId: candidate.providerId });
        const accounts = routeAccounts.get(provider) ?? new Map<string, boolean>();
        accounts.set(candidate.accountId, off.has(memberKey(candidate)) && accounts.get(candidate.accountId) !== false);
        routeAccounts.set(provider, accounts);
      }
      const cellKey = (item: CandidateRef) => mapMemberKey(item, routeAccounts.get(memberKey({ providerId: item.providerId })));
      ownerResolvers.set(route.id, (candidate: CandidateRef) => {
        const sourceKey = memberKey(candidate);
        const same = sameOnly.has(sourceKey);
        const key = same ? `same\u0000${route.id}\u0000${sourceKey}` : cellKey(candidate);
        const memberId = nodeId('source', `provider\u0000${key}`);
        const accountNodeId = !candidate.agentDeviceId && candidate.accountId && key !== sourceKey
          ? nodeId('account', `${candidate.providerId}\u0000${candidate.accountId}`)
          : undefined;
        return { memberId, ...(accountNodeId ? { accountNodeId } : {}) };
      });
      const seen = new Set<string>();
      for (const candidate of routeCandidates) {
        const sourceKey = memberKey(candidate);
        if (seen.has(sourceKey)) continue;
        seen.add(sourceKey);
        const same = sameOnly.has(sourceKey);
        const key = same ? `same\u0000${route.id}\u0000${sourceKey}` : cellKey(candidate);
        const whole: CandidateRef = same || key === sourceKey
          ? candidate
          : { agentKind: candidate.agentKind, providerId: candidate.providerId, model: candidate.model };
        const inCell = (item: CandidateRef) => (same ? memberKey(item) === sourceKey : !sameOnly.has(memberKey(item)) && cellKey(item) === key);
        const memberId = nodeId('source', `provider\u0000${key}`);
        if (candidate.accountId && key !== sourceKey) {
          const picked = memberAccounts.get(memberId) ?? new Map<string, boolean>();
          picked.set(candidate.accountId, off.has(sourceKey) && picked.get(candidate.accountId) !== false);
          memberAccounts.set(memberId, picked);
        }
        const cellCandidates = routeCandidates.filter(inCell);
        const nativeSource = whole.agentKind !== 'acp' && !pluginEngineKeyFromProviderId(whole.providerId)
          && !providerShareIdOfAgentDeviceId(whole.agentDeviceId);
        const nativeModels = nativeSource
          ? scopedModel ? [scopedModel] : cellCandidates.filter((item) => !item.off).map((item) => ({ id: item.model }))
          : undefined;
        if (!scopedModel && nativeModels?.length) {
          const models = nativeMemberModels.get(memberId) ?? new Set<string>();
          for (const model of nativeModels) {
            if (model.id && model.id !== 'default') models.add(model.id);
          }
          nativeMemberModels.set(memberId, models);
        }
        const metered = cellCandidates.length > 0 && cellCandidates.every(isMetered);
        const existing = members.get(key);
        if (existing) {
          existing.payg = existing.payg === true && metered;
        } else {
          const geminiScoped = !same && !scopedModel && geminiRoute && whole.agentKind === 'acp' && isAntigravitySource(whole, route.name);
          const geminiEntries = geminiScoped
            ? children.flatMap((child) => child.candidates
                .filter((item) => inCell(item) && isGoogleGeminiModel({ id: item.model, displayName: child.name }))
                .map((item) => ({ candidate: item, displayName: child.name })))
            : [];
          const readingCandidates = geminiScoped ? geminiEntries.map((entry) => entry.candidate) : cellCandidates;
          const readings = readingCandidates
            .map((item) => leftOf(liveQuota.get(modelGroupCandidateKey(item)), now))
            .filter((value): value is number => value !== null);
          const label = named(whole);
          const used = same ? children.filter((child) => child.candidates.some((item) => memberKey(item) === sourceKey)) : [];
          const geminiModels: { id: string; displayName: string }[] = [];
          if (geminiScoped) {
            const seenGemini = new Set<string>();
            for (const entry of geminiEntries) {
              if (seenGemini.has(entry.candidate.model)) continue;
              seenGemini.add(entry.candidate.model);
              geminiModels.push({ id: entry.candidate.model, displayName: entry.displayName });
            }
            if (geminiModels.length === 0) geminiModels.push({ id: 'gemini', displayName: 'Gemini' });
          }
          const memberModels = same
            ? used.flatMap((child) => child.candidates.filter((item) => memberKey(item) === sourceKey)
              .map((item) => ({ id: item.model, displayName: child.name })))
            : scopedModel && whole.agentKind === 'acp'
              ? children.flatMap((child) => child.candidates.filter(inCell)
                .map((item) => ({ id: item.model, displayName: scopedModel.displayName ?? child.name })))
              : geminiModels;
          members.set(key, {
            id: memberId, kind: 'source', ...label, candidate: whole, provider: true, payg: metered,
            left: readings.length > 0 ? Math.min(...readings) : null,
            ...(same && !scopedModel ? {
              detail: [label.detail, t('modelGroups.sources.sameModelsCount', { count: used.length })].filter(Boolean).join(' · '),
            } : {}),
            ...(memberModels.length > 0 ? { quotaModels: memberModels } : {}),
            ...(geminiScoped ? { geminiScope: true } : {}),
          });
        }
        if (!off.has(sourceKey) && candidate.agentDeviceId && !candidate.accountId && candidate.allowCredits === true) {
          remoteCreditsAllowedNodes.add(memberId);
        }
        list.push({ from: id, to: memberId, off: off.has(sourceKey), unavailable: off.has(sourceKey) ? undefined : input.availability?.source(candidate, { resolveAccount, models: nativeModels }) || undefined });
      }
      const first = routeCandidates.find((item) => !sameOnly.has(memberKey(item))) ?? routeCandidates[0];
      providerNodes.push({
        id, kind: 'route', name: route.name, ...(first ? { candidate: first } : {}),
        detail: [...(route.auto ? [t('modelGroups.sources.autoTag')] : []),
          t('modelGroups.sourceCount', { count: route.sources.filter((item) => !item.off).length })].join(' · '),
        ...(onOpenSourceRoute ? { open: () => onOpenSourceRoute(route.id) } : {}),
        openLabel: t('modelGroups.overview.openRoute', { name: route.name }),
      });
    }
    for (const node of members.values()) {
      const candidate = node.candidate!;
      Object.assign(node, openProvider(candidate, namesOf(candidate).sourceLabel));
      if (candidate.agentDeviceId) {
        addRemoteLanding(node, candidate);
        continue;
      }
      const picked = memberAccounts.get(node.id);
      const scope = scopeForNode(node);
      if (picked) addAccounts(node.id, candidate.providerId, node.name, picked, false, scope);
      else addLanding(node.id, candidate.providerId, node.name, scope);
    }
    const standaloneGeminiShares: Array<{ id: string; item: StandaloneProvider; view: ShareQuotaView }> = [];
    const standaloneGeminiLocals: Array<{ id: string; item: StandaloneProvider }> = [];
    for (const item of standalone) {
      if (item.agentDeviceId) {
        const id = nodeId('route', `standalone\u0000${item.agentDeviceId}\u0000${item.providerId}`);
        const shareId = providerShareIdOfAgentDeviceId(item.agentDeviceId);
        const view = shareId ? shareQuota.get(shareId) : undefined;
        let singleLeft: number | null = null;
        let singleCard: UsageCardAccount | null = null;
        let singleMember: QuotaPoolMemberInput | null = null;
        if (shareId && view && view.accounts.length >= 2) {
          const via = nodeId('via', `source\u0000${id}`);
          const shareCandidate: CandidateRef = {
            agentKind: 'acp',
            providerId: item.providerId,
            model: '',
            agentDeviceId: item.agentDeviceId,
          };
          const standaloneGeminiShare = !scopedModel && isAntigravitySource({ providerId: item.providerId, agentDeviceId: item.agentDeviceId }, item.name);
          const shareScope: EdgeQuotaScope = standaloneGeminiShare ? { geminiOnly: true } : scopedModel ? { models: [scopedModel] } : {};
          const landed = addShareAccounts(via, shareCandidate, shareId, item.name, item.location, shareScope, id);
          if (landed.drawn) {
            members.set(via, { id: via, kind: 'via', name: '' });
            list.push({ from: id, to: via });
            if (standaloneGeminiShare) {
              standaloneGeminiShares.push({ id, item, view });
            }
          }
        } else if (view && view.accounts.length === 1) {
          const only = view.accounts[0]!;
          const geminiModels = !scopedModel && isAntigravitySource({ providerId: item.providerId, agentDeviceId: item.agentDeviceId }, item.name)
            ? geminiModelsFromWindows(only.windows)
            : [];
          const effectiveModels = scopedModel
            ? [scopedModel]
            : geminiModels;
          const reading = readShareQuota(only, effectiveModels);
          const matchedWindows = reading.poolWindows;
          singleLeft = windowsRemainingPercent(matchedWindows, reading.multiPoolAggregation);
          singleMember = {
            id,
            name: item.name,
            family: item.providerId,
            plan: only.capacityTier ?? null,
            windows: matchedWindows,
            multiPoolAggregation: reading.multiPoolAggregation,
          };
          if (singleLeft != null || only.windows.length > 0) {
            singleCard = shareAccountUsageCard(reading.account, {
              title: item.location ? `${item.name} · ${item.location}` : item.name,
              t,
            });
          }
        }
        providerNodes.push({
          id,
          kind: 'route',
          name: item.name,
          ...(item.location ? { detail: item.location } : {}),
          provider: true,
          icon: providerIcon(item.providerId, item.iconDataUrl),
          ...(singleLeft != null ? { left: singleLeft } : {}),
          ...(singleMember ? { poolMembers: [singleMember] } : {}),
          ...(singleCard ? { usageCard: singleCard } : {}),
          ...openProvider({ providerId: item.providerId, agentDeviceId: item.agentDeviceId }, item.name),
        });
        continue;
      }
      if (item.pickedAccounts) {
        const matched = (pools.get(item.providerId)?.accounts ?? []).filter((account) => item.pickedAccounts!.has(account.id));
        if (matched.length < 2) continue;
      }
      const id = nodeId('route', `standalone\u0000${item.providerId}`);
      const via = nodeId('via', `source\u0000${id}`);
      const standaloneGeminiLocal = !scopedModel && !providerGroups[item.providerId] && isAntigravitySource({ providerId: item.providerId }, item.name);
      const localScope: EdgeQuotaScope = standaloneGeminiLocal ? { geminiOnly: true } : scopedModel ? { models: [scopedModel] } : {};
      const landed = item.pickedAccounts
        ? addAccounts(via, item.providerId, item.name, item.pickedAccounts, false, localScope)
        : addLanding(via, item.providerId, item.name, localScope);
      if (!landed.drawn) continue;
      providerNodes.push({ id, kind: 'route', name: item.name, provider: true, icon: providerIcon(item.providerId), ...openAccounts(item.providerId, item.name) });
      members.set(via, { id: via, kind: 'via', name: '' });
      list.push({ from: id, to: via });
      if (standaloneGeminiLocal) {
        standaloneGeminiLocals.push({ id, item });
      }
    }
    const unique = new Map<string, MapEdge>();
    for (const edge of list) {
      const key = `${edge.from}>${edge.to}`;
      const known = unique.get(key);
      unique.set(key, known ? { ...known, off: !!known.off && !!edge.off, unavailable: (known.off || known.unavailable) && (edge.off || edge.unavailable) ? known.unavailable ?? edge.unavailable : undefined } : edge);
    }
    const all = new Map<string, MapNode>();
    for (const node of [...routes, ...providerNodes, ...sources.values(), ...references.values(), ...members.values(), ...accounts.values()]) all.set(node.id, node);
    const below = new Map<string, MapEdge[]>();
    for (const edge of unique.values()) below.set(edge.from, [...(below.get(edge.from) ?? []), edge]);
    const membersOf = (id: string, off = false): { node: MapNode; off: boolean }[] => (below.get(id) ?? []).flatMap((edge) => {
      const node = all.get(edge.to);
      if (!node) return [];
      const closed = off || !!edge.off;
      return node.kind === 'via' ? membersOf(node.id, closed) : [{ node, off: closed }];
    });
    const poolMembersAt = (id: string): readonly QuotaPoolMemberInput[] => {
      if (settledMembers.has(id)) return settledMembers.get(id)!;
      const node = all.get(id);
      if (!node) return [];
      if (node.poolMembers && node.poolMembers.length > 0 && membersOf(id).length === 0) {
        settledMembers.set(id, node.poolMembers);
        return node.poolMembers;
      }
      const activeChildren = membersOf(id).filter((item) => !item.off);
      if (activeChildren.length > 0) {
        const collected: QuotaPoolMemberInput[] = [];
        for (const { node: child } of activeChildren) {
          const childMembers = poolMembersAt(child.id);
          if (childMembers.length > 0) {
            collected.push(...childMembers);
          } else {
            const childLeft = leftAt(child.id);
            if (childLeft != null) {
              collected.push({
                id: child.id,
                name: child.name,
                family: child.candidate?.providerId ?? null,
                remainingPercent: childLeft,
              });
            }
          }
        }
        settledMembers.set(id, collected);
        return collected;
      }
      if (node.poolMembers && node.poolMembers.length > 0) {
        settledMembers.set(id, node.poolMembers);
        return node.poolMembers;
      }
      if (node.left != null && !node.payg) {
        const fallback: QuotaPoolMemberInput[] = [{
          id: node.id,
          name: node.name,
          family: node.candidate?.providerId ?? null,
          remainingPercent: node.left,
        }];
        settledMembers.set(id, fallback);
        return fallback;
      }
      settledMembers.set(id, []);
      return [];
    };
    const leftAt = (id: string): number | null => {
      if (settled.has(id)) return settled.get(id) ?? null;
      const node = all.get(id);
      const children = membersOf(id).filter((item) => !item.off).flatMap(({ node: child }) => {
        const left = leftAt(child.id);
        return left == null ? [] : [{ child, left }];
      });
      const occurrences = new Map<string, number>();
      for (const { child } of children) {
        for (const key of child.quotaParts?.keys() ?? []) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
      }
      const parts = new Map<string, number>();
      for (const { child, left } of children) {
        const entries = child.quotaParts ?? new Map([[child.id, left]]);
        for (const [key, value] of entries) parts.set(key, value);
      }
      if (node && occurrences.size) node.quotaParts = parts;

      const flatMembers = poolMembersAt(id);
      if (flatMembers.length > 0) {
        const computed = computeWeightedQuotaPool(flatMembers, now);
        settledPool.set(id, computed);
        if (node) {
          node.poolSummary = computed;
          if (scopedModel && node.kind === 'route') node.poolMembers = flatMembers;
        }
        const value = computed.usableNowPercent ?? node?.left ?? null;
        settled.set(id, value);
        return value;
      }

      const value = node?.left ?? null;
      settled.set(id, value);
      return value;
    };
    const markIncomingUnavailable = (targetId: string, reason: string, resetAtMs: number | null) => {
      for (const edge of unique.values()) {
        if (edge.to !== targetId || edge.off || edge.back) continue;
        if (edge.unavailable) {
          trackQuotaReset(resetAtMs);
          continue;
        }
        edge.unavailable = reason;
        if (resetAtMs !== null) recordEdgeReset(edge.from, edge.to, resetAtMs);
      }
    };
    for (const node of [...sources.values(), ...members.values()]) {
      const candidate = node.candidate;
      if (node.kind !== 'source' || !candidate) continue;
      if ((below.get(node.id)?.length ?? 0) > 0) {
        if (!candidate.agentDeviceId && (candidate.accountId || !providerGroups[candidate.providerId])) {
          const accounts = pools.get(candidate.providerId)?.accounts;
          const account = candidate.accountId ? accounts?.find(item => item.id === candidate.accountId)
            : accounts?.length === 1 ? accounts[0] : undefined;
          node.subscriptionQuota = codexSourceQuota(account, node.provider ? scopedModel?.id : candidate.model, now);
        }
        continue;
      }
      if (candidate.agentDeviceId) {
        const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
        const view = shareId ? shareQuota.get(shareId) : undefined;
        if (!view || view.accounts.length !== 1) continue;
        const only = view.accounts[0]!;
        const models = node.quotaModels
          ?? (!node.provider
            ? [{ id: candidate.model, displayName: namesOf(candidate).modelName }]
            : scopedModel
              ? [{ id: candidate.model || scopedModel.id, displayName: scopedModel.displayName }]
              : []);
        const reading = readShareQuota(only, models, node.geminiScope);
        const matchedWindows = reading.poolWindows;
        const left = windowsRemainingPercent(matchedWindows, reading.multiPoolAggregation);
        if (left != null) node.left = left;
        else if (models.length > 0) node.left = null;
        node.poolMembers = matchedWindows.length > 0
          ? [{
              id: node.id,
              name: node.name,
              family: candidate.providerId,
              plan: only.capacityTier ?? null,
              windows: matchedWindows,
              multiPoolAggregation: reading.multiPoolAggregation,
            }]
          : [];
        if (left != null || only.windows.length > 0) {
          node.usageCard = shareAccountUsageCard(reading.account, { title: node.detail ? `${node.name} · ${node.detail}` : node.name, t });
        }
        if (!view.partial) {
          const resetAtMs = shareAccountExhaustedResetMs(
            only,
            { ...(models.length > 0 ? { models } : {}), ...(node.geminiScope ? { geminiFallback: true } : {}) },
            {
              knownMultiPool: isAntigravitySource(candidate, node.name),
              requireModelScoped: isCodexShareSource(candidate),
            },
          );
          if (resetAtMs !== null) markIncomingUnavailable(node.id, quotaResetText(resetAtMs, t, now, locale), resetAtMs);
        }
        continue;
      }
      const pool = pools.get(candidate.providerId);
      const only = candidate.accountId ? pool?.accounts.find((account) => account.id === candidate.accountId)
        : pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      if (!only) continue;
      const providerLabel = providerName(candidate.providerId) ?? node.name;
      const knownMultiPool = isAntigravitySource(candidate, providerLabel);
      const matchOptions = matchOptionsFor(knownMultiPool);
      const model = node.quotaModels?.length
        ? tightestModelOf(candidate.providerId, only, node.quotaModels, { knownMultiPool, geminiFallback: node.geminiScope })?.model ?? node.quotaModels[0]!
        : !node.provider
          ? { id: candidate.model, displayName: namesOf(candidate).modelName }
          : scopedModel
            ? { id: candidate.model || scopedModel.id, displayName: scopedModel.displayName }
            : null;
      node.left = accountLeftPercent(only, t, now, model, matchOptions);
      const quotaKey = verifiedQuotaMember(only, model, now, matchOptions);
      if (quotaKey && node.left != null && !only.paused) node.quotaParts = new Map([[quotaKey, node.left]]);
      node.poolMembers = node.left != null
        ? [poolMemberForAccount(node.id, candidate.providerId, only, only.identity || providerLabel, model, matchOptions)]
        : [];
      node.usageCard = scopedAccountCard(only, { providerName: providerLabel, label: only.identity || providerLabel, t, nowMs: now, locale, model }, matchOptions);
      Object.assign(node, resetSoonOf(only, only.identity || providerLabel, model, matchOptions));
      node.credits = creditsBackupOf(only);
      node.subscriptionQuota = codexSourceQuota(only, model?.id, now);
      if (!only.paused) {
        const quota = accountEdgeUnavailable(only, candidate.providerId, providerLabel, undefined, scopeForNode(node));
        if (quota.reason) markIncomingUnavailable(node.id, quota.reason, quota.resetAtMs);
      }
    }
    for (const node of [...sources.values(), ...members.values()]) {
      const hiddenResetAtMs = hiddenShareResetAtMs.get(node.id);
      if (hiddenResetAtMs === null) continue;
      const children = (below.get(node.id) ?? []).filter((edge) => !edge.back);
      if (children.length === 0 || !children.every((edge) => edge.off || edge.unavailable)) continue;
      const unavailableChildren = children.filter((edge) => !edge.off && Boolean(edge.unavailable));
      if (unavailableChildren.length === 0) continue;
      const resetTimes = unavailableChildren.map((edge) => edgeResetAtMs.get(mapEdgeKey(edge)));
      const earliest = resetTimes.every((time): time is number => typeof time === 'number')
        ? Math.min(...resetTimes, hiddenResetAtMs ?? Infinity)
        : null;
      const reason = earliest !== null
        ? quotaResetText(earliest, t, now, locale)
        : unavailableChildren.every((edge) => edge.unavailable === unavailableChildren[0]!.unavailable)
          ? unavailableChildren[0]!.unavailable!
          : t('modelGroups.settings.temporarilyUnavailable');
      markIncomingUnavailable(node.id, reason, earliest);
    }
    const scopedCodexQuota = (account: SubscriptionAccountView, models: readonly PluginQuotaModelRef[]) => {
      const list = models.length > 0 ? models : [null];
      let best: ReturnType<typeof codexSourceQuota> = null;
      for (const model of list) {
        const quota = codexSourceQuota(account, model?.id, now);
        if (!quota || quota.left === null) continue;
        if (!best || best.left === null || quota.left < best.left
          || (quota.left === best.left && quota.exhausted && !best.exhausted)) {
          best = quota;
        }
      }
      return best;
    };
    const applyScopedBalance = (
      node: MapNode,
      rows: readonly { key: string; account: SubscriptionAccountView; left: number | null }[],
      models: readonly PluginQuotaModelRef[],
    ) => {
      const scopedLeft: Record<string, number> = {};
      const scopedExhausted: Record<string, boolean> = {};
      for (const row of rows) {
        const quota = all.get(row.key)?.subscriptionQuota ? scopedCodexQuota(row.account, models) : null;
        scopedLeft[row.key] = quota?.left ?? row.left!;
        if (quota) scopedExhausted[row.key] = quota.exhausted;
      }
      node.scopedLeft = scopedLeft;
      if (Object.keys(scopedExhausted).length > 0) node.scopedExhausted = scopedExhausted;
    };
    for (const node of [...sources.values(), ...members.values()]) {
      const candidate = node.candidate;
      if (!candidate) continue;
      const hasChildren = (below.get(node.id)?.length ?? 0) > 0;
      if (!hasChildren) continue;
      const pool = candidate.agentDeviceId
        ? remotePools.get(remoteAccountPoolKey({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId }))
        : pools.get(candidate.providerId);
      const models = node.quotaModels
        ?? (!node.provider && !scopedModel && hasChildren && (candidate.agentDeviceId || !providerGroups[candidate.providerId])
          ? [{ id: candidate.model, displayName: namesOf(candidate).modelName }]
          : hasChildren && !providerGroups[candidate.providerId] && pool?.accounts.some((account) => account.accountKey && account.usage?.codex)
            ? [scopedModel ?? { id: null }]
            : []);
      if (models.length === 0) continue;
      const knownMultiPool = isAntigravitySource(candidate, node.name);
      const matchOptions = matchOptionsFor(knownMultiPool);
      const settleEmptyScope = (title: string) => {
        node.scopedLeft = {};
        settledMembers.set(node.id, []);
        settled.set(node.id, node.left ?? null);
        node.scopedResetSoon = [];
        if (node.left == null) {
          node.usageCard = { title, windows: [], emptyText: t('modelGroups.overview.balance.unreadable') };
        }
      };
      if (candidate.agentDeviceId) {
        const shareId = providerShareIdOfAgentDeviceId(candidate.agentDeviceId);
        if (shareId) {
          const view = shareQuota.get(shareId);
          if (!view || view.accounts.length < 2) continue;
          const rows = view.accounts
            .map((account, index) => {
              const reading = readShareQuota(account, models, node.geminiScope);
              return {
                key: nodeId('account', `${candidate.agentDeviceId}\u0000${candidate.providerId}\u0000#${index}`),
                id: `#${index}`,
                name: t('providerShare.insights.account', { number: index + 1 }),
                plan: account.capacityTier ?? null,
                windows: reading.poolWindows,
                multiPoolAggregation: reading.multiPoolAggregation,
                left: windowsRemainingPercent(reading.poolWindows, reading.multiPoolAggregation),
              };
            })
            .filter((row) => row.left != null);
          if (rows.length === 0) {
            settleEmptyScope(node.detail ? `${node.name} · ${node.detail}` : node.name);
            continue;
          }
          node.scopedLeft = Object.fromEntries(rows.map((row) => [row.key, row.left!]));
          const shareScopedMembers: QuotaPoolMemberInput[] = rows.map((row) => ({
            id: row.key,
            dedupeKey: row.key,
            name: row.name,
            family: candidate.providerId,
            plan: row.plan,
            windows: row.windows,
            multiPoolAggregation: row.multiPoolAggregation,
          }));
          const shareScopedPool = computeWeightedQuotaPool(shareScopedMembers, now);
          settledMembers.set(node.id, shareScopedMembers);
          settledPool.set(node.id, shareScopedPool);
          node.poolSummary = shareScopedPool;
          const value = shareScopedPool.usableNowPercent ?? averageRemainingPercent(rows.map((row) => row.left));
          settled.set(node.id, value);
          node.scopedResetSoon = [];
          node.usageCard = {
            title: node.detail ? `${node.name} · ${node.detail}` : node.name,
            ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
            windows: rows.slice(0, SHARE_ACCOUNT_CELLS).map((row) => ({ key: row.id, title: row.name, showRemaining: true, window: { utilization: 100 - row.left! } })),
          };
          continue;
        }
        const remote = (remotePools.get(remoteAccountPoolKey({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId }))?.accounts ?? [])
          .filter((account) => !isUnusedDefaultAccount(account) && (!candidate.accountId || candidate.accountId === account.id))
          .map((account, index) => {
            const name = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
            const key = nodeId('account', (account.accountKey ? sameLogin.get(account.accountKey)?.key : undefined)
              ?? `${candidate.agentDeviceId}\u0000${candidate.providerId}\u0000${account.id}`);
            const tightest = tightestModelOf(candidate.providerId, account, models, { knownMultiPool, geminiFallback: node.geminiScope });
            const left = tightest?.left ?? null;
            const resetModels = tightest ? [tightest.model, ...models] : models;
            const soon = account.paused
              ? null
              : resetModels
                .map((model) => accountResetSoon(account, now, model, matchOptions))
                .filter((item): item is NonNullable<typeof item> => item !== null)
                .sort((a, b) => a.resetsAt - b.resetsAt)[0] ?? null;
            return { account, key, name, left, soon, quotaModel: tightest?.model };
          })
          .filter((row) => row.left != null);
        if (remote.length === 0) {
          settleEmptyScope(node.detail ? `${node.name} · ${node.detail}` : node.name);
          continue;
        }
        applyScopedBalance(node, remote, models);
        const rows = remote.filter((row) => !row.account.paused);
        if (rows.length === 0) {
          settledMembers.set(node.id, []);
          settled.set(node.id, null);
          node.scopedResetSoon = [];
          node.usageCard = {
            title: node.detail ? `${node.name} · ${node.detail}` : node.name,
            windows: [],
            emptyText: t('modelGroups.overview.balance.unreadable'),
          };
          continue;
        }
        if (models.length === 1 && rows.some((row) => row.account.usage?.codex && row.account.accountKey)) {
          node.quotaParts = new Map(rows.map((row) => [verifiedQuotaMember(row.account, models[0], now, matchOptions) ?? row.key, row.left!]));
        }
        const scopedMembers = rows.map((row) =>
          poolMemberForAccount(row.key, candidate.providerId, row.account, row.name, row.quotaModel, matchOptions),
        );
        const scopedPool = computeWeightedQuotaPool(scopedMembers, now);
        settledMembers.set(node.id, scopedMembers);
        settledPool.set(node.id, scopedPool);
        node.poolSummary = scopedPool;
        const value = scopedPool.usableNowPercent ?? averageRemainingPercent(node.quotaParts ? [...node.quotaParts.values()] : rows.map((row) => row.left));
        settled.set(node.id, value);
        node.scopedResetSoon = rows.flatMap((row) => (row.soon ? [{ key: row.key, name: row.name, ...row.soon }] : []));
        const remoteMemberById = new Map(scopedPool.members.map((member) => [member.id, member]));
        node.usageCard = {
          title: node.detail ? `${node.name} · ${node.detail}` : node.name,
          ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
          windows: rows.map((row) => {
            const poolMember = remoteMemberById.get(row.key);
            const memberRecovery = row.left === 0 && poolMember && poolMember.lockedByShortPercent > 0
              ? memberRecoveryTargetPercent(poolMember, now)
              : null;
            return {
              key: row.account.id,
              title: row.name,
              showRemaining: true,
              window: { utilization: 100 - accountDisplayPercent(row.left!, poolMember) },
              ...(memberRecovery != null ? { cycleRemainingPercent: memberRecovery } : {}),
              ...(scopedPool.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0
                ? { sharePercent: poolMember.sharePercent }
                : {}),
            };
          }),
        };
        continue;
      }
      const picked = memberAccounts.get(node.id);
      const every = (pools.get(candidate.providerId)?.accounts ?? [])
        .flatMap((account, index) => {
          if (picked ? !picked.has(account.id) : candidate.accountId && account.id !== candidate.accountId) return [];
          const name = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
          const tightest = tightestModelOf(candidate.providerId, account, models, { knownMultiPool, geminiFallback: node.geminiScope });
          const left = tightest?.left ?? null;
          const resetModels = tightest ? [tightest.model, ...models] : models;
          const soon = account.paused
            ? null
            : resetModels
              .map((model) => accountResetSoon(account, now, model, matchOptions))
              .filter((item): item is NonNullable<typeof item> => item !== null)
              .sort((a, b) => a.resetsAt - b.resetsAt)[0] ?? null;
          return left == null ? [] : [{ account, name, left, soon, quotaModel: tightest?.model }];
        });
      applyScopedBalance(
        node,
        every.map((row) => ({ ...row, key: nodeId('account', `${candidate.providerId}\u0000${row.account.id}`) })),
        models,
      );
      const rows = every.filter((row) => !row.account.paused && picked?.get(row.account.id) !== true);
      if (rows.length === 0) {
        if (picked) {
          settledMembers.set(node.id, []);
          settled.set(node.id, null);
          node.scopedResetSoon = [];
          node.usageCard = { title: node.name, windows: [], emptyText: t('modelGroups.overview.balance.unreadable') };
        } else {
          settleEmptyScope(node.name);
        }
        continue;
      }
      if (models.length === 1 && rows.some((row) => row.account.usage?.codex && row.account.accountKey)) {
        node.quotaParts = new Map(rows.map((row) => [verifiedQuotaMember(row.account, models[0], now, matchOptions) ?? nodeId('account', `${candidate.providerId}\u0000${row.account.id}`), row.left!]));
      }
      const scopedLocalMembers = rows.map((row) =>
        poolMemberForAccount(
          nodeId('account', `${candidate.providerId}\u0000${row.account.id}`),
          candidate.providerId,
          row.account,
          row.name,
          row.quotaModel,
          matchOptions,
        ),
      );
      const scopedLocalPool = computeWeightedQuotaPool(scopedLocalMembers, now);
      settledMembers.set(node.id, scopedLocalMembers);
      settledPool.set(node.id, scopedLocalPool);
      node.poolSummary = scopedLocalPool;
      const value = scopedLocalPool.usableNowPercent ?? averageRemainingPercent(node.quotaParts ? [...node.quotaParts.values()] : rows.map((row) => row.left));
      settled.set(node.id, value);
      node.scopedResetSoon = rows.flatMap((row) => (row.soon
        ? [{ key: nodeId('account', `${candidate.providerId}\u0000${row.account.id}`), name: row.name, ...row.soon }]
        : []));
      const scopedMemberById = new Map(scopedLocalPool.members.map((member) => [member.id, member]));
      node.usageCard = {
        title: node.name,
        ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
        windows: rows.map((row) => {
          const memberId = nodeId('account', `${candidate.providerId}\u0000${row.account.id}`);
          const poolMember = scopedMemberById.get(memberId);
          const memberRecovery = row.left === 0 && poolMember && poolMember.lockedByShortPercent > 0
            ? memberRecoveryTargetPercent(poolMember, now)
            : null;
          return {
            key: row.account.id,
            title: row.name,
            showRemaining: true,
            window: { utilization: 100 - accountDisplayPercent(row.left!, poolMember) },
            ...(memberRecovery != null ? { cycleRemainingPercent: memberRecovery } : {}),
            ...(scopedLocalPool.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0
              ? { sharePercent: poolMember.sharePercent }
              : {}),
          };
        }),
      };
    }
    for (const { id, item, view } of standaloneGeminiShares) {
      const node = all.get(id);
      if (!node) continue;
      const rows = view.accounts
        .map((account, index) => {
          const reading = readShareQuota(account, geminiModelsFromWindows(account.windows));
          return {
            key: nodeId('account', `${item.agentDeviceId}\u0000${item.providerId}\u0000#${index}`),
            id: `#${index}`,
            name: t('providerShare.insights.account', { number: index + 1 }),
            plan: account.capacityTier ?? null,
            windows: reading.poolWindows,
            multiPoolAggregation: reading.multiPoolAggregation,
            left: windowsRemainingPercent(reading.poolWindows, reading.multiPoolAggregation),
          };
        })
        .filter((row) => row.left != null);
      node.scopedLeft = Object.fromEntries(rows.map((row) => [row.key, row.left!]));
      const shareMembers: QuotaPoolMemberInput[] = rows.map((row) => ({
        id: row.key,
        dedupeKey: row.key,
        name: row.name,
        family: item.providerId,
        plan: row.plan,
        windows: row.windows,
        multiPoolAggregation: row.multiPoolAggregation,
      }));
      const sharePool = computeWeightedQuotaPool(shareMembers, now);
      settledMembers.set(node.id, shareMembers);
      settledPool.set(node.id, sharePool);
      node.poolSummary = sharePool;
      const value = sharePool.usableNowPercent ?? averageRemainingPercent(rows.map((row) => row.left));
      settled.set(node.id, value);
      node.scopedResetSoon = [];
      node.usageCard = {
        title: item.location ? `${item.name} · ${item.location}` : item.name,
        ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
        windows: rows.slice(0, SHARE_ACCOUNT_CELLS).map((row) => ({ key: row.id, title: row.name, showRemaining: true, window: { utilization: 100 - row.left! } })),
        ...(rows.length === 0 ? { emptyText: t('modelGroups.overview.balance.unreadable') } : {}),
      };
    }
    for (const { id, item } of standaloneGeminiLocals) {
      const node = all.get(id);
      if (!node) continue;
      const picked = item.pickedAccounts;
      const matchOptions = matchOptionsFor(true);
      const every = (pools.get(item.providerId)?.accounts ?? [])
        .flatMap((account, index) => {
          if (picked && !picked.has(account.id)) return [];
          const name = account.label?.trim() || account.identity || t('providerGroup.member.accountFallback', { index: index + 1 });
          const geminiModels = geminiModelsFromWindows(account.usage?.plugin?.windows);
          const tightest = tightestModelOf(item.providerId, account, geminiModels, { knownMultiPool: true });
          const left = tightest?.left ?? null;
          const soon = account.paused
            ? null
            : geminiModels
              .map((model) => accountResetSoon(account, now, model, matchOptions))
              .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
              .sort((a, b) => a.resetsAt - b.resetsAt)[0] ?? null;
          return left == null ? [] : [{ account, name, left, soon, quotaModel: tightest?.model }];
        });
      const rows = every.filter((row) => !row.account.paused && picked?.get(row.account.id) !== true);
      node.scopedLeft = Object.fromEntries(every.map((row) => [nodeId('account', `${item.providerId}\u0000${row.account.id}`), row.left!]));
      const localMembers = rows.map((row) =>
        poolMemberForAccount(
          nodeId('account', `${item.providerId}\u0000${row.account.id}`),
          item.providerId,
          row.account,
          row.name,
          row.quotaModel,
          matchOptions,
        ),
      );
      const localPool = computeWeightedQuotaPool(localMembers, now);
      settledMembers.set(node.id, localMembers);
      settledPool.set(node.id, localPool);
      node.poolSummary = localPool;
      const value = localPool.usableNowPercent ?? averageRemainingPercent(rows.map((row) => row.left));
      settled.set(node.id, value);
      node.scopedResetSoon = rows.flatMap((row) => (row.soon
        ? [{ key: nodeId('account', `${item.providerId}\u0000${row.account.id}`), name: row.name, ...row.soon }]
        : []));
      const memberById = new Map(localPool.members.map((member) => [member.id, member]));
      node.usageCard = {
        title: node.name,
        ...(rows.length === 0 ? { emptyText: t('modelGroups.overview.balance.unreadable') } : {}),
        ...(rows.length >= 2 && value != null ? { identity: t('quotaCard.remainingPercent', { percent: value }) } : {}),
        windows: rows.map((row) => {
          const memberId = nodeId('account', `${item.providerId}\u0000${row.account.id}`);
          const poolMember = memberById.get(memberId);
          const memberRecovery = row.left === 0 && poolMember && poolMember.lockedByShortPercent > 0
            ? memberRecoveryTargetPercent(poolMember, now)
            : null;
          return {
            key: row.account.id,
            title: row.name,
            showRemaining: true,
            window: { utilization: 100 - accountDisplayPercent(row.left!, poolMember) },
            ...(memberRecovery != null ? { cycleRemainingPercent: memberRecovery } : {}),
            ...(localPool.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0
              ? { sharePercent: poolMember.sharePercent }
              : {}),
          };
        }),
      };
    }
    for (const node of all.values()) if (node.resetSoon) node.resetSoon = node.resetSoon.map((item) => ({ ...item, key: node.id }));
    const soonSettled = new Map<string, ResetSoonAccount[]>();
    const resetSoonAt = (id: string): ResetSoonAccount[] => {
      const known = soonSettled.get(id);
      if (known) return known;
      const current = all.get(id);
      if (current?.scopedResetSoon) {
        soonSettled.set(id, current.scopedResetSoon);
        return current.scopedResetSoon;
      }
      const parts = membersOf(id).filter((item) => !item.off);
      const own = current?.resetSoon ?? [];
      const value = earliestExpiringPerAccount(parts.length > 0 ? parts.flatMap((part) => resetSoonAt(part.node.id)) : own);
      soonSettled.set(id, value);
      return value;
    };
    const referenceCards = new Map<string, UsageCardAccount | null>();
    const referenceGroupAccounts = new Map<MapNode, Map<string, string>>();
    const referenceSourceBalances = new Map<MapNode, Map<string, ScopedAccountBalance>>();
    for (const node of references.values()) {
      const target = referenceTargets.get(node.id);
      if (target?.child && target.child.candidates.length > 0) {
        const childModel: PluginQuotaModelRef = {
          id: target.child.candidates[0]?.model ?? node.candidate!.model,
          displayName: target.child.name,
        };
        const sub = buildRelationGraph({
          ...input,
          userRoutes: [],
          providerRoutes: [{ route: target.owner.route, children: [target.child] }],
          standalone: [],
          scopedModel: childModel,
        });
        const scopedOwner = sub.groups.flatMap((group) => group.routes).find((route) => route.id === node.sameAs);
        if (scopedOwner) {
          trackQuotaReset(sub.nextQuotaResetAtMs);
          settled.set(node.id, scopedOwner.left ?? null);
          node.quotaParts = scopedOwner.quotaParts;
          if (scopedOwner.poolMembers) {
            node.poolMembers = scopedOwner.poolMembers;
            settledMembers.set(node.id, scopedOwner.poolMembers);
          }
          if (scopedOwner.poolSummary) {
            node.poolSummary = scopedOwner.poolSummary;
            settledPool.set(node.id, scopedOwner.poolSummary);
          }
          node.scopedResetSoon = scopedOwner.resetSoon ?? [];
          referenceCards.set(node.id, scopedOwner.usageCard ?? null);
          node.scopedLeft = {};
          const sourceBalances = new Map<string, ScopedAccountBalance>();
          for (const sourceNode of sub.groups.flatMap((group) => group.sources)) {
            sourceBalances.set(sourceNode.id, {
              left: sourceDisplayPercent(sourceNode),
              exhausted: sourceNode.subscriptionQuota?.exhausted,
            });
            if (!sourceNode.scopedLeft) continue;
            for (const [accountId, value] of Object.entries(sourceNode.scopedLeft)) {
              mergeScopedBalance(node, accountId, value, sourceNode.scopedExhausted?.[accountId]);
            }
          }
          const groupAccountIds = new Set(sub.edges.filter(edge => edge.displayOnly === 'remoteGroup').map(edge => edge.to));
          const ordinaryAccountIds = new Set(sub.edges.filter(edge => edge.displayOnly !== 'remoteGroup').map(edge => edge.to));
          const groupLogins = new Map<string, string>();
          for (const account of sub.accounts) {
            const fromGroup = groupAccountIds.has(account.id);
            if (fromGroup && account.verifiedAccountKey) groupLogins.set(account.id, account.verifiedAccountKey);
            if (node.scopedLeft[account.id] !== undefined || (fromGroup && !ordinaryAccountIds.has(account.id))) continue;
            const left = account.subscriptionQuota?.left ?? account.left;
            if (left != null) mergeScopedBalance(node, account.id, left, account.subscriptionQuota?.exhausted);
          }
          if (groupLogins.size) referenceGroupAccounts.set(node, groupLogins);
          referenceSourceBalances.set(node, sourceBalances);
          continue;
        }
      }
      const sameMembers = poolMembersAt(node.sameAs!);
      if (sameMembers.length > 0) {
        node.poolMembers = sameMembers;
        settledMembers.set(node.id, sameMembers);
      }
      settled.set(node.id, leftAt(node.sameAs!));
      if (settledPool.has(node.sameAs!)) {
        const samePool = settledPool.get(node.sameAs!) ?? null;
        node.poolSummary = samePool;
        settledPool.set(node.id, samePool);
      }
    }
    for (const node of all.values()) {
      if (node.kind === 'via') continue;
      const own = node.left ?? null;
      node.left = leftAt(node.id);
      if (!node.poolSummary && settledPool.has(node.id)) node.poolSummary = settledPool.get(node.id) ?? null;
      const soon = resetSoonAt(node.id);
      const aggregated = membersOf(node.id).length > 0;
      if (soon.length > 0) node.resetSoon = soon;
      else delete node.resetSoon;
      if (node.usageCard) {
        if (aggregated && soon.length > 0) node.usageCard = { ...node.usageCard, expiring: soon };
        continue;
      }
      const title = node.detail && node.kind !== 'route' ? `${node.name} · ${node.detail}` : node.name;
      const parts = membersOf(node.id);
      const label = (item: MapNode) => (item.detail && item.kind !== 'route' ? `${item.name} · ${item.detail}` : item.name);
      if (parts.length === 0) {
        node.usageCard = {
          title,
          windows: own != null
            ? [{ key: 'left', title: t('modelGroups.overview.balance.left'), showRemaining: true, window: { utilization: 100 - own } }]
            : [],
          ...(own == null ? { emptyText: t(node.payg ? 'modelGroups.overview.balance.paygNote' : 'modelGroups.overview.balance.unreadable') } : {}),
        };
        continue;
      }
      const note = (item: { node: MapNode; off: boolean }) => t('modelGroups.overview.balance.memberNote', {
        name: label(item.node),
        note: t(item.off ? 'modelGroups.overview.balance.off'
          : item.node.payg ? 'modelGroups.overview.balance.paygNote' : 'modelGroups.overview.balance.unreadable'),
      });
      const readable = parts.filter((item) => !item.off && leftAt(item.node.id) != null);
      const parentPool = node.poolSummary ?? settledPool.get(node.id) ?? null;
      const parentMemberShareById = new Map(
        (parentPool?.members ?? []).map((member) => [member.id, member.sharePercent]),
      );
      const childSharePercent = (childId: string): number | null => {
        if (!parentPool?.hasWeightedCapacity) return null;
        const direct = parentMemberShareById.get(childId);
        if (direct != null && direct > 0) return direct;
        const leafIds = new Set(poolMembersAt(childId).map((m) => m.id));
        if (leafIds.size === 0) return null;
        let sum = 0;
        for (const leafId of leafIds) sum += parentMemberShareById.get(leafId) ?? 0;
        return sum > 0 ? Math.min(100, Math.round(sum)) : null;
      };
      const childCycleRemaining = (childId: string, childLeft: number): number | null => {
        if (childLeft > 0) return null;
        const childPool = all.get(childId)?.poolSummary ?? settledPool.get(childId) ?? null;
        const target = poolRecoveryTargetPercent(childPool, now);
        return target !== null && target > childLeft + 1 ? target : null;
      };
      node.usageCard = {
        title,
        ...(readable.length >= 2 && node.left != null ? { identity: t('quotaCard.remainingPercent', { percent: node.left }) } : {}),
        windows: readable.map((item) => {
          const itemLeft = leftAt(item.node.id)!;
          const sharePercent = childSharePercent(item.node.id);
          const cycleRemainingPercent = childCycleRemaining(item.node.id, itemLeft);
          return {
            key: item.node.id,
            title: label(item.node),
            showRemaining: true,
            window: { utilization: 100 - itemLeft },
            ...(cycleRemainingPercent != null ? { cycleRemainingPercent } : {}),
            ...(sharePercent != null ? { sharePercent } : {}),
          };
        }),
        details: parts.filter((item) => item.off || leftAt(item.node.id) == null).map(note),
        ...(soon.length > 0 ? { expiring: soon } : {}),
        ...(readable.length === 0 ? { emptyText: t('modelGroups.overview.balance.unreadable') } : {}),
      };
    }
    for (const node of references.values()) {
      const card = referenceCards.get(node.id) ?? all.get(node.sameAs!)?.usageCard;
      if (card) node.usageCard = { ...card, title: `${node.name} · ${node.detail}` };
    }
    const backEdges: MapEdge[] = [...references.values()].map((node): MapEdge => {
      const target = referenceTargets.get(node.id);
      const resolveMember = target ? ownerResolvers.get(target.owner.route.id) : undefined;
      if (!target || !resolveMember) return { from: node.id, to: node.sameAs!, back: true };
      const scopedMemberSet = new Set<string>();
      const scopedAccountsByMember = new Map<string, Set<string>>();
      for (const candidate of target.child?.candidates ?? []) {
        const resolved = resolveMember(candidate);
        scopedMemberSet.add(resolved.memberId);
        if (resolved.accountNodeId) {
          const set = scopedAccountsByMember.get(resolved.memberId) ?? new Set<string>();
          set.add(resolved.accountNodeId);
          scopedAccountsByMember.set(resolved.memberId, set);
        }
      }
      const scopedMemberAccounts = Object.fromEntries(
        [...scopedAccountsByMember.entries()].map(([memberId, ids]) => [memberId, [...ids]]),
      );
      return {
        from: node.id,
        to: node.sameAs!,
        back: true,
        scopedMembers: [...scopedMemberSet],
        ...(Object.keys(scopedMemberAccounts).length > 0 ? { scopedMemberAccounts } : {}),
      };
    });
    const displayEdges = new Map<string, MapEdge>();
    const addDisplayEdge = (from: string, to: string, displayOnly: NonNullable<MapEdge['displayOnly']>, unavailable?: string, off?: boolean) => {
      const key = mapEdgeKey({ from, to });
      const previous = displayEdges.get(key);
      if (!previous || (previous.unavailable && !unavailable)) displayEdges.set(key, { from, to, unavailable, displayOnly, ...(off ? { off } : {}) });
    };
    const graphSources = [...sources.values(), ...members.values()];
    const localSingles = graphSources.flatMap((node) => {
      const candidate = node.candidate;
      if (node.kind !== 'source' || !candidate || candidate.agentDeviceId || candidate.accountId || node.payg || below.has(node.id)) return [];
      const pool = pools.get(candidate.providerId);
      const account = pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
      if (!account || isUnusedDefaultAccount(account) || account.apiKey
        || account.status === 'signed-out' || account.status === 'unavailable') return [];
      const group = providerGroups[candidate.providerId];
      const groupMembers = group && withLocalProviderGroupAccounts(group, candidate.providerId).members;
      if (groupMembers && (groupMembers.length !== 1 || groupMembers[0]?.kind !== 'local'
        || groupMembers[0].providerId !== candidate.providerId)) return [];
      return [{ node, providerId: candidate.providerId, account, paused: Boolean(account.paused) }];
    });
    const localLeaves = new Map<string, string>();
    for (const [providerId, pool] of pools) {
      for (const account of pool.accounts) {
        const key = `${providerId}\u0000${account.id}`;
        if (account.accountKey && accounts.has(key)) localLeaves.set(account.accountKey, key);
      }
    }
    const deviceDetail = (devices: ReadonlyMap<string | null, string>) =>
      [devices.get(null), ...[...devices].flatMap(([id, name]) => id === null ? [] : [name])].filter(Boolean).join(' · ');
    const enabledSources = new Set([...unique.values()].flatMap(edge =>
      !edge.off && !edge.unavailable && all.get(edge.from)?.kind === 'route' ? [edge.to] : []));
    const singlePriority = (single: typeof localSingles[number]) =>
      single.paused ? 0 : enabledSources.has(single.node.id) ? 2 : 1;
    const singleByLogin = new Map<string, typeof localSingles[number]>();
    for (const single of localSingles) {
      const login = single.account.accountKey;
      if (!login) continue;
      const first = singleByLogin.get(login);
      if (!first || singlePriority(single) > singlePriority(first)) singleByLogin.set(login, single);
    }
    const displayByLogin = new Map<string, MapNode>();
    if (remoteGroupAccounts.size > 0) {
      const groupOnly = new Set<string>();
      for (const { node, candidate, accounts: members } of remoteGroupAccounts.values()) {
        node.scopedLeft = {};
        for (const { deviceId, providerId, account, index, left, model, unavailable } of members) {
          const login = account.accountKey;
          const firstLocal = login ? singleByLogin.get(login) : undefined;
          const known = login ? sameLogin.get(login) : undefined;
          const localKey = login ? localLeaves.get(login) : undefined;
          const names = namesOf({ agentKind: candidate.agentKind, providerId, model: model.id ?? candidate.model,
            ...(deviceId ? { agentDeviceId: deviceId } : {}) });
          const memberLocation = deviceId === null ? t('providerGroup.member.local') : names.location;
          const memberKey = deviceId === null ? `${providerId}\u0000${account.id}` : `${deviceId}\u0000${providerId}\u0000${account.id}`;
          let cell = (login ? displayByLogin.get(login) : undefined)
            ?? (localKey ? accounts.get(localKey) : undefined);
          if (!cell && firstLocal && !firstLocal.paused) {
            const { providerId: localId, account: localAccount } = firstLocal;
            cell = accountNode(`${localId}\u0000${localAccount.id}`, accountCell(localId, providerName(localId) ?? localId, localAccount, 0));
          }
          cell ??= (known ? accounts.get(known.key) : undefined) ?? accounts.get(memberKey);
          if (!cell) {
            const usage = account.usage;
            const quotaAccount = usage?.codex ? { ...account, usage: { ...usage, codex: { ...usage.codex, credits: null } } } : account;
            cell = accountNode(memberKey, () => ({
              ...accountCell(providerId, names.sourceName, quotaAccount, index, {
                ...(deviceId ? { agentDeviceId: deviceId } : {}),
              }, model)(),
              left,
            }));
            groupOnly.add(cell.id);
          }
          if (login) displayByLogin.set(login, cell);
          if (!cell.open) {
            const independent = known ? accounts.get(known.key) : undefined;
            Object.assign(cell, independent?.open ? { open: independent.open, openLabel: independent.openLabel }
              : openProvider({ providerId, ...(deviceId ? { agentDeviceId: deviceId } : {}) }, cell.name));
          }
          const quota = scopedCodexQuota(account, node.quotaModels ?? [model]);
          const remaining = quota?.left ?? left;
          if (groupOnly.has(cell.id) && remaining !== null) cell.left = Math.min(cell.left ?? remaining, remaining);
          const deviceNames = locations.get(cell.id) ?? new Map<string | null, string>();
          if ((localKey || (firstLocal && !firstLocal.paused)) && !deviceNames.has(null)) deviceNames.set(null, t('providerGroup.member.local'));
          if (known?.deviceId && known.location && known.key === cell.id.slice('account:'.length)) deviceNames.set(known.deviceId, known.location);
          if (memberLocation) deviceNames.set(deviceId, memberLocation);
          locations.set(cell.id, deviceNames);
          cell.detail = deviceDetail(deviceNames);
          if (remaining !== null) mergeScopedBalance(node, cell.id, remaining, quota?.exhausted);
          addDisplayEdge(node.id, cell.id, 'remoteGroup', unavailable);
        }
      }
      for (const [node, logins] of referenceGroupAccounts) {
        const scopedLeft = node.scopedLeft!;
        for (const [originalId, login] of logins) {
          const id = displayByLogin.get(login)?.id;
          const left = scopedLeft[originalId];
          if (!id || id === originalId || left === undefined) continue;
          mergeScopedBalance(node, id, left, node.scopedExhausted?.[originalId]);
        }
      }
    }
    const accountColumn = accounts.size > 0;
    const showDevice = [...accounts.values()].some(account => account.detail || locations.has(account.id));
    const localSourceAccounts = new Map<string, MapNode>();
    const displayedLocalAccounts = new Set<MapNode>();
    for (const { node, providerId, account, paused } of localSingles) {
      if (!accountColumn) {
        const identity = account.label?.trim() || account.identity?.trim();
        if (!node.detail && identity && !node.name.toLowerCase().includes(identity.toLowerCase())) node.detail = identity;
        continue;
      }
      const login = account.accountKey;
      const known = login ? sameLogin.get(login) : undefined;
      const existingKey = login ? localLeaves.get(login) ?? known?.key : undefined;
      const representative = (login ? singleByLogin.get(login) : undefined) ?? { node, providerId, account, paused };
      const localProviderId = representative.providerId;
      const representativeKey = `${localProviderId}\u0000${representative.account.id}`;
      const providerLabel = providerName(providerId) ?? node.name;
      const representativeLabel = providerName(localProviderId) ?? representative.node.name;
      const cell = (login ? displayByLogin.get(login) : undefined)
        ?? accounts.get(representativeKey)
        ?? (existingKey ? accounts.get(existingKey) : undefined)
        ?? accountNode(representativeKey, accountCell(localProviderId, representativeLabel, representative.account, 0));
      if (login) displayByLogin.set(login, cell);
      if (representative.node === node && singlePriority(representative) === 2 && cell.id !== nodeId('account', representativeKey)) {
        Object.assign(cell, openAccounts(localProviderId, representativeLabel));
      }
      const devices = locations.get(cell.id);
      if (devices) cell.detail = deviceDetail(devices);
      else if (showDevice && !cell.detail) cell.detail = t('providerGroup.member.local');
      const quota = paused ? undefined : accountEdgeUnavailable(account, providerId, providerLabel, undefined, scopeForNode(node));
      const left = sourceDisplayPercent(node);
      node.scopedLeft = left == null ? {} : { [cell.id]: left };
      if (node.subscriptionQuota) node.scopedExhausted = { [cell.id]: node.subscriptionQuota.exhausted };
      localSourceAccounts.set(node.id, cell);
      displayedLocalAccounts.add(cell);
      addDisplayEdge(node.id, cell.id, 'localAccount',
        paused ? t('settings.remoteControl.v2.providers.status.paused') : quota?.reason, paused);
    }
    for (const [reference, balances] of referenceSourceBalances) {
      for (const [sourceId, { left, exhausted }] of balances) {
        const account = localSourceAccounts.get(sourceId);
        if (!account) continue;
        if (left !== null) mergeScopedBalance(reference, account.id, left, exhausted);
      }
    }
    for (const node of all.values()) {
      if (node.kind === 'account' && node.left != null && node.poolSummary?.members.length === 1) {
        node.left = accountDisplayPercent(node.left, node.poolSummary.members[0]);
      }
      if (!node.scopedLeft || referenceSourceBalances.has(node)) continue;
      for (const member of node.poolSummary?.members ?? []) {
        const left = node.scopedLeft[member.id];
        if (left != null) node.scopedLeft[member.id] = accountDisplayPercent(left, member);
      }
    }
    const sourceRank = new Map(graphSources.map((node, index) => [node.id, index]));
    const accountRank = new Map<string, number>();
    const inheritViaRank = (id: string, rank: number) => {
      for (const { to } of below.get(id) ?? []) {
        if (!to.startsWith('via:') || (sourceRank.get(to) ?? Infinity) <= rank) continue;
        sourceRank.set(to, rank);
        inheritViaRank(to, rank);
      }
    };
    for (const [id, rank] of sourceRank) inheritViaRank(id, rank);
    for (const edge of [...unique.values(), ...displayEdges.values()]) {
      const rank = sourceRank.get(edge.from);
      if (rank !== undefined) accountRank.set(edge.to, Math.min(accountRank.get(edge.to) ?? rank, rank));
    }
    const rankOf = (node: MapNode) => accountRank.get(node.id) ?? graphSources.length;
    const originalOrder = new Map([...accounts.values()].map((account, index) => [account, index]));
    const compareRank = (a: MapNode, b: MapNode) => rankOf(a) - rankOf(b) || originalOrder.get(a)! - originalOrder.get(b)!;
    const orderedAccounts = [...accounts.values()].filter(account => !displayedLocalAccounts.has(account));
    for (const account of [...displayedLocalAccounts].sort(compareRank)) {
      const after = orderedAccounts.findIndex(other => compareRank(other, account) > 0);
      orderedAccounts.splice(after < 0 ? orderedAccounts.length : after, 0, account);
    }
    return {
      groups: [
        { key: 'model', title: providerNodes.length > 0 ? t('modelGroups.kinds.byModel') : t('modelGroups.routes'), routes,
          sources: [...withEngineWhenAmbiguous([...sources.values()], (candidate) => namesOf(candidate).harnessName), ...references.values()]
            .sort((a, b) => (placed.get(a.id) ?? 0) - (placed.get(b.id) ?? 0)) },
        { key: 'provider', title: routes.length > 0 ? t('modelGroups.kinds.byProvider') : t('modelGroups.routes'), routes: providerNodes,
          sources: [...members.values()] },
      ].filter((group) => group.routes.length > 0 || group.sources.length > 0),
      accounts: orderedAccounts,
      edges: [...unique.values(), ...backEdges, ...displayEdges.values()],
      nowMs: now,
      nextQuotaResetAtMs,
    };
}

const NO_DECISIONS: readonly ModelGroupDecision[] = [];

export function useRelationGraphData(
  config: ModelGroupsConfig,
  decisions: readonly ModelGroupDecision[] = NO_DECISIONS,
  { enabled = true, refreshKey = null, onlyProviders, standalonePickedAccounts, extraStandalone, sharedLive, passiveQuota = false, quotaActive = true }: {
    enabled?: boolean;
    refreshKey?: unknown;
    onlyProviders?: readonly string[];
    standalonePickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
    sharedLive?: LiveSourceQuota;
    extraStandalone?: readonly StandaloneProvider[];
    passiveQuota?: boolean;
    quotaActive?: boolean;
  } = {},
) {
  const userRoutes = useMemo(() => config.routes.filter((route) => !route.parent), [config]);
  const providerRoutes = useMemo(() => visibleProviderRoutes(config), [config]);
  const candidates = useMemo(() => [
    ...config.routes.flatMap((route) => route.candidates),
    ...decisions.flatMap((item) => decisionCandidate(item) ?? []),
  ], [config, decisions]);
  const namesOf = useModelGroupCandidateNames(candidates, { includeRemoteCatalog: true });
  const probes = useMemo(() => (enabled ? quotaProbes(userRoutes, providerRoutes) : []), [enabled, userRoutes, providerRoutes]);
  const ownLive = useLiveSourceQuota(sharedLive ? [] : probes, refreshKey, passiveQuota);
  const live = sharedLive ?? ownLive;

  const { providers, loading, loadFailed } = useRouteProviders();
  const engines = useRoutePluginEngines();
  const groupsState = useRouteProviderGroupsState();
  const providerGroups = groupsState.groups;
  const localUsable = useMemo(() => providers.filter((provider) => provider.connected && !provider.suspended && !provider.removed
    && !provider.subscriptionPoolAlias), [providers]);
  const localPooled = useMemo(() => localUsable.filter((provider) => !!provider.subscriptionAccountPool
    || (provider.subscriptionAccountKeys?.length ?? 0) >= 2), [localUsable]);
  const providerName = useCallback(
    (id: string) => providers.find((provider) => provider.id === id)?.name
      ?? engines.find((engine) => engine.providerId === id)?.name
      ?? null,
    [providers, engines],
  );
  const payAsYouGo = useCallback<RelationGraphInput['payAsYouGo']>((id, agent) => isPayAsYouGoProvider(providers.find((provider) => provider.id === id), agent === 'cc' ? 'claude-code' : agent), [providers]);
  const pooledEngines = useMemo(() => engines.filter((engine) => engine.accounts && !engine.suspended), [engines]);
  const onlyKey = onlyProviders ? onlyProviders.join('\n') : null;
  const target = useModelGroupsTarget();
  const selfDeviceId = useCurrentAuthDeviceId();
  const { devices } = useRouteDevices();
  const routeCandidates = useMemo(() => [...userRoutes, ...providerRoutes.flatMap((item) => item.children)]
    .flatMap((route) => route.candidates), [userRoutes, providerRoutes]);
  const remoteGroups = useMemo<RemoteGroupQuotaMembers>(() => {
    const groups = new Map<string, RemoteGroupQuotaMember[]>();
    if (!enabled || target) return groups;
    for (const candidate of routeCandidates) {
      const deviceId = candidate.agentDeviceId;
      if (candidate.agentKind === 'acp' || !isRemoteGroupComputer(deviceId, selfDeviceId)) continue;
      const names = namesOf(candidate);
      const catalog = names.remoteCatalog;
      const provider = catalog?.providers.find((item) => item.id === candidate.providerId) ?? names.provider;
      if (!provider || provider.removed || provider.remoteInvocationEnabled === false) continue;
      const group = remoteProviderGroupOf(provider);
      if (!group) continue;
      const members = new Map<string, RemoteGroupQuotaMember>();
      if (!catalog?.retained) {
        for (const member of group.members) {
          if (member.paused || member.kind === 'share') continue;
          const memberDevice = member.kind === 'local' ? deviceId : member.agentDeviceId;
          const { providerId } = member;
          if (memberDevice && memberDevice === selfDeviceId) {
            members.set(providerId, { deviceId: null, providerId });
          } else if (isRemoteGroupComputer(memberDevice, selfDeviceId)) {
            members.set(remoteAccountPoolKey({ deviceId: memberDevice, providerId }), { deviceId: memberDevice, providerId });
          }
        }
      }
      groups.set(remoteAccountPoolKey({ deviceId, providerId: candidate.providerId }), [...members.values()]);
    }
    return groups;
  }, [enabled, target, selfDeviceId, routeCandidates, namesOf]);
  const memberDevices = useMemo(() => {
    const wanted = new Set([...remoteGroups.values()].flatMap((members) => members.map((member) => member.deviceId)));
    return (devices ?? []).flatMap(({ deviceId }) => wanted.has(deviceId) ? [deviceId] : []);
  }, [devices, remoteGroups]);
  const memberCatalogs = useRouteDevicesProviders(memberDevices, { retainDisplaySnapshot: true });
  const remoteGroupQuotaMembers = useMemo<RemoteGroupQuotaMembers>(() => new Map(
    [...remoteGroups].map(([key, members]) => [key, members.filter(({ deviceId, providerId }) => {
      if (deviceId === null) return isOpenAiSubscriptionProvider(localUsable.find((item) => item.id === providerId));
      if (!memberDevices.includes(deviceId)) return false;
      const catalog = memberCatalogs.get(deviceId);
      const provider = catalog?.retained ? undefined : catalog?.providers.find((item) => item.id === providerId);
      return Boolean(provider?.connected && !provider.removed && !provider.suspended && !provider.subscriptionPoolAlias
        && provider.remoteInvocationEnabled !== false && isSameAccountRemoteOpenAiSubscription(deviceId, provider));
    })]),
  ), [remoteGroups, localUsable, memberDevices, memberCatalogs]);
  const remoteGroupLocalPoolIds = useMemo(() => [...remoteGroupQuotaMembers.values()].flatMap((members) =>
    members.flatMap(({ deviceId, providerId }) => deviceId === null ? [providerId] : [])), [remoteGroupQuotaMembers]);
  const poolIds = useMemo(() => {
    if (!enabled) return [];
    const ids = [...new Set([
      ...remoteGroupLocalPoolIds,
      ...localPooled.map((provider) => provider.id),
      ...localUsable.filter((provider) => !isPayAsYouGoProvider(provider) &&
        config.routes.some((route) => route.candidates.some((candidate) =>
          candidate.agentKind === 'codex' && !candidate.agentDeviceId && candidate.providerId === provider.id)) &&
        (isSubscriptionProvider(provider.id) || !!provider.subscriptionAccountKeys?.length)).map((provider) => provider.id),
      ...pooledEngines.map((engine) => engine.providerId),
      ...(standalonePickedAccounts ? [...standalonePickedAccounts.keys()] : []),
      ...(passiveQuota ? localUsable.filter((provider) => isSubscriptionProvider(provider.id)).map((provider) => provider.id) : []),
    ])];
    if (onlyKey === null) return ids;
    const wanted = new Set([...remoteGroupLocalPoolIds, ...onlyKey.split('\n'), ...config.routes.flatMap((route) => route.candidates)
      .filter((candidate) => !candidate.agentDeviceId).map((candidate) => candidate.providerId)]);
    for (const id of [...wanted]) {
      for (const member of providerGroups[id]?.members ?? []) if (member.kind === 'local') wanted.add(member.providerId);
    }
    return ids.filter((id) => wanted.has(id));
  }, [enabled, localPooled, pooledEngines, standalonePickedAccounts, passiveQuota, localUsable, onlyKey, config, providerGroups, remoteGroupLocalPoolIds]);
  const pools = useRouteAccountPools(poolIds, passiveQuota ? refreshKey : null, quotaActive);
  const remoteTargets = useMemo((): RemoteAccountPoolTarget[] => {
    const out: RemoteAccountPoolTarget[] = [];
    if (!enabled) return out;
    const only = onlyKey === null ? null : new Set(onlyKey.split('\n'));
    for (const members of remoteGroupQuotaMembers.values()) {
      for (const { deviceId, providerId } of members) if (deviceId) out.push({ deviceId, providerId });
    }
    for (const candidate of routeCandidates) {
      if (!candidate.agentDeviceId || isProviderShareAgentDeviceId(candidate.agentDeviceId)
        || remoteGroupQuotaMembers.has(remoteAccountPoolKey({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId }))) continue;
      if (candidate.agentKind === 'acp') {
        const names = namesOf(candidate);
        if (names.known && names.pluginEngine?.accounts) {
          out.push({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId });
        }
        continue;
      }
      const view = namesOf(candidate).provider;
      const isXai = candidate.providerId === 'xai' || view?.auth?.native === 'xai';
      if (!isXai && (isSubscriptionProvider(candidate.providerId) || view?.subscriptionAccountPool || view?.subscriptionPool
        || (view?.subscriptionAccountKeys?.length ?? 0) > 0)) out.push({ deviceId: candidate.agentDeviceId, providerId: candidate.providerId });
    }
    for (const provider of localUsable) {
      if (only && !only.has(provider.id) && !config.routes.some((route) => route.candidates.some((candidate) => !candidate.agentDeviceId && candidate.providerId === provider.id))) continue;
      for (const member of providerGroups[provider.id]?.members ?? []) {
        if (member.kind === 'device' && member.agentDeviceId) out.push({ deviceId: member.agentDeviceId, providerId: member.providerId });
      }
    }
    return [...new Map(out.map((target) => [remoteAccountPoolKey(target), target])).values()];
  }, [enabled, onlyKey, config, routeCandidates, remoteGroupQuotaMembers, namesOf, localUsable, providerGroups]);
  const remotePools = useRemoteProviderAccountPools(remoteTargets, quotaActive);
  const shareIds = useMemo(() => (enabled ? [
    ...[...userRoutes, ...providerRoutes.flatMap((item) => item.children)]
      .flatMap((route) => route.candidates)
      .flatMap((candidate) => providerShareIdOfAgentDeviceId(candidate.agentDeviceId) ?? []),
    ...(extraStandalone ?? []).flatMap((item) => providerShareIdOfAgentDeviceId(item.agentDeviceId) ?? []),
  ] : []), [enabled, userRoutes, providerRoutes, extraStandalone]);
  const shareQuota = useShareQuotaAccounts(shareIds, quotaActive);
  const standalone = useMemo((): StandaloneProvider[] => {
    const inRoute = new Set((config.sourceRoutes ?? []).filter((route) => !route.hidden)
      .flatMap((route) => route.sources.filter((source) => isMergedRouteSource(source) && !source.agentDeviceId).map((source) => source.providerId)));
    const only = onlyKey === null ? null : new Set(onlyKey.split('\n'));
    const wanted = (id: string) => !inRoute.has(id) && (!only || only.has(id));
    return [
      ...localUsable.filter((provider) => wanted(provider.id)
        && (localPooled.includes(provider) || !!providerGroups[provider.id] || !!standalonePickedAccounts?.has(provider.id)))
        .map((provider) => ({
          providerId: provider.id,
          name: provider.name,
          ...(standalonePickedAccounts?.get(provider.id) ? { pickedAccounts: standalonePickedAccounts.get(provider.id) } : {}),
        })),
      ...pooledEngines.filter((engine) => wanted(engine.providerId))
        .map((engine) => ({
          providerId: engine.providerId,
          name: engine.name,
          ...(standalonePickedAccounts?.get(engine.providerId) ? { pickedAccounts: standalonePickedAccounts.get(engine.providerId) } : {}),
        })),
      ...(only === null ? (extraStandalone ?? []) : []),
    ];
  }, [localUsable, localPooled, pooledEngines, providerGroups, standalonePickedAccounts, extraStandalone, config.sourceRoutes, onlyKey]);
  const standaloneShown = standalone.some((item) => {
    if (item.agentDeviceId) return true;
    if (item.pickedAccounts) {
      return (pools.get(item.providerId)?.accounts ?? []).filter((account) => item.pickedAccounts!.has(account.id)).length >= 2;
    }
    const group = providerGroups[item.providerId];
    return (group ? withLocalProviderGroupAccounts(group, item.providerId).members.length >= 2 : false)
      || (pools.get(item.providerId)?.accounts.length ?? 0) >= 2;
  });
  return {
    userRoutes, providerRoutes, namesOf, live, providers, engines, providerGroups, providerName, payAsYouGo,
    pools, remotePools, remoteGroupQuotaMembers, shareQuota, standalone, standaloneShown,
    balancesReady: !loading && !loadFailed && groupsState.ready && !groupsState.loading && !groupsState.failed
      && !providers.some((provider) => provider.subscriptionReadUnavailable && !provider.suspended && !provider.removed)
      && standalone.every(({ providerId }) => pools.has(providerId) || (!!providerGroups[providerId] && !poolIds.includes(providerId))),
  };
}

export interface RouteBalance {
  name: string;
  left: number | null;
  usageCard: UsageCardAccount | null;
  resetSoon: readonly ResetSoonAccount[];
  pool?: WeightedQuotaPoolResult | null;
}
export function routeBalanceSignature(balance: RouteBalance | null | undefined): string {
  if (!balance) return '';
  const card = balance.usageCard;
  const pool = balance.pool;
  return JSON.stringify([
    balance.name, balance.left, balance.resetSoon,
    pool ? [
      pool.usableNowPercent,
      pool.cycleRemainingPercent,
      pool.lockedByShortPercent,
      pool.shortThrottled,
      pool.hasWeightedCapacity,
      pool.totalRemainingTokens,
      pool.totalFullTokens,
      pool.totalUsableTokens,
      pool.recovery.waves.map((wave) => [wave.atMs, wave.kind, wave.deltaPercent, wave.projectedPercent, wave.deltaTokens]),
      pool.members.map((member) => [
        member.id, member.sharePercent, Math.round(member.usableNowPercent), Math.round(member.cycleRemainingPercent),
        member.mainWindow?.resetsAtMs ?? null, member.shortWindow?.resetsAtMs ?? null,
      ]),
    ] : null,
    card ? [card.title, card.identity, card.emptyText, card.details, card.notices, card.expiring,
      card.windows.map((row) => [
        row.key, row.title, row.window.utilization, row.window.resetsAt, row.detail,
        row.sharePercent ?? null, row.cycleRemainingPercent ?? null,
      ])] : null,
  ]);
}
const NO_ICON = () => null;
const NO_OPEN = () => {};
const EMPTY_CONFIG: ModelGroupsConfig = { routes: [] };

export const routeBalanceKey = (routeId: string): string => nodeId('route', routeId);
export const referenceBalanceKey = (candidate: CandidateRef): string => nodeId('source', modelGroupCandidateKey(candidate));
export const standaloneBalanceKey = (providerId: string): string => nodeId('route', `standalone\u0000${providerId}`);

export function useRouteBalancesState(
  config: ModelGroupsConfig | null | undefined,
  { enabled = true, refreshKey = null, onlyProviders, standalonePickedAccounts, scopedModel = null, passiveQuota = false }: {
    enabled?: boolean;
    refreshKey?: unknown;
    onlyProviders?: readonly string[];
    standalonePickedAccounts?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
    scopedModel?: PluginQuotaModelRef | null;
    passiveQuota?: boolean;
  } = {},
) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const on = enabled && !!config;
  const data = useRelationGraphData(on ? config : EMPTY_CONFIG, NO_DECISIONS, {
    enabled: on, refreshKey, passiveQuota,
    ...(onlyProviders ? { onlyProviders } : {}),
    ...(standalonePickedAccounts ? { standalonePickedAccounts } : {}),
  });
  const { userRoutes, providerRoutes, standalone, pools, remotePools, remoteGroupQuotaMembers, shareQuota, providerGroups, providerName, payAsYouGo, namesOf, live } = data;
  const balances = useMemo(() => {
    const out = new Map<string, RouteBalance>();
    if (!on) return out;
    const graph = buildRelationGraph({
      userRoutes, providerRoutes, standalone, pools, remotePools, remoteGroupQuotaMembers, shareQuota, providerGroups, providerName, payAsYouGo, namesOf,
      providerIcon: NO_ICON, decisions: NO_DECISIONS, liveQuota: live.quota, liveNames: live.names,
      onOpenRoute: NO_OPEN, providerOpener: null, scopedModel, t, locale,
    });
    for (const group of graph.groups) {
      for (const node of group.routes) {
        out.set(node.id, {
          name: node.name,
          left: node.left ?? null,
          usageCard: node.usageCard ?? null,
          resetSoon: node.resetSoon ?? [],
          ...(node.poolSummary ? { pool: node.poolSummary } : {}),
        });
      }
      for (const node of group.sources) {
        if (!node.sameAs) continue;
        out.set(node.id, {
          name: node.name,
          left: node.left ?? null,
          usageCard: node.usageCard ?? null,
          resetSoon: node.resetSoon ?? [],
          ...(node.poolSummary ? { pool: node.poolSummary } : {}),
        });
      }
    }
    return out;
  }, [on, userRoutes, providerRoutes, standalone, pools, remotePools, remoteGroupQuotaMembers, shareQuota, providerGroups, providerName, payAsYouGo, namesOf, live, scopedModel, t, locale]);
  return { balances, ready: data.balancesReady };
}

export function useRouteBalances(...args: Parameters<typeof useRouteBalancesState>): ReadonlyMap<string, RouteBalance> {
  return useRouteBalancesState(...args).balances;
}

export function useSelectionBalance(
  config: ModelGroupsConfig | null | undefined,
  selection: { routeId?: string | null; providerId?: string | null; modelId?: string | null; modelName?: string | null },
  options: { enabled?: boolean; refreshKey?: unknown } = {},
): RouteBalance | null {
  const { routeId = null, providerId = null, modelId = null, modelName = null } = selection;
  const scoped = useMemo(() => {
    const route = routeId ? config?.routes.find((item) => item.id === routeId) : undefined;
    if (config && route) {
      const parentId = route.parent?.id;
      if (parentId) {
        const parentRoute = (config.sourceRoutes ?? []).find((item) => item.id === parentId && !item.hidden);
        if (parentRoute && route.candidates.length > 0) {
          const effectiveModelId = route.candidates[0]?.model || modelId || null;
          const scopedModel: PluginQuotaModelRef | null = effectiveModelId
            ? { id: effectiveModelId, displayName: route.name }
            : (route.name ? { id: route.name, displayName: route.name } : null);
          const title = `${route.name} · ${parentRoute.name}`;
          const distinct = new Set(route.candidates.map((item) => `${item.agentDeviceId ?? ''}\u0000${item.providerId}`));
          const onlyLocal = distinct.size === 1 && !route.candidates[0]!.agentDeviceId ? route.candidates[0]!.providerId : null;
          if (onlyLocal) {
            if (route.candidates.some((item) => !!item.accountId)) {
              const offSources = new Set(parentRoute.sources.filter((item) => item.off).map(memberKey));
              const picked = new Map<string, boolean>();
              for (const item of route.candidates) {
                if (!item.accountId) continue;
                const isOff = item.off === true || offSources.has(memberKey(item));
                picked.set(item.accountId, isOff && picked.get(item.accountId) !== false);
              }
              if (picked.size < 2) return null;
              return {
                key: standaloneBalanceKey(onlyLocal),
                onlyProviders: [onlyLocal],
                config: EMPTY_CONFIG,
                standalonePickedAccounts: new Map<string, ReadonlyMap<string, boolean>>([[onlyLocal, picked]]),
                scopedModel,
                title,
                modelTitlePrefix: null as string | null,
              };
            }
            return {
              key: standaloneBalanceKey(onlyLocal),
              onlyProviders: [onlyLocal],
              config: EMPTY_CONFIG,
              standalonePickedAccounts: undefined,
              scopedModel,
              title,
              modelTitlePrefix: null as string | null,
            };
          }
          return {
            key: routeBalanceKey(parentId),
            onlyProviders: [] as string[],
            config: {
              ...config,
              routes: [route],
              sourceRoutes: [parentRoute],
            },
            standalonePickedAccounts: undefined,
            scopedModel,
            title,
            modelTitlePrefix: null as string | null,
          };
        }
      } else {
        const mergedIds = new Set(route.candidates.flatMap((item) => (item.merged ? [item.merged.id] : [])));
        const mergedSourceRoutes = (config.sourceRoutes ?? []).filter((item) => !item.hidden && mergedIds.has(item.id));
        const mergedChildren = config.routes.filter((item) => item.parent && mergedIds.has(item.parent.id)
          && route.candidates.some((candidate) => candidate.merged?.id === item.parent!.id
            && (item.parent!.model ?? item.id) === candidate.merged.model));
        return {
          key: routeBalanceKey(route.id),
          onlyProviders: [] as string[],
          config: { ...config, routes: [route, ...mergedChildren], sourceRoutes: mergedSourceRoutes },
          standalonePickedAccounts: undefined,
          scopedModel: null as PluginQuotaModelRef | null,
          title: null as string | null,
          modelTitlePrefix: null as string | null,
        };
      }
    }
    if (!providerId) return null;
    const scopedModel: PluginQuotaModelRef | null = modelId
      ? { id: modelId, ...(modelName ? { displayName: modelName } : {}) }
      : null;
    return {
      key: standaloneBalanceKey(providerId),
      onlyProviders: [providerId],
      config: EMPTY_CONFIG,
      standalonePickedAccounts: undefined,
      scopedModel,
      title: null as string | null,
      modelTitlePrefix: modelName || null,
    };
  }, [config, routeId, providerId, modelId, modelName]);
  const balances = useRouteBalances(scoped?.config, {
    enabled: (options.enabled ?? true) && !!scoped,
    refreshKey: options.refreshKey,
    passiveQuota: true,
    onlyProviders: scoped?.onlyProviders,
    standalonePickedAccounts: scoped?.standalonePickedAccounts,
    scopedModel: scoped?.scopedModel ?? null,
  });
  const found = scoped ? balances.get(scoped.key) ?? null : null;
  return useMemo(() => {
    if (!found || !scoped) return null;
    const title = scoped.title
      ?? (scoped.modelTitlePrefix && found.name !== scoped.modelTitlePrefix
        ? `${scoped.modelTitlePrefix} · ${found.name}`
        : found.name);
    if (title === found.name && (!found.usageCard || found.usageCard.title === title)) return found;
    return {
      ...found,
      name: title,
      usageCard: found.usageCard ? { ...found.usageCard, title } : null,
    };
  }, [found, scoped]);
}
