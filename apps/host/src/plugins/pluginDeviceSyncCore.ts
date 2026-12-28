import { PluginDeviceSync } from '../../../desktop/src/main/cindy-brain/deviceSyncSlot.js';
import { PluginSyncAccess } from '../../../desktop/src/main/device-link/pluginSyncAccess.js';
import { DeviceSyncKeyStore } from '../../../desktop/src/main/device-sync-keys/keyStoreCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';

export interface HostPluginSyncLink {
  self(): string | null;
  online(): boolean;
  peers(): string[];
  peerName(peer: string): string;
  eligible(peer: string): boolean;
  revokedByRemote(peer: string): boolean;
  send(peer: string, frame: unknown): void;
}

export interface HostPluginDeviceSyncPorts {
  automationHost?: ConstructorParameters<typeof PluginDeviceSync>[0]['automationHost'];
  scope(): string;
  active(): boolean;
  keyFile(): string | null;
  codec: { encrypt(plaintext: string): string; decrypt(ciphertext: string): string } | null;
  getGhost(instance: string): InstalledGhost | null;
  listGhosts(): InstalledGhost[];
  deliver(ghost: InstalledGhost, message: unknown, isCurrent: () => boolean): Promise<boolean>;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface HostPluginDeviceSync {
  handle(instance: string, payload: unknown): Promise<unknown>;
  connect(link: HostPluginSyncLink): void;
  disconnect(link: HostPluginSyncLink): void;
  receive(peer: string, payload: unknown): void;
  peerClosed(peer: string): void;
  refresh(): void;
  invalidate(instance: string): void;
}

export function createHostPluginDeviceSync(ports: HostPluginDeviceSyncPorts): HostPluginDeviceSync {
  const codec = ports.codec;
  const keys = new DeviceSyncKeyStore({
    filePath: () => (ports.active() ? ports.keyFile() : null),
    isEncryptionAvailable: () => codec !== null,
    encrypt: plaintext => Buffer.from(codec!.encrypt(plaintext), 'base64'),
    decrypt: ciphertext => codec!.decrypt(ciphertext.toString('base64')),
  });
  const sync = new PluginDeviceSync({
    ...(ports.automationHost ? { automationHost: ports.automationHost } : {}),
    scope: ports.scope,
    keys,
    getGhost: ports.getGhost,
    listGhosts: ports.listGhosts,
    deliver: ports.deliver,
    log: ports.log,
  });
  let link: HostPluginSyncLink | null = null;
  let access: PluginSyncAccess | null = null;
  const refresh = () => {
    const active = !!link && link.online() && ports.active();
    if (!active) {
      access?.reset();
      keys.resetMemory();
    }
    sync.setActive(active);
  };
  return {
    handle: (instance, payload) => sync.handle(instance, payload),
    connect(next) {
      link = next;
      keys.resetMemory();
      const gate = new PluginSyncAccess({
        eligible: peer => next.eligible(peer),
        revokedByRemote: peer => next.revokedByRemote(peer),
        send: (peer, frame) => next.send(peer, frame),
        invalidate: peer => sync.invalidatePeer(peer),
      });
      access = gate;
      sync.connect({
        self: () => next.self(),
        peers: () => next.peers().filter(peer => {
          gate.probe(peer);
          return gate.allowed(peer);
        }).map(deviceId => ({ deviceId, deviceName: next.peerName(deviceId) })),
        allowed: peer => gate.allowed(peer),
        send: (peer, frame) => next.send(peer, frame),
      });
      refresh();
    },
    disconnect(previous) {
      if (link !== previous) return;
      link = null;
      access?.reset();
      access = null;
      keys.resetMemory();
      sync.reset();
    },
    receive(peer, payload) {
      const gate = access;
      if (!gate || !link?.online() || !ports.active()) return;
      if (gate.receive(peer, payload)) return;
      void sync.receive(peer, payload);
    },
    peerClosed(peer) {
      if (access) access.invalidate(peer);
      else sync.invalidatePeer(peer);
    },
    refresh,
    invalidate: instance => sync.invalidate(instance),
  };
}
