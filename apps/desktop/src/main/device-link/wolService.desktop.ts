/**
 * Desktop Electron wiring for the shared WOL service core.
 *
 * Uses static top-level imports only (architecture-invariants.md §2) and binds
 * device directory / remote invoke ports lazily at runtime to avoid startup cycles.
 */
import { app } from 'electron';
import { WOL_WAKE_CHANNEL, type WolPeerLinkIdentity, type WolRequest } from '@cindy/device-link';
import * as authManager from '../authManager.js';
import { isControllerAccessAllowed } from './remoteControlAccess.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import {
  buildWolRelayDirectoryScope,
  createWolService,
  isWolProfileProxyAuthorizedForAccount,
  readTrustedWolProxyIdsForAccount,
  updateTrustedWolProxyMapForAccount,
  WOL_OFFICIAL_DIRECTORY_SCOPE,
  type WolAccountDevicesResult,
} from './wolServiceCore.js';

export type * from './wolServiceCore.js';

interface DesktopWolTransportPorts {
  getSelfDeviceId: () => string | null;
  listAccountDevices: () => Promise<WolAccountDevicesResult>;
  invokePeerWol: (deviceId: string, request: WolRequest) => Promise<unknown>;
  readPeerLinkIdentity: (deviceId: string) => WolPeerLinkIdentity | null;
}

let transportPorts: DesktopWolTransportPorts | null = null;

export function configureDesktopWolTransport(ports: DesktopWolTransportPorts): void {
  transportPorts = ports;
}

export function getDesktopWolAccountScope(): string | null {
  const userId = authManager.getCurrentUserId()?.trim();
  if (!userId) return null;
  const realm = authManager.getActiveAuthRealm();
  return `${realm}:${userId}`;
}

export const desktopWolService = createWolService({
  getUserDataDir: () => app.getPath('userData'),
  getAccountScope: getDesktopWolAccountScope,
  getSelfDeviceId: () => transportPorts?.getSelfDeviceId() ?? authManager.getDeviceId() ?? null,
  listAccountDevices: async () => {
    if (!transportPorts) return { devices: [], authoritative: false };
    return transportPorts.listAccountDevices();
  },
  isRemotePowerControlEnabled: () => readDeviceLinkSettings().remotePowerControlEnabled === true,
  isControllerAuthorized: (controllerDeviceId) =>
    readDeviceLinkSettings().remoteControlEnabled && isControllerAccessAllowed(controllerDeviceId),
  isProfileProxyAuthorized: (controllerDeviceId) => {
    const settings = readDeviceLinkSettings();
    return isWolProfileProxyAuthorizedForAccount({
      remoteControlEnabled: settings.remoteControlEnabled,
      isControllerAllowed: isControllerAccessAllowed(controllerDeviceId),
      trustedByAccount: settings.wolTrustedProxyDeviceIdsByAccount,
      accountScope: getDesktopWolAccountScope(),
      controllerDeviceId,
    });
  },
  invokePeerWol: async (deviceId, request) => {
    if (!transportPorts) {
      throw new Error('[WOL_UNAVAILABLE] Device Link transport is not ready');
    }
    return transportPorts.invokePeerWol(deviceId, request);
  },
  readPeerLinkIdentity: (deviceId) => transportPorts?.readPeerLinkIdentity(deviceId) ?? null,
});

export {
  buildWolRelayDirectoryScope,
  WOL_OFFICIAL_DIRECTORY_SCOPE,
  WOL_WAKE_CHANNEL,
  readTrustedWolProxyIdsForAccount,
  updateTrustedWolProxyMapForAccount,
};
