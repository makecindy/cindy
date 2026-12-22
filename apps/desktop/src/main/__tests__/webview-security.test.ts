import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { app, session } from 'electron';
import type { BrowserWindow, Session, WebContents } from 'electron';
import { RSB_NOOPENER_HINT_CHANNEL } from '../../shared/rsbNativePopup';
import {
  GUEST_SCROLL_LIFECYCLE_CHANNEL,
  RSB_POPUP_SWIPE_ENABLE_CHANNEL,
} from '../../shared/navigationGestures';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nativeSurfaceMocks = vi.hoisted(() => ({
  create: vi.fn(() => 'surface-oauth'),
  attribute: vi.fn(),
}));

vi.mock('../nativeTrackpad', () => ({ installNativeTrackpad: vi.fn() }));

vi.mock('../rsb-browser-bridge/native-popup-surfaces', () => ({
  createRsbNativePopupSurface: nativeSurfaceMocks.create,
  attributeRsbNativePopupSurface: nativeSurfaceMocks.attribute,
}));

import {
  BROWSER_PARTITION,
  LOGIN_CAPTCHA_CANCEL_HASH,
  LOGIN_CAPTCHA_PARTITION,
} from '../../shared/webviewPartition';
import {
  applyGhostWebviewHardening,
  authorizeGhostWebviewAttach,
  extractGhostPanelSlotAttachMeta,
} from '../cindy-brain/pluginSurfacePolicy.js';
import { getEffectiveAppShortcuts } from '../../shared/appShortcuts';
import { CURRENT_APP_ID } from '../../shared/brandRegion';
import { GhostPanelGuestRegistry } from '../cindy-brain/ghostPanelSlotCore.js';
import * as pluginRuntime from '../cindy-brain/index.js';
import * as remoteSettings from '../cindy-brain/remotePluginSettingsController.js';
import * as appSessionState from '../appSessionState';
import * as appShortcuts from '../app-shortcuts/index';
import { AppShortcutStore } from '../app-shortcuts/AppShortcutStore';
import { voiceInputDataStore } from '../voice-input/VoiceInputDataStore';
import { resolveGhostMediaHandoverTarget } from '../cindy-brain/ghostMediaHandoverTargetTracker';
import {
  appendGhostPanelSlotToken,
  GHOST_PANEL_SLOT_TOKEN_QUERY_PARAM,
} from '../../shared/pluginIdentity';
import {
  BLANK_POPUP_WINDOW_WEB_PREFERENCES,
  DEFERRED_POPUP_ROUTE_TIMEOUT_MS,
  POPUP_OPENER_EVENT_WAIT_TIMEOUT_MS,
  POPUP_OPENER_WAIT_TIMEOUT_MS,
  setRsbPopupHostResolver,
  setRsbPopupOpenerReportSubscriber,
  RSB_BROWSER_POPUP_CHANNEL,
  RSB_BROWSER_COMMAND_CHANNEL,
  applyLoginCaptchaWebviewHardening,
  applyBrowserSessionUserAgent,
  applyWebviewHardening,
  hardenLoginCaptchaSession,
  installGhostGuestNavigationHandlers,
  installGhostMediaHandoverSource,
  installBrowserGuestHandlers,
  installBrowserVideoReferrer,
  installDeferredPopupRouter,
  installWebviewHardener,
  installLoginCaptchaGuestHandlers,
  isAllowedLoginCaptchaUrl,
  isGuestShortcutKeyDownType,
  resolveGuestShortcutAction,
  setLoginCaptchaOriginResolver,
  setRsbPopupOpenerResolver,
} from '../webview-security';

it('removes app-specific user-agent tokens from the sidebar browser session', () => {
  const setUserAgent = vi.fn();
  applyBrowserSessionUserAgent({
    setUserAgent,
  } as unknown as Session, 'Mozilla/5.0 Chrome/134.0.0.0 Cindy/0.1.198 Electron/42.11.16');

  expect(setUserAgent).toHaveBeenCalledExactlyOnceWith('Mozilla/5.0 Chrome/134.0.0.0');
});

it('defers sidebar browser session creation until the first browser attachment', () => {
  const browserSession = {
    setUserAgent: vi.fn(),
    getPreloadScripts: vi.fn(() => []),
    registerPreloadScript: vi.fn(),
    webRequest: { onBeforeSendHeaders: vi.fn() },
  } as unknown as Session;
  const fromPartition = vi.spyOn(session, 'fromPartition').mockReturnValue(browserSession);
  const appWithUserAgent = app as unknown as { userAgentFallback: string };
  const previousUserAgent = appWithUserAgent.userAgentFallback;
  appWithUserAgent.userAgentFallback = 'Mozilla/5.0 Chrome/134.0.0.0 Cindy/0.1.198 Electron/42.11.16';

  let installedListener: ((...args: unknown[]) => void) | undefined;
  try {
    installWebviewHardener();
    installedListener = app.listeners('web-contents-created').at(-1) as ((...args: unknown[]) => void) | undefined;
    expect(fromPartition).not.toHaveBeenCalled();

    const contents = new EventEmitter();
    app.emit('web-contents-created', {}, contents as unknown as WebContents);
    expect(fromPartition).not.toHaveBeenCalled();

    contents.emit('will-attach-webview', { preventDefault: vi.fn() }, {}, { src: 'https://example.com' });
    expect(fromPartition).toHaveBeenCalledExactlyOnceWith(BROWSER_PARTITION);
    expect(browserSession.setUserAgent).toHaveBeenCalledExactlyOnceWith('Mozilla/5.0 Chrome/134.0.0.0');
  } finally {
    if (installedListener) app.removeListener('web-contents-created', installedListener);
    appWithUserAgent.userAgentFallback = previousUserAgent;
    vi.restoreAllMocks();
  }
});

it('strips the old local slot token before lookup and denies without falling through to the browser', () => {
  const resolve = vi.spyOn(pluginRuntime, 'resolveGhostWebviewAttach').mockReturnValue(null);
  const remote = vi.spyOn(remoteSettings, 'resolveRemoteSettingsAttach');
  const fromPartition = vi.spyOn(session, 'fromPartition');
  installWebviewHardener();
  const listener = app.listeners('web-contents-created').at(-1)!;
  try {
    const host = new EventEmitter();
    app.emit('web-contents-created', {}, host as unknown as WebContents);
    const event = { preventDefault: vi.fn() };
    const src = 'cindy-ghost://notes/task.html?session=one';
    const params = { partition: 'cindy-ghost-notes', src: appendGhostPanelSlotToken(src, 'slot-one') };
    const preferences = { preload: 'unchanged.js' };
    host.emit('will-attach-webview', event, preferences, params);

    expect(resolve).toHaveBeenCalledExactlyOnceWith(params.partition, src);
    expect(resolve).toHaveBeenCalledBefore(event.preventDefault);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(params.src).toBe(src);
    expect(preferences).toEqual({ preload: 'unchanged.js' });
    expect(remote).not.toHaveBeenCalled();
    expect(fromPartition).not.toHaveBeenCalled();
  } finally {
    app.removeListener('web-contents-created', listener as () => void);
    fromPartition.mockRestore();
    remote.mockRestore();
    resolve.mockRestore();
  }
});

it.each([false, true])('rechecks remote settings at did-attach after will-attach, expired=%s', expired => {
  const partition = 'remote-plugin-settings:one';
  const src = 'cindy-ghost://notes/settings.html';
  const current = vi.fn();
  const attach = vi.fn();
  const resolve = vi.spyOn(remoteSettings, 'resolveRemoteSettingsAttach').mockReturnValue({
    partition, current, attach,
  } as unknown as ReturnType<typeof remoteSettings.resolveRemoteSettingsAttach>);
  const local = vi.spyOn(pluginRuntime, 'resolveGhostWebviewAttach');
  installWebviewHardener();
  const listener = app.listeners('web-contents-created').at(-1)!;
  try {
    const host = new EventEmitter();
    app.emit('web-contents-created', {}, host as unknown as WebContents);
    const event = { preventDefault: vi.fn() };
    const preferences = { preload: 'ghostPagePreload.js', enableBlinkFeatures: 'feature' };
    host.emit('will-attach-webview', event, preferences, { partition, src });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(host, partition, src);
    expect(local).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(preferences).toMatchObject({ partition, experimentalFeatures: false, navigateOnDragDrop: false });
    expect(preferences).not.toHaveProperty('preload');
    expect(preferences).not.toHaveProperty('enableBlinkFeatures');
    expect(attach).not.toHaveBeenCalled();

    if (expired) current.mockImplementation(() => { throw new Error('Disconnected'); });
    const guest = { close: vi.fn() };
    host.emit('did-attach-webview', {}, guest);

    expect(current).toHaveBeenCalledOnce();
    if (expired) {
      expect(attach).not.toHaveBeenCalled();
      expect(guest.close).toHaveBeenCalledOnce();
    } else {
      expect(current).toHaveBeenCalledBefore(attach);
      expect(attach).toHaveBeenCalledExactlyOnceWith(guest);
      expect(guest.close).not.toHaveBeenCalled();
    }
  } finally {
    app.removeListener('web-contents-created', listener as () => void);
    local.mockRestore();
    resolve.mockRestore();
  }
});

it('keeps the registered remote settings document in its own partition without a local preload', () => {
  const partition = 'remote-plugin-settings:fixture';
  const src = 'cindy-ghost://notes/settings.html';
  const resolve = vi.spyOn(remoteSettings, 'resolveRemoteSettingsAttach').mockReturnValue({
    partition, attach: vi.fn(), current: vi.fn(),
  } as unknown as ReturnType<typeof remoteSettings.resolveRemoteSettingsAttach>);
  const fromPartition = vi.spyOn(session, 'fromPartition');
  installWebviewHardener();
  const listener = app.listeners('web-contents-created').at(-1)!;
  try {
    const contents = new EventEmitter();
    app.emit('web-contents-created', {}, contents as unknown as WebContents);
    const event = { preventDefault: vi.fn() };
    const preferences = { preload: 'ghostPagePreload.js' };
    const params = { src, partition };
    contents.emit('will-attach-webview', event, preferences, params);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledExactlyOnceWith(contents, partition, src);
    expect(params).toEqual({ src, partition });
    expect(preferences).toMatchObject({ partition, sandbox: true, contextIsolation: true });
    expect(preferences).not.toHaveProperty('preload');
    expect(fromPartition).not.toHaveBeenCalled();
  } finally {
    app.removeListener('web-contents-created', listener as () => void);
    fromPartition.mockRestore();
    resolve.mockRestore();
  }
});

it('blocks an old plugin webview during native ownership at will-attach', () => {
  const registry = new GhostPanelGuestRegistry();
  const getRegistry = vi.spyOn(pluginRuntime, 'getGhostPanelGuestRegistry').mockReturnValue(registry);
  const native = registry.reserveNativeSlot('notes', 'view:main.html', false)!;
  const resolve = vi.spyOn(pluginRuntime, 'resolveGhostWebviewAttach').mockReturnValue({
    ghost: { manifest: { id: 'notes' }, instanceKey: 'notes' },
    partition: 'cindy-ghost-owner:cloud:owner:notes',
    owner: { mode: 'cloud', dataOwnerId: 'owner' },
  } as unknown as ReturnType<typeof pluginRuntime.resolveGhostWebviewAttach>);
  installWebviewHardener();
  const listener = app.listeners('web-contents-created').at(-1)!;
  const host = new EventEmitter();
  try {
    app.emit('web-contents-created', {}, host as unknown as WebContents);
    const attach = () => {
      const event = { preventDefault: vi.fn(), defaultPrevented: false };
      host.emit('will-attach-webview', event, {}, { partition: 'cindy-ghost-notes', src: 'cindy-ghost://notes/main.html' });
      return event.preventDefault;
    };
    expect(attach()).toHaveBeenCalledOnce();
    native.release();
    expect(attach()).not.toHaveBeenCalled();
    expect(registry.reserveNativeSlot('notes', 'view:main.html', false)).toBeNull();
  } finally {
    host.emit('destroyed');
    native.release();
    app.removeListener('web-contents-created', listener as () => void);
    resolve.mockRestore();
    getRegistry.mockRestore();
  }
});

it('retains app identity on player return without replacing website embed origins', () => {
  const onBeforeSendHeaders = vi.fn();
  const browserSession = { webRequest: { onBeforeSendHeaders } } as unknown as Session;
  installBrowserVideoReferrer(browserSession);
  installBrowserVideoReferrer(browserSession);
  expect(onBeforeSendHeaders).toHaveBeenCalledTimes(1);
  const [filter, request] = onBeforeSendHeaders.mock.calls[0];
  expect(filter.urls).toEqual(['https://www.youtube.com/embed/*']);
  for (const referrer of [undefined, 'https://www.youtube.com/embed/E5wWVwe7-6E', 'https://www.youtube.com/']) {
    const callback = vi.fn();
    request({ requestHeaders: { ...(referrer ? { referer: referrer } : {}), Accept: 'text/html' } }, callback);
    expect(callback).toHaveBeenCalledWith({ requestHeaders: { Referer: `https://${CURRENT_APP_ID}/`, Accept: 'text/html' } });
  }
  const callback = vi.fn();
  request({ requestHeaders: { Referer: 'https://example.org/article' } }, callback);
  expect(callback).toHaveBeenCalledWith({ requestHeaders: { Referer: 'https://example.org/article' } });
});

describe('applyWebviewHardening', () => {
  it('locks down all webPreferences fields per Codex tY', () => {
    const webPreferences: Record<string, unknown> = {
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      contextIsolation: false,
      sandbox: false,
      webviewTag: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      plugins: true,
      devTools: false,
      disablePopups: true,
      preload: '/tmp/evil-preload.js',
    };
    const params: Record<string, string> = { src: 'https://example.com' };

    applyWebviewHardening(webPreferences, params);

    expect(webPreferences.sandbox).toBe(true);
    expect(webPreferences.devTools).toBe(true);
    expect(webPreferences.nodeIntegration).toBe(false);
    expect(webPreferences.nodeIntegrationInSubFrames).toBe(false);
    expect(webPreferences.nodeIntegrationInWorker).toBe(false);
    expect(webPreferences.contextIsolation).toBe(true);
    expect(webPreferences.webSecurity).toBe(true);
    expect(webPreferences.allowRunningInsecureContent).toBe(false);
    expect(webPreferences.webviewTag).toBe(false);
    expect(webPreferences.plugins).toBe(false);
    expect(webPreferences.disableDialogs).toBe(false);
    expect(webPreferences.disablePopups).toBe(false);
    expect('preload' in webPreferences).toBe(false);
  });

  it('overrides any renderer-set preload with the comment preload path when provided', () => {
    const webPreferences: Record<string, unknown> = {
      preload: '/tmp/evil-preload.js',
    };
    const params: Record<string, string> = { src: 'https://example.com' };

    applyWebviewHardening(webPreferences, params, {
      commentPreloadPath: '/app/.vite/build/browserCommentPreload.js',
    });

    expect(webPreferences.preload).toBe('/app/.vite/build/browserCommentPreload.js');
  });

  it('injects the comment preload even when the renderer set none', () => {
    const webPreferences: Record<string, unknown> = {};
    const params: Record<string, string> = { src: 'https://example.com' };

    applyWebviewHardening(webPreferences, params, {
      commentPreloadPath: '/app/.vite/build/browserCommentPreload.js',
    });

    expect(webPreferences.preload).toBe('/app/.vite/build/browserCommentPreload.js');
  });

  it('forces the actual guest cookie store to the browser partition', () => {
    const webPreferences: Record<string, unknown> = { partition: 'cindy-video-embed' };
    const params: Record<string, string> = {
      partition: 'persist:evil-other-session',
    };

    applyWebviewHardening(webPreferences, params);

    expect(params.partition).toBe(BROWSER_PARTITION);
    expect(webPreferences.partition).toBe(BROWSER_PARTITION);
  });

  it('fills BROWSER_PARTITION when renderer did not set partition at all', () => {
    const webPreferences: Record<string, unknown> = {};
    const params: Record<string, string> = { src: 'https://example.com' };

    applyWebviewHardening(webPreferences, params);

    expect(params.partition).toBe(BROWSER_PARTITION);
  });

  it('strips dangerous webview tag params and routes popups through host handler', () => {
    const webPreferences: Record<string, unknown> = {};
    const params: Record<string, string> = {
      src: 'https://example.com',
      disablewebsecurity: 'true',
      webpreferences: 'nodeIntegration=1,sandbox=0',
    };

    applyWebviewHardening(webPreferences, params);

    expect('disablewebsecurity' in params).toBe(false);
    expect(params.allowpopups).toBe('true');
    expect('webpreferences' in params).toBe(false);
    expect(params.src).toBe('https://example.com');
  });

  it('is idempotent — running twice yields the same locked state', () => {
    const webPreferences: Record<string, unknown> = {
      nodeIntegration: true,
      contextIsolation: false,
    };
    const params: Record<string, string> = {
      disablewebsecurity: 'true',
      partition: 'persist:evil',
    };

    applyWebviewHardening(webPreferences, params);
    applyWebviewHardening(webPreferences, params);

    expect(webPreferences.nodeIntegration).toBe(false);
    expect(webPreferences.contextIsolation).toBe(true);
    expect('disablewebsecurity' in params).toBe(false);
    expect(params.partition).toBe(BROWSER_PARTITION);
  });
});

describe('BLANK_POPUP_WINDOW_WEB_PREFERENCES(popup WebContents 安全集)', () => {
  it('覆盖仓库 BrowserWindow 安全契约的全部显式字段', () => {
    expect(BLANK_POPUP_WINDOW_WEB_PREFERENCES).toMatchObject({
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      navigateOnDragDrop: false,
      webviewTag: false,
      partition: BROWSER_PARTITION,
    });
    expect('enableBlinkFeatures' in BLANK_POPUP_WINDOW_WEB_PREFERENCES).toBe(false);
  });
});

describe('installBrowserGuestHandlers(main-owned popup)', () => {
  afterEach(() => {
    nativeSurfaceMocks.create.mockClear();
    nativeSurfaceMocks.attribute.mockClear();
    setRsbPopupOpenerResolver(null);
    setRsbPopupHostResolver(null);
  });

  function makeContents(id: number) {
    let openHandler: ((details: {
      url: string; disposition: string; features?: string; frameName?: string; postBody?: object;
    }) => unknown) | null = null;
    const contents = new EventEmitter() as EventEmitter & {
      id: number;
      isDestroyed: () => boolean;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      getType: () => string;
      ipc: EventEmitter;
      mainFrame: object;
      getOpenHandler: () => typeof openHandler;
    };
    contents.id = id;
    contents.isDestroyed = () => false;
    contents.send = vi.fn();
    contents.close = vi.fn();
    contents.setWindowOpenHandler = vi.fn((handler) => {
      openHandler = handler;
    });
    contents.getType = () => 'webview';
    contents.ipc = new EventEmitter();
    contents.mainFrame = {};
    contents.getOpenHandler = () => openHandler;
    return contents;
  }

  it.each([
    ['darwin', true],
    ['win32', false],
  ] as const)('forwards the existing terminal override instead of the palette default on %s', (platform, meta) => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-guest-shortcuts-'));
    const filePath = join(directory, 'app-shortcuts.v1.json');
    const store = new AppShortcutStore({ platform, getFilePath: () => filePath });
    const storeSpy = vi.spyOn(appShortcuts, 'getAppShortcutStore').mockReturnValue(store);
    try {
      writeFileSync(filePath, JSON.stringify({
        version: 1,
        overrides: {
          'open-terminal': { code: 'KeyK', meta, ctrl: !meta, alt: false, shift: false },
        },
      }));
      const host = makeContents(1);
      const guest = makeContents(42);
      installBrowserGuestHandlers(host as never, guest as never);
      const event = { preventDefault: vi.fn() };

      guest.emit('before-input-event', event, {
        type: 'keyDown', code: 'KeyK', meta, control: !meta, alt: false, shift: false,
      });

      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(host.send).toHaveBeenCalledExactlyOnceWith(RSB_BROWSER_COMMAND_CHANNEL, {
        command: 'app-shortcut', shortcutId: 'open-terminal',
      });
      expect(guest.send).toHaveBeenCalledExactlyOnceWith(GUEST_SCROLL_LIFECYCLE_CHANNEL, {
        type: 'interrupt',
      });
    } finally {
      storeSpy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('interrupts guest swipe navigation when before-input-event forwards Alt+ArrowLeft back shortcut', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-guest-back-shortcut-'));
    const store = new AppShortcutStore({ platform: 'darwin', getFilePath: () => join(directory, 'keys.json') });
    const storeSpy = vi.spyOn(appShortcuts, 'getAppShortcutStore').mockReturnValue(store);
    const recording = vi.spyOn(appShortcuts, 'isAppShortcutRecordingActive').mockReturnValue(false);
    try {
      const host = makeContents(1);
      const guest = makeContents(42);
      installBrowserGuestHandlers(host as never, guest as never);

      const nonShortcutEvent = { preventDefault: vi.fn() };
      guest.emit('before-input-event', nonShortcutEvent, {
        type: 'keyDown', key: 'a', code: 'KeyA', meta: false, control: false, alt: false, shift: false,
      });
      expect(nonShortcutEvent.preventDefault).not.toHaveBeenCalled();
      expect(guest.send).not.toHaveBeenCalled();

      const backEvent = { preventDefault: vi.fn() };
      guest.emit('before-input-event', backEvent, {
        type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', meta: false, control: false, alt: true, shift: false,
      });

      expect(backEvent.preventDefault).toHaveBeenCalledOnce();
      expect(host.send).toHaveBeenCalledExactlyOnceWith(RSB_BROWSER_COMMAND_CHANNEL, {
        command: 'go-back',
      });
      expect(guest.send).toHaveBeenCalledExactlyOnceWith(GUEST_SCROLL_LIFECYCLE_CHANNEL, {
        type: 'interrupt',
      });
    } finally {
      recording.mockRestore();
      storeSpy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('forwards only currently bound Buddy keys from a Windows guest outside recording', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-guest-buddy-'));
    const store = new AppShortcutStore({ platform: 'win32', getFilePath: () => join(directory, 'keys.json') });
    const storeSpy = vi.spyOn(appShortcuts, 'getAppShortcutStore').mockReturnValue(store);
    const recording = vi.spyOn(appShortcuts, 'isAppShortcutRecordingActive').mockReturnValue(false);
    try {
      const host = makeContents(1);
      const guest = makeContents(42);
      installBrowserGuestHandlers(host as never, guest as never);
      const emit = (code: string) => {
        const event = { preventDefault: vi.fn() };
        guest.emit('before-input-event', event, {
          type: 'rawKeyDown', code, meta: false, control: true, alt: true, shift: false,
        });
        return event.preventDefault.mock.calls.length;
      };
      const buddy = 'open-companion:synthetic';
      expect(store.setOverride(buddy, { code: 'KeyJ', meta: false, ctrl: true, alt: true, shift: false })).toBeNull();
      expect(emit('KeyL')).toBe(0);
      recording.mockReturnValue(true);
      expect(emit('KeyJ')).toBe(0);
      recording.mockReturnValue(false);
      expect(emit('KeyJ')).toBe(1);
      store.clearOverride(buddy);
      expect(emit('KeyJ')).toBe(0);
      expect(host.send).toHaveBeenCalledExactlyOnceWith(RSB_BROWSER_COMMAND_CHANNEL, {
        command: 'app-shortcut', shortcutId: buddy,
      });
    } finally {
      storeSpy.mockRestore();
      recording.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves a dictation key with voice input and restores the palette after clearing it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-guest-shortcuts-'));
    const store = new AppShortcutStore({
      platform: 'darwin',
      getFilePath: () => join(directory, 'app-shortcuts.v1.json'),
    });
    const storeSpy = vi.spyOn(appShortcuts, 'getAppShortcutStore').mockReturnValue(store);
    const voiceSpy = vi.spyOn(voiceInputDataStore, 'getLoadedShortcut').mockReturnValue({
      code: 'KeyK', key: 'k',
      modifiers: { meta: true, ctrl: false, alt: false, shift: false, fn: false },
    });
    try {
      const host = makeContents(1);
      const guest = makeContents(42);
      installBrowserGuestHandlers(host as never, guest as never);
      const event = { preventDefault: vi.fn() };
      const input = {
        type: 'keyDown', code: 'KeyK', meta: true, control: false, alt: false, shift: false,
      };

      guest.emit('before-input-event', event, input);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(host.send).not.toHaveBeenCalled();

      voiceSpy.mockReturnValue(null);
      guest.emit('before-input-event', event, input);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(host.send).toHaveBeenCalledExactlyOnceWith(RSB_BROWSER_COMMAND_CHANNEL, {
        command: 'app-shortcut', shortcutId: 'command-palette',
      });
    } finally {
      voiceSpy.mockRestore();
      storeSpy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['noopener', 'width=640, NOOPENER = yes', 'noreferrer=1', 'noreferrer,noopener=0', 'width=360 noopener=true'])(
    'routes %s through a fresh tab before Chromium creates a guest popup',
    (features) => {
      const host = makeContents(1);
      const guest = makeContents(42);
      installBrowserGuestHandlers(host as never, guest as never);
      setRsbPopupOpenerResolver(() => ({ tabId: 'parent', sessionId: 'session' }));
      const url = 'https://example.com/help';
      const disposition = 'foreground-tab';
      expect(guest.getOpenHandler()!({ url, disposition, features })).toEqual({ action: 'deny' });
      expect(host.send).toHaveBeenCalledExactlyOnceWith(RSB_BROWSER_POPUP_CHANNEL, {
        url, disposition, openerTabId: 'parent', openerSessionId: 'session',
      });
      expect(nativeSurfaceMocks.create).not.toHaveBeenCalled();
    },
  );

  it('uses an isolated frame hint only for the next matching browser request', () => {
    const host = makeContents(1);
    const guest = makeContents(42);
    installBrowserGuestHandlers(host as never, guest as never);
    const url = 'https://example.com/other';
    const request = { url, disposition: 'foreground-tab', frameName: '', features: '' };
    const open = guest.getOpenHandler()!;
    const report = (senderFrame = guest.mainFrame, form = false) =>
      guest.ipc.emit(RSB_NOOPENER_HINT_CHANNEL, { sender: guest, senderFrame }, url, '', form);
    report({});
    expect(open(request)).toMatchObject({ action: 'allow' });
    report();
    expect(host.send).not.toHaveBeenCalled();
    expect(open(request)).toEqual({ action: 'deny' });
    expect(open(request)).toMatchObject({ action: 'allow' });
    report();
    expect(open({ ...request, frameName: 'login' })).toMatchObject({ action: 'allow' });
    report();
    expect(open({ ...request, url: url + '?code=1' })).toMatchObject({ action: 'allow' });
    report(guest.mainFrame, true);
    expect(open({ ...request, url: url + '?code=1' })).toEqual({ action: 'deny' });
    expect(host.send).toHaveBeenLastCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: url + '?code=1', disposition: 'foreground-tab',
    });
    report();
    guest.emit('did-start-navigation', {}, 'https://other.example', false, true);
    expect(open(request)).toMatchObject({ action: 'allow' });
  });

  it('expires an unused hint without changing a later login popup to the same URL', () => {
    vi.useFakeTimers();
    try {
      const host = makeContents(1);
      const guest = makeContents(42);
      installBrowserGuestHandlers(host as never, guest as never);
      const url = 'https://example.com/signin';
      guest.ipc.emit(RSB_NOOPENER_HINT_CHANNEL, { sender: guest, senderFrame: guest.mainFrame }, url, '', false);
      vi.advanceTimersByTime(501);
      expect(guest.getOpenHandler()!({ url, disposition: 'foreground-tab', frameName: '' })).toMatchObject({
        action: 'allow',
      });
      expect(host.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves opener popups, POST bodies and the URL allowlist', () => {
    const host = makeContents(1);
    const guest = makeContents(42);
    installBrowserGuestHandlers(host as never, guest as never);
    const request = { url: 'https://example.com/oauth', disposition: 'foreground-tab', frameName: '' };
    const open = guest.getOpenHandler()!;
    for (const features of ['noopener=0', 'noopener=no', 'width=450', 'noopener,noopener=0']) {
      expect(open({ ...request, features })).toMatchObject({ action: 'allow' });
    }
    guest.ipc.emit(RSB_NOOPENER_HINT_CHANNEL, { sender: guest, senderFrame: guest.mainFrame }, request.url, '', true);
    expect(open({ ...request, postBody: {} })).toMatchObject({ action: 'allow' });
    expect(open({ ...request, url: 'file:///blocked.txt', features: 'noopener' })).toEqual({ action: 'deny' });
    expect(host.send).not.toHaveBeenCalled();
  });

  it.each([
    ['direct URL', 'https://accounts.example.com/oauth'],
    ['about:blank', 'about:blank'],
  ])('adopts Electron pre-created WebContents for %s', (_label, url) => {
    const host = makeContents(1);
    const opener = makeContents(42);
    const popup = makeContents(43);
    installBrowserGuestHandlers(host as never, opener as never);

    const response = opener.getOpenHandler()!({ url, disposition: 'foreground-tab' }) as {
      action: string;
      outlivesOpener: boolean;
      overrideBrowserWindowOptions: { webPreferences: Record<string, unknown> };
      createWindow: (options: { webContents: WebContents }) => WebContents;
    };
    expect(response.action).toBe('allow');
    expect(response.outlivesOpener).toBe(true);
    expect(response.overrideBrowserWindowOptions.webPreferences).toMatchObject({
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      partition: BROWSER_PARTITION,
      webviewTag: false,
    });

    const returned = response.createWindow({ webContents: popup as never });
    expect(returned).toBe(popup);
    popup.emit('dom-ready');
    expect(popup.send).toHaveBeenCalledWith(RSB_POPUP_SWIPE_ENABLE_CHANNEL);
    expect(opener.send).not.toHaveBeenCalledWith(RSB_POPUP_SWIPE_ENABLE_CHANNEL);
    expect(nativeSurfaceMocks.create).toHaveBeenCalledWith(host, popup);
    expect(popup.setWindowOpenHandler).toHaveBeenCalledOnce();
    const nestedResponse = popup.getOpenHandler()!({
      url: 'https://accounts.example.com/nested',
      disposition: 'foreground-tab',
    }) as { action: string; outlivesOpener: boolean };
    expect(nestedResponse.action).toBe('allow');
    expect(nestedResponse.outlivesOpener).toBe(true);
    expect(host.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url,
      disposition: 'foreground-tab',
      nativePopupSurfaceId: 'surface-oauth',
    });
    expect(popup.close).not.toHaveBeenCalled();
  });

  it('routes to a tab when Electron calls createWindow without popup WebContents', () => {
    const host = makeContents(1);
    const opener = makeContents(42);
    installBrowserGuestHandlers(host as never, opener as never);

    const response = opener.getOpenHandler()!({
      url: 'https://x.com/i/jf/onboarding/web?mode=login',
      disposition: 'foreground-tab',
    }) as {
      action: string;
      createWindow: (options: { webContents?: WebContents }) => WebContents;
    };

    expect(response.action).toBe('allow');
    expect(response.createWindow({})).toBe(opener);
    expect(opener.close).not.toHaveBeenCalled();
    expect(nativeSurfaceMocks.create).not.toHaveBeenCalled();
    expect(host.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://x.com/i/jf/onboarding/web?mode=login',
      disposition: 'foreground-tab',
    });
  });

  it('does not route about:blank when Electron omits popup WebContents', () => {
    const host = makeContents(1);
    const opener = makeContents(42);
    installBrowserGuestHandlers(host as never, opener as never);

    const response = opener.getOpenHandler()!({
      url: 'about:blank',
      disposition: 'foreground-tab',
    }) as {
      action: string;
      createWindow: (options: { webContents?: WebContents }) => WebContents;
    };

    expect(response.action).toBe('allow');
    expect(response.createWindow({})).toBe(opener);
    expect(nativeSurfaceMocks.create).not.toHaveBeenCalled();
    expect(host.send).not.toHaveBeenCalledWith(
      RSB_BROWSER_POPUP_CHANNEL,
      expect.anything(),
    );
  });
});

describe('applyGhostWebviewHardening(意识面板 webview)', () => {
  it('同一套安全锁全部生效,但保留意识专属分区、掐死 popup', () => {
    const webPreferences: Record<string, unknown> = {
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      contextIsolation: false,
      sandbox: false,
      webviewTag: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      plugins: true,
      preload: '/tmp/evil-preload.js',
    };
    const params: Record<string, string> = {
      src: 'cindy-ghost://art/panel.html',
      partition: 'cindy-ghost-owner:cloud:0123456789abcdefabcd:art',
      disablewebsecurity: 'true',
      webpreferences: 'nodeIntegration=1',
      allowpopups: 'true',
    };

    applyGhostWebviewHardening(webPreferences, params);

    expect(webPreferences.sandbox).toBe(true);
    expect(webPreferences.nodeIntegration).toBe(false);
    expect(webPreferences.nodeIntegrationInSubFrames).toBe(false);
    expect(webPreferences.nodeIntegrationInWorker).toBe(false);
    expect(webPreferences.contextIsolation).toBe(true);
    expect(webPreferences.webSecurity).toBe(true);
    expect(webPreferences.allowRunningInsecureContent).toBe(false);
    expect(webPreferences.webviewTag).toBe(false);
    expect(webPreferences.plugins).toBe(false);
    expect('preload' in webPreferences).toBe(false);
    expect(params.partition).toBe('cindy-ghost-owner:cloud:0123456789abcdefabcd:art');
    expect('allowpopups' in params).toBe(false);
    expect('disablewebsecurity' in params).toBe(false);
    expect('webpreferences' in params).toBe(false);
  });

  it('把 Renderer claim 覆盖为 Main 核准的 owner partition', () => {
    const webPreferences: Record<string, unknown> = {
      nodeIntegration: true,
      partition: 'cindy-ghost-same-ghost',
    };
    const params: Record<string, string> = {
      src: 'cindy-ghost://same-ghost/panel.html',
      partition: 'cindy-ghost-same-ghost',
      allowpopups: 'true',
    };
    const resolver = vi.fn(() => ({
      ghost: { manifest: { id: 'same-ghost' } },
      partition: 'cindy-ghost-owner:cloud:opaque-owner-a:same-ghost',
      owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
    })) as never;

    expect(authorizeGhostWebviewAttach(webPreferences, params, resolver)).toEqual({
      id: 'same-ghost',
      instanceId: 'same-ghost',
      owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
      isCurrent: expect.any(Function),
    });
    expect(resolver).toHaveBeenCalledWith(
      'cindy-ghost-same-ghost',
      'cindy-ghost://same-ghost/panel.html',
    );
    expect(params.partition).toBe('cindy-ghost-owner:cloud:opaque-owner-a:same-ghost');
    expect(webPreferences.partition).toBe(
      'cindy-ghost-owner:cloud:opaque-owner-a:same-ghost',
    );
    expect(params.src).toBe('cindy-ghost://same-ghost/panel.html');
    expect(webPreferences.preload).toEqual(expect.stringMatching(/[/\\]ghostPagePreload\.js$/));
    expect(webPreferences.nodeIntegration).toBe(false);
    expect('allowpopups' in params).toBe(false);
  });

  it('retains the verified physical instance separately from the URL host', () => {
    const resolver = vi.fn(() => ({
      ghost: {
        manifest: { id: 'helper' }, namespace: 'acme',
        dir: '/plugins/_ns/acme/helper',
      },
      partition: 'cindy-ghost-owner:cloud:opaque-owner-a:_ns__acme__helper',
      owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
    })) as never;
    expect(authorizeGhostWebviewAttach({}, {
      partition: 'cindy-ghost-_ns__acme__helper',
      src: 'cindy-ghost://helper/panel.html',
    }, resolver)).toEqual({
      id: 'helper', instanceId: '_ns__acme__helper',
      owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
      isCurrent: expect.any(Function),
    });
  });

  it('keeps a stamped installation on its verified physical root key', () => {
    const resolver = vi.fn(() => ({
      ghost: { manifest: { id: 'helper' }, namespace: 'acme', dir: '/plugins/helper' },
      partition: 'cindy-ghost-owner:cloud:opaque-owner-a:_ns__acme__helper',
      owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
    })) as never;
    expect(authorizeGhostWebviewAttach({}, {
      partition: 'cindy-ghost-_ns__acme__helper', src: 'cindy-ghost://helper/panel.html',
    }, resolver)).toEqual({
      id: 'helper', instanceId: 'helper', owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
      isCurrent: expect.any(Function),
    });
  });

  it('Main 解析或协议注册异常时不核准 attach', () => {
    const params: Record<string, string> = {
      src: 'cindy-ghost://same-ghost/panel.html',
      partition: 'cindy-ghost-same-ghost',
    };

    expect(
      authorizeGhostWebviewAttach({}, params, (() => {
        throw new Error('protocol registration failed');
      }) as never),
    ).toBeNull();
    expect(params.partition).toBe('cindy-ghost-same-ghost');
  });

  it('extracts and strips the internal lease token from ghost params.src while leaving exempt views untokened', () => {
    const leasedParams: Record<string, string> = {
      src: appendGhostPanelSlotToken('cindy-ghost://mivo/panel.html?session=s-1', 'gp-42'),
    };
    expect(extractGhostPanelSlotAttachMeta(leasedParams)).toEqual({
      scope: 'task:s-1',
      slotToken: 'gp-42',
    });
    expect(leasedParams.src).toBe('cindy-ghost://mivo/panel.html?session=s-1');
    expect(leasedParams.src).not.toContain(GHOST_PANEL_SLOT_TOKEN_QUERY_PARAM);

    const exemptParams: Record<string, string> = {
      src: 'cindy-ghost://mivo/panel.html',
    };
    expect(extractGhostPanelSlotAttachMeta(exemptParams)).toEqual({
      scope: 'view:panel.html',
      slotToken: undefined,
    });
    expect(exemptParams.src).toBe('cindy-ghost://mivo/panel.html');

    const emptyTokenParams: Record<string, string> = {
      src: `cindy-ghost://mivo/panel.html?${GHOST_PANEL_SLOT_TOKEN_QUERY_PARAM}=`,
    };
    expect(extractGhostPanelSlotAttachMeta(emptyTokenParams)).toEqual({
      scope: 'view:panel.html',
      slotToken: undefined,
    });
    expect(emptyTokenParams.src).toBe('cindy-ghost://mivo/panel.html');
  });
});

describe('applyLoginCaptchaWebviewHardening(登录 captcha webview)', () => {
  it('与意识面板同级锁死:保留内存分区、零 preload、零 popup', () => {
    const webPreferences: Record<string, unknown> = {
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      contextIsolation: false,
      sandbox: false,
      webviewTag: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      plugins: true,
      preload: '/tmp/evil-preload.js',
    };
    const params: Record<string, string> = {
      src: 'https://auth.example.com/captcha/turnstile?theme=dark',
      partition: LOGIN_CAPTCHA_PARTITION,
      disablewebsecurity: 'true',
      webpreferences: 'nodeIntegration=1',
      allowpopups: 'true',
    };

    applyLoginCaptchaWebviewHardening(webPreferences, params);

    expect(webPreferences.sandbox).toBe(true);
    expect(webPreferences.nodeIntegration).toBe(false);
    expect(webPreferences.nodeIntegrationInSubFrames).toBe(false);
    expect(webPreferences.nodeIntegrationInWorker).toBe(false);
    expect(webPreferences.contextIsolation).toBe(true);
    expect(webPreferences.webSecurity).toBe(true);
    expect(webPreferences.allowRunningInsecureContent).toBe(false);
    expect(webPreferences.webviewTag).toBe(false);
    expect(webPreferences.plugins).toBe(false);
    expect('preload' in webPreferences).toBe(false);
    expect(params.partition).toBe(LOGIN_CAPTCHA_PARTITION);
    expect('allowpopups' in params).toBe(false);
    expect('disablewebsecurity' in params).toBe(false);
    expect('webpreferences' in params).toBe(false);
  });

  it('对专属 session 的权限与下载都默认拒绝', () => {
    const setPermissionRequestHandler = vi.fn();
    const setPermissionCheckHandler = vi.fn();
    const on = vi.fn();

    hardenLoginCaptchaSession({
      setPermissionRequestHandler,
      setPermissionCheckHandler,
      on,
    } as unknown as Pick<
      Session,
      'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'on'
    >);

    expect(setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith('will-download', expect.any(Function));

    const callback = vi.fn();
    const requestHandler = setPermissionRequestHandler.mock.calls[0]![0] as (
      webContents: unknown,
      permission: string,
      callback: (allowed: boolean) => void,
    ) => void;
    requestHandler(undefined, 'media', callback);
    expect(callback).toHaveBeenCalledWith(false);

    const checkHandler = setPermissionCheckHandler.mock.calls[0]![0] as () => boolean;
    expect(checkHandler()).toBe(false);

    const preventDefault = vi.fn();
    const downloadHandler = on.mock.calls[0]![1] as (event: {
      preventDefault(): void;
    }) => void;
    downloadHandler({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });
});

describe('isAllowedLoginCaptchaUrl(captcha 附加/导航白名单)', () => {
  afterEach(() => setLoginCaptchaOriginResolver(null));

  it('resolver 未注入时 fail-closed', () => {
    expect(isAllowedLoginCaptchaUrl('https://auth.example.com/captcha/turnstile')).toBe(false);
  });

  it('https + origin 命中 + 托管页精确路径才放行', () => {
    setLoginCaptchaOriginResolver(() => ['https://auth.example.com']);
    expect(isAllowedLoginCaptchaUrl('https://auth.example.com/captcha/turnstile')).toBe(true);
    expect(
      isAllowedLoginCaptchaUrl('https://auth.example.com/captcha/turnstile?theme=dark&lang=ja'),
    ).toBe(true);
    expect(isAllowedLoginCaptchaUrl('https://auth.example.com/captcha/other')).toBe(false);
    expect(isAllowedLoginCaptchaUrl('https://auth.example.com/')).toBe(false);
    expect(isAllowedLoginCaptchaUrl('https://evil.example.com/captcha/turnstile')).toBe(false);
    expect(isAllowedLoginCaptchaUrl('http://auth.example.com/captcha/turnstile')).toBe(false);
    expect(isAllowedLoginCaptchaUrl('not-a-url')).toBe(false);
    expect(isAllowedLoginCaptchaUrl(undefined)).toBe(false);
  });

  it('loopback 上放行 http(本地 dev auth-server),非 loopback http 拒绝', () => {
    setLoginCaptchaOriginResolver(() => [
      'http://localhost:3344',
      'http://127.0.0.1:3344',
      'http://auth.internal:3344',
    ]);
    expect(isAllowedLoginCaptchaUrl('http://localhost:3344/captcha/turnstile')).toBe(true);
    expect(isAllowedLoginCaptchaUrl('http://127.0.0.1:3344/captcha/turnstile')).toBe(true);
    expect(isAllowedLoginCaptchaUrl('http://auth.internal:3344/captcha/turnstile')).toBe(false);
  });

  it('resolver 抛错时 fail-closed', () => {
    setLoginCaptchaOriginResolver(() => {
      throw new Error('endpoints not ready');
    });
    expect(isAllowedLoginCaptchaUrl('https://auth.example.com/captcha/turnstile')).toBe(false);
  });
});

describe('installLoginCaptchaGuestHandlers(captcha guest 导航闸)', () => {
  afterEach(() => setLoginCaptchaOriginResolver(null));

  it('拒绝 popup，并同时拦截越界普通导航与 HTTP redirect', () => {
    setLoginCaptchaOriginResolver(() => ['https://auth.example.com']);
    const guest = new EventEmitter() as EventEmitter & {
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      executeJavaScript: ReturnType<typeof vi.fn>;
    };
    guest.setWindowOpenHandler = vi.fn();
    guest.executeJavaScript = vi.fn(async () => undefined);

    installLoginCaptchaGuestHandlers(guest as unknown as WebContents);

    expect(guest.setWindowOpenHandler).toHaveBeenCalledTimes(1);
    expect(guest.setWindowOpenHandler.mock.calls[0]![0]({})).toEqual({ action: 'deny' });

    const allowed = { preventDefault: vi.fn() };
    guest.emit(
      'will-redirect',
      allowed,
      'https://auth.example.com/captcha/turnstile?theme=dark',
    );
    expect(allowed.preventDefault).not.toHaveBeenCalled();

    for (const eventName of ['will-navigate', 'will-redirect']) {
      const blocked = { preventDefault: vi.fn() };
      guest.emit(eventName, blocked, 'https://evil.example.com/captcha/turnstile');
      expect(blocked.preventDefault).toHaveBeenCalledTimes(1);
    }

    const escapeEvent = { preventDefault: vi.fn() };
    guest.emit('before-input-event', escapeEvent, { type: 'keyDown', key: 'Escape' });
    expect(escapeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(guest.executeJavaScript).toHaveBeenCalledWith(
      `location.hash = ${JSON.stringify(LOGIN_CAPTCHA_CANCEL_HASH)}`,
      true,
    );
  });
});

describe('Ghost handover attach lifetime', () => {
  const uri = 'cindy-ghost://helper/preview/' + 'a'.repeat(64) + '.png';

  afterEach(() => vi.restoreAllMocks());

  function makeSource(instanceId = '_ns__acme__helper') {
    const host = Object.assign(new EventEmitter(), { id: 10, isDestroyed: vi.fn(() => false) });
    const guest = Object.assign(new EventEmitter(), {
      id: 20, isDestroyed: vi.fn(() => false),
      executeJavaScript: vi.fn().mockResolvedValue(undefined),
      setWindowOpenHandler: vi.fn(),
    });
    let current = true;
    installGhostGuestNavigationHandlers(
      host as unknown as WebContents, guest as unknown as WebContents, 'helper', () => true,
      { preview: vi.fn(), external: vi.fn() }, instanceId, () => current,
    );
    const ready = () => {
      guest.emit('dom-ready');
      const script = guest.executeJavaScript.mock.lastCall?.[0] as string;
      return JSON.parse(script.slice(script.lastIndexOf(',') + 1, -1)) as string;
    };
    return { host, guest, ready, expire: () => { current = false; } };
  }

  it('wires registration into the real guest handlers and retires a reloaded guest token', () => {
    const source = makeSource();
    const token = source.ready();
    expect(resolveGhostMediaHandoverTarget(token, uri)).toEqual({ ghostId: 'helper', instanceId: '_ns__acme__helper' });
    const replacement = source.ready();
    expect(replacement).not.toBe(token);
    expect(resolveGhostMediaHandoverTarget(token, uri)).toBeNull();
    expect(resolveGhostMediaHandoverTarget(replacement, uri)?.instanceId).toBe('_ns__acme__helper');
    source.guest.emit('destroyed');
    expect(resolveGhostMediaHandoverTarget(replacement, uri)).toBeNull();
    expect(source.host.listenerCount('destroyed')).toBe(0);
  });

  it.each(['destroyed', 'render-process-gone', 'did-navigate'])('revokes the source on guest %s', (event) => {
    const source = makeSource();
    const token = source.ready();
    source.guest.emit(event, {}, 'cindy-ghost://helper/panel.html', false, true);
    expect(resolveGhostMediaHandoverTarget(token, uri)).toBeNull();
    source.guest.emit('destroyed');
  });

  it('does not retire a source on subframe or same-document navigation', () => {
    const source = makeSource();
    const token = source.ready();
    source.guest.emit('did-start-navigation', {}, 'cindy-ghost://helper/panel.html', true, true);
    source.guest.emit('did-start-navigation', {}, 'cindy-ghost://helper/frame.html', false, false);
    const navigation = { preventDefault: vi.fn() };
    source.guest.emit('will-navigate', navigation, uri);
    expect(navigation.preventDefault).toHaveBeenCalledOnce();
    expect(resolveGhostMediaHandoverTarget(token, uri)?.instanceId).toBe('_ns__acme__helper');
    source.guest.emit('destroyed');
  });

  it('revokes a source when its host closes or receipt expires', () => {
    const source = makeSource();
    const token = source.ready();
    source.expire();
    expect(resolveGhostMediaHandoverTarget(token, uri)).toBeNull();
    source.guest.emit('dom-ready');
    expect(source.guest.executeJavaScript).toHaveBeenCalledOnce();
    source.guest.emit('destroyed');
    const other = makeSource('helper');
    const rootToken = other.ready();
    other.host.emit('destroyed');
    expect(resolveGhostMediaHandoverTarget(rootToken, uri)).toBeNull();
    other.guest.emit('destroyed');
  });

  it('rechecks the Main attach receipt and owner generation, including A to B to A', () => {
    const session = vi.spyOn(appSessionState, 'getActiveAppSession').mockReturnValue({ mode: 'cloud', dataOwnerId: 'owner-a', generation: 1 });
    const approved = {
      ghost: { manifest: { id: 'helper', version: '1.0.0' }, dir: '/plugins/_ns/acme/helper', namespace: 'acme', approval: { state: 'approved', revision: 'receipt-a' } },
      partition: 'cindy-ghost-owner:cloud:owner-a:_ns__acme__helper',
      owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
    };
    const resolver = vi.fn(() => approved);
    const attach = authorizeGhostWebviewAttach({}, { partition: 'cindy-ghost-_ns__acme__helper', src: 'cindy-ghost://helper/panel.html' }, resolver as never);
    expect(attach?.isCurrent()).toBe(true);
    resolver.mockReturnValue({ ...approved, ghost: { ...approved.ghost, approval: { state: 'approved', revision: 'receipt-b' } } });
    expect(attach?.isCurrent()).toBe(false);
    resolver.mockReturnValue(approved);
    session.mockReturnValue({ mode: 'cloud', dataOwnerId: 'owner-b', generation: 2 });
    expect(attach?.isCurrent()).toBe(false);
    session.mockReturnValue({ mode: 'cloud', dataOwnerId: 'owner-a', generation: 3 });
    expect(attach?.isCurrent()).toBe(false);
  });

  it('revokes tokens when script injection fails', async () => {
    const host = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const guest = Object.assign(new EventEmitter(), { isDestroyed: () => false, executeJavaScript: vi.fn().mockRejectedValue(new Error('gone')) });
    installGhostMediaHandoverSource(host as unknown as WebContents, guest as unknown as WebContents, { ghostId: 'helper', instanceId: 'helper' }, () => true);
    guest.emit('dom-ready');
    const script = guest.executeJavaScript.mock.lastCall?.[0] as string;
    const token = JSON.parse(script.slice(script.lastIndexOf(',') + 1, -1)) as string;
    await Promise.resolve();
    expect(resolveGhostMediaHandoverTarget(token, uri)).toBeNull();
    guest.emit('destroyed');
  });
});

describe('installGhostGuestNavigationHandlers(Ghost settingsHtml / panel 共用导航链)', () => {
  function makeHarness(instanceId?: string) {
    let openHandler: (() => { action: 'deny' }) | null = null;
    const guest = new EventEmitter() as EventEmitter & {
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
    };
    guest.setWindowOpenHandler = vi.fn((handler) => {
      openHandler = handler;
    });
    const host = Object.assign(new EventEmitter(), { id: 10 }) as unknown as WebContents;
    let ownerActive = true;
    let attachCurrent = true;
    const gesture = vi.fn();
    const preview = vi.fn();
    const external = vi.fn();
    installGhostGuestNavigationHandlers(
      host,
      guest as unknown as WebContents,
      'xd-sites',
      () => ownerActive,
      { gesture, preview, external },
      instanceId,
      () => attachCurrent,
    );
    return {
      guest,
      host,
      gesture,
      preview,
      external,
      setOwnerActive: (active: boolean) => {
        ownerActive = active;
      },
      setAttachCurrent: (current: boolean) => { attachCurrent = current; },
      getOpenHandler: () => openHandler,
    };
  }

  it('installs the edit menu only for guests with an instance and attach receipt', () => {
    expect(makeHarness().guest.listenerCount('context-menu')).toBe(0);
    expect(makeHarness('_ns__acme__xd-sites').guest.listenerCount('context-menu')).toBe(1);
  });

  it('does not navigate or record a gesture after its attached instance is replaced', () => {
    const harness = makeHarness('_ns__acme__xd-sites');
    const url = 'https://example.invalid/control';
    harness.guest.emit('will-navigate', { preventDefault: vi.fn() }, url);
    expect(harness.external).toHaveBeenCalledTimes(1);
    const isCurrent = harness.external.mock.calls[0]![4] as () => boolean;
    expect(isCurrent()).toBe(true);
    harness.setAttachCurrent(false);
    expect(isCurrent()).toBe(false);
    harness.guest.emit('will-navigate', { preventDefault: vi.fn() }, url);
    harness.guest.emit('before-input-event', {}, { type: 'mouseDown' });
    expect(harness.external).toHaveBeenCalledTimes(1);
    expect(harness.gesture).not.toHaveBeenCalled();
  });

  it('普通 HTTPS <a> 的 will-navigate 被拦下并带真实 host/guest 交给外链处理', () => {
    const harness = makeHarness();
    const event = { preventDefault: vi.fn() };

    harness.guest.emit('will-navigate', event, 'https://workers.xd.team/workspace/published');

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(harness.external).toHaveBeenCalledWith(
      'xd-sites',
      'https://workers.xd.team/workspace/published',
      harness.host,
      harness.guest,
      expect.any(Function),
      undefined,
    );
    expect(harness.preview).not.toHaveBeenCalled();
  });

  it('carries the attached organization instance through external navigation and gestures', () => {
    const harness = makeHarness('_ns__acme__xd-sites');
    harness.guest.emit('will-navigate', { preventDefault: vi.fn() }, 'https://example.com/');
    expect(harness.external).toHaveBeenCalledWith(
      'xd-sites', 'https://example.com/', harness.host, harness.guest,
      expect.any(Function), '_ns__acme__xd-sites',
    );
    harness.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
    expect(harness.gesture).toHaveBeenCalledWith('_ns__acme__xd-sites');
  });

  it('预览仍走既有处理，同 Ghost 协议普通页面仍允许原位导航', () => {
    const harness = makeHarness();
    const previewEvent = { preventDefault: vi.fn() };
    const allowEvent = { preventDefault: vi.fn() };
    const hash = 'a'.repeat(64);

    harness.guest.emit('will-navigate', previewEvent, `cindy-ghost://xd-sites/preview/${hash}.png`);
    harness.guest.emit('will-navigate', allowEvent, 'cindy-ghost://xd-sites/panel.html');

    expect(previewEvent.preventDefault).toHaveBeenCalledOnce();
    expect(harness.preview).toHaveBeenCalledOnce();
    expect(allowEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('passes the verified instance to preview without changing the manifest URL host', () => {
    const harness = makeHarness('_ns__xd__xd-sites');
    const url = 'cindy-ghost://xd-sites/preview/' + 'a'.repeat(64) + '.png';
    const event = { preventDefault: vi.fn() };
    harness.guest.emit('will-navigate', event, url);
    expect(harness.preview).toHaveBeenCalledExactlyOnceWith(
      'xd-sites', url, harness.host, harness.guest, expect.any(Function), '_ns__xd__xd-sites',
    );
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it('HTTP/自定义协议被静默拦下，不进入外链处理', () => {
    const harness = makeHarness();
    for (const url of ['http://workers.xd.team/', 'custom://workers.xd.team/']) {
      const event = { preventDefault: vi.fn() };
      harness.guest.emit('will-navigate', event, url);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    }
    expect(harness.external).not.toHaveBeenCalled();
  });

  it('target=_blank / window.open 继续由 setWindowOpenHandler 一律 deny', () => {
    const harness = makeHarness();

    expect(harness.guest.setWindowOpenHandler).toHaveBeenCalledOnce();
    expect(harness.getOpenHandler()?.()).toEqual({ action: 'deny' });
    expect(harness.external).not.toHaveBeenCalled();
  });

  it('owner 切换后旧 guest 的手势和导航全部被 Main 拒绝', () => {
    const harness = makeHarness();
    harness.setOwnerActive(false);
    const externalEvent = { preventDefault: vi.fn() };
    const sameOriginEvent = { preventDefault: vi.fn() };

    harness.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
    harness.guest.emit('before-input-event', {}, { type: 'keyDown' });
    harness.guest.emit('will-navigate', externalEvent, 'https://workers.xd.team/owner-a-data');
    harness.guest.emit('will-navigate', sameOriginEvent, 'cindy-ghost://xd-sites/panel.html');

    expect(harness.gesture).not.toHaveBeenCalled();
    expect(externalEvent.preventDefault).toHaveBeenCalledOnce();
    expect(sameOriginEvent.preventDefault).toHaveBeenCalledOnce();
    expect(harness.preview).not.toHaveBeenCalled();
    expect(harness.external).not.toHaveBeenCalled();
  });
});

describe('installDeferredPopupRouter', () => {
  afterEach(() => {
    vi.useRealTimers();
    setRsbPopupOpenerResolver(null);
    setRsbPopupOpenerReportSubscriber(null);
    setRsbPopupHostResolver(null);
  });

  function makePopupHarness() {
    let windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | null = null;
    const childContents = new EventEmitter() as EventEmitter & {
      setWindowOpenHandler: (handler: (details: { url: string }) => { action: 'deny' }) => void;
    };
    childContents.setWindowOpenHandler = vi.fn((handler) => {
      windowOpenHandler = handler;
    });
    const popupWindow = new EventEmitter() as EventEmitter & {
      webContents: typeof childContents;
      close: () => void;
      isDestroyed: () => boolean;
    };
    popupWindow.webContents = childContents;
    popupWindow.close = vi.fn(() => popupWindow.emit('closed'));
    popupWindow.isDestroyed = vi.fn(() => false);
    const hostContents = {
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
    } as unknown as WebContents & {
      isDestroyed: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
    };

    return {
      childContents,
      hostContents,
      popupWindow,
      getWindowOpenHandler: () => windowOpenHandler,
    };
  }

  it('closes an about:blank popup that never routes to a real URL', () => {
    vi.useFakeTimers();
    const { hostContents, popupWindow } = makePopupHarness();

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
    );

    expect(popupWindow.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DEFERRED_POPUP_ROUTE_TIMEOUT_MS);

    expect(hostContents.send).not.toHaveBeenCalled();
    expect(popupWindow.close).toHaveBeenCalledTimes(1);
  });

  it('routes the first http URL and cancels the about:blank cleanup timer', () => {
    vi.useFakeTimers();
    const { childContents, hostContents, popupWindow } = makePopupHarness();

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
    );

    childContents.emit('will-navigate', {}, 'https://accounts.taptap.cn/login');
    vi.advanceTimersByTime(DEFERRED_POPUP_ROUTE_TIMEOUT_MS);

    expect(hostContents.send).toHaveBeenCalledTimes(1);
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.taptap.cn/login',
      disposition: 'foreground-tab',
    });
    expect(popupWindow.close).toHaveBeenCalledTimes(1);
  });

  it('carries opener attribution through to the routed payload when resolvable', async () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    setRsbPopupOpenerResolver((id) =>
      id === 42 ? { tabId: 'tab-1', sessionId: 'session-a' } : null,
    );

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );

    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    await vi.waitFor(() => expect(hostContents.send).toHaveBeenCalledTimes(1));
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
      openerTabId: 'tab-1',
      openerSessionId: 'session-a',
    });
  });

  it('retains opener attribution even if opener tab is released before real URL arrives', async () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    let registered: { tabId: string; sessionId: string } | null = {
      tabId: 'tab-1',
      sessionId: 'session-a',
    };
    setRsbPopupOpenerResolver((id) => (id === 42 ? registered : null));

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );

    registered = null;

    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    await vi.waitFor(() => expect(hostContents.send).toHaveBeenCalledTimes(1));
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
      openerTabId: 'tab-1',
      openerSessionId: 'session-a',
    });
  });

  it('defers routing until the opener lands in the registry', async () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    let registered: { tabId: string; sessionId: string } | null = null;
    setRsbPopupOpenerResolver((id) => (id === 42 ? registered : null));

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );

    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');
    expect(hostContents.send).not.toHaveBeenCalled();
    expect(popupWindow.close).toHaveBeenCalledTimes(1);

    registered = { tabId: 'tab-1', sessionId: 'session-a' };
    await vi.waitFor(() => expect(hostContents.send).toHaveBeenCalledTimes(1));
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
      openerTabId: 'tab-1',
      openerSessionId: 'session-a',
    });
  });

  it('event-driven wait: report 落地的瞬间完成反查路由,不赌固定窗口', async () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    let registered: { tabId: string; sessionId: string } | null = null;
    const reportListeners = new Set<(id: number) => void>();
    setRsbPopupOpenerResolver((id) => (id === 42 ? registered : null));
    setRsbPopupOpenerReportSubscriber((listener) => {
      reportListeners.add(listener);
      return () => reportListeners.delete(listener);
    });

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );
    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');
    expect(hostContents.send).not.toHaveBeenCalled();

    for (const l of [...reportListeners]) l(99);
    expect(hostContents.send).not.toHaveBeenCalled();

    registered = { tabId: 'tab-1', sessionId: 'session-a' };
    for (const l of [...reportListeners]) l(42);
    await vi.waitFor(() => expect(hostContents.send).toHaveBeenCalledTimes(1));
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
      openerTabId: 'tab-1',
      openerSessionId: 'session-a',
    });
    expect(reportListeners.size).toBe(0);
  });

  it('延迟路由发送时按当前宿主形态动态解析 host,不发给捕获时的旧 renderer', async () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    let registered: { tabId: string; sessionId: string } | null = null;
    const reportListeners = new Set<(id: number) => void>();
    setRsbPopupOpenerResolver((id) => (id === 42 ? registered : null));
    setRsbPopupOpenerReportSubscriber((listener) => {
      reportListeners.add(listener);
      return () => reportListeners.delete(listener);
    });
    const newHost = {
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
    } as unknown as WebContents & { send: ReturnType<typeof vi.fn> };
    setRsbPopupHostResolver(() => newHost);

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );
    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    registered = { tabId: 'tab-1', sessionId: 'session-a' };
    for (const l of [...reportListeners]) l(42);

    await vi.waitFor(() => expect(newHost.send).toHaveBeenCalledTimes(1));
    expect(newHost.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
      openerTabId: 'tab-1',
      openerSessionId: 'session-a',
    });
    expect(hostContents.send).not.toHaveBeenCalled();
  });

  it('把捕获的 hostContents 交给 host resolver,页签窗口的 popup 留在原 renderer', () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    const sidebarHost = {
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
    } as unknown as WebContents & { send: ReturnType<typeof vi.fn> };
    const seen: unknown[] = [];
    setRsbPopupHostResolver((captured) => {
      seen.push(captured);
      return captured === hostContents ? captured : sidebarHost;
    });

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
    );
    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    expect(seen).toEqual([hostContents]);
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
    });
    expect(sidebarHost.send).not.toHaveBeenCalled();
  });

  it('host resolver 解析失败或返回已销毁 host 时回落捕获的 hostContents', () => {
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    setRsbPopupHostResolver(() => null);

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
    );
    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
    });
  });

  it('注入的 report 订阅器抛错时退化为超时兜底,popup 路由不中断', async () => {
    vi.useFakeTimers();
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    setRsbPopupOpenerResolver(() => null);
    setRsbPopupOpenerReportSubscriber(() => {
      throw new Error('subscriber exploded');
    });

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );
    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    await vi.advanceTimersByTimeAsync(POPUP_OPENER_EVENT_WAIT_TIMEOUT_MS + 50);
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
    });
  });

  it('event-driven wait: 兜底超时后无归属路由(report 永不来的极端场景)', async () => {
    vi.useFakeTimers();
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    setRsbPopupOpenerResolver(() => null);
    setRsbPopupOpenerReportSubscriber(() => () => undefined);

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );
    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');
    expect(hostContents.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(POPUP_OPENER_EVENT_WAIT_TIMEOUT_MS + 50);
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
    });
  });

  it('routes without attribution once the opener wait times out', async () => {
    vi.useFakeTimers();
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    setRsbPopupOpenerResolver(() => null);

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );

    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');
    expect(hostContents.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(POPUP_OPENER_WAIT_TIMEOUT_MS + 50);

    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
    });
  });

  it('routes synchronously when no opener resolver is installed', () => {
    vi.useFakeTimers();
    const { childContents, hostContents, popupWindow } = makePopupHarness();

    installDeferredPopupRouter(
      hostContents,
      popupWindow as unknown as BrowserWindow,
      'foreground-tab',
      42,
    );

    childContents.emit('will-navigate', {}, 'https://accounts.example.com/oauth');

    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
    });
  });
});

describe('resolveGuestShortcutAction', () => {
  const combosFor = (platform: string) => getEffectiveAppShortcuts({}, platform);
  const key = (
    code: string,
    mods: Partial<{ meta: boolean; control: boolean; alt: boolean; shift: boolean }> = {},
    keyValue?: string,
  ) => ({ code, key: keyValue, meta: false, control: false, alt: false, shift: false, ...mods });

  it('maps darwin default combos to host actions (incl. ⌘W close-tab)', () => {
    const getCombos = combosFor('darwin');
    expect(resolveGuestShortcutAction(key('KeyL', { meta: true }), getCombos)).toEqual({
      kind: 'focus-url-bar',
    });
    expect(resolveGuestShortcutAction(key('ArrowLeft', { alt: true }), getCombos)).toEqual({
      kind: 'command',
      command: 'go-back',
    });
    expect(resolveGuestShortcutAction(key('ArrowRight', { alt: true }), getCombos)).toEqual({
      kind: 'command',
      command: 'go-forward',
    });
    expect(resolveGuestShortcutAction(key('KeyR', { meta: true }), getCombos)).toEqual({
      kind: 'command',
      command: 'reload',
    });
    expect(resolveGuestShortcutAction(key('KeyW', { meta: true }), getCombos)).toEqual({
      kind: 'command',
      command: 'close-tab',
    });
    expect(
      resolveGuestShortcutAction(key('BracketLeft', { meta: true, shift: true }), getCombos),
    ).toEqual({
      kind: 'command',
      command: 'right-tab-prev',
    });
    expect(
      resolveGuestShortcutAction(key('BracketRight', { meta: true, shift: true }), getCombos),
    ).toEqual({
      kind: 'command',
      command: 'right-tab-next',
    });
    expect(
      resolveGuestShortcutAction(key('Tab', { control: true, shift: true }), getCombos),
    ).toEqual({
      kind: 'command',
      command: 'right-tab-prev',
    });
    expect(resolveGuestShortcutAction(key('Tab', { control: true }), getCombos)).toEqual({
      kind: 'command',
      command: 'right-tab-next',
    });
  });

  it('matches darwin bracket tab cycling in webview input even when code is unreliable', () => {
    const getCombos = combosFor('darwin');
    expect(
      resolveGuestShortcutAction(
        key('Unidentified', { meta: true, shift: true }, '}'),
        getCombos,
      ),
    ).toEqual({
      kind: 'command',
      command: 'right-tab-next',
    });
    expect(
      resolveGuestShortcutAction(
        key('Unidentified', { meta: true, shift: true }, '{'),
        getCombos,
      ),
    ).toEqual({
      kind: 'command',
      command: 'right-tab-prev',
    });
    expect(
      resolveGuestShortcutAction(
        { key: '}', meta: true, control: false, alt: false, shift: true },
        getCombos,
      ),
    ).toEqual({
      kind: 'command',
      command: 'right-tab-next',
    });
  });

  it('handles CDP rawKeyDown as a shortcut keydown event', () => {
    expect(isGuestShortcutKeyDownType('keyDown')).toBe(true);
    expect(isGuestShortcutKeyDownType('rawKeyDown')).toBe(true);
    expect(isGuestShortcutKeyDownType('char')).toBe(false);
    expect(isGuestShortcutKeyDownType('keyUp')).toBe(false);
  });

  it('maps Ctrl+W and right tab cycling keys with win32 defaults', () => {
    expect(resolveGuestShortcutAction(key('KeyW', { control: true }), combosFor('win32'))).toEqual({
      kind: 'command',
      command: 'close-tab',
    });
    expect(
      resolveGuestShortcutAction(key('PageUp', { control: true }), combosFor('win32')),
    ).toEqual({ kind: 'command', command: 'right-tab-prev' });
    expect(
      resolveGuestShortcutAction(key('PageDown', { control: true }), combosFor('win32')),
    ).toEqual({ kind: 'command', command: 'right-tab-next' });
    expect(
      resolveGuestShortcutAction(key('Tab', { control: true, shift: true }), combosFor('win32')),
    ).toEqual({ kind: 'command', command: 'right-tab-prev' });
    expect(resolveGuestShortcutAction(key('Tab', { control: true }), combosFor('win32'))).toEqual({
      kind: 'command',
      command: 'right-tab-next',
    });
  });

  it('close-tab wins over a stale browser-action override colliding on Ctrl+W', () => {
    const effective = getEffectiveAppShortcuts(
      {
        'browser-reload': {
          code: 'KeyW',
          meta: false,
          ctrl: true,
          alt: false,
          shift: false,
        },
      },
      'win32',
    );
    expect(
      resolveGuestShortcutAction(
        key('KeyW', { control: true }),
        effective,
      ),
    ).toEqual({ kind: 'command', command: 'close-tab' });
  });

  it('forwards high-frequency app shortcuts from guest webview while keeping browser/close-tab priority', () => {
    const macCombos = combosFor('darwin');
    expect(resolveGuestShortcutAction(key('KeyK', { meta: true }), macCombos)).toEqual({
      kind: 'app-shortcut',
      shortcutId: 'command-palette',
    });
    expect(resolveGuestShortcutAction(key('KeyE', { meta: true }), macCombos)).toEqual({
      kind: 'app-shortcut',
      shortcutId: 'archive-or-complete-task',
    });
    expect(resolveGuestShortcutAction(key('Slash', { meta: true }), macCombos)).toEqual({
      kind: 'app-shortcut',
      shortcutId: 'shortcut-cheatsheet',
    });
    expect(resolveGuestShortcutAction(key('KeyB', { meta: true, shift: true }), macCombos)).toEqual({
      kind: 'app-shortcut',
      shortcutId: 'toggle-right-sidebar',
    });
    expect(resolveGuestShortcutAction(key('KeyW', { meta: true }), macCombos)).toEqual({
      kind: 'command',
      command: 'close-tab',
    });
  });

  it('returns null for unrelated keys or wrong modifier state', () => {
    const getCombos = combosFor('darwin');
    expect(resolveGuestShortcutAction(key('KeyW'), getCombos)).toBeNull();
    expect(
      resolveGuestShortcutAction(key('KeyW', { meta: true, shift: true }), getCombos),
    ).toBeNull();
    expect(resolveGuestShortcutAction(key('KeyT', { meta: true }), getCombos)).toBeNull();
  });
});
