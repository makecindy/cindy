import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isModelCatalogTargetDisconnected, isModelCatalogTargetRevoked, modelCatalogTransportDeviceId } from './invokeModelCatalog';
import {
  getRoutedCatalogReadRefusal,
  getRoutedCatalogFailedAt,
  isRoutedCatalogAuthoritativelyAbsent,
  isRoutedCatalogBackgroundRefreshSuppressed,
} from './routedCatalogAvailability';
import { isCatalogAuthorizationPending, isTemporaryCatalogFailure } from './temporaryCatalogFailure';
import { extractIpcError } from '@/utils/ipcError';

const REFUSED_RESUME_INTERVAL_MS = 60_000;
const AUTHORIZATION_RETRY_DELAYS = [5_000, 15_000, 40_000, 60_000, 120_000];

interface Recovery {
  owner: DataOwnerGeneration;
  deviceId: string;
  resource: string;
  current(): boolean;
  read(): Promise<unknown>;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  running?: boolean;
}

const pending = new Map<object, Recovery>();
let detach: (() => void) | undefined;

export function cancelCatalogRecovery(key: object): void {
  clearTimeout(pending.get(key)?.timer);
  pending.delete(key);
  if (!pending.size && detach) {
    detach();
    detach = undefined;
  }
}

function isBackedOff(deviceId: string, resource: string): boolean {
  return !isRoutedCatalogAuthoritativelyAbsent(deviceId)
    && getRoutedCatalogReadRefusal(deviceId, resource)?.kind === 'unavailable';
}

function retry(key: object, entry: Recovery): void {
  if (pending.get(key) !== entry || entry.running) return;
  if (!isDataOwnerGenerationCurrent(entry.owner)
    || !entry.current()
    || (isRoutedCatalogBackgroundRefreshSuppressed(entry.deviceId) && !isBackedOff(entry.deviceId, entry.resource))) {
    cancelCatalogRecovery(key);
    return;
  }
  if (isBackedOff(entry.deviceId, entry.resource)
    && performance.now() - getRoutedCatalogFailedAt(entry.deviceId, entry.resource) < REFUSED_RESUME_INTERVAL_MS) return;
  if (document.visibilityState !== 'visible' || isModelCatalogTargetDisconnected(entry.deviceId) || isModelCatalogTargetRevoked(entry.deviceId)) return;
  clearTimeout(entry.timer);
  entry.running = true;
  void entry.read().catch(() => undefined).finally(() => { entry.running = false; });
}

function watchRecovery(): () => void {
  const resume = (target?: string) => {
    for (const [key, entry] of [...pending]) {
      if (!target || modelCatalogTransportDeviceId(entry.deviceId) === target) retry(key, entry);
    }
  };
  const all = () => resume();
  const link = window.electronAPI?.deviceLink;
  const offPeer = link?.onPeerLinkReopened?.(({ deviceId }) => resume(deviceId));
  const offStatus = link?.onStatusChanged?.(({ status, dataPathChangedDeviceId, directDataDeviceIds }) => {
    if (dataPathChangedDeviceId) {
      if (directDataDeviceIds?.includes(dataPathChangedDeviceId)) resume(dataPathChangedDeviceId);
    } else if (status === 'online') resume();
  });
  window.addEventListener('online', all);
  window.addEventListener('focus', all);
  document.addEventListener('visibilitychange', all);
  return () => {
    offPeer?.();
    offStatus?.();
    window.removeEventListener('online', all);
    window.removeEventListener('focus', all);
    document.removeEventListener('visibilitychange', all);
  };
}

export function trackCatalogRecovery(
  key: object,
  event: { status: string; error?: string; unsupported?: boolean },
  deviceId: string,
  resource: string,
  current: () => boolean,
  read: () => Promise<unknown>,
): void {
  const backedOff = event.status === 'error' && isBackedOff(deviceId, resource);
  const recoverable = !isModelCatalogTargetRevoked(deviceId) && (backedOff
    || (!isRoutedCatalogBackgroundRefreshSuppressed(deviceId) && (event.status === 'stale' || (event.status === 'error' && !event.unsupported
      && (isTemporaryCatalogFailure(event.error) || extractIpcError(new Error(event.error))?.code === 'MODEL_VISIBILITY_NOT_READY')))));
  if (!recoverable || typeof window === 'undefined' || typeof document === 'undefined') {
    cancelCatalogRecovery(key);
    return;
  }
  const previous = pending.get(key);
  clearTimeout(previous?.timer);
  const attempt = previous && previous.current() && isDataOwnerGenerationCurrent(previous.owner) ? previous.attempt : 0;
  const entry: Recovery = { owner: getDataOwnerGeneration(), deviceId, resource, read, current, attempt };
  pending.set(key, entry);
  detach ??= watchRecovery();
  const delay = AUTHORIZATION_RETRY_DELAYS[attempt];
  if (delay !== undefined && isCatalogAuthorizationPending(event.error)) {
    entry.attempt++;
    entry.timer = setTimeout(() => retry(key, entry), delay);
  }
}
