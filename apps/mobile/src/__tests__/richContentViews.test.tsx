// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MermaidDiagramWebView, type MermaidDiagramWebViewHandle } from '@/session/mermaidWebView';
import { MathFormulaWebView } from '@/session/mathWebView';
import { RichContentContext, useMessageRichContentLifecycle } from '@/session/richContentContext';
import { RichContentRuntime } from '@/session/richContentRuntime';
import { VideoSitePreview } from '@/session/VideoSitePreview';
import { RemoteMediaPlayerWebView } from '@/session/mediaPlayerWebView';
import { ReadingScaleContext } from '@/theme/ReadingScaleContext';
import type { ReadingScale } from '@/theme/tokens';

const state = vi.hoisted(() => ({
  props: {} as any, image: null as any, layout: null as any, mounts: 0, live: 0, imageLive: 0, height: 0,
  dark: false, inject: vi.fn(), play: null as any, openURL: vi.fn().mockResolvedValue(undefined),
  appState: 'active' as 'active' | 'background',
  onAppStateChange: undefined as ((state: 'active' | 'background') => void) | undefined,
}));
vi.mock('react-native', async () => {
  const { useEffect } = await import('react');
  return {
    View: (props: any) => {
      if (props.onLayout) state.layout = props.onLayout;
      state.height = props.style?.find((style: any) => typeof style?.height === 'number')?.height;
      return props.children;
    },
    Text: (props: any) => props.children,
    Pressable: (props: any) => {
      if (props.accessibilityRole === 'button') state.play = props.onPress;
      return props.children;
    },
    AppState: {
      get currentState() { return state.appState; },
      addEventListener: (_event: string, callback: typeof state.onAppStateChange) => {
        state.onAppStateChange = callback;
        return { remove: () => { state.onAppStateChange = undefined; } };
      },
    },
    Linking: { openURL: state.openURL },
    Image: (props: any) => {
      state.image = props;
      useEffect(() => { state.imageLive++; return () => { state.imageLive--; }; }, []);
      return null;
    },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  };
});
vi.mock('react-native-webview', async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import('react');
  return { WebView: forwardRef((props: any, ref) => {
    state.props = props;
    useImperativeHandle(ref, () => ({ injectJavaScript: state.inject, postMessage: vi.fn(), stopLoading: vi.fn() }));
    useEffect(() => { state.mounts++; state.live++; return () => { state.live--; }; }, []);
    return null;
  }) };
});
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('expo-router', () => ({ useIsFocused: () => true }));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/theme', () => ({
  useThemedStyles: () => ({}),
  useTheme: () => ({ mode: state.dark ? 'dark' : 'light', colors: {
    surface: state.dark ? '#111111' : '#ffffff', surfaceChip: state.dark ? '#222222' : '#eeeeee',
    textPrimary: state.dark ? '#ffffff' : '#111111', textSecondary: '#555555', textTertiary: '#666666',
  } }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let runtime: RichContentRuntime;
const png = 'iVBORw0KGgo' + 'A'.repeat(30);
function render(kind: 'mermaid' | 'math', source: string, active = true, readingScale: ReadingScale = 'md') {
  act(() => root.render(createElement(RichContentContext.Provider, { value: runtime },
    createElement(ReadingScaleContext.Provider, { value: readingScale },
      kind === 'mermaid'
        ? createElement(MermaidDiagramWebView, { source, active, cachePreview: true })
        : createElement(MathFormulaWebView, { source, active })))));
  act(() => state.layout({ nativeEvent: { layout: { width: 360 } } }));
}
function tick(ms = 200) { act(() => vi.advanceTimersByTime(ms)); }
function message(props: any, payload: unknown) { act(() => props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } })); }
beforeEach(() => {
  vi.useFakeTimers(); runtime = new RichContentRuntime();
  state.appState = 'active';
  state.mounts = 0; state.live = 0; state.imageLive = 0; state.image = null; state.layout = null; state.dark = false;
  state.openURL.mockClear(); state.play = null;
  root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); runtime.clear(); vi.useRealTimers(); });

it('preserves one video renderer retry after resuming an interrupted load and reports a second termination', () => {
  const onStatusChange = vi.fn();
  const show = (name: string) => act(() => root.render(createElement(RemoteMediaPlayerWebView, {
    kind: 'video', url: `https://fixture.invalid/${name}.mp4`, onStatusChange,
  })));
  show('first');
  act(() => state.onAppStateChange!('background'));
  act(() => state.onAppStateChange!('active'));
  expect(state.mounts).toBe(2);
  act(() => state.props.onRenderProcessGone());
  expect(state.mounts).toBe(3);
  expect(onStatusChange).not.toHaveBeenCalled();
  act(() => state.props.onRenderProcessGone());
  expect(state.mounts).toBe(3);
  expect(onStatusChange).toHaveBeenCalledExactlyOnceWith({ type: 'xdt-media-player/status', state: 'error' });

  show('second');
  act(() => state.props.onRenderProcessGone());
  expect(state.mounts).toBe(4);
  expect(onStatusChange).toHaveBeenCalledTimes(1);
});

it('keeps video login and return navigation inside the persistent native WebView', () => {
  act(() => root.render(createElement(VideoSitePreview, { src: 'https://youtu.be/E5wWVwe7-6E', title: 'Sound Burger' })));
  expect(state.live).toBe(0);
  act(() => state.play());
  expect(state.live).toBe(1);
  const player = state.props;
  expect(player.incognito).not.toBe(true);
  expect(player.thirdPartyCookiesEnabled).not.toBe(false);
  expect(player.setSupportMultipleWindows).toBe(false);
  for (const url of ['https://accounts.google.com/ServiceLogin', player.source.uri, 'https://www.youtube.com/watch?v=E5wWVwe7-6E']) {
    expect(player.onShouldStartLoadWithRequest({ url, isTopFrame: true })).toBe(true);
  }
  for (const url of ['file:///private', 'javascript:alert(1)', 'https://user@www.youtube.com/watch?v=E5wWVwe7-6E']) {
    expect(player.onShouldStartLoadWithRequest({ url, isTopFrame: true })).toBe(false);
  }
  expect(state.openURL).not.toHaveBeenCalled();
});

it('cancels unseen work, keeps visible content during a drag and reuses a snapshot on revisit', () => {
  runtime.onScroll(); render('mermaid', 'graph TD; A-->B'); tick(100);
  expect(state.mounts).toBe(0);
  render('mermaid', 'graph TD; A-->B', false); tick(); expect(state.mounts).toBe(0);
  render('mermaid', 'graph TD; A-->B'); tick(); expect(state.live).toBe(1);
  runtime.onScroll(); tick(100); expect(state.live).toBe(1);
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png });
  expect(state.live).toBe(0); expect(state.image.source.uri).toContain(png);
  act(() => root.render(null));
  render('mermaid', 'graph TD; A-->B'); tick(); expect(state.mounts).toBe(1);
  const previous = runtime; runtime = new RichContentRuntime(); previous.clear();
  render('mermaid', 'graph TD; A-->B'); tick(); expect(state.mounts).toBe(2);
});

it.each([false, true])('unmounts offscreen snapshots and revisits them without a WebView (dark=%s)', (dark) => {
  state.dark = dark;
  const source = 'graph TD; Hidden-->Visible';
  render('mermaid', source); tick();
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png });
  expect(state.imageLive).toBe(1);
  expect(state.height).toBe(220);
  const uri = state.image.source.uri;
  render('mermaid', source, false); tick();
  expect(state.imageLive).toBe(0);
  expect(state.live).toBe(0);
  expect(state.height).toBe(220);
  runtime.onScroll();
  render('mermaid', source);
  expect(state.imageLive).toBe(1);
  expect(state.image.source.uri).toBe(uri);
  tick();
  expect(state.mounts).toBe(1);
});

it.each([false, true])('isolates formula heights by width and ignores old document reports (dark=%s)', (dark) => {
  state.dark = dark;
  const source = `width-sensitive-${dark}`;
  render('math', source); tick();
  const narrow = state.props;
  message(narrow, { kind: 'math-height', stage: 'katex', height: 140 });
  expect(state.height).toBe(140);
  act(() => state.layout({ nativeEvent: { layout: { width: 480 } } }));
  expect(state.height).toBe(60);
  tick();
  message(narrow, { kind: 'math-height', stage: 'katex', height: 200 });
  expect(state.height).toBe(60);
  message(state.props, { kind: 'math-height', stage: 'source', height: 90 });
  expect(state.height).toBe(90);
  message(state.props, { kind: 'math-height', stage: 'katex', height: 80 });
  expect(state.height).toBe(80);
  act(() => state.layout({ nativeEvent: { layout: { width: 360 } } }));
  expect(state.height).toBe(140);
  tick();
  message(state.props, { kind: 'math-height', stage: 'source', height: 70 });
  expect(state.height).toBe(140);
  act(() => state.layout({ nativeEvent: { layout: { width: 480 } } }));
  expect(state.height).toBe(80);
  act(() => root.render(null));
  render('math', source);
  expect(state.height).toBe(140);
});

it('reflows the same formula when reading size changes and restores its measured height when switching back', () => {
  const source = 'E = mc^2';
  const style = document.createElement('style');
  const fallback = document.createElement('pre');
  document.head.append(style);
  document.body.append(fallback);
  const fontSizes = (html: string) => {
    style.textContent = new DOMParser().parseFromString(html, 'text/html').querySelector('style')!.textContent;
    return [getComputedStyle(document.body).fontSize, getComputedStyle(fallback).fontSize];
  };
  try {
    render('math', source); tick();
    const standard = state.props;
    expect(fontSizes(standard.source.html)).toEqual(['15px', '13px']);
    message(standard, { kind: 'math-height', stage: 'katex', height: 80 });
    render('math', source, true, 'xl'); tick();
    expect(fontSizes(state.props.source.html)).toEqual(['18.75px', '16.25px']);
    message(state.props, { kind: 'math-height', stage: 'katex', height: 100 });
    message(standard, { kind: 'math-height', stage: 'katex', height: 120 });
    expect(state.height).toBe(100);
    render('math', source);
    expect(state.height).toBe(80);
  } finally {
    style.remove();
    fallback.remove();
  }
});

it('ignores stale snapshots and invalidates content, theme and width independently', () => {
  render('mermaid', 'graph TD; A-->B'); tick(); const old = state.props;
  render('mermaid', 'graph TD; A-->C'); tick();
  message(old, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png });
  expect(state.image).toBeNull(); expect(state.live).toBe(1);
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png });
  expect(state.live).toBe(0);
  state.dark = true; render('mermaid', 'graph TD; A-->C'); tick(); expect(state.live).toBe(1);
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png });
  act(() => state.layout({ nativeEvent: { layout: { width: 480 } } }));
  tick(); expect(state.live).toBe(1);
});

it('keeps the live view when snapshots fail or exceed the cache budget, and falls back on image decode failure', () => {
  render('mermaid', 'graph TD; A-->B'); tick();
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: false });
  expect(state.live).toBe(1);
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png + 'A'.repeat(1024 * 1024) });
  expect(state.live).toBe(1);
  message(state.props, { type: 'mermaid-export', id: 'inline-preview', ok: true, base64: png });
  act(() => state.image.onError()); tick(); expect(state.live).toBe(1);
  expect(state.props.source.html).toContain('if (!false) return;');
});

function RichHistory({ active = true, diagram = false }: { active?: boolean; diagram?: boolean }) {
  useMessageRichContentLifecycle(runtime, active, false);
  return <RichContentContext.Provider value={runtime}>
    {diagram ? <MermaidDiagramWebView active={active} cachePreview source="graph TD; A-->B" />
      : <MathFormulaWebView active={active} source="x^2" />}
  </RichContentContext.Provider>;
}

function changeAppState(next: typeof state.appState) {
  act(() => {
    state.appState = next;
    state.onAppStateChange!(next);
  });
}

it.each([false, true])('pauses pending work but keeps an admitted view across the next pause (diagram=%s)', diagram => {
  act(() => root.render(<RichHistory diagram={diagram} />));
  act(() => state.layout({ nativeEvent: { layout: { width: 360 } } }));
  changeAppState('background');
  tick();
  expect(state.mounts).toBe(0);
  changeAppState('active');
  tick(39);
  expect(state.mounts).toBe(0);
  tick(1);
  expect(state.live).toBe(1);
  changeAppState('background');
  tick();
  expect(state.live).toBe(1);
  changeAppState('active');
  tick();
  expect(state.mounts).toBe(1);
});

it('starts paused in background and discards inactive history work before resuming', () => {
  state.appState = 'background';
  act(() => root.render(<RichHistory />));
  act(() => state.layout({ nativeEvent: { layout: { width: 360 } } }));
  tick();
  expect(state.mounts).toBe(0);
  act(() => root.render(<RichHistory active={false} />));
  expect(state.onAppStateChange).toBeUndefined();
  state.appState = 'active';
  tick();
  expect(state.mounts).toBe(0);
  act(() => root.render(<RichHistory />));
  tick();
  expect(state.mounts).toBe(1);
});

it('removes the listener and resumed timer if the history unmounts before admission', () => {
  act(() => root.render(<RichHistory />));
  act(() => state.layout({ nativeEvent: { layout: { width: 360 } } }));
  changeAppState('background');
  changeAppState('active');
  expect(vi.getTimerCount()).toBe(1);
  act(() => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
  expect(state.onAppStateChange).toBeUndefined();
  tick();
  expect(state.mounts).toBe(0);
});

it('keeps immediate formula mounting and measured height reuse without the Android runtime', () => {
  const formula = () => createElement(MathFormulaWebView, { source: 'non-android-formula' });
  act(() => root.render(formula()));
  expect(state.layout).toBeNull();
  expect(state.live).toBe(1);
  message(state.props, { kind: 'math-height', stage: 'katex', height: 112 });
  state.dark = true;
  act(() => root.render(formula()));
  expect(state.live).toBe(1);
  expect(state.height).toBe(112);
  act(() => root.render(null));
  act(() => root.render(formula()));
  expect(state.live).toBe(1);
  expect(state.height).toBe(112);
});

it('reuses formula markup without restarting the current document and rejects late results from another source', () => {
  render('math', 'x^2'); tick(); const old = state.props;
  message(old, { kind: 'math-rendered', markup: '<span class="katex">squared</span>' });
  expect(state.props.source.html).toBe(old.source.html);
  render('math', 'x^3'); tick();
  message(old, { kind: 'math-rendered', markup: '<span>wrong</span>' });
  render('math', 'x^2', false); render('math', 'x^2'); tick();
  expect(state.props.source.html).toContain('squared');
  expect(state.props.source.html).not.toContain('script.textContent =');
  expect(state.props.source.html).toContain('overflow-x: auto');
  expect(state.props.source.html).not.toContain('wrong');
});

it('reuses unscaled formula markup across tablet pane widths without sharing document reports', () => {
  render('math', 'x^2 + y^2'); tick();
  const narrow = state.props;
  message(narrow, { kind: 'math-rendered', markup: '<span class="katex">unscaled-sum</span>' });
  message(narrow, { kind: 'math-height', stage: 'katex', height: 132 });
  act(() => state.layout({ nativeEvent: { layout: { width: 840 } } }));
  expect(state.live).toBe(0);
  expect(state.height).toBe(60);
  tick();
  expect(state.props.source.html.includes('unscaled-sum')).toBe(true);
  expect(state.props.source.html).not.toContain('script.textContent =');
  message(narrow, { kind: 'math-rendered', markup: '<span>late-sum</span>' });
  message(narrow, { kind: 'math-height', stage: 'katex', height: 190 });
  expect(state.height).toBe(60);
  message(state.props, { kind: 'math-height', stage: 'katex', height: 74 });
  act(() => state.layout({ nativeEvent: { layout: { width: 520 } } }));
  tick();
  expect(state.props.source.html.includes('unscaled-sum')).toBe(true);
  expect(state.props.source.html).not.toContain('late-sum');
  act(() => state.layout({ nativeEvent: { layout: { width: 360 } } }));
  expect(state.height).toBe(132);
});

it('keeps cached formulas local to the same TeX, reading size, palette and history', () => {
  const source = String.raw`\def\score{3}\score^2`;
  render('math', source); tick();
  message(state.props, { kind: 'math-rendered', markup: '<span class="katex">macro-three</span>' });
  render('math', String.raw`\def\score{4}\score^2`); tick();
  expect(state.props.source.html).not.toContain('macro-three');
  render('math', source, true, 'xl'); tick();
  expect(state.props.source.html).not.toContain('macro-three');
  state.dark = true;
  render('math', source); tick();
  expect(state.props.source.html).not.toContain('macro-three');
  state.dark = false;
  render('math', source); tick();
  expect(state.props.source.html).toContain('macro-three');
  const previous = runtime;
  runtime = new RichContentRuntime();
  try {
    render('math', source); tick();
  } finally {
    previous.clear();
  }
  expect(state.props.source.html).not.toContain('macro-three');
});

it('recovers bounded once for math and exposes retry for mermaid when the Android render process is killed', () => {
  render('math', 'a+b=c'); tick();
  expect(state.mounts).toBe(1);
  act(() => state.props.onRenderProcessGone());
  expect(state.mounts).toBe(2);
  act(() => state.props.onRenderProcessGone());
  expect(state.mounts).toBe(2);

  render('mermaid', 'graph LR; A-->B'); tick();
  const mermaidMounts = state.mounts;
  expect(state.live).toBe(1);
  act(() => state.props.onRenderProcessGone());
  expect(state.live).toBe(0);
  expect(state.mounts).toBe(mermaidMounts);
});

it('keeps full-screen diagrams live and exports through the original request/response handle', async () => {
  const ref = createRef<MermaidDiagramWebViewHandle>();
  act(() => root.render(createElement(RichContentContext.Provider, { value: runtime },
    createElement(MermaidDiagramWebView, { source: 'graph TD; A-->B', fill: true, zoomable: true, ref }))));
  expect(state.live).toBe(1);
  const result = ref.current!.exportPng();
  expect(state.inject).toHaveBeenCalled();
  message(state.props, { type: 'mermaid-export', id: 'export-1', ok: true, base64: png });
  await expect(result).resolves.toBe(png);
  expect(state.live).toBe(1);
});
