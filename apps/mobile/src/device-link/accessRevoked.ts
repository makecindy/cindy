import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { Envelope, LinkClosePayload } from '@cindy/device-link';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { evictDeviceProviders } from '@/device-link/deviceProvidersCache';
import { evictProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import { evictDeviceModelMeta } from '@/device-link/deviceModelMetaCache';
import { evictAgentCapabilitiesForDevice } from '@/session/agentCapabilitiesCache';
import { evictComposerPaletteCacheForDevice } from '@/session/composerPaletteCache';
import { evictComposerPluginCacheForDevice } from '@/session/remoteComposerPlugins';
import { evictPluginResultCardCacheForDevice } from '@/session/pluginResultCardCache';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { clearDeviceResponsivenessTrackingFor } from '@/device-link/unresponsiveDevicesStore';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import { invalidateScheduleIndexForDevice } from '@/session/scheduleIndex';
import {
  isAccessRevokedRemoteError,
} from '@cindy/maker-shared/device-link-contract';

export function captureMobileRemoteControlScope(deviceId: string): () => boolean {
  const owner = getMobileAuthOwner();
  const revocation = revokedDevicesStore.getRevocationToken(deviceId);
  return () => isMobileAuthOwnerCurrent(owner) && !revokedDevicesStore.has(deviceId)
    && revokedDevicesStore.getRevocationToken(deviceId) === revocation;
}

export function markDeviceAccessRevoked(deviceId: string): void {
  revokedDevicesStore.markRevoked(deviceId);
  clearDeviceResponsivenessTrackingFor(deviceId);
  invalidateScheduleIndexForDevice(deviceId);
  remoteScheduleEventStore.clearDevice(deviceId);
  remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
  remoteSessionStore.removeDevice(deviceId);
  evictDeviceProviders(deviceId);
  evictProviderShareCatalogs(deviceId);
  evictDeviceModelMeta(deviceId);
  evictAgentCapabilitiesForDevice(deviceId);
  evictComposerPaletteCacheForDevice(deviceId);
  evictComposerPluginCacheForDevice(deviceId);
  evictPluginResultCardCacheForDevice(deviceId);
}

export function clearDeviceAccessRevoked(deviceId: string): void {
  revokedDevicesStore.clearRevoked(deviceId);
}

export function applyAccessRevokedFrame(env: Envelope): boolean {
  if (env.kind !== 'link-close' || !env.src) return false;
  const payload = env.payload as LinkClosePayload | undefined;
  if (payload?.reason !== 'revoked') return false;
  markDeviceAccessRevoked(env.src);
  return true;
}

export function isAccessRevokedError(err: unknown): boolean {
  return isAccessRevokedRemoteError(err);
}

export async function withAccessRevokedHandling<T>(
  deviceId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const revocationToken = revokedDevicesStore.getRevocationToken(deviceId);
  try {
    const result = await operation();
    if (revokedDevicesStore.getRevocationToken(deviceId) === revocationToken) {
      clearDeviceAccessRevoked(deviceId);
    }
    return result;
  } catch (err) {
    if (isAccessRevokedError(err)) markDeviceAccessRevoked(deviceId);
    throw err;
  }
}
