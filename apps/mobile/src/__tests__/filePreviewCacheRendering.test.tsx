// @vitest-environment jsdom
import { act, cloneElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/preview/[sessionId]';
import type { WindowGeometry } from '@/platform/windowGeometry';
import type { HtmlBrowserChromeProps, DocumentPreviewChromeProps } from '@/session/HtmlBrowserChrome.types';
import type { BrowserInsets } from '@/session/htmlBrowserViewport';
import type { WebViewNavigation } from 'react-native-webview/lib/WebViewTypes';
import { storeCachedListing } from '@/session/fileBrowserCache';

const state = vi.hoisted(() => ({
  platform: 'ios',
  geometry: {} as WindowGeometry,
  htmlChrome: null as HtmlBrowserChromeProps | null,
  htmlInsets: null as BrowserInsets | null,
  navigateWeb: null as ((navigation: WebViewNavigation) => void) | null,
  nativeBack: vi.fn(),
  nativeForward: vi.fn(),
  closeSnapshot: vi.fn(async () => {}),
  routeBack: vi.fn(),
  scope: '',
  listDir: vi.fn(),
  readFile: vi.fn(),
  scroll: vi.fn(),
  pager: null as any,
  renderCurrent: false,
  focused: true,
  screenOptions: null as Record<string, unknown> | null,
  thumbUri: null as string | null,
  sessions: [{ id: 'task', workingDir: '/repo' }] as Array<{ id: string; workingDir: string }>,
  params: { sessionId: 'task', deviceId: 'device', relPath: 'README.md' },
}));
vi.mock('react-native', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react');
  const View = ({ children, testID, style }: { children?: ReactNode; testID?: string; style?: unknown }) => {
    const { marginLeft, marginRight } = Object.assign({}, ...[style].flat(Infinity)) as { marginLeft?: number; marginRight?: number };
    return createElement('div', { 'data-testid': testID, 'data-pane-left': marginLeft, 'data-pane-right': marginRight }, children);
  };
  return {
    View, Text: View, ActivityIndicator: () => null, Alert: {}, Platform: { get OS() { return state.platform; } },
    Pressable: ({ children, disabled, onPress, accessibilityLabel, testID }: {
      children?: ReactNode; disabled?: boolean; onPress?: () => void; accessibilityLabel?: string; testID?: string;
    }) => createElement('div', { 'aria-label': accessibilityLabel, 'data-testid': testID,
      onClick: disabled ? undefined : onPress }, children),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: forwardRef((props: any, ref) => {
      state.pager = props;
      useImperativeHandle(ref, () => ({ scrollToOffset: state.scroll }), []);
      if (!state.renderCurrent) return null;
      const index = props.initialScrollIndex;
      const item = props.data[index];
      return createElement(View, { key: item.key }, props.renderItem({ item, index }));
    }),
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View,
  useSafeAreaInsets: () => state.geometry.insets,
}));
vi.mock('expo-router', () => {
  const router = { canGoBack: () => true, back: state.routeBack };
  return {
    Stack: {
      Screen: ({ options }: { options?: Record<string, unknown> }) => {
        state.screenOptions = options ?? null;
        return null;
      },
    },
    useLocalSearchParams: () => state.params,
    useRouter: () => router,
    useNavigation: () => router,
    useIsFocused: () => state.focused,
    useFocusEffect: () => {},
  };
});
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ SystemNavigationBack: () => null, useSystemNavigationBack: () => false }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => state.geometry }));
vi.mock('@/auth/AuthContext', () => { const auth = {}; return { useAuth: () => auth }; });
vi.mock('@/device-link/DeviceLinkContext', () => { const link = { openLink: async () => {} }; return { useDeviceLink: () => link }; });
vi.mock('@/device-link/unresponsiveDevicesStore', () => { const devices = new Set(); return { useUnresponsiveDevices: () => devices }; });
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (read: () => unknown) => read() }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = {
    getSession: () => new Promise(() => {}),
    fileBrowser: {
      get cacheScope() { return state.scope; },
      listDir: state.listDir,
      readFile: state.readFile,
    },
  };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => ({
  useRemoteSessions: () => state.sessions,
  remoteSessionStore: {},
}));
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.darkColors }), useThemedStyles: (make: any) => make(tokens.darkColors) };
});
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {}, multiRemove: async () => {} } }));
vi.mock('lucide-react-native', () => Object.fromEntries(['ArrowDownToLine', 'Copy', 'Database', 'File', 'Info', 'MessageSquarePlus', 'Share'].map(key => [key, () => null])));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-image', () => ({ Image: ({ source }: { source: { uri: string } }) => <img src={source.uri} /> }));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return { WebView: forwardRef(({ onNavigationStateChange }: { onNavigationStateChange: (navigation: WebViewNavigation) => void }, ref) => {
    state.navigateWeb = onNavigationStateChange;
    useImperativeHandle(ref, () => ({ goBack: state.nativeBack, goForward: state.nativeForward }), []);
    return <div data-website-webview />;
  }) };
});
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));
vi.mock('@/session/remoteAbsFileFetch', () => ({}));
vi.mock('@/session/pdfPreviewSource', () => ({}));
vi.mock('@/session/fileBrowserExport', () => ({}));
vi.mock('@/session/FileTransferBusyNotice', () => ({ FileTransferBusyNotice: () => null }));
vi.mock('@/session/HtmlFileReader', () => ({
  HtmlSnapshotReader: ({ viewportInsets }: { viewportInsets: BrowserInsets }) => {
    state.htmlInsets = viewportInsets;
    return <div data-html-snapshot />;
  },
}));
vi.mock('@/session/HtmlPreviewLoading', () => ({ HtmlPreviewLoading: () => null }));
vi.mock('@/session/HtmlBrowserChrome', () => ({
  HtmlBrowserChrome: (props: HtmlBrowserChromeProps | DocumentPreviewChromeProps) => {
    if (!props.document) state.htmlChrome = props;
    if (props.pending && !props.document) return <div data-pending-chrome />;
    return props.onToggleSource ? <button data-toggle-source onClick={props.onToggleSource} /> : null;
  },
}));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: (insets: BrowserInsets) => {
  state.htmlInsets = insets;
  return { viewRef: { current: null }, measure() {} };
} }));
vi.mock('@/session/mobileHtmlPreview', () => ({}));
vi.mock('@/session/useHtmlSnapshot', () => ({
  useHtmlSnapshot: (_path: string, enabled: boolean) => ({
    foreground: true,
    preview: enabled ? { url: 'https://snapshot.invalid', close: state.closeSnapshot, documents: [] } : undefined,
  }),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: {
    action: { accessibilityLabel?: string; busy?: boolean; label: string; onPress(): void; testID?: string };
  }) => (
    <button aria-label={action.accessibilityLabel} data-testid={action.testID} disabled={action.busy} onClick={action.onPress}>
      {action.label}
    </button>
  ),
}));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/MarkdownFileReader', () => ({
  MarkdownFileReader: ({ onPageSwipe }: { onPageSwipe: (direction: 'previous' | 'next') => void }) => (
    <div>
      <button data-previous onClick={() => onPageSwipe('previous')} />
      <button data-next onClick={() => onPageSwipe('next')} />
    </div>
  ),
}));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => state.thumbUri }));
vi.mock('@/session/ImageLightbox', () => ({}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({
  retainRemoteFilePreview: async (uri: string) => ({ uri, release() {} }),
}));

const entries = ['a.txt', 'b.txt', 'README.md', 's.txt', 't.txt', 'z.txt'].map(name => ({
  name, relPath: name, type: 'file' as const, size: 12200, mtimeMs: 1,
}));
let root: Root;
let host: HTMLDivElement;
let resolveListing: (value: unknown) => void;
let rejectListing: (error: Error) => void;
const defaultSessions = [{ id: 'task', workingDir: '/repo' }];
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0; });
  state.platform = 'ios';
  state.geometry = { width: 390, height: 844, insets: { top: 0, left: 0, right: 0, bottom: 0 },
    regularWidth: false, regularHeight: true, barEdge: 'none', reservedRegionsSupported: false, regions: [] };
  state.htmlChrome = state.htmlInsets = state.navigateWeb = null;
  state.nativeBack.mockClear();
  state.nativeForward.mockClear();
  state.closeSnapshot.mockClear();
  state.routeBack.mockClear();
  state.scope += 'next';
  state.params = { sessionId: 'task', deviceId: 'device', relPath: 'README.md' };
  state.sessions = defaultSessions;
  state.pager = null;
  state.renderCurrent = false;
  state.focused = true;
  state.screenOptions = null;
  state.thumbUri = 'file:///thumb.png';
  state.scroll.mockClear();
  state.readFile.mockReset().mockResolvedValue({ ok: true, data: { content: '# Example', mtimeMs: 1 } });
  state.listDir.mockImplementation(() => new Promise((resolve, reject) => { resolveListing = resolve; rejectListing = reject; }));
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });
async function open(cached = true) {
  if (cached) storeCachedListing(state.scope, '/repo', '', entries);
  await act(async () => { root.render(<Screen />); });
}

function pressReaderControl(control: 'previous' | 'next' | 'toggle-source') {
  act(() => host.querySelector<HTMLButtonElement>(`[data-${control}]`)!.click());
}

function expectVisiblePage(relPath: string, meta: string) {
  type PageProps = {
    visible: boolean;
    active: boolean;
    item: { name: string; relPath: string };
    htmlBrowserActions: { meta: string };
  };
  const pages = state.pager.data.map((item: unknown, index: number) => {
    const row = state.pager.renderItem({ item, index }) as ReactElement<{ children: ReactElement<PageProps> }>;
    return row.props.children.props;
  }) as PageProps[];
  const visiblePages = pages.filter(page => page.visible);
  expect(visiblePages).toHaveLength(1);
  const [position, count] = meta.split(' · ')[0]!.split(' / ').map(Number);
  expect(pages).toHaveLength(count!);
  expect(pages.findIndex(page => page.visible)).toBe(position! - 1);
  expect(visiblePages[0]).toMatchObject({
    active: true, item: { name: relPath, relPath }, htmlBrowserActions: { meta: meta.split(' · ')[1] ?? '' },
  });
}
describe('cached file preview presentation', () => {
  async function focus(focused: boolean) {
    state.focused = focused;
    await open(false);
  }

  it.each(['README.md', 'a.txt'])('keeps the completed %s read across repeated focus changes', async relPath => {
    state.renderCurrent = true;
    state.params.relPath = relPath;
    await open();
    for (let index = 0; index < 2; index++) {
      await focus(false);
      await focus(true);
    }
    expect(state.readFile).toHaveBeenCalledExactlyOnceWith('/repo', relPath, { acceptGzip: true });
  });

  it.each([true, false])('reads a changed version once when the listing arrives (focused: %s)', async focused => {
    state.renderCurrent = true;
    state.params.relPath = 'a.txt';
    await open();
    await focus(focused);
    state.readFile.mockResolvedValue({ ok: true, data: { content: 'Revised', mtimeMs: 2 } });
    await act(async () => resolveListing({ entries: entries.map(entry => ({ ...entry, mtimeMs: 2 })) }));
    expect(state.readFile).toHaveBeenCalledTimes(focused ? 2 : 1);
    await focus(true);
    expect(host.querySelector('[data-source]')?.textContent).toBe('Revised');
    await focus(false);
    await focus(true);
    expect(state.readFile).toHaveBeenCalledTimes(2);
  });

  it.each(['size', 'mtimeMs'] as const)('does not show a cached text body after a failed read with changed %s', async field => {
    state.renderCurrent = true;
    state.params.relPath = 'a.txt';
    await open();
    expect(host.querySelector('[data-source]')?.textContent).toBe('# Example');
    state.readFile.mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND' });
    await act(async () => resolveListing({ entries: entries.map(entry => ({ ...entry, [field]: 99 })) }));
    expect(host.querySelector('[data-source]')).toBeNull();
    expect(host.querySelector('[data-testid="filePreview.unsupported"]')).not.toBeNull();
  });

  it('restarts an interrupted read and ignores a late response from before blur', async () => {
    state.renderCurrent = true;
    state.params.relPath = 'a.txt';
    let finish!: (result: unknown) => void;
    state.readFile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await open();
    await focus(false);
    await focus(true);
    await act(async () => finish({ ok: true, data: { content: 'Obsolete', mtimeMs: 1 } }));
    expect(host.querySelector('[data-source]')?.textContent).toBe('# Example');
    await focus(false);
    await focus(true);
    expect(state.readFile).toHaveBeenCalledTimes(2);
  });

  it('allows an explicit retry after a failed text read', async () => {
    state.renderCurrent = true;
    state.params.relPath = 'a.txt';
    state.readFile.mockRejectedValueOnce(new Error('unavailable'));
    await open();
    const retry = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupported"] button');
    expect(retry).not.toBeNull();
    await act(async () => retry!.click());
    expect(host.querySelector('[data-source]')?.textContent).toBe('# Example');
    expect(state.readFile).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('retries an explicitly failed original in place (thumbnail: %s)', async (hasThumbnail) => {
    state.thumbUri = hasThumbnail ? 'file:///thumb.png' : null;
    await open();
    const row = state.pager.renderItem({
      item: { name: 'sample.png', relPath: 'sample.png', thumb: 'image', sizeBytes: 303, mtimeMs: 1 }, index: 0,
    }) as ReactElement<{ children: ReactElement<any> }>;
    type Transfer = { resolve(uri: string): void; reject(error: Error): void };
    const transfers: Transfer[] = [];
    const exportToUrl = vi.fn(() => new Promise<string>((resolve, reject) => transfers.push({ resolve, reject })));
    const onOpenLightbox = vi.fn();
    const pageHost = document.createElement('div');
    const pageRoot = createRoot(pageHost);
    const retryButton = () => pageHost.querySelector<HTMLButtonElement>('[data-testid="filePreview.imageRetry"]');
    try {
      await act(async () => {
        pageRoot.render(cloneElement(row.props.children, { active: true, visible: true, exportToUrl, onOpenLightbox }));
      });
      const page = pageHost.querySelector('[data-testid="filePreview.imagePage"]');
      const thumb = pageHost.querySelector('img');
      expect(page).not.toBeNull();
      expect(thumb?.getAttribute('src') ?? null).toBe(state.thumbUri);
      expect(retryButton()).toBeNull();
      expect(exportToUrl).toHaveBeenCalledTimes(1);

      await act(async () => { transfers[0]!.reject(new Error('Failed to get original')); });
      const retry = retryButton();
      expect(retry).not.toBeNull();
      if (thumb) {
        const openImage = thumb.parentElement!;
        expect(openImage.contains(retry)).toBe(false);
        act(() => openImage.click());
        expect(onOpenLightbox).toHaveBeenCalledExactlyOnceWith(state.thumbUri);
        onOpenLightbox.mockClear();
      }
      expect(exportToUrl).toHaveBeenCalledTimes(1);

      await act(async () => {
        retry!.click();
        retry!.click();
      });
      expect(pageHost.querySelector('[data-testid="filePreview.imagePage"]')).toBe(page);
      expect(pageHost.querySelector('img')).toBe(thumb);
      expect(retryButton()?.disabled ?? null).toBe(hasThumbnail ? true : null);
      act(() => retryButton()?.click());
      expect(onOpenLightbox).not.toHaveBeenCalled();
      expect(exportToUrl).toHaveBeenCalledTimes(2);

      await act(async () => { transfers[1]!.resolve('file:///original.png'); });
      expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
      expect(onOpenLightbox).toHaveBeenCalledExactlyOnceWith('file:///original.png');
      expect(retryButton()).toBeNull();
    } finally {
      act(() => pageRoot.unmount());
    }
  });

  it.each(['revisit', 'transport refresh'])('resumes original SVG loading after %s', async (change) => {
    await open();
    const row = state.pager.renderItem({
      item: { name: 'sample.svg', relPath: 'sample.svg', thumb: 'image', sizeBytes: 303, mtimeMs: 1 }, index: 0,
    }) as ReactElement<{ children: ReactElement<any> }>;
    const resolvers: Array<(uri: string) => void> = [];
    const exportToUrl = vi.fn(() => new Promise<string>((resolve) => resolvers.push(resolve)));
    const onOpenLightbox = vi.fn();
    const pageHost = document.createElement('div');
    const pageRoot = createRoot(pageHost);
    const renderPage = async (active: boolean, transfer = exportToUrl) => act(async () => {
      pageRoot.render(cloneElement(row.props.children, { active, visible: active, exportToUrl: transfer, onOpenLightbox }));
    });
    try {
      await renderPage(true);
      expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///thumb.png');
      if (change === 'revisit') {
        await renderPage(false);
        await renderPage(true);
      } else {
        await renderPage(true, vi.fn(() => exportToUrl()));
      }
      expect(exportToUrl).toHaveBeenCalledTimes(2);
      await act(async () => { resolvers[1]('file:///original.svg'); });
      expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.svg');
      expect(onOpenLightbox).toHaveBeenLastCalledWith('file:///original.svg');
      await act(async () => { resolvers[0]('file:///stale.svg'); });
      expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.svg');
      await renderPage(false);
      await renderPage(true);
      expect(exportToUrl).toHaveBeenCalledTimes(2);
    } finally {
      act(() => pageRoot.unmount());
    }
  });

  it('shows the cached index, count and size on the first render and does not reposition on unchanged refresh', async () => {
    await open();
    expectVisiblePage('README.md', '3 / 6 · 11.9 KB');
    expect(state.pager.initialScrollIndex).toBe(2);
    const selectedKey = state.pager.keyExtractor(state.pager.data[2]);
    state.scroll.mockClear();
    await act(async () => { resolveListing({ entries }); });
    expectVisiblePage('README.md', '3 / 6 · 11.9 KB');
    expect(state.pager.keyExtractor(state.pager.data[2])).toBe(selectedKey);
    expect(state.scroll).not.toHaveBeenCalled();
  });
  it('retains the selected neighbour and cached metadata when directory refresh fails', async () => {
    await open();
    act(() => state.pager.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390 * 3 } } }));
    state.scroll.mockClear();
    await act(async () => { rejectListing(new Error('offline')); });
    expectVisiblePage('s.txt', '4 / 6 · 11.9 KB');
    expect(state.scroll).not.toHaveBeenCalled();
  });
  it('still opens without a listing and seeds subsequent opens from the successful background read', async () => {
    await open(false);
    expectVisiblePage('README.md', '1 / 1');
    state.scroll.mockClear();
    await act(async () => { resolveListing({ entries }); });
    expectVisiblePage('README.md', '3 / 6 · 11.9 KB');
    expect(state.scroll).toHaveBeenCalledExactlyOnceWith({ animated: false, offset: 2 * 390 });
    act(() => root.unmount());
    root = createRoot(host);
    await open(false);
    expectVisiblePage('README.md', '3 / 6 · 11.9 KB');
  });
  it('keeps the file selected after a swipe when a directory refresh moves it to another index', async () => {
    await open();
    act(() => state.pager.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390 * 3 } } }));
    expectVisiblePage('s.txt', '4 / 6 · 11.9 KB');
    const selectedKey = state.pager.keyExtractor(state.pager.data[3]);
    state.scroll.mockClear();
    await act(async () => { resolveListing({ entries: entries.slice(1) }); });
    expectVisiblePage('s.txt', '3 / 5 · 11.9 KB');
    expect(state.pager.data[state.pager.initialScrollIndex].relPath).toBe('s.txt');
    expect(state.pager.keyExtractor(state.pager.data[2])).toBe(selectedKey);
    expect(state.scroll).toHaveBeenCalledExactlyOnceWith({ animated: false, offset: 2 * 390 });
  });

  it('keeps iOS edge back and reserves interior swipes only while the visible Markdown reader owns paging', async () => {
    state.renderCurrent = true;
    await open();
    const expectPaging = (active: boolean) => {
      expect(state.pager.scrollEnabled).toBe(!active);
      expect(state.screenOptions).toEqual({
        fullScreenGestureEnabled: undefined,
        gestureResponseDistance: active ? { end: 44 } : undefined,
      });
    };
    expectPaging(true);
    state.scroll.mockClear();
    pressReaderControl('previous');
    expect(state.scroll).toHaveBeenCalledExactlyOnceWith({ animated: true, offset: 390 });
    pressReaderControl('toggle-source');
    expectPaging(false);
    pressReaderControl('toggle-source');
    expectPaging(true);
    state.focused = false;
    await open(false);
    expectPaging(false);
    state.focused = true;
    await open(false);
    expectPaging(true);
    state.scroll.mockClear();
    pressReaderControl('next');
    expect(state.scroll).toHaveBeenCalledExactlyOnceWith({ animated: true, offset: 390 * 3 });
    await act(async () => state.pager.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390 * 3 } } }));
    expectPaging(false);
  });

  it('ignores stale Markdown page keys and keeps a lone file in preview at either boundary', async () => {
    state.renderCurrent = true;
    await open(false);
    const item = state.pager.data[0];
    const { onMarkdownPagerChange } = state.pager.renderItem({ item, index: 0 }).props.children.props;
    act(() => onMarkdownPagerChange('stale', true));
    expect(state.screenOptions).toEqual({ fullScreenGestureEnabled: undefined });
    act(() => onMarkdownPagerChange(item.key, true));
    act(() => onMarkdownPagerChange('stale', false));
    expect(state.screenOptions).toEqual({
      fullScreenGestureEnabled: undefined,
      gestureResponseDistance: { end: 44 },
    });
    state.scroll.mockClear();
    pressReaderControl('previous');
    pressReaderControl('next');
    expect(state.scroll).not.toHaveBeenCalled();
  });

  it('disables iOS full-screen back swipe for HTML and interactive previews while keeping default for ordinary text', async () => {
    const mixed = [
      { name: 'README.md', relPath: 'README.md', type: 'file' as const, size: 100, mtimeMs: 1 },
      { name: 'arcade.html', relPath: 'arcade.html', type: 'file' as const, size: 200, mtimeMs: 1 },
      { name: 'scene.glb', relPath: 'scene.glb', type: 'file' as const, size: 300, mtimeMs: 1 },
      { name: 'flow.drawio', relPath: 'flow.drawio', type: 'file' as const, size: 400, mtimeMs: 1 },
      { name: 'doc.pdf', relPath: 'doc.pdf', type: 'file' as const, size: 500, mtimeMs: 1 },
    ];
    storeCachedListing(state.scope, '/repo', '', mixed);
    await act(async () => { root.render(<Screen />); });
    const indexOf = (relPath: string) => state.pager.data.findIndex((item: { relPath: string }) => item.relPath === relPath);
    expect(state.screenOptions).toEqual({ fullScreenGestureEnabled: undefined });
    for (const relPath of ['arcade.html', 'scene.glb', 'flow.drawio', 'doc.pdf']) {
      act(() => state.pager.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390 * indexOf(relPath) } } }));
      expect(state.screenOptions, relPath).toEqual({ fullScreenGestureEnabled: false });
    }
    act(() => state.pager.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390 * indexOf('README.md') } } }));
    expect(state.screenOptions).toEqual({ fullScreenGestureEnabled: undefined });
  });

  it.each(['arcade.html', 'doc.pdf'])('disables iOS full-screen back swipe immediately while %s preview is still pending', async (relPath) => {
    state.sessions = [];
    state.params = { sessionId: 'task', deviceId: 'device', relPath };
    await open(false);
    expect(state.pager).toBeNull();
    expect(state.screenOptions).toEqual({ fullScreenGestureEnabled: false });
  });
});

vi.mock('expo-file-system', () => ({ File: class {} }));
vi.mock('@/session/TextDocumentPreview', () => ({ TextDocumentPreview: ({ text }: { text: string }) => <span data-source>{text}</span> }));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));
vi.mock('@/session/DiagramDocumentPreview', () => ({ DiagramDocumentPreview: () => null }));

function androidHtmlWindow(width: number, hinge?: number) {
  state.platform = 'android';
  state.geometry = {
    width, height: 670, insets: { left: 4, right: 10, top: 20, bottom: 26 },
    regularWidth: width >= 600, regularHeight: true, barEdge: 'none', reservedRegionsSupported: true,
    regions: hinge === undefined ? [] : [{ kind: 'division', x: hinge, y: 0, width: 24, height: 670 }],
  };
}

it('reflows HTML without replacing an active website or its native back and forward target', async () => {
  androidHtmlWindow(760, 697);
  state.renderCurrent = true;
  state.params = { sessionId: 'task', deviceId: 'device', relPath: 'preview.html' };
  storeCachedListing(state.scope, '/repo', '', [{ name: 'preview.html', relPath: 'preview.html', type: 'file', size: 12200, mtimeMs: 1 }]);
  await open(false);
  const paneFor = (selector: string) => host.querySelector(selector)?.closest('[data-pane-left]');
  expect(paneFor('[data-html-snapshot]')?.getAttribute('data-pane-right')).toBe('63');
  expect(state.htmlInsets).toMatchObject({ left: 0, right: 0 });
  await act(async () => { expect(state.htmlChrome!.onNavigate('https://example.com')).toBe(true); });
  expect(state.closeSnapshot).toHaveBeenCalledOnce();
  const webView = host.querySelector('[data-website-webview]');
  expect(webView).not.toBeNull();
  const page: WebViewNavigation = {
    url: 'https://example.com/subpage', canGoBack: true, canGoForward: true, loading: false,
    title: 'Fixture', lockIdentifier: 0, navigationType: 'other',
  };
  act(() => state.navigateWeb?.(page));
  androidHtmlWindow(720, 65);
  await open(false);
  expect(host.querySelector('[data-website-webview]')).toBe(webView);
  expect(paneFor('[data-website-webview]')?.getAttribute('data-pane-left')).toBe('89');
  expect(state.htmlChrome).toMatchObject({ address: page.url, canGoBack: true, canGoForward: true });
  act(() => { state.htmlChrome!.onBack(); state.htmlChrome!.onForward(); });
  expect(state.nativeBack).toHaveBeenCalledOnce();
  expect(state.nativeForward).toHaveBeenCalledOnce();
  expect(state.routeBack).not.toHaveBeenCalled();
  androidHtmlWindow(390);
  await open(false);
  expect(host.querySelector('[data-website-webview]')).toBe(webView);
  expect(paneFor('[data-website-webview]')).toBeNull();
  expect(state.htmlInsets).toMatchObject({ left: 4, right: 10 });
  act(() => state.navigateWeb?.({ ...page, url: 'https://example.com/', canGoBack: false }));
  act(() => state.htmlChrome!.onBack());
  expect(host.querySelector('[data-html-snapshot]')).not.toBeNull();
  expect(state.routeBack).not.toHaveBeenCalled();
});

it('keeps the pending file exit on the usable Android pane before the session loads', async () => {
  androidHtmlWindow(760, 697);
  state.sessions = [];
  state.params = { sessionId: 'task', deviceId: 'device', relPath: 'pending.html' };
  await open(false);
  expect(host.querySelector('[data-pane-left="4"][data-pane-right="63"]')?.querySelector('[data-pending-chrome]')).not.toBeNull();
  expect(state.htmlChrome).toMatchObject({ pending: true, left: 12, right: 12, bottomRight: 12 });
  act(() => state.htmlChrome!.onClose());
  expect(state.routeBack).toHaveBeenCalledOnce();
});
