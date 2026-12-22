import { isScopedPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import {
  canProbeModelCatalogTransport,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  probeModelCatalogTransportReady,
  type ModelCatalogLinkShape,
} from '@/lib/invokeModelCatalog';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog';

const log = createLogger('remoteProviderModelAutoRefresh');

type DeviceLinkShape = ModelCatalogLinkShape;

function getDeviceLink(): DeviceLinkShape | null {
  const dl = (
    window as unknown as {
      electronAPI?: { deviceLink?: DeviceLinkShape };
    }
  ).electronAPI?.deviceLink;
  return dl ?? null;
}

function isUnsupportedChannelError(error: unknown): boolean {
  if (extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const matched = /^(?:Error invoking remote method '[^']+': Error: )?\[([A-Z0-9_]+)\]/.exec(message)?.[1];
  return matched === 'CHANNEL_NOT_ALLOWED' || matched === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
}

export const REMOTE_PROVIDER_AUTO_REFRESH_MIN_INTERVAL_MS = 5 * 60_000;
export const REMOTE_PROVIDER_AUTO_REFRESH_ERROR_BACKOFF_MS = 30_000;

const inflight = new Map<string, Promise<void>>();
const nextAllowedAt = new Map<string, number>();
const unsupportedDevices = new Set<string>();
let resetGeneration = 0;

export function clearRemoteDeviceProviderModelsAutoRefreshUnsupported(deviceId: string): void {
  unsupportedDevices.delete(deviceId);
  inflight.delete(deviceId);
}

export function resetRemoteDeviceProviderModelsAutoRefresh(): void {
  resetGeneration += 1;
  inflight.clear();
  nextAllowedAt.clear();
  unsupportedDevices.clear();
}

export async function requestRemoteDeviceProviderModelsAutoRefresh(
  deviceId: string,
  now: () => number = Date.now,
): Promise<boolean> {
  if (
    !deviceId ||
    parseModelCatalogKey(deviceId) ||
    isScopedPeer(deviceId) ||
    deviceId.startsWith('share:') ||
    isModelCatalogTargetRevoked(deviceId) ||
    isModelCatalogTargetDisconnected(deviceId)
  ) {
    return false;
  }
  if (unsupportedDevices.has(deviceId)) return false;
  if (inflight.has(deviceId)) return false;
  if ((nextAllowedAt.get(deviceId) ?? 0) > now()) return false;
  const dl = getDeviceLink();
  if (!dl) return false;
  const ownerGen = getDataOwnerGeneration();
  const gen = resetGeneration;
  let completed = false;
  const flight = Promise.resolve()
    .then(async () => {
      if (canProbeModelCatalogTransport(dl, deviceId)) {
        const status = await probeModelCatalogTransportReady(dl, deviceId);
        if (
          !isDataOwnerGenerationCurrent(ownerGen)
          || resetGeneration !== gen
          || inflight.get(deviceId) !== flight
          || status !== 'ready'
        ) {
          return false;
        }
      }
      if (
        !isDataOwnerGenerationCurrent(ownerGen)
        || resetGeneration !== gen
        || inflight.get(deviceId) !== flight
        || isModelCatalogTargetRevoked(deviceId)
        || isModelCatalogTargetDisconnected(deviceId)
      ) {
        return false;
      }
      await dl.invoke(deviceId, 'maker:provider:models-auto-refresh', ['model-selector-open']);
      return true;
    })
    .then(
      (invoked) => {
        if (!invoked) return;
        completed = true;
        if (isDataOwnerGenerationCurrent(ownerGen) && resetGeneration === gen && inflight.get(deviceId) === flight) {
          nextAllowedAt.set(deviceId, now() + REMOTE_PROVIDER_AUTO_REFRESH_MIN_INTERVAL_MS);
        }
      },
      (err: unknown) => {
        if (!isDataOwnerGenerationCurrent(ownerGen) || resetGeneration !== gen || inflight.get(deviceId) !== flight) return;
        if (isUnsupportedChannelError(err)) {
          unsupportedDevices.add(deviceId);
          return;
        }
        nextAllowedAt.set(deviceId, now() + REMOTE_PROVIDER_AUTO_REFRESH_ERROR_BACKOFF_MS);
        log.debug('requestRemoteDeviceProviderModelsAutoRefresh failed (non-fatal)', {
          deviceId,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    )
    .finally(() => {
      if (inflight.get(deviceId) === flight) inflight.delete(deviceId);
    });
  inflight.set(deviceId, flight);
  await flight;
  return completed;
}
