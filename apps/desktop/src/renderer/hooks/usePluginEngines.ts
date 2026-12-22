import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { retainReportingPluginEngines } from './pluginEngineUsage';

import {
  GOOGLE_GEMINI_MARK_DATA_URL,
  isAntigravityEngine,
  normalizeAntigravityProviderName,
  pluginEngineHarnessIconDataUrl,
  pluginEngineHarnessName,
} from '@cindy/maker-shared/branding';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';
import { createLogger } from '@/lib/logger';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { pluginEngineModelName } from '@/lib/pluginEngineSelection';
import {
  canProbeModelCatalogTransport,
  invokeModelCatalog,
  isModelCatalogAccessRevokedError,
  isModelCatalogNotConnectedError,
  isModelCatalogOfflineError,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  probeModelCatalogTransportReady,
} from '@/lib/invokeModelCatalog';
import { extractIpcError } from '@/utils/ipcError';
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare';
import {
  PLUGIN_ENGINES_INVOKE,
  pluginEngineKeyFromProviderId,
  type PluginEngineView,
} from '../../shared/pluginEngines';

const log = createLogger('usePluginEngines');

const NO_ENGINES: readonly PluginEngineView[] = Object.freeze([]);

interface PluginEnginesApi {
  listPluginEngines?: () => Promise<PluginEngineView[]>;
  refreshPluginEngines?: (targetGhostId?: string) => Promise<void>;
  onPluginEnginesChanged?: (cb: (engines: PluginEngineView[]) => void) => () => void;
}

function pluginEnginesApi(): PluginEnginesApi | null {
  return (window as unknown as { electronAPI?: { maker?: PluginEnginesApi } }).electronAPI?.maker ?? null;
}

export function requestPluginEnginesRefresh(targetGhostId?: string): void {
  void pluginEnginesApi()?.refreshPluginEngines?.(targetGhostId).catch((err: unknown) => log.warn('plugin engine refresh failed', err));
}

let engines: readonly PluginEngineView[] = NO_ENGINES;
const listeners = new Set<() => void>();
let detachPush: (() => void) | null = null;
let detachOwner: (() => void) | null = null;
let snapshotOwner = getDataOwnerGeneration();
let generation = 0;
let settled = false;

function settle(): void {
  if (settled) return;
  settled = true;
  for (const listener of listeners) listener();
}

function setEngines(next: readonly PluginEngineView[]): void {
  snapshotOwner = getDataOwnerGeneration();
  retainReportingPluginEngines(snapshotOwner, null, next);
  engines = next.length === 0 ? NO_ENGINES : next;
  for (const listener of listeners) listener();
}

function sanitize(raw: unknown): readonly PluginEngineView[] {
  if (!Array.isArray(raw)) return NO_ENGINES;
  return raw.filter((engine): engine is PluginEngineView =>
    !!engine && typeof engine === 'object'
    && typeof (engine as PluginEngineView).providerId === 'string'
    && typeof (engine as PluginEngineView).name === 'string'
    && Array.isArray((engine as PluginEngineView).models))
    .map((engine) => isAntigravityEngine(engine)
      ? {
          ...engine,
          name: normalizeAntigravityProviderName(engine.name),
          harnessBrand: 'antigravity' as const,
          iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL,
        }
      : engine);
}

function attach(): void {
  const api = pluginEnginesApi();
  if (!api?.listPluginEngines || !api.onPluginEnginesChanged) {
    settled = true;
    return;
  }
  const owner = getDataOwnerGeneration();
  detachPush = api.onPluginEnginesChanged((list) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    generation += 1;
    settled = true;
    setEngines(sanitize(list));
  });
  const readGeneration = generation;
  api.listPluginEngines()
    .then((list) => {
      if (readGeneration !== generation || !isDataOwnerGenerationCurrent(owner)) return;
      settled = true;
      setEngines(sanitize(list));
    })
    .catch((err: unknown) => {
      log.warn('plugin engines unavailable', err);
      if (readGeneration === generation && isDataOwnerGenerationCurrent(owner)) settle();
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    detachOwner = subscribeDataOwnerGeneration(() => {
      generation += 1;
      detachPush?.();
      detachPush = null;
      settled = false;
      setEngines(NO_ENGINES);
      attach();
    });
    attach();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      generation += 1;
      detachOwner?.();
      detachOwner = null;
      detachPush?.();
      detachPush = null;
      settled = false;
    }
  };
}

function subscribeDisabled(): () => void {
  return () => {};
}

function snapshot(): readonly PluginEngineView[] {
  return isDataOwnerGenerationCurrent(snapshotOwner) ? engines : NO_ENGINES;
}

function emptySnapshot(): readonly PluginEngineView[] {
  return NO_ENGINES;
}

function settledSnapshot(): boolean {
  return settled && isDataOwnerGenerationCurrent(snapshotOwner);
}

function unsettledSnapshot(): boolean {
  return false;
}

export function usePluginEnginesSettled(enabled = true): boolean {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    enabled ? settledSnapshot : unsettledSnapshot,
    unsettledSnapshot,
  );
}

export function usePluginEngines(enabled = true): readonly PluginEngineView[] {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    enabled ? snapshot : emptySnapshot,
    emptySnapshot,
  );
}

interface DeviceCatalogue {
  revalidate(isCurrent?: () => boolean): Promise<PluginEngineRead>;
  read(): Promise<void>;
  ensureLoaded(): void;
  recoverTransport(): void;
  retainPicker(): () => void;
  refreshForPicker(): void;
  prefetch(): Promise<void>;
  notifyChanged(): void;
  markStale(): void;
  evict(): void;
  isStale(): boolean;
  needsTransportRecovery(): boolean;
  hasPrefetchSubscribers(): boolean;
  hasLoadedConsumers(): boolean;
  hasActivePushDemand(): boolean;
  subscribe(listener: () => void, prefetchOnReconnect?: boolean, activeDemand?: boolean, observeOnly?: boolean): () => void;
  snapshot(): readonly PluginEngineView[] | null;
  isSettled(): boolean;
}

let deviceCatalogues = new WeakMap<DataOwnerGeneration, Map<string, DeviceCatalogue>>();
const activeRefreshTimers = new Set<ReturnType<typeof setTimeout>>();
const openPickerKeys = new Map<string, number>();
let activePickerCaptureSet: Set<string> | null = null;
let visibilityListenerAttached = false;
let nativeWindowHidden = false;
let detachNativeWindowHidden: (() => void) | null = null;
const pickerDemandListeners = new Set<() => void>();

function notifyPickerDemandListeners(): void {
  for (const listener of pickerDemandListeners) listener();
}

function isWindowVisible(): boolean {
  return !nativeWindowHidden && (typeof document === 'undefined' || document.visibilityState !== 'hidden');
}

export function isPluginEngineWindowVisible(): boolean {
  ensureVisibilityRevalidation();
  return isWindowVisible();
}

export function hasActiveControlledPluginEnginePicker(taskDeviceId: string): boolean {
  for (const [key, count] of openPickerKeys) {
    if (count <= 0) continue;
    if (key === taskDeviceId || parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId) return true;
  }
  return false;
}

export function subscribePluginEnginePickerDemand(listener: () => void): () => void {
  ensureVisibilityRevalidation();
  pickerDemandListeners.add(listener);
  return () => { pickerDemandListeners.delete(listener); };
}

function revalidateVisibleStaleCatalogues(): void {
  if (!isWindowVisible()) return;
  const catalogues = deviceCatalogues.get(getDataOwnerGeneration());
  for (const catalogue of catalogues?.values() ?? []) {
    if (catalogue.isStale() && catalogue.hasActivePushDemand()) {
      void catalogue.prefetch();
    }
  }
  notifyPickerDemandListeners();
}

function ensureVisibilityRevalidation(): void {
  if (!visibilityListenerAttached && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    visibilityListenerAttached = true;
    document.addEventListener('visibilitychange', revalidateVisibleStaleCatalogues);
  }
  if (!detachNativeWindowHidden && typeof window !== 'undefined') {
    if (typeof document !== 'undefined') nativeWindowHidden = isWindowHidden();
    const off = (window as unknown as {
      electronAPI?: { onWindowHiddenChange?: (cb: (hidden: boolean) => void) => () => void };
    }).electronAPI?.onWindowHiddenChange?.((hidden) => {
      nativeWindowHidden = hidden;
      if (!hidden) revalidateVisibleStaleCatalogues();
    });
    if (typeof off === 'function') detachNativeWindowHidden = off;
  }
}

export function retainActivePluginEnginePicker(read?: () => void): () => void {
  const captured = new Set<string>();
  const previous = activePickerCaptureSet;
  activePickerCaptureSet = captured;
  try {
    read?.();
  } finally {
    activePickerCaptureSet = previous;
  }
  if (captured.size === 0) return () => {};
  for (const key of captured) {
    openPickerKeys.set(key, (openPickerKeys.get(key) ?? 0) + 1);
  }
  notifyPickerDemandListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const key of captured) {
      const next = (openPickerKeys.get(key) ?? 0) - 1;
      if (next <= 0) openPickerKeys.delete(key);
      else openPickerKeys.set(key, next);
    }
  };
}

export const DEVICE_PLUGIN_ENGINES_REFRESH_MS = 60_000;
export const DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS = 2_500;
export const DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS = 250;

function sameEngineViews(
  a: readonly PluginEngineView[] | null,
  b: readonly PluginEngineView[],
): boolean {
  if (a === null || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isUnsupportedRemoteListError(error: unknown, deviceId: string): boolean {
  const code = extractIpcError(error)?.code;
  if (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  if (code === 'INVALID_PARAMS' && parseModelCatalogKey(deviceId)) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes('CHANNEL_NOT_ALLOWED');
}

function existingDeviceCatalogue(owner: DataOwnerGeneration, deviceId: string): DeviceCatalogue | undefined {
  return deviceCatalogues.get(owner)?.get(deviceId);
}

function deviceCatalogue(owner: DataOwnerGeneration, deviceId: string): DeviceCatalogue {
  ensureVisibilityRevalidation();
  let devices = deviceCatalogues.get(owner);
  if (!devices) {
    devices = new Map();
    deviceCatalogues.set(owner, devices);
  }
  const known = devices.get(deviceId);
  if (known) return known;

  let current: readonly PluginEngineView[] | null = null;
  let pending: Promise<void> | undefined;
  let deviceGeneration = 0;
  let pickerUsers = 0;
  let pickerGeneration = 0;
  let lastReadAt = 0;
  let lastFailedAt = 0;
  let lastRefreshAt = 0;
  let refreshRereadDueAt = 0;
  let refreshRereadTimer: ReturnType<typeof setTimeout> | undefined;
  let pushCoalesceTimer: ReturnType<typeof setTimeout> | undefined;
  let unsupported = false;
  let stale = false;
  let invalidatedWhilePending = false;
  let rereadAfterPending = false;
  let pendingTransportRecovery = false;
  let recoveryQueuedWhilePending = false;
  const clearRefreshTimer = () => {
    if (refreshRereadTimer === undefined) return;
    clearTimeout(refreshRereadTimer);
    activeRefreshTimers.delete(refreshRereadTimer);
    refreshRereadTimer = undefined;
  };
  const clearPushCoalesceTimer = () => {
    if (pushCoalesceTimer === undefined) return;
    clearTimeout(pushCoalesceTimer);
    activeRefreshTimers.delete(pushCoalesceTimer);
    pushCoalesceTimer = undefined;
  };
  const schedulePushCoalescedRead = () => {
    if (pushCoalesceTimer !== undefined) return;
    const scheduledGeneration = deviceGeneration;
    const timer = setTimeout(() => {
      activeRefreshTimers.delete(timer);
      if (pushCoalesceTimer === timer) pushCoalesceTimer = undefined;
      if (
        !isDataOwnerGenerationCurrent(owner)
        || scheduledGeneration !== deviceGeneration
        || !isWindowVisible()
        || !catalogue.hasActivePushDemand()
      ) {
        return;
      }
      void catalogue.prefetch();
    }, DEVICE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
    (timer as unknown as { unref?: () => void })?.unref?.();
    pushCoalesceTimer = timer;
    activeRefreshTimers.add(timer);
  };
  const scheduleRefreshReread = () => {
    if (
      refreshRereadDueAt <= 0
      || pickerUsers === 0
      || unsupported
      || !isDataOwnerGenerationCurrent(owner)
    ) {
      return;
    }
    clearRefreshTimer();
    const remaining = refreshRereadDueAt - Date.now();
    if (remaining <= 0) {
      refreshRereadDueAt = 0;
      void catalogue.read();
      return;
    }
    const scheduledGeneration = deviceGeneration;
    const timer = setTimeout(() => {
      activeRefreshTimers.delete(timer);
      if (refreshRereadTimer === timer) refreshRereadTimer = undefined;
      if (
        !isDataOwnerGenerationCurrent(owner)
        || scheduledGeneration !== deviceGeneration
        || pickerUsers === 0
        || refreshRereadDueAt <= 0
      ) {
        return;
      }
      refreshRereadDueAt = 0;
      void catalogue.read();
    }, remaining);
    (timer as unknown as { unref?: () => void })?.unref?.();
    refreshRereadTimer = timer;
    activeRefreshTimers.add(timer);
  };
  const subscribers = new Map<() => void, { prefetchOnReconnect: boolean; activeDemand: boolean; observeOnly: boolean }>();
  const catalogue: DeviceCatalogue = {
    async revalidate(isCurrent) {
      const generation = deviceGeneration;
      const superseded = () => !isDataOwnerGenerationCurrent(owner) || generation !== deviceGeneration || isCurrent?.() === false;
      if (pending) await pending;
      if (superseded()) return { kind: 'superseded' };
      await catalogue.read();
      if (superseded()) return { kind: 'superseded' };
      return { kind: 'current', engines: catalogue.snapshot() };
    },
    read() {
      if (!isDataOwnerGenerationCurrent(owner) || isSharedTaskPeer(deviceId)) return Promise.resolve();
      if (pending) return pending;
      invalidatedWhilePending = false;
      const readGeneration = deviceGeneration;
      const readStartedAt = Date.now();
      const link = window.electronAPI?.deviceLink;
      const run = Promise.resolve()
        .then(async () => {
          if (!isDataOwnerGenerationCurrent(owner) || readGeneration !== deviceGeneration || !link) {
            return { kind: 'skipped' as const };
          }
          if (isModelCatalogTargetRevoked(deviceId)) {
            return { kind: 'access-revoked' as const };
          }
          if (isModelCatalogTargetDisconnected(deviceId)) {
            return { kind: 'transport-blocked' as const };
          }
          if (canProbeModelCatalogTransport(link, deviceId)) {
            const status = await probeModelCatalogTransportReady(link, deviceId);
            if (!isDataOwnerGenerationCurrent(owner) || readGeneration !== deviceGeneration) {
              return { kind: 'skipped' as const };
            }
            if (status === 'access-revoked') {
              return { kind: 'access-revoked' as const };
            }
            if (status !== 'ready') {
              return { kind: 'transport-blocked' as const };
            }
          }
          try {
            const reply = await invokeModelCatalog(link, deviceId, PLUGIN_ENGINES_INVOKE.LIST, [], { transportProbed: true });
            return { kind: 'reply' as const, reply };
          } catch (error) {
            const code = extractIpcError(error)?.code;
            if ((code === 'REMOTE_AGENT_SHARE_PAUSED' || code === 'REMOTE_AGENT_SHARE_REMOVED')
              && providerShareIdOfAgentDeviceId(parseModelCatalogKey(deviceId)?.agentDeviceId)) {
              return { kind: 'reply' as const, reply: [] };
            }
            throw error;
          }
        })
        .then((outcome) => {
          if (!isDataOwnerGenerationCurrent(owner) || readGeneration !== deviceGeneration) {
            return;
          }
          if (outcome.kind === 'skipped') return;
          if (outcome.kind === 'access-revoked') {
            pendingTransportRecovery = true;
            const wasSettled = current !== null || unsupported || lastFailedAt > 0;
            const hadEngines = current !== null;
            current = null;
            lastReadAt = 0;
            lastFailedAt = Date.now();
            retainReportingPluginEngines(owner, deviceId, []);
            if (!wasSettled || hadEngines) {
              for (const subscriber of subscribers.keys()) subscriber();
            }
            return;
          }
          if (outcome.kind === 'transport-blocked') {
            pendingTransportRecovery = true;
            const wasSettled = current !== null || unsupported || lastFailedAt > 0;
            lastFailedAt = Date.now();
            if (!wasSettled) {
              for (const subscriber of subscribers.keys()) subscriber();
            }
            return;
          }
          const { reply } = outcome;
          if (!Array.isArray(reply)) {
            const wasSettled = current !== null || unsupported || lastFailedAt > 0;
            lastFailedAt = Date.now();
            if (!wasSettled) {
              for (const subscriber of subscribers.keys()) subscriber();
            }
            return;
          }
          const next = sanitize(reply);
          pendingTransportRecovery = false;
          stale = invalidatedWhilePending;
          lastReadAt = invalidatedWhilePending ? 0 : Date.now();
          lastFailedAt = 0;
          unsupported = false;
          if (refreshRereadDueAt > 0 && readStartedAt >= refreshRereadDueAt) {
            refreshRereadDueAt = 0;
            clearRefreshTimer();
          }
          retainReportingPluginEngines(owner, deviceId, next);
          if (sameEngineViews(current, next)) return;
          current = next;
          for (const subscriber of subscribers.keys()) subscriber();
        })
        .catch((error: unknown) => {
          if (!isDataOwnerGenerationCurrent(owner) || readGeneration !== deviceGeneration) return;
          if (isModelCatalogAccessRevokedError(error)) {
            pendingTransportRecovery = true;
            const wasSettled = current !== null || unsupported || lastFailedAt > 0;
            const hadEngines = current !== null;
            current = null;
            lastReadAt = 0;
            lastFailedAt = Date.now();
            retainReportingPluginEngines(owner, deviceId, []);
            if (!wasSettled || hadEngines) {
              for (const subscriber of subscribers.keys()) subscriber();
            }
            return;
          }
          if (
            isModelCatalogNotConnectedError(error)
            || isModelCatalogOfflineError(error)
            || isTemporaryCatalogFailure(error instanceof Error ? error.message : String(error))
          ) {
            pendingTransportRecovery = true;
          }
          const wasSettled = current !== null || unsupported || lastFailedAt > 0;
          if (isUnsupportedRemoteListError(error, deviceId)) unsupported = true;
          else lastFailedAt = Date.now();
          if (!wasSettled) {
            for (const subscriber of subscribers.keys()) subscriber();
          }
        })
        .finally(() => {
          if (pending === run) {
            pending = undefined;
            const shouldRecoverTransport = recoveryQueuedWhilePending;
            recoveryQueuedWhilePending = false;
            const shouldReread = rereadAfterPending;
            rereadAfterPending = false;
            if (
              shouldRecoverTransport
              && isDataOwnerGenerationCurrent(owner)
              && readGeneration === deviceGeneration
              && subscribers.size > 0
              && (current === null || stale || pendingTransportRecovery)
            ) {
              lastFailedAt = 0;
              unsupported = false;
              void catalogue.read();
              return;
            }
            if (
              shouldReread
              && isDataOwnerGenerationCurrent(owner)
              && readGeneration === deviceGeneration
              && isWindowVisible()
              && catalogue.hasActivePushDemand()
            ) {
              schedulePushCoalescedRead();
            }
          }
        });
      pending = run;
      return run;
    },
    ensureLoaded() {
      if (!isDataOwnerGenerationCurrent(owner) || isSharedTaskPeer(deviceId)) return;
      if ((current !== null && !stale) || pending || unsupported) return;
      if (lastFailedAt > 0 && Date.now() - lastFailedAt < DEVICE_PLUGIN_ENGINES_REREAD_MS) return;
      void catalogue.read();
    },
    recoverTransport() {
      if (!isDataOwnerGenerationCurrent(owner) || isSharedTaskPeer(deviceId)) return;
      if (pending) {
        recoveryQueuedWhilePending = true;
        return;
      }
      if (current !== null && !stale && !pendingTransportRecovery) return;
      lastFailedAt = 0;
      unsupported = false;
      void catalogue.read();
    },
    retainPicker() {
      const becameActive = pickerUsers === 0;
      pickerUsers += 1;
      if (becameActive && refreshRereadDueAt > 0) {
        scheduleRefreshReread();
      }
      return () => {
        pickerUsers = Math.max(0, pickerUsers - 1);
        if (pickerUsers === 0) {
          pickerGeneration += 1;
          clearRefreshTimer();
        }
      };
    },
    refreshForPicker() {
      if (!isDataOwnerGenerationCurrent(owner) || isSharedTaskPeer(deviceId) || unsupported || pickerUsers === 0) {
        return;
      }
      const refreshGeneration = deviceGeneration;
      const activePickerGeneration = pickerGeneration;
      const isPickerActive = () =>
        isDataOwnerGenerationCurrent(owner)
        && refreshGeneration === deviceGeneration
        && pickerUsers > 0
        && activePickerGeneration === pickerGeneration;
      const now = Date.now();
      const owedRereadReady = refreshRereadDueAt > 0 && now >= refreshRereadDueAt;
      if (owedRereadReady) {
        refreshRereadDueAt = 0;
        clearRefreshTimer();
      }
      const freshEnough =
        !owedRereadReady
        && current !== null
        && lastReadAt > 0
        && now - lastReadAt < DEVICE_PLUGIN_ENGINES_REREAD_MS;
      const ensureCurrent = freshEnough ? Promise.resolve() : catalogue.read();
      void ensureCurrent.then(() => {
        if (!isPickerActive() || !(current?.length) || isModelCatalogTargetRevoked(deviceId) || isModelCatalogTargetDisconnected(deviceId)) return;
        const afterRead = Date.now();
        if (lastRefreshAt > 0 && afterRead - lastRefreshAt < DEVICE_PLUGIN_ENGINES_REFRESH_MS) {
          if (refreshRereadDueAt > 0) scheduleRefreshReread();
          return;
        }
        const invoke = window.electronAPI?.deviceLink?.invoke;
        if (!invoke) return;
        lastRefreshAt = afterRead;
        clearRefreshTimer();
        void Promise.resolve(invoke(deviceId, PLUGIN_ENGINES_INVOKE.REFRESH, []))
          .then(() => {
            if (!isDataOwnerGenerationCurrent(owner) || refreshGeneration !== deviceGeneration) return;
            refreshRereadDueAt = Date.now() + DEVICE_PLUGIN_ENGINES_REFRESH_REREAD_MS;
            scheduleRefreshReread();
          })
          .catch(() => undefined);
      });
    },
    prefetch() {
      if (!isDataOwnerGenerationCurrent(owner) || isSharedTaskPeer(deviceId)) return Promise.resolve();
      if (pending) {
        if (invalidatedWhilePending) rereadAfterPending = true;
        return pending;
      }
      if (current !== null && lastReadAt > 0 && Date.now() - lastReadAt < DEVICE_PLUGIN_ENGINES_REREAD_MS) {
        return Promise.resolve();
      }
      lastFailedAt = 0;
      unsupported = false;
      return catalogue.read();
    },
    notifyChanged() {
      if (!isDataOwnerGenerationCurrent(owner) || isSharedTaskPeer(deviceId)) return;
      pickerReadAt.delete(catalogue);
      lastReadAt = 0;
      lastFailedAt = 0;
      unsupported = false;
      stale = true;
      if (pending) {
        invalidatedWhilePending = true;
        rereadAfterPending = true;
        return;
      }
      if (!isWindowVisible() || !catalogue.hasActivePushDemand()) return;
      schedulePushCoalescedRead();
    },
    markStale() {
      clearRefreshTimer();
      clearPushCoalesceTimer();
      pickerReadAt.delete(catalogue);
      refreshRereadDueAt = 0;
      lastReadAt = 0;
      lastFailedAt = 0;
      lastRefreshAt = 0;
      unsupported = false;
      stale = true;
      if (pending) invalidatedWhilePending = true;
    },
    evict() {
      let hasNonObserveConsumer = false;
      for (const meta of subscribers.values()) {
        if (!meta.observeOnly) {
          hasNonObserveConsumer = true;
          break;
        }
      }
      const recoverAfterEviction = hasNonObserveConsumer
        && (pendingTransportRecovery || pending !== undefined || current !== null);
      deviceGeneration += 1;
      pending = undefined;
      stale = false;
      invalidatedWhilePending = false;
      rereadAfterPending = false;
      pendingTransportRecovery = recoverAfterEviction;
      recoveryQueuedWhilePending = false;
      clearRefreshTimer();
      clearPushCoalesceTimer();
      pickerReadAt.delete(catalogue);
      refreshRereadDueAt = 0;
      lastReadAt = 0;
      lastFailedAt = 0;
      lastRefreshAt = 0;
      unsupported = false;
      retainReportingPluginEngines(owner, deviceId, []);
      if (current !== null) {
        current = null;
        for (const subscriber of subscribers.keys()) subscriber();
      }
    },
    isStale() {
      return stale;
    },
    needsTransportRecovery() {
      for (const meta of subscribers.values()) {
        if (!meta.observeOnly) return pendingTransportRecovery || pending !== undefined;
      }
      return false;
    },
    hasPrefetchSubscribers() {
      for (const meta of subscribers.values()) {
        if (meta.prefetchOnReconnect) return true;
      }
      return false;
    },
    hasLoadedConsumers() {
      if (catalogue.hasPrefetchSubscribers()) return true;
      if (current === null) return false;
      for (const meta of subscribers.values()) if (!meta.observeOnly) return true;
      return false;
    },
    hasActivePushDemand() {
      if (pickerUsers > 0) return true;
      let hasConsumer = false;
      for (const meta of subscribers.values()) {
        if (meta.activeDemand) return true;
        if (!meta.observeOnly) hasConsumer = true;
      }
      return hasConsumer && (pending !== undefined || (openPickerKeys.get(deviceId) ?? 0) > 0);
    },
    subscribe(listener, prefetchOnReconnect = true, activeDemand = prefetchOnReconnect, observeOnly = false) {
      subscribers.set(listener, { prefetchOnReconnect, activeDemand, observeOnly });
      return () => { subscribers.delete(listener); };
    },
    snapshot() {
      return isDataOwnerGenerationCurrent(owner) ? current : null;
    },
    isSettled() {
      return isDataOwnerGenerationCurrent(owner) && (isSharedTaskPeer(deviceId) || current !== null || unsupported || lastFailedAt > 0);
    },
  };
  devices.set(deviceId, catalogue);
  return catalogue;
}

export function hasRemotePluginEngineSubscribers(deviceId: string): boolean {
  return existingDeviceCatalogue(getDataOwnerGeneration(), deviceId)?.hasPrefetchSubscribers() ?? false;
}

export function hasRemotePluginEngineInterest(deviceId: string): boolean {
  return existingDeviceCatalogue(getDataOwnerGeneration(), deviceId)?.hasLoadedConsumers() ?? false;
}

type PluginEngineRead =
  | { kind: 'superseded' }
  | { kind: 'current'; engines: readonly PluginEngineView[] | null };

export function revalidateRemotePluginEngines(deviceId: string, isCurrent?: () => boolean): Promise<PluginEngineRead> {
  return deviceCatalogue(getDataOwnerGeneration(), deviceId).revalidate(isCurrent);
}

export function prefetchRemotePluginEngines(deviceId: string): Promise<void> {
  if (!deviceId || isSharedTaskPeer(deviceId)) return Promise.resolve();
  return deviceCatalogue(getDataOwnerGeneration(), deviceId).prefetch();
}

export function markRemotePluginEnginesStale(deviceId: string): void {
  existingDeviceCatalogue(getDataOwnerGeneration(), deviceId)?.markStale();
}

export function notifyRemotePluginEnginesChanged(deviceId: string): void {
  const catalogues = deviceCatalogues.get(getDataOwnerGeneration());
  if (!catalogues) return;
  catalogues.get(deviceId)?.notifyChanged();
  for (const [key, catalogue] of catalogues) {
    if (parseModelCatalogKey(key)?.agentDeviceId === deviceId) {
      catalogue.notifyChanged();
    }
  }
}

export function notifyControlledPluginEnginesChanged(taskDeviceId: string, sourceDeviceId?: string): void {
  const catalogues = deviceCatalogues.get(getDataOwnerGeneration());
  if (!catalogues) return;
  for (const [key, catalogue] of catalogues) {
    const parsed = parseModelCatalogKey(key);
    if (parsed?.taskDeviceId === taskDeviceId && (!sourceDeviceId || parsed.agentDeviceId === sourceDeviceId)) {
      catalogue.notifyChanged();
    }
  }
}

export function evictRemotePluginEngines(deviceId: string): void {
  existingDeviceCatalogue(getDataOwnerGeneration(), deviceId)?.evict();
}

export function evictControlledPluginEngines(taskDeviceId: string): void {
  const catalogues = deviceCatalogues.get(getDataOwnerGeneration());
  for (const [key, catalogue] of catalogues ?? []) {
    if (parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId) catalogue.evict();
  }
}

export function refreshControlledPluginEngines(taskDeviceId: string, sourceIds: ReadonlySet<string>): void {
  const catalogues = deviceCatalogues.get(getDataOwnerGeneration());
  for (const [key, catalogue] of catalogues ?? []) {
    const route = parseModelCatalogKey(key);
    if (
      route?.taskDeviceId === taskDeviceId
      && sourceIds.has(route.agentDeviceId)
      && (catalogue.hasPrefetchSubscribers() || catalogue.needsTransportRecovery())
    ) {
      catalogue.recoverTransport();
    }
  }
}

function unreadSnapshot(): null {
  return null;
}

export function useRemotePluginEngines(
  deviceId?: string,
  readOnEntry: boolean | 'once' = false,
  active = true,
): {
  engines: readonly PluginEngineView[] | null;
  settled: boolean;
  read: () => void;
  refresh: () => void;
} {
  const owner = getDataOwnerGeneration();
  const catalogue = useMemo(() => deviceId ? deviceCatalogue(owner, deviceId) : null, [owner, deviceId]);
  const read = useCallback(() => {
    if (deviceId) activePickerCaptureSet?.add(deviceId);
    void catalogue?.read();
  }, [catalogue, deviceId]);
  const refresh = useCallback(() => {
    if (deviceId) activePickerCaptureSet?.add(deviceId);
    catalogue?.refreshForPicker();
  }, [catalogue, deviceId]);
  useEffect(() => (catalogue && active ? catalogue.retainPicker() : undefined), [catalogue, active]);
  useEffect(() => {
    if (!active) return;
    if (readOnEntry === true) read();
    else if (readOnEntry === 'once') catalogue?.ensureLoaded();
  }, [active, readOnEntry, read, catalogue]);
  const subscribeCatalogue = useCallback(
    (listener: () => void) => (catalogue ? catalogue.subscribe(listener, active) : subscribeDisabled()),
    [catalogue, active],
  );
  const remoteEngines = useSyncExternalStore(
    subscribeCatalogue,
    catalogue?.snapshot ?? unreadSnapshot,
    unreadSnapshot,
  );
  const remoteSettled = useSyncExternalStore(
    subscribeCatalogue,
    catalogue?.isSettled ?? unsettledSnapshot,
    unsettledSnapshot,
  );
  return { engines: remoteEngines, settled: remoteSettled, read, refresh };
}

export const DEVICE_PLUGIN_ENGINES_REREAD_MS = 15_000;
const pickerReadAt = new WeakMap<DeviceCatalogue, number>();

export function useDevicesPluginEngines(deviceIds: readonly string[], mode: boolean | 'observe' = false): {
  catalogues: ReadonlyMap<string, readonly PluginEngineView[] | null>;
  settled: ReadonlyMap<string, boolean>;
  read: (deviceId?: string) => void;
} {
  const owner = getDataOwnerGeneration();
  const key = deviceIds.join('\n');
  const sources = useMemo(
    () => (key ? key.split('\n') : []).map((deviceId) => ({ deviceId, catalogue: deviceCatalogue(owner, deviceId) })),
    [owner, key],
  );
  const read = useCallback((deviceId?: string) => {
    const now = Date.now();
    for (const source of sources) {
      if (deviceId !== undefined && source.deviceId !== deviceId) continue;
      activePickerCaptureSet?.add(source.deviceId);
      const last = pickerReadAt.get(source.catalogue);
      if (last !== undefined && now - last < DEVICE_PLUGIN_ENGINES_REREAD_MS) continue;
      pickerReadAt.set(source.catalogue, now);
      void source.catalogue.read().then(() => {
        if (source.catalogue.snapshot() === null && pickerReadAt.get(source.catalogue) === now) {
          pickerReadAt.delete(source.catalogue);
        }
      });
    }
  }, [sources]);
  const subscribe = useCallback((listener: () => void) => {
    const offs = sources.map((source) => source.catalogue.subscribe(listener, mode === true, mode === true, mode === 'observe'));
    return () => {
      for (const off of offs) off();
    };
  }, [sources, mode]);
  const cache = useRef<{
    sources: typeof sources;
    parts: Array<readonly PluginEngineView[] | null>;
    map: ReadonlyMap<string, readonly PluginEngineView[] | null>;
  } | null>(null);
  const snapshot = useCallback(() => {
    const parts = sources.map((source) => source.catalogue.snapshot());
    const previous = cache.current;
    if (previous && previous.sources === sources && previous.parts.every((part, index) => part === parts[index])) {
      return previous.map;
    }
    const map = new Map(sources.map((source, index) => [source.deviceId, parts[index]] as const));
    cache.current = { sources, parts, map };
    return map;
  }, [sources]);
  const settledCache = useRef<{
    sources: typeof sources;
    parts: boolean[];
    map: ReadonlyMap<string, boolean>;
  } | null>(null);
  const settledMapSnapshot = useCallback(() => {
    const parts = sources.map((source) => source.catalogue.isSettled());
    const previous = settledCache.current;
    if (previous && previous.sources === sources && previous.parts.every((part, index) => part === parts[index])) {
      return previous.map;
    }
    const map = new Map(sources.map((source, index) => [source.deviceId, parts[index]] as const));
    settledCache.current = { sources, parts, map };
    return map;
  }, [sources]);
  const catalogues = useSyncExternalStore(subscribe, snapshot, snapshot);
  const settled = useSyncExternalStore(subscribe, settledMapSnapshot, settledMapSnapshot);
  return { catalogues, settled, read };
}

export function findPluginEngine(
  list: readonly PluginEngineView[],
  providerId: string | null | undefined,
): PluginEngineView | null {
  const key = pluginEngineKeyFromProviderId(providerId);
  if (!key) return null;
  return list.find((engine) => engine.key === key || engine.providerId === providerId) ?? null;
}

export function usePluginEngineName(providerId: string | null | undefined): string {
  return usePluginEngineIdentity(providerId).name;
}

export function usePluginEngineIdentity(
  providerId: string | null | undefined,
  deviceId?: string,
  options?: {
    readRemote?: boolean;
    fallbackName?: boolean;
    modelId?: string;
  },
): {
  name: string;
  iconDataUrl?: string;
  providerName: string;
  providerIconDataUrl?: string;
  modelName?: string;
} {
  const { t } = useTranslation();
  const remoteDeviceId = deviceId && !isSharedTaskPeer(deviceId) ? deviceId : undefined;
  const localEngines = usePluginEngines(!!providerId && !deviceId);
  const owner = getDataOwnerGeneration();
  const catalogue = useMemo(
    () => (providerId && remoteDeviceId ? deviceCatalogue(owner, remoteDeviceId) : null),
    [owner, providerId, remoteDeviceId],
  );
  const readRemote = options?.readRemote !== false;
  const subscribeIdentity = useCallback(
    (listener: () => void) => (catalogue ? catalogue.subscribe(listener, true, readRemote) : subscribeDisabled()),
    [catalogue, readRemote],
  );
  const remoteEngines = useSyncExternalStore(
    subscribeIdentity,
    catalogue?.snapshot ?? unreadSnapshot,
    unreadSnapshot,
  );
  useEffect(() => {
    if (!catalogue || !readRemote) return;
    catalogue.ensureLoaded();
  }, [catalogue, readRemote]);
  const engine = findPluginEngine(deviceId ? remoteEngines ?? NO_ENGINES : localEngines, providerId);
  if (!engine) {
    const fallback = options?.fallbackName === false ? '' : t('newChat.pluginEngines.genericName');
    return { name: fallback, providerName: fallback };
  }
  const harnessIconDataUrl = pluginEngineHarnessIconDataUrl(engine);
  const modelName = pluginEngineModelName(engine, options?.modelId);
  return {
    name: pluginEngineHarnessName(engine),
    ...(modelName ? { modelName } : {}),
    ...(harnessIconDataUrl ? { iconDataUrl: harnessIconDataUrl } : {}),
    providerName: engine.name,
    ...(engine.iconDataUrl ? { providerIconDataUrl: engine.iconDataUrl } : {}),
  };
}

export function resetPluginEnginesStoreForTests(): void {
  detachPush?.();
  detachPush = null;
  for (const timer of activeRefreshTimers) clearTimeout(timer);
  activeRefreshTimers.clear();
  openPickerKeys.clear();
  activePickerCaptureSet = null;
  pickerDemandListeners.clear();
  nativeWindowHidden = false;
  detachNativeWindowHidden?.();
  detachNativeWindowHidden = null;
  listeners.clear();
  generation = 0;
  settled = false;
  engines = NO_ENGINES;
  deviceCatalogues = new WeakMap();
}
