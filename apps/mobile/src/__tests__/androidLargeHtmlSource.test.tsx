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
  PluginNotice: ({ title }: { title: string }) => createElement('div', { 'data-testid': 'plugin-notice' }, title),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock('@/theme', () => ({
  lineHeight: { bodyRelaxed: 24 },
  spacing: { lg: 16 },
  textStyles: { body: {} },
  useTheme: () => ({
    mode: 'light',
    colors: {
      border: '#ddd',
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
    },
  }),
}));

vi.mock('@/theme/tokens', () => ({
  lightColors: {
    border: '#ddd',
    surface: '#fff',
    surfaceChip: '#eee',
    textPrimary: '#111',
    textSecondary: '#666',
  },
  lineHeight: { bodyRelaxed: 24 },
  spacing: { lg: 16 },
  typeScale: { body: 15 },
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
  ANDROID_LARGE_HTML_MIN_CHARS,
  setAndroidLargeHtmlTestAdapter,
  useAndroidLargeHtmlSource,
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
    expect(isAndroidLargeHtmlAllowedUrl(DOCUMENT_URL, BOOTSTRAP_URL, true)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(BOOTSTRAP_URL, BOOTSTRAP_URL, true)).toBe(false);
    expect(isAndroidLargeHtmlAllowedUrl(`${DOCUMENT_URL}?x=1#anchor`, BOOTSTRAP_URL, true)).toBe(false);

    expect(interceptHtmlNavigation(navRequest(BOOTSTRAP_URL), false, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(DOCUMENT_URL), false, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(`${DOCUMENT_URL}#top`), true, BOOTSTRAP_URL)).toBe(true);
    expect(interceptHtmlNavigation(navRequest(DOCUMENT_URL), true, BOOTSTRAP_URL)).toBe(false);
    expect(interceptHtmlNavigation(navRequest('https://example.com'), false, BOOTSTRAP_URL)).toBe(false);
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
    expect(start).toHaveBeenCalledWith(LARGE_TEXT, HTML_PREVIEW_CSP);

    await act(async () => {
      deferred.resolve({ url: BOOTSTRAP_URL, close });
      await deferred.promise;
    });

    const resolvedSource = latest.source;
    expect(resolvedSource).toEqual({ uri: BOOTSTRAP_URL });
    expect(latest.bootstrapUrl).toBe(BOOTSTRAP_URL);
    expect(latest.origin).toBe('http://127.0.0.1:43210');
    expect(latest.pending).toBe(false);

    act(() => root.render(<Harness html={LARGE_TEXT} />));
    expect(latest.source).toBe(resolvedSource);

    act(() => latest.markLoaded(BOOTSTRAP_URL));
    expect(close).not.toHaveBeenCalled();

    act(() => latest.markLoaded(DOCUMENT_URL));
    expect(close).toHaveBeenCalledTimes(1);

    act(() => latest.markLoaded(DOCUMENT_URL));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes late-resolving server when unmounted before startup finishes', async () => {
    const deferred = createDeferred<{ url: string; close(): Promise<void> }>();
    const close = vi.fn(async () => undefined);
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start: () => deferred.promise });

    function Harness() {
      useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP });
      return null;
    }

    act(() => root.render(<Harness />));
    act(() => root.unmount());

    await act(async () => {
      deferred.resolve({ url: BOOTSTRAP_URL, close });
      await deferred.promise;
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('logs a warning and falls back to inline source when foreground startup fails', async () => {
    const start = vi.fn(async () => {
      throw new Error('PREVIEW_DISK_FULL');
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP, baseUrl: 'about:blank' });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    expect(latest.source).toEqual({ baseUrl: 'about:blank', html: LARGE_TEXT });
    expect(latest.bootstrapUrl).toBeUndefined();
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html preview fallback',
      expect.objectContaining({ chars: LARGE_TEXT.length }),
    );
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

  it('keeps inline fallback stable across background and foreground transitions', async () => {
    const start = vi.fn(async () => {
      throw new Error('PREVIEW_DISK_FULL');
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP, baseUrl: 'about:blank' });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    const fallbackSource = latest.source;
    expect(fallbackSource).toEqual({ baseUrl: 'about:blank', html: LARGE_TEXT });
    expect(start).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitAppState('background');
      await Promise.resolve();
    });
    expect(latest.source).toBe(fallbackSource);

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    expect(latest.source).toBe(fallbackSource);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('recovers from Android onReceivedError mid-load during backgrounding and falls back on foreground loopback error', async () => {
    const close1 = vi.fn(async () => undefined);
    const close2 = vi.fn(async () => undefined);
    const url2 = `http://127.0.0.1:43213/__cindy/${TOKEN}`;
    let count = 0;
    const start = vi.fn(async () => {
      count += 1;
      return count === 1 ? { url: BOOTSTRAP_URL, close: close1 } : { url: url2, close: close2 };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    let latest!: AndroidLargeHtmlResult;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_TEXT, { csp: HTML_PREVIEW_CSP, baseUrl: 'about:blank' });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(latest.source).toEqual({ uri: BOOTSTRAP_URL });

    state.appState = 'background';
    act(() => {
      latest.markLoaded(DOCUMENT_URL);
      expect(latest.markLoadError({ url: DOCUMENT_URL, code: -6, description: 'ERR_CONNECTION_REFUSED' })).toBe(true);
      emitAppState('background');
    });
    expect(close1).toHaveBeenCalledTimes(1);
    expect(latest.source).toBeUndefined();

    await act(async () => {
      emitAppState('active');
      await Promise.resolve();
    });
    expect(start).toHaveBeenCalledTimes(2);
    expect(latest.source).toEqual({ uri: url2 });

    expect(latest.markLoadError({ url: 'https://cdn.example.com/missing.png', statusCode: 404 })).toBe(false);
    expect(latest.source).toEqual({ uri: url2 });

    act(() => {
      expect(latest.markLoadError({ url: url2, code: -6, description: 'ERR_CONNECTION_REFUSED' })).toBe(true);
    });
    expect(close2).toHaveBeenCalledTimes(1);
    expect(latest.source).toEqual({ baseUrl: 'about:blank', html: LARGE_TEXT });
    expect(state.debugLog).toHaveBeenCalledWith(
      'warn',
      'files',
      'android large html load fallback',
      expect.objectContaining({ chars: LARGE_TEXT.length, code: -6 }),
    );
  });
});

describe('Android large HTML WebView readers integration', () => {
  it('HtmlFileReader loads large HTML via loopback with CSP and navigation guards', async () => {
    const close = vi.fn(async () => undefined);
    const start = vi.fn(async () => ({ url: BOOTSTRAP_URL, close }));
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<HtmlFileReader html={`<p>${LARGE_TEXT}</p>`} onFailure={() => undefined} />);
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledWith(expect.stringContaining(LARGE_TEXT), HTML_PREVIEW_CSP);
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
      expect.stringContaining("img-src data: https: http:"),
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

  it('MobileMailHtmlPreview serves large email HTML via loopback and closes server on load', async () => {
    const close = vi.fn(async () => undefined);
    const start = vi.fn(async () => ({ url: BOOTSTRAP_URL, close }));
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<MobileMailHtmlPreview html={`<p>${LARGE_TEXT}</p>`} deviceId="dev-1" />);
      await Promise.resolve();
    });

    expect(start).toHaveBeenCalledWith(
      expect.stringContaining(LARGE_TEXT),
      "default-src 'none'; script-src 'none'; img-src data: cindy-media:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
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

  it('DiagramDocumentPreview resumes on background loopback onError and falls back on foreground loopback onError without trapping readFailed', async () => {
    const close1 = vi.fn(async () => undefined);
    const close2 = vi.fn(async () => undefined);
    const url2 = `http://127.0.0.1:43214/__cindy/${TOKEN}`;
    let count = 0;
    const start = vi.fn(async () => {
      count += 1;
      return count === 1 ? { url: BOOTSTRAP_URL, close: close1 } : { url: url2, close: close2 };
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
    const resumedProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(resumedProps.source).toEqual({ uri: url2 });

    act(() => {
      (resumedProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
        nativeEvent: { url: url2, code: -6, description: 'ERR_CONNECTION_REFUSED' },
      });
    });
    expect(host.textContent).not.toContain('files.preview.readFailed');
    const fallbackProps = state.webviewProps[state.webviewProps.length - 1]!;
    expect(fallbackProps.source).toEqual({ html: expect.stringContaining('GraphViewer.createViewerForElement') });

    act(() => {
      (fallbackProps.onError as (e: { nativeEvent: { url: string; code: number; description: string } }) => void)({
        nativeEvent: { url: 'about:blank', code: -1, description: 'INLINE_FAIL' },
      });
    });
    expect(host.textContent).toContain('files.preview.readFailed');
  });

  it('ignores error onLoadEnd events and external image onHttpError while falling back on loopback onHttpError', async () => {
    const close = vi.fn(async () => undefined);
    const start = vi.fn(async () => ({ url: BOOTSTRAP_URL, close }));
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    await act(async () => {
      root.render(<MarkdownFileReader markdown={LARGE_TEXT} onFailure={() => undefined} />);
      await Promise.resolve();
    });

    const props = state.webviewProps[state.webviewProps.length - 1]!;
    expect(props.source).toEqual({ uri: BOOTSTRAP_URL });

    act(() => {
      (props.onLoadEnd as (e: { nativeEvent: { url: string; code?: number } }) => void)({
        nativeEvent: { url: DOCUMENT_URL, code: -6 },
      });
    });
    expect(close).not.toHaveBeenCalled();

    act(() => {
      (props.onHttpError as (e: { nativeEvent: { url: string; statusCode: number } }) => void)({
        nativeEvent: { url: 'https://cdn.example.com/missing.png', statusCode: 404 },
      });
    });
    expect(close).not.toHaveBeenCalled();
    expect(state.webviewProps[state.webviewProps.length - 1]!.source).toEqual({ uri: BOOTSTRAP_URL });

    act(() => {
      (props.onHttpError as (e: { nativeEvent: { url: string; statusCode: number; description?: string } }) => void)({
        nativeEvent: { url: DOCUMENT_URL, statusCode: 403, description: 'Forbidden' },
      });
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(state.webviewProps[state.webviewProps.length - 1]!.source).toEqual({
      html: expect.stringContaining('id="xdt-content"'),
    });
  });
});
