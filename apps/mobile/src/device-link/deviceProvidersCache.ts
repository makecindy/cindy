import { getColdStartValue, metadataDiskDeadline, putColdStartValue } from '../session/mobileColdStartCache';
import { displayProviderPayload } from '../session/coldStartProjection';
import { actualSourceIdForModel, nativeDefaultSourceId, type ProviderView } from '@cindy/model-providers/registry';
import { isPreconditionFailedRemoteError } from '@cindy/maker-shared/device-link-contract';
import { MetadataSnapshotExpiry, isProviderAccessDeniedError, isScopedPeer, MOBILE_BOUND_BYOK_PICKER_CAPABILITY, providerPickerListArgs, type MobileBoundByokCatalog, type ProviderMetadataContinuity, type ProviderPickerModel } from '@cindy/device-link';

export const REMOTE_PROVIDER_AUTO_REFRESH_MIN_INTERVAL_MS = 5 * 60_000;
export const REMOTE_PROVIDER_AUTO_REFRESH_ERROR_BACKOFF_MS = 30_000;

export interface DeviceProvidersPayload {
  providers: ProviderView[];
  mobileBoundByok?: MobileBoundByokCatalog;
  deferredProviderIds?: string[];
  providerContinuity?: ProviderMetadataContinuity;
  providerOrder?: string[];
  modelVisibilityOverrides?: Record<string, boolean>;
}

export function mobileProviderPickerListArgs(deviceId: string, retainedModel?: ProviderPickerModel) {
  const [options] = providerPickerListArgs(retainedModel);
  if (deviceId && !isScopedPeer(deviceId)) options!.capabilities.push(MOBILE_BOUND_BYOK_PICKER_CAPABILITY);
  return [options];
}

export type DeviceProvidersFetcher = () => Promise<DeviceProvidersPayload>;

export interface RetainedProviderCatalog {
  base: DeviceProvidersPayload;
  key: string;
  payload: DeviceProvidersPayload;
}

export function retainedProviderModelKey(route: ProviderPickerModel): string {
  return JSON.stringify([route.agent, route.providerId, route.modelId]);
}

export function needsRetainedProviderModel(
  base: DeviceProvidersPayload,
  route: ProviderPickerModel,
  projectProviders?: (providers: readonly ProviderView[]) => ProviderView[],
): boolean {
  const deferred = base.deferredProviderIds;
  if (!route.modelId || !deferred?.length) return false;
  if (route.providerId !== null) return deferred.includes(route.providerId);
  const providers = projectProviders ? projectProviders(base.providers) : base.providers;
  const source = actualSourceIdForModel(providers, null, route.modelId, route.agent);
  if (!source) return true;
  const candidates = new Set([...deferred, source]);
  const ordered = new Set(base.providerOrder?.filter(id => candidates.has(id)));
  const ids = ordered.size === candidates.size ? [...ordered] : [...candidates];
  return nativeDefaultSourceId(ids.map(id => ({ id })), route.agent) !== source;
}

export function taskProviderCatalog(
  base: DeviceProvidersPayload,
  ...catalogs: (RetainedProviderCatalog | undefined)[]
): DeviceProvidersPayload {
  const matches = catalogs.filter((catalog): catalog is RetainedProviderCatalog => catalog?.base === base);
  if (!matches.length) return base;
  const kept = new Map<string, ProviderView>();
  const visibility = { ...base.modelVisibilityOverrides };
  for (const { payload } of matches) {
    Object.assign(visibility, payload.modelVisibilityOverrides);
    for (const provider of payload.providers) {
      const previous = kept.get(provider.id);
      if (!previous) {
        kept.set(provider.id, provider);
        continue;
      }
      const models = { ...previous.models };
      for (const agent of Object.keys(provider.models) as (keyof ProviderView['models'])[]) {
        const entries = models[agent] ?? [];
        models[agent] = [...entries, ...(provider.models[agent] ?? []).filter(m => !entries.some(old => old.id === m.id))];
      }
      kept.set(provider.id, { ...previous, models });
    }
  }
  return orderDeviceProviders({ ...base, providers: [...base.providers.filter(p => !kept.has(p.id)), ...kept.values()],
    modelVisibilityOverrides: visibility });
}

function providerErrorCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code !== 'IPC_ERROR') return code;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /^(?:Error invoking remote method '[^']+': Error: )?\[([A-Z0-9_]+)\]/.exec(message)?.[1];
}

export function isDeviceProvidersVisibilityNotReadyError(error: unknown): boolean {
  return providerErrorCode(error) === 'MODEL_VISIBILITY_NOT_READY';
}

export function isDeviceProvidersUnsupportedError(error: unknown): boolean {
  const code = providerErrorCode(error);
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
}

const SUPERSEDED_PROVIDER_READ = Symbol.for('cindy.deviceProviders.superseded');

export function createSupersededProviderReadError(message = 'Provider read superseded'): Error {
  return Object.assign(new Error(message), { [SUPERSEDED_PROVIDER_READ]: true });
}

export function isDeviceProvidersSupersededError(error: unknown): boolean {
  if (error && typeof error === 'object' && SUPERSEDED_PROVIDER_READ in error) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message === 'Catalog refresh superseded' || message === 'Provider read superseded';
}

export function orderDeviceProviders(payload: DeviceProvidersPayload): DeviceProvidersPayload {
  if (!Array.isArray(payload.providerOrder)) return payload;
  const byId = new Map(payload.providers.map(provider => [provider.id, provider]));
  const providers: ProviderView[] = [];
  const seen = new Set<string>();
  for (const id of payload.providerOrder) {
    const provider = byId.get(id);
    if (!provider || seen.has(id)) continue;
    seen.add(id);
    providers.push(provider);
  }
  for (const provider of payload.providers) {
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    providers.push(provider);
  }
  return { ...payload, providers };
}

async function requestDeviceProviders(
  fetcher: DeviceProvidersFetcher,
  isCurrent: () => boolean,
): Promise<DeviceProvidersPayload> {
  for (let attempt = 0; ; attempt++) {
    try {
      return orderDeviceProviders(await fetcher());
    } catch (error) {
      if (!isDeviceProvidersVisibilityNotReadyError(error) || attempt >= 2 || !isCurrent()) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      if (!isCurrent()) throw error;
    }
  }
}

const retainedReads = new WeakMap<DeviceProvidersPayload, Map<string, Promise<DeviceProvidersPayload>>>();
export function readRetainedProviderModel(base: DeviceProvidersPayload, key: string, fetcher: DeviceProvidersFetcher) {
  const reads = retainedReads.get(base) ?? new Map<string, Promise<DeviceProvidersPayload>>();
  const existing = reads.get(key);
  if (existing) return existing;
  retainedReads.set(base, reads);
  const pending = fetcher().finally(() => reads.delete(key));
  reads.set(key, pending);
  return pending;
}

const cache = new Map<string, DeviceProvidersPayload>();
const displayCache = new Map<string, DeviceProvidersPayload>();
const expiry = new MetadataSnapshotExpiry({ boundUnstampedRetention: true });
const inflight = new Map<string, Promise<DeviceProvidersPayload>>();
const readGeneration = new WeakMap<Promise<DeviceProvidersPayload>, number>();
const deviceGen = new Map<string, number>();
const listeners = new Map<string, Set<(payload: DeviceProvidersPayload) => void>>();
const errorListeners = new Map<string, Set<(error: unknown) => void>>();

export function subscribeDeviceProvidersError(deviceId: string, listener: (error: unknown) => void): () => void {
  const bucket = errorListeners.get(deviceId) ?? new Set<(error: unknown) => void>();
  bucket.add(listener);
  errorListeners.set(deviceId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) errorListeners.delete(deviceId);
  };
}

function notifyDeviceProvidersError(deviceId: string, error: unknown): void {
  if (isDeviceProvidersUnsupportedError(error) || isProviderAccessDeniedError(error)
    || isPreconditionFailedRemoteError(error) || isDeviceProvidersVisibilityNotReadyError(error)) {
    putColdStartValue('providers', deviceId, null);
    cache.delete(deviceId);
    displayCache.delete(deviceId);
    if (!isDeviceProvidersVisibilityNotReadyError(error)) expiry.forget(deviceId);
  }
  for (const listener of errorListeners.get(deviceId) ?? []) listener(error);
}

const deviceFetchEpoch = new Map<string, number>();

export function markDeviceFetchEpoch(deviceId: string, epoch: number): void {
  deviceFetchEpoch.set(deviceId, epoch);
}

export function getDeviceFetchEpoch(deviceId: string): number | undefined {
  return deviceFetchEpoch.get(deviceId);
}

function notifyDeviceProviders(deviceId: string, payload: DeviceProvidersPayload): void {
  for (const listener of listeners.get(deviceId) ?? []) listener(payload);
}

export function hasDeviceProvidersConsumers(deviceId: string): boolean {
  return listeners.has(deviceId);
}

export function subscribeDeviceProviders(
  deviceId: string,
  listener: (payload: DeviceProvidersPayload) => void,
): () => void {
  const bucket = listeners.get(deviceId) ?? new Set<(payload: DeviceProvidersPayload) => void>();
  bucket.add(listener);
  listeners.set(deviceId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(deviceId);
  };
}

export function getCachedDeviceProviders(
  deviceId: string,
  options?: { allowRetainedDisplay?: boolean },
): DeviceProvidersPayload | undefined {
  if (!expiry.valid(deviceId)) return undefined;
  const live = cache.get(deviceId);
  if (live || !options?.allowRetainedDisplay) return live;
  const retained = displayCache.get(deviceId);
  if (retained) return retained;
  const saved = getColdStartValue('providers', deviceId);
  return saved ? displayProviderPayload(saved) : undefined;
}

function fetchDeviceProvidersInternal(
  deviceId: string,
  fetcher: DeviceProvidersFetcher,
  retriedSuperseded: boolean,
): Promise<DeviceProvidersPayload> {
  const cached = getCachedDeviceProviders(deviceId);
  if (cached) return Promise.resolve(cached);
  const fp = freshInflight.get(deviceId)?.promise;
  if (fp) {
    return joinProviderRead(
      deviceId,
      fp,
      (fromSuperseded) => fetchDeviceProvidersInternal(deviceId, fetcher, retriedSuperseded || fromSuperseded),
      retriedSuperseded,
    );
  }
  const ip = inflight.get(deviceId);
  if (ip) {
    return joinProviderRead(
      deviceId,
      ip,
      (fromSuperseded) => fetchDeviceProvidersInternal(deviceId, fetcher, retriedSuperseded || fromSuperseded),
      retriedSuperseded,
    );
  }

  const startGen = deviceGen.get(deviceId) ?? 0;
  const isCurrent = (): boolean => (deviceGen.get(deviceId) ?? 0) === startGen;

  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const p = requestDeviceProviders(fetcher, isCurrent)
    .then((res) => {
      const payload: DeviceProvidersPayload = {
        providers: res?.providers ?? [],
        ...(!isScopedPeer(deviceId) && res?.mobileBoundByok?.version === 1
          && Array.isArray(res.mobileBoundByok.routes) ? { mobileBoundByok: res.mobileBoundByok } : {}),
        ...(res?.deferredProviderIds ? { deferredProviderIds: res.deferredProviderIds } : {}),
        ...(res?.providerOrder ? { providerOrder: res.providerOrder } : {}),
        ...(res?.providerContinuity !== undefined ? { providerContinuity: res.providerContinuity } : {}),
        ...(res?.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: res.modelVisibilityOverrides }
          : {}),
      };
      if (isCurrent()) {
        if (!expiry.remember(deviceId, payload, requestedAt, () => expireDeviceProviders(deviceId))) {
          cache.delete(deviceId);
          displayCache.delete(deviceId);
          throw new Error('[MODEL_VISIBILITY_NOT_READY] Provider directory snapshot expired');
        }
        putColdStartValue('providers', deviceId, payload, metadataDiskDeadline(payload, requestedAt));
        cache.set(deviceId, payload);
        displayCache.set(deviceId, payload);
        inflight.delete(deviceId);
        notifyDeviceProviders(deviceId, payload);
      }
      return payload;
    })
    .catch((e) => {
      if (inflight.get(deviceId) === p) inflight.delete(deviceId);
      if (isCurrent()) {
        if (!isDeviceProvidersSupersededError(e)) notifyDeviceProvidersError(deviceId, e);
      }
      throw e;
    });
  inflight.set(deviceId, p);
  readGeneration.set(p, startGen);
  void p.finally(() => {
    if (inflight.get(deviceId) === p) inflight.delete(deviceId);
  }).catch(() => undefined);
  return p;
}

export async function fetchDeviceProviders(
  deviceId: string,
  fetcher: DeviceProvidersFetcher,
): Promise<DeviceProvidersPayload> {
  return fetchDeviceProvidersInternal(deviceId, fetcher, false);
}

function joinProviderRead(
  deviceId: string,
  pending: Promise<DeviceProvidersPayload>,
  next: (fromSuperseded: boolean) => Promise<DeviceProvidersPayload>,
  retriedSuperseded = false,
): Promise<DeviceProvidersPayload> {
  const generation = getDeviceProvidersGen(deviceId);
  if (readGeneration.get(pending) === generation) {
    if (retriedSuperseded) return pending;
    return pending.catch((error: unknown) => {
      if (isDeviceProvidersSupersededError(error) && getDeviceProvidersGen(deviceId) === generation) {
        return next(true);
      }
      throw error;
    });
  }
  return pending.catch(() => undefined).then(() => {
    if (getDeviceProvidersGen(deviceId) !== generation) throw createSupersededProviderReadError('Provider read superseded');
    return next(false);
  });
}

export function invalidateDeviceProvidersForRefresh(deviceId: string): void {
  expiry.retain(deviceId);
  cache.delete(deviceId);
  deviceGen.set(deviceId, getDeviceProvidersGen(deviceId) + 1);
  notifyDeviceProvidersGen(deviceId, 'fresh-invalidate');
}

const freshInflight = new Map<string, { promise: Promise<DeviceProvidersPayload>; foreground: boolean }>();

export async function fetchDeviceProvidersFresh(
  deviceId: string,
  fetcher: DeviceProvidersFetcher,
  options?: { background?: boolean },
): Promise<DeviceProvidersPayload> {
  const foreground = options?.background === false;
  const fp = freshInflight.get(deviceId);
  if (fp && (!foreground || fp.foreground)) {
    return joinProviderRead(deviceId, fp.promise, (fromSuperseded) => fetchDeviceProvidersInternal(deviceId, fetcher, fromSuperseded));
  }

  let bumped = false;
  if (fp) {
    freshInflight.delete(deviceId);
    if (readGeneration.get(fp.promise) === getDeviceProvidersGen(deviceId)) {
      deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
      notifyDeviceProvidersGen(deviceId, 'fresh-invalidate');
      bumped = true;
    }
  }

  const ip = inflight.get(deviceId);
  if (!foreground && ip && readGeneration.get(ip) !== getDeviceProvidersGen(deviceId)) {
    return joinProviderRead(deviceId, ip, (fromSuperseded) => fetchDeviceProvidersInternal(deviceId, fetcher, fromSuperseded));
  }
  if (ip) {
    inflight.delete(deviceId);
    if (!bumped && readGeneration.get(ip) === getDeviceProvidersGen(deviceId)) {
      deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
      notifyDeviceProvidersGen(deviceId, 'fresh-invalidate');
    }
  }

  const startGen = deviceGen.get(deviceId) ?? 0;
  const isCurrent = (): boolean => (deviceGen.get(deviceId) ?? 0) === startGen;

  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const p = requestDeviceProviders(fetcher, isCurrent)
    .then((res) => {
      const payload: DeviceProvidersPayload = {
        providers: res?.providers ?? [],
        ...(!isScopedPeer(deviceId) && res?.mobileBoundByok?.version === 1
          && Array.isArray(res.mobileBoundByok.routes) ? { mobileBoundByok: res.mobileBoundByok } : {}),
        ...(res?.deferredProviderIds ? { deferredProviderIds: res.deferredProviderIds } : {}),
        ...(res?.providerOrder ? { providerOrder: res.providerOrder } : {}),
        ...(res?.providerContinuity !== undefined ? { providerContinuity: res.providerContinuity } : {}),
        ...(res?.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: res.modelVisibilityOverrides }
          : {}),
      };
      if (freshInflight.get(deviceId)?.promise === p) freshInflight.delete(deviceId);
      if (isCurrent()) {
        if (!expiry.remember(deviceId, payload, requestedAt, () => expireDeviceProviders(deviceId))) {
          cache.delete(deviceId);
          displayCache.delete(deviceId);
          throw new Error('[MODEL_VISIBILITY_NOT_READY] Provider directory snapshot expired');
        }
        putColdStartValue('providers', deviceId, payload, metadataDiskDeadline(payload, requestedAt));
        cache.set(deviceId, payload);
        displayCache.set(deviceId, payload);
        notifyDeviceProviders(deviceId, payload);
      }
      return payload;
    })
    .catch((error: unknown) => {
      if (freshInflight.get(deviceId)?.promise === p) freshInflight.delete(deviceId);
      if (isCurrent() && !isDeviceProvidersSupersededError(error)) notifyDeviceProvidersError(deviceId, error);
      throw error;
    });
  freshInflight.set(deviceId, { promise: p, foreground });
  readGeneration.set(p, startGen);
  void p.finally(() => {
    if (freshInflight.get(deviceId)?.promise === p) freshInflight.delete(deviceId);
  }).catch(() => undefined);
  return p;
}

export function markDeviceProvidersStale(deviceId: string): void {
  expiry.retain(deviceId);
  cache.delete(deviceId);
  inflight.delete(deviceId);
  freshInflight.delete(deviceId);
  deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
  notifyDeviceProvidersGen(deviceId, 'stale');
}

export function evictDeviceProviders(deviceId: string): void {
  putColdStartValue('providers', deviceId, null);
  cache.delete(deviceId);
  displayCache.delete(deviceId);
  expiry.forget(deviceId);
  inflight.delete(deviceId);
  freshInflight.delete(deviceId);
  deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
  notifyDeviceProvidersGen(deviceId, 'evict');
}

function expireDeviceProviders(deviceId: string): void {
  cache.delete(deviceId);
  displayCache.delete(deviceId);
  expiry.forget(deviceId);
  inflight.delete(deviceId);
  freshInflight.delete(deviceId);
  deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
  const generation = deviceGen.get(deviceId) ?? 0;
  queueMicrotask(() => {
    if ((deviceGen.get(deviceId) ?? 0) !== generation) return;
    notifyDeviceProvidersGen(deviceId, 'evict');
  });
}

export function getDeviceProvidersGen(deviceId: string): number {
  return deviceGen.get(deviceId) ?? 0;
}

export type DeviceProvidersGenInvalidationReason = 'evict' | 'clear' | 'fresh-invalidate' | 'stale';

const genListeners = new Map<string, Set<(reason: DeviceProvidersGenInvalidationReason) => void>>();

export function subscribeDeviceProvidersGen(
  deviceId: string,
  listener: (reason: DeviceProvidersGenInvalidationReason) => void,
): () => void {
  const bucket = genListeners.get(deviceId) ?? new Set<(reason: DeviceProvidersGenInvalidationReason) => void>();
  bucket.add(listener);
  genListeners.set(deviceId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) genListeners.delete(deviceId);
  };
}

function notifyDeviceProvidersGen(
  deviceId: string,
  reason: DeviceProvidersGenInvalidationReason,
): void {
  for (const listener of genListeners.get(deviceId) ?? []) listener(reason);
}

const autoRefreshInflight = new Map<string, Promise<void>>();
const autoRefreshNextAllowedAt = new Map<string, number>();
const autoRefreshUnsupportedEpoch = new Map<string, number>();

export function clearRemoteProviderAutoRefreshUnsupported(deviceId: string): void {
  autoRefreshUnsupportedEpoch.delete(deviceId);
  autoRefreshInflight.delete(deviceId);
}

export function isRemoteProviderAutoRefreshEligibleDevice(deviceId: string | undefined): deviceId is string {
  return Boolean(deviceId && !isScopedPeer(deviceId) && !deviceId.startsWith('share:'));
}

export async function requestRemoteProviderModelsAutoRefresh(
  deviceId: string,
  connectionEpoch: number,
  trigger: () => Promise<void>,
  now: () => number = Date.now,
): Promise<boolean> {
  if (!isRemoteProviderAutoRefreshEligibleDevice(deviceId)) return false;
  if (autoRefreshUnsupportedEpoch.get(deviceId) === connectionEpoch) return false;
  if (autoRefreshInflight.has(deviceId)) return false;
  const startedAt = now();
  if ((autoRefreshNextAllowedAt.get(deviceId) ?? 0) > startedAt) return false;
  let completed = false;
  const flight = Promise.resolve()
    .then(() => trigger())
    .then(
      () => {
        completed = true;
        if (autoRefreshInflight.get(deviceId) === flight) {
          autoRefreshNextAllowedAt.set(deviceId, now() + REMOTE_PROVIDER_AUTO_REFRESH_MIN_INTERVAL_MS);
        }
      },
      (error: unknown) => {
        if (autoRefreshInflight.get(deviceId) !== flight) return;
        if (isDeviceProvidersUnsupportedError(error)) {
          autoRefreshUnsupportedEpoch.set(deviceId, connectionEpoch);
          return;
        }
        autoRefreshNextAllowedAt.set(deviceId, now() + REMOTE_PROVIDER_AUTO_REFRESH_ERROR_BACKOFF_MS);
      },
    )
    .finally(() => {
      if (autoRefreshInflight.get(deviceId) === flight) autoRefreshInflight.delete(deviceId);
    });
  autoRefreshInflight.set(deviceId, flight);
  await flight;
  return completed;
}

export function clearAllDeviceProviders(): void {
  const ids = new Set<string>([
    ...cache.keys(),
    ...displayCache.keys(),
    ...inflight.keys(),
    ...freshInflight.keys(),
    ...deviceGen.keys(),
  ]);
  cache.clear();
  displayCache.clear();
  expiry.clear();
  inflight.clear();
  freshInflight.clear();
  deviceFetchEpoch.clear();
  autoRefreshInflight.clear();
  autoRefreshNextAllowedAt.clear();
  autoRefreshUnsupportedEpoch.clear();
  for (const id of ids) {
    deviceGen.set(id, (deviceGen.get(id) ?? 0) + 1);
    notifyDeviceProvidersGen(id, 'clear');
  }
}
