// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  appState: 'active' as string,
  appStateListeners: new Set<(next: string) => void>(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    get currentState() {
      return state.appState;
    },
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.appStateListeners.add(listener);
      return {
        remove: () => {
          state.appStateListeners.delete(listener);
        },
      };
    },
  },
}));

vi.mock('@/debug/mobileDebugLog', () => ({
  mobileDebugLog: vi.fn(),
}));

import {
  ANDROID_LARGE_HTML_MIN_CHARS,
  setAndroidLargeHtmlTestAdapter,
  useAndroidLargeHtmlSource,
  type AndroidLargeHtmlResult,
} from '@/session/androidLargeHtmlSource';

const LARGE_HTML = 'a'.repeat(ANDROID_LARGE_HTML_MIN_CHARS);
const TEST_CSP = "default-src 'none'; img-src data: https: http:";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useAndroidLargeHtmlSource subresource, post-load, and replaceState guards', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    state.appState = 'active';
    state.appStateListeners.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    setAndroidLargeHtmlTestAdapter(null);
    vi.useRealTimers();
  });

  function renderHook(onFailure: () => void): { current: AndroidLargeHtmlResult | null } {
    const holder: { current: AndroidLargeHtmlResult | null } = { current: null };
    function Harness() {
      holder.current = useAndroidLargeHtmlSource(LARGE_HTML, {
        csp: TEST_CSP,
        onFailure,
      });
      return null;
    }
    return Object.assign(holder, { Harness });
  }

  it('ignores same-origin non-document errors such as /favicon.ico 404 while loading', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const bootstrapUrl = `http://127.0.0.1:4321/__cindy/${'a'.repeat(48)}`;
    const start = vi.fn().mockResolvedValue({ url: bootstrapUrl, close });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    const onFailure = vi.fn();
    const onUnhandled = vi.fn();
    const onDocumentLoaded = vi.fn();
    let latest: AndroidLargeHtmlResult | null = null;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_HTML, { csp: TEST_CSP, onFailure });
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await Promise.resolve();
    });

    expect(latest!.source).toEqual({ uri: bootstrapUrl });
    expect(start).toHaveBeenCalledTimes(1);

    await act(async () => {
      latest!.handleHttpError(
        { nativeEvent: { url: 'http://127.0.0.1:4321/favicon.ico', statusCode: 404 } },
        onUnhandled,
      );
      latest!.handleHttpError(
        { nativeEvent: { url: 'http://127.0.0.1:4321/missing.png', statusCode: 404 } },
        onUnhandled,
      );
      latest!.handleError(
        { nativeEvent: { url: 'http://127.0.0.1:4321/favicon.ico', code: -6 } },
        onUnhandled,
      );
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(onUnhandled).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(latest!.source).toEqual({ uri: bootstrapUrl });
    expect(latest!.failed).toBe(false);

    await act(async () => {
      const completed = latest!.handleLoadEnd(
        { nativeEvent: { url: 'http://127.0.0.1:4321/index.html' } },
        onDocumentLoaded,
      );
      expect(completed).toBe(true);
    });

    expect(onDocumentLoaded).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('ignores late same-origin and url-less errors after onLoadEnd has settled', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const bootstrapUrl = `http://127.0.0.1:4322/__cindy/${'b'.repeat(48)}`;
    const start = vi.fn().mockResolvedValue({ url: bootstrapUrl, close });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    const onFailure = vi.fn();
    const onUnhandled = vi.fn();
    let latest: AndroidLargeHtmlResult | null = null;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_HTML, { csp: TEST_CSP, onFailure });
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await Promise.resolve();
    });

    await act(async () => {
      expect(
        latest!.handleLoadEnd({ nativeEvent: { url: 'http://127.0.0.1:4322/index.html' } }),
      ).toBe(true);
    });
    expect(close).toHaveBeenCalledTimes(1);

    await act(async () => {
      latest!.handleHttpError(
        { nativeEvent: { url: 'http://127.0.0.1:4322/favicon.ico', statusCode: 404 } },
        onUnhandled,
      );
      latest!.handleError(
        { nativeEvent: { url: 'http://127.0.0.1:4322/index.html', code: -6 } },
        onUnhandled,
      );
      latest!.handleError(
        { nativeEvent: { code: -6, description: 'net::ERR_CONNECTION_REFUSED' } },
        onUnhandled,
      );
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(onUnhandled).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(latest!.source).toEqual({ uri: bootstrapUrl });
    expect(latest!.failed).toBe(false);
    expect(latest!.pending).toBe(false);
  });

  it('still retries and fails on main-document and url-less errors before load settles', async () => {
    const closes = [
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(undefined),
    ];
    const urls = [
      `http://127.0.0.1:4331/__cindy/${'c'.repeat(48)}`,
      `http://127.0.0.1:4332/__cindy/${'d'.repeat(48)}`,
      `http://127.0.0.1:4333/__cindy/${'e'.repeat(48)}`,
    ];
    let index = 0;
    const start = vi.fn().mockImplementation(async () => {
      const i = index++;
      return { url: urls[i]!, close: closes[i]! };
    });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    const onFailure = vi.fn();
    let latest: AndroidLargeHtmlResult | null = null;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_HTML, { csp: TEST_CSP, onFailure });
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await Promise.resolve();
    });
    expect(latest!.source).toEqual({ uri: urls[0] });

    await act(async () => {
      latest!.handleHttpError({
        nativeEvent: { url: 'http://127.0.0.1:4331/index.html', statusCode: 403 },
      });
    });
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(latest!.pending).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(latest!.source).toEqual({ uri: urls[1] });

    await act(async () => {
      latest!.handleHttpError({
        nativeEvent: { url: urls[1], statusCode: 500 },
      });
    });
    expect(closes[1]).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(latest!.source).toEqual({ uri: urls[2] });

    await act(async () => {
      latest!.handleError({
        nativeEvent: { code: -6, description: 'net::ERR_CONNECTION_REFUSED' },
      });
    });
    expect(closes[2]).toHaveBeenCalledTimes(1);
    expect(latest!.failed).toBe(true);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('forwards external non-loopback errors to onUnhandledError without closing loopback', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const bootstrapUrl = `http://127.0.0.1:4323/__cindy/${'f'.repeat(48)}`;
    const start = vi.fn().mockResolvedValue({ url: bootstrapUrl, close });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    const onFailure = vi.fn();
    const onUnhandled = vi.fn();
    let latest: AndroidLargeHtmlResult | null = null;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_HTML, { csp: TEST_CSP, onFailure });
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await Promise.resolve();
    });

    await act(async () => {
      latest!.handleError(
        { nativeEvent: { url: 'https://cdn.example.com/pic.png', code: -2 } },
        onUnhandled,
      );
    });

    expect(onUnhandled).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(latest!.source).toEqual({ uri: bootstrapUrl });
  });

  it('settles and releases loopback when onLoadEnd reflects same-origin history.replaceState', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const bootstrapUrl = `http://127.0.0.1:4324/__cindy/${'1'.repeat(48)}`;
    const start = vi.fn().mockResolvedValue({ url: bootstrapUrl, close });
    setAndroidLargeHtmlTestAdapter({ isAvailable: () => true, start });

    const onFailure = vi.fn();
    const onDocumentLoaded = vi.fn();
    let latest: AndroidLargeHtmlResult | null = null;
    function Harness() {
      latest = useAndroidLargeHtmlSource(LARGE_HTML, { csp: TEST_CSP, onFailure });
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await Promise.resolve();
    });

    await act(async () => {
      expect(latest!.handleLoadEnd({ nativeEvent: { url: bootstrapUrl } }, onDocumentLoaded)).toBe(false);
      expect(
        latest!.handleLoadEnd({ nativeEvent: { url: 'http://127.0.0.1:9999/dashboard' } }, onDocumentLoaded),
      ).toBe(false);
      expect(
        latest!.handleLoadEnd(
          { nativeEvent: { url: 'http://127.0.0.1:4324/dashboard?tab=1' } },
          onDocumentLoaded,
        ),
      ).toBe(true);
    });

    expect(onDocumentLoaded).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
