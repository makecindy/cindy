import { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { stripCodexGatewayWirePrefix } from '@cindy/model-providers/classification';
import { fallbackSourceIdForCreditsCheck, type ProviderView } from '@cindy/model-providers/registry';
import { sameModelKey } from '@cindy/model-providers/model-identity';

import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import type { MobileMakerTransport as MakerTransport } from '@/device-link/mobileMakerTransport';
import type { ProviderShareCatalogEntry } from '@/device-link/providerShareCatalogCache';
import * as selfHostedRelayRouting from '@/device-link/selfHostedRelayRouting';
import { MODEL_GROUP_EFFORTS, type CompanionModelGroup } from './companionProfileData';
import {
  coldStartRelayKey,
  getColdStartScope,
  getColdStartValue,
  putColdStartValue,
  subscribeColdStart,
} from './mobileColdStartCache';
import type { NewSessionDraft } from './newSession';
import {
  parseHostModelGroupsPayload,
  type HostModelGroupsPayload,
} from './sourceRouteProviders';
import type { RemoteSessionModelGroupBinding } from './types';
import type { UnifiedMobileModelGroupOptions, UnifiedMobileModelGroupQuickEffort } from './UnifiedModelPickerSheet';

export type HostModelGroup = CompanionModelGroup;
export type { HostModelGroupsPayload } from './sourceRouteProviders';

const REREAD_MS = 15_000;
const UNSUPPORTED_REREAD_MS = 5 * 60_000;
const BIND_AWAIT_BUDGET_MS = 2_000;

interface CacheEntry {
  payload: HostModelGroupsPayload | null;
  unsupported: boolean;
  readAt: number | null;
  generation: number;
  lastReconnectEpoch?: number;
  pending?: { generation: number; promise: Promise<boolean> };
  readers: Map<() => void, ModelGroupsTransport>;
}

const getMobileAuthOwner = () => authOwnerGeneration.getMobileAuthOwner();
const isMobileAuthOwnerCurrent = (owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>) =>
  authOwnerGeneration.isMobileAuthOwnerCurrent(owner);
const subscribeMobileAuthOwnerSafe = (listener: () => void): (() => void) => {
  try {
    const subscribe = authOwnerGeneration.subscribeMobileAuthOwner;
    return typeof subscribe === 'function' ? subscribe(listener) : () => {};
  } catch {
    return () => {};
  }
};
const getActiveRelaySafe = () => {
  try {
    return typeof selfHostedRelayRouting.getActiveSelfHostedRelay === 'function'
      ? selfHostedRelayRouting.getActiveSelfHostedRelay()
      : null;
  } catch {
    return null;
  }
};
const getRelayGenerationSafe = (): number => {
  try {
    return typeof selfHostedRelayRouting.getSelfHostedRelayRouteGeneration === 'function'
      ? selfHostedRelayRouting.getSelfHostedRelayRouteGeneration()
      : 0;
  } catch {
    return 0;
  }
};
const subscribeRelaySafe = (listener: () => void): (() => void) => {
  try {
    const subscribe = selfHostedRelayRouting.subscribeSelfHostedRelayRoute;
    return typeof subscribe === 'function' ? subscribe(listener) : () => {};
  } catch {
    return () => {};
  }
};

const cache = new Map<string, CacheEntry>();
const diskStateCache = new WeakMap<HostModelGroupsPayload, HostModelGroupsState>();
subscribeMobileAuthOwnerSafe(() => cache.clear());
subscribeRelaySafe(() => cache.clear());

function cacheKey(deviceId: string): string | null {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey || owner.switching) return null;
  const relayKey = coldStartRelayKey(getActiveRelaySafe());
  const relayGeneration = getRelayGenerationSafe();
  return `${owner.accountKey}\u0000${owner.generation}\u0000${relayKey}\u0000${relayGeneration}\u0000${deviceId}`;
}

function canUseColdStartModelGroups(): boolean {
  const scope = getColdStartScope();
  if (!scope) return false;
  const owner = getMobileAuthOwner();
  if (!owner.accountKey || owner.switching) return false;
  return scope.accountKey === owner.accountKey && scope.relayKey === coldStartRelayKey(getActiveRelaySafe());
}

function diskModelGroupsPayload(deviceId: string): HostModelGroupsPayload | null {
  if (!canUseColdStartModelGroups()) return null;
  return getColdStartValue('modelGroups', deviceId);
}

function diskStateFor(payload: HostModelGroupsPayload): HostModelGroupsState {
  const existing = diskStateCache.get(payload);
  if (existing) return existing;
  const state: HostModelGroupsState = Object.freeze({ payload, unsupported: false });
  diskStateCache.set(payload, state);
  return state;
}

export function clearHostModelGroupsCache(): void {
  cache.clear();
}

export function resetHostModelGroupsCacheForTests(): void {
  cache.clear();
}

type ModelGroupsTransport = Pick<MakerTransport, 'listModelGroups'>;

function entryFor(key: string): CacheEntry {
  let entry = cache.get(key);
  if (!entry) {
    entry = { payload: null, unsupported: false, readAt: null, generation: 0, readers: new Map() };
    cache.set(key, entry);
  }
  return entry;
}

function cachedEntry(deviceId: string): CacheEntry | undefined {
  const key = cacheKey(deviceId);
  return key ? cache.get(key) : undefined;
}

function markStale(entry: CacheEntry): void {
  entry.generation++;
  entry.readAt = null;
}

export function markHostModelGroupsStale(deviceId: string): void {
  const entry = cachedEntry(deviceId);
  if (entry) markStale(entry);
}

export function evictHostModelGroups(deviceId: string): void {
  if (canUseColdStartModelGroups()) {
    putColdStartValue('modelGroups', deviceId, null);
  }
  const entry = cachedEntry(deviceId);
  if (!entry) return;
  markStale(entry);
  if (!entry.payload && !entry.unsupported) return;
  entry.payload = null;
  entry.unsupported = false;
  for (const notify of entry.readers.keys()) notify();
}

export function hasHostModelGroupsConsumers(deviceId: string): boolean {
  return !!cachedEntry(deviceId)?.readers.size;
}

export function observedHostModelGroupDeviceIds(): string[] {
  const prefix = cacheKey('');
  if (!prefix) return [];
  return [...cache].filter(([key, entry]) => key.startsWith(prefix) && entry.readers.size > 0)
    .map(([key]) => key.slice(prefix.length));
}

export function refreshObservedHostModelGroups(deviceId: string, canRead: () => boolean): Promise<boolean> {
  const entry = cachedEntry(deviceId);
  const maker = entry?.readers.values().next().value;
  return maker && entry && canRead()
    ? readHostModelGroups(deviceId, maker, () => entry.readers.size > 0 && canRead())
    : Promise.resolve(false);
}

export function readHostModelGroups(deviceId: string, maker: ModelGroupsTransport, wanted = () => true): Promise<boolean> {
  if (typeof maker?.listModelGroups !== 'function') return Promise.resolve(false);
  const key = cacheKey(deviceId);
  if (!key) return Promise.resolve(false);
  const owner = getMobileAuthOwner();
  const capturedRelayGeneration = getRelayGenerationSafe();
  const entry = entryFor(key);
  const generation = entry.generation;
  const pending = entry.pending;
  if (pending) {
    if (pending.generation === generation) return pending.promise;
    return pending.promise.then(() =>
      isMobileAuthOwnerCurrent(owner)
      && getRelayGenerationSafe() === capturedRelayGeneration
      && entry.generation === generation
      && cache.get(key) === entry
      && wanted()
        ? readHostModelGroups(deviceId, maker, wanted)
        : false);
  }
  const reuseFor = entry.unsupported ? UNSUPPORTED_REREAD_MS : REREAD_MS;
  if (entry.readAt !== null && Date.now() - entry.readAt < reuseFor) return Promise.resolve(false);
  const run = maker.listModelGroups()
    .then((raw) => {
      if (
        !isMobileAuthOwnerCurrent(owner)
        || getRelayGenerationSafe() !== capturedRelayGeneration
        || entry.generation !== generation
        || cache.get(key) !== entry
      ) return false;
      const payload = raw === null ? null : parseHostModelGroupsPayload(raw);
      if (raw !== null && !payload) return false;
      entry.payload = payload;
      entry.unsupported = raw === null;
      entry.readAt = Date.now();
      if (canUseColdStartModelGroups()) {
        putColdStartValue('modelGroups', deviceId, payload);
      }
      for (const notify of entry.readers.keys()) notify();
      return true;
    })
    .catch(() => false)
    .finally(() => { entry.pending = undefined; });
  entry.pending = { generation, promise: run };
  return run;
}

export function watchMissingHostModelGroup(
  deviceId: string, maker: ModelGroupsTransport, groupId: string, wanted: () => boolean, onMissing: () => void,
): () => void {
  const entry = cachedEntry(deviceId);
  if (!wanted() || !entry?.payload || entry.payload.groups.some(group => group.id === groupId)) return () => {};
  const current = () => entry.readers.has(notify) && cachedEntry(deviceId) === entry && wanted();
  const notify = () => {
    if (!current() || !entry.payload) return;
    stop();
    if (!entry.payload.groups.some(group => group.id === groupId)) onMissing();
  };
  const stop = () => { entry.readers.delete(notify); };
  entry.readers.set(notify, maker);
  markStale(entry);
  void readHostModelGroups(deviceId, maker, current).then((read) => {
    if (!read && current()) return readHostModelGroups(deviceId, maker, current);
  });
  return stop;
}

type HostModelGroupsState = Pick<CacheEntry, 'payload' | 'unsupported'>;

const UNREAD_MODEL_GROUPS: HostModelGroupsState = Object.freeze({ payload: null, unsupported: false });

export function useHostModelGroupsState(
  deviceId: string | null | undefined,
  maker: ModelGroupsTransport | null | undefined,
  enabled: boolean,
  connectionEpoch?: number,
): HostModelGroupsState {
  const [, setVersion] = useState(0);
  const [ownerGeneration, setOwnerGeneration] = useState(() => getMobileAuthOwner().generation);
  const [relayGeneration, setRelayGeneration] = useState(() => getRelayGenerationSafe());
  const lastFetchedConnectionRef = useRef<{ deviceId: string; epoch: number | undefined } | null>(null);
  useEffect(() => subscribeMobileAuthOwnerSafe(() => setOwnerGeneration(getMobileAuthOwner().generation)), []);
  useEffect(() => subscribeRelaySafe(() => setRelayGeneration(getRelayGenerationSafe())), []);
  useEffect(() => subscribeColdStart(() => setVersion((value) => value + 1)), []);
  useEffect(() => {
    if (!enabled || !deviceId || !maker || typeof maker.listModelGroups !== 'function') return;
    const key = cacheKey(deviceId);
    if (!key) return;
    const entry = entryFor(key);
    const prev = lastFetchedConnectionRef.current;
    const reconnected =
      prev !== null
      && prev.deviceId === deviceId
      && prev.epoch !== undefined
      && connectionEpoch !== undefined
      && prev.epoch !== connectionEpoch;
    lastFetchedConnectionRef.current = { deviceId, epoch: connectionEpoch };
    if (reconnected && entry.lastReconnectEpoch !== connectionEpoch) {
      entry.lastReconnectEpoch = connectionEpoch;
      markStale(entry);
    }
    const notify = () => setVersion((value) => value + 1);
    entry.readers.set(notify, maker);
    void readHostModelGroups(deviceId, maker, () => entry.readers.has(notify));
    return () => { entry.readers.delete(notify); };
  }, [enabled, deviceId, maker, ownerGeneration, relayGeneration, connectionEpoch]);
  const key = enabled && deviceId ? cacheKey(deviceId) : null;
  const entry = key ? cache.get(key) : undefined;
  if (entry) {
    if (entry.payload || entry.unsupported || entry.readAt !== null) return entry;
    const disk = deviceId ? diskModelGroupsPayload(deviceId) : null;
    return disk ? diskStateFor(disk) : entry;
  }
  if (key && deviceId) {
    const disk = diskModelGroupsPayload(deviceId);
    if (disk) return diskStateFor(disk);
  }
  return UNREAD_MODEL_GROUPS;
}

export function useHostModelGroupsPayload(
  deviceId: string | null | undefined,
  maker: ModelGroupsTransport | null | undefined,
  enabled: boolean,
  connectionEpoch?: number,
): HostModelGroupsPayload | null {
  return useHostModelGroupsState(deviceId, maker, enabled, connectionEpoch).payload;
}

export function useHostModelGroups(
  deviceId: string | null | undefined,
  maker: ModelGroupsTransport | null | undefined,
  enabled: boolean,
  connectionEpoch?: number,
): HostModelGroup[] | null {
  return useHostModelGroupsPayload(deviceId, maker, enabled, connectionEpoch)?.groups ?? null;
}

export function cachedHostModelGroupsPayload(deviceId: string): HostModelGroupsPayload | null {
  const entry = cachedEntry(deviceId);
  if (entry) {
    if (entry.unsupported) return null;
    if (entry.payload || entry.readAt !== null) return entry.payload;
    return diskModelGroupsPayload(deviceId);
  }
  return cacheKey(deviceId) ? diskModelGroupsPayload(deviceId) : null;
}

export function cachedHostModelGroups(deviceId: string): HostModelGroup[] | null {
  return cachedHostModelGroupsPayload(deviceId)?.groups ?? null;
}

export function hostModelGroupDefaultEffort(group: HostModelGroup): string {
  return group.routeEffort ?? group.effort ?? 'medium';
}

export function pendingMergedRouteEffort(
  supported: readonly string[],
  defaultEffort: string | null,
  deferredEffort?: string,
) {
  const effort = deferredEffort
    || (defaultEffort && supported.includes(defaultEffort) ? defaultEffort : supported[0])
    || null;
  return {
    displayEffort: effort,
    checkedEffort: effort && supported.includes(effort) ? effort : null,
  };
}

function hostModelGroupHasSourceOverrides(group: HostModelGroup): boolean {
  const routeDefault = hostModelGroupDefaultEffort(group);
  return group.candidateEfforts?.some(candidate => candidate.effort !== routeDefault) === true;
}

export function modelGroupTaskEffortOverride(group: HostModelGroup, effort: string): string | undefined {
  return effort === hostModelGroupDefaultEffort(group) && !hostModelGroupHasSourceOverrides(group) ? undefined : effort;
}

export function buildModelGroupTaskQuickEffort(
  group: HostModelGroup,
  taskEffort: string | null | undefined,
  t: TFunction,
  setTaskEffort: (effort: string | undefined) => void,
  hint: string,
): UnifiedMobileModelGroupQuickEffort {
  const routeDefault = hostModelGroupDefaultEffort(group);
  const override = MODEL_GROUP_EFFORTS.find(level => level === taskEffort);
  const effort = override ?? routeDefault;
  const hasSourceOverrides = hostModelGroupHasSourceOverrides(group);
  return {
    efforts: MODEL_GROUP_EFFORTS,
    effort: hasSourceOverrides ? override ?? '' : effort,
    effortLabel: t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
    recommendedEffort: routeDefault,
    ...(hasSourceOverrides ? {
      customOption: { label: t('models.modelGroups.picker.followRoute'), onSelect: () => setTaskEffort(undefined) },
    } : {}),
    hint,
    onChange: next => setTaskEffort(modelGroupTaskEffortOverride(group, next)),
  };
}

export function buildDraftModelGroupQuickEffort(
  group: HostModelGroup,
  taskEffort: string | null,
  t: TFunction,
  setTaskEffort: (effort: string | undefined) => void,
): UnifiedMobileModelGroupQuickEffort {
  return buildModelGroupTaskQuickEffort(group, taskEffort, t, setTaskEffort, t('models.modelGroups.picker.draftEffortHint'));
}

export function hostModelGroupRowEffort(
  groups: readonly HostModelGroup[] | null,
  hint: string,
  pick: (id: string, override: string | undefined) => Promise<boolean> | boolean,
): NonNullable<UnifiedMobileModelGroupOptions['rowEffort']> {
  return {
    efforts: MODEL_GROUP_EFFORTS,
    hint,
    onPick: (id, effort) => {
      const group = groups?.find(item => item.id === id);
      if (!group) return false;
      if (effort === null) return pick(id, undefined);
      if (!MODEL_GROUP_EFFORTS.some(level => level === effort)) return false;
      return pick(id, modelGroupTaskEffortOverride(group, effort));
    },
  };
}

export function hostModelGroupHint(
  group: HostModelGroup,
  t: TFunction,
  options?: { omitEffort?: boolean },
): string {
  const effort = hostModelGroupDefaultEffort(group);
  return [
    t('models.modelGroups.sourceCount', { count: group.sources }),
    group.strategy ? t(`models.modelGroups.strategy.${group.strategy}`) : '',
    options?.omitEffort ? '' : t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
    group.note ? group.note.replace(/\s+/g, ' ').trim() : '',
  ].filter(Boolean).join(' · ');
}

export function useHostModelGroupPickerOptions(
  groups: readonly HostModelGroup[] | null,
  activeId: string | null,
  onSelect: (id: string) => Promise<boolean> | boolean,
  t: TFunction,
  extra?: Partial<Omit<UnifiedMobileModelGroupOptions, 'rows' | 'onSelect'>>,
): UnifiedMobileModelGroupOptions | undefined {
  return useMemo(() => {
    const hasQuickEffort = Boolean(extra?.quickEffort && extra.quickEffort.efforts.length >= 2);
    const hasRowEffort = Boolean(extra?.rowEffort && extra.rowEffort.efforts.length >= 2);
    const rows = (groups ?? []).map((group) => {
      const selected = group.id === activeId;
      const effort = hostModelGroupDefaultEffort(group);
      const chip = selected ? hasQuickEffort : hasRowEffort;
      return {
        id: group.id,
        title: group.name,
        subtitle: hostModelGroupHint(group, t, { omitEffort: chip }),
        selected,
        effort,
        effortLabel: t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
        ...(hostModelGroupHasSourceOverrides(group)
          ? { followRouteLabel: t('models.modelGroups.picker.followRoute') }
          : {}),
      };
    });
    const hasExtra = Boolean(
      extra?.unsupported
      || extra?.managedMeta
      || (extra?.sourceRoutesPayload && extra.sourceRoutesPayload.sourceRoutes.length > 0),
    );
    if (rows.length === 0 && !hasExtra) return undefined;
    return {
      rows,
      onSelect,
      ...extra,
    };
  }, [groups, activeId, onSelect, t, extra]);
}

export type HostModelGroupAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export interface HostModelGroupRoute {
  agentKind: HostModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  effort?: string;
  fastMode?: true | 'ultrafast';
}

export type HostModelGroupResult = {
  decisionId?: string;
  supportsDeferredSessionSelection?: true;
  groupName: string;
} & (
  | {
      outcome: 'routed';
      route: HostModelGroupRoute;
      modelName: string;
      sourceName: string;
      why: string;
      quota: { usedPercent: number; resetAtMs: number | null } | null;
      limitedUntilMs: number | null;
      exceptions: Array<{ type: 'image' | 'imageFallback' | 'hours'; viaRouteName?: string }>;
    }
  | {
      outcome: 'missing' | 'unavailable';
      skipped?: HostModelGroupSkippedSource[];
      blockedFallbackProviderIds?: string[];
    });

export interface HostModelGroupSkippedSource {
  modelName: string;
  sourceName: string;
  agentDeviceId?: string;
  why: 'off' | 'unavailable' | 'limited' | 'belowReserve' | 'tight' | 'noVision';
  reservePercent?: number;
  limitedUntilMs?: number;
}

const SKIPPED_WHY = new Set<HostModelGroupSkippedSource['why']>(['off', 'unavailable', 'limited', 'belowReserve', 'tight', 'noVision']);
const MAX_SKIPPED_SOURCES = 32;

export interface HostModelGroupSwitchOffer {
  selection: { type: 'route'; id: string };
  groupName: string;
  agentKind: HostModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  effort?: string;
  fastMode?: true | 'ultrafast';
  modelName: string;
  sourceName: string;
  crossEngine: boolean;
  crossLocation?: boolean;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const fastModeOf = (value: unknown): true | 'ultrafast' | undefined =>
  value === true || value === 'ultrafast' ? value : undefined;

function parseSkippedSource(item: unknown): HostModelGroupSkippedSource | null {
  const entry = record(item);
  const pickWhy = entry?.pickWhy;
  const why = typeof pickWhy === 'string' && SKIPPED_WHY.has(pickWhy as HostModelGroupSkippedSource['why'])
    ? pickWhy
    : entry?.why;
  if (entry?.state !== 'skipped' || typeof why !== 'string' || !SKIPPED_WHY.has(why as HostModelGroupSkippedSource['why'])) return null;
  const model = str(entry.model, 256);
  const providerId = str(entry.providerId, 256);
  const agentDeviceId = str(entry.agentDeviceId, 256);
  const rawReserve = num(entry.reservePercent);
  const reservePercent = rawReserve !== null && Number.isInteger(rawReserve) && rawReserve >= 1 && rawReserve <= 99
    ? rawReserve
    : undefined;
  const limitedUntilMs = why === 'limited' ? num(entry.limitedUntilMs) : null;
  return {
    modelName: str(entry.modelName, 256) || model,
    sourceName: str(entry.sourceName, 256) || providerId,
    ...(agentDeviceId ? { agentDeviceId } : {}),
    why: why as HostModelGroupSkippedSource['why'],
    ...(reservePercent !== undefined ? { reservePercent } : {}),
    ...(limitedUntilMs !== null && limitedUntilMs > 0 ? { limitedUntilMs } : {}),
  };
}

function parseSkippedSources(trace: unknown): HostModelGroupSkippedSource[] {
  if (!Array.isArray(trace)) return [];
  const isReserveReason = (entry: HostModelGroupSkippedSource) =>
    entry.why === 'belowReserve' || (entry.why === 'limited' && entry.reservePercent !== undefined);
  const skipped = trace.slice(0, MAX_SKIPPED_SOURCES)
    .map(parseSkippedSource)
    .filter((entry): entry is HostModelGroupSkippedSource => entry !== null);
  if (skipped.some(isReserveReason)) return skipped;
  for (let index = MAX_SKIPPED_SOURCES; index < trace.length; index++) {
    const entry = parseSkippedSource(trace[index]);
    if (entry && isReserveReason(entry)) {
      return [...skipped.slice(0, MAX_SKIPPED_SOURCES - 1), entry];
    }
  }
  return skipped;
}

export function parseHostModelGroupResult(raw: unknown): HostModelGroupResult | null {
  const value = record(raw);
  if (!value) return null;
  const groupName = str(value.groupName, 40);
  const decisionId = str(value.decisionId, 64);
  const base = {
    groupName, ...(decisionId ? { decisionId } : {}),
    ...(value.supportsDeferredSessionSelection === true ? { supportsDeferredSessionSelection: true as const } : {}),
  };
  if (value.outcome === 'missing' || value.outcome === 'unavailable') {
    const skipped = parseSkippedSources(value.trace);
    const blocked = Array.isArray(value.blockedFallbackProviderIds)
      ? value.blockedFallbackProviderIds.map(id => str(id, 256)).filter(Boolean) : [];
    return { ...base, outcome: value.outcome, ...(skipped.length ? { skipped } : {}),
      ...(blocked.length ? { blockedFallbackProviderIds: blocked } : {}) };
  }
  if (value.outcome !== 'routed') return null;
  const route = record(value.route);
  const agentKind = route?.agentKind;
  const providerId = str(route?.providerId, 256);
  const model = str(route?.model, 256);
  if (
    (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
    || !providerId
    || (agentKind === 'acp' && !providerId.startsWith('acp-plugin:'))
    || !model
  ) return null;
  const agentDeviceId = str(route?.agentDeviceId, 256);
  const accountId = agentDeviceId ? '' : str(route?.accountId, 128);
  const effort = str(route?.effort, 32);
  const fastMode = fastModeOf(route?.fastMode);
  const quota = record(value.quota);
  const used = num(quota?.usedPercent);
  const picked = Array.isArray(value.trace)
    ? value.trace.map(record).find((entry) => entry?.state === 'picked')
    : undefined;
  const exceptions = (Array.isArray(value.exceptions) ? value.exceptions : []).slice(0, 8).flatMap((item) => {
    const entry = record(item);
    const type = entry?.type;
    if (type !== 'image' && type !== 'imageFallback' && type !== 'hours') return [];
    const via = str(entry?.viaRouteName, 40);
    return [{ type, ...(via ? { viaRouteName: via } : {}) } as const];
  });
  return {
    ...base,
    outcome: 'routed',
    route: {
      agentKind,
      providerId,
      model,
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(effort ? { effort } : {}),
      ...(fastMode ? { fastMode } : {}),
    },
    modelName: str(value.modelName, 256) || model,
    sourceName: str(value.sourceName, 256) || providerId,
    why: str(value.pickWhy, 32) || str(value.why, 32),
    quota: used === null ? null : { usedPercent: used, resetAtMs: num(quota?.resetAtMs) },
    limitedUntilMs: num(picked?.limitedUntilMs),
    exceptions,
  };
}

export function parseHostModelGroupSessionBinding(raw: unknown): RemoteSessionModelGroupBinding | null {
  const value = record(raw);
  if (!value) return null;
  const selection = record(value.selection);
  const id = str(selection?.id, 128);
  const routeName = str(value.routeName, 80);
  if (selection?.type !== 'route' || !id || !routeName) return null;
  const deviceId = str(selection.deviceId, 256);
  const parentId = str(value.parentId, 64);
  const parentName = str(value.parentName, 40);
  const taskEffortLevel = str(value.taskEffortLevel, 32);
  const currentAccountId = str(value.currentAccountId, 128);
  const deferredEffort = str(value.deferredEffort, 32);
  const deferredFastMode = value.deferredFastMode === true || value.deferredFastMode === 'ultrafast'
    ? value.deferredFastMode
    : undefined;
  return {
    selection: { type: 'route', id, ...(deviceId ? { deviceId } : {}) },
    routeName,
    ...(parentId ? { parentId } : {}),
    ...(parentName ? { parentName } : {}),
    ...(value.isSourceRoute === true ? { isSourceRoute: true as const } : {}),
    autoSwitch: value.autoSwitch !== false,
    ...(value.pendingSwitch === true ? { pendingSwitch: true as const } : {}),
    ...(value.taskEffort === true ? { taskEffort: true as const } : {}),
    ...(value.taskEffort === true && taskEffortLevel ? { taskEffortLevel } : {}),
    ...(currentAccountId ? { currentAccountId } : {}),
    ...(value.pendingSwitch === true && deferredEffort ? { deferredEffort } : {}),
    ...(value.pendingSwitch === true && deferredFastMode ? { deferredFastMode } : {}),
  };
}

export function parseHostModelGroupSwitchOffer(raw: unknown): HostModelGroupSwitchOffer | null {
  const value = record(raw);
  if (!value) return null;
  const selection = record(value.selection);
  const id = str(selection?.id, 128);
  const groupName = str(value.groupName, 80);
  const agentKind = value.agentKind;
  const providerId = str(value.providerId, 256);
  const model = str(value.model, 256);
  if (
    selection?.type !== 'route' || !id || !groupName
    || (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
    || !providerId
    || (agentKind === 'acp' && !providerId.startsWith('acp-plugin:'))
    || !model
  ) {
    return null;
  }
  const agentDeviceId = str(value.agentDeviceId, 256);
  const accountId = agentDeviceId ? '' : str(value.accountId, 128);
  const effort = str(value.effort, 32);
  const fastMode = fastModeOf(value.fastMode);
  return {
    selection: { type: 'route', id },
    groupName,
    agentKind,
    providerId,
    model,
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode ? { fastMode } : {}),
    modelName: str(value.modelName, 256) || model,
    sourceName: str(value.sourceName, 256) || providerId,
    crossEngine: value.crossEngine === true,
    ...(value.crossLocation === true ? { crossLocation: true } : {}),
  };
}

export function canonicalSafetyModelId(raw: string | null | undefined): string | null {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/#billing=(?:api|subscription)$/i, '')
    .replace(/^byok-[^/]+\//i, '')
    .toLowerCase();
  if (!cleaned) return null;
  return sameModelKey(stripCodexGatewayWirePrefix(cleaned)) || cleaned;
}

export function useHostModelGroupSwitchOffer(
  sessionId: string | null | undefined,
  enabled: boolean,
  maker: Pick<MakerTransport, 'getModelGroupSwitchOffer'> | null | undefined,
  refreshKey: string,
  providerGroupExhausted = false,
  excludeCurrentModel = false,
): HostModelGroupSwitchOffer | null {
  const [offer, setOffer] = useState<HostModelGroupSwitchOffer | null>(null);
  useEffect(() => {
    if (!enabled || !sessionId || !maker || typeof maker.getModelGroupSwitchOffer !== 'function') {
      setOffer(null);
      return;
    }
    let cancelled = false;
    const options = providerGroupExhausted || excludeCurrentModel
      ? {
          ...(providerGroupExhausted ? { providerGroupExhausted: true } : {}),
          ...(excludeCurrentModel ? { excludeCurrentModel: true } : {}),
        }
      : undefined;
    void maker.getModelGroupSwitchOffer(sessionId, options)
      .then((raw) => {
        if (!cancelled) setOffer(parseHostModelGroupSwitchOffer(raw));
      })
      .catch(() => {
        if (!cancelled) setOffer(null);
      });
    return () => { cancelled = true; };
  }, [enabled, sessionId, maker, refreshKey, providerGroupExhausted, excludeCurrentModel]);
  return offer;
}

export function isHostModelGroupFallbackBlocked(
  result: HostModelGroupResult,
  draft: NewSessionDraft,
  providers?: readonly ProviderView[],
): boolean {
  if (result.outcome !== 'unavailable') return false;
  if (result.skipped?.some(entry =>
    entry.why === 'belowReserve' || (entry.why === 'limited' && entry.reservePercent !== undefined))) return true;
  if (draft.agentDeviceId || draft.pluginEngine || !result.blockedFallbackProviderIds?.length) return false;
  const providerId = fallbackSourceIdForCreditsCheck(providers, draft);
  return !!providerId && result.blockedFallbackProviderIds.includes(providerId);
}

export function applyHostModelGroupRoute(draft: NewSessionDraft, result: HostModelGroupResult | null): NewSessionDraft {
  if (result?.outcome !== 'routed') return draft;
  const { route } = result;
  if (route.agentKind === 'acp') {
    const next: NewSessionDraft = {
      ...draft,
      fastMode: false,
      pluginEngine: {
        providerId: route.providerId,
        model: route.model,
        effort: route.effort ?? '',
        permissionMode: draft.permissionMode,
        ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      },
    };
    if (route.agentDeviceId) next.agentDeviceId = route.agentDeviceId;
    else delete next.agentDeviceId;
    return next;
  }
  const next: NewSessionDraft = {
    ...draft,
    agentKind: route.agentKind === 'cc' ? 'claude-code' : route.agentKind,
    model: route.model,
    providerId: route.providerId,
    effort: route.effort ?? '',
    fastMode: route.fastMode ?? false,
    pluginEngine: null,
  };
  if (route.agentDeviceId) next.agentDeviceId = route.agentDeviceId;
  else delete next.agentDeviceId;
  return next;
}

export async function resolveHostModelGroup(
  maker: Pick<MakerTransport, 'resolveModelGroup'>,
  id: string,
  context?: { hasImages?: boolean; effort?: string; taskEffort?: true; askReserve?: true; fastMode?: boolean | 'ultrafast' },
  location?: { agentDeviceId: string | null; sshHostId?: string },
  existingSession?: true,
  options?: { throwOnError?: true },
): Promise<HostModelGroupResult | null> {
  try {
    const sshHostId = location?.sshHostId?.trim();
    const wireLocation = location ? { agentDeviceId: location.agentDeviceId } : undefined;
    return parseHostModelGroupResult(await maker.resolveModelGroup({
      selection: { type: 'route', id },
      ...(existingSession ? { existingSession } : {}),
      ...(context ? { context } : {}),
      ...(wireLocation ? { location: wireLocation } : {}),
      ...(sshHostId ? { sshHostId } : {}),
    }));
  } catch (error) {
    if (options?.throwOnError) throw error;
    return null;
  }
}

export function hostModelGroupUnavailableText(
  result: HostModelGroupResult | null,
  fallbackName: string,
  t: TFunction,
  deviceName: (agentDeviceId: string) => string,
  locale: string,
  detailsOnly = false,
): string {
  const name = result?.groupName || fallbackName;
  const skipped = result && result.outcome !== 'routed' ? result.skipped ?? [] : [];
  const reasons = skipped.map((entry) => t('models.modelGroups.picker.skippedSource', {
    source: formatHostModelGroupSwitchOfferModel(entry, t, deviceName),
    reason: entry.why === 'belowReserve' && entry.reservePercent
      ? t('models.modelGroups.why.belowReservePercent', { percent: entry.reservePercent })
      : entry.why === 'limited' && entry.limitedUntilMs
        ? t('models.modelGroups.why.limitedUntil', { reset: formatReset(entry.limitedUntilMs, locale) })
        : t(`models.modelGroups.why.${entry.why}`),
  })).join(detailsOnly ? '\n' : t('models.modelGroups.why.separator'));
  if (detailsOnly) return reasons;
  return reasons
    ? t('models.modelGroups.picker.switchUnavailableWhy', { name, reasons })
    : t('models.modelGroups.picker.switchUnavailable', { name });
}

export function isHostModelGroupTaskMissing(error: unknown): boolean {
  const text = formatRemoteError(error);
  return /\[NOT_FOUND\]/.test(text) && !/no local IPC handler for channel/.test(text);
}

function formatReset(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
}

function whyText(result: Extract<HostModelGroupResult, { outcome: 'routed' }>, t: TFunction, locale: string): string {
  const left = result.quota ? Math.max(0, Math.round(100 - result.quota.usedPercent)) : null;
  const reset = result.quota?.resetAtMs ? formatReset(result.quota.resetAtMs, locale) : null;
  switch (result.why) {
    case 'expiring':
      return left !== null && reset
        ? t('models.modelGroups.why.expiringQuota', { left, reset })
        : t('models.modelGroups.why.expiring');
    case 'usageHabit':
      return left !== null
        ? t('models.modelGroups.why.usageHabitQuota', { left })
        : t('models.modelGroups.why.usageHabit');
    case 'autoBalance':
      return left !== null
        ? t('models.modelGroups.why.autoBalanceQuota', { left })
        : t('models.modelGroups.why.autoBalance');
    case 'soonest':
      return result.limitedUntilMs
        ? t('models.modelGroups.why.soonestUntil', { reset: formatReset(result.limitedUntilMs, locale) })
        : t('models.modelGroups.why.soonest');
    case 'creditsFallback':
      return result.sourceName
        ? t('models.modelGroups.why.creditsFallbackSource', { source: result.sourceName })
        : t('models.modelGroups.why.creditsFallback');
    case 'headroom':
      return left !== null ? t('models.modelGroups.why.headroomQuota', { left }) : t('models.modelGroups.why.headroom');
    case 'order': case 'rotate': case 'only': case 'cheapest': case 'cheapestFree': case 'drain': case 'drainNext': case 'weighted': case 'lessBusy': case 'secondaryFallback': case 'paygFallback': case 'tierFallback':
      return t(`models.modelGroups.why.${result.why}`);
    default:
      return '';
  }
}

function exceptionText(result: Extract<HostModelGroupResult, { outcome: 'routed' }>, t: TFunction): string {
  return result.exceptions.map((item) => (item.type === 'hours'
    ? t('models.modelGroups.why.exceptionHours', { name: item.viaRouteName ?? '' })
    : t(`models.modelGroups.why.${item.type === 'image' ? 'exceptionImage' : 'exceptionImageFallback'}`))).join(t('models.modelGroups.why.separator'));
}

export interface HostModelGroupLocationSources {
  requireKnownDeviceName?: boolean;
  remoteAgentCatalogs?: readonly { deviceId: string; name?: string | null }[];
  extraCatalogs?: readonly { deviceId: string; name?: string | null }[];
  remotePluginEngines?: readonly { deviceId?: string | null; deviceName?: string | null }[];
  cachedShares?: readonly Pick<ProviderShareCatalogEntry, 'agentDeviceId' | 'ownerName'>[];
  devices?: readonly { deviceId: string; name?: string | null }[];
}

export function resolveHostModelGroupLocationName(
  agentDeviceId: string,
  sources: HostModelGroupLocationSources,
  t: TFunction,
): string {
  for (const catalogs of [sources.remoteAgentCatalogs, sources.extraCatalogs]) {
    for (const catalog of catalogs ?? []) {
      if (catalog.deviceId !== agentDeviceId) continue;
      const name = knownMobileDeviceName(agentDeviceId, catalog.name);
      if (name) return name;
    }
  }
  for (const engine of sources.remotePluginEngines ?? []) {
    if (engine.deviceId !== agentDeviceId) continue;
    const name = knownMobileDeviceName(agentDeviceId, engine.deviceName);
    if (name) return name;
  }
  const share = sources.cachedShares?.find((entry) => entry.agentDeviceId === agentDeviceId);
  const ownerName = share?.ownerName?.trim();
  if (ownerName) return t('providerShare.picker.shareName', { owner: ownerName });
  const known = knownMobileDeviceName(agentDeviceId, undefined, sources.devices ?? []);
  if (known) return known;
  return sources.requireKnownDeviceName ? t('devices.cloudCompanion.unknownDevice') : t('models.modelGroups.anotherDevice');
}

function formatSourceWithDevice(
  sourceName: string,
  agentDeviceId: string | undefined,
  t: TFunction,
  deviceName: (agentDeviceId: string) => string,
): string {
  if (!agentDeviceId) return sourceName;
  const device = deviceName(agentDeviceId);
  if (device.startsWith(`${sourceName} · `)) return device;
  return t('models.modelGroups.sourceOnDevice', { provider: sourceName, device });
}

export function formatHostModelGroupSwitchOfferModel(
  offer: Pick<HostModelGroupSwitchOffer, 'modelName' | 'sourceName' | 'agentDeviceId'>,
  t: TFunction,
  deviceName: (agentDeviceId: string) => string,
): string {
  const source = formatSourceWithDevice(offer.sourceName, offer.agentDeviceId, t, deviceName);
  return `${offer.modelName} · ${source}`;
}

export function buildHostModelGroupRouteNote(
  result: HostModelGroupResult | null,
  keptModelName: string,
  t: TFunction,
  locale: string,
  deviceName: (agentDeviceId: string) => string,
): Record<string, unknown> | null {
  if (!result || result.outcome === 'missing') return null;
  if (result.outcome !== 'routed') {
    return { pluginName: result.groupName, outcome: 'kept', modelName: keptModelName, why: 'unavailable-route', source: 'model-group' };
  }
  const source = formatSourceWithDevice(result.sourceName, result.route.agentDeviceId, t, deviceName);
  const reason = [exceptionText(result, t), whyText(result, t, locale)].filter(Boolean).join(t('models.modelGroups.why.separator'));
  return {
    pluginName: result.groupName,
    outcome: 'routed',
    modelName: `${result.modelName} · ${source}`,
    ...(result.route.effort ? { effort: result.route.effort } : {}),
    ...(reason ? { reason } : {}),
    source: 'model-group',
  };
}

export async function stageHostSessionModelGroup(
  maker: Pick<MakerTransport, 'bindModelGroupSession'>,
  sessionId: string,
  groupId: string,
  options?: { effort?: string; taskEffort?: true; fastMode?: boolean | 'ultrafast'; location?: { agentDeviceId: string | null } },
): Promise<{ staged: true } | { staged: false; error?: unknown }> {
  try {
    const response = await maker.bindModelGroupSession({
      sessionId,
      selection: { type: 'route', id: groupId },
      deferSelection: {
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(options?.taskEffort ? { taskEffort: true as const } : {}),
        ...(options?.fastMode !== undefined ? { fastMode: options.fastMode } : {}),
        ...(options?.location ? { location: { agentDeviceId: options.location.agentDeviceId } } : {}),
      },
    });
    return record(response)?.deferred === true ? { staged: true } : { staged: false };
  } catch (error) {
    return { staged: false, error };
  }
}

type ApplyTransport = Pick<MakerTransport, 'commitModelGroupDecision' | 'bindModelGroupSession' | 'writeModelGroupRouteNote'>;

function buildHostModelGroupBindPayload(
  sessionId: string,
  groupId: string,
  route: Extract<HostModelGroupResult, { outcome: 'routed' }>['route'],
  options?: { taskEffort?: boolean; taskEffortLevel?: string },
) {
  return {
    sessionId,
    selection: { type: 'route' as const, id: groupId },
    route: {
      agentKind: route.agentKind, providerId: route.providerId, model: route.model,
      ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      ...(!route.agentDeviceId && route.accountId ? { accountId: route.accountId } : {}),
    },
    ...(options?.taskEffort !== undefined ? { taskEffort: options.taskEffort } : {}),
    ...(options?.taskEffort === true && options.taskEffortLevel ? { taskEffortLevel: options.taskEffortLevel } : {}),
  };
}

export async function bindHostModelGroupSession(
  maker: Pick<MakerTransport, 'bindModelGroupSession'>,
  sessionId: string,
  groupId: string,
  result: HostModelGroupResult | null,
  options?: {
    taskEffort?: boolean;
    taskEffortLevel?: string;
    throwOnError?: (error: unknown) => boolean;
  },
): Promise<boolean> {
  if (result?.outcome !== 'routed' || typeof maker.bindModelGroupSession !== 'function') return false;
  const payload = buildHostModelGroupBindPayload(sessionId, groupId, result.route, options);
  if (options?.throwOnError) {
    try {
      await maker.bindModelGroupSession(payload);
      return true;
    } catch (error) {
      if (options.throwOnError(error)) throw error;
      return false;
    }
  }
  const bindTask = Promise.resolve(maker.bindModelGroupSession(payload));
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (bound: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(bound);
    };
    const timer = setTimeout(() => finish(false), BIND_AWAIT_BUDGET_MS);
    void bindTask.then(() => finish(true), () => finish(false));
  });
}

export function applyHostModelGroupResult(
  maker: ApplyTransport,
  sessionId: string,
  groupId: string,
  result: HostModelGroupResult | null,
  note: Record<string, unknown> | null,
  options?: {
    taskEffort?: boolean;
    taskEffortLevel?: string;
    requireBinding?: boolean;
    skipBind?: boolean;
    throwOnError?: (error: unknown) => boolean;
  },
): Promise<void> {
  if (!result) return Promise.resolve();
  const shouldBind = !options?.skipBind && result.outcome === 'routed';
  if (options?.throwOnError) {
    const shouldThrow = options.throwOnError;
    const run = async (task: Promise<unknown>) => {
      try {
        await task;
      } catch (error) {
        if (shouldThrow(error)) throw error;
      }
    };
    const tasks: Promise<void>[] = [];
    if (result.decisionId) tasks.push(run(Promise.resolve(maker.commitModelGroupDecision(result.decisionId))));
    if (shouldBind) {
      tasks.push(run(Promise.resolve(maker.bindModelGroupSession(buildHostModelGroupBindPayload(sessionId, groupId, result.route, options)))));
    }
    if (note) tasks.push(run(Promise.resolve(maker.writeModelGroupRouteNote({ sessionId, note }))));
    return Promise.all(tasks).then(() => undefined);
  }
  if (result.decisionId) void maker.commitModelGroupDecision(result.decisionId).catch(() => undefined);
  let bindTask: Promise<unknown> = Promise.resolve();
  if (shouldBind) {
    bindTask = Promise.resolve(maker.bindModelGroupSession(buildHostModelGroupBindPayload(sessionId, groupId, result.route, options)));
  }
  if (note) void maker.writeModelGroupRouteNote({ sessionId, note }).catch(() => undefined);
  if (!shouldBind) return Promise.resolve();
  if (options?.requireBinding) return bindTask.then(() => undefined);
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, BIND_AWAIT_BUDGET_MS);
    void bindTask.catch(() => undefined).finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
