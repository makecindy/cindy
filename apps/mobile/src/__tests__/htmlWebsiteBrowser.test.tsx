// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HtmlWebsiteBrowser } from '@/session/HtmlWebsiteBrowser';

const state = vi.hoisted(() => ({ os: 'ios', failedText: false, chrome: {} as any, web: null as any, inject: vi.fn(), back: vi.fn(), forward: vi.fn(), reload: vi.fn(), alert: vi.fn(), share: vi.fn(async (_content: unknown) => {}), copy: vi.fn(async (_value: string) => {}) }));
vi.mock('react-native', () => ({
  View: ({ children }: any) => children, ActivityIndicator: () => null,
  Platform: { get OS() { return state.os; } }, Alert: { alert: state.alert }, Share: { share: state.share },
  StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
}));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle, useLayoutEffect } = await import('react');
  return { WebView: forwardRef((props: any, ref) => {
    useLayoutEffect(() => {
      state.web = props;
      return () => { state.web = null; };
    }, [props]);
    useImperativeHandle(ref, () => ({ injectJavaScript: state.inject, goBack: state.back, goForward: state.forward, reload: state.reload }));
    return null;
  }) };
});
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-uuid' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: state.copy }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/components/AppText', () => ({ Text: () => { useEffect(() => { state.failedText = true; return () => { state.failedText = false; }; }, []); return null; } }));
vi.mock('@/session/HtmlBrowserChrome', () => ({ HtmlBrowserChrome: (props: any) => { state.chrome = props; return null; } }));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: (insets: unknown) => ({ viewRef: { current: null }, measure() {}, script: 'true;', obscuredContentInsets: insets }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const onReturn = vi.fn();
function mount(snapshotClosed: Promise<void>) {
  root = createRoot(document.createElement('div'));
  act(() => root!.render(createElement(HtmlWebsiteBrowser, {
    visit: { url: 'https://example.com/', snapshotClosed }, insets: { top: 110, bottom: 82, left: 0, right: 0 },
    chrome: { top: 62, bottom: 34, left: 12, right: 150, bottomRight: 12, onClose() {} }, onReturn,
  })));
}
afterEach(() => { act(() => root?.unmount()); root = undefined; state.web = null; state.os = 'ios'; vi.useRealTimers(); vi.clearAllMocks(); });
it('waits for the file server to close before mounting a separate capability-free WebView', async () => {
  let close: () => void = () => {};
  mount(new Promise<void>(resolve => { close = resolve; }));
  expect(state.web).toBeNull();
  await act(async () => close());
  expect(state.web.source).toEqual({ uri: 'https://example.com/' });
  expect(state.web).toMatchObject({ incognito: true, allowFileAccess: false, setSupportMultipleWindows: false, mediaCapturePermissionGrantType: 'deny' });
  expect(state.web.contentInset).toEqual({ top: 110, bottom: 82, left: 0, right: 0 });
  expect(state.web.contentInset).toEqual(state.web.obscuredContentInsets);
  expect(state.web.onShouldStartLoadWithRequest({ url: 'tel:123' })).toBe(false);
});
it('edits the current website and preserves native back/reload semantics', async () => {
  mount(Promise.resolve()); await act(async () => {});
  act(() => state.web.onNavigationStateChange({ url: 'https://example.com/next', canGoBack: true, loading: false }));
  expect(state.chrome.address).toBe('https://example.com/next');
  expect(state.chrome.website).toBe(true);
  expect(state.chrome.right).toBe(150);
  expect(state.chrome.bottomRight).toBe(12);
  state.chrome.onBack(); expect(state.back).toHaveBeenCalledOnce();
  state.chrome.onReload(); expect(state.reload).toHaveBeenCalledOnce();
  expect(state.chrome.onNavigate('javascript:alert(1)')).toBe(false);
  state.inject.mockClear();
  act(() => { expect(state.chrome.onNavigate('example.org')).toBe(true); });
  expect(state.web.source).toEqual({ uri: 'https://example.org/' });
  expect(state.inject).not.toHaveBeenCalled();
  act(() => state.web.onNavigationStateChange({ url: 'https://example.com/next', loading: false }));
  expect(state.chrome.address).toBe('https://example.com/next');
  expect(state.chrome.loading).toBe(true);
  state.chrome.onToggleSource(); expect(onReturn).toHaveBeenCalledOnce();
});
it('does not open a website after file closure fails', async () => {
  mount(Promise.reject(new Error('stop failed'))); await act(async () => {});
  expect(state.web).toBeNull();
  expect(state.chrome.loading).toBe(false);
  state.chrome.onBack(); expect(onReturn).toHaveBeenCalledOnce();
});

it('keeps an address entered while the file server is closing', async () => {
  let close!: () => void;
  mount(new Promise<void>(resolve => { close = resolve; }));
  act(() => state.chrome.onNavigate('example.org/new'));
  expect(state.web).toBeNull();
  await act(async () => close());
  expect(state.web.source.uri).toBe('https://example.org/new');
});
it('can navigate after the renderer terminates', async () => {
  mount(Promise.resolve()); await act(async () => {});
  act(() => state.web.onContentProcessDidTerminate());
  expect(state.chrome.loading).toBe(false);
  act(() => state.chrome.onNavigate('example.org/recover'));
  expect(state.web.source.uri).toBe('https://example.org/recover');
  expect(state.chrome.loading).toBe(true);
});

const hidden = () => [state.web.style].flat(Infinity).some((style: any) => style?.opacity === 0);
it('hides each renderer over the themed backing until its first document loads', async () => {
  mount(Promise.resolve()); await act(async () => {});
  expect(hidden()).toBe(true);
  act(() => state.web.onLoadEnd());
  expect(hidden()).toBe(false);
  act(() => state.web.onNavigationStateChange({ url: 'https://example.com/next', loading: true }));
  expect(hidden()).toBe(false);
  act(() => state.web.onContentProcessDidTerminate());
  act(() => state.chrome.onReload());
  expect(hidden()).toBe(true);
  act(() => state.web.onLoadEnd());
  expect(hidden()).toBe(false);
});

it.each([true, false])('drops the lost website before manual reload (didCrash=%s)', async didCrash => {
  mount(Promise.resolve()); await act(async () => {});
  const old = state.web;
  act(() => old.onRenderProcessGone({ nativeEvent: { didCrash } }));
  expect(state.web).toBeNull();
  expect(state.chrome.loading).toBe(false);
  act(() => state.chrome.onReload());
  expect(state.web.source.uri).toBe('https://example.com/');
  expect(state.reload).not.toHaveBeenCalled();
  act(() => {
    old.onRenderProcessGone();
    old.onNavigationStateChange({ url: 'https://example.org/' });
    old.onLoadEnd();
  });
  expect(state.chrome.address).toBe('https://example.com/');
  expect(hidden()).toBe(true);
});

it('preserves native history while reloading the current address from the address bar', async () => {
  mount(Promise.resolve()); await act(async () => {});
  const url = 'https://example.com/middle';
  act(() => state.web.onNavigationStateChange({ url, canGoBack: true, canGoForward: true, loading: false }));
  act(() => { expect(state.chrome.onNavigate(url)).toBe(true); });
  expect(state.reload).toHaveBeenCalledOnce();
  expect(state.chrome.address).toBe(url);
  expect(state.chrome.loading).toBe(true);
  state.chrome.onBack();
  expect(state.back).toHaveBeenCalledOnce();
  expect(onReturn).not.toHaveBeenCalled();
  expect(state.chrome.canGoForward).toBe(true);
  state.chrome.onForward();
  expect(state.forward).toHaveBeenCalledOnce();
  act(() => state.web.onNavigationStateChange({ url, canGoBack: true, canGoForward: false, loading: false }));
  expect(state.chrome.loading).toBe(false);
  expect(state.chrome.canGoForward).toBe(false);
});

it('still returns to the caller when the first page is reloaded without native history', async () => {
  mount(Promise.resolve()); await act(async () => {});
  const url = 'https://example.com/';
  act(() => state.web.onNavigationStateChange({ url, canGoBack: false, canGoForward: false, loading: false }));
  act(() => { expect(state.chrome.onNavigate('example.com')).toBe(true); });
  state.chrome.onBack();
  expect(onReturn).toHaveBeenCalledOnce();
  expect(state.back).not.toHaveBeenCalled();
  expect(state.chrome.canGoForward).toBe(false);
});

it('keeps a rejected handoff visible after the user enters another website, and still returns to the file', async () => {
  let reject!: (err: Error) => void;
  mount(new Promise<void>((_, fail) => { reject = fail; }));
  await act(async () => reject(new Error('stop failed')));
  expect(state.chrome.loading).toBe(false);
  act(() => { state.chrome.onNavigate('elsewhere.example/next'); });
  expect(state.chrome.loading).toBe(false);
  expect(state.web).toBeNull();
  state.chrome.onBack();
  expect(onReturn).toHaveBeenCalledOnce();
});

it('allows a new address after the Android renderer is lost', async () => {
  mount(Promise.resolve()); await act(async () => {});
  act(() => state.web.onRenderProcessGone({ nativeEvent: { didCrash: false } }));
  expect(state.web).toBeNull();
  act(() => { expect(state.chrome.onNavigate('elsewhere.example/recovered')).toBe(true); });
  expect(state.web.source.uri).toBe('https://elsewhere.example/recovered');
});

const FIRST = 'https://example.com/';
const NEXT = 'https://other.example/page';
const event = (url: string, extra: object = {}) => ({ nativeEvent: { url, title: '', loading: false, canGoBack: false, canGoForward: false, ...extra } });
function start(url: string, extra: object = {}) {
  const value = event(url, extra);
  act(() => { state.web.onLoadStart(value); state.web.onNavigationStateChange(value.nativeEvent); });
}
function finish(url: string, extra: object = {}) {
  const value = event(url, extra);
  act(() => { state.web.onLoadEnd(value); state.web.onNavigationStateChange(value.nativeEvent); });
}
function message(url: string, data: string, loading: boolean) {
  act(() => state.web.onMessage(event(url, { data, loading })));
}
function open(url: string) {
  const postMessage = vi.fn();
  new Function('window', state.web.injectedJavaScriptBeforeContentLoaded)({ webkit: { messageHandlers: { ReactNativeWebView: { postMessage } } } });
  expect(postMessage).toHaveBeenCalledOnce();
  message(url, postMessage.mock.calls[0]![0], true);
}
function answerLoadingCheck(url: string, loading: boolean) {
  state.inject.mockClear();
  act(() => { vi.advanceTimersByTime(500); });
  const posted = state.inject.mock.calls.flatMap(([code]) => {
    const postMessage = vi.fn();
    new Function('window', code)({ webkit: { messageHandlers: { ReactNativeWebView: { postMessage } } } });
    return postMessage.mock.calls.map(([data]) => data as string);
  });
  posted.forEach(data => message(url, data, loading));
  return posted.length;
}
async function mountOpened() {
  vi.useFakeTimers();
  mount(Promise.resolve()); await act(async () => {});
  start(FIRST, { loading: true });
  finish(FIRST);
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false });
}

it('keeps the opened address for display, copy and share until the next page opens', async () => {
  await mountOpened();
  start(NEXT);
  expect(state.chrome).toMatchObject({ title: FIRST, path: FIRST, address: FIRST, loading: true });
  await act(async () => { state.chrome.onCopyPath(); state.chrome.onShare(); });
  expect(state.copy).toHaveBeenCalledWith(FIRST);
  expect(state.share).toHaveBeenCalledWith({ url: FIRST });
  open(NEXT);
  expect(state.chrome).toMatchObject({ title: NEXT, address: NEXT, loading: true });
  finish(NEXT, { canGoBack: true });
  expect(state.chrome).toMatchObject({ address: NEXT, loading: false });
});

it('skips every address of a redirect chain except the page that opens', async () => {
  await mountOpened();
  for (const [url, loading] of [['https://one.example/', false], ['https://two.example/', true], [NEXT, true]] as const) {
    start(url, { loading });
    expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
  }
  open(NEXT);
  finish(NEXT);
  expect(state.chrome).toMatchObject({ address: NEXT, loading: false });
});

it.each(['link', 'typed'])('stops loading and keeps the opened address for a %s navigation without a page', async from => {
  await mountOpened();
  if (from === 'typed') act(() => { state.chrome.onNavigate(NEXT); });
  start(NEXT, { loading: from === 'typed' });
  expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
  expect(answerLoadingCheck(FIRST, true)).toBe(1);
  expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
  expect(answerLoadingCheck(FIRST, false)).toBe(1);
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false });
  expect(answerLoadingCheck(FIRST, false)).toBe(0);
  const source = state.web.source;
  act(() => { state.chrome.onNavigate(NEXT); });
  expect(state.web.source.uri).toBe(NEXT);
  expect(state.web.source).not.toEqual(source);
  expect(state.chrome.loading).toBe(true);
});

it('keeps the opened address after a network error', async () => {
  await mountOpened();
  start(NEXT);
  act(() => { state.web.onError(event(FIRST)); state.web.onLoadEnd(event(FIRST)); });
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false });
  expect(answerLoadingCheck(FIRST, false)).toBe(0);
});

it('ignores page messages and history events while another page is loading', async () => {
  await mountOpened();
  start(NEXT);
  finish(NEXT, { loading: true, canGoBack: true });
  message(NEXT, 'page message', true);
  message(NEXT, '', true);
  expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
});

it('follows back, forward and reload to the opened page', async () => {
  await mountOpened();
  start(NEXT); open(NEXT); finish(NEXT, { canGoBack: true });
  start(FIRST, { loading: true, canGoForward: true });
  expect(state.chrome).toMatchObject({ address: NEXT, loading: true });
  finish(FIRST, { canGoForward: true });
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false, canGoForward: true });
  start(NEXT, { loading: true, canGoBack: true });
  finish(NEXT, { canGoBack: true });
  start(NEXT, { loading: true, canGoBack: true });
  expect(state.chrome).toMatchObject({ address: NEXT, loading: true });
  open(NEXT); finish(NEXT, { canGoBack: true });
  expect(state.chrome).toMatchObject({ address: NEXT, loading: false });
});

it('follows anchors and history changes inside the opened page without loading', async () => {
  await mountOpened();
  finish(`${FIRST}#part`, { canGoBack: true });
  start(`${FIRST}#part`, { canGoBack: true });
  expect(state.chrome).toMatchObject({ address: `${FIRST}#part`, loading: false });
  finish(`${FIRST}route`, { canGoBack: true });
  expect(state.chrome).toMatchObject({ address: `${FIRST}route`, loading: false });
});

it('reports failure when the first page never opens', async () => {
  vi.useFakeTimers();
  mount(Promise.resolve()); await act(async () => {});
  start(FIRST, { loading: true });
  expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
  answerLoadingCheck('', false);
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false });
  expect(state.failedText).toBe(true);
});

it('reloads the opened page after the renderer terminates during another navigation', async () => {
  await mountOpened();
  act(() => { state.chrome.onNavigate(NEXT); });
  start(NEXT, { loading: true });
  act(() => state.web.onContentProcessDidTerminate());
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false });
  act(() => state.chrome.onReload());
  expect(state.web.source.uri).toBe(FIRST);
  expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
});

it('keeps Android navigation on its committed events without page messaging', async () => {
  state.os = 'android';
  mount(Promise.resolve()); await act(async () => {});
  expect(state.web.onMessage).toBeUndefined();
  expect(state.web.injectedJavaScriptBeforeContentLoaded).toBe('true;');
  start(NEXT, { loading: true, canGoBack: true });
  expect(state.chrome).toMatchObject({ address: NEXT, loading: true });
  expect(state.web.source).toEqual({ uri: NEXT });
  finish(NEXT, { canGoBack: true });
  expect(state.chrome).toMatchObject({ address: NEXT, loading: false });
  await act(async () => state.chrome.onShare());
  expect(state.share).toHaveBeenCalledWith({ message: NEXT });
});

it.each(['ios', 'android'])('finishes reloading the opened page on %s when the renderer is lost before a typed page starts', async os => {
  state.os = os;
  mount(Promise.resolve()); await act(async () => {});
  start(FIRST, { loading: true }); finish(FIRST);
  act(() => { state.chrome.onNavigate(NEXT); });
  if (os === 'ios') act(() => state.web.onContentProcessDidTerminate());
  else act(() => state.web.onRenderProcessGone({ nativeEvent: { didCrash: false } }));
  act(() => state.chrome.onReload());
  expect(state.web.source.uri).toBe(FIRST);
  start(FIRST, { loading: true });
  expect(state.chrome).toMatchObject({ address: FIRST, loading: true });
  finish(FIRST, { canGoForward: true });
  expect(state.chrome).toMatchObject({ address: FIRST, loading: false, canGoForward: true });
});
