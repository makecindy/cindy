import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isModelCatalogTargetDisconnected, isModelCatalogTargetRevoked, modelCatalogTransportDeviceId } from './invokeModelCatalog';
import { isRoutedCatalogBackgroundRefreshSuppressed } from './routedCatalogAvailability';
import { isCatalogAuthorizationPending, isCatalogQueueBusy, isTemporaryCatalogFailure } from './temporaryCatalogFailure';
import { extractIpcError } from '@/utils/ipcError';

const AUTHORIZATION_RETRY_DELAYS = [5_000, 15_000, 40_000, 60_000, 120_000];
const QUEUE_BUSY_RETRY_DELAYS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];

function recoveryDelay(error: string | undefined, attempt: number): number | undefined {
  if (isCatalogAuthorizationPending(error)) return AUTHORIZATION_RETRY_DELAYS[attempt];
  if (isCatalogQueueBusy(error)) {
    return QUEUE_BUSY_RETRY_DELAYS[Math.min(attempt, QUEUE_BUSY_RETRY_DELAYS.length - 1)];
  }
  return undefined;
}

interface Recovery {
  owner: DataOwnerGeneration;
  deviceId: string;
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

function retry(key: object, entry: Recovery): void {
  if (pending.get(key) !== entry || entry.running) return;
  if (!isDataOwnerGenerationCurrent(entry.owner)
    || !entry.current()
    || isRoutedCatalogBackgroundRefreshSuppressed(entry.deviceId)) {
    cancelCatalogRecovery(key);
    return;
  }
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
  current: () => boolean,
  read: () => Promise<unknown>,
): void {
  const recoverable = !isRoutedCatalogBackgroundRefreshSuppressed(deviceId)
    && !isModelCatalogTargetRevoked(deviceId)
    && (event.status === 'stale' || (event.status === 'error' && !event.unsupported
      && (isTemporaryCatalogFailure(event.error) || extractIpcError(new Error(event.error))?.code === 'MODEL_VISIBILITY_NOT_READY')));
  if (!recoverable || typeof window === 'undefined' || typeof document === 'undefined') {
    cancelCatalogRecovery(key);
    return;
  }
  const previous = pending.get(key);
  clearTimeout(previous?.timer);
  const attempt = previous && previous.current() && isDataOwnerGenerationCurrent(previous.owner) ? previous.attempt : 0;
  const entry: Recovery = { owner: getDataOwnerGeneration(), deviceId, read, current, attempt };
  pending.set(key, entry);
  detach ??= watchRecovery();
  const delay = recoveryDelay(event.error, attempt);
  if (delay !== undefined) {
    entry.attempt++;
    entry.timer = setTimeout(() => retry(key, entry), delay);
  }
}
