import type { IpcMainEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: {}, BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] } }));
vi.mock('../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import type { HomePluginRecommendationsSnapshot } from '../../shared/homePluginRecommendations.js';
import { registerHostDelegatedIpc } from '../host-delegation.js';
import {
  registerHostGhostMirrors,
  selectHostGhostMirrors,
  type HostGhostMirrorsSnapshot,
} from '../host-ghost-mirrors.js';
import { registerHostIpcProxies } from '../host-ipc-proxy.js';
import { deliverHostPluginPush } from '../hostPluginPushDelivery.js';

type Listener = (event: IpcMainEvent, ...args: unknown[]) => void;

const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

const CLIENT_MODE_HOST_MIRRORS = [
  { channel: 'ghosts:recommendations' },
  { channel: 'ghosts:recent-usage' },
  { channel: 'ghosts:unread' },
  { channel: 'ghosts:builtin-status' },
  { channel: 'ghosts:workdir-prefs' },
  { channel: 'ghosts:errand-prefs' },
];

function createClientIpc() {
  const handlers = new Map<string, unknown>();
  const listeners = new Map<string, Listener[]>();
  const ipcMain = {
    handle(channel: string, listener: unknown) {
      handlers.set(channel, listener);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
    on(channel: string, listener: Listener) {
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
      return ipcMain;
    },
    removeAllListeners(channel: string) {
      listeners.delete(channel);
    },
  };
  const sendSync = (channel: string): unknown => {
    const event = { returnValue: undefined } as unknown as IpcMainEvent;
    for (const listener of listeners.get(channel) ?? []) listener(event);
    return event.returnValue;
  };
  return { ipcMain, sendSync };
}

function registerClientModeHostChannels(ipcMain: ReturnType<typeof createClientIpc>['ipcMain']): string[] {
  const admit = () => undefined;
  const installed = registerHostDelegatedIpc({
    client: { request: vi.fn() }, ipcMain, deferChannels: ['ghosts:composer-list'],
  });
  const routed = registerHostIpcProxies({
    ipcMain, proxy: {} as never,
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
  });
  return [...installed, ...routed];
}

function recommendations(recentIds: string[]): HomePluginRecommendationsSnapshot {
  return {
    ownerId: owner.dataOwnerId,
    sources: [
      { ghostId: 'alpha', name: 'Alpha', enabled: true },
      { ghostId: 'beta', name: 'Beta', enabled: true },
    ],
    recentIds,
    newlyInstalledId: null,
  };
}

describe('Host ghost mirrors in client mode', () => {
  it('selects the recommendation and recent-usage mirrors from the channels client mode really hands to the Host', () => {
    const ipc = createClientIpc();
    expect(selectHostGhostMirrors(registerClientModeHostChannels(ipc.ipcMain))).toEqual(CLIENT_MODE_HOST_MIRRORS);
  });

  it('answers recommendations and recent usage from the Host profile that mark-used writes, never from the Desktop profile', async () => {
    const ipc = createClientIpc();
    let desktopRecent = ['desktop-only'];
    const desktopRecommendations: Listener = (event) => {
      event.returnValue = {
        ownerId: owner.dataOwnerId,
        sources: [{ ghostId: 'desktop-only', name: 'Desktop', enabled: true }],
        recentIds: desktopRecent,
        newlyInstalledId: null,
      };
    };
    const desktopRecentUsage: Listener = (event) => {
      event.returnValue = { ids: desktopRecent };
    };
    ipc.ipcMain.on('ghosts:recommendations', desktopRecommendations);
    ipc.ipcMain.on('ghosts:recent-usage', desktopRecentUsage);

    let hostRecent = ['alpha'];
    const request = vi.fn(async (): Promise<HostGhostMirrorsSnapshot> => ({
      ownerStamp: owner,
      recommendations: recommendations(hostRecent),
      recentUsage: { ids: hostRecent },
    }));
    const mirrors = registerHostGhostMirrors({
      client: { request },
      readOwner: () => owner,
      isTrusted: () => true,
      mirrors: selectHostGhostMirrors(registerClientModeHostChannels(ipc.ipcMain)),
      ipcMain: ipc.ipcMain,
    });
    ipc.ipcMain.on('ghosts:recommendations', desktopRecommendations);
    ipc.ipcMain.on('ghosts:recent-usage', desktopRecentUsage);
    await mirrors.ready;

    expect(ipc.sendSync('ghosts:recommendations')).toEqual(recommendations(['alpha']));
    expect(ipc.sendSync('ghosts:recent-usage')).toEqual({ ids: ['alpha'] });

    const window = { webContents: { send: vi.fn() } };
    const deliver = (channel: string, payload: unknown) => deliverHostPluginPush({
      channel, payload, ownerStamp: owner, applyMirrorPush: mirrors.applyPush,
      windows: [window], isTrusted: () => true, activeOwner: owner, boundaryPending: false,
    });
    hostRecent = ['beta', 'alpha'];
    desktopRecent = ['desktop-only', 'alpha'];
    deliver('ghosts:recent-usage-changed', { ids: hostRecent });
    expect(ipc.sendSync('ghosts:recommendations')).toEqual(recommendations(['beta', 'alpha']));
    expect(ipc.sendSync('ghosts:recent-usage')).toEqual({ ids: ['beta', 'alpha'] });

    hostRecent = ['alpha', 'beta'];
    deliver('ghosts:recommendations-changed', recommendations(hostRecent));
    expect(window.webContents.send).toHaveBeenLastCalledWith('ghosts:recommendations-changed', {}, owner);
    expect(ipc.sendSync('ghosts:recommendations')).toEqual(recommendations(['alpha', 'beta']));

    request.mockClear();
    hostRecent = ['beta'];
    deliver('ghosts:recommendations-changed', {});
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/ghosts/mirrors');
    await request.mock.results[0]!.value;
    await vi.waitFor(() => expect(ipc.sendSync('ghosts:recommendations')).toEqual(recommendations(['beta'])));
  });

  it('answers ghosts:unread and ghosts:builtin-status synchronously from the Host snapshot, never from Desktop local data', async () => {
    const ipc = createClientIpc();
    const desktopUnread: Listener = (event) => {
      event.returnValue = {
        entries: [{ ghostId: 'desktop-local-ghost', summary: 'from desktop', at: 1 }],
      };
    };
    const desktopBuiltinStatus: Listener = (event) => {
      event.returnValue = {
        builtinIds: ['desktop-builtin'],
        enterpriseIds: ['desktop-enterprise'],
        restorable: [{
          id: 'desktop-restorable',
          name: 'Desktop Restorable',
          description: 'local',
          version: '1.0.0',
          tier: 'builtin',
          manifest: { schemaVersion: 3, id: 'desktop-restorable', name: 'Desktop Restorable', version: '1.0.0', entry: 'main.js', slots: [] } as never,
        }],
      };
    };
    ipc.ipcMain.on('ghosts:unread', desktopUnread);
    ipc.ipcMain.on('ghosts:builtin-status', desktopBuiltinStatus);

    const hostRestorable = {
      id: 'host-restorable',
      name: 'Host Restorable',
      description: 'host',
      version: '1.0.0',
      tier: 'builtin' as const,
      manifest: { schemaVersion: 3, id: 'host-restorable', name: 'Host Restorable', version: '1.0.0', entry: 'main.js', slots: [] } as never,
    };
    let hostSnapshot: HostGhostMirrorsSnapshot = {
      ownerStamp: owner,
      unread: {
        entries: [{ ghostId: 'host-ghost', summary: 'from host', at: 200 }],
      },
      builtinStatus: {
        builtinIds: ['host-builtin'],
        enterpriseIds: ['host-enterprise'],
        restorable: [hostRestorable],
      },
    };
    const request = vi.fn(async (): Promise<HostGhostMirrorsSnapshot> => hostSnapshot);
    const mirrors = registerHostGhostMirrors({
      client: { request },
      readOwner: () => owner,
      isTrusted: () => true,
      mirrors: selectHostGhostMirrors(registerClientModeHostChannels(ipc.ipcMain)),
      ipcMain: ipc.ipcMain,
    });
    ipc.ipcMain.on('ghosts:unread', desktopUnread);
    ipc.ipcMain.on('ghosts:builtin-status', desktopBuiltinStatus);
    await mirrors.ready;

    expect(ipc.sendSync('ghosts:unread')).toEqual({
      entries: [{ ghostId: 'host-ghost', summary: 'from host', at: 200 }],
    });
    expect(ipc.sendSync('ghosts:builtin-status')).toEqual({
      builtinIds: ['host-builtin'],
      enterpriseIds: ['host-enterprise'],
      restorable: [hostRestorable],
    });

    const window = { webContents: { send: vi.fn() } };
    hostSnapshot = {
      ownerStamp: owner,
      unread: { entries: [] },
      builtinStatus: {
        builtinIds: ['host-builtin', 'host-restorable'],
        enterpriseIds: ['host-enterprise'],
        restorable: [],
      },
    };
    request.mockClear();
    deliverHostPluginPush({
      channel: 'ghosts:changed',
      payload: { ghosts: [] },
      ownerStamp: owner,
      applyMirrorPush: mirrors.applyPush,
      windows: [window],
      isTrusted: () => true,
      activeOwner: owner,
      boundaryPending: false,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/ghosts/mirrors');
    await request.mock.results[0]!.value;
    await vi.waitFor(() => {
      expect(ipc.sendSync('ghosts:unread')).toEqual({ entries: [] });
      expect(ipc.sendSync('ghosts:builtin-status')).toEqual({
        builtinIds: ['host-builtin', 'host-restorable'],
        enterpriseIds: ['host-enterprise'],
        restorable: [],
      });
    });
  });
});
