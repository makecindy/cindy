import { useEffect, useState } from 'react';
import {
  canProbeModelCatalogTransport,
  invokeModelCatalog,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  MODEL_CATALOG_TARGET_ACCESS_REVOKED,
  MODEL_CATALOG_TARGET_OFFLINE,
  modelCatalogTransportErrorMessage,
  probeModelCatalogTransportReady,
  type ModelCatalogLinkShape,
} from '@/lib/invokeModelCatalog';
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog';

import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  MetadataSnapshotExpiry,
  REMOTE_CATALOG_FRESH_MS,
  readProviderMetadataContinuity,
  isProviderAccessDeniedError,
  type ProviderMetadataContinuity,
} from '@cindy/device-link';
import {
  clearRemoteDeviceProviderModelsAutoRefreshUnsupported,
  resetRemoteDeviceProviderModelsAutoRefresh,
} from '@/lib/remoteProviderModelAutoRefresh';
import type { ProviderView } from '@cindy/model-providers';
import { defaultEffortForCapabilities } from '@cindy/model-providers';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cancelCatalogRecovery, trackCatalogRecovery } from '@/lib/catalogRecovery';
import {
  captureRoutedCatalogReadTicket,
  clearRoutedCatalogNegativeCacheForAgentDevice,
  clearRoutedCatalogNegativeCacheForTaskDevice,
  noteRoutedCatalogRefusal,
  noteRoutedCatalogSuccess,
  resetRoutedCatalogAvailability,
  retainRoutedCatalogConsumer,
} from '@/lib/routedCatalogAvailability';
import { isCatalogAuthorizationPending, isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';

import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('useDeviceProviders');

type DeviceLinkShape = ModelCatalogLinkShape;

function getDeviceLink(): DeviceLinkShape | null {
  const dl = (
    window as unknown as {
      electronAPI?: { deviceLink?: DeviceLinkShape };
    }
  ).electronAPI?.deviceLink;
  return dl ?? null;
}

export interface DeviceProvidersPayload {
  deferredProviderIds?: string[];
  byokReadUnavailable?: boolean;
  providers: ProviderView[];
  providerContinuity?: ProviderMetadataContinuity;
  modelVisibilityOverrides?: Record<string, boolean>;
}

const EMPTY_PAYLOAD: DeviceProvidersPayload = { providers: [] };
const cache = new Map<string, DeviceProvidersPayload>();
const lastCheckedAt = new WeakMap<DeviceProvidersPayload, number>();
const confirmedReadStartedAt = new WeakMap<DeviceProvidersPayload, number>();
const shareReads = new WeakMap<DeviceProvidersPayload, { owner: ReturnType<typeof getDataOwnerGeneration>; startedAt: number }>();
const displayCache = new Map<string, DeviceProvidersPayload>();
const expiry = new MetadataSnapshotExpiry({ boundUnstampedRetention: true });
const subscriptionFetchedAt = new Map<string, number>();
const inflight = new Map<string, Promise<DeviceProvidersPayload>>();
const deviceGen = new Map<string, number>();
const EXPIRY_REREAD_MIN_INTERVAL_MS = 5_000;
const expiryRereadAt = new Map<string, number>();
export type DeviceProvidersEvent =
  | { status: 'loading'; retainDisplaySnapshot?: boolean }
  | { status: 'stale' }
  | ({ status: 'ready' } & DeviceProvidersPayload)
  | { status: 'error'; error: string; unsupported: boolean; clearDisplay?: true };
const listeners = new Map<string, Set<(event: DeviceProvidersEvent) => void>>();
const observers = new Map<string, Set<(event: DeviceProvidersEvent) => void>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isProviderWireProtocol(value: unknown): boolean {
  return (
    value === undefined ||
    value === 'anthropic-messages' ||
    value === 'openai-responses' ||
    value === 'openai-chat' ||
    value === 'google-generative-ai'
  );
}

function isProviderModel(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const efforts = value.efforts;
  const defaultEffort = value.defaultEffort;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    typeof value.contextWindow === 'number' &&
    Number.isFinite(value.contextWindow) &&
    value.contextWindow > 0 &&
    Array.isArray(efforts) &&
    efforts.every((effort) => typeof effort === 'string') &&
    (defaultEffort === undefined || defaultEffort === null ||
      (typeof defaultEffort === 'string' && efforts.includes(defaultEffort))) &&
    isOptionalBoolean(value.disabled) &&
    isOptionalBoolean(value.supportsFastMode) &&
    isOptionalBoolean(value.defaultEnabled)
  );
}

function isProviderRoute(value: unknown): boolean {
  return (
    isRecord(value) &&
    isOptionalBoolean(value.disabled) &&
    isProviderWireProtocol(value.wireProtocol)
  );
}

function sanitizeProviderModels(
  models: unknown,
): Record<string, unknown[]> | null {
  if (!isRecord(models)) return null;
  const sanitized: Record<string, unknown[]> = {};
  for (const [agent, entries] of Object.entries(models)) {
    if (!Array.isArray(entries)) return null;
    sanitized[agent] = entries.filter(isProviderModel).map((entry: Record<string, unknown>) =>
      entry.defaultEffort === undefined
        ? { ...entry, defaultEffort: defaultEffortForCapabilities(entry.efforts as string[]) }
        : entry,
    );
  }
  return sanitized;
}

function isProviderView(value: unknown): value is ProviderView {
  if (!isRecord(value)) return false;
  const routing = value.routing;
  const models = sanitizeProviderModels(value.models);
  if (!models) return false;
  value.models = models;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    Array.isArray(value.agents) &&
    value.agents.every((agent) => typeof agent === 'string') &&
    (routing === undefined ||
      (isRecord(routing) && Object.values(routing).every(isProviderRoute))) &&
    typeof value.connected === 'boolean' &&
    isOptionalBoolean(value.suspended)
  );
}

export function parseDeviceProvidersPayload(value: unknown): DeviceProvidersPayload {
  if (!isRecord(value)) {
    throw new Error('Invalid provider list response');
  }
  if (!Array.isArray(value.providers)) {
    throw new Error('Invalid provider list response');
  }
  const rawProviders = value.providers;
  const providersIn = rawProviders.filter(isProviderView);
  if (providersIn.length === 0 && rawProviders.length > 0) {
    throw new Error('Invalid provider list response');
  }
  const overrides = value.modelVisibilityOverrides;
  if (
    overrides !== undefined &&
    (!isRecord(overrides) ||
      Object.values(overrides).some((visible) => typeof visible !== 'boolean'))
  ) {
    throw new Error('Invalid provider visibility response');
  }
  const providers = providersIn.map((provider) => {
    const routing = { ...(provider.routing ?? {}) } as ProviderView['routing'];
    for (const agent of provider.agents) {
      if (routing[agent as keyof ProviderView['routing']] === undefined) {
        Object.assign(routing, { [agent]: {} });
      }
    }
    return { ...provider, routing };
  });
  return {
    providers,
    ...(Array.isArray(value.deferredProviderIds) ? { deferredProviderIds: value.deferredProviderIds.filter((id): id is string => typeof id === 'string') } : {}),
    ...(value.byokReadUnavailable === true ? { byokReadUnavailable: true } : {}),
    ...(readProviderMetadataContinuity(value) ? { providerContinuity: readProviderMetadataContinuity(value) } : {}),
    ...(overrides !== undefined
      ? { modelVisibilityOverrides: overrides as Record<string, boolean> }
      : {}),
  };
}

export function isDeviceProvidersUnsupportedError(error: unknown): boolean {
  return extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
}

function notifyDeviceProviders(deviceId: string, event: DeviceProvidersEvent): void {
  const bucket = listeners.get(deviceId);
  if (bucket) {
    const generation = getDeviceProvidersGeneration(deviceId);
    trackCatalogRecovery(bucket, event, deviceId, () => getDeviceProvidersGeneration(deviceId) === generation,
      () => fetchDeviceProviders(deviceId, true));
    for (const listener of bucket) listener(event);
  }
  for (const observer of observers.get(deviceId) ?? []) observer(event);
}

function recheckWhenRecovered(deviceId: string): void {
  const bucket = listeners.get(deviceId);
  if (!bucket) return;
  const generation = getDeviceProvidersGeneration(deviceId);
  trackCatalogRecovery(bucket, { status: 'stale' }, deviceId,
    () => getDeviceProvidersGeneration(deviceId) === generation, () => fetchDeviceProviders(deviceId, true));
}

function keepCachedAfterFailedCheck(deviceId: string, cached: DeviceProvidersPayload): DeviceProvidersPayload {
  confirmedReadStartedAt.delete(cached);
  shareReads.delete(cached);
  if (lastCheckedAt.has(cached)) lastCheckedAt.set(cached, Date.now());
  else recheckWhenRecovered(deviceId);
  return cached;
}

export function subscribeDeviceProviders(
  deviceId: string,
  listener: (event: DeviceProvidersEvent) => void,
  options?: { observeOnly?: boolean },
): () => void {
  const subscriptions = options?.observeOnly ? observers : listeners;
  const bucket = subscriptions.get(deviceId) ?? new Set<(event: DeviceProvidersEvent) => void>();
  bucket.add(listener);
  subscriptions.set(deviceId, bucket);
  const releaseConsumer = options?.observeOnly ? null : retainRoutedCatalogConsumer(deviceId);
  if (!options?.observeOnly && bucket.size === 1) {
    const cached = getCachedDeviceProviders(deviceId);
    if (cached && !lastCheckedAt.has(cached)) void fetchDeviceProviders(deviceId).catch(() => undefined);
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    bucket.delete(listener);
    if (bucket.size === 0) {
      cancelCatalogRecovery(bucket);
      subscriptions.delete(deviceId);
    }
    releaseConsumer?.();
  };
}

async function fetchDeviceProviders(deviceId: string, revalidate = false): Promise<DeviceProvidersPayload> {
  if (isModelCatalogTargetRevoked(deviceId)) {
    if (cache.has(deviceId) || displayCache.has(deviceId) || inflight.has(deviceId)) {
      evictDeviceProviders(deviceId, { directOnly: true, keepIdle: true, error: MODEL_CATALOG_TARGET_ACCESS_REVOKED });
    } else {
      notifyDeviceProviders(deviceId, {
        status: 'error',
        error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
        unsupported: false,
        clearDisplay: true,
      });
    }
    throw new Error(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
  }
  const cached = getCachedDeviceProviders(deviceId);
  if (cached) {
    const checkedAt = lastCheckedAt.get(cached);
    if (checkedAt !== undefined) {
      const age = Date.now() - checkedAt;
      if (!revalidate || (age >= 0 && age < REMOTE_CATALOG_FRESH_MS)) return cached;
    }
  }
  if (isModelCatalogTargetDisconnected(deviceId)) {
    if (cached) return cached;
    notifyDeviceProviders(deviceId, { status: 'error', error: MODEL_CATALOG_TARGET_OFFLINE, unsupported: false });
    throw new Error(MODEL_CATALOG_TARGET_OFFLINE);
  }
  const ip = inflight.get(deviceId);
  if (ip) return ip;

  const startOwner = getDataOwnerGeneration();
  const startGen = deviceGen.get(deviceId) ?? 0;
  const isCurrent = (): boolean =>
    isDataOwnerGenerationCurrent(startOwner) && (deviceGen.get(deviceId) ?? 0) === startGen;

  const dl = getDeviceLink();
  if (!dl) throw new Error('device-link IPC not available');
  if (canProbeModelCatalogTransport(dl, deviceId)) {
    const status = await probeModelCatalogTransportReady(dl, deviceId);
    if (!isDataOwnerGenerationCurrent(startOwner)) {
      throw new Error(modelCatalogTransportErrorMessage(status === 'ready' ? 'not-connected' : status));
    }
    const refreshedCache = getCachedDeviceProviders(deviceId);
    if (status !== 'access-revoked' && refreshedCache && refreshedCache !== cached) return refreshedCache;
    const activeInflight = inflight.get(deviceId);
    if (activeInflight) return activeInflight;
    if (!isCurrent()) {
      throw new Error(modelCatalogTransportErrorMessage(status === 'ready' ? 'not-connected' : status));
    }
    if (status !== 'ready') {
      if (refreshedCache && (status === 'unavailable' || status === 'not-connected')) {
        return keepCachedAfterFailedCheck(deviceId, refreshedCache);
      }
      const message = modelCatalogTransportErrorMessage(status);
      const scopedEvict = status === 'access-revoked' || status === 'control-disabled'
        ? { keepIdle: true as const, error: message, routedScope: 'task' as const }
        : { keepIdle: true as const, error: message };
      if (refreshedCache) {
        evictDeviceProviders(deviceId, scopedEvict);
      } else {
        if (status === 'access-revoked') {
          displayCache.delete(deviceId);
          expiry.forget(deviceId);
          subscriptionFetchedAt.delete(deviceId);
        }
        notifyDeviceProviders(deviceId, {
          status: 'error',
          error: message,
          unsupported: false,
          ...(status === 'access-revoked' ? { clearDisplay: true as const } : {}),
        });
      }
      throw new Error(message);
    }
  }
  const request = async (): Promise<DeviceProvidersPayload> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await invokeModelCatalog(dl, deviceId, 'maker:provider:list', [
          { capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] },
        ]) as DeviceProvidersPayload;
      } catch (error) {
        if (extractIpcError(error)?.code !== 'MODEL_VISIBILITY_NOT_READY' || attempt >= 2 || !isCurrent()) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
        if (!isCurrent()) throw error;
      }
    }
  };
  const availabilityTicket = captureRoutedCatalogReadTicket(deviceId);
  const requestedAt = { wall: Date.now(), mono: performance.now() };
  const p = request()
    .then((res) => {
      const payload = parseDeviceProvidersPayload(res);
      if (isCurrent()) {
        if (!expiry.remember(deviceId, payload, requestedAt, () => {
          const expiredGen = evictDeviceProviders(deviceId, { directOnly: true, deferNotify: true });
          queueMicrotask(() => {
            if (cache.has(deviceId) || (deviceGen.get(deviceId) ?? 0) !== expiredGen) return;
            const now = performance.now();
            const last = expiryRereadAt.get(deviceId);
            if ((listeners.get(deviceId)?.size ?? 0) > 0
              && !isModelCatalogTargetDisconnected(deviceId)
              && !isModelCatalogTargetRevoked(deviceId)
              && (last === undefined || now - last >= EXPIRY_REREAD_MIN_INTERVAL_MS)) {
              if (expiryRereadAt.size >= 256) expiryRereadAt.clear();
              expiryRereadAt.set(deviceId, now);
              void fetchDeviceProviders(deviceId).catch(() => undefined);
              return;
            }
            notifyDeviceProviders(deviceId, { status: 'error',
              error: '[MODEL_VISIBILITY_NOT_READY] Provider directory snapshot expired',
              unsupported: false });
          });
        })) {
          cache.delete(deviceId);
          displayCache.delete(deviceId);
          throw new Error('[MODEL_VISIBILITY_NOT_READY] Provider directory snapshot expired');
        }
        noteRoutedCatalogSuccess(availabilityTicket);
        const stillUnchecked = payload.providerContinuity?.stale === true
          && (cached ? !lastCheckedAt.has(cached) : parseModelCatalogKey(deviceId) !== null);
        if (!stillUnchecked) lastCheckedAt.set(payload, Date.now());
        if (payload.providerContinuity?.stale === false) confirmedReadStartedAt.set(payload, requestedAt.mono);
        if (deviceId.startsWith('share:') && !payload.providerContinuity?.stale) {
          shareReads.set(payload, { owner: startOwner, startedAt: requestedAt.mono });
        }
        cache.set(deviceId, payload);
        displayCache.set(deviceId, payload);
        if (deviceId.startsWith('share:') && payload.providers.some(provider => !!provider.subscriptionFastPolicy))
          subscriptionFetchedAt.set(deviceId, Date.now());
        else subscriptionFetchedAt.delete(deviceId);
        inflight.delete(deviceId);
        notifyDeviceProviders(deviceId, { status: 'ready', ...payload });
        if (stillUnchecked) recheckWhenRecovered(deviceId);
      }
      return payload;
    })
    .catch((e) => {
      noteRoutedCatalogRefusal(availabilityTicket, e);
      if (isCurrent()) {
        inflight.delete(deviceId);
        const message = e instanceof Error ? e.message : String(e);
        const nextUnsupported = isDeviceProvidersUnsupportedError(e);
        if (isProviderAccessDeniedError(e) || nextUnsupported || !isTemporaryCatalogFailure(message)) {
          cache.delete(deviceId);
          displayCache.delete(deviceId);
          if (isProviderAccessDeniedError(e)) expiry.forget(deviceId);
        } else if (isCatalogAuthorizationPending(message)) {
          cache.delete(deviceId);
          expiry.retain(deviceId);
        } else if (cached && getCachedDeviceProviders(deviceId) === cached) {
          return keepCachedAfterFailedCheck(deviceId, cached);
        }
        notifyDeviceProviders(deviceId, {
          status: 'error',
          error: message,
          unsupported: nextUnsupported,
        });
      }
      throw e;
    });
  inflight.set(deviceId, p);
  return p;
}

export interface UseDeviceProvidersResult extends Pick<DeviceProvidersPayload, 'providers' | 'providerContinuity' | 'modelVisibilityOverrides'> {
  loading: boolean;
  error: string | null;
  unsupported: boolean;
}

export function useDeviceProviders(deviceId?: string): UseDeviceProvidersResult {
  const initialFresh = deviceId ? getCachedDeviceProviders(deviceId) : null;
  const initialPayload = initialFresh ?? (
    deviceId ? getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true }) : null
  );
  const [ownerDeviceId, setOwnerDeviceId] = useState<string | null>(
    initialPayload ? (deviceId ?? null) : null,
  );
  const [payload, setPayload] = useState<DeviceProvidersPayload>(initialPayload ?? EMPTY_PAYLOAD);
  const [loading, setLoading] = useState(() => !!deviceId && !initialFresh);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);

  useEffect(() => {
    if (!deviceId) {
      setOwnerDeviceId(null);
      setPayload(EMPTY_PAYLOAD);
      setLoading(false);
      setError(null);
      setUnsupported(false);
      return;
    }
    let cancelled = false;
    const unsubscribe = subscribeDeviceProviders(deviceId, (event) => {
      if (cancelled) return;
      if (event.status === 'stale') {
        setOwnerDeviceId(deviceId);
        setLoading(false);
        setError(null);
        setUnsupported(false);
        return;
      }
      if (event.status === 'loading') {
        if (!event.retainDisplaySnapshot) setPayload(EMPTY_PAYLOAD);
        setOwnerDeviceId(deviceId);
        setLoading(true);
        setError(null);
        setUnsupported(false);
        return;
      }
      if (event.status === 'error') {
        setOwnerDeviceId(deviceId);
        if (event.clearDisplay || event.unsupported || !isTemporaryCatalogFailure(event.error)) {
          setPayload(EMPTY_PAYLOAD);
        }
        setLoading(false);
        setError(event.error);
        setUnsupported(event.unsupported);
        return;
      }
      setOwnerDeviceId(deviceId);
      setPayload({
        providers: event.providers,
        ...(event.providerContinuity ? { providerContinuity: event.providerContinuity } : {}),
        ...(event.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: event.modelVisibilityOverrides }
          : {}),
      });
      setError(null);
      setUnsupported(false);
      setLoading(false);
    });
    const cleanup = () => {
      cancelled = true;
      unsubscribe();
    };
    const cached = getCachedDeviceProviders(deviceId);
    if (cached) {
      setOwnerDeviceId(deviceId);
      setPayload(cached);
      setError(null);
      setUnsupported(false);
      setLoading(false);
      return cleanup;
    }
    const retained = getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true });
    setOwnerDeviceId(deviceId);
    setPayload(retained ?? EMPTY_PAYLOAD);
    setLoading(true);
    setError(null);
    setUnsupported(false);
    const remoteGeneration = deviceGen.get(deviceId) ?? 0;
    fetchDeviceProviders(deviceId)
      .catch((e: unknown) => {
        if (cancelled) return;
        if ((deviceGen.get(deviceId) ?? 0) !== remoteGeneration) return;
        const message = e instanceof Error ? e.message : String(e);
        const nextUnsupported = isDeviceProvidersUnsupportedError(e);
        if (nextUnsupported || !isTemporaryCatalogFailure(message)) setPayload(EMPTY_PAYLOAD);
        setError(message);
        setUnsupported(nextUnsupported);
      })
      .finally(() => {
        if (cancelled || (deviceGen.get(deviceId) ?? 0) !== remoteGeneration) return;
        setLoading(false);
      });
    return cleanup;
  }, [deviceId]);

  const ownsSelectedDevice = ownerDeviceId === (deviceId ?? null);
  const syncCached = !ownsSelectedDevice && deviceId ? getCachedDeviceProviders(deviceId) : null;
  const syncRetained =
    !ownsSelectedDevice && deviceId && !syncCached
      ? getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true })
      : null;
  const selectedError = ownsSelectedDevice ? error : null;
  const selectedUnsupported = ownsSelectedDevice ? unsupported : false;
  const selectedPayload = ownsSelectedDevice
    ? !(selectedError && selectedUnsupported)
      ? payload
      : EMPTY_PAYLOAD
    : syncCached ?? syncRetained ?? EMPTY_PAYLOAD;

  return {
    providers: selectedPayload.providers,
    ...(selectedPayload.providerContinuity ? { providerContinuity: selectedPayload.providerContinuity } : {}),
    ...(selectedPayload.modelVisibilityOverrides !== undefined
      ? { modelVisibilityOverrides: selectedPayload.modelVisibilityOverrides }
      : {}),
    loading: !!deviceId && (ownsSelectedDevice ? loading : !syncCached),
    error: selectedError,
    unsupported: selectedUnsupported,
  };
}

export async function prefetchDeviceProviders(
  deviceId: string,
  options?: { revalidate?: boolean },
): Promise<DeviceProvidersPayload | null> {
  try {
    return await fetchDeviceProviders(deviceId, options?.revalidate);
  } catch (err) {
    log.debug('prefetchDeviceProviders failed (non-fatal)', {
      deviceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function evictControlledDeviceProviders(
  taskDeviceId: string,
  recovered?: ReadonlySet<string>,
  options?: { keepIdle?: boolean; error?: string },
): void {
  for (const key of new Set([...cache.keys(), ...displayCache.keys(), ...inflight.keys(), ...listeners.keys()])) {
    if (parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId && !recovered?.has(key)) {
      evictDeviceProviders(key, options);
    }
  }
}

export function getMountedControlledDeviceProviderTargets(taskDeviceId: string): string[] {
  return [...listeners.keys()].filter(key => parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId);
}

export function getCachedControlledDeviceProviderTargets(taskDeviceId: string): string[] {
  return [...cache.keys()].filter(key => parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId && expiry.valid(key));
}

export function getCachedDeviceProviders(
  deviceId: string,
  options?: { allowRetainedDisplay?: boolean },
): DeviceProvidersPayload | null {
  if (!expiry.valid(deviceId)) return null;
  return cache.get(deviceId) ?? (options?.allowRetainedDisplay ? displayCache.get(deviceId) ?? null : null);
}

export function isCurrentShareCatalog(deviceId: string, payload: DeviceProvidersPayload, since: number): boolean {
  const read = shareReads.get(payload);
  return !!read && isDataOwnerGenerationCurrent(read.owner) && read.startedAt > since
    && lastCheckedAt.has(payload) && getCachedDeviceProviders(deviceId) === payload;
}

export function hasDeviceProvidersInterest(deviceId: string): boolean {
  return getInterestedDeviceProviderTargets(deviceId).length > 0;
}

export function getInterestedDeviceProviderTargets(deviceId: string): string[] {
  return [...new Set([...inflight.keys(), ...listeners.keys()])].filter(key => {
    const route = parseModelCatalogKey(key);
    return key === deviceId || route?.taskDeviceId === deviceId || route?.agentDeviceId === deviceId;
  });
}

export function hasSubscriptionShareCatalog(deviceId: string): boolean {
  return subscriptionFetchedAt.has(deviceId);
}

export function isSubscriptionShareCatalogStale(deviceId: string, now = Date.now()): boolean {
  return hasSubscriptionShareCatalog(deviceId)
    && now - (subscriptionFetchedAt.get(deviceId) ?? 0) >= 60_000;
}

export function isDeviceProvidersGenerationCurrent(deviceId: string, generation: number): boolean {
  return getDeviceProvidersGeneration(deviceId) === generation;
}

export function getDeviceProvidersGeneration(deviceId: string): number {
  return deviceGen.get(deviceId) ?? 0;
}

let allEvictGen = 0;
const routedTaskProviderGenerations = new Map<string, number>();
const routedAgentProviderGenerations = new Map<string, number>();
type RoutedProviderInvalidationListener = (
  deviceId: string | null,
  options?: { retainDisplaySnapshot?: boolean },
) => void;
const routedProviderInvalidationListeners = new Set<RoutedProviderInvalidationListener>();

export function getRoutedProviderGeneration(deviceId: string): number {
  return allEvictGen + (routedTaskProviderGenerations.get(deviceId) ?? 0);
}

export function getRoutedAgentProviderGeneration(deviceId: string): number {
  return allEvictGen + (routedAgentProviderGenerations.get(deviceId) ?? 0);
}

export function subscribeRoutedProviderInvalidation(
  listener: RoutedProviderInvalidationListener,
): () => void {
  routedProviderInvalidationListeners.add(listener);
  return () => { routedProviderInvalidationListeners.delete(listener); };
}

function notifyRoutedProviderInvalidation(
  deviceId: string | null,
  options?: { retainDisplaySnapshot?: boolean },
): void {
  for (const listener of [...routedProviderInvalidationListeners]) listener(deviceId, options);
}

export function hasDeviceProvidersCachedOrInflight(deviceId: string): boolean {
  return inflight.has(deviceId) || cache.has(deviceId) || displayCache.has(deviceId);
}

export function evictDeviceProviders(
  deviceId: string,
  options?: {
    retainDisplaySnapshot?: boolean;
    directOnly?: boolean;
    deferNotify?: boolean;
    keepIdle?: boolean;
    keepCached?: ReadonlySet<string>;
    confirmedSince?: number;
    skipRoutedKeys?: ReadonlySet<string>;
    error?: string;
    routedScope?: 'all' | 'task';
  },
): number {
  const routedInvalidated = !options?.directOnly && !parseModelCatalogKey(deviceId);
  const routedScope = options?.routedScope ?? 'all';
  if (!options?.directOnly) {
    if (!parseModelCatalogKey(deviceId)) {
      routedTaskProviderGenerations.set(deviceId, (routedTaskProviderGenerations.get(deviceId) ?? 0) + 1);
      if (routedScope === 'all') {
        routedAgentProviderGenerations.set(deviceId, (routedAgentProviderGenerations.get(deviceId) ?? 0) + 1);
      }
      if (!options?.skipRoutedKeys?.size && !deviceId.startsWith('share:')) {
        clearRoutedCatalogNegativeCacheForTaskDevice(deviceId);
        if (routedScope === 'all') {
          clearRoutedCatalogNegativeCacheForAgentDevice(deviceId);
        }
      }
    }
    for (const key of new Set([...cache.keys(), ...displayCache.keys(), ...inflight.keys(), ...listeners.keys()])) {
      const route = parseModelCatalogKey(key);
      if (
        route
        && (routedScope === 'task'
          ? route.taskDeviceId === deviceId
          : route.taskDeviceId === deviceId || route.agentDeviceId === deviceId)
      ) {
        if (options?.skipRoutedKeys?.has(key)) continue;
        evictDeviceProviders(key, options);
      }
    }
  }
  if (options?.retainDisplaySnapshot) expiry.retain(deviceId);
  const hasDisplay = options?.keepIdle === true
    && options?.retainDisplaySnapshot === true
    && displayCache.has(deviceId)
    && expiry.valid(deviceId);
  const kept = options?.keepCached?.has(deviceId) ? getCachedDeviceProviders(deviceId) : null;
  if (kept) {
    const readStartedAt = confirmedReadStartedAt.get(kept) ?? -Infinity;
    const confirmed = !parseModelCatalogKey(deviceId) && options?.confirmedSince !== undefined
      && readStartedAt > options.confirmedSince
      && (!inflight.has(deviceId) || performance.now() - readStartedAt < REMOTE_CATALOG_FRESH_MS);
    if (!confirmed) lastCheckedAt.delete(kept);
  } else cache.delete(deviceId);
  if (!options?.retainDisplaySnapshot || options?.keepIdle) {
    clearRemoteDeviceProviderModelsAutoRefreshUnsupported(deviceId);
  }
  if (!options?.retainDisplaySnapshot) {
    displayCache.delete(deviceId);
    expiry.forget(deviceId);
    subscriptionFetchedAt.delete(deviceId);
  }
  inflight.delete(deviceId);
  deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
  const event: DeviceProvidersEvent = options?.keepIdle
    ? hasDisplay
      ? { status: 'stale' }
      : {
          status: 'error',
          error: options.error ?? MODEL_CATALOG_TARGET_OFFLINE,
          unsupported: false,
          ...(!options.retainDisplaySnapshot ? { clearDisplay: true as const } : {}),
        }
    : {
        status: 'loading',
        ...(options?.retainDisplaySnapshot ? { retainDisplaySnapshot: true } : {}),
      };
  if (options?.deferNotify) {
    queueMicrotask(() => {
      if (!cache.has(deviceId)) notifyDeviceProviders(deviceId, event);
    });
  } else if (!kept) notifyDeviceProviders(deviceId, event);
  if (routedInvalidated) notifyRoutedProviderInvalidation(deviceId, options?.keepIdle ? undefined : options);
  return deviceGen.get(deviceId)!;
}

export function evictAllDeviceProviders(options?: { keepIdle?: boolean }): void {
  allEvictGen += 1;
  resetRoutedCatalogAvailability();
  resetRemoteDeviceProviderModelsAutoRefresh();
  const devices = new Set([
    ...cache.keys(),
    ...displayCache.keys(),
    ...inflight.keys(),
    ...listeners.keys(),
    ...deviceGen.keys(),
  ]);
  for (const deviceId of devices) evictDeviceProviders(deviceId, options);
  notifyRoutedProviderInvalidation(null);
}
