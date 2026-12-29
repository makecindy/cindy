import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { DeviceLinkError, type Envelope, type LinkClosePayload } from '@cindy/device-link';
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

export interface AccessResponseScope {
  connection(deviceId: string): string;
  confirm(deviceId: string): Promise<void>;
}

export interface AccessRequestStart {
  connection: string | undefined;
  revocationToken: object | undefined;
}

export function captureAccessRequestStart(deviceId: string, scope?: AccessResponseScope): AccessRequestStart {
  return {
    connection: scope?.connection(deviceId),
    revocationToken: revokedDevicesStore.getRevocationToken(deviceId),
  };
}

function isAccessRequestCurrent(deviceId: string, start: AccessRequestStart, scope?: AccessResponseScope): boolean {
  return scope?.connection(deviceId) === start.connection
    && revokedDevicesStore.getRevocationToken(deviceId) === start.revocationToken;
}

const accessConfirmations = new WeakMap<AccessResponseScope, Map<string, Promise<boolean>>>();

function confirmAccess(deviceId: string, scope: AccessResponseScope): Promise<boolean> {
  const pending = accessConfirmations.get(scope) ?? new Map<string, Promise<boolean>>();
  accessConfirmations.set(scope, pending);
  const start = captureAccessRequestStart(deviceId, scope);
  const key = JSON.stringify([deviceId, start.connection]);
  const existing = pending.get(key);
  if (existing) return existing;
  const confirmation = scope.confirm(deviceId)
    .then(() => isAccessRequestCurrent(deviceId, start, scope), () => false)
    .finally(() => pending.delete(key));
  pending.set(key, confirmation);
  return confirmation;
}

export async function withAccessRevokedHandling<T>(
  deviceId: string,
  operation: () => Promise<T>,
  scope?: AccessResponseScope,
  start = captureAccessRequestStart(deviceId, scope),
): Promise<T> {
  try {
    const result = await operation();
    if (revokedDevicesStore.getRevocationToken(deviceId) === start.revocationToken) {
      clearDeviceAccessRevoked(deviceId);
    }
    return result;
  } catch (err) {
    if (!isAccessRevokedError(err)) throw err;
    if (scope && !isAccessRequestCurrent(deviceId, start, scope)) {
      if (revokedDevicesStore.has(deviceId)) throw err;
      if (await confirmAccess(deviceId, scope)) {
        throw new DeviceLinkError('NOT_CONNECTED', 'request predates the current authorization');
      }
      if (revokedDevicesStore.has(deviceId)) throw err;
    }
    markDeviceAccessRevoked(deviceId);
    throw err;
  }
}
