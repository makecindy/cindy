import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { controlFileVersion } from '../../../desktop/src/main/device-link/controlCommitCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore, type DeviceLinkSettings } from '../../../desktop/src/main/device-link/settings-store.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostProviderShareBoundary, type HostShareBoundaryLink } from '../assembly/provider-share-boundary.js';
import { createEventHub } from '../events.mjs';

function counted<Args extends unknown[]>() {
  const listeners = new Set<{ listener: (...args: Args) => void }>();
  return {
    on(listener: (...args: Args) => void) {
      const entry = { listener };
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
    emit(...args: Args) { for (const { listener } of [...listeners]) listener(...args); },
    size: () => listeners.size,
  };
}

export function shareBoundaryLink(online: () => boolean, inspectDeviceLinkSettings: HostShareBoundaryLink['settings']['inspectDeviceLinkSettings']) {
  const status = counted<[]>(), changed = counted<[keyof DeviceLinkSettings]>();
  const link: HostShareBoundaryLink = {
    relay: { online, onChanged: status.on },
    settings: { inspectDeviceLinkSettings, onDeviceLinkSettingChanged: changed.on },
  };
  return { link, status, changed, listeners: () => status.size() + changed.size() };
}

export type ShareBoundaryLinkFixture = ReturnType<typeof shareBoundaryLink>;

export function shareBoundaryHost(t: Pick<TestContext, 'after'>, state = { connected: true, held: false, hold: 0 }) {
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-boundary-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const file = path.join(profileDir, DEVICE_LINK_SETTINGS_FILE);
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profileDir, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false,
  });
  const write = (patch: Partial<DeviceLinkSettings>) => {
    const { status, value } = store.inspectDeviceLinkSettings() as { status: string; value?: DeviceLinkSettings };
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ...(status === 'ready' ? value : {}), ...patch }));
    fs.renameSync(file + '.tmp', file);
    return controlFileVersion(file);
  };
  write({ agentNetEnabled: true, agentNetOnlyEncrypted: false });
  const newLink = () => shareBoundaryLink(() => state.connected, store.inspectDeviceLinkSettings);
  const hub = createEventHub();
  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const replaced = counted<[]>(), committed = counted<[string | undefined]>();
  const account = { authenticated: true, realm: 'global' as string | null };
  let subscribed = 0;
  let current: ShareBoundaryLinkFixture | null = newLink();
  let announced = true;
  const say = (emit: () => void) => { if (announced) emit(); };
  const services = {
    profileDir, account, currentDeviceId: 'this-mac' as string | null, profileWritableListeners,
    eventHub: {
      subscribe(listener: (event: { type?: string }) => void) {
        subscribed++;
        const off = hub.subscribe(listener);
        return () => { subscribed--; off(); };
      },
    },
    profileHolds: {
      subscribe(listener: () => void) {
        subscribed++;
        const off = profileHolds.subscribe(listener);
        return () => { subscribed--; off(); };
      },
    },
    inputQueue: { isHeldForDesktop: () => state.held, profileHoldGeneration: () => state.hold },
  };
  const boundary = createHostProviderShareBoundary({
    services, deviceLink: () => current?.link ?? null, onDeviceLinkReplaced: replaced.on, onDesktopSettingsCommitted: committed.on,
  });
  const authChanged = (patch: Record<string, unknown> = {}) => { hub.publish({ type: 'auth_changed', ...patch }); };
  return {
    boundary, services, state, account, hub, authChanged, file, write, newLink, desktopCommitted: committed.emit,
    link: () => current!,
    listeners: () => subscribed + profileWritableListeners.size + replaced.size() + committed.size() + (current?.listeners() ?? 0),
    silently(change: () => void) {
      announced = false;
      try { change(); } finally { announced = true; }
    },
    connect(online: boolean) {
      state.connected = online;
      say(() => current!.status.emit());
    },
    login(authenticated: boolean) {
      account.authenticated = authenticated;
      say(authChanged);
    },
    hold() {
      state.held = true;
      state.hold++;
      say(() => profileHolds.notify());
    },
    release() {
      state.held = false;
      say(() => { for (const listener of profileWritableListeners) listener(); });
    },
    encrypt(only: boolean) {
      write({ agentNetOnlyEncrypted: only });
      say(() => current!.changed.emit('agentNetOnlyEncrypted'));
    },
    desktopEncrypts(only: boolean) {
      const version = write({ agentNetOnlyEncrypted: only });
      say(() => committed.emit(version));
    },
    replaceLink(next: ShareBoundaryLinkFixture | null) {
      current = next;
      say(replaced.emit);
    },
  };
}

export type ShareBoundaryHost = ReturnType<typeof shareBoundaryHost>;
