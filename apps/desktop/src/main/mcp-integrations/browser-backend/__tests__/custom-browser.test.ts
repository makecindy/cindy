import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserControlCallOptions, BrowserControlRequest, BrowserRuntimeConfig } from '@cindy/browser-control-runtime';
import type { ManagedBrowserIdentity } from '../../../ai-virtual-display/index.js';
import { createBrowserBackendSettingsStore } from '../../../browser-backend-settings-store.js';
import { createUserRecipeLoader } from '../../../browser-recipes/loader.js';
import { createUserRecipeWriter } from '../../../browser-recipes/writer.js';
import { setHostClientMode } from '../../../host-client-mode.js';
import { claimProxiedChannels, registerHostDelegatedIpc } from '../../../host-delegation.js';
import { assertTrustedAppRendererEvent } from '../../../security/trustedAppRenderer.js';
import { markAppContentWindow } from '../../../windowFocusClassifier.js';
import { createBrowserRuntime } from '../../browser.js';
import type * as RealProfile from '../../browser-real-profile/index.js';
import * as customBrowser from '../custom-browser.js';
import { createCustomBrowserStore } from '../custom-browser.js';

const dispatch = vi.hoisted(() => ({
  config: undefined as BrowserRuntimeConfig | undefined, running: false, focus: vi.fn(),
  defaultBrowser: undefined as RealProfile.InstalledChromium | undefined,
  launch: vi.fn(),
  dispose: vi.fn(),
  browserIdentity: undefined as (() => ManagedBrowserIdentity) | undefined,
  beforeStop: undefined as (() => Promise<void>) | undefined,
  beforeStart: undefined as (() => void) | undefined,
}));
vi.mock('@cindy/browser-control-runtime', async (original) => ({
  ...await original<typeof import('@cindy/browser-control-runtime')>(),
  setBrowserControlRuntimeConfig: (config: BrowserRuntimeConfig) => { dispatch.config = config; },
  createBrowserControlRuntime: (options: { config: BrowserRuntimeConfig }) => {
    dispatch.config = options.config;
    return { dispose: dispatch.dispose, call: async ({ action, profile, targetId }: BrowserControlRequest, options?: BrowserControlCallOptions) => {
      const browser = dispatch.config?.browser;
      const config = profile ? browser?.profiles?.[profile] : undefined;
      if (profile && !config) return { ok: false, action, status: 404 };
      const configuredPath = config?.executablePath ?? browser?.executablePath;
      if (action === 'start') {
        dispatch.beforeStart?.();
        options?.assertBeforeStart?.();
        dispatch.launch(profile, configuredPath, browser?.spawnWithoutShell === true);
        dispatch.running = true;
      }
      if (action === 'stop') {
        await dispatch.beforeStop?.();
        dispatch.running = false;
      }
      if (action === 'focus') dispatch.focus(profile, targetId);
      const detectedDefault = process.platform === 'linux' ? undefined : dispatch.defaultBrowser;
      const executablePath = configuredPath ?? detectedDefault?.executablePath ?? null;
      return { ok: true, action, status: 200, data: {
        running: dispatch.running,
        ...(action === 'stop' ? { stopped: true } : {}),
        ...(action === 'status' ? {
          profile, executablePath, detectedExecutablePath: executablePath,
          detectedBrowser: browser?.spawnWithoutShell ? 'custom' : executablePath ? dispatch.defaultBrowser?.kind ?? null : null,
        } : {}),
        ...(action === 'tabs' ? { tabs: [{ targetId: 'visible-tab', type: 'page', url: 'about:blank' }] } : {}),
      } };
    } };
  },
}));
vi.mock('../../browser-real-profile/index.js', async (original) => {
  const real = await original<typeof RealProfile>();
  const resolveSource = () => real.resolveSourceBrowser({
    defaultKind: 'chrome',
    installed: dispatch.defaultBrowser ? [dispatch.defaultBrowser] : [],
  });
  return {
    ...real,
    resolveSourceBrowserFromOsAsync: async () => resolveSource(),
    wrapRuntimeWithRealProfile: (inner: Parameters<typeof real.wrapRuntimeWithRealProfile>[0], deps: RealProfile.RealProfileLaunchDeps) =>
      real.wrapRuntimeWithRealProfile(inner, { ...deps, resolveSource, pickCdpPort: async (preferred) => preferred }),
  };
});
vi.mock('../proxy-auth.js', async (original) => ({
  ...await original<typeof import('../proxy-auth.js')>(),
  isManagedBrowserGone: async () => !dispatch.running,
  BrowserProxyAuthCoordinator: class { async start() {} async dispose() {} },
}));
vi.mock('../external-link-handoff.js', () => ({
  ExternalLinkHandoff: class { ensure() {} dispose() {} },
}));
vi.mock('../../../ai-virtual-display/index.js', () => ({
  aiVirtualDisplay: { getLaunchDisplayEnv: () => null },
  setManagedBrowserIdentityProvider: (provider: typeof dispatch.browserIdentity) => { dispatch.browserIdentity = provider; },
}));

let root: string;
let browserDir: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-custom-browser-')));
  browserDir = path.join(root, 'browser-runtime');
  vi.stubEnv('XDT_BROWSER_RUNTIME_DIR', browserDir);
  dispatch.running = false;
  dispatch.defaultBrowser = undefined;
  dispatch.launch.mockClear();
  dispatch.focus.mockClear();
  dispatch.dispose.mockClear();
});
afterEach(() => {
  dispatch.beforeStop = undefined;
  dispatch.beforeStart = undefined;
  setHostClientMode(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function nativeFixture(name: string): string {
  const file = path.join(root, `${name}.exe`);
  const header = Buffer.alloc(88);
  if (process.platform === 'win32') {
    header.writeUInt16LE(0x5a4d, 0);
    header.writeUInt32LE(64, 0x3c);
    header.writeUInt32LE(0x4550, 64);
    header.writeUInt16LE(2, 86);
  } else {
    header.writeUInt32BE(process.platform === 'darwin' ? 0xfeedfacf : 0x7f454c46, 0);
  }
  fs.writeFileSync(file, header, { mode: 0o700 });
  return fs.realpathSync(file);
}

function cookieDb(userDataDir: string): string {
  return path.join(userDataDir, 'Default', 'Network', 'Cookies');
}

function managedCookieDb(profile: string): string {
  return cookieDb(path.join(browserDir, 'browser', profile, 'user-data'));
}

function installDefaultBrowser(): string {
  const executablePath = nativeFixture('Default Chrome');
  const userDataDir = path.join(root, 'system-profile');
  dispatch.defaultBrowser = { kind: 'chrome', executablePath, userDataDir };
  const file = cookieDb(userDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE cookies (name TEXT); INSERT INTO cookies VALUES ('synthetic-cookie');");
  } finally {
    db.close();
  }
  return executablePath;
}

function fixture(useRealProfile = false) {
  const store = createCustomBrowserStore(root);
  const settings = createBrowserBackendSettingsStore(() => root);
  if (useRealProfile) settings.writeBrowserUseRealProfile(true);
  const loader = createUserRecipeLoader(() => root);
  const runtime = createBrowserRuntime({
    tempDir: () => root, deviceName: () => 'Test Mac', settings, customBrowserStore: store,
    recipes: { ...loader, ...createUserRecipeWriter({ userRecipesDir: loader.userRecipesDir, openPath: async () => undefined }) },
    secretIo: { readStrict: () => null, write: () => false },
    createEmbeddedBackend: () => ({
      kind: 'rsb-webview',
      async call(request) { return { ok: true, action: request.action, data: { backend: 'rsb-webview' } }; },
      async dispose() {},
    }),
  });
  let picked: string | null = null;
  const handlers = runtime.createBrowserSettingsHandlers(() => {}, async () => picked);
  return {
    runtime, store, settings, handlers,
    choose(file: string) { picked = file; return handlers.pickCustomBrowser(undefined); },
  };
}

describe('locally selected managed browser', () => {
  it('leaves Host settings authoritative and preserves the local choice across client-mode rejection', async () => {
    vi.spyOn(app, 'getPath').mockReturnValue(root);
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    const win = new BrowserWindow();
    markAppContentWindow(win);
    const senderFrame = { parent: null, url: 'http://localhost:5173/settings' };
    const event = { sender: { mainFrame: senderFrame }, senderFrame } as IpcMainInvokeEvent;
    vi.spyOn(BrowserWindow, 'fromWebContents').mockReturnValue(win);
    const first = nativeFixture('Local B');
    const second = nativeFixture('Local C');
    const dialogResult = { canceled: false, filePaths: [first] };
    const showPicker = vi.spyOn(dialog, 'showOpenDialog').mockResolvedValue(dialogResult);
    const resolvePicked = vi.spyOn(customBrowser, 'resolvePickedCustomBrowserExecutable').mockResolvedValue(first);
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const handle = vi.spyOn(ipcMain, 'handle').mockImplementation((channel, fn) => { handlers.set(channel, fn); });
    vi.spyOn(ipcMain, 'removeHandler').mockImplementation(channel => { handlers.delete(channel); });
    const { registerBrowserBackendIpc } = await import('../../browser.desktop.js');
    registerBrowserBackendIpc();
    const invoke = (action: string, ...args: unknown[]) =>
      handlers.get(`browser-backend:${action}`)!(event, ...args);
    const store = createCustomBrowserStore(root);
    await expect(invoke('pick-custom-browser', first)).rejects.toThrow('INVALID_ARGUMENT');
    await expect(invoke('reset-custom-browser', first)).rejects.toThrow('INVALID_ARGUMENT');
    expect(showPicker).not.toHaveBeenCalled();
    await expect(invoke('pick-custom-browser')).resolves.toMatchObject({ state: { customBrowser: { executablePath: first } } });
    const saved = store.read();
    const identity = dispatch.browserIdentity!();
    expect(identity.managedUserDataDir).toContain('Cindy-custom-');

    const picker = Promise.withResolvers<void>();
    resolvePicked.mockResolvedValueOnce(second);
    showPicker.mockImplementationOnce(async () => { await picker.promise; return dialogResult; });
    const inFlightPick = invoke('pick-custom-browser');
    const stopped = Promise.withResolvers<void>();
    const enteredStop = Promise.withResolvers<void>();
    dispatch.beforeStop = () => { enteredStop.resolve(); return stopped.promise; };
    const inFlightReset = invoke('reset-custom-browser');
    await enteredStop.promise;
    setHostClientMode(true);
    const hostState = { active: 'external', systemDefault: 'external', isOverride: false, useRealProfile: true };
    const request = vi.fn(async () => hostState);
    registerHostDelegatedIpc({ client: { request }, ipcMain, assertTrusted: assertTrustedAppRendererEvent });
    claimProxiedChannels(ipcMain, () => {});
    try {
      picker.resolve();
      stopped.resolve();
      const inFlight = await Promise.allSettled([inFlightPick, inFlightReset]);
      await expect(invoke('get-state')).resolves.toEqual(hostState);
      expect(inFlight).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('PERMISSION_DENIED') }) },
        { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('PERMISSION_DENIED') }) },
      ]);
      await expect(invoke('pick-custom-browser')).rejects.toThrow('PERMISSION_DENIED');
      await expect(invoke('reset-custom-browser')).rejects.toThrow('PERMISSION_DENIED');
      expect(showPicker).toHaveBeenCalledTimes(2);
      expect(request.mock.calls).toEqual([['/api/browser-backend/get-state', {}]]);
      expect(store.read()).toEqual(saved);
      expect(dispatch.browserIdentity!()).toEqual(identity);
    } finally {
      Object.assign(ipcMain, { handle });
      delete (ipcMain as typeof ipcMain & { __originalHandle?: unknown }).__originalHandle;
    }
  });

  it('isolates selected browsers and only copies system cookies after resetting to the detected default', async () => {
    const defaultExecutable = installDefaultBrowser();
    const { runtime, store, handlers, choose } = fixture(true);
    const first = nativeFixture('Chromium 1');
    const second = nativeFixture('Chromium 2');
    await expect(choose(first)).resolves.toMatchObject({ state: { active: 'external', useRealProfile: false, customBrowser: { executablePath: first } } });
    const deps = runtime.getBrowserMcpDeps();
    const control = deps.getRuntime();
    const profileA = deps.resolveProfile(undefined)!;
    expect(profileA).toMatch(/^Cindy-custom-[a-f0-9]{32}$/);
    expect(createCustomBrowserStore(root).read()).toEqual(store.read());
    expect(await runtime.getBrowserAvailability()).toEqual({ detected: true, browserKind: 'custom', executablePath: first });
    await expect(handlers.setUseRealProfile(undefined, { enabled: true })).rejects.toThrow(/PERMISSION_DENIED/);
    let canStart = true;
    const refused = new Error('profile hold applied');
    dispatch.beforeStart = () => { canStart = false; };
    await expect(runtime.openBrowserForLogin({
      assertBeforeStart() {
        if (!canStart) throw refused;
      },
    })).rejects.toBe(refused);
    expect(dispatch.running).toBe(false);
    expect(dispatch.launch).not.toHaveBeenCalled();
    dispatch.beforeStart = undefined;
    await runtime.openBrowserForLogin();
    expect(dispatch.focus).toHaveBeenCalledWith(profileA, 'visible-tab');
    expect(await control.call({ action: 'status' })).toMatchObject({ data: { profile: profileA, running: true, backend: 'external' } });
    expect(await control.call({ action: 'start', proxyServer: 'http://proxy.example.test:8080' }))
      .toMatchObject({ ok: true, data: { proxy: { mode: 'proxied' } } });
    expect(await control.call({ action: 'status' })).toMatchObject({ data: { profile: profileA, executablePath: first } });
    expect(dispatch.launch.mock.calls).toEqual([[profileA, first, true], [profileA, first, true]]);

    await choose(second);
    const profileB = deps.resolveProfile(undefined)!;
    expect(profileB).toMatch(/^Cindy-custom-[a-f0-9]{32}$/);
    expect(profileB).not.toBe(profileA);
    expect(runtime.getManagedBrowserIdentity()).toMatchObject({
      managedUserDataDir: path.join(browserDir, 'browser', profileB, 'user-data'),
      useRealProfile: false,
    });
    expect(await control.call({ action: 'status' })).toMatchObject({ data: { profile: profileB, running: false, executablePath: second } });
    expect(await control.call({ action: 'tabs', profile: profileA })).toMatchObject({ ok: false });
    await runtime.openBrowserForLogin();
    expect(dispatch.launch).toHaveBeenLastCalledWith(profileB, second, true);
    for (const profile of [profileA, profileB, 'Cindy-real']) {
      expect(fs.existsSync(managedCookieDb(profile))).toBe(false);
    }
    await handlers.setKind(undefined, { kind: 'rsb-webview' });
    expect(await control.call({ action: 'status' })).toMatchObject({ data: { backend: 'rsb-webview' } });
    await expect(handlers.resetCustomBrowser(undefined)).rejects.toMatchObject({ code: 'STOP_FAILED' });
    expect(handlers.getState(undefined)).toMatchObject({
      active: 'rsb-webview', customBrowser: { executablePath: second }, useRealProfile: false,
    });
    expect(dispatch.running).toBe(false);
    await handlers.setKind(undefined, { kind: 'external' });
    expect(await handlers.resetCustomBrowser(undefined)).toMatchObject({ active: 'external', useRealProfile: true });
    expect(store.read()).toBeNull();
    expect(handlers.getState(undefined).customBrowser).toBeUndefined();
    expect(await runtime.getBrowserAvailability()).toEqual({
      detected: true, browserKind: 'chrome', executablePath: defaultExecutable,
    });
    await runtime.openBrowserForLogin();
    expect(dispatch.launch).toHaveBeenLastCalledWith('Cindy-real', defaultExecutable, false);
    const db = new DatabaseSync(managedCookieDb('Cindy-real'), { readOnly: true });
    try {
      expect(db.prepare('SELECT name FROM cookies').all()).toEqual([{ name: 'synthetic-cookie' }]);
    } finally {
      db.close();
    }
    expect(fs.existsSync(managedCookieDb(profileA))).toBe(false);
    expect(fs.existsSync(managedCookieDb(profileB))).toBe(false);
  });

  it('releases custom browser sessions on a backend switch without reopening admission during shutdown', async () => {
    const { runtime, handlers, choose } = fixture();
    const executable = nativeFixture('Selected');
    await choose(executable);
    const profile = runtime.getBrowserMcpDeps().resolveProfile(undefined);
    await runtime.openBrowserForLogin();
    dispatch.dispose.mockClear();
    await handlers.setKind(undefined, { kind: 'rsb-webview' });
    expect(dispatch.running).toBe(false);
    expect(dispatch.dispose).toHaveBeenCalled();
    await handlers.setKind(undefined, { kind: 'external' });
    await runtime.openBrowserForLogin();
    expect(dispatch.launch.mock.calls).toEqual([[profile, executable, true], [profile, executable, true]]);

    const enteredStop = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    dispatch.beforeStop = () => { enteredStop.resolve(); return releaseStop.promise; };
    const switching = handlers.setKind(undefined, { kind: 'rsb-webview' });
    await enteredStop.promise;
    const shutdown = runtime.disposeBrowserRuntime();
    const pendingLogin = expect(runtime.openBrowserForLogin()).rejects.toMatchObject({ code: 'BROWSER_STATUS_UNAVAILABLE' });
    releaseStop.resolve();
    await Promise.all([switching, shutdown, pendingLogin]);
    expect(dispatch.running).toBe(false);
    expect(dispatch.launch).toHaveBeenCalledTimes(2);
  });

  it('fails closed for an invalid selection and reports no browser after explicit reset when detection is empty', async () => {
    const { runtime, handlers, choose } = fixture(true);
    const executablePath = nativeFixture('Selected');
    await choose(executablePath);
    const script = path.join(root, 'not-a-browser.exe');
    fs.writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await expect(choose(script)).rejects.toThrow(/CUSTOM_BROWSER_INVALID/);
    expect(handlers.getState(undefined).customBrowser).toEqual({ executablePath });
    fs.unlinkSync(executablePath);
    expect(await runtime.getBrowserAvailability()).toMatchObject({ detected: false });
    const result = await runtime.getBrowserMcpDeps().getRuntime().call({ action: 'tabs' });
    expect(result).toMatchObject({ ok: false, data: { reason: 'CUSTOM_BROWSER_INVALID' } });
    await expect(runtime.openBrowserForLogin()).rejects.toMatchObject({ code: 'CUSTOM_BROWSER_INVALID' });
    expect((await handlers.resetCustomBrowser(undefined)).customBrowser).toBeUndefined();
    expect(await runtime.getBrowserAvailability()).toEqual({ detected: false, browserKind: null, executablePath: null });
    await expect(runtime.openBrowserForLogin()).rejects.toMatchObject({ code: 'NO_CHROMIUM' });
    expect(dispatch.launch).not.toHaveBeenCalled();
  });

  it('does not treat an unreadable selection file as permission to launch a different browser', async () => {
    const file = path.join(root, 'browser-custom-selection.json');
    fs.writeFileSync(file, '{');
    const { runtime, handlers } = fixture();
    expect(handlers.getState(undefined).customBrowser).toEqual({ executablePath: null });
    await expect(runtime.openBrowserForLogin()).rejects.toMatchObject({ code: 'CUSTOM_BROWSER_INVALID' });
    expect((await handlers.resetCustomBrowser(undefined)).customBrowser).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('rejects a custom profile directory redirected to the default managed profile', async () => {
    const { runtime, choose } = fixture();
    await choose(nativeFixture('Selected'));
    const profile = runtime.getBrowserMcpDeps().resolveProfile(undefined)!;
    const defaultDir = path.join(browserDir, 'browser', 'Cindy');
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.symlinkSync(defaultDir, path.join(browserDir, 'browser', profile), 'junction');
    await expect(runtime.openBrowserForLogin()).rejects.toMatchObject({ code: 'CUSTOM_BROWSER_INVALID' });
  });
});
