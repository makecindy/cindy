// @vitest-environment jsdom
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';

const state = vi.hoisted(() => {
  const appStateListeners = new Set<(next: string) => void>();
  return {
    os: 'android' as 'android' | 'ios',
    appState: 'active',
    appStateListeners,
    openURL: vi.fn((_url: string) => Promise.resolve()),
    debugLog: vi.fn(),
    webviewProps: [] as Array<Record<string, unknown>>,
    injectJavaScript: vi.fn(),
    drawioRuntime: 'var GraphViewer = { createViewerForElement: function() {} };',
  };
});

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return state.os;
    },
  },
  AppState: {
    get currentState() {
      return state.appState;
    },
    addEventListener(_event: string, listener: (next: string) => void) {
      state.appStateListeners.add(listener);
      return {
        remove() {
          state.appStateListeners.delete(listener);
        },
      };
    },
  },
  Keyboard: {
    addListener: () => ({ remove: () => undefined }),
  },
  Linking: {
    openURL: (url: string) => state.openURL(url),
  },
  ActivityIndicator: () => createElement('span', { 'data-testid': 'activity-indicator' }),
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
    createElement('button', { onClick: onPress }, children),
  StyleSheet: {
    absoluteFill: {},
    create: (styles: unknown) => styles,
  },
  View: forwardRef(({ children, testID }: { children?: ReactNode; testID?: string }, ref) => {
    useImperativeHandle(ref, () => ({ measureInWindow: () => undefined }));
    return createElement('div', { 'data-testid': testID }, children);
  }),
}));

vi.mock('react-native-webview', () => ({
  WebView: forwardRef((props: Record<string, unknown>, ref) => {
    state.webviewProps.push(props);
    useImperativeHandle(ref, () => ({ injectJavaScript: state.injectJavaScript }));
    return createElement('div', { 'data-testid': 'mock-webview' });
  }),
}));

vi.mock('@/debug/mobileDebugLog', () => ({
  mobileDebugLog: (...args: unknown[]) => state.debugLog(...args),
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));

vi.mock('@/plugins/PluginNotice', () => ({
  PluginNotice: ({
    title,
    actions,
  }: {
    title: string;
    actions?: Array<{ label: string; onPress?: () => void }>;
  }) =>
    createElement(
      'div',
      { 'data-testid': 'plugin-notice' },
      createElement('span', null, title),
      ...(actions ?? []).map((action, index) =>
        createElement('button', { key: index, onClick: action.onPress }, action.label),
      ),
    ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock('@/theme', () => {
  const colors = {
    border: '#ddd',
    errorText: '#111',
    surface: '#fff',
    surfaceElevated: '#fff',
    surfaceChip: '#eee',
    chatInlineCodeText: '#111',
    textPrimary: '#111',
    textSecondary: '#666',
    syntaxComment: '#888',
    syntaxFunction: '#333',
    syntaxKeyword: '#444',
    syntaxNumber: '#555',
    syntaxProperty: '#666',
    syntaxString: '#777',
  };
  return {
    lineHeight: { bodyRelaxed: 24, caption: 16 },
    spacing: { xs: 4, lg: 16 },
    typeScale: { body: 15, footnote: 12 },
    textStyles: { body: {} },
    useTheme: () => ({ mode: 'light', colors }),
    useThemedStyles: <T,>(make: (c: typeof colors) => T) => make(colors),
  };
});

vi.mock('@/theme/tokens', () => ({
  lightColors: {
    border: '#ddd',
    surface: '#fff',
    surfaceChip: '#eee',
    textPrimary: '#111',
    textSecondary: '#666',
  },
  DEFAULT_READING_SCALE: 'md',
  MAX_SYSTEM_FONT_SCALE: 1.2,
  READING_SCALE_VALUES: { xs: 0.88, sm: 0.94, md: 1, lg: 1.12, xl: 1.25 },
  lineHeight: { bodyRelaxed: 24, listTitle: 28 },
  spacing: { lg: 16 },
  typeScale: { body: 15, bodySmall: 15, subtitle: 18, title: 20 },
}));

vi.mock('@/session/useHtmlBrowserViewport', () => ({
  useHtmlBrowserViewport: () => ({
    viewRef: { current: null },
    measure: () => undefined,
    script: '',
    viewportStyle: {},
    obscuredContentInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  }),
}));

vi.mock('@/session/useBotGroupRemoteMedia', () => ({
  useBotGroupRemoteMedia: () => async () => ({ url: '' }),
}));

vi.mock('@/session/mermaidWebView', () => ({
  MermaidDiagramWebView: () => createElement('div', { 'data-testid': 'mermaid' }),
}));

vi.mock('@/session/webviewRuntimeAssets', () => ({
  getCachedDrawioRuntime: () => state.drawioRuntime,
  loadDrawioRuntime: async () => state.drawioRuntime,
}));

import {
  ANDROID_LARGE_HTML_MAX_LOOPBACK_SLOTS,
  ANDROID_LARGE_HTML_MIN_CHARS,
  createAndroidLargeHtmlDefaultAdapter,
  createLoopbackTokenPool,
  setAndroidLargeHtmlTestAdapter,
  useAndroidLargeHtmlSource,
  writeHtmlInChunks,
  type AndroidLargeHtmlResult,
} from '@/session/androidLargeHtmlSource';
import {
  interceptHtmlNavigation,
  isAndroidLargeHtmlAllowedUrl,
  isAndroidLargeHtmlDocumentUrl,
  isAndroidLargeHtmlOriginUrl,
} from '@/session/htmlNavigationPolicy';
import { HTML_PREVIEW_CSP } from '@/session/htmlPreviewCsp';
import { HtmlFileReader } from '@/session/HtmlFileReader';
import { MarkdownFileReader } from '@/session/MarkdownFileReader';
import { MobileMailHtmlPreview } from '@/plugins/MobileMailHtmlPreview';
import { DiagramDocumentPreview } from '@/session/DiagramDocumentPreview';

const TOKEN = 'a'.repeat(48);
const BOOTSTRAP_URL = `http://127.0.0.1:43210/__cindy/${TOKEN}`;
const DOCUMENT_URL = 'http://127.0.0.1:43210/index.html';
const LARGE_TEXT = 'x'.repeat(ANDROID_LARGE_HTML_MIN_CHARS + 1024);

function navRequest(url: string): ShouldStartLoadRequest {
  return { url } as ShouldStartLoadRequest;
}

function emitAppState(next: string) {
  state.appState = next;
  for (const listener of [...state.appStateListeners]) {
    listener(next);
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.os = 'android';
  state.appState = 'active';
  state.appStateListeners.clear();
  state.openURL.mockClear();
  state.debugLog.mockClear();
  state.webviewProps.length = 0;
  state.injectJavaScript.mockClear();
  state.drawioRuntime = 'var GraphViewer = { createViewerForElement: function() {} };';
  setAndroidLargeHtmlTestAdapter(null);
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  setAndroidLargeHtmlTestAdapter(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('android large html navigation policy', () => {
  it('validates document, origin, and settled navigation boundaries strictly', () => {
    expect(isAndroidLargeHtmlOriginUrl(DOCUMENT_URL, BOOTSTRAP_URL)).toBe(true);
    expect(isAndroidLargeHtmlOriginUrl('http://127.0.0.1:43210/other', BOOTSTRAP_URL)).toBe(true);
    expect(isAndroidLargeHtmlOriginUrl('http://127.0.0.1:43211/index.html', BOOTSTRAP_URL)).toBe(false);
    expect(isAndroidLargeHtmlOriginUrl('https://example.com/index.html', BOOTSTRAP_URL)).toBe(false);

    expect(isAndroidLargeHtmlDocumentUrl(DOCUMENT_URL, BOOTSTRAP_URL)).toBe(true);
    expect(isAndroidLargeHtmlDocumentUrl(`${DOCUMENT_URL}#section-1`, BOOTSTRAP_URL)).toBe(true);
    expect(isAndroidLargeHtmlDocumentUrl(BOOTSTRAP_URL, BOOTSTRAP_URL)).toBe(false);
    expect(isAndroidLargeHtmlDocumentUrl(`${DOCUMENT_URL}?a=1`, BOOTSTRAP_URL)).toBe(false);
    expect(isAndroidLargeHtmlDocumentUrl('http://user:pass@127.0.0.1:43210/index.html', BOOTSTRAP_URL)).toBe(false);

    expect(isAndroidLargeHtmlAllowedUrl(BOOTSTRAP_URL, BOOTSTRAP_URL, false)).toBe(true);
    expect(isAndroidLargeHtmlAllowedUrl(DOCUMENT_URL, BOOTSTRAP_URL, false)).toBe(true);
    expect(isAndroidLargeHtmlAllowedUrl('http://127.0.0.1:43210/other', BOOTSTRAP_URL, false)).toBe(false);

    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}#anchor`, BOOTSTRAP_URL, true)).toBe(true);
    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}#`, BOOTSTRAP_URL, true)).toBe(true);
    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}#section?tab=1`, BOOTSTRAP_URL, true)).toBe(true);
    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}?#`, BOOTSTRAP_URL, true)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}?`, BOOTSTRAP_URL, false)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(DOCUMENT_URL, BOOTSTRAP_URL, true)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(BOOTSTRAP_URL, BOOTSTRAP_URL, true)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(`${BOOTSTRAP_URL}#`, BOOTSTRAP_URL, true)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}?x=1#anchor`, BOOTSTRAP_URL, true)).toBe(false);

    expect(interceptHtmlNavigation(navRequest(BOOTSTRAP_URL), false, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(DOCUMENT_URL), false, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(`${DOCUMENT_URL}#top`), true, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(`${DOCUMENT_URL}#`), true, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(DOCUMENT_URL), true, BOOTSTRAP_URL)).toBe(false);
    expect(interceptHtmlNavigation(navRequest('https://example.com'), false, BOOTSTRAP_URL)).toBe(false);
  });
});

describe('android large html chunked writer and bounded token pool', () => {
  it('writes HTML in bounded async chunks without splitting surrogate pairs and always closes the handle', async () => {
    const chunks: Uint8Array[] = [];
    const close = vi.fn();
    const open = vi.fn(() => ({
      writeBytes: async (bytes: Uint8Array) => {
        chunks.push(bytes);
      },
      close,
    }));

    const html = `${'a'.repeat(7)}😀${'中'.repeat(5)}🚀end`;
    await writeHtmlInChunks({ open }, html, { mode: 'w', chunkChars: 8 });

    expect(open).toHaveBeenCalledWith('w');
    expect(chunks.length).toBeGreaterThan(1);
    expect(close).toHaveBeenCalledTimes(1);

    const totalLength = chunks.reduce((sum, item) => sum + item.byteLength, 0);
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(new TextDecoder().decode(merged)).toBe(html);
  });

  it('aborts chunked writing cleanly and closes the handle on abort or write failure', async () => {
    const controller = new AbortController();
    const close1 = vi.fn();
    let written = 0;
    await expect(
      writeHtmlInChunks(
        {
          open: () => ({
            writeBytes: async () => {
              written += 1;
              if (written === 2) controller.abort();
            },
            close: close1,
          }),
        },
        'x'.repeat(100),
        { signal: controller.signal, chunkChars: 10 },
      ),
    ).rejects.toThrow('PREVIEW_CANCELLED');
    expect(written).toBe(2);
    expect(close1).toHaveBeenCalledTimes(1);

    const close2 = vi.fn();
    await expect(
      writeHtmlInChunks(
        {
          open: () => ({
            writeBytes: async () => {
              throw new Error('ENOSPC');
            },
            close: close2,
          }),
        },
        'x'.repeat(30),
        { chunkChars: 10 },
      ),
    ).rejects.toThrow('ENOSPC');
    expect(close2).toHaveBeenCalledTimes(1);
  });

  it('caps pooled loopback tokens across hundreds of sequential loads, queues excess concurrency, and handles abort and retirement', async () => {
    let minted = 0;
    const pool = createLoopbackTokenPool(4, () => {
      minted += 1;
      return String(minted).padStart(48, '0');
    });

    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const token = await pool.acquire();
      seen.add(token);
      pool.release(token);
    }
    expect(seen.size).toBe(1);
    expect(minted).toBe(1);

    const active = await Promise.all([
      pool.acquire(),
      pool.acquire(),
      pool.acquire(),
      pool.acquire(),
    ]);
    expect(new Set(active).size).toBe(4);
    expect(minted).toBe(4);

    const abortedController = new AbortController();
    const abortedWait = pool.acquire(abortedController.signal);
    const queuedWait = pool.acquire();

    abortedController.abort();
    await expect(abortedWait).rejects.toThrow('PREVIEW_CANCELLED');

    pool.release('nonexistent-token');
    pool.release(active[0]!);
    await expect(queuedWait).resolves.toBe(active[0]);
    pool.release(active[0]!);
    pool.release(active[0]!);

    pool.release(active[1]!, true);
    const replacement = await pool.acquire();
    expect(replacement).toBe(active[0]);
    const freshReplacement = await pool.acquire();
    expect(freshReplacement).not.toBe(active[1]);
    expect(minted).toBe(5);
  });

  it('logs file close errors without masking write failures', async () => {
    await expect(
      writeHtmlInChunks(
        {
          open: () => ({
            writeBytes: async () => {
              throw new Error('ENOSPC');
            },
            close: () => {
              throw new Error('EBADF');
            },
          }),
        },
        'x'.repeat(20),
        { chunkChars: 10 },
      ),
    ).rejects.toThrow('ENOSPC');

    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html cleanup failed',
      expect.objectContaining({ stage: 'close-file', error: 'EBADF' }),
    );
  });

  it('logs cleanup errors in the default adapter and retries failed stop and delete on next start', async () => {
    const activeServers = new Map<string, string>();
    const dirs = new Map<string, { exists: boolean }>();
    let failFirstSweepDelete = true;
    let failFirstStop = true;
    let failFirstDirDelete = true;
    let tokenSeq = 0;

    const leftoverId = 'b'.repeat(48);
    dirs.set(`file:///cache/android-large-html/${leftoverId}`, { exists: true });

    class MockDirectory {
      uri: string;
      name: string;
      constructor(...parts: unknown[]) {
        const joined = parts
          .map((part) => (part instanceof MockDirectory ? part.uri : String(part)))
          .join('/')
          .replace(/\/+/g, '/')
          .replace('file:/', 'file:///');
        this.uri = joined;
        this.name = joined.split('/').pop() ?? '';
      }
      get exists(): boolean {
        if (this.uri === 'file:///cache/android-large-html') {
          return Array.from(dirs.entries()).some(
            ([key, entry]) => entry.exists && key.startsWith(`${this.uri}/`),
          );
        }
        return dirs.get(this.uri)?.exists ?? false;
      }
      list(): MockDirectory[] {
        return Array.from(dirs.entries())
          .filter(([key, entry]) => entry.exists && key.startsWith(`${this.uri}/`))
          .map(([key]) => new MockDirectory(key));
      }
      create(): void {
        dirs.set(this.uri, { exists: true });
      }
      delete(): void {
        if (this.name === leftoverId && failFirstSweepDelete) {
          failFirstSweepDelete = false;
          throw new Error('SWEEP_BUSY');
        }
        if (this.name !== leftoverId && failFirstDirDelete) {
          failFirstDirDelete = false;
          throw new Error('DELETE_BUSY');
        }
        dirs.set(this.uri, { exists: false });
      }
    }

    class MockFile {
      constructor(private readonly parent: MockDirectory, private readonly name: string) {}
      create(): void {
        void this.parent;
        void this.name;
      }
      open() {
        return {
          writeBytes: async () => undefined,
          close: () => undefined,
        };
      }
    }

    let nextPort = 44100;
    const server = {
      start: vi.fn(async (_root: string, _entry: string, token: string) => {
        nextPort += 1;
        activeServers.set(token, `http://127.0.0.1:${nextPort}`);
        return `http://127.0.0.1:${nextPort}/__cindy/${token}`;
      }),
      stop: vi.fn(async (token: string) => {
        if (failFirstStop) {
          failFirstStop = false;
          throw new Error('STOP_BUSY');
        }
        activeServers.delete(token);
      }),
    };

    const nextToken = () => {
      tokenSeq += 1;
      return String(tokenSeq).padStart(48, '0');
    };
    const pool = createLoopbackTokenPool(4, nextToken);
    const adapter = createAndroidLargeHtmlDefaultAdapter({
      getPreviewModule: () => server,
      loadFileSystem: () => ({
        Directory: MockDirectory,
        File: MockFile,
        FileMode: { WriteOnly: 'w' },
        Paths: { cache: 'file:///cache', availableDiskSpace: 512 * 1024 * 1024 },
      }) as unknown as typeof import('expo-file-system'),
      createToken: nextToken,
      tokenPool: pool,
    });

    const first = await adapter.start('<p>one</p>', HTML_PREVIEW_CSP);
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html cleanup failed',
      expect.objectContaining({ stage: 'sweep-delete', error: 'SWEEP_BUSY' }),
    );
    expect(activeServers.size).toBe(1);

    await first.close();
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html cleanup failed',
      expect.objectContaining({ stage: 'stop', error: 'STOP_BUSY' }),
    );
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html cleanup failed',
      expect.objectContaining({ stage: 'delete', error: 'DELETE_BUSY' }),
    );
    expect(activeServers.size).toBe(1);

    const second = await adapter.start('<p>two</p>', HTML_PREVIEW_CSP);
    expect(activeServers.size).toBe(1);
    expect(Array.from(dirs.values()).filter((entry) => entry.exists)).toHaveLength(1);

    await second.close();
    expect(activeServers.size).toBe(0);
    expect(Array.from(dirs.values()).filter((entry) => entry.exists)).toHaveLength(0);
  });

  it('caps default adapter concurrency to reserve native server slots for snapshot clients', async () => {
    expect(ANDROID_LARGE_HTML_MAX_LOOPBACK_SLOTS).toBe(2);
    const activeServers = new Set<string>();
    let peakActive = 0;
    let tokenSeq = 0;
    let nextPort = 44200;

    class MockDirectory {
      uri: string;
      name: string;
      exists = true;
      constructor(...parts: unknown[]) {
        this.uri = parts
          .map((part) => (part instanceof MockDirectory ? part.uri : String(part)))
          .join('/');
        this.name = this.uri.split('/').pop() ?? '';
      }
      list(): MockDirectory[] {
        return [];
      }
      create(): void {
        this.exists = true;
      }
      delete(): void {
        this.exists = false;
      }
    }

    class MockFile {
      create(): void {}
      open() {
        return {
          writeBytes: async () => undefined,
          close: () => undefined,
        };
      }
    }

    const adapter = createAndroidLargeHtmlDefaultAdapter({
      getPreviewModule: () => ({
        start: async (_root: string, _entry: string, token: string) => {
          activeServers.add(token);
          peakActive = Math.max(peakActive, activeServers.size);
          nextPort += 1;
          return `http://127.0.0.1:${nextPort}/__cindy/${token}`;
        },
        stop: async (token: string) => {
          activeServers.delete(token);
        },
      }),
      loadFileSystem: () => ({
        Directory: MockDirectory,
        File: MockFile,
        FileMode: { WriteOnly: 'w' },
        Paths: { cache: 'file:///cache', availableDiskSpace: 512 * 1024 * 1024 },
      }) as unknown as typeof import('expo-file-system'),
      createToken: () => {
        tokenSeq += 1;
        return String(tokenSeq).padStart(48, '0');
      },
    });

    const first = await adapter.start('<p>1</p>', HTML_PREVIEW_CSP);
    const second = await adapter.start('<p>2</p>', HTML_PREVIEW_CSP);
    let thirdResolved = false;
    const thirdPromise = adapter.start('<p>3</p>', HTML_PREVIEW_CSP).then((handle) => {
      thirdResolved = true;
      return handle;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(thirdResolved).toBe(false);
    expect(activeServers.size).toBe(2);
    expect(peakActive).toBe(2);

    await first.close();
    const third = await thirdPromise;
    expect(thirdResolved).toBe(true);
    expect(peakActive).toBe(2);

    await second.close();
    await third.close();
    expect(activeServers.size).toBe(0);
  });
});

describe('useAndroidLargeHtmlSource', () => {
  it('stays inline on iOS, small Android HTML, or when native server is unavailable', () => {
    const start = vi.fn();
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });
    let latest!: AndroidLargeHtmlResult;
    function Harness({ html }: { html: string }) {
      latest = useAndroidLargeHtmlSource(html, { csp: HTML_PREVIEW_CSP, baseUrl: 'about:blank' });
      return null;
    }

    act(() => root.render(<Harness html="<p>small</p>" />));
    expect(latest.source).toEqual({ baseUrl: 'about:blank', html: '<p>small</p>' });
    expect(latest.pending).toBe(false);
    expect(latest.failed).toBe(false);
    expect(start).not.toHaveBeenCalled();

    state.os = 'ios';
    act(() => root.render(<Harness html={LARGE_TEXT} />));
    expect(latest.source).toEqual({ baseUrl: 'about:blank', html: LARGE_TEXT });
    expect(start).not.toHaveBeenCalled();

    state.os = 'android';
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => false, start });
    act(() => root.render(<Harness html={LARGE_TEXT} />));
    expect(latest.source).toEqual({ baseUrl: 'about:blank', html: LARGE_TEXT });
    expect(start).not.toHaveBeenCalled();
  });

  it('serves large Android HTML via loopback, closes on document load, and cleans up on unmount', async () => {
    const deferred = createDeferred<{ url: string; close(): Promise<void> }>();
    const close = vi.fn(async () => undefined);
    const start = vi.fn(() => deferred.promise);
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness({ html }: { html: string }) {
      latest = useAndroidLargeHtmlSource(html, { csp: HTML_PREVIEW_CSP, baseUrl: 'about:blank' });
      return null;
    }

    act(() => root.render(<Harness html={LARGE_TEXT} />));
    expect(latest.source).toBeUndefined();
    expect(latest.pending).toBe(true);
    expect(latest.failed).toBe(false);
    expect(start).toHaveBeenCalledWith(LARGE_TEXT, HTML_PREVIEW_CSP, expect.any(AbortSignal));

    await act(async () => {
      deferred.resolve({ url: BOOTSTRAP_URL, close });
      await deferred.promise;
    });

    const resolvedSource = latest.source;
    expect(resolvedSource).toEqual({ uri: BOOTSTRAP_URL });
    expect(latest.bootstrapUrl).toBe(BOOTSTRAP_URL);
    expect(latest.origin).toBe('http://127.0.0.1:43210');
    expect(latest.pending).toBe(false);
    expect(latest.failed).toBe(false);

    act(() => root.render(<Harness html={LARGE_TEXT} />));
    expect(latest.source).toBe(resolvedSource);

    act(() => latest.markLoaded(BOOTSTRAP_URL));
    expect(close).not.toHaveBeenCalled();

    act(() => latest.markLoaded(DOCUMENT_URL));
    expect(close).toHaveBeenCalledTimes(1);

    act(() => latest.markLoaded(DOCUMENT_URL));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes late-resolving server and aborts signal when unmounted before startup finishes', async () => {
    const deferred = createDeferred<{ url: string; close(): Promise<void> }>();
    const close = vi.fn(async () => undefined);
    let capturedSignal: AbortSignal | undefined;
    setAndroidLargeHtmlTestAdapter({
      isAvailable: () => true,
      start: (_html, _csp, signal) => {
        capturedSignal = signal;
        return deferred.promise;
      },
    });

    function Harness() {
      useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP });
      return null;
    }

    act(() => root.render(<Harness />));
    expect(capturedSignal?.aborted).toBe(false);
    act(() => root.unmount());
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      deferred.resolve({ url: BOOTSTRAP_URL, close });
      await deferred.promise;
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('fails without inline fallback on PREVIEW_DISK_FULL and supports explicit retry', async () => {
    let shouldFail = true;
    const close = vi.fn(async () => undefined);
    const onFailure = vi.fn();
    const start = vi.fn(async () => {
      if (shouldFail) throw new Error('PREVIEW_DISK_FULL');
      return { url: BOOTSTRAP_URL, close };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, {
        csp: HTML_PREVIEW_CSP,
        baseUrl: 'about:blank',
        onFailure,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledTimes(1);
    expect(latest.source).toBeUndefined();
    expect(latest.failed).toBe(true);
    expect(latest.pending).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html preview failed',
      expect.objectContaining({ chars: LARGE_TEXT.length, attempts: 1 }),
    );

    await act(async () => {
      emitAppState('background');
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(latest.failed).toBe(true);
    expect(latest.source).toBeUndefined();

    shouldFail = false;
    await act(async () => {
      latest.retry();
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.failed).toBe(false);
    expect(latest.source).toEqual({ uri: BOOTSTRAP_URL });
  });

  it('retries transient startup failures with bounded backoff before failing without inline fallback', async () => {
    vi.useFakeTimers();
    const onFailure = vi.fn();
    const start = vi.fn(async () => {
      throw new Error('SERVER_BUSY');
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, {
        csp: HTML_PREVIEW_CSP,
        baseUrl: 'about:blank',
        onFailure,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(latest.pending).toBe(true);
    expect(latest.failed).toBe(false);
    expect(latest.source).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.pending).toBe(true);
    expect(latest.failed).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(start).toHaveBeenCalledTimes(3);
    expect(latest.failed).toBe(true);
    expect(latest.source).toBeUndefined();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('recovers automatically when a bounded startup retry succeeds', async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => undefined);
    const onFailure = vi.fn();
    let attempt = 0;
    const start = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('SLOT_BUSY');
      return { url: BOOTSTRAP_URL, close };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, {
        csp: HTML_PREVIEW_CSP,
        onFailure,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(latest.pending).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.source).toEqual({ uri: BOOTSTRAP_URL });
    expect(latest.failed).toBe(false);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('handles background startup and background-before-load by restarting on foreground resume', async () => {
    const close1 = vi.fn(async () => undefined);
    const close2 = vi.fn(async () => undefined);
    const url2 = `http://127.0.0.1:43211/__cindy/${TOKEN}`;
    let count = 0;
    const start = vi.fn(async () => {
      count += 1;
      return count === 1 ? { url: BOOTSTRAP_URL, close: close1 } : { url: url2, close: close2 };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP });
      return null;
    }

    state.appState = 'background';
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(start).not.toHaveBeenCalled();
    expect(latest.source).toBeUndefined();

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(latest.source).toEqual({ uri: BOOTSTRAP_URL });

    await act(async () => {
      emitAppState('background');
      await Promise.resolve();
    });
    expect(close1).toHaveBeenCalledTimes(1);
    expect(latest.source).toBeUndefined();

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.source).toEqual({ uri: url2 });

    act(() => latest.markLoaded('http://127.0.0.1:43211/index.html'));
    expect(close2).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitAppState('background');
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.source).toEqual({ uri: url2 });
  });

  it('discards an in-flight handle if the app enters background before start resolves', async () => {
    const deferred = createDeferred<{ url: string; close(): Promise<void> }>();
    const close1 = vi.fn(async () => undefined);
    const close2 = vi.fn(async () => undefined);
    const url2 = `http://127.0.0.1:43212/__cindy/${TOKEN}`;
    let count = 0;
    const start = vi.fn(() => {
      count += 1;
      return count === 1 ? deferred.promise : Promise.resolve({ url: url2, close: close2 });
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP });
      return null;
    }

    act(() => root.render(<Harness />));
    act(() => emitAppState('background'));

    await act(async () => {
      deferred.resolve({ url: BOOTSTRAP_URL, close: close1 });
      await deferred.promise;
    });
    expect(close1).toHaveBeenCalledTimes(1);
    expect(latest.source).toBeUndefined();

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.source).toEqual({ uri: url2 });
  });

  it('recovers from background onError and exhausts bounded retries on foreground loopback error without inline fallback', async () => {
    vi.useFakeTimers();
    const closes = [vi.fn(async () => undefined), vi.fn(async () => undefined), vi.fn(async () => undefined), vi.fn(async () => undefined)];
    const urls = [
      BOOTSTRAP_URL,
      `http://127.0.0.1:43213/__cindy/${TOKEN}`,
      `http://127.0.0.1:43214/__cindy/${TOKEN}`,
      `http://127.0.0.1:43215/__cindy/${TOKEN}`,
    ];
    let count = 0;
    const onFailure = vi.fn();
    const start = vi.fn(async () => {
      const idx = count;
      count += 1;
      return { url: urls[idx]!, close: closes[idx]! };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, {
        csp: HTML_PREVIEW_CSP,
        baseUrl: 'about:blank',
        onFailure,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(latest.source).toEqual({ uri: urls[0] });

    state.appState = 'background';
    act(() => {
      latest.markLoaded(DOCUMENT_URL);
      expect(latest.markLoadError({ url: DOCUMENT_URL, code: -6, description: 'ERR_CONNECTION_REFUSED' })).toBe(true);
      emitAppState('background');
    });
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(latest.source).toBeUndefined();
    expect(latest.failed).toBe(false);

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.source).toEqual({ uri: urls[1] });

    expect(latest.markLoadError({ url: 'https://cdn.example.com/missing.png', statusCode: 404 })).toBe(false);
    expect(latest.source).toEqual({ uri: urls[1] });

    act(() => {
      expect(latest.markLoadError({ url: urls[1], code: -6, description: 'ERR_CONNECTION_REFUSED' })).toBe(true);
    });
    expect(closes[1]).toHaveBeenCalledTimes(1);
    expect(latest.pending).toBe(true);
    expect(latest.source).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(latest.source).toEqual({ uri: urls[2] });

    act(() => {
      expect(latest.markLoadError({ url: urls[2], code: -6, description: 'ERR_CONNECTION_REFUSED' })).toBe(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(latest.source).toEqual({ uri: urls[3] });

    act(() => {
      expect(latest.markLoadError({ url: urls[3], code: -6, description: 'ERR_CONNECTION_REFUSED' })).toBe(true);
    });
    expect(closes[3]).toHaveBeenCalledTimes(1);
    expect(latest.source).toBeUndefined();
    expect(latest.failed).toBe(true);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html load failed',
      expect.objectContaining({ chars: LARGE_TEXT.length, attempts: 3, code: -6 }),
    );
  });

  it('ignores URL-less and stale-attempt callbacks after background resume while keeping inline URL-less loadEnd intact', async () => {
    const close1 = vi.fn(async () => undefined);
    const close2 = vi.fn(async () => {
      throw new Error('CLOSE_FAILED');
    });
    const url2 = `http://127.0.0.1:43210/__cindy/${TOKEN}`;
    let count = 0;
    const start = vi.fn(async () => {
      count += 1;
      return count === 1 ? { url: BOOTSTRAP_URL, close: close1 } : { url: url2, close: close2 };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness({ html }: { html: string }) {
      latest = useAndroidLargeHtmlSource(html, { csp: HTML_PREVIEW_CSP, baseUrl: 'about:blank' });
      return null;
    }

    await act(async () => {
      root.render(<Harness html={LARGE_TEXT} />);
      await Promise.resolve();
    });
    const first = latest;
    expect(first.source).toEqual({ uri: BOOTSTRAP_URL });

    await act(async () => {
      emitAppState('background');
      await Promise.resolve();
    });
    expect(close1).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    const second = latest;
    expect(second.source).toEqual({ uri: url2 });

    const onDocumentLoaded = vi.fn();
    const onUnhandledError = vi.fn();
    act(() => {
      expect(first.handleLoadEnd({ nativeEvent: {} }, onDocumentLoaded)).toBe(false);
      expect(first.handleLoadEnd({ nativeEvent: { url: DOCUMENT_URL } }, onDocumentLoaded)).toBe(false);
      expect(second.handleLoadEnd({ nativeEvent: {} }, onDocumentLoaded)).toBe(false);
      expect(second.handleLoadEnd({ nativeEvent: { url: '' } }, onDocumentLoaded)).toBe(false);
      second.markLoaded();
      second.markLoaded('');
      first.handleError({ nativeEvent: { code: -6, description: 'STALE_NO_URL' } }, onUnhandledError);
      first.handleHttpError({ nativeEvent: { statusCode: 500, description: 'STALE_HTTP' } }, onUnhandledError);
    });
    expect(close2).not.toHaveBeenCalled();
    expect(onDocumentLoaded).not.toHaveBeenCalled();
    expect(onUnhandledError).not.toHaveBeenCalled();
    expect(latest.source).toEqual({ uri: url2 });

    await act(async () => {
      expect(second.handleLoadEnd({ nativeEvent: { url: DOCUMENT_URL } }, onDocumentLoaded)).toBe(true);
      await Promise.resolve();
    });
    expect(onDocumentLoaded).toHaveBeenCalledTimes(1);
    expect(close2).toHaveBeenCalledTimes(1);
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html cleanup failed',
      expect.objectContaining({ stage: 'close', error: 'CLOSE_FAILED' }),
    );

    act(() => root.render(<Harness html="<p>small</p>" />));
    const inlineLoaded = vi.fn();
    act(() => {
      expect(latest.handleLoadEnd({ nativeEvent: {} }, inlineLoaded)).toBe(true);
    });
    expect(inlineLoaded).toHaveBeenCalledTimes(1);
  });
});

describe('Android large HTML WebView readers integration', () => {
  it('HtmlFileReader loads large HTML via loopback with CSP and navigation guards, and calls onFailure without inline fallback', async () => {
    const close = vi.fn(async () => undefined);
    const onFailure = vi.fn();
    const start = vi.fn(async () => ({ url: BOOTSTRAP_URL, close }));
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<HtmlFileReader html={`<p>${LARGE_TEXT}</p>`} onFailure={onFailure} />);
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledWith(expect.stringContaining(LARGE_TEXT), HTML_PREVIEW_CSP, expect.any(AbortSignal));
    const props = state.webviewProps[state.webviewProps.length - 1]!;
    expect(props.source).toEqual({ uri: BOOTSTRAP_URL });
    expect(props.allowFileAccess).toBe(false);
    expect(props.setSupportMultipleWindows).toBe(false);
    expect(props.mediaCapturePermissionGrantType).toBe('deny');
    expect(props.originWhitelist).toEqual(['*']);

    const shouldStart = props.onShouldStartLoadWithRequest as (req: ShouldStartLoadRequest) => boolean;
    expect(shouldStart(navRequest(BOOTSTRAP_URL))).toBe(true);
    expect(shouldStart(navRequest(DOCUMENT_URL))).toBe(true);
    expect(shouldStart(navRequest('https://example.com'))).toBe(false);

    const onLoadEnd = props.onLoadEnd as (event: { nativeEvent: { url: string } }) => void;
    act(() => onLoadEnd({ nativeEvent: { url: BOOTSTRAP_URL } }));
    expect(close).not.toHaveBeenCalled();

    act(() => onLoadEnd({ nativeEvent: { url: DOCUMENT_URL } }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(shouldStart(navRequest(`${DOCUMENT_URL}#section`))).toBe(true);
    expect(shouldStart(navRequest(DOCUMENT_URL))).toBe(false);
    expect(onFailure).not.toHaveBeenCalled();

    setAndroidLargeHtmlTestAdapter({
      isAvailable: () => true,
      start: vi.fn(async () => {
        throw new Error('PREVIEW_DISK_FULL');
      }),
    });
    state.webviewProps.length = 0;
    await act(async () => {
      root.render(<HtmlFileReader html={`<div>${LARGE_TEXT}</div>`} onFailure={onFailure} />);
      await Promise.resolve();
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(state.webviewProps).toHaveLength(0);
  });

  it('MarkdownFileReader serves large Markdown via loopback without leaking loopback URLs to Linking', async () => {
    const close = vi.fn(async () => undefined);
    const start = vi.fn(async () => ({ url: BOOTSTRAP_URL, close }));
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<MarkdownFileReader markdown={LARGE_TEXT} onFailure={() => undefined} />);
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledWith(
      expect.stringContaining('id="xdt-content"'),
      expect.stringContaining('img-src data: https: http:'),
      expect.any(AbortSignal),
    );
    const props = state.webviewProps[state.webviewProps.length - 1]!;
    expect(props.source).toEqual({ uri: BOOTSTRAP_URL });
    expect(props.allowFileAccess).toBe(false);
    expect(props.originWhitelist).toEqual(['about:blank', 'http://127.0.0.1:43210']);

    const shouldStart = props.onShouldStartLoadWithRequest as (req: ShouldStartLoadRequest) => boolean;
    expect(shouldStart(navRequest(BOOTSTRAP_URL))).toBe(true);
    expect(shouldStart(navRequest(DOCUMENT_URL))).toBe(true);
    expect(shouldStart(navRequest('http://127.0.0.1:43210/secret'))).toBe(false);
    expect(state.openURL).not.toHaveBeenCalled();

    expect(shouldStart(navRequest('https://example.com/docs'))).toBe(false);
    expect(state.openURL).toHaveBeenCalledWith('https://example.com/docs');

    const onLoadEnd = props.onLoadEnd as (event: { nativeEvent: { url: string } }) => void;
    act(() => onLoadEnd({ nativeEvent: { url: DOCUMENT_URL } }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('MobileMailHtmlPreview serves large email HTML via loopback, closes on load, and shows retryable notice on failure', async () => {
    const close = vi.fn(async () => undefined);
    let shouldFail = false;
    const start = vi.fn(async () => {
      if (shouldFail) throw new Error('PREVIEW_DISK_FULL');
      return { url: BOOTSTRAP_URL, close };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<MobileMailHtmlPreview html={`<p>${LARGE_TEXT}</p>`} deviceId="dev-1" />);
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledWith(
      expect.stringContaining(LARGE_TEXT),
      "default-src 'none'; script-src 'none'; img-src data: cindy-media:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
      expect.any(AbortSignal),
    );
    const props = state.webviewProps[state.webviewProps.length - 1]!;
    expect(props.source).toEqual({ uri: BOOTSTRAP_URL });
    expect(props.allowFileAccess).toBe(false);

    const shouldStart = props.onShouldStartLoadWithRequest as (req: ShouldStartLoadRequest) => boolean;
    expect(shouldStart(navRequest(BOOTSTRAP_URL))).toBe(true);
    expect(shouldStart(navRequest(DOCUMENT_URL))).toBe(true);
    expect(shouldStart(navRequest('https://evil.example'))).toBe(false);

    const onLoadEnd = props.onLoadEnd as (event: { nativeEvent: { url: string } }) => void;
    act(() => onLoadEnd({ nativeEvent: { url: DOCUMENT_URL } }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(state.injectJavaScript).toHaveBeenCalled();

    shouldFail = true;
    state.webviewProps.length = 0;
    await act(async () => {
      root.render(<MobileMailHtmlPreview html={`<div>${LARGE_TEXT}</div>`} deviceId="dev-1" />);
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="plugin-notice"]')).not.toBeNull();
    expect(host.textContent).toContain('files.preview.readFailed');
    expect(state.webviewProps).toHaveLength(0);

    shouldFail = false;
    const retryButton = host.querySelector('button')!;
    await act(async () => {
      retryButton.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="plugin-notice"]')).toBeNull();
    expect(state.webviewProps[state.webviewProps.length - 1]!.source).toEqual({ uri: BOOTSTRAP_URL });
  });

  it('DiagramDocumentPreview serves large draw.io HTML via loopback with blob CSP and closes on load', async () => {
    const deferred = createDeferred<{ url: string; close(): Promise<void> }>();
    const close = vi.fn(async () => undefined);
    const start = vi.fn(() => deferred.promise);
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });
    state.drawioRuntime = `var GraphViewer = { createViewerForElement: function() {} }; var pad = "${LARGE_TEXT}";`;

    act(() => {
      root.render(<DiagramDocumentPreview name="arch.drawio" source="<mxGraphModel />" />);
    });
    expect(host.querySelector('[data-testid="activity-indicator"]')).not.toBeNull();
    expect(state.webviewProps).toHaveLength(0);

    await act(async () => {
      deferred.resolve({ url: BOOTSTRAP_URL, close });
      await deferred.promise;
    });

    expect(start).toHaveBeenCalledWith(
      expect.stringContaining('GraphViewer.createViewerForElement'),
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:",
      expect.any(AbortSignal),
    );
    const props = state.webviewProps[state.webviewProps.length - 1]!;
    expect(props.source).toEqual({ uri: BOOTSTRAP_URL });
    expect(props.allowFileAccess).toBe(false);
    expect(props.originWhitelist).toEqual(['about:*', 'http://127.0.0.1:43210']);

    const shouldStart = props.onShouldStartLoadWithRequest as (req: ShouldStartLoadRequest) => boolean;
    expect(shouldStart(navRequest(BOOTSTRAP_URL))).toBe(true);
    expect(shouldStart(navRequest(DOCUMENT_URL))).toBe(true);
    expect(shouldStart(navRequest('https://evil.example'))).toBe(false);

    const onLoadEnd = props.onLoadEnd as (event: { nativeEvent: { url: string } }) => void;
    act(() => onLoadEnd({ nativeEvent: { url: DOCUMENT_URL } }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('DiagramDocumentPreview survives both background callback orders and stale-port errors without trapping readFailed', async () => {
    const close1 = vi.fn(async () => undefined);
    const close2 = vi.fn(async () => undefined);
    const close3 = vi.fn(async () => undefined);
    const url2 = `http://127.0.0.1:43214/__cindy/${TOKEN}`;
    const url3 = `http://127.0.0.1:43215/__cindy/${TOKEN}`;
    const pendingThird = createDeferred<{ url: string; close(): Promise<void> }>();
    let count = 0;
    const start = vi.fn(() => {
      count += 1;
      if (count === 1) return Promise.resolve({ url: BOOTSTRAP_URL, close: close1 });
      if (count === 2) return Promise.resolve({ url: url2, close: close2 });
      return pendingThird.promise;
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });
    state.drawioRuntime = `var GraphViewer = { createViewerForElement: function() {} }; var pad = "${LARGE_TEXT}";`;

    await act(async () => {
      root.render(<DiagramDocumentPreview name="arch.drawio" source="<mxGraphModel />" />);
      await Promise.resolve();
    });

    const firstProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(firstProps.source).toEqual({ uri: BOOTSTRAP_URL });

    state.appState = 'background';
    act(() => {
      (firstProps.onLoadEnd as (e: { nativeEvent: { url: string; code?: number } }) => void)({
        nativeEvent: { url: DOCUMENT_URL },
      });
      (firstProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
        nativeEvent: { url: DOCUMENT_URL, code: -6, description: 'ERR_CONNECTION_REFUSED' },
      });
      emitAppState('background');
    });
    expect(host.textContent).not.toContain('files.preview.readFailed');
    expect(host.querySelector('[data-testid="activity-indicator"]')).not.toBeNull();

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    const secondProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(secondProps.source).toEqual({ uri: url2 });

    act(() => {
      emitAppState('background');
    });
    expect(host.querySelector('[data-testid="activity-indicator"]')).not.toBeNull();

    act(() => {
      (secondProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
        nativeEvent: { url: 'http://127.0.0.1:43214/index.html', code: -6, description: 'ERR_CONNECTION_REFUSED' },
      });
      (secondProps.onError as (e: { nativeEvent: { code: number; description: string } }) => void)({
        nativeEvent: { code: -6, description: 'ERR_CONNECTION_REFUSED' },
      });
    });
    expect(host.textContent).not.toContain('files.preview.readFailed');

    act(() => {
      emitAppState('active');
      (secondProps.onError as (e: { nativeEvent: { code: number; description: string } }) => void)({
        nativeEvent: { code: -6, description: 'LATE_URL_LESS_FOREGROUND_PENDING_ERROR' },
      });
    });
    expect(host.textContent).not.toContain('files.preview.readFailed');

    await act(async () => {
      pendingThird.resolve({ url: url3, close: close3 });
      await pendingThird.promise;
    });
    const thirdProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(thirdProps.source).toEqual({ uri: url3 });

    act(() => {
      (secondProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
        nativeEvent: { url: 'http://127.0.0.1:43214/index.html', code: -6, description: 'LATE_STALE_ERROR' },
      });
    });
    expect(host.textContent).not.toContain('files.preview.readFailed');
    expect(state.webviewProps[state.webviewProps.length - 1]!.source).toEqual({ uri: url3 });
  });

  it('DiagramDocumentPreview shows retryable readFailed after exhausting loopback retries and recovers on Retry without inline fallback', async () => {
    vi.useFakeTimers();
    let shouldFail = false;
    let port = 43220;
    const start = vi.fn(async () => {
      if (shouldFail) throw new Error('PREVIEW_DISK_FULL');
      port += 1;
      return { url: `http://127.0.0.1:${port}/__cindy/${TOKEN}`, close: vi.fn(async () => undefined) };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });
    state.drawioRuntime = `var GraphViewer = { createViewerForElement: function() {} }; var pad = "${LARGE_TEXT}";`;

    await act(async () => {
      root.render(<DiagramDocumentPreview name="arch.drawio" source="<mxGraphModel />" />);
      await Promise.resolve();
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const currentProps = state.webviewProps[state.webviewProps.length - 1]!;
      const currentUri = (currentProps.source as { uri: string }).uri;
      act(() => {
        (currentProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
          nativeEvent: { url: currentUri, code: -6, description: 'ERR_CONNECTION_REFUSED' },
        });
      });
      if (attempt < 2) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(attempt === 0 ? 150 : 350);
        });
      }
    }

    expect(host.textContent).toContain('files.preview.readFailed');
    for (const rendered of state.webviewProps) {
      expect(rendered.source).not.toHaveProperty('html');
    }

    const retryButton = host.querySelector('button')!;
    await act(async () => {
      retryButton.click();
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain('files.preview.readFailed');
    expect(state.webviewProps[state.webviewProps.length - 1]!.source).toEqual({
      uri: expect.stringContaining('http://127.0.0.1:'),
    });

    shouldFail = true;
    state.drawioRuntime = 'var GraphViewer = { createViewerForElement: function() {} };';
    await act(async () => {
      root.render(<DiagramDocumentPreview key="tiny" name="tiny.drawio" source="<mxGraphModel />" />);
      await Promise.resolve();
    });
    const tinyProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(tinyProps.source).toEqual({ html: expect.stringContaining('GraphViewer.createViewerForElement') });
    act(() => {
      (tinyProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
        nativeEvent: { url: 'about:blank', code: -1, description: 'INLINE_FAIL' },
      });
    });
    expect(host.textContent).toContain('files.preview.readFailed');
  });

  it('ignores error onLoadEnd events and external image onHttpError while reporting failure after loopback onHttpError retries', async () => {
    vi.useFakeTimers();
    const closes = [vi.fn(async () => undefined), vi.fn(async () => undefined), vi.fn(async () => undefined)];
    let idx = 0;
    const onFailure = vi.fn();
    const start = vi.fn(async () => {
      const current = idx;
      idx += 1;
      return { url: `http://127.0.0.1:${43230 + current}/__cindy/${TOKEN}`, close: closes[current]! };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<MarkdownFileReader markdown={LARGE_TEXT} onFailure={onFailure} />);
      await Promise.resolve();
    });

    const firstProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(firstProps.source).toEqual({ uri: `http://127.0.0.1:43230/__cindy/${TOKEN}` });

    act(() => {
      (firstProps.onLoadEnd as (e: { nativeEvent: { url: string; code?: number } }) => void)({
        nativeEvent: { url: 'http://127.0.0.1:43230/index.html', code: -6 },
      });
    });
    expect(closes[0]).not.toHaveBeenCalled();

    act(() => {
      (firstProps.onHttpError as (e: { nativeEvent: { url: string; statusCode: number } }) => void)({
        nativeEvent: { url: 'https://cdn.example.com/missing.png', statusCode: 404 },
      });
    });
    expect(closes[0]).not.toHaveBeenCalled();
    expect(state.webviewProps[state.webviewProps.length - 1]!.source).toEqual({
      uri: `http://127.0.0.1:43230/__cindy/${TOKEN}`,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const props = state.webviewProps[state.webviewProps.length - 1]!;
      act(() => {
        (props.onHttpError as (e: { nativeEvent: { url: string; statusCode: number; description?: string } }) => void)({
          nativeEvent: { url: `http://127.0.0.1:${43230 + attempt}/index.html`, statusCode: 403, description: 'Forbidden' },
        });
      });
      if (attempt < 2) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(attempt === 0 ? 150 : 350);
        });
      }
    }

    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(closes[1]).toHaveBeenCalledTimes(1);
    expect(closes[2]).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
    for (const rendered of state.webviewProps) {
      expect(rendered.source).not.toHaveProperty('html');
    }
  });
});
