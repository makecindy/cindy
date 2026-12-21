import { createHash } from 'node:crypto';
import os from 'node:os';
import type { SshAccessAnnounce } from '@cindy/device-link';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { activeDataOwnerId } from '../../desktop/src/main/ownerContext.js';
import {
  createSshAccessTarget,
  type SshAccessSettings,
  type SshAccessTarget,
  type SshAccessTargetPorts,
} from '../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import { createNodeSshAccessSystem } from '../../desktop/src/main/ssh-access/sshAccessSystem.js';
import { connectSshTunnelLoopback } from '../../desktop/src/main/ssh-access/sshTunnelLoopback.js';
import { createSshTunnelTarget, type SshTunnelConnect, type SshTunnelTarget } from '../../desktop/src/main/ssh-access/sshTunnelTarget.js';

export type HostSshAccessMachine = Pick<SshAccessTargetPorts,
  'platform' | 'homeDir' | 'detectCloudGuest' | 'probeSshd' | 'readEndpointFacts' | 'readPublicIpv4' | 'terminator'>
  & { connectTunnel: SshTunnelConnect };

export function nodeSshAccessMachine(): HostSshAccessMachine {
  return {
    platform: process.platform,
    homeDir: () => os.homedir(),
    ...createNodeSshAccessSystem(process.platform),
    connectTunnel: connectSshTunnelLoopback,
  };
}

export function createHostSshTunnelTarget(target: SshAccessTarget, machine: HostSshAccessMachine): SshTunnelTarget {
  return createSshTunnelTarget({ access: target, connect: machine.connectTunnel, log: createLogger('ssh-tunnel') });
}

export interface HostSshAccessPorts {
  profileDir: string;
  machine: HostSshAccessMachine;
  readSettings(): SshAccessSettings;
  writeEnabledOverride(value: boolean | undefined, check?: () => void): Promise<void>;
  onlineDesktopPeers(): readonly string[];
  sendAnnounce(deviceId: string, payload: SshAccessAnnounce): void;
  revokeDevice(deviceId: string, check?: () => void): Promise<void | string>;
  deviceName(deviceId: string): string | undefined;
  readDeviceDirectory(): Promise<readonly string[] | null>;
  canWrite(): boolean;
}

export function createHostSshAccessTarget(ports: HostSshAccessPorts): SshAccessTarget {
  const owner = () => (isAppSessionBoundaryPending() ? null : activeDataOwnerId());
  const { connectTunnel: _connectTunnel, ...machine } = ports.machine;
  return createSshAccessTarget({
    ...machine,
    profileKey: createHash('sha256').update(ports.profileDir).digest('hex').slice(0, 12),
    ownerScope: () => (owner() ? activeOwnerScopeKey() : null),
    recordPath: () => {
      const ownerId = owner();
      return ownerId ? ownerScopedPath(ports.profileDir, ownerId, 'ssh-access.json') : null;
    },
    managedCloudInstance: () => false,
    readSettings: () => ports.readSettings(),
    writeEnabledOverride: (value, check) => ports.writeEnabledOverride(value, check),
    onlineDesktopPeers: () => ports.onlineDesktopPeers(),
    sendAnnounce: (deviceId, payload) => ports.sendAnnounce(deviceId, payload),
    revokeDevice: (deviceId, check) => ports.revokeDevice(deviceId, check),
    deviceName: (deviceId) => ports.deviceName(deviceId),
    readDeviceDirectory: () => ports.readDeviceDirectory(),
    canWrite: () => ports.canWrite(),
    log: createLogger('ssh-access'),
  });
}

export async function runSshAccessCommand(target: SshAccessTarget, action: string, body: { publicKey?: unknown; label?: unknown; fingerprint?: unknown }) {
  switch (action) {
    case 'ssh-access-status': return target.readLocal();
    case 'ssh-access-on': return target.setEnabled(true);
    case 'ssh-access-off': return target.setEnabled(false);
    case 'ssh-access-default': return target.setEnabled(null);
    case 'ssh-key-add':
      if (typeof body.publicKey !== 'string' || (body.label !== undefined && typeof body.label !== 'string')) throw new Error('A public key is required');
      return target.addManualKey(body.publicKey, body.label as string | undefined);
    case 'ssh-key-remove':
      if (typeof body.fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(body.fingerprint)) throw new Error('A SHA256 fingerprint is required');
      return target.removeManualKey(body.fingerprint);
    default: throw new Error('Unknown SSH access command');
  }
}
