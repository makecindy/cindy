import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeWindowOptions {
  webPreferences?: Record<string, unknown>;
  show?: boolean;
  skipTaskbar?: boolean;
  paintWhenInitiallyHidden?: boolean;
  width?: number;
  height?: number;
  [k: string]: unknown;
}

class FakeSession extends EventEmitter {
  permissionRequestHandler: ((...args: unknown[]) => void) | undefined;
  permissionCheckHandler: ((...args: unknown[]) => boolean) | undefined;
  beforeRequestHandler:
    | ((
        details: { url: string; resourceType?: string },
        callback: (response: { cancel: boolean }) => void,
      ) => void)
    | undefined;
  webRequest = {
    onBeforeRequest: vi.fn(
      (
        handler: (
          details: { url: string; resourceType?: string },
          callback: (response: { cancel: boolean }) => void,
        ) => void,
      ) => {
        this.beforeRequestHandler = handler;
      },
    ),
  };

  setPermissionRequestHandler(handler: (...args: unknown[]) => void): void {
    this.permissionRequestHandler = handler;
  }

  setPermissionCheckHandler(handler: (...args: unknown[]) => boolean): void {
    this.permissionCheckHandler = handler;
  }
}

class FakeDebugger {
  attached = false;
  attachedVersion: string | undefined;
  detachedCount = 0;

  isAttached(): boolean {
    return this.attached;
  }

  attach(version: string): void {
    this.attached = true;
    this.attachedVersion = version;
    FakeBrowserWindow.calls.push(`debugger.attach:${version}`);
  }

  detach(): void {
    this.attached = false;
    this.detachedCount += 1;
    FakeBrowserWindow.calls.push('debugger.detach');
  }

  sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    FakeBrowserWindow.calls.push(`cdp:${method}`);
    FakeBrowserWindow.cdpCommands.push({ method, params });
    return FakeBrowserWindow.cdpHandler(method, params);
  });
}

class FakeWebContents extends EventEmitter {
  windowOpenHandler: ((details: unknown) => unknown) | undefined;
  readonly session = new FakeSession();
  readonly debugger = new FakeDebugger();

  executeJavaScript = vi.fn(async (script: string) => {
    FakeBrowserWindow.calls.push(`executeJavaScript:${script.slice(0, 32)}`);
    return FakeBrowserWindow.jsHandler(script);
  });

  printToPDF = vi.fn(async () => {
    FakeBrowserWindow.calls.push('printToPDF');
    return Buffer.from('%PDF-1.4');
  });

  setWindowOpenHandler(handler: (details: unknown) => unknown): void {
    this.windowOpenHandler = handler;
  }
}

class FakeBrowserWindow extends EventEmitter {
  static instances: FakeBrowserWindow[] = [];
  static calls: string[] = [];
  static cdpCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  static loadBehavior: (win: FakeBrowserWindow, target: string) => Promise<void> = async () => {};
  static jsHandler: (script: string) => Promise<unknown> | unknown = (script) => {
    if (script.includes('document.fonts.ready')) return true;
    if (script.includes('document.querySelector')) {
      return { x: 10, y: 20, width: 320, height: 180 };
    }
    return true;
  };
  static cdpHandler: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown> | unknown = (method) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssContentSize: { width: 1280, height: 2400 } };
    }
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from('fake-png-bytes').toString('base64') };
    }
    return {};
  };

  readonly webContents = new FakeWebContents();
  readonly options: FakeWindowOptions;
  destroyed = false;
  shown = false;
  loadedFile: string | undefined;
  loadedUrl: string | undefined;

  constructor(options: FakeWindowOptions) {
    super();
    this.options = options;
    FakeBrowserWindow.instances.push(this);
  }

  async loadFile(file: string): Promise<void> {
    this.loadedFile = file;
    FakeBrowserWindow.calls.push('loadFile');
    await FakeBrowserWindow.loadBehavior(this, file);
  }

  async loadURL(url: string): Promise<void> {
    if (url === 'about:blank') {
      FakeBrowserWindow.calls.push('loadURL:about:blank');
      return;
    }
    this.loadedUrl = url;
    FakeBrowserWindow.calls.push('loadURL');
    await FakeBrowserWindow.loadBehavior(this, url);
  }

  show(): void {
    this.shown = true;
  }

  destroy(): void {
    this.destroyed = true;
    FakeBrowserWindow.calls.push('win.destroy');
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

let tempRoot: string;

vi.mock('electron', () => ({
  BrowserWindow: FakeBrowserWindow,
  app: { getPath: () => tempRoot },
  nativeTheme: { shouldUseDarkColors: false },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const { renderHtmlScreenshot } = await import('../htmlScreenshotRenderer.js');
const { renderHtmlToPdf } = await import('../htmlPdfRenderer.js');
const { __getActiveOffscreenRenderCount } = await import('../offscreenHtmlWindow.js');

const BASE_SHOT = {
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
  fullPage: false,
  waitMs: 0,
  type: 'png' as const,
};

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-screenshot-renderer-'));
  FakeBrowserWindow.instances = [];
  FakeBrowserWindow.calls = [];
  FakeBrowserWindow.cdpCommands = [];
  FakeBrowserWindow.loadBehavior = async () => {};
  FakeBrowserWindow.jsHandler = (script) => {
    if (script.includes('document.fonts.ready')) return true;
    if (script.includes('document.querySelector')) {
      return { x: 10, y: 20, width: 320, height: 180 };
    }
    return true;
  };
  FakeBrowserWindow.cdpHandler = (method) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssContentSize: { width: 1280, height: 2400 } };
    }
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from('fake-png-bytes').toString('base64') };
    }
    return {};
  };
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
});

describe('htmlScreenshotRenderer security and Electron 42 lifecycle', () => {
  it('hardcodes all Electron §3 security flags and never shows the window', async () => {
    const out = await renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<h1>ok</h1>', 'utf8') },
      shots: [BASE_SHOT],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });

    expect(out.shots).toHaveLength(1);
    expect(out.shots[0]).toMatchObject({
      mimeType: 'image/png',
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
    });

    const win = FakeBrowserWindow.instances[0]!;
    expect(win.options.show).toBe(false);
    expect(win.options.skipTaskbar).toBe(true);
    expect(win.options.paintWhenInitiallyHidden).toBe(true);
    expect(win.shown).toBe(false);
    expect(win.destroyed).toBe(true);
    expect(win.webContents.debugger.detachedCount).toBe(1);

    const prefs = win.options.webPreferences!;
    expect(String(prefs.partition)).toMatch(/^temp:cindy-render-/);
    expect(prefs).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      navigateOnDragDrop: false,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
    });
    expect(prefs.preload).toBeUndefined();

    const remaining = await fs.readdir(tempRoot);
    expect(remaining).toEqual([]);
  });

  it.each([
    { source: { kind: 'html' as const, htmlBytes: Buffer.from('<h1>ok</h1>') }, navigation: 'loadFile' },
    { source: { kind: 'loopback-url' as const, url: 'http://127.0.0.1:4173/' }, navigation: 'loadURL' },
  ])('warms a blank renderer and applies first-shot settings before $navigation', async ({ source, navigation }) => {
    const startupCalls: string[][] = [];
    FakeBrowserWindow.loadBehavior = async () => {
      startupCalls.push([...FakeBrowserWindow.calls]);
      expect(FakeBrowserWindow.cdpCommands).toEqual([
        {
          method: 'Emulation.setDeviceMetricsOverride',
          params: { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false },
        },
        {
          method: 'Emulation.setEmulatedMedia',
          params: { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
        },
      ]);
    };

    await renderHtmlScreenshot({
      source,
      shots: [{ ...BASE_SHOT, deviceScaleFactor: 2, colorScheme: 'dark' }],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });

    expect(startupCalls).toEqual([[
      'loadURL:about:blank',
      'debugger.attach:1.3',
      'cdp:Emulation.setDeviceMetricsOverride',
      'cdp:Emulation.setEmulatedMedia',
      navigation,
    ]]);
  });

  it('rejects non-loopback, file, and credentialed URLs before creating any BrowserWindow', async () => {
    for (const url of [
      'https://example.com/',
      'file:///etc/passwd',
      'http://user:pass@127.0.0.1:3000/',
      'http://192.168.1.10:3000/',
      'not-a-url',
    ]) {
      await expect(
        renderHtmlScreenshot({
          source: { kind: 'loopback-url', url },
          shots: [BASE_SHOT],
          timeoutMs: 10_000,
          fontTimeoutMs: 2_000,
        }),
      ).rejects.toThrow();
    }
    expect(FakeBrowserWindow.instances).toHaveLength(0);
  });

  it('locks requests, navigations, and redirects fail-closed in HTML mode and same-origin in loopback mode', async () => {
    FakeBrowserWindow.loadBehavior = async (win, file) => {
      const check = (url: string, resourceType = 'image') => {
        let cancel: boolean | undefined;
        win.webContents.session.beforeRequestHandler?.({ url, resourceType }, (res) => {
          cancel = res.cancel;
        });
        return cancel;
      };
      expect(check(pathToFileURL(file).href, 'mainFrame')).toBe(false);
      expect(check('data:image/png;base64,AA==')).toBe(false);
      expect(check('file:///etc/hosts', 'xhr')).toBe(true);
      expect(check('https://cdn.example.com/font.woff2', 'font')).toBe(true);
      expect(check('http://127.0.0.1:8080/api', 'xhr')).toBe(true);

      const navEvent = { preventDefault: vi.fn() };
      win.webContents.emit('will-navigate', navEvent, 'https://example.com/');
      expect(navEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(win.webContents.windowOpenHandler?.({})).toEqual({ action: 'deny' });
      const permCb = vi.fn();
      win.webContents.session.permissionRequestHandler?.(win.webContents, 'media', permCb);
      expect(permCb).toHaveBeenCalledWith(false);
      expect(win.webContents.session.permissionCheckHandler?.()).toBe(false);
      const dlEvent = { preventDefault: vi.fn() };
      win.webContents.session.emit('will-download', dlEvent);
      expect(dlEvent.preventDefault).toHaveBeenCalledTimes(1);
    };

    const htmlRes = await renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<p>a</p>') },
      shots: [BASE_SHOT],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });
    expect(htmlRes.blockedRequests).toBe(3);

    FakeBrowserWindow.loadBehavior = async (win) => {
      const check = (url: string, resourceType = 'stylesheet') => {
        let cancel: boolean | undefined;
        win.webContents.session.beforeRequestHandler?.({ url, resourceType }, (res) => {
          cancel = res.cancel;
        });
        return cancel;
      };
      expect(check('http://127.0.0.1:4173/app.css')).toBe(false);
      expect(check('http://127.0.0.1:4174/other-port.js')).toBe(true);
      expect(check('https://evil.example/pixel.png')).toBe(true);
      expect(check('file:///etc/passwd')).toBe(true);

      const sameOriginNav = { preventDefault: vi.fn() };
      win.webContents.emit('will-navigate', sameOriginNav, 'http://127.0.0.1:4173/next');
      expect(sameOriginNav.preventDefault).not.toHaveBeenCalled();

      const crossOriginRedirect = { preventDefault: vi.fn() };
      win.webContents.emit('will-redirect', crossOriginRedirect, 'https://evil.example/');
      expect(crossOriginRedirect.preventDefault).toHaveBeenCalledTimes(1);
    };

    const urlRes = await renderHtmlScreenshot({
      source: { kind: 'loopback-url', url: 'http://127.0.0.1:4173/preview' },
      shots: [BASE_SHOT],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });
    expect(urlRes.blockedRequests).toBe(3);
    expect(FakeBrowserWindow.instances[1]!.loadedUrl).toBe('http://127.0.0.1:4173/preview');
  });

  it.each([
    { mode: 'viewport', fullPage: false },
    { mode: 'selector', fullPage: false, selector: '#card' },
    { mode: 'fullPage', fullPage: true },
  ])('rejects an oversized $mode viewport before creating a window', async ({ mode: _mode, ...shot }) => {
    await expect(renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<div id="card">hi</div>') },
      shots: [{ ...BASE_SHOT, ...shot, viewport: { width: 3840, height: 2400 }, deviceScaleFactor: 3 }],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    })).rejects.toThrow(/3200 万像素/);

    expect(FakeBrowserWindow.instances).toHaveLength(0);
  });

  it('checks later shots before rendering and accounts for fractional DPR pixel rounding', async () => {
    await expect(renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<p>hi</p>') },
      shots: [BASE_SHOT, { ...BASE_SHOT, viewport: { width: 2000, height: 2000 }, deviceScaleFactor: 2.8284 }],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    })).rejects.toThrow(/3200 万像素/);

    expect(FakeBrowserWindow.instances).toHaveLength(0);
  });

  it('accepts a viewport at exactly the pixel limit', async () => {
    const viewport = { width: 3200, height: 1600 };
    const deviceScaleFactor = 2.5;
    const result = await renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<p>hi</p>') },
      shots: [{ ...BASE_SHOT, viewport, deviceScaleFactor }],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });

    expect(FakeBrowserWindow.cdpCommands).toContainEqual({
      method: 'Emulation.setDeviceMetricsOverride',
      params: { ...viewport, deviceScaleFactor, mobile: false },
    });
    expect(result.shots[0]).toMatchObject({ width: 8000, height: 4000, deviceScaleFactor });
  });

  it.each([
    { contentWidth: 2000, captureWidth: 2000, truncated: undefined },
    { contentWidth: 20_000, captureWidth: 10_000, truncated: true },
  ])('captures fullPage horizontal overflow within budget ($contentWidth CSS px)', async ({
    contentWidth, captureWidth, truncated,
  }) => {
    FakeBrowserWindow.cdpHandler = (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssContentSize: { width: contentWidth, height: 800 } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('img').toString('base64') };
      }
      return {};
    };

    const result = await renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<p>hi</p>') },
      shots: [{ ...BASE_SHOT, fullPage: true, deviceScaleFactor: 2 }],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });

    expect(FakeBrowserWindow.cdpCommands.find(({ method }) => method === 'Page.captureScreenshot')?.params)
      .toMatchObject({
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: captureWidth, height: 800, scale: 1 },
      });
    expect(result.shots[0]).toMatchObject({
      width: captureWidth * 2,
      height: 1600,
      contentSize: { width: contentWidth, height: 800 },
    });
    expect(result.shots[0]?.truncated).toBe(truncated);
  });

  it('captures multi-shot viewport, dark colorScheme, selector, and clamped fullPage with DPR scaling', async () => {
    FakeBrowserWindow.cdpHandler = (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssContentSize: { width: 2000, height: 25_000 } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('img').toString('base64') };
      }
      return {};
    };

    const result = await renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<div id="card">hi</div>') },
      shots: [
        {
          name: 'dark-card',
          viewport: { width: 1000, height: 600 },
          deviceScaleFactor: 2,
          colorScheme: 'dark',
          selector: '#card',
          fullPage: false,
          waitMs: 0,
          type: 'jpeg',
          quality: 80,
        },
        {
          name: 'full-clamped',
          viewport: { width: 1000, height: 600 },
          deviceScaleFactor: 2,
          colorScheme: 'light',
          fullPage: true,
          waitMs: 0,
          type: 'png',
        },
      ],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });

    expect(result.shots).toHaveLength(2);
    expect(result.shots[0]).toMatchObject({
      name: 'dark-card',
      mimeType: 'image/jpeg',
      width: 640,
      height: 360,
      deviceScaleFactor: 2,
    });
    expect(result.shots[1]).toMatchObject({
      name: 'full-clamped',
      mimeType: 'image/png',
      width: 4000,
      height: 8000,
      deviceScaleFactor: 2,
      truncated: true,
      contentSize: { width: 2000, height: 25_000 },
    });

    const captures = FakeBrowserWindow.cdpCommands.filter(
      (c) => c.method === 'Page.captureScreenshot',
    );
    expect(captures[0]?.params).toMatchObject({
      format: 'jpeg',
      quality: 80,
      captureBeyondViewport: true,
      clip: { x: 10, y: 20, width: 320, height: 180, scale: 1 },
    });
    expect(captures[1]?.params).toMatchObject({
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 2000, height: 4000, scale: 1 },
    });

    const mediaCmds = FakeBrowserWindow.cdpCommands.filter(
      (c) => c.method === 'Emulation.setEmulatedMedia',
    );
    expect(mediaCmds.map((c) => c.params)).toEqual([
      { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
      { features: [{ name: 'prefers-color-scheme', value: 'light' }] },
    ]);
  });

  it('cleans up debugger, window, and temp files on failure and shares serial queue with PDF renders', async () => {
    FakeBrowserWindow.jsHandler = (script) => {
      if (script.includes('document.fonts.ready')) return true;
      if (script.includes('document.querySelector')) return { error: 'SyntaxError: invalid selector' };
      return true;
    };

    await expect(
      renderHtmlScreenshot({
        source: { kind: 'html', htmlBytes: Buffer.from('<p>x</p>') },
        shots: [{ ...BASE_SHOT, selector: '[broken' }],
        timeoutMs: 10_000,
        fontTimeoutMs: 2_000,
      }),
    ).rejects.toThrow(/无效/);

    expect(FakeBrowserWindow.instances[0]!.destroyed).toBe(true);
    expect(FakeBrowserWindow.instances[0]!.webContents.debugger.detachedCount).toBe(1);
    expect(await fs.readdir(tempRoot)).toEqual([]);

    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    FakeBrowserWindow.loadBehavior = async () => {
      maxActive = Math.max(maxActive, __getActiveOffscreenRenderCount());
      calls += 1;
      if (calls === 1) await firstGate;
    };
    FakeBrowserWindow.jsHandler = () => true;

    const p1 = renderHtmlScreenshot({
      source: { kind: 'html', htmlBytes: Buffer.from('<p>1</p>') },
      shots: [BASE_SHOT],
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });
    const p2 = renderHtmlToPdf({
      html: '<p>2</p>',
      pageSize: 'A4',
      landscape: false,
      printBackground: true,
      margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
      timeoutMs: 10_000,
      fontTimeoutMs: 2_000,
    });
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(maxActive).toBe(1);
    expect(__getActiveOffscreenRenderCount()).toBe(0);
  });
});
