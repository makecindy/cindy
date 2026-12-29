import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isModelCatalogTargetDisconnected, isModelCatalogTargetRevoked, modelCatalogTransportDeviceId } from './invokeModelCatalog';
import { isRoutedCatalogBackgroundRefreshSuppressed } from './routedCatalogAvailability';
import { isCatalogAuthorizationPending, isCatalogQueueBusy, isTemporaryCatalogFailure } from './temporaryCatalogFailure';
import { extractIpcError } from '@/utils/ipcError';

const AUTHORIZATION_RETRY_DELAYS = [5_000, 15_000, 40_000, 60_000, 120_000];
const QUEUE_BUSY_RETRY_DELAYS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];

function recoveryDelay(error: string | undefined, attempt: number, busyAttempt: number): { delay?: number; busy: boolean } {
  if (isCatalogAuthorizationPending(error)) return { delay: AUTHORIZATION_RETRY_DELAYS[attempt], busy: false };
  if (isCatalogQueueBusy(error)) {
    return { delay: QUEUE_BUSY_RETRY_DELAYS[Math.min(busyAttempt, QUEUE_BUSY_RETRY_DELAYS.length - 1)], busy: true };
  }
  return { busy: false };
}

interface Recovery {
  owner: DataOwnerGeneration;
  deviceId: string;
  current(): boolean;
  read(): Promise<unknown>;
  attempt: number;
  busyAttempt: number;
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
  const carry = !!previous && previous.current() && isDataOwnerGenerationCurrent(previous.owner);
  const attempt = carry ? previous.attempt : 0;
  const busyAttempt = carry ? previous.busyAttempt : 0;
  const entry: Recovery = { owner: getDataOwnerGeneration(), deviceId, read, current, attempt, busyAttempt };
  pending.set(key, entry);
  detach ??= watchRecovery();
  const { delay, busy } = recoveryDelay(event.error, attempt, busyAttempt);
  if (delay !== undefined) {
    if (busy) entry.busyAttempt++;
    else entry.attempt++;
    entry.timer = setTimeout(() => retry(key, entry), delay);
  }
}
