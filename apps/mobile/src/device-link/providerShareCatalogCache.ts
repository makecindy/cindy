import { isProviderAccessDeniedError, parseProviderShareReceivedCatalogs, scrubSharedProvider,
  readProviderMetadataContinuity, MetadataSnapshotExpiry, PROVIDER_METADATA_TRUST_MS,
  type ProviderShareFavoriteSource } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '../auth/authOwnerGeneration';
import { displayProviderShareEntries } from '../session/coldStartProjection';
import {
  getColdStartRelayGeneration,
  getColdStartRelayKey,
  getColdStartScope,
  getColdStartValue,
  metadataDiskDeadline,
  putColdStartValue,
  subscribeColdStart,
  subscribeColdStartRelayRoute,
} from '../session/mobileColdStartCache';
import {
  isDeviceProvidersUnsupportedError,
  orderDeviceProviders,
  type DeviceProvidersPayload,
} from './deviceProvidersCache';

export interface ProviderShareCatalogEntry {
  agentDeviceId: string;
  shareId: string;
  providerId: string;
  providerLabel: string;
  ownerName: string;
  status: 'active' | 'paused';
  hostOnline: boolean;
  favoriteSource?: ProviderShareFavoriteSource;
  payload: DeviceProvidersPayload | null;
}

const WIRE_PROTOCOLS = new Set([
  'anthropic-messages',
  'openai-responses',
  'openai-chat',
  'google-generative-ai',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isProviderModel(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { efforts, defaultEffort, contextWindow } = value;
  return (
    typeof value.id === 'string'
    && value.id.length > 0
    && typeof value.name === 'string'
    && typeof contextWindow === 'number'
    && Number.isFinite(contextWindow)
    && contextWindow > 0
    && isStringArray(efforts)
    && (defaultEffort === undefined || defaultEffort === null
      || (typeof defaultEffort === 'string' && efforts.includes(defaultEffort)))
    && isOptionalBoolean(value.disabled)
    && isOptionalBoolean(value.supportsFastMode)
    && isOptionalBoolean(value.defaultEnabled)
  );
}

function isProviderRoute(value: unknown): boolean {
  return (
    isRecord(value)
    && isOptionalBoolean(value.disabled)
    && (value.wireProtocol === undefined || WIRE_PROTOCOLS.has(value.wireProtocol as string))
  );
}

function parseProvider(value: unknown): ProviderView | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || value.id.length === 0 || typeof value.name !== 'string') return null;
  if (!isStringArray(value.agents) || typeof value.connected !== 'boolean') return null;
  if (!isOptionalBoolean(value.suspended)) return null;
  if (!isRecord(value.models)) return null;
  const models: Record<string, unknown[]> = {};
  for (const [agent, entries] of Object.entries(value.models)) {
    if (!Array.isArray(entries)) return null;
    models[agent] = entries.filter(isProviderModel);
  }
  const rawRouting = value.routing;
  if (rawRouting !== undefined && (!isRecord(rawRouting) || !Object.values(rawRouting).every(isProviderRoute))) {
    return null;
  }
  const routing: Record<string, unknown> = { ...(rawRouting ?? {}) };
  for (const agent of value.agents) {
    if (routing[agent] === undefined) routing[agent] = {};
  }
  return scrubSharedProvider({ ...value, models, routing }) as unknown as ProviderView;
}

export function parseProviderShareCatalogPayload(
  value: unknown,
  providerId: string,
): DeviceProvidersPayload | null {
  if (!isRecord(value) || !Array.isArray(value.providers)) return null;
  const providers = value.providers
    .map(parseProvider)
    .filter((provider): provider is ProviderView => provider !== null && provider.id === providerId);
  const overrides = isRecord(value.modelVisibilityOverrides)
    ? Object.fromEntries(
        Object.entries(value.modelVisibilityOverrides).filter(
          (entry): entry is [string, boolean] => typeof entry[1] === 'boolean',
        ),
      )
    : undefined;
  return orderDeviceProviders({
    providers,
    ...(readProviderMetadataContinuity(value) ? { providerContinuity: readProviderMetadataContinuity(value) } : {}),
    ...(isStringArray(value.providerOrder) ? { providerOrder: value.providerOrder } : {}),
    ...(overrides !== undefined ? { modelVisibilityOverrides: overrides } : {}),
  });
}

export function parseProviderShareCatalogs(value: unknown): ProviderShareCatalogEntry[] {
  return parseProviderShareReceivedCatalogs(value).map((share) => ({
    agentDeviceId: share.agentDeviceId,
    shareId: share.shareId,
    providerId: share.providerId,
    providerLabel: share.providerLabel,
    ownerName: share.owner.displayName,
    status: share.status,
    hostOnline: share.hostOnline,
    ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
    payload: parseProviderShareCatalogPayload(share.catalog, share.providerId),
  }));
}

export function parseProviderShareCatalogsResult(value: unknown): { entries: ProviderShareCatalogEntry[]; ready: boolean } {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as { ready?: unknown } : {};
  return { entries: parseProviderShareCatalogs(value), ready: row.ready !== false };
}

export function mergeProviderShareCatalogs(
  previous: readonly ProviderShareCatalogEntry[],
  next: readonly ProviderShareCatalogEntry[],
): ProviderShareCatalogEntry[] {
  const before = new Map(previous.map((share) => [share.agentDeviceId, share]));
  return next.map((share) => {
    if (share.status !== 'active') return { ...share, payload: null };
    if (share.payload) return share;
    const last = before.get(share.agentDeviceId);
    return last?.payload && last.providerId === share.providerId ? { ...share, payload: last.payload } : share;
  });
}

const cache = new Map<string, ProviderShareCatalogEntry[]>();
const expiry = new MetadataSnapshotExpiry();
const completeness = new Map<string, boolean>();
const retention = new Map<string, Retention>();
const payloadDeadlines = new Map<string, { wallUntil: number; monoUntil: number }>();
const observedAt = new Map<string, { wall: number; mono: number }>();
const pendingNotifications = new Set<string>();
const expiryKeys = new Map<string, Set<string>>();
const expiryKey = (deviceId: string, shareId: string) => JSON.stringify([deviceId, shareId]);
const inflight = new Map<string, Promise<ProviderShareCatalogEntry[]>>();
const refreshSeq = new Map<string, number>();
const generations = new Map<string, number>();
const listeners = new Map<string, Set<(entries: ProviderShareCatalogEntry[]) => void>>();

const generationOf = (deviceId: string): number => generations.get(deviceId) ?? 0;

function canUseColdStartShares(): boolean {
  const scope = getColdStartScope();
  if (!scope) return false;
  const owner = getMobileAuthOwner();
  if (owner.switching) return false;
  if (owner.accountKey && scope.accountKey !== owner.accountKey) return false;
  if (owner.accountKey && scope.relayKey !== getColdStartRelayKey()) return false;
  return true;
}

function diskProviderShares(deviceId: string): ProviderShareCatalogEntry[] | undefined {
  if (!canUseColdStartShares()) return undefined;
  const stored = getColdStartValue('providerShares', deviceId);
  return stored ? displayProviderShareEntries(stored) : undefined;
}

function sharesDiskDeadline(
  entries: readonly ProviderShareCatalogEntry[],
  requestedAt: { wall: number; mono: number },
): number {
  let deadline = requestedAt.wall + PROVIDER_METADATA_TRUST_MS;
  for (const share of entries) {
    if (share.status === 'active' && share.payload) {
      deadline = Math.min(deadline, metadataDiskDeadline(share.payload, requestedAt));
    }
  }
  return deadline;
}

interface Retention {
  deviceId: string;
  shareId: string;
  key: string;
  wallUntil: number;
  monoUntil: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function notifyCatalogs(deviceId: string, entries: ProviderShareCatalogEntry[]): void {
  pendingNotifications.delete(deviceId);
  for (const listener of listeners.get(deviceId) ?? []) listener(entries);
}

function scheduleCatalogNotification(deviceId: string): void {
  if (pendingNotifications.has(deviceId)) return;
  pendingNotifications.add(deviceId);
  queueMicrotask(() => {
    if (!pendingNotifications.delete(deviceId)) return;
    const entries = cache.get(deviceId);
    if (entries) notifyCatalogs(deviceId, entries);
  });
}

function clearRetention(key: string): void {
  const row = retention.get(key);
  if (!row) return;
  if (row.timer !== undefined) clearTimeout(row.timer);
  retention.delete(key);
}

function clearDeviceRetention(deviceId: string): void {
  for (const [key, row] of retention) if (row.deviceId === deviceId) clearRetention(key);
}

function clearAllRetention(): void {
  for (const row of retention.values()) if (row.timer !== undefined) clearTimeout(row.timer);
  retention.clear();
}

function removeCatalogEntry(deviceId: string, shareId: string, notify: boolean): boolean {
  const entries = cache.get(deviceId);
  if (!entries) return false;
  const next = entries.filter(entry => entry.shareId !== shareId);
  if (next.length === entries.length) return false;
  cache.set(deviceId, next);
  if (canUseColdStartShares()) {
    putColdStartValue('providerShares', deviceId, next);
  }
  const key = expiryKey(deviceId, shareId);
  expiry.forget(key);
  expiryKeys.get(deviceId)?.delete(key);
  payloadDeadlines.delete(key);
  observedAt.delete(key);
  clearRetention(key);
  if (notify) notifyCatalogs(deviceId, next);
  return true;
}

function armRetention(row: Retention): void {
  const delay = Math.max(0, Math.min(row.wallUntil - Date.now(), row.monoUntil - performance.now()));
  row.timer = setTimeout(() => {
    if (retention.get(row.key) !== row) return;
    if (Date.now() < row.wallUntil && performance.now() < row.monoUntil) {
      armRetention(row);
      return;
    }
    removeCatalogEntry(row.deviceId, row.shareId, true);
  }, delay);
  (row.timer as { unref?: () => void }).unref?.();
}

function retainMissing(deviceId: string, share: ProviderShareCatalogEntry): boolean {
  const key = expiryKey(deviceId, share.shareId);
  const existing = retention.get(key);
  if (existing) {
    if (Date.now() < existing.wallUntil && performance.now() < existing.monoUntil) return true;
    clearRetention(key);
    return false;
  }
  const wallNow = Date.now(), monoNow = performance.now();
  const payload = payloadDeadlines.get(key);
  const observed = observedAt.get(key);
  const baseWall = observed?.wall ?? wallNow;
  const baseMono = observed?.mono ?? monoNow;
  const wallUntil = Math.min(baseWall + PROVIDER_METADATA_TRUST_MS, payload?.wallUntil ?? Number.POSITIVE_INFINITY);
  const monoUntil = Math.min(baseMono + PROVIDER_METADATA_TRUST_MS, payload?.monoUntil ?? Number.POSITIVE_INFINITY);
  if (wallUntil <= wallNow || monoUntil <= monoNow) return false;
  const row: Retention = { deviceId, shareId: share.shareId, key, wallUntil, monoUntil, timer: undefined };
  retention.set(key, row);
  armRetention(row);
  return true;
}

function pruneExpiredRetention(deviceId: string): boolean {
  let removed = false;
  for (const [key, row] of retention) {
    if (row.deviceId !== deviceId) continue;
    if (Date.now() < row.wallUntil && performance.now() < row.monoUntil) continue;
    removed = removeCatalogEntry(deviceId, row.shareId, false) || removed;
  }
  return removed;
}

export function isProviderShareCatalogComplete(deviceId: string): boolean | undefined {
  const live = completeness.get(deviceId);
  if (live !== undefined) return live;
  return diskProviderShares(deviceId) !== undefined ? false : undefined;
}

export function getCachedProviderShareCatalogs(deviceId: string): ProviderShareCatalogEntry[] | undefined {
  if (pruneExpiredRetention(deviceId)) scheduleCatalogNotification(deviceId);
  const entries = cache.get(deviceId);
  if (!entries) return diskProviderShares(deviceId);
  const checked = entries.map(share => ({ share, valid: expiry.valid(expiryKey(deviceId, share.shareId)) }));
  if (checked.every(row => row.valid)) return entries;
  return checked.map(row => row.valid ? row.share : { ...row.share, payload: null });
}

export function subscribeProviderShareCatalogs(
  deviceId: string,
  listener: (entries: ProviderShareCatalogEntry[]) => void,
): () => void {
  const bucket = listeners.get(deviceId) ?? new Set<(entries: ProviderShareCatalogEntry[]) => void>();
  bucket.add(listener);
  listeners.set(deviceId, bucket);
  const offColdStart = subscribeColdStart(() => {
    if (cache.has(deviceId)) return;
    const disk = diskProviderShares(deviceId);
    if (disk) listener(disk);
  });
  return () => {
    offColdStart();
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(deviceId);
  };
}

export function refreshProviderShareCatalogs(
  deviceId: string,
  fetcher: () => Promise<unknown>,
  options?: { force?: boolean },
): Promise<ProviderShareCatalogEntry[]> {
  const pending = inflight.get(deviceId);
  if (pending && !options?.force) return pending;
  const startGeneration = generationOf(deviceId);
  const owner = getMobileAuthOwner();
  const capturedRelayGeneration = getColdStartRelayGeneration();
  const seq = (refreshSeq.get(deviceId) ?? 0) + 1;
  refreshSeq.set(deviceId, seq);
  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const request = Promise.resolve()
    .then(fetcher)
    .then(parseProviderShareCatalogsResult, (error: unknown) => {
      if (isDeviceProvidersUnsupportedError(error)) return { entries: [], ready: true };
      if (
        isProviderAccessDeniedError(error)
        && generationOf(deviceId) === startGeneration
        && refreshSeq.get(deviceId) === seq
        && isMobileAuthOwnerCurrent(owner)
        && getColdStartRelayGeneration() === capturedRelayGeneration
      ) {
        evictProviderShareCatalogs(deviceId);
      }
      throw error;
    })
    .then((result) => {
      const parsed = result.entries;
      if (
        generationOf(deviceId) !== startGeneration
        || refreshSeq.get(deviceId) !== seq
        || !isMobileAuthOwnerCurrent(owner)
        || getColdStartRelayGeneration() !== capturedRelayGeneration
      ) return parsed;
      completeness.set(deviceId, result.ready);
      const invalid = new Set<string>();
      for (const share of parsed) {
        const key = expiryKey(deviceId, share.shareId);
        clearRetention(key);
        observedAt.set(key, { wall: requestedAt.wall, mono: requestedAt.mono });
        if (share.status !== 'active') {
          expiry.forget(key);
          payloadDeadlines.delete(key);
          invalid.add(share.shareId);
        }
        else if (share.payload) {
          const keys = expiryKeys.get(deviceId) ?? new Set<string>(); keys.add(key); expiryKeys.set(deviceId, keys);
          if (!expiry.remember(key, share.payload, requestedAt, () => {
            const entries = cache.get(deviceId);
            if (!entries) return;
            const next = entries.map(entry => entry.shareId === share.shareId ? { ...entry, payload: null } : entry);
            cache.set(deviceId, next);
            scheduleCatalogNotification(deviceId);
          })) {
            payloadDeadlines.delete(key);
            invalid.add(share.shareId);
          } else {
            const remaining = readProviderMetadataContinuity(share.payload)?.remainingMs;
            if (remaining !== undefined) payloadDeadlines.set(key, {
              wallUntil: requestedAt.wall + remaining, monoUntil: requestedAt.mono + remaining });
            else payloadDeadlines.delete(key);
          }
        }
      }
      const previous = (getCachedProviderShareCatalogs(deviceId) ?? []).map(share => invalid.has(share.shareId) ? { ...share, payload: null } : share);
      const previousById = new Map(previous.map(share => [share.shareId, share]));
      const next = parsed.map(share => invalid.has(share.shareId) ? { ...share, payload: null } : share);
      for (const share of next) {
        if (share.payload || share.status !== 'active') continue;
        if (!previousById.get(share.shareId)?.payload) payloadDeadlines.delete(expiryKey(deviceId, share.shareId));
      }
      if (!result.ready) {
        const present = new Set(next.map(share => share.agentDeviceId));
        for (const share of previous) {
          if (present.has(share.agentDeviceId)) continue;
          if (retainMissing(deviceId, share)) next.push(share);
        }
      } else {
        clearDeviceRetention(deviceId);
      }
      const merged = mergeProviderShareCatalogs(previous, next);
      const kept = new Set(merged.map(share => expiryKey(deviceId, share.shareId)));
      for (const [key, row] of retention) if (row.deviceId === deviceId && !kept.has(key)) clearRetention(key);
      for (const key of [...observedAt.keys()]) {
        if (JSON.parse(key)[0] === deviceId && !kept.has(key)) observedAt.delete(key);
      }
      for (const key of [...payloadDeadlines.keys()]) {
        if (JSON.parse(key)[0] === deviceId && !kept.has(key)) payloadDeadlines.delete(key);
      }
      const deviceExpiryKeys = expiryKeys.get(deviceId);
      if (deviceExpiryKeys) {
        for (const key of [...deviceExpiryKeys]) {
          if (kept.has(key)) continue;
          expiry.forget(key);
          deviceExpiryKeys.delete(key);
        }
      }
      cache.set(deviceId, merged);
      if (canUseColdStartShares() && (result.ready || merged.length > 0)) {
        putColdStartValue('providerShares', deviceId, merged, sharesDiskDeadline(merged, requestedAt));
      }
      notifyCatalogs(deviceId, merged);
      return merged;
    });
  inflight.set(deviceId, request);
  void request
    .finally(() => {
      if (inflight.get(deviceId) === request) inflight.delete(deviceId);
    })
    .catch(() => undefined);
  return request;
}

const evictedShareVersions = new Map<string, number>();

export function evictProviderShareCatalogs(deviceId: string): void {
  if (canUseColdStartShares()) {
    putColdStartValue('providerShares', deviceId, null);
  }
  evictedShareVersions.delete(deviceId);
  clearDeviceRetention(deviceId);
  pendingNotifications.delete(deviceId);
  for (const key of [...observedAt.keys()]) if (JSON.parse(key)[0] === deviceId) observedAt.delete(key);
  for (const key of [...payloadDeadlines.keys()]) if (JSON.parse(key)[0] === deviceId) payloadDeadlines.delete(key);
  for (const key of expiryKeys.get(deviceId) ?? []) expiry.forget(key);
  expiryKeys.delete(deviceId);
  completeness.delete(deviceId);
  cache.delete(deviceId);
  inflight.delete(deviceId);
  refreshSeq.delete(deviceId);
  generations.set(deviceId, generationOf(deviceId) + 1);
  for (const listener of listeners.get(deviceId) ?? []) listener([]);
}

export function evictProviderShareCatalogsForVersion(deviceId: string, version: number): boolean {
  if (evictedShareVersions.get(deviceId) === version) return false;
  evictProviderShareCatalogs(deviceId);
  evictedShareVersions.set(deviceId, version);
  return true;
}

export function clearAllProviderShareCatalogs(): void {
  const ids = new Set([...cache.keys(), ...inflight.keys(), ...generations.keys(), ...listeners.keys()]);
  evictedShareVersions.clear();
  cache.clear();
  completeness.clear();
  clearAllRetention();
  observedAt.clear();
  pendingNotifications.clear();
  payloadDeadlines.clear();
  expiry.clear(); expiryKeys.clear();
  inflight.clear();
  refreshSeq.clear();
  for (const id of ids) generations.set(id, generationOf(id) + 1);
  for (const bucket of [...listeners.values()]) {
    for (const listener of [...bucket]) listener([]);
  }
}

subscribeMobileAuthOwner(() => clearAllProviderShareCatalogs());
subscribeColdStartRelayRoute(() => clearAllProviderShareCatalogs());
