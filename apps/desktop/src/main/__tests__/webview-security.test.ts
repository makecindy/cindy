/**
 * webview-security 单测 —— 模拟恶意 will-attach-webview 输入,断言 hardener 把
 * 危险开关全部锁死、partition 强制覆盖。
 *
 * 这里只测纯函数 `applyWebviewHardening` —— 不需要起 Electron app,直接构造
 * webPreferences / params 字典喂进去 + 断言。
 *
 * 攻击面覆盖:
 *   1) Renderer 端 `<webview disablewebsecurity webpreferences="nodeIntegration=1,sandbox=0,...">`
 *      → 解析后会变成 webPreferences.nodeIntegration=true / sandbox=false / params.disablewebsecurity="true"。
 *      hardener 必须把它们覆盖回安全值。
 *   2) Renderer 端写 `<webview partition="persist:something-else">` —— hardener 必须强制
 *      覆盖成 BROWSER_PARTITION,避免 guest 跑到隔离不到位的 session。
 *   3) Renderer 端写 `<webview preload="file://..."> ` —— renderer 指定的 preload 一律
 *      不信:传了 commentPreloadPath(生产路径,页面评论注入层)时强制覆写为 main
 *      的值;没传时删除该 key。两个分支都不给恶意 preload 留活路。
 *   4) Renderer 端没指定 partition —— hardener 也要补成 BROWSER_PARTITION。
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserWindow, Session, WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nativeSurfaceMocks = vi.hoisted(() => ({
  create: vi.fn(() => 'surface-oauth'),
  attribute: vi.fn(),
}));

// Native capture's focus/frame/lifecycle contract has its own injected tests.
vi.mock('../nativeTrackpad', () => ({ installNativeTrackpad: vi.fn() }));

vi.mock('../rsb-browser-bridge/native-popup-surfaces', () => ({
  createRsbNativePopupSurface: nativeSurfaceMocks.create,
  attributeRsbNativePopupSurface: nativeSurfaceMocks.attribute,
}));

// capture-region 目标门(review P2): 无目标路由不拦 guest 按键。全量 mock 避免
// 把 electron clipboard/nativeImage 拉进本测试图。
const screenCaptureTargetMocks = vi.hoisted(() => ({ hasTarget: vi.fn(() => false) }));
vi.mock('../screen-capture/index.js', () => ({
  hasRegionCaptureTarget: screenCaptureTargetMocks.hasTarget,
  registerScreenCaptureIpc: vi.fn(),
}));

const shortcutStoreMocks = vi.hoisted(() => ({
  getEffectiveMap: vi.fn<() => Map<string, unknown[]>>(() => new Map()),
}));
vi.mock('../app-shortcuts/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAppShortcutStore: () => ({ getEffectiveMap: shortcutStoreMocks.getEffectiveMap }),
}));

import {
  BROWSER_PARTITION,
  LOGIN_CAPTCHA_CANCEL_HASH,
  LOGIN_CAPTCHA_PARTITION,
} from '../../shared/webviewPartition';
import { getEffectiveAppShortcuts, type AppShortcutId } from '../../shared/appShortcuts';
import { CURRENT_APP_ID } from '../../shared/brandRegion';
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
  applyGhostWebviewHardening,
  applyLoginCaptchaWebviewHardening,
  applyWebviewHardening,
  authorizeGhostWebviewAttach,
  extractGhostPanelSlotAttachMeta,
  hardenLoginCaptchaSession,
  installGhostGuestNavigationHandlers,
  installGhostMediaHandoverSource,
  installBrowserGuestHandlers,
  installBrowserVideoReferrer,
  installDeferredPopupRouter,
  installLoginCaptchaGuestHandlers,
  isAllowedLoginCaptchaUrl,
  isGuestShortcutKeyDownType,
  resolveGuestShortcutAction,
  setLoginCaptchaOriginResolver,
  setRsbPopupOpenerResolver,
} from '../webview-security';

// Unit: login return/reload sent YouTube's own URL as Referer and the real
// embedded player returned 152-4. Exercise the request callback, not source text.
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
      webviewTag: true, // 嵌套 webview
      webSecurity: false,
      allowRunningInsecureContent: true,
      plugins: true,
      devTools: false,
      disablePopups: true,
      preload: '/tmp/evil-preload.js',
    };
    const params: Record<string, string> = { src: 'https://example.com' };

    applyWebviewHardening(webPreferences, params);

    // Codex tY 安全锁字段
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
    // 比 tY 多一步 preload 删除(未传 commentPreloadPath 的回落分支)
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

  // Unit: Chromium selects the actual cookie store from WebPreferences, not
  // only tag params. The old video partition must not survive browser routing.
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
      // 关键攻击向量:`<webview webpreferences="nodeIntegration=1,sandbox=0">`
      // 字符串 override,绕过 host 锁定。Codex 显式 delete。
      webpreferences: 'nodeIntegration=1,sandbox=0',
    };

    applyWebviewHardening(webPreferences, params);

    expect('disablewebsecurity' in params).toBe(false);
    // Keep popup requests observable by setWindowOpenHandler; the handler still
    // denies native windows and routes the URL into a new RSB tab.
    expect(params.allowpopups).toBe('true');
    expect('webpreferences' in params).toBe(false);
    // 不相关的 attribute (src) 保留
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
    // docs/dev-rules/electron-security-and-process-boundaries.md 第 3 节:新增
    // popup WebContents 必须显式配置的清单。少一个字段就是比主窗宽松的例外。
    // enableBlinkFeatures 的契约是"不设置",
    // 一并断言不存在。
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
    let openHandler: ((details: { url: string; disposition: string }) => unknown) | null = null;
    const contents = new EventEmitter() as EventEmitter & {
      id: number;
      isDestroyed: () => boolean;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      getOpenHandler: () => typeof openHandler;
    };
    contents.id = id;
    contents.isDestroyed = () => false;
    contents.send = vi.fn();
    contents.close = vi.fn();
    contents.setWindowOpenHandler = vi.fn((handler) => {
      openHandler = handler;
    });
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
    } finally {
      storeSpy.mockRestore();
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
    expect(response.outlivesOpener).toBe(false);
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
    expect(nativeSurfaceMocks.create).toHaveBeenCalledWith(host, popup);
    // Nested popup handler is installed on the adopted child too.
    expect(popup.setWindowOpenHandler).toHaveBeenCalledOnce();
    expect(host.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url,
      disposition: 'foreground-tab',
      nativePopupSurfaceId: 'surface-oauth',
    });
    expect(popup.close).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果：installBrowserGuestHandlers 的 createWindow 回调；即使 Electron 没给 child WebContents，目标链接仍作为 RSB 标签投递、回调不抛错且 opener 保持打开。
  // - Bug／规则依据：#7910；Electron 从链接触发的新窗口路径允许 createWindow 收到缺省 guest。
  // - 现有覆盖缺口：已有测试只传入 Electron 预创建的 popup WebContents。
  // - 最小失败输入：HTTP(S) window-open 回调后调用 createWindow({})。
  // - tier：unit；通过生产回调和内存 WebContents fake 观察 host IPC。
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

  // 测试价值
  // - 生产入口与可观察结果：验证同一 createWindow 回调对 about:blank 不抛异常、不创建 native surface，也不向 renderer 投递空白标签。
  // - Bug／规则依据：#7910；缺少 Electron child WebContents 时，主进程不能因允许的初始空白页退出。
  // - 现有覆盖缺口：HTTP(S) 缺省 guest 已覆盖；about:blank 分支仍需验证不会被误路由。
  // - 最小失败输入：about:blank window-open 回调后调用 createWindow({})。
  // - tier：unit；通过生产回调与内存 WebContents fake 观察 host IPC 和 native surface。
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
    // 与浏览器路径的两点差异:分区保留、popup 掐死
    expect(params.partition).toBe('cindy-ghost-owner:cloud:0123456789abcdefabcd:art');
    expect('allowpopups' in params).toBe(false);
    expect('disablewebsecurity' in params).toBe(false);
    expect('webpreferences' in params).toBe(false);
  });

  it('把 Renderer claim 覆盖为 Main 核准的 owner partition', () => {
    // Electron 在 will-attach-webview 前会把 renderer claim 复制到这里，真实
    // guest 创建时使用的是 webPreferences.partition，而不是后续的 params。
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

  // 测试价值
  // - 生产入口与可观察结果:extractGhostPanelSlotAttachMeta(will-attach-webview 阶段入口);
  //   可观察的是带单活许可 token 的 cindy-ghost:// URL 被提取 token 并就地剥离出 params.src
  //   (guest 不可见),未申请许可的豁免视图返回 slotToken: undefined 且原样保留 src。
  // - Bug / 规则依据:makecindy/cindy#14942(PR #14958 review P2:同文件 mainView.multiple 豁免
  //   guest 不得冒充面板许可的 guest)。
  // - 现有覆盖缺口:此前 will-attach-webview 只按 URL 推导 scope,不剥离也不校验 lease token。
  // - 最小失败输入:带/不带 __cindy_panel_slot_token 的 cindy-ghost:// params.src 与空/超长 token。
  // - tier:unit(纯函数直接验证 params 变更与返回值)。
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
    // 路径不精确、origin 不命中、协议降级一律拒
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
    // 即便 resolver 误列了非 loopback 的 http origin,协议闸仍拒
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
    // popup 归属修复:payload 带 openerTabId / openerSessionId 时,renderer 端
    // 才能把 popup tab 落进发起方 session 的 bucket,而不是用户正在看的 session。
    // 归属反查现在在 popup 创建时就发起(异步),所以断言要等 promise 落定。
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
    // Greptile 指出的竞态:about:blank 中转期间 opener tab 被关闭,registry release
    // 后反查落空,popup 会落进当前活跃会话。修复后在 popup 创建时就捕获归属。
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

    // opener tab 在 about:blank → 真实 URL 之间被关闭 / registry release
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
    // guest 页面 head 里的同步脚本能在 renderer 的 did-attach report 落库前就
    // window.open() —— 同步反查必然落空。此时必须等 registry 收到记录再路由,
    // 否则 popup 会落进"用户正在看的 session"。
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
    // 反查还落空 —— 中转窗口已收掉,但 popup 尚未路由给 renderer。
    expect(hostContents.send).not.toHaveBeenCalled();
    expect(popupWindow.close).toHaveBeenCalledTimes(1);

    // report 到达 main(registry 有记录了)→ 等待循环下一轮命中。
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
    // 事件驱动档(生产路径):bootstrap 注入 report 订阅钩子后,归属等待不再是
    // 25ms 轮询 + 1s 硬超时 —— report 到达即命中,晚于 1s 的 report 也不丢归属。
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

    // 无关 guest 的 report 不触发路由。
    for (const l of [...reportListeners]) l(99);
    expect(hostContents.send).not.toHaveBeenCalled();

    // 目标 guest 的 report 落地(可以远晚于旧的 1s 轮询窗口)→ 立即带归属路由。
    registered = { tabId: 'tab-1', sessionId: 'session-a' };
    for (const l of [...reportListeners]) l(42);
    await vi.waitFor(() => expect(hostContents.send).toHaveBeenCalledTimes(1));
    expect(hostContents.send).toHaveBeenCalledWith(RSB_BROWSER_POPUP_CHANNEL, {
      url: 'https://accounts.example.com/oauth',
      disposition: 'foreground-tab',
      openerTabId: 'tab-1',
      openerSessionId: 'session-a',
    });
    // 路由完成后订阅已退订,不泄漏 listener。
    expect(reportListeners.size).toBe(0);
  });

  it('延迟路由发送时按当前宿主形态动态解析 host,不发给捕获时的旧 renderer', async () => {
    // 归属等待期间用户 detach 侧边栏 / 切视图:捕获的 hostContents 的 Shell 已
    // 退订(fanOut 不缓冲),发过去就是丢 popup。发送时刻经 host resolver 取当前
    // renderer(与 tab-op bridge 同源),消息落到活着的订阅者。
    const { childContents, hostContents, popupWindow } = makePopupHarness();
    let registered: { tabId: string; sessionId: string } | null = null;
    const reportListeners = new Set<(id: number) => void>();
    setRsbPopupOpenerResolver((id) => (id === 42 ? registered : null));
    setRsbPopupOpenerReportSubscriber((listener) => {
      reportListeners.add(listener);
      return () => reportListeners.delete(listener);
    });
    // 等待期间宿主形态切换:resolver 现在解析到"新窗口"的 webContents。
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
    // 旧 host 不再收到 —— 它的 Shell 已退订,发它就是丢消息。
    expect(hostContents.send).not.toHaveBeenCalled();
  });

  // 测试价值
  // - 生产入口与可观察结果:installDeferredPopupRouter 经 host resolver 发送 popup;可观察的是 resolver
  //   收到捕获时的 hostContents,并可据此让「弹出到独立窗口的页签」的 popup 留在那扇窗口 renderer。
  // - Bug / 规则依据:review「弹出的浏览器页签的 window.open 被改投整栏侧栏,popup 页签无法显示、
  //   原生 popup surface owner 校验失败」。
  // - 现有覆盖缺口:现有用例的 resolver 不看捕获的 host。
  // - 最小失败输入:resolver 对捕获的页签窗口 host 返回其自身,对其它 host 返回侧栏宿主。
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

    // 不产生 unhandled rejection,超时兜底后照常无归属路由。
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
    // 永久落空(guest 不属于任何已上报的 RSB tab)时不能把 popup 一直扣着 ——
    // 有界等待到点后照常路由,只是没有 opener 字段(回落到旧行为)。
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
    // 启动早期 / 无 RSB bridge 的环境:没有可等的东西,等待只会白白延迟 popup。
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
  // 用 registry 的真实平台默认组合驱动断言 —— 保证「按键 → 动作」映射与
  // app-shortcuts 单一事实来源不漂移。
  const combosFor = (platform: string) => {
    const effective = getEffectiveAppShortcuts({}, platform);
    return (id: AppShortcutId) => effective.get(id) ?? [];
  };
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

  // capture-region: guest 内按用户绑定的组合转发回 host 的全局区域截图入口
  // (review P2: 设置页展示的快捷键在 webview 聚焦时不能失效)。本条目无默认
  // 键, 未绑定时生效组合为空 → 不命中, guest 按键保持原生行为。
  it('forwards the user-bound capture-region combo; unbound does not match', () => {
    const bound = { code: 'KeyS', meta: true, ctrl: false, alt: true, shift: true };
    const effective = getEffectiveAppShortcuts({ 'capture-region': bound }, 'darwin');
    const getCombos = (id: AppShortcutId) => effective.get(id) ?? [];
    expect(
      resolveGuestShortcutAction(key('KeyS', { meta: true, alt: true, shift: true }), getCombos),
    ).toEqual({ kind: 'capture-region' });
    expect(
      resolveGuestShortcutAction(key('KeyS', { meta: true, shift: true }), combosFor('darwin')),
    ).toBeNull();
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
    // 存量用户可能在 close-tab-or-window 引入之前就把浏览器动作 override 到
    // Ctrl+W(load 归一化不清洗历史冲突)。撞键时保留键的关 tab 语义必须胜出。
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
        (id) => effective.get(id) ?? [],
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
    // close-tab-or-window stays higher priority than forwarded app shortcuts.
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

describe('installBrowserGuestHandlers(capture-region 目标门)', () => {
  // 无目标路由(文档浏览等)上拦截只会白吞网页对该组合键的原生处理:
  // trigger 返回 false 的结果无法传回 guest(review P2)。可用性由 renderer
  // 随路由上报到 main(screen-capture:target-available), 这里按 host id 查询。
  it('只在宿主存在截图目标时拦截并转发 guest 按键', () => {
    setRsbPopupHostResolver(null);
    const effective = getEffectiveAppShortcuts(
      { 'capture-region': { code: 'KeyS', meta: true, ctrl: false, alt: true, shift: true } },
      'darwin',
    );
    shortcutStoreMocks.getEffectiveMap.mockReturnValue(effective);
    const host = { id: 42, isDestroyed: () => false, send: vi.fn() };
    const guest = new EventEmitter() as EventEmitter & {
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
    };
    guest.setWindowOpenHandler = vi.fn();
    installBrowserGuestHandlers(host as unknown as WebContents, guest as unknown as WebContents);
    const input = { type: 'keyDown', code: 'KeyS', meta: true, control: false, alt: true, shift: true };

    screenCaptureTargetMocks.hasTarget.mockReturnValue(false);
    const kept = { preventDefault: vi.fn() };
    guest.emit('before-input-event', kept, input);
    expect(kept.preventDefault).not.toHaveBeenCalled();
    expect(host.send).not.toHaveBeenCalled();
    expect(screenCaptureTargetMocks.hasTarget).toHaveBeenCalledWith(42);

    screenCaptureTargetMocks.hasTarget.mockReturnValue(true);
    const swallowed = { preventDefault: vi.fn() };
    guest.emit('before-input-event', swallowed, input);
    expect(swallowed.preventDefault).toHaveBeenCalledTimes(1);
    expect(host.send).toHaveBeenCalledWith('app-menu:command', 'capture-region');
  });
});
