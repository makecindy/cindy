import fs from 'node:fs/promises';
import os from 'node:os';
import { SSH_ACCESS_CHANNEL, SSH_TUNNEL_CHANNEL, type SshAccessRequest } from '@cindy/device-link';
import { generateOpenSshEd25519KeyPair } from '@cindy/maker-remote-ssh';
import { probePinnedSshHost } from '@cindy/maker-remote-ssh/host-keys';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { createLogger } from '../logger.js';
import { activeDataOwnerId } from '../ownerContext.js';
import {
  broadcastRemoteSshHostsChanged,
  listRemoteSshHostAliases,
  onRemoteSshHostRemoved,
  readPinnedDeviceHostIdentityFile,
  renamePinnedDeviceHost,
  setRemoteSshDeviceHostResolver,
  upsertPinnedDeviceHost,
} from '../remote-ssh/index.js';
import { getUserDataDir } from '../userDataPath.js';
import { bindSshDeviceHostsController } from './ipc.desktop.js';
import { probeSshBanner } from './sshdProbe.js';
import { createSshAccessController, type SshAccessController, type SshAccessControllerPeer } from './sshAccessController.js';
import { createSshTunnelForwarders } from './sshTunnelForwarder.js';

const NOTIFY_DEBOUNCE_MS = 200;

type LinkInvokeResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

export interface DesktopSshAccessControllerLinkPorts {
  selfDeviceId(): string | null;
  peer(deviceId: string): SshAccessControllerPeer | null;
  backgroundInvoke(deviceId: string, channel: string, args: unknown[]): Promise<LinkInvokeResult>;
  streamInvoke(deviceId: string, channel: string, args: unknown[]): Promise<LinkInvokeResult>;
  onLinkClosed(deviceId: string, listener: () => void): () => void;
  notifyChanged(): void;
}

export function createDesktopSshAccessController(link: DesktopSshAccessControllerLinkPorts): SshAccessController {
  const log = createLogger('ssh-access');
  const owner = () => (isAppSessionBoundaryPending() ? null : activeDataOwnerId());
  let notifyTimer: ReturnType<typeof setTimeout> | null = null;
  const notify = () => {
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      link.notifyChanged();
      broadcastRemoteSshHostsChanged();
    }, NOTIFY_DEBOUNCE_MS);
    notifyTimer.unref?.();
  };
  const controller = createSshAccessController({
    ownerScope: () => (owner() ? activeOwnerScopeKey() : null),
    recordPath: () => {
      const ownerId = owner();
      return ownerId ? ownerScopedPath(getUserDataDir(), ownerId, 'ssh-device-access.json') : null;
    },
    keyDir: () => {
      const ownerId = owner();
      return ownerId ? ownerScopedPath(getUserDataDir(), ownerId, 'ssh-access') : null;
    },
    selfDeviceId: () => link.selfDeviceId(),
    homeDir: () => os.homedir(),
    peer: (deviceId) => link.peer(deviceId),
    controlDisabled: (deviceId) => readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
    invoke: (deviceId, request: SshAccessRequest) => link.backgroundInvoke(deviceId, SSH_ACCESS_CHANNEL, [request]),
    probeAddress: (host, port, fingerprint) => fingerprint
      ? probePinnedSshHost(host, port, fingerprint)
      : probeSshBanner(port, { host }),
    hostAliases: () => listRemoteSshHostAliases(),
    hostIdentityFile: (alias) => readPinnedDeviceHostIdentityFile(alias),
    keyFileExists: (file) => fs.access(file).then(() => true, () => false),
    upsertHost: (spec, options) => upsertPinnedDeviceHost(spec, options),
    renameHost: (fromAlias, spec) => renamePinnedDeviceHost(fromAlias, spec),
    generateKeyPair: (comment) => generateOpenSshEd25519KeyPair(comment),
    tunnels: createSshTunnelForwarders({
      invoke: (deviceId, request) => link.streamInvoke(deviceId, SSH_TUNNEL_CHANNEL, [request]),
      onLinkClosed: (deviceId, listener) => link.onLinkClosed(deviceId, listener),
      log: createLogger('ssh-tunnel'),
    }),
    onChanged: notify,
    log,
  });
  bindSshDeviceHostsController(controller);
  setRemoteSshDeviceHostResolver((hostId) => controller.deviceHostFor(hostId));
  onRemoteSshHostRemoved((hostId) => controller.hostRemovedByUser(hostId));
  return controller;
}
