import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  type AppearanceSettings,
} from '../../shared/appearanceSettings';
import { createIpcError } from '../../shared/ipc-errors';

interface FakeWindow {
  isDestroyed: () => boolean;
  destroyed: boolean;
  zoom: number;
  webContents: {
    isDestroyed: () => boolean;
    mainFrame: { url: string; parent: null | object };
    send: ReturnType<typeof vi.fn>;
    setZoomFactor: ReturnType<typeof vi.fn>;
    getZoomFactor: () => number;
  };
}

const state = vi.hoisted(() => ({
  userData: '',
  appData: '',
  windows: [] as FakeWindow[],
  focusedWindow: null as FakeWindow | null,
  trustedReadWindow: vi.fn(() => true),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'appData' ? state.appData : state.userData),
    setPath: (name: string, value: string) => {
      if (name === 'userData') state.userData = value;
    },
    on: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => state.windows,
    getFocusedWindow: () => state.focusedWindow,
    fromWebContents: (wc: unknown) => state.windows.find((w) => w.webContents === wc) ?? null,
  },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  nativeTheme: { shouldUseDarkColors: false },
}));

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
vi.mock('../appearance-settings-reader.js', () => ({
  isTrustedAppearanceSettingsReadEvent: vi.fn(() => true),
  isTrustedAppearanceSettingsReadWindow: state.trustedReadWindow,
}));
vi.mock('../app-icon.js', () => ({ applyDockIcon: vi.fn() }));
vi.mock('../macosDesktopBlur.js', () => ({ refreshMacSidebarGeometry: vi.fn() }));

import {
  applyAttachedClientElectronPaths,
  prepareAttachedClientDataDir,
  resetAttachedClientDataForTest,
} from '../attachedClientDataCore';
import { setHostClientMode } from '../host-client-mode';
import {
  appearanceService,
  inspectAppearanceSettings,
  invalidateAppearanceStoresForHost,
  readAppearanceSettings,
  writeAppearanceSettingsPatch,
} from '../appearance-settings-store';
import {
  APPEARANCE_SETTINGS_CHANGED_CHANNEL,
  publishAppearanceFromOwner,
  publishHostAppearanceChanged,
  setAttachedAppearancePushGate,
  setAttachedWindowZoomHandler,
  updatePersistedWindowZoom,
} from '../appearance-settings-ipc';
import {
  createHostWindowZoomController,
  type AuthoritativeAppearanceState,
  type HostWindowZoomBinding,
} from '../attachedWindowZoomCore';
import {
  isTrustedAppRendererEventForLocation,
  isTrustedAppRendererWindowForLocation,
} from '../security/trustedAppRenderer';
import { markAppContentWindow } from '../windowFocusClassifier';

function makeWindow(url = 'http://localhost:5173/index.html', markAsApp = true): FakeWindow {
  const win: FakeWindow = {
    destroyed: false,
    zoom: 1,
    isDestroyed() {
      return this.destroyed;
    },
    webContents: {
      isDestroyed() {
        return win.destroyed;
      },
      mainFrame: { url, parent: null },
      send: vi.fn(),
      setZoomFactor: vi.fn((factor: number) => {
        win.zoom = factor;
      }),
      getZoomFactor: () => win.zoom,
    },
  };
  if (markAsApp) {
    markAppContentWindow(win as unknown as import('electron').BrowserWindow);
  }
  return win;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('attached window zoom Host routing, serialization, authority, and late-push guards', () => {
  let tmpRoot = '';
  let businessDir = '';
  let settingsFile = '';

  function stubHostInvokeWrite(patch: Record<string, unknown>): AppearanceSettings {
    const existing = fs.existsSync(settingsFile)
      ? (JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, unknown>)
      : {};
    const merged: Record<string, unknown> = { ...existing };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    const normalized = normalizeAppearanceSettings(merged);
    if (!appearanceService.hasThemeDefaults()) {
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined && value !== null) {
          const typedKey = key as keyof AppearanceSettings;
          if (JSON.stringify(normalized[typedKey]) === JSON.stringify(DEFAULT_APPEARANCE_SETTINGS[typedKey])) {
            delete merged[key];
          }
        }
      }
    }
    const tmpPath = `${settingsFile}.stub-${process.pid}.tmp`;
    if (Object.keys(merged).length === 0) {
      fs.rmSync(settingsFile, { force: true });
    } else {
      fs.writeFileSync(tmpPath, `${JSON.stringify(merged)}\n`, 'utf8');
      fs.renameSync(tmpPath, settingsFile);
    }
    invalidateAppearanceStoresForHost();
    return readAppearanceSettings();
  }

  function readAuthoritative(): AuthoritativeAppearanceState {
    invalidateAppearanceStoresForHost();
    const inspected = inspectAppearanceSettings();
    if (inspected.status !== 'ready') {
      return { status: 'unreadable' };
    }
    return {
      status: 'ready',
      disk: inspected.value,
      diskCustomizedKeys: inspected.customizedKeys,
      diskRevision: inspected.revision,
      hasThemeDefaults: appearanceService.hasThemeDefaults(),
      composed: readAppearanceSettings(),
    };
  }

  function enterAttachedMode(): void {
    const layout = prepareAttachedClientDataDir({
      appDataDir: state.appData,
      profileDir: businessDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    });
    expect(layout).not.toBeNull();
    applyAttachedClientElectronPaths(
      {
        setPath: (k, v) => {
          if (k === 'userData') state.userData = v;
        },
      },
      layout!,
    );
    setHostClientMode(true);
  }

  beforeEach(() => {
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'attached-zoom-')));
    state.appData = path.join(tmpRoot, 'AppData');
    businessDir = path.join(tmpRoot, 'BusinessProfile');
    settingsFile = path.join(businessDir, 'appearance-settings.json');
    fs.mkdirSync(state.appData, { recursive: true, mode: 0o700 });
    fs.mkdirSync(businessDir, { recursive: true, mode: 0o700 });
    state.userData = businessDir;
    state.windows.length = 0;
    state.focusedWindow = null;
    state.trustedReadWindow.mockReset().mockReturnValue(true);
    setAttachedWindowZoomHandler(null);
    setAttachedAppearancePushGate(null);
    resetAttachedClientDataForTest();
    setHostClientMode(false);
    appearanceService.setClientThemeProjection(undefined);
  });

  afterEach(() => {
    setAttachedWindowZoomHandler(null);
    setAttachedAppearancePushGate(null);
    setHostClientMode(false);
    resetAttachedClientDataForTest();
    appearanceService.setClientThemeProjection(undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('fails closed in attached mode without a Host zoom delegate and keeps local store writes blocked', async () => {
    enterAttachedMode();
    const win = makeWindow();
    state.windows.push(win);
    state.focusedWindow = win;

    await expect(updatePersistedWindowZoom(0.1)).rejects.toThrow('Host window zoom delegate is unavailable');
    await expect(writeAppearanceSettingsPatch({ windowZoom: 1.2 })).rejects.toThrow('Host owns appearance settings');
    expect(fs.existsSync(settingsFile)).toBe(false);
    expect(win.webContents.setZoomFactor).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it('preserves legacy non-attached local persistence, clamping, reset, and app-window broadcast', async () => {
    const win = makeWindow();
    state.windows.push(win);
    state.focusedWindow = win;

    const up = await updatePersistedWindowZoom(0.1);
    expect(up.windowZoom).toBe(1.1);
    expect(win.zoom).toBe(1.1);
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      APPEARANCE_SETTINGS_CHANGED_CHANNEL,
      expect.objectContaining({ windowZoom: 1.1 }),
    );

    const maxed = await updatePersistedWindowZoom(5);
    expect(maxed.windowZoom).toBe(3);

    const mined = await updatePersistedWindowZoom(-10);
    expect(mined.windowZoom).toBe(0.5);

    const reset = await updatePersistedWindowZoom(null);
    expect(reset.windowZoom).toBe(1);
    expect(readAppearanceSettings().windowZoom).toBe(1);
  });

  it('serializes rapid concurrent attached zoom deltas without dropping steps or mutating locally', async () => {
    enterAttachedMode();
    const win = makeWindow();
    state.windows.push(win);
    const controller = createHostWindowZoomController();
    const binding: HostWindowZoomBinding = { connectionId: '1:inst-a', ownerKey: 'u1:1' };
    const gates: Array<ReturnType<typeof deferred<AppearanceSettings>>> = [];
    const patchesSent: Array<{ windowZoom: number }> = [];

    setAttachedWindowZoomHandler((delta, options) =>
      controller.update(
        delta,
        {
          checkAuthority: () => {},
          readBinding: () => binding,
          readAuthoritative,
          invoke: async (patch) => {
            patchesSent.push(patch);
            const written = stubHostInvokeWrite(patch);
            const gate = deferred<AppearanceSettings>();
            gates.push(gate);
            await gate.promise;
            return written;
          },
          publish: (settings) => {
            invalidateAppearanceStoresForHost();
            publishAppearanceFromOwner(settings);
          },
        },
        options,
      ),
    );

    const p1 = updatePersistedWindowZoom(0.1);
    const p2 = updatePersistedWindowZoom(0.1);
    const p3 = updatePersistedWindowZoom(0.1);
    const p4 = updatePersistedWindowZoom(null);

    while (gates.length < 1) await Promise.resolve();
    expect(patchesSent).toEqual([{ windowZoom: 1.1 }]);
    gates[0].resolve(readAppearanceSettings());
    await p1;

    while (gates.length < 2) await Promise.resolve();
    expect(patchesSent).toEqual([{ windowZoom: 1.1 }, { windowZoom: 1.2 }]);
    gates[1].resolve(readAppearanceSettings());
    await p2;

    while (gates.length < 3) await Promise.resolve();
    expect(patchesSent).toEqual([{ windowZoom: 1.1 }, { windowZoom: 1.2 }, { windowZoom: 1.3 }]);
    gates[2].resolve(readAppearanceSettings());
    await p3;

    while (gates.length < 4) await Promise.resolve();
    expect(patchesSent).toEqual([
      { windowZoom: 1.1 },
      { windowZoom: 1.2 },
      { windowZoom: 1.3 },
      { windowZoom: 1 },
    ]);
    gates[3].resolve(readAppearanceSettings());
    const finalRes = await p4;

    expect(finalRes.windowZoom).toBe(1);
    expect(win.zoom).toBe(1);
    await expect(writeAppearanceSettingsPatch({ windowZoom: 1.5 })).rejects.toThrow('Host owns appearance settings');
  });

  it('rejects invalid deltas, unreadable settings, untrusted callers, authority loss, window destroy, Host hold, and true in-flight reset without blocking a new generation', async () => {
    enterAttachedMode();
    const win = makeWindow();
    state.windows.push(win);
    const controller = createHostWindowZoomController();
    let activeBinding: HostWindowZoomBinding | null = { connectionId: '1:inst-a', ownerKey: 'u1:1' };
    let authorityOk = true;
    const published: AppearanceSettings[] = [];
    let invokeCount = 0;

    const makePorts = (invokeFn: (patch: { windowZoom: number }) => Promise<unknown>) => ({
      checkAuthority: () => {
        if (!authorityOk || !activeBinding) throw createIpcError('PRECONDITION_FAILED', 'Appearance authority unavailable');
      },
      readBinding: () => activeBinding,
      readAuthoritative,
      invoke: invokeFn,
      publish: (settings: AppearanceSettings) => {
        published.push(settings);
        publishAppearanceFromOwner(settings);
      },
    });

    setAttachedWindowZoomHandler((delta, options) =>
      controller.update(delta, makePorts(async (patch) => {
        invokeCount += 1;
        return stubHostInvokeWrite(patch);
      }), options),
    );

    await expect(updatePersistedWindowZoom(Number.NaN)).rejects.toThrow('finite number or null');
    await expect(updatePersistedWindowZoom(Number.POSITIVE_INFINITY)).rejects.toThrow('finite number or null');
    expect(invokeCount).toBe(0);

    fs.writeFileSync(settingsFile, '{corrupt-json', 'utf8');
    await expect(updatePersistedWindowZoom(0.1)).rejects.toThrow('Unable to read appearance settings');
    expect(invokeCount).toBe(0);
    expect(published).toHaveLength(0);
    expect(
      controller.deliverHostPush(
        { ...DEFAULT_APPEARANCE_SETTINGS, windowZoom: 1.2 },
        { canDeliver: () => true, readBinding: () => activeBinding, readAuthoritative },
        (s) => published.push(s),
      ),
    ).toBe(false);
    fs.rmSync(settingsFile, { force: true });

    await expect(
      updatePersistedWindowZoom(0.1, {
        checkCaller: () => {
          throw createIpcError('PERMISSION_DENIED', 'Untrusted zoom caller');
        },
      }),
    ).rejects.toThrow('Untrusted zoom caller');
    expect(invokeCount).toBe(0);

    const started = deferred<void>();
    const holdReply = deferred<AppearanceSettings>();
    const lostReq = controller.update(
      0.2,
      makePorts(async (patch) => {
        invokeCount += 1;
        const written = stubHostInvokeWrite(patch);
        started.resolve();
        await holdReply.promise;
        return written;
      }),
      {
        checkDelivery: () => {
          if (win.isDestroyed()) throw createIpcError('PRECONDITION_FAILED', 'Zoom window unavailable');
        },
      },
    );
    await started.promise;
    expect(invokeCount).toBe(1);
    win.destroyed = true;
    holdReply.resolve(readAppearanceSettings());
    await expect(lostReq).rejects.toThrow('Zoom window unavailable');
    expect(published).toHaveLength(0);
    win.destroyed = false;

    const inflightStarted = deferred<void>();
    const inflightHang = deferred<AppearanceSettings>();
    const oldReq = controller.update(
      0.1,
      makePorts(async (patch) => {
        invokeCount += 1;
        const written = stubHostInvokeWrite(patch);
        inflightStarted.resolve();
        await inflightHang.promise;
        return written;
      }),
    );
    await inflightStarted.promise;
    expect(invokeCount).toBe(2);

    controller.reset();
    activeBinding = { connectionId: '2:inst-b', ownerKey: 'u2:2' };

    const newGenResult = await controller.update(
      0.2,
      makePorts(async (patch) => {
        invokeCount += 1;
        return stubHostInvokeWrite(patch);
      }),
    );
    expect(newGenResult.windowZoom).toBe(1.5);
    expect(published.at(-1)?.windowZoom).toBe(1.5);

    inflightHang.resolve({ ...DEFAULT_APPEARANCE_SETTINGS, windowZoom: 1.3 });
    await expect(oldReq).rejects.toThrow('Appearance lifecycle changed');
    expect(published.at(-1)?.windowZoom).toBe(1.5);

    authorityOk = false;
    await expect(updatePersistedWindowZoom(0.1)).rejects.toThrow('Appearance authority unavailable');
    authorityOk = true;

    const pushWhileHeld = stubHostInvokeWrite({ windowZoom: 1.7 });
    const holdGate = deferred<void>();
    const holdReq = controller.update(
      0.1,
      makePorts(async () => {
        await holdGate.promise;
        throw createIpcError('PRECONDITION_FAILED', 'HOST_PROFILE_IN_USE_BY_DESKTOP');
      }),
    );
    const queuedDuringHold = controller.deliverHostPush(
      pushWhileHeld,
      { canDeliver: () => true, readBinding: () => activeBinding, readAuthoritative },
      (s) => published.push(s),
    );
    expect(queuedDuringHold).toBe(false);
    holdGate.resolve();
    await expect(holdReq).rejects.toThrow('HOST_PROFILE_IN_USE_BY_DESKTOP');
    expect(published.at(-1)?.windowZoom).toBe(1.7);
  });

  it('blocks 1x/2x/5x late stale repeats, honors genuine revert-to-same-value, reconciles external writes without own echo (pre-tail and post-invoke), handles non-zoom updates/resets, and isolates old connections', async () => {
    enterAttachedMode();
    const win = makeWindow();
    state.windows.push(win);
    const controller = createHostWindowZoomController();
    let activeBinding: HostWindowZoomBinding | null = { connectionId: '1:inst-a', ownerKey: 'u1:1' };
    const delivered: AppearanceSettings[] = [];

    const guardFor = (sourceBinding?: HostWindowZoomBinding | null) => ({
      canDeliver: () => activeBinding !== null,
      readBinding: () => activeBinding,
      readAuthoritative,
      ...(sourceBinding !== undefined ? { sourceBinding } : {}),
    });

    setAttachedAppearancePushGate((rawValue, deliver) => {
      controller.deliverHostPush(rawValue, guardFor(), (settings) => {
        delivered.push(settings);
        deliver(settings);
      });
    });

    stubHostInvokeWrite({ windowZoom: 1.1 });
    const stale11 = readAppearanceSettings();
    stubHostInvokeWrite({ windowZoom: 1.2 });
    const current12 = readAppearanceSettings();
    publishHostAppearanceChanged(current12);
    expect(delivered.at(-1)?.windowZoom).toBe(1.2);

    const beforeLateCount = delivered.length;
    for (let i = 0; i < 5; i += 1) {
      publishHostAppearanceChanged(stale11);
    }
    expect(delivered.length).toBe(beforeLateCount);
    expect(win.zoom).toBe(1.2);

    const reverted11 = stubHostInvokeWrite({ windowZoom: 1.1 });
    publishHostAppearanceChanged(reverted11);
    expect(delivered.length).toBe(beforeLateCount + 1);
    expect(delivered.at(-1)?.windowZoom).toBe(1.1);
    expect(win.zoom).toBe(1.1);

    const invokeStarted = deferred<void>();
    const releaseReply = deferred<void>();
    const zoomPromise = controller.update(0.1, {
      checkAuthority: () => {},
      readBinding: () => activeBinding,
      readAuthoritative,
      invoke: async (patch) => {
        const reply = stubHostInvokeWrite(patch);
        invokeStarted.resolve();
        await releaseReply.promise;
        return reply;
      },
      publish: (settings) => {
        delivered.push(settings);
        publishAppearanceFromOwner(settings);
      },
    });
    await invokeStarted.promise;
    const external14 = stubHostInvokeWrite({ windowZoom: 1.4 });
    publishHostAppearanceChanged(external14);
    releaseReply.resolve();
    const reconciled = await zoomPromise;
    expect(reconciled.windowZoom).toBe(1.4);
    expect(delivered.at(-1)?.windowZoom).toBe(1.4);
    expect(win.zoom).toBe(1.4);

    const preTailRelease = deferred<void>();
    const preTailReq = controller.update(0.1, {
      checkAuthority: () => {},
      readBinding: () => activeBinding,
      readAuthoritative,
      invoke: async (patch) => {
        const reply = stubHostInvokeWrite(patch);
        await preTailRelease.promise;
        return reply;
      },
      publish: (settings) => {
        delivered.push(settings);
        publishAppearanceFromOwner(settings);
      },
    });
    const externalPreTail18 = stubHostInvokeWrite({ windowZoom: 1.8 });
    const pushedPreTail = controller.deliverHostPush(externalPreTail18, guardFor(), (s) => delivered.push(s));
    expect(pushedPreTail).toBe(false);
    preTailRelease.resolve();
    const preTailRes = await preTailReq;
    expect(preTailRes.windowZoom).toBe(1.9);

    const nonZoomUpdated = stubHostInvokeWrite({ uiSize: 18, wallpaperId: 'dune-dawn' });
    publishHostAppearanceChanged(nonZoomUpdated);
    expect(delivered.at(-1)?.uiSize).toBe(18);
    expect(delivered.at(-1)?.wallpaperId).toBe('dune-dawn');

    const staleUi18 = delivered.at(-1)!;
    const nonZoomReset = stubHostInvokeWrite({ uiSize: null, wallpaperId: 'none' });
    publishHostAppearanceChanged(nonZoomReset);
    expect(delivered.at(-1)?.uiSize).toBe(DEFAULT_APPEARANCE_SETTINGS.uiSize);
    expect(delivered.at(-1)?.wallpaperId).toBe('none');

    const countAfterReset = delivered.length;
    publishHostAppearanceChanged(staleUi18);
    expect(delivered.length).toBe(countAfterReset);

    appearanceService.setClientThemeProjection(
      { familyId: 'demo-local', mode: 'light' },
      { uiSize: 17, windowZoom: 1 },
    );
    const themeDiskZoom = stubHostInvokeWrite({ windowZoom: 1.5 });
    expect(
      controller.deliverHostPush(
        { ...themeDiskZoom, customizedKeys: ['windowZoom', 'uiSize'] },
        guardFor(),
        (s) => delivered.push(s),
      ),
    ).toBe(false);
    expect(
      controller.deliverHostPush(
        { ...themeDiskZoom, customizedKeys: ['windowZoom'] },
        guardFor(),
        (s) => delivered.push(s),
      ),
    ).toBe(true);
    appearanceService.setClientThemeProjection(undefined);

    const oldBinding = activeBinding;
    activeBinding = { connectionId: '2:inst-b', ownerKey: 'u1:1' };
    expect(
      controller.deliverHostPush(
        readAppearanceSettings(),
        guardFor(oldBinding),
        (s) => delivered.push(s),
      ),
    ).toBe(false);

    activeBinding = null;
    expect(
      controller.deliverHostPush(
        readAppearanceSettings(),
        guardFor(),
        (s) => delivered.push(s),
      ),
    ).toBe(false);
  });

  it('enforces main-process trusted app renderer window and sender checks via real production security guards', () => {
    const location = {
      devServerUrl: 'http://localhost:5173',
      packagedRendererFile: '/app/renderer/index.html',
    };
    const appWin = makeWindow('http://localhost:5173/index.html', true);
    const nonAppWin = makeWindow('http://localhost:5173/index.html', false);
    const foreignWin = makeWindow('https://untrusted.example/index.html', true);
    state.windows.push(appWin, nonAppWin, foreignWin);

    expect(
      isTrustedAppRendererWindowForLocation(
        appWin as unknown as import('electron').BrowserWindow,
        location,
      ),
    ).toBe(true);
    expect(
      isTrustedAppRendererWindowForLocation(
        nonAppWin as unknown as import('electron').BrowserWindow,
        location,
      ),
    ).toBe(false);
    expect(
      isTrustedAppRendererWindowForLocation(
        foreignWin as unknown as import('electron').BrowserWindow,
        location,
      ),
    ).toBe(false);

    const trustedEvent = {
      sender: appWin.webContents,
      senderFrame: appWin.webContents.mainFrame,
    } as unknown as import('electron').IpcMainInvokeEvent;
    const subframeEvent = {
      sender: appWin.webContents,
      senderFrame: { url: 'http://localhost:5173/sub', parent: appWin.webContents.mainFrame },
    } as unknown as import('electron').IpcMainInvokeEvent;
    const nonAppEvent = {
      sender: nonAppWin.webContents,
      senderFrame: nonAppWin.webContents.mainFrame,
    } as unknown as import('electron').IpcMainInvokeEvent;

    expect(isTrustedAppRendererEventForLocation(trustedEvent, location)).toBe(true);
    expect(isTrustedAppRendererEventForLocation(subframeEvent, location)).toBe(false);
    expect(isTrustedAppRendererEventForLocation(nonAppEvent, location)).toBe(false);

    appWin.destroyed = true;
    expect(isTrustedAppRendererEventForLocation(trustedEvent, location)).toBe(false);
    expect(
      isTrustedAppRendererWindowForLocation(
        appWin as unknown as import('electron').BrowserWindow,
        location,
      ),
    ).toBe(false);
  });
});
