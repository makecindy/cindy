import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { contextBridge, ipcMain, ipcRenderer } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveIcon: vi.fn(),
  installLocalPluginShare: vi.fn(),
  createWindowGhostInstallConsentPrompt: vi.fn(() => vi.fn()),
  markGhostRecommendationInstalled: vi.fn(),
  ghostManagerList: vi.fn(() => []),
  service: {
    install: vi.fn(),
    reviewTarget: vi.fn(),
    reviews: vi.fn(),
    myReview: vi.fn(),
    consumeRemovalNotice: vi.fn(),
    snapshot: vi.fn(),
    refreshCatalogForForeground: vi.fn(),
    refreshCustomGitSourcesForBackground: vi.fn(),
    reconcileByokBindings: vi.fn(),
    hasPendingRemovalNotice: vi.fn(),
    configureIdleUpgradeGate: vi.fn(),
    notifyIdleGlobalBusyActivity: vi.fn(),
    notifyIdleSystemResume: vi.fn(),
    notifyIdleScreenLocked: vi.fn(),
    notifyPluginEngineIdle: vi.fn(),
    notifyIdleOwnerChanged: vi.fn(),
    disposeIdleUpgradeGate: vi.fn(),
  },
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../serverIconCacheHost.js', () => ({
  pluginMarketServerIconCache: { resolve: mocks.resolveIcon },
}));
vi.mock('../service.desktop.js', () => ({
  getPluginMarketService: () => mocks.service,
}));
vi.mock('../localSharing.js', () => ({
  installLocalPluginShare: mocks.installLocalPluginShare,
  readLocalPluginShare: vi.fn(),
  prepareLocalPluginShare: vi.fn(),
  releaseLocalPluginShare: vi.fn(),
  releaseLocalPluginSharesForCaller: vi.fn(),
}));
vi.mock('../../cindy-brain/index.js', () => ({
  createWindowGhostInstallConsentPrompt: mocks.createWindowGhostInstallConsentPrompt,
  sendToTrustedAppWindows: vi.fn(),
  getGhostManager: () => ({ list: mocks.ghostManagerList }),
  setGhostUninstallLedgerPreparer: vi.fn(),
}));
vi.mock('../../cindy-brain/ghostRecommendationStore.js', () => ({
  markGhostRecommendationInstalled: mocks.markGhostRecommendationInstalled,
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://plugins.cindy.invalid',
}));
vi.mock('../../security/trustedAppRenderer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../security/trustedAppRenderer.js')>()),
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRendererEvent,
}));

import { claimProxiedChannels } from '../../host-delegation.js';
import {
  configurePluginIdleUpgradeGate,
  disposePluginIdleUpgradeGate,
  HOST_SERVED_REVIEW_CHANNELS,
  isPluginMarketHostAttached,
  notifyPluginEngineIdle,
  notifyPluginIdleGlobalBusyActivity,
  notifyPluginIdleOwnerChanged,
  notifyPluginIdleScreenLocked,
  notifyPluginIdleSystemResume,
  refreshForegroundMarketPlugins,
  registerPluginMarketIpc,
  syncDefaultMarketPlugins,
} from '../registerIpc.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type FakeIpcMain = { handle(channel: string, handler: Handler): void; __originalHandle?: unknown };

function fakeIpcMain(): { handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const target = ipcMain as unknown as FakeIpcMain;
  delete target.__originalHandle;
  target.handle = (channel: string, handler: Handler) => {
    if (handlers.has(channel)) throw new Error(`duplicate handler ${channel}`);
    handlers.set(channel, handler);
  };
  return { handlers };
}

describe('attached Host review IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads unfiltered pages from older Hosts only when filtered reviews are unsupported', async ({ onTestFinished }) => {
    const expose = vi.spyOn(contextBridge, 'exposeInMainWorld');
    const sendSync = vi.spyOn(ipcRenderer, 'sendSync').mockReturnValue({});
    onTestFinished(() => { expose.mockRestore(); sendSync.mockRestore(); });
    await import('../../../preload/preload');
    const { pluginMarket } = expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
    const invoke = vi.spyOn(ipcRenderer, 'invoke');
    onTestFinished(() => { invoke.mockRestore(); });
    const target = { pluginId: 'demo', serverRoot: 'https://plugins.cindy.invalid', ownerKey: 'owner', installedVersion: null };
    const v4 = 'plugin-market:reviews:v4';
    const v3 = 'plugin-market:reviews:v3';
    const unsupportedV4 = new Error(`Error invoking remote method '${v4}': Error: [UNSUPPORTED_CAPABILITY] Capability ${v4} is not supported in host client mode`);
    const unsupportedV3 = new Error(`Error invoking remote method '${v3}': Error: [UNSUPPORTED_CAPABILITY] Capability ${v3} is not supported in host client mode`);
    for (const cursor of [null, 'next']) {
      const page = { items: [], nextCursor: cursor ? null : 'next' };
      invoke.mockClear().mockRejectedValueOnce(unsupportedV4).mockRejectedValueOnce(unsupportedV3).mockResolvedValueOnce(page);
      await expect(pluginMarket.reviews(target, cursor, true)).resolves.toBe(page);
      expect(invoke.mock.calls).toEqual([
        [v4, target, cursor, { textOnly: true }],
        [v3, target, cursor, true],
        ['plugin-market:reviews', target, cursor],
      ]);
    }
    const v3Page = { items: [], textCount: 0, nextCursor: null };
    invoke.mockClear().mockRejectedValueOnce(unsupportedV4).mockResolvedValueOnce(v3Page);
    await expect(pluginMarket.reviews(target, null, true)).resolves.toBe(v3Page);
    expect(invoke.mock.calls).toEqual([[v4, target, null, { textOnly: true }], [v3, target, null, true]]);
    const filtered = { items: [], textCount: 0, unrepliedCount: 0, nextCursor: null };
    invoke.mockClear().mockResolvedValueOnce(filtered);
    await expect(pluginMarket.reviews(target, null, true)).resolves.toBe(filtered);
    expect(invoke.mock.calls).toEqual([[v4, target, null, { textOnly: true }]]);
    for (const error of [new Error('[PERMISSION_DENIED] Access denied'), new Error('Host disconnected')]) {
      invoke.mockClear().mockRejectedValueOnce(error);
      await expect(pluginMarket.reviews(target, null, false)).rejects.toBe(error);
      expect(invoke.mock.calls).toEqual([[v4, target, null, { textOnly: false }]]);
    }
  });

  it('refuses the review family without touching the local service', async () => {
    const { handlers } = fakeIpcMain();
    claimProxiedChannels(ipcMain, () => {}, []);
    registerPluginMarketIpc({ hostAttached: true });

    const event = { sender: { id: 1 } };
    for (const channel of HOST_SERVED_REVIEW_CHANNELS) {
      const handler = handlers.get(channel);
      expect(handler, channel).toBeTypeOf('function');
      await expect((async () => handler!(event, { instanceId: 'instance-a' }, null))()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: `[UNSUPPORTED_CAPABILITY] ${channel} is served by the attached Host`,
      });
    }
    expect(mocks.assertTrustedAppRendererEvent).toHaveBeenCalledTimes(HOST_SERVED_REVIEW_CHANNELS.length);
    expect(mocks.service.reviewTarget).not.toHaveBeenCalled();
    expect(mocks.service.reviews).not.toHaveBeenCalled();
    expect(mocks.service.myReview).not.toHaveBeenCalled();

    const channel = 'plugin-market:cached-server-icon';
    const request = { sha256: 'a'.repeat(64), variant: 'thumb', fetch: true };
    const embeddedHandler = handlers.get(channel)!;
    expect(() => embeddedHandler(event, request)).toThrow(/served by the attached Host/);
    const invoke = vi.fn().mockResolvedValue('icon-from-host');
    const admit = vi.fn();
    registerHostIpcProxies({
      ipcMain: { handle: ipcMain.handle.bind(ipcMain), removeHandler: key => { handlers.delete(key); } },
      proxy: { invoke, captureEvent: vi.fn(), invalidate: vi.fn() },
      entries: [findHostIpcEntry(channel)!],
      admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
    });
    const renderer = { sender: new EventEmitter() };
    expect(await handlers.get(channel)!(renderer, request)).toBe('icon-from-host');
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockRejectedValueOnce(new Error('Host disconnected'));
    await expect(handlers.get(channel)!(renderer, request)).rejects.toThrow('Host disconnected');
    expect(mocks.resolveIcon).not.toHaveBeenCalled();

    expect(isPluginMarketHostAttached()).toBe(true);
    expect(await syncDefaultMarketPlugins('owner-ready')).toBe('completed');
    expect(await syncDefaultMarketPlugins('resume')).toBe('completed');
    expect(await syncDefaultMarketPlugins('periodic')).toBe('completed');
    expect(await refreshForegroundMarketPlugins()).toBe('completed');
    configurePluginIdleUpgradeGate(null);
    notifyPluginIdleGlobalBusyActivity();
    notifyPluginIdleSystemResume();
    notifyPluginIdleScreenLocked();
    notifyPluginEngineIdle('demo');
    notifyPluginIdleOwnerChanged();
    disposePluginIdleUpgradeGate();

    expect(mocks.service.snapshot).not.toHaveBeenCalled();
    expect(mocks.service.refreshCatalogForForeground).not.toHaveBeenCalled();
    expect(mocks.service.refreshCustomGitSourcesForBackground).not.toHaveBeenCalled();
    expect(mocks.service.reconcileByokBindings).not.toHaveBeenCalled();
    expect(mocks.service.hasPendingRemovalNotice).not.toHaveBeenCalled();
    expect(mocks.service.configureIdleUpgradeGate).not.toHaveBeenCalled();
    expect(mocks.service.notifyPluginEngineIdle).not.toHaveBeenCalled();

    const removeChannel = 'plugin-market:consume-removal-notice';
    expect(() => handlers.get(removeChannel)!(event)).toThrow(/served by the attached Host/);
    expect(mocks.service.consumeRemovalNotice).not.toHaveBeenCalled();
    const removeInvoke = vi.fn().mockResolvedValue({ count: 1, name: 'Removed Plugin' });
    registerHostIpcProxies({
      ipcMain: { handle: ipcMain.handle.bind(ipcMain), removeHandler: key => { handlers.delete(key); } },
      proxy: { invoke: removeInvoke, captureEvent: vi.fn(), invalidate: vi.fn() },
      entries: [findHostIpcEntry(removeChannel)!],
      admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
    });
    expect(await handlers.get(removeChannel)!(renderer)).toEqual({ count: 1, name: 'Removed Plugin' });
    expect(removeInvoke).toHaveBeenCalledTimes(1);
    expect(mocks.service.consumeRemovalNotice).not.toHaveBeenCalled();

    for (const installChannel of ['plugin-market:install', 'plugin-market:install-local-share'] as const) {
      expect(() => handlers.get(installChannel)!(event, 'demo', {})).toThrow(/served by the attached Host/);
      expect(mocks.service.install).not.toHaveBeenCalled();
      expect(mocks.installLocalPluginShare).not.toHaveBeenCalled();
      const installInvoke = vi.fn().mockResolvedValue({ ghost: { manifest: { id: 'demo' } } });
      registerHostIpcProxies({
        ipcMain: { handle: ipcMain.handle.bind(ipcMain), removeHandler: key => { handlers.delete(key); } },
        proxy: { invoke: installInvoke, captureEvent: vi.fn(), invalidate: vi.fn() },
        entries: [findHostIpcEntry(installChannel)!],
        admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
      });
      expect(await handlers.get(installChannel)!(renderer, 'demo', {})).toEqual({ ghost: { manifest: { id: 'demo' } } });
      expect(installInvoke).toHaveBeenCalledTimes(1);
      installInvoke.mockRejectedValueOnce(new Error('Host disconnected'));
      await expect(handlers.get(installChannel)!(renderer, 'demo', {})).rejects.toThrow('Host disconnected');
      expect(mocks.service.install).not.toHaveBeenCalled();
      expect(mocks.installLocalPluginShare).not.toHaveBeenCalled();
    }
  });

  it('keeps local foreground install writers refused even when claimProxiedChannels is wired from findHostIpcEntry', async () => {
    // reset-modules: registerPluginMarketIpc latches one-shot process registration and hostAttachedClient state
    vi.resetModules();
    const [{ ipcMain: freshIpcMain }, { claimProxiedChannels: freshClaim }, freshMarket] = await Promise.all([
      import('electron'),
      import('../../host-delegation.js'),
      import('../registerIpc.js'),
    ]);
    const handlers = new Map<string, Handler>();
    const target = freshIpcMain as unknown as FakeIpcMain;
    delete target.__originalHandle;
    target.handle = (channel: string, handler: Handler) => {
      if (handlers.has(channel)) throw new Error(`duplicate handler ${channel}`);
      handlers.set(channel, handler);
    };

    const marketInstallEntry = findHostIpcEntry('plugin-market:install');
    const localShareInstallEntry = findHostIpcEntry('plugin-market:install-local-share');
    expect(marketInstallEntry).toBeDefined();
    expect(localShareInstallEntry).toBeDefined();

    freshClaim(freshIpcMain, () => {}, [marketInstallEntry!.channel, localShareInstallEntry!.channel]);
    freshMarket.registerPluginMarketIpc({ hostAttached: true });

    expect(handlers.has('plugin-market:install')).toBe(false);
    expect(handlers.has('plugin-market:install-local-share')).toBe(false);
    expect(freshMarket.isPluginMarketHostAttached()).toBe(true);
    expect(mocks.service.install).not.toHaveBeenCalled();
    expect(mocks.installLocalPluginShare).not.toHaveBeenCalled();
  }, 20_000);

  it('runs local market install, local-share install, removal notice, and background sync when Host is not attached', async () => {
    // reset-modules: simulate standalone non-attached process startup before registerPluginMarketIpc latches hostAttachedClient
    vi.resetModules();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attached-market-ipc-'));
    try {
      const [
        { ipcMain: freshIpcMain },
        { configureUserDataDir },
        { claimProxiedChannels: freshClaim },
        freshMarket,
      ] = await Promise.all([
        import('electron'),
        import('../../userDataPath.js'),
        import('../../host-delegation.js'),
        import('../registerIpc.js'),
      ]);
      configureUserDataDir(tempDir);
      const handlers = new Map<string, Handler>();
      const target = freshIpcMain as unknown as FakeIpcMain;
      delete target.__originalHandle;
      target.handle = (channel: string, handler: Handler) => {
        if (handlers.has(channel)) throw new Error(`duplicate handler ${channel}`);
        handlers.set(channel, handler);
      };

      freshClaim(freshIpcMain, () => {}, []);
      freshMarket.registerPluginMarketIpc({ hostAttached: false });
      expect(freshMarket.isPluginMarketHostAttached()).toBe(false);

      const frame = {
        frameToken: 'local-market-frame-1',
        parent: null,
        detached: false,
        isDestroyed: () => false,
      };
      const sender = Object.assign(new EventEmitter(), {
        id: 7,
        mainFrame: frame,
        isDestroyed: () => false,
        send: vi.fn(),
      });
      const event = { sender, senderFrame: frame };

      const marketGhost = {
        manifest: { id: 'demo-market', name: 'Demo Market', version: '1.0.0' },
        namespace: null,
        storageDirName: 'demo-market',
      };
      mocks.service.install.mockResolvedValueOnce({ ghost: marketGhost });
      const installRes = await handlers.get('plugin-market:install')!(event, 'plugin-demo-id', {
        expectedReleaseId: 'rel-demo-1',
        allowSourceReplacement: false,
      });
      expect(installRes).toEqual({ ghost: marketGhost });
      expect(mocks.service.install).toHaveBeenCalledTimes(1);
      expect(mocks.markGhostRecommendationInstalled).toHaveBeenCalledTimes(1);

      const sharedGhost = {
        manifest: { id: 'demo-shared', name: 'Demo Shared', version: '1.0.0' },
        namespace: 'local',
        storageDirName: 'local__demo-shared',
      };
      mocks.installLocalPluginShare.mockResolvedValueOnce(sharedGhost);
      const shareRes = await handlers.get('plugin-market:install-local-share')!(event, 'S'.repeat(32), { snapshotId: 'S'.repeat(32) });
      expect(shareRes).toEqual({ ghost: sharedGhost });
      expect(mocks.installLocalPluginShare).toHaveBeenCalledTimes(1);

      mocks.service.consumeRemovalNotice.mockResolvedValueOnce({ count: 1, name: 'Removed Local' });
      const noticeRes = await handlers.get('plugin-market:consume-removal-notice')!(event);
      expect(noticeRes).toEqual({ count: 1, name: 'Removed Local' });
      expect(mocks.service.consumeRemovalNotice).toHaveBeenCalledTimes(1);

      mocks.service.snapshot.mockResolvedValueOnce({
        unavailableReason: null,
        organizationAccessError: null,
      });
      mocks.service.reconcileByokBindings.mockResolvedValueOnce(undefined);
      mocks.service.refreshCustomGitSourcesForBackground.mockResolvedValueOnce(undefined);
      mocks.service.hasPendingRemovalNotice.mockReturnValueOnce(false);
      expect(await freshMarket.syncDefaultMarketPlugins('owner-ready')).toBe('completed');
      expect(mocks.service.snapshot).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

});
