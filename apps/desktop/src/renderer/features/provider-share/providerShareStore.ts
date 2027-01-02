import { useSyncExternalStore } from 'react';

import {
  PROVIDER_METADATA_TRUST_MS,
  providerSharePickerState,
  readProviderMetadataContinuity,
  scrubProviderShareLabel,
  type ProviderShareInvitation,
  type ProviderShareReceived,
} from '@cindy/device-link';

import {
  type DeviceProvidersPayload,
  hasDeviceProvidersInterest,
  hasSubscriptionShareCatalog,
  isCurrentShareCatalog,
  isSubscriptionShareCatalogStale,
} from '@/hooks/useDeviceProviders';
import { hasDeviceCapabilitiesInterest } from '@/hooks/useAgentCapabilities';
import {
  evictRemotePluginEngines,
  hasRemotePluginEngineInterest,
  markRemotePluginEnginesStale,
  prefetchRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { refreshRemoteCatalogSnapshot, wasShareCatalogRecovered } from '@/lib/remoteCatalogSnapshot';
import { clearRoutedCatalogNegativeCacheForAgentDevice } from '@/lib/routedCatalogAvailability';
import { createLogger } from '@/lib/logger';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { getProviderShareFavoriteRegions, reconcileProviderShareFavorites } from '@/state/providerShareFavorites';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';

import type {
  ProviderShareOwnerState,
  ProviderShareReceivedSnapshot,
  ProviderShareRequestedEvent,
} from '../../../shared/providerShare';
import {
  diffReceivedShares,
  pendingRequestsFromOwnerState,
  pendingResharesFromOwned,
  providerShareAgentDeviceId,
  type ProviderSharePendingRequest,
  type ProviderSharePendingReshare,
} from './providerShareFormat';
import { notifyProviderShareReceivedRepeat } from './providerShareReceivedRepeat';

const log = createLogger('providerShareStore');

type ProviderShareApi = Window['electronAPI']['providerShare'];

function providerShareApi(): ProviderShareApi | null {
  return (window as Partial<Window>).electronAPI?.providerShare ?? null;
}

export interface ReceivedSnapshot {
  received: readonly ProviderShareReceived[];
  retryCatalogShareIds?: ReadonlySet<string>;
  loaded: boolean;
}

let receivedSnapshot: ReceivedSnapshot = { received: [], loaded: false };
type ShareRegion = ProviderShareReceived['owner']['region'];
const EMPTY_OWNER_SNAPSHOT: ReceivedSnapshot = { received: [], loaded: false };
let receivedOwnerId: string | null = null;
let receivedOwnerGeneration = 0;
const labelChangedAt = new WeakMap<ProviderShareReceived, number>();
const retiredReceivedOwnerKeys = new Set<string>();
let receivedStarted = false;
let unsubscribeCatalogPush: (() => void) | undefined;
let unsubscribeWindowShown: (() => void) | undefined;
const hiddenRefreshShareIds = new Set<string>();
let hiddenRepeatOwed = false;
let receivedPushSeq = 0;
const receivedSubscribers = new Set<() => void>();
const EMPTY_INVITATIONS: readonly ProviderShareInvitation[] = [];
let invitationsOwnerId: string | null = null;
let invitationsActive = false;
let invitationsState: readonly ProviderShareInvitation[] = EMPTY_INVITATIONS;
const invitationSubscribers = new Set<() => void>();

function sameInvitations(a: readonly ProviderShareInvitation[], b: readonly ProviderShareInvitation[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      left.shareId !== right.shareId
      || left.memberId !== right.memberId
      || left.providerId !== right.providerId
      || left.providerLabel !== right.providerLabel
      || left.hostDeviceId !== right.hostDeviceId
      || left.deviceName !== right.deviceName
      || left.invitedAt !== right.invitedAt
      || left.ownerPaused !== right.ownerPaused
      || left.owner.displayName !== right.owner.displayName
      || left.owner.avatarUrl !== right.owner.avatarUrl
      || left.owner.region !== right.owner.region
    ) {
      return false;
    }
  }
  return true;
}

function setInvitations(
  next: readonly ProviderShareInvitation[],
  ownerId: string | null,
  active = true,
): void {
  const normalized = next.length === 0 ? EMPTY_INVITATIONS : next;
  const unchanged = invitationsOwnerId === ownerId
    && invitationsActive === active
    && sameInvitations(invitationsState, normalized);
  invitationsOwnerId = ownerId;
  invitationsActive = active;
  if (unchanged) return;
  invitationsState = normalized;
  for (const listener of invitationSubscribers) listener();
}

type RegionBudget = NonNullable<ProviderShareReceivedSnapshot['regionBudget']>;

interface BudgetRequestStart {
  wall: number;
  mono: number;
}

interface RegionRetention {
  sourceId: string;
  order?: number;
  wallUntil: number;
  monoUntil: number;
  expired: boolean;
  retired: boolean;
}
const regionRetention = new Map<ShareRegion, RegionRetention>();
const shareRetentionRegions = new Map<string, ShareRegion>();
let regionRetentionTimer: ReturnType<typeof setTimeout> | null = null;
let expiredReadSource: ReceivedSnapshot | null = null;
let expiredReadSnapshot: ReceivedSnapshot | null = null;
let retentionCleanupTimer: ReturnType<typeof setTimeout> | null = null;
let expiredReadKey = '';

function readShareBudgetRegionOverride(
  shareId: string,
  overrides?: Readonly<Record<string, ShareRegion>>,
): ShareRegion | undefined {
  const override = overrides && Object.hasOwn(overrides, shareId) ? overrides[shareId] : undefined;
  return override === 'cn' || override === 'global' ? override : undefined;
}

function retentionRegionOf(
  share: ProviderShareReceived,
  overrides?: Readonly<Record<string, ShareRegion>>,
): ShareRegion {
  return readShareBudgetRegionOverride(share.shareId, overrides)
    ?? shareRetentionRegions.get(share.shareId)
    ?? share.owner.region;
}

function clearRegionRetention(): void {
  if (regionRetentionTimer) clearTimeout(regionRetentionTimer);
  if (retentionCleanupTimer) clearTimeout(retentionCleanupTimer);
  regionRetentionTimer = null;
  retentionCleanupTimer = null;
  regionRetention.clear();
  shareRetentionRegions.clear();
}

function scheduleExpiredRetentionCleanup(): void {
  if (retentionCleanupTimer) return;
  retentionCleanupTimer = setTimeout(() => {
    retentionCleanupTimer = null;
    expireRegionRetention();
  }, 0);
}

function sourceIsNewer(previous: RegionRetention | undefined, next: NonNullable<RegionBudget[ShareRegion]>): boolean {
  if (!previous) return true;
  if (previous.expired) {
    return previous.order !== undefined && next.order !== undefined && next.order > previous.order;
  }
  if (previous.order !== undefined) {
    return next.order !== undefined && next.order > previous.order;
  }
  return true;
}

function advanceRegionRetention(
  budget: RegionBudget | undefined,
  receivedWall = Date.now(),
  receivedMono = performance.now(),
  requestStart?: BudgetRequestStart,
): boolean {
  if (!budget) return false;
  let changed = false;
  for (const region of ['cn', 'global'] as const) {
    const row = budget[region];
    if (!row) continue;
    const hopWall = Math.max(0, receivedWall - (requestStart?.wall ?? row.generatedAt));
    const hopMono = requestStart ? Math.max(0, receivedMono - requestStart.mono) : 0;
    const hopAge = Math.max(hopWall, hopMono);
    const remaining = Math.max(0, Math.min(PROVIDER_METADATA_TRUST_MS, row.remainingMs - hopAge));
    const previous = regionRetention.get(region);
    if (previous?.sourceId === row.id) {
      if (previous.expired) continue;
      const wallUntil = receivedWall + remaining;
      const monoUntil = receivedMono + remaining;
      if (remaining <= 0) {
        previous.wallUntil = receivedWall;
        previous.monoUntil = receivedMono;
        previous.expired = true;
        changed = true;
      } else if (wallUntil < previous.wallUntil || monoUntil < previous.monoUntil) {
        previous.wallUntil = Math.min(previous.wallUntil, wallUntil);
        previous.monoUntil = Math.min(previous.monoUntil, monoUntil);
        changed = true;
      }
      continue;
    }
    if (!sourceIsNewer(previous, row)) continue;
    regionRetention.set(region, {
      sourceId: row.id,
      ...(row.order === undefined ? {} : { order: row.order }),
      wallUntil: receivedWall + remaining,
      monoUntil: receivedMono + remaining,
      expired: remaining <= 0,
      retired: false,
    });
    changed = true;
  }
  return changed;
}

function retentionLive(region: ShareRegion): boolean {
  const deadline = regionRetention.get(region);
  if (!deadline) return true;
  if (deadline.expired) {
    if (!deadline.retired) scheduleExpiredRetentionCleanup();
    return false;
  }
  const live = Date.now() < deadline.wallUntil && performance.now() < deadline.monoUntil;
  if (!live) {
    deadline.expired = true;
    scheduleExpiredRetentionCleanup();
  }
  return live;
}

function regionSourceCurrent(region: ShareRegion, sourceId: string | undefined): boolean {
  const deadline = regionRetention.get(region);
  if (!deadline) return true;
  if (deadline.expired) return false;
  return sourceId === undefined || deadline.sourceId === sourceId;
}

function armRegionRetentionTimer(): void {
  if (regionRetentionTimer) clearTimeout(regionRetentionTimer);
  regionRetentionTimer = null;
  let remaining = Infinity;
  let needsCleanup = false;
  for (const deadline of regionRetention.values()) {
    if (deadline.retired) continue;
    if (deadline.expired) { needsCleanup = true; continue; }
    const candidate = Math.min(deadline.wallUntil - Date.now(), deadline.monoUntil - performance.now());
    if (candidate > 0) remaining = Math.min(remaining, candidate);
    else needsCleanup = true;
  }
  if (needsCleanup) scheduleExpiredRetentionCleanup();
  if (!Number.isFinite(remaining) || remaining <= 0) return;
  regionRetentionTimer = setTimeout(expireRegionRetention, remaining);
}

function expireRegionRetention(): void {
  regionRetentionTimer = null;
  const currentOwner = getDataOwnerGeneration().dataOwnerId;
  if (receivedOwnerId !== currentOwner) {
    clearReceivedIfOwnerChanged(currentOwner);
    return;
  }
  const now = Date.now(), mono = performance.now();
  const expired = new Set<ShareRegion>();
  for (const [region, deadline] of regionRetention) {
    if (deadline.retired) continue;
    if (deadline.expired || now >= deadline.wallUntil || mono >= deadline.monoUntil) {
      deadline.expired = true;
      expired.add(region);
    }
  }
  if (expired.size === 0) { armRegionRetentionTimer(); return; }
  for (const region of expired) {
    const deadline = regionRetention.get(region);
    if (deadline) deadline.retired = true;
  }
  const previous = receivedSnapshot.received;
  const next = previous.filter(share => !expired.has(retentionRegionOf(share)));
  if (next.length !== previous.length) {
    setReceived(next, { clearEmpty: true, retryCatalogShareIds: receivedSnapshot.retryCatalogShareIds });
  }
  armRegionRetentionTimer();
}

interface ReceivedCatalogUpdate {
  clearEmpty?: boolean;
  skipCatalogs?: boolean;
  refreshShareIds?: ReadonlySet<string>;
  receivedChangeSequence?: number;
}

function invalidateShareCatalogs(
  previous: readonly ProviderShareReceived[],
  next: readonly ProviderShareReceived[],
  options?: ReceivedCatalogUpdate & { retireShareIds?: ReadonlySet<string> },
): void {
  if (next.length === 0 && !options?.clearEmpty && !options?.retireShareIds?.size) return;
  if (options?.skipCatalogs) return;
  const revokedCatalog = { providerContinuity: { stale: true, remainingMs: 0 } };
  const previousById = new Map(previous.map((share) => [share.shareId, share]));
  const nextById = new Map(next.map((share) => [share.shareId, share]));
  const { changed, removed, revoked } = diffReceivedShares(previous, next);
  const revokedById = new Set(revoked);
  const sequence = options?.receivedChangeSequence;
  const recovered = (deviceId: string) => sequence !== undefined && wasShareCatalogRecovered(deviceId, sequence);
  const windowShown = isWindowShown();
  for (const shareId of changed) {
    const deviceId = providerShareAgentDeviceId(shareId);
    const after = nextById.get(shareId);
    const before = previousById.get(shareId);
    const mustClear = revokedById.has(shareId) || after?.status !== 'active';
    if (pluginEngineKeyFromProviderId(after?.providerId ?? before?.providerId)) {
      if (mustClear || options?.retireShareIds?.has(shareId)) evictRemotePluginEngines(deviceId);
      else {
        markRemotePluginEnginesStale(deviceId);
        if (
          after
          && providerSharePickerState(after) === 'available'
          && after.hostCapable
          && hasRemotePluginEngineInterest(deviceId)
        ) {
          void prefetchRemotePluginEngines(deviceId);
        }
      }
      continue;
    }
    if (options?.retireShareIds?.has(shareId)) void refreshRemoteCatalogSnapshot(deviceId, revokedCatalog, { retireOnly: true }).catch(() => undefined);
    else if (mustClear || !recovered(deviceId)) {
      if (!mustClear) clearRoutedCatalogNegativeCacheForAgentDevice(deviceId);
      void refreshRemoteCatalogSnapshot(deviceId, mustClear ? revokedCatalog : undefined).catch(() => undefined);
    }
  }
  for (const shareId of removed) {
    const deviceId = providerShareAgentDeviceId(shareId);
    if (pluginEngineKeyFromProviderId(previousById.get(shareId)?.providerId)) {
      evictRemotePluginEngines(deviceId);
      continue;
    }
    void refreshRemoteCatalogSnapshot(deviceId, revokedCatalog, { retireOnly: true }).catch(() => undefined);
  }
  for (const share of next) {
    const prior = previousById.get(share.shareId);
    if (prior && prior !== share) {
      const since = prior.providerLabel === share.providerLabel ? labelChangedAt.get(prior) : performance.now();
      if (since !== undefined) labelChangedAt.set(share, since);
    }
    const deviceId = providerShareAgentDeviceId(share.shareId);
    if (pluginEngineKeyFromProviderId(share.providerId)) {
      if (providerSharePickerState(share) === 'available' && share.hostCapable
        && options?.refreshShareIds?.has(share.shareId) && !changed.includes(share.shareId)) {
        if (!windowShown && hasRemotePluginEngineInterest(deviceId)) {
          hiddenRefreshShareIds.add(share.shareId);
          continue;
        }
        markRemotePluginEnginesStale(deviceId);
        if (hasRemotePluginEngineInterest(deviceId)) void prefetchRemotePluginEngines(deviceId);
      }
      continue;
    }
    if (recovered(deviceId)) continue;
    if (share.status === 'active' && share.hostOnline && share.hostCapable
      && options?.refreshShareIds?.has(share.shareId) && !changed.includes(share.shareId)) {
      if (hasDeviceProvidersInterest(deviceId) || hasDeviceCapabilitiesInterest(deviceId)) {
        if (windowShown) void refreshRemoteCatalogSnapshot(deviceId).catch(() => undefined);
        else hiddenRefreshShareIds.add(share.shareId);
      } else {
        void refreshRemoteCatalogSnapshot(deviceId, undefined, { retireOnly: true }).catch(() => undefined);
      }
      continue;
    }
    if (share.status === 'active' && isSubscriptionShareCatalogStale(deviceId)) {
      if (windowShown) void refreshRemoteCatalogSnapshot(deviceId).catch(() => undefined);
      else hiddenRefreshShareIds.add(share.shareId);
    }
  }
}

function clearHiddenRefreshes(): void {
  hiddenRefreshShareIds.clear();
  hiddenRepeatOwed = false;
}

function runHiddenRefreshes(): void {
  const refreshShareIds = new Set(hiddenRefreshShareIds);
  const repeatOwed = hiddenRepeatOwed;
  clearHiddenRefreshes();
  const { received } = getReceivedSnapshot();
  if (received.length === 0) return;
  if (refreshShareIds.size > 0) invalidateShareCatalogs(received, received, { refreshShareIds });
  if (repeatOwed) notifyProviderShareReceivedRepeat();
}

function sameReceivedShares(a: readonly ProviderShareReceived[], b: readonly ProviderShareReceived[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((share, index) => share === b[index] || JSON.stringify(share) === JSON.stringify(b[index]));
}

function sameShareIdSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean {
  if ((a?.size ?? 0) !== (b?.size ?? 0)) return false;
  for (const id of a ?? []) if (!b?.has(id)) return false;
  return true;
}

function setReceived(
  next: readonly ProviderShareReceived[],
  options?: ReceivedCatalogUpdate & {
    ownerId?: string | null;
    ownerGeneration?: number;
    loaded?: boolean;
    retryCatalogShareIds?: ReadonlySet<string>;
  },
): void {
  const previousSnapshot = receivedSnapshot;
  const previous = previousSnapshot.received;
  const previousOwnerId = receivedOwnerId;
  const previousOwnerGeneration = receivedOwnerGeneration;
  const expiredShareIds = new Set<string>();
  const live = next.filter(share => {
    if (retentionLive(retentionRegionOf(share))) return true;
    expiredShareIds.add(share.shareId);
    return false;
  });
  for (const share of previous) {
    if (!retentionLive(retentionRegionOf(share))) expiredShareIds.add(share.shareId);
  }
  const filtered = sameReceivedShares(previous, live) ? previous : live;
  const loaded = options?.loaded ?? true;
  const retryCatalogShareIds = options?.retryCatalogShareIds?.size ? options.retryCatalogShareIds : undefined;
  receivedOwnerId = options?.ownerId !== undefined ? options.ownerId : getDataOwnerGeneration().dataOwnerId;
  receivedOwnerGeneration = options?.ownerGeneration ?? getDataOwnerGeneration().generation;
  const unchanged = filtered === previous
    && loaded === previousSnapshot.loaded
    && sameShareIdSet(retryCatalogShareIds, previousSnapshot.retryCatalogShareIds)
    && receivedOwnerId === previousOwnerId
    && receivedOwnerGeneration === previousOwnerGeneration;
  if (!unchanged) {
    receivedSnapshot = {
      received: filtered,
      loaded,
      ...(retryCatalogShareIds ? { retryCatalogShareIds } : {}),
    };
    expiredReadSource = null;
    expiredReadSnapshot = null;
    expiredReadKey = '';
  }
  invalidateShareCatalogs(previous, filtered, expiredShareIds.size > 0
    ? { ...options, retireShareIds: expiredShareIds } : options);
  const activeShareIds = new Set(filtered.map(share => share.shareId));
  for (const id of shareRetentionRegions.keys()) {
    if (!activeShareIds.has(id)) shareRetentionRegions.delete(id);
  }
  if (unchanged) {
    if (isWindowShown()) notifyProviderShareReceivedRepeat();
    else hiddenRepeatOwed = true;
    return;
  }
  for (const listener of receivedSubscribers) listener();
}

function clearReceivedIfOwnerChanged(ownerId: string | null = getDataOwnerGeneration().dataOwnerId): void {
  if (invitationsOwnerId !== ownerId) {
    setInvitations(EMPTY_INVITATIONS, ownerId, false);
  }
  if (receivedOwnerId === ownerId) return;
  if (receivedOwnerId !== null) retiredReceivedOwnerKeys.add(receivedOwnerId + ':' + receivedOwnerGeneration);
  const previous = receivedSnapshot.received;
  const changed = receivedSnapshot.loaded || previous.length > 0;
  receivedOwnerId = ownerId;
  receivedOwnerGeneration = getDataOwnerGeneration().generation;
  receivedSnapshot = EMPTY_OWNER_SNAPSHOT;
  expiredReadSource = null;
  expiredReadSnapshot = null;
  expiredReadKey = '';
  clearRegionRetention();
  clearHiddenRefreshes();
  if (changed) for (const listener of receivedSubscribers) listener();
}

function readRegionBudget(value: unknown): RegionBudget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const parsed: RegionBudget = {};
  for (const region of ['cn', 'global'] as const) {
    const item = (value as Record<string, unknown>)[region];
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || row.id.length === 0 || row.id.length > 256) continue;
    if (typeof row.remainingMs !== 'number' || !Number.isFinite(row.remainingMs)
      || row.remainingMs < 0 || row.remainingMs > PROVIDER_METADATA_TRUST_MS) continue;
    if (typeof row.generatedAt !== 'number' || !Number.isFinite(row.generatedAt) || row.generatedAt <= 0) continue;
    const order = typeof row.order === 'number' && Number.isInteger(row.order) && row.order >= 0
      ? row.order : undefined;
    parsed[region] = { id: row.id, ...(order === undefined ? {} : { order }),
      remainingMs: row.remainingMs, generatedAt: row.generatedAt };
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function readShareBudgetRegions(value: unknown): Readonly<Record<string, ShareRegion>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const parsed: Record<string, ShareRegion> = Object.create(null);
  let count = 0;
  for (const [shareId, region] of Object.entries(value as Record<string, unknown>)) {
    if (!shareId || shareId.length > 128) continue;
    if (region !== 'cn' && region !== 'global') continue;
    parsed[shareId] = region;
    count += 1;
  }
  return count > 0 ? parsed : undefined;
}

function readReceivedSnapshot(value: unknown): ProviderShareReceivedSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Partial<ProviderShareReceivedSnapshot>;
  if (!Array.isArray(row.received) || !Array.isArray(row.confirmedRegions)
    || !row.confirmedRegions.every(region => region === 'cn' || region === 'global')
    || !isDataOwnerPushStampCurrent(row.ownerStamp)) return null;
  const regionBudget = readRegionBudget(row.regionBudget);
  const shareBudgetRegions = readShareBudgetRegions(row.shareBudgetRegions);
  return {
    ownerStamp: row.ownerStamp,
    confirmedRegions: row.confirmedRegions,
    ...(typeof row.receivedChangeSequence === 'number' && Number.isSafeInteger(row.receivedChangeSequence)
      ? { receivedChangeSequence: row.receivedChangeSequence } : {}),
    received: row.received,
    ...(Array.isArray(row.invitations) ? { invitations: row.invitations } : {}),
    ...(Array.isArray(row.unavailableShareIds) ? { unavailableShareIds: row.unavailableShareIds.filter((id): id is string => typeof id === 'string') } : {}),
    ...(typeof row.active === 'boolean' ? { active: row.active } : {}),
    ...(regionBudget ? { regionBudget } : {}),
    ...(shareBudgetRegions ? { shareBudgetRegions } : {}),
  };
}

function applyReceivedSnapshot(snapshot: ProviderShareReceivedSnapshot, requestStart?: BudgetRequestStart, refreshCatalogs = false): void {
  const ownerId = snapshot.ownerStamp.dataOwnerId;
  const previous = receivedSnapshot.received;
  const ownerChanged = receivedOwnerId === null ? previous.length > 0 : receivedOwnerId !== ownerId;
  if (ownerChanged) clearRegionRetention();
  if (snapshot.active === false && snapshot.received.length === 0) {
    clearRegionRetention();
    setInvitations(EMPTY_INVITATIONS, ownerId, false);
    setReceived([], { clearEmpty: true, skipCatalogs: ownerChanged, ownerId });
    return;
  }
  advanceRegionRetention(snapshot.regionBudget, Date.now(), performance.now(), requestStart);
  const budget = snapshot.regionBudget;
  const acceptedConfirmed = snapshot.confirmedRegions.filter(region =>
    regionSourceCurrent(region, budget?.[region]?.id));
  const confirmed = new Set(acceptedConfirmed);
  const unavailable = new Set(snapshot.unavailableShareIds);
  const retryCatalogShareIds = new Set<string>();
  if (unavailable.size > 0) {
    if (!ownerChanged && receivedOwnerGeneration === snapshot.ownerStamp.ownerGeneration) {
      for (const id of receivedSnapshot.retryCatalogShareIds ?? []) {
        if (unavailable.has(id)) retryCatalogShareIds.add(id);
      }
    }
    const known = new Map((ownerChanged ? [] : previous).map(share => [share.shareId, share]));
    for (const share of snapshot.received) known.set(share.shareId, share);
    for (const id of unavailable) {
      const share = known.get(id);
      if (!share) continue;
      if (share.status === 'active' && !pluginEngineKeyFromProviderId(share.providerId)) retryCatalogShareIds.add(id);
      else retryCatalogShareIds.delete(id);
    }
  }
  const shareBudgetRegions = snapshot.shareBudgetRegions;
  const incomingRegionOf = (share: ProviderShareReceived): ShareRegion =>
    readShareBudgetRegionOverride(share.shareId, shareBudgetRegions) ?? share.owner.region;
  const incoming = snapshot.received.filter(share => {
    if (unavailable.has(share.shareId)) return false;
    const region = incomingRegionOf(share);
    return retentionLive(region) && regionSourceCurrent(region, budget?.[region]?.id);
  });
  const currentIds = new Set(incoming.map(share => share.shareId));
  const retained = ownerChanged ? [] : previous.filter(share => {
    if (unavailable.has(share.shareId) || currentIds.has(share.shareId)) return false;
    const region = retentionRegionOf(share, shareBudgetRegions);
    return !confirmed.has(region) && retentionLive(region);
  });
  for (const share of snapshot.received) {
    const region = incomingRegionOf(share);
    if (!currentIds.has(share.shareId) && retentionLive(region)) continue;
    if (region !== share.owner.region) shareRetentionRegions.set(share.shareId, region);
    else shareRetentionRegions.delete(share.shareId);
  }
  const loaded = acceptedConfirmed.length > 0 || incoming.length > 0
    || (!ownerChanged && previous.length > 0);
  const next = [...incoming, ...retained];
  setReceived(next, { clearEmpty: true, skipCatalogs: ownerChanged, ownerId,
    ownerGeneration: snapshot.ownerStamp.ownerGeneration, loaded,
    receivedChangeSequence: snapshot.receivedChangeSequence, retryCatalogShareIds,
    ...(refreshCatalogs ? { refreshShareIds: new Set(incoming.map(share => share.shareId)) } : {}) });
  setInvitations(
    snapshot.active === false ? EMPTY_INVITATIONS : (snapshot.invitations ?? EMPTY_INVITATIONS),
    ownerId,
    snapshot.active !== false,
  );
  armRegionRetentionTimer();
}

function applyReceivedSnapshotBudget(snapshot: ProviderShareReceivedSnapshot, requestStart?: BudgetRequestStart): void {
  setInvitations(
    snapshot.active === false ? EMPTY_INVITATIONS : (snapshot.invitations ?? EMPTY_INVITATIONS),
    snapshot.ownerStamp.dataOwnerId,
    snapshot.active !== false,
  );
  if (!advanceRegionRetention(snapshot.regionBudget, Date.now(), performance.now(), requestStart)) return;
  const previous = receivedSnapshot.received;
  const next = previous.filter(share => retentionLive(retentionRegionOf(share, snapshot.shareBudgetRegions)));
  if (next.length !== previous.length) {
    setReceived(next, { clearEmpty: true,
      ownerId: snapshot.ownerStamp.dataOwnerId, loaded: receivedSnapshot.loaded });
  } else {
    armRegionRetentionTimer();
  }
}

let membershipRequest = 0;
let membershipRetryTimer: ReturnType<typeof setTimeout> | null = null;
let membershipFailures = 0;
let favoriteRegionHints: { dataOwnerId: string | null; regions: ReadonlySet<ShareRegion> } = {
  dataOwnerId: null, regions: new Set(),
};

function hintedFavoriteRegions(dataOwnerId: string | null): readonly ShareRegion[] {
  return favoriteRegionHints.dataOwnerId === dataOwnerId ? [...favoriteRegionHints.regions] : [];
}

function refreshFavoriteMembership(api: ProviderShareApi): void {
  if (membershipRetryTimer) clearTimeout(membershipRetryTimer);
  membershipRetryTimer = null;
  const request = ++membershipRequest;
  const owner = getDataOwnerGeneration();
  const current = () => request === membershipRequest && isDataOwnerGenerationCurrent(owner);
  const retry = () => {
    if (!current()) return;
    const delay = Math.min(60_000, 5_000 * 2 ** Math.min(membershipFailures++, 4));
    membershipRetryTimer = setTimeout(() => {
      membershipRetryTimer = null;
      if (current()) refreshFavoriteMembership(api);
    }, delay);
  };
  void (async () => {
    try {
      let local: ShareRegion[] = [];
      try { local = getProviderShareFavoriteRegions(owner.dataOwnerId); }
      catch { }
      const regions = [...new Set([...local, ...hintedFavoriteRegions(owner.dataOwnerId)])];
      const requestStart = { wall: Date.now(), mono: performance.now() };
      const snapshot = await api.command({
        action: 'received-snapshot',
        favoriteRecovery: { ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }, regions },
      });
      if (!current()) return;
      if (!isDataOwnerPushStampCurrent(snapshot.ownerStamp)) { retry(); return; }
      const snapshotOwnerId = snapshot.ownerStamp.dataOwnerId;
      const retired = snapshotOwnerId !== null
        && retiredReceivedOwnerKeys.has(snapshotOwnerId + ':' + snapshot.ownerStamp.ownerGeneration);
      if (!retired && (receivedOwnerId !== snapshot.ownerStamp.dataOwnerId
        || !receivedSnapshot.loaded || snapshot.active === false || snapshot.regionBudget !== undefined)) {
        applyReceivedSnapshot(snapshot, requestStart);
      } else if (!retired) {
        applyReceivedSnapshotBudget(snapshot, requestStart);
      }
      const cleaned = reconcileProviderShareFavorites(snapshot);
      if (cleaned && !retired && snapshot.leftMemberRevision !== undefined) {
        const updated = await api.command({
          action: 'received-snapshot',
          favoriteRecovery: { ownerStamp: snapshot.ownerStamp, regions: [], cleanedLeftMemberRevision: snapshot.leftMemberRevision },
        });
        if (!current()) return;
        if (!isDataOwnerPushStampCurrent(updated.ownerStamp) || !reconcileProviderShareFavorites(updated)) { retry(); return; }
      }
      if (!cleaned || regions.some((region) => !snapshot.confirmedRegions.includes(region))) retry();
      else membershipFailures = 0;
    } catch { retry(); }
  })();
}

export function ensureProviderShareReceivedStarted(): void {
  clearReceivedIfOwnerChanged();
  if (receivedStarted) return;
  const api = providerShareApi();
  if (!api) return;
  receivedStarted = true;
  unsubscribeWindowShown = subscribeWindowShown((shown) => {
    if (shown) runHiddenRefreshes();
  });
  unsubscribeCatalogPush = window.electronAPI?.deviceLink?.onRemotePush?.(push => {
    if (push.channel !== 'maker:provider:changed' || !push.deviceId.startsWith('share:')) return;
    const matched = getReceivedSnapshot().received.find(share => providerShareAgentDeviceId(share.shareId) === push.deviceId && share.status === 'active');
    if (!matched) return;
    const continuity = readProviderMetadataContinuity(push.payload);
    if (pluginEngineKeyFromProviderId(matched.providerId)) {
      if (continuity?.remainingMs === 0) evictRemotePluginEngines(push.deviceId);
      else {
        markRemotePluginEnginesStale(push.deviceId);
        if (hasRemotePluginEngineInterest(push.deviceId)) void prefetchRemotePluginEngines(push.deviceId);
      }
      return;
    }
    if (continuity?.remainingMs === 0) {
      void refreshRemoteCatalogSnapshot(push.deviceId, push.payload, { retireOnly: true }).catch(() => undefined);
    } else if (hasSubscriptionShareCatalog(push.deviceId)) {
      void refreshRemoteCatalogSnapshot(push.deviceId, push.payload).catch(() => undefined);
    }
  });
  if (!api?.command || typeof api.onReceivedChanged !== 'function') return;
  api.onReceivedChanged((list) => {
    const pushed = Array.isArray(list) ? list : [];
    receivedPushSeq += 1;
    const seq = receivedPushSeq;
    const owner = getDataOwnerGeneration();
    clearReceivedIfOwnerChanged(owner.dataOwnerId);
    const requestStart = { wall: Date.now(), mono: performance.now() };
    void api.command({ action: 'received-snapshot' }).then((value) => {
      if (seq !== receivedPushSeq || !isDataOwnerGenerationCurrent(owner)) return;
      const snapshot = readReceivedSnapshot(value);
      if (snapshot) applyReceivedSnapshot(snapshot, requestStart, true);
      else setReceived(pushed, { ownerId: owner.dataOwnerId, refreshShareIds: new Set(pushed.map(share => share.shareId)) });
      refreshFavoriteMembership(api);
    }).catch(() => {
      if (seq !== receivedPushSeq || !isDataOwnerGenerationCurrent(owner)) return;
      setReceived(pushed, { ownerId: owner.dataOwnerId, refreshShareIds: new Set(pushed.map(share => share.shareId)) });
      refreshFavoriteMembership(api);
    });
  });
  const ownerAtRequest = getDataOwnerGeneration();
  clearReceivedIfOwnerChanged(ownerAtRequest.dataOwnerId);
  const seqAtRequest = receivedPushSeq;
  void (async () => {
    try {
      const requestStart = { wall: Date.now(), mono: performance.now() };
      const value = await api.command({ action: 'received-snapshot' });
      if (receivedPushSeq !== seqAtRequest || !isDataOwnerGenerationCurrent(ownerAtRequest)) return;
      const snapshot = readReceivedSnapshot(value);
      if (snapshot) {
        applyReceivedSnapshot(snapshot, requestStart);
        refreshFavoriteMembership(api);
        return;
      }
    } catch { }
    try {
      const list = await api.command({ action: 'received' });
      if (receivedPushSeq !== seqAtRequest || !isDataOwnerGenerationCurrent(ownerAtRequest)) return;
      clearReceivedIfOwnerChanged(ownerAtRequest.dataOwnerId);
      setReceived(list, { ownerId: ownerAtRequest.dataOwnerId });
      refreshFavoriteMembership(api);
    } catch (error: unknown) {
      log.debug('provider share received list unavailable', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (receivedPushSeq === seqAtRequest && isDataOwnerGenerationCurrent(ownerAtRequest)) refreshFavoriteMembership(api);
    }
  })();
}

export function refreshProviderShareFavoriteMembership(): void {
  clearReceivedIfOwnerChanged();
  if (!receivedStarted) {
    ensureProviderShareReceivedStarted();
    return;
  }
  const api = providerShareApi();
  if (api) refreshFavoriteMembership(api);
}

export function requestProviderShareFavoriteRegions(regions: readonly ShareRegion[]): void {
  const { dataOwnerId } = getDataOwnerGeneration();
  const known = favoriteRegionHints.dataOwnerId === dataOwnerId ? favoriteRegionHints.regions : new Set<ShareRegion>();
  if (regions.every((region) => known.has(region))) return;
  favoriteRegionHints = { dataOwnerId, regions: new Set([...known, ...regions]) };
  refreshProviderShareFavoriteMembership();
}

export function refreshProviderShareReceived(): void {
  const api = providerShareApi();
  if (!api) return;
  const ownerAtRequest = getDataOwnerGeneration();
  clearReceivedIfOwnerChanged(ownerAtRequest.dataOwnerId);
  const seqAtRequest = receivedPushSeq;
  void (async () => {
    try {
      const requestStart = { wall: Date.now(), mono: performance.now() };
      const value = await api.command({ action: 'received-snapshot' });
      if (receivedPushSeq !== seqAtRequest || !isDataOwnerGenerationCurrent(ownerAtRequest)) return;
      const snapshot = readReceivedSnapshot(value);
      if (snapshot) {
        applyReceivedSnapshot(snapshot, requestStart);
        refreshFavoriteMembership(api);
        return;
      }
    } catch { }
    try {
      const list = await api.command({ action: 'received' });
      if (receivedPushSeq !== seqAtRequest || !isDataOwnerGenerationCurrent(ownerAtRequest)) return;
      clearReceivedIfOwnerChanged(ownerAtRequest.dataOwnerId);
      setReceived(list, { ownerId: ownerAtRequest.dataOwnerId });
      refreshFavoriteMembership(api);
    } catch { }
  })();
}

function subscribeReceived(listener: () => void): () => void {
  ensureProviderShareReceivedStarted();
  receivedSubscribers.add(listener);
  return () => {
    receivedSubscribers.delete(listener);
  };
}

function getReceivedSnapshot(): ReceivedSnapshot {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (receivedOwnerId !== owner && (receivedOwnerId !== null || receivedSnapshot.loaded || receivedSnapshot.received.length > 0)) return EMPTY_OWNER_SNAPSHOT;
  const live = receivedSnapshot.received.filter(share => retentionLive(retentionRegionOf(share)));
  if (live.length === receivedSnapshot.received.length) return receivedSnapshot;
  const liveKey = live.map(share => share.shareId + '@' + retentionRegionOf(share)).join('|');
  if (expiredReadSource !== receivedSnapshot || expiredReadKey !== liveKey) {
    expiredReadSource = receivedSnapshot;
    expiredReadKey = liveKey;
    expiredReadSnapshot = { ...receivedSnapshot, received: live };
  }
  return expiredReadSnapshot!;
}

export function getReceivedProviderShare(shareId: string): ProviderShareReceived | null {
  return getReceivedSnapshot().received.find((share) => share.shareId === shareId) ?? null;
}

export function useProviderShareReceived(): ReceivedSnapshot {
  return useSyncExternalStore(subscribeReceived, getReceivedSnapshot, getReceivedSnapshot);
}

export function receivedSharesForDisplay(
  shares: readonly ProviderShareReceived[],
  catalogs: ReadonlyMap<string, DeviceProvidersPayload | null>,
): readonly ProviderShareReceived[] {
  if (shares !== getReceivedSnapshot().received
    || !isDataOwnerGenerationCurrent({ dataOwnerId: receivedOwnerId, generation: receivedOwnerGeneration })) return shares;
  return shares.map(share => {
    if (share.status !== 'active' || !share.hostOnline || !share.hostCapable
      || pluginEngineKeyFromProviderId(share.providerId)) return share;
    const deviceId = providerShareAgentDeviceId(share.shareId);
    const catalog = catalogs.get(deviceId);
    if (!catalog || !isCurrentShareCatalog(deviceId, catalog, labelChangedAt.get(share) ?? -Infinity)) return share;
    const provider = catalog.providers.find(entry => entry.id === share.providerId);
    if (!provider?.name.trim()) return share;
    const providerLabel = scrubProviderShareLabel(provider.name,
      [provider.subscriptionAccount?.identity, provider.openAiAccount?.identity], share.providerLabel);
    return providerLabel === share.providerLabel ? share : { ...share, providerLabel };
  });
}

function subscribeInvitations(listener: () => void): () => void {
  ensureProviderShareReceivedStarted();
  invitationSubscribers.add(listener);
  return () => {
    invitationSubscribers.delete(listener);
  };
}

export function getProviderShareInvitations(): readonly ProviderShareInvitation[] {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (invitationsOwnerId !== owner) return EMPTY_INVITATIONS;
  return invitationsState;
}

export function useProviderShareInvitations(): readonly ProviderShareInvitation[] {
  return useSyncExternalStore(subscribeInvitations, getProviderShareInvitations, getProviderShareInvitations);
}

export function getProviderShareInvitationsActive(): boolean {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (invitationsOwnerId !== owner) return false;
  return invitationsActive;
}

export function useProviderShareInvitationsActive(): boolean {
  return useSyncExternalStore(subscribeInvitations, getProviderShareInvitationsActive, getProviderShareInvitationsActive);
}

let pendingRequests: readonly ProviderSharePendingRequest[] = [];
const pendingSubscribers = new Set<() => void>();

function setPending(next: readonly ProviderSharePendingRequest[]): void {
  pendingRequests = next;
  for (const listener of pendingSubscribers) listener();
}

let pendingReshares: readonly ProviderSharePendingReshare[] = [];
const reshareSubscribers = new Set<() => void>();

function setPendingReshares(next: readonly ProviderSharePendingReshare[]): void {
  if (next.length === 0 && pendingReshares.length === 0) return;
  pendingReshares = next;
  for (const listener of reshareSubscribers) listener();
}

export function publishProviderShareOwnerState(state: ProviderShareOwnerState, options: { hostDeviceId?: string } = {}): void {
  if (!options.hostDeviceId) setPendingReshares(state.ready ? pendingResharesFromOwned(state.shares) : []);
  const pending = pendingRequestsFromOwnerState(state);
  if (!options.hostDeviceId) {
    setPending(pending);
    return;
  }
  const remotePending = pending
    .filter((item) => !item.hostDeviceId || item.hostDeviceId === options.hostDeviceId)
    .map((item) => item.hostDeviceId ? item : { ...item, hostDeviceId: options.hostDeviceId });
  setPending([
    ...pendingRequests.filter((item) => item.hostDeviceId !== options.hostDeviceId),
    ...remotePending,
  ]);
}

export function getProviderSharePendingReshares(): readonly ProviderSharePendingReshare[] {
  return pendingReshares;
}

function subscribeReshares(listener: () => void): () => void {
  reshareSubscribers.add(listener);
  return () => {
    reshareSubscribers.delete(listener);
  };
}

export function useProviderSharePendingReshares(): readonly ProviderSharePendingReshare[] {
  return useSyncExternalStore(subscribeReshares, getProviderSharePendingReshares, getProviderSharePendingReshares);
}

export function addProviderShareRequested(event: ProviderShareRequestedEvent): void {
  if (pendingRequests.some((item) => item.request.requestId === event.request.requestId)) return;
  setPending([...pendingRequests, {
    request: event.request,
    share: event.share,
    ...(event.hostDeviceId ? { hostDeviceId: event.hostDeviceId } : {}),
    ...(event.quiet ? { quiet: true } : {}),
  }]);
}

export function removeProviderSharePendingRequest(requestId: string): void {
  if (!pendingRequests.some((item) => item.request.requestId === requestId)) return;
  setPending(pendingRequests.filter((item) => item.request.requestId !== requestId));
}

export function getProviderSharePendingRequests(): readonly ProviderSharePendingRequest[] {
  return pendingRequests;
}

function subscribePending(listener: () => void): () => void {
  pendingSubscribers.add(listener);
  return () => {
    pendingSubscribers.delete(listener);
  };
}

export function useProviderSharePendingRequests(): readonly ProviderSharePendingRequest[] {
  return useSyncExternalStore(subscribePending, getProviderSharePendingRequests, getProviderSharePendingRequests);
}

interface ProviderShareApprovalSelection {
  item: ProviderSharePendingRequest;
  onClose: () => void;
  trigger: HTMLElement | null;
}
let approvalSelection: ProviderShareApprovalSelection | null = null;
const approvalSubscribers = new Set<() => void>();

function setApprovalSelection(next: ProviderShareApprovalSelection | null): void {
  approvalSelection = next;
  for (const listener of approvalSubscribers) listener();
}

export function presentProviderShareApproval(
  item: ProviderSharePendingRequest,
  onClose: () => void,
  trigger: HTMLElement | null,
): () => void {
  const selection = { item, onClose, trigger };
  setApprovalSelection(selection);
  return () => { if (approvalSelection === selection) setApprovalSelection(null); };
}

function subscribeApprovalSelection(listener: () => void): () => void {
  approvalSubscribers.add(listener);
  return () => { approvalSubscribers.delete(listener); };
}

function getApprovalSelection(): ProviderShareApprovalSelection | null { return approvalSelection; }

export function useProviderShareApprovalSelection(): ProviderShareApprovalSelection | null {
  return useSyncExternalStore(subscribeApprovalSelection, getApprovalSelection, getApprovalSelection);
}

export async function refreshProviderShareOwnerPending(): Promise<ProviderShareOwnerState | null> {
  const api = providerShareApi();
  if (!api) return null;
  try {
    const state = await api.command({ action: 'owned', range: 'month' });
    publishProviderShareOwnerState(state);
    return state;
  } catch (error) {
    log.debug('provider share owner state unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export function resetProviderShareStoreForTests(): void {
  unsubscribeCatalogPush?.();
  unsubscribeCatalogPush = undefined;
  unsubscribeWindowShown?.();
  unsubscribeWindowShown = undefined;
  clearHiddenRefreshes();
  receivedSnapshot = { received: [], loaded: false };
  receivedOwnerId = null;
  retiredReceivedOwnerKeys.clear();
  receivedOwnerGeneration = 0;
  expiredReadSource = null;
  expiredReadSnapshot = null;
  expiredReadKey = '';
  clearRegionRetention();
  receivedStarted = false;
  receivedPushSeq = 0;
  membershipRequest += 1;
  if (membershipRetryTimer) clearTimeout(membershipRetryTimer);
  membershipRetryTimer = null;
  membershipFailures = 0;
  favoriteRegionHints = { dataOwnerId: null, regions: new Set() };
  receivedSubscribers.clear();
  invitationsOwnerId = null;
  invitationsActive = false;
  invitationsState = EMPTY_INVITATIONS;
  invitationSubscribers.clear();
  pendingRequests = [];
  pendingSubscribers.clear();
  approvalSelection = null;
  approvalSubscribers.clear();
  pendingReshares = [];
  reshareSubscribers.clear();
}
