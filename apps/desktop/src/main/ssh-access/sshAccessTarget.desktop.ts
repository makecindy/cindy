import { createHash } from 'node:crypto';
import os from 'node:os';
import type { SshAccessAnnounce } from '@cindy/device-link';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { readDeviceLinkSettings, updateDeviceLinkSetting } from '../device-link/settings-store.desktop.js';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { createLogger } from '../logger.js';
import { activeDataOwnerId } from '../ownerContext.js';
import { getUserDataDir } from '../userDataPath.js';
import { createSshAccessTarget, type SshAccessTarget } from './sshAccessTargetCore.js';
import { createNodeSshAccessSystem } from './sshAccessSystem.js';
import { connectSshTunnelLoopback } from './sshTunnelLoopback.js';
import { createSshTunnelTarget, type SshTunnelTarget } from './sshTunnelTarget.js';

export interface DesktopSshAccessLinkPorts {
  onlineDesktopPeers(): readonly string[];
  sendAnnounce(deviceId: string, payload: SshAccessAnnounce): void;
  revokeDevice(deviceId: string): Promise<void | string>;
  deviceName(deviceId: string): string | undefined;
  readDeviceDirectory(): Promise<readonly string[] | null>;
  notifyChanged(): void;
}

let target: SshAccessTarget | null = null;
let tunnels: SshTunnelTarget | null = null;

export function currentSshAccessTarget(): SshAccessTarget | null {
  return target;
}

export function currentSshTunnelTarget(): SshTunnelTarget | null {
  return tunnels;
}

export function createDesktopSshAccessTarget(link: DesktopSshAccessLinkPorts): SshAccessTarget {
  const log = createLogger('ssh-access');
  const owner = () => (isAppSessionBoundaryPending() ? null : activeDataOwnerId());
  target = createSshAccessTarget({
    platform: process.platform,
    homeDir: () => os.homedir(),
    profileKey: createHash('sha256').update(getUserDataDir()).digest('hex').slice(0, 12),
    ownerScope: () => (owner() ? activeOwnerScopeKey() : null),
    recordPath: () => {
      const ownerId = owner();
      return ownerId ? ownerScopedPath(getUserDataDir(), ownerId, 'ssh-access.json') : null;
    },
    managedCloudInstance: () => getInstanceConfig() !== null,
    readSettings: () => {
      const { remoteControlEnabled, revokedControllers, sshAccessEnabled } = readDeviceLinkSettings();
      return { remoteControlEnabled, revokedControllers, ...(sshAccessEnabled === undefined ? {} : { sshAccessEnabled }) };
    },
    writeEnabledOverride: async (value) => { await updateDeviceLinkSetting('sshAccessEnabled', () => value); },
    onlineDesktopPeers: () => link.onlineDesktopPeers(),
    sendAnnounce: (deviceId, payload) => link.sendAnnounce(deviceId, payload),
    revokeDevice: (deviceId) => link.revokeDevice(deviceId),
    deviceName: (deviceId) => link.deviceName(deviceId),
    readDeviceDirectory: () => link.readDeviceDirectory(),
    onChanged: () => link.notifyChanged(),
    log,
    ...createNodeSshAccessSystem(process.platform),
  });
  tunnels?.dispose();
  tunnels = createSshTunnelTarget({ access: target, connect: connectSshTunnelLoopback, log: createLogger('ssh-tunnel') });
  return target;
}
