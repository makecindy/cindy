// @vitest-environment jsdom
import { createElement, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/preview/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';

const state = vi.hoisted(() => ({
  focused: true,
  platform: 'android',
  exportAbsolute: vi.fn(),
  scope: '',
  listeners: new Map<string, (event: { data: { closing: boolean } }) => void>(),
  back: vi.fn(),
  replace: vi.fn(),
  canGoBack: true,
  sessions: [{ id: 'task', workingDir: '/repo' }],
  listDir: vi.fn(),
  exportFile: vi.fn(),
  shareTemp: vi.fn(),
  shareAsync: vi.fn(),
  pager: null as any,
  params: { sessionId: 'task', deviceId: 'device', relPath: 'docs/report.pdf', absPath: '' } as {
    sessionId: string;
    deviceId: string;
    relPath?: string;
    absPath?: string;
  },
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID }: { children?: ReactNode; testID?: string;
  }) =>
    createElement('div', { 'data-testid': testID }, children);
  const Pressable = ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string;
  }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress }, children);
  return {
    View, Text: View,
    ScrollView: View, Pressable, ActivityIndicator: () => null, Alert: {}, Platform: { get OS() { return state.platform; } },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: (props: { data: unknown[]; renderItem: (row: { item: unknown; index: number }) => ReactNode;
    }) => {
      state.pager = props;
      return createElement('div', null, props.data.map((item, index) => createElement('div', { key: index }, props.renderItem({ item, index }))));
    },
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-router', () => {
  const navigation = {
    addListener(name: string, callback: (event: { data: { closing: boolean } }) => void) {
      state.listeners.set(name, callback);
      return () => { state.listeners.delete(name); };
    },
  };
  const router = { canGoBack: () => state.canGoBack, back: state.back, replace: state.replace };
  return {
    Stack: { Screen: () => null },
    useLocalSearchParams: () => state.params,
    useRouter: () => router,
    useNavigation: () => navigation,
    useIsFocused: () => state.focused,
    useFocusEffect: () => {},
  };
});
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ SystemNavigationBack: () => null, useSystemNavigationBack: () => false }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ width: 390, insets: { left: 0, right: 0 } }) }));
vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({ top: 0, bottom: 0, left: 12, right: 12, bottomRight: 12, contentTop: 48, documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false }) }));
vi.mock('@/auth/AuthContext', () => { const auth = {}; return { useAuth: () => auth }; });
vi.mock('@/device-link/DeviceLinkContext', () => { const link = { openLink: async () => {} }; return { useDeviceLink: () => link }; });
vi.mock('@/device-link/unresponsiveDevicesStore', () => { const devices = new Set(); return { useUnresponsiveDevices: () => devices }; });
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (read: () => unknown) => read() }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = { getSession: () => new Promise(() => {}), fileBrowser: { get cacheScope() { return state.scope; }, listDir: state.listDir } };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => {
  return { useRemoteSessions: () => state.sessions, remoteSessionStore: {} };
});
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.darkColors }), useThemedStyles: (make: any) => make(tokens.darkColors) };
});
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {}, multiRemove: async () => {} } }));
vi.mock('lucide-react-native', () => Object.fromEntries(['ArrowDownToLine', 'Copy', 'Database', 'File', 'Info', 'MessageSquarePlus', 'Share'].map((key) => [key, () => null])));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('expo-sharing', () => ({ shareAsync: state.shareAsync }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock("expo-file-system", () => ({
  File: class {
    exists = false;
  },
}));
vi.mock("@/session/ModelDocumentPreview", () => ({
  ModelDocumentPreview: () => null,
}));
vi.mock("@/session/DiagramDocumentPreview", () => ({
  DiagramDocumentPreview: () => null,
}));
vi.mock("@/session/TextDocumentPreview", () => ({
  TextDocumentPreview: () => null,
}));
vi.mock("@/session/PdfDocumentPreview", () => ({
  PdfDocumentPreview: ({ uri }: { uri: string }) =>
    createElement("div", { "data-testid": "pdf.reader", "data-uri": uri }),
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));
vi.mock('@/session/remoteAbsFileFetch', () => ({ adaptTextFilePreviewResult: () => null, fetchRemoteAbsFileToUrl: state.exportAbsolute, fetchRemoteAbsFileToMedia: () => Promise.resolve({ url: '' }) }));
vi.mock('@/session/pdfPreviewSource', () => ({
  preparePdfPreviewSource: () => { throw new Error('Android PDF page must not prepare an inline source'); },
}));
vi.mock('@/session/fileBrowserExport', () => ({ exportRemoteFileToUrl: state.exportFile, exportRemoteFile: state.exportFile }));
vi.mock('@/session/FileTransferBusyNotice', () => ({ FileTransferBusyNotice: () => null }));
vi.mock('@/session/HtmlFileReader', () => ({}));
vi.mock('@/session/HtmlPreviewLoading', () => ({}));
vi.mock('@/session/HtmlBrowserChrome', () => ({
  HtmlBrowserChrome: ({ onShare, onClose, title }: { onShare(): void; onClose(): void; title: string }) => (
    <div data-testid="preview.header">
      {title}
      <button data-testid="preview.close" onClick={onClose} />
      <button data-testid="preview.share" onClick={onShare} />
    </div>
  ),
}));
vi.mock("@/session/PreviewChrome", () => ({ PreviewFooter: () => null }));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({}));
vi.mock('@/session/mobileHtmlPreview', () => ({}));
vi.mock('@/session/useHtmlSnapshot', () => ({}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/MarkdownFileReader', () => ({}));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: ({ onClose }: { onClose(): void }) => (
  <button data-testid="lightbox.close" onClick={onClose} />
) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({
  downloadRemoteMediaShareTemp: state.shareTemp,
  retainRemoteFilePreview: async (uri: string) => ({ uri, release() {} }),
}));

const entries = [{ name: 'report.pdf', relPath: 'docs/report.pdf', type: 'file' as const, size: 12200, mtimeMs: 7 }];
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0; });
  state.focused = true;
  state.platform = 'android';
  state.scope += 'next';
  state.canGoBack = true;
  state.back.mockClear();
  state.replace.mockClear();
  state.params = { sessionId: 'task', deviceId: 'device', relPath: 'docs/report.pdf', absPath: '' };
  state.sessions = [{ id: 'task', workingDir: '/repo' }];
  state.listDir.mockImplementation(() => new Promise(() => {}));
  state.exportFile.mockReset().mockResolvedValue('https://oss.example.invalid/report.pdf');
  state.exportAbsolute.mockReset().mockResolvedValue('https://oss.example.invalid/abs-report.pdf');
  state.shareTemp.mockReset().mockResolvedValue('file:///cache/share/x/report.pdf');
  state.shareAsync.mockReset().mockResolvedValue(undefined);
  host = document.createElement('div');
  root = createRoot(host);
  storeCachedListing(state.scope, '/repo', 'docs', entries);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

async function renderFocused(focused: boolean) {
  state.focused = focused;
  await act(async () => { root.render(<Screen />); });
}

describe('Android file preview navigation', () => {
  it.each(['report.pdf', 'index.html'])('removes pending %s chrome when the route loses focus', async (name) => {
    state.sessions = [];
    state.params.relPath = 'docs/' + name;
    await renderFocused(true);
    const header = () => host.querySelector('[data-testid="preview.header"]');
    expect(header()).not.toBeNull();
    await renderFocused(false);
    expect(header()).toBeNull();
    await renderFocused(true);
    expect(header()).not.toBeNull();
    expect(state.back).not.toHaveBeenCalled();
  });

  it('hides the loaded header during native back before blur and restores it on re-entry', async () => {
    await renderFocused(true);
    const header = () => host.querySelector('[data-testid="preview.header"]');
    expect(header()).not.toBeNull();
    act(() => state.listeners.get('transitionStart')?.({ data: { closing: true } }));
    expect(header()).toBeNull();
    act(() => state.listeners.get('transitionStart')?.({ data: { closing: false } }));
    expect(header()).not.toBeNull();
    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.back).not.toHaveBeenCalled();
  });

  it('drops an automatically opened image overlay and ignores a late close after blur', async () => {
    state.params.relPath = 'docs/sample.png';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.png', relPath: state.params.relPath, type: 'file', size: 500, mtimeMs: 1 },
    ]);
    state.exportFile.mockResolvedValue('file:///sample.png');
    await renderFocused(true);
    const page = state.pager.renderItem({ item: state.pager.data[0], index: 0 }).props.children.props;
    const lightbox = () => host.querySelector<HTMLButtonElement>('[data-testid="lightbox.close"]');
    expect(lightbox()).not.toBeNull();
    await renderFocused(false);
    expect(lightbox()).toBeNull();
    act(() => page.htmlBrowserActions.onClose());
    expect(state.back).not.toHaveBeenCalled();
    await renderFocused(true);
    expect(lightbox()).not.toBeNull();
    act(() => page.htmlBrowserActions.onClose());
    expect(state.back).not.toHaveBeenCalled();
    act(() => lightbox()!.click());
    expect(state.back).toHaveBeenCalledOnce();
  });

  it('keeps Markdown image dismissal local and discards the overlay on blur', async () => {
    await renderFocused(true);
    const page = state.pager.renderItem({ item: state.pager.data[0], index: 0 }).props.children.props;
    const url = 'file:///embedded.png';
    const openImage = () => page.onOpenMarkdownLightbox({ images: [{ key: 'embedded', url }], initialUrl: url });
    const lightbox = () => host.querySelector<HTMLButtonElement>('[data-testid="lightbox.close"]');
    act(openImage);
    act(() => lightbox()!.click());
    expect(lightbox()).toBeNull();
    expect(state.back).not.toHaveBeenCalled();
    act(openImage);
    await renderFocused(false);
    expect(lightbox()).toBeNull();
    await renderFocused(true);
    expect(lightbox()).toBeNull();
  });

  it('replaces the title and ignores the previous close callback when the same route opens another file', async () => {
    await renderFocused(true);
    const title = () => host.querySelector('[data-testid="preview.header"]')?.textContent;
    expect(title()).toBe('report.pdf');
    const previous = state.pager.renderItem({ item: state.pager.data[0], index: 0 }).props.children.props;
    state.params = { ...state.params, relPath: 'docs/next.pdf' };
    await renderFocused(true);
    expect(title()).toBe('next.pdf');
    act(() => previous.htmlBrowserActions.onClose());
    expect(state.back).not.toHaveBeenCalled();
  });

  it('pops once for rapid close events and keeps the root fallback for the next preview', async () => {
    await renderFocused(true);
    const close = () => host.querySelector<HTMLButtonElement>('[data-testid="preview.close"]')!.click();
    act(() => { close(); close(); });
    expect(state.back).toHaveBeenCalledOnce();
    await renderFocused(false);
    state.canGoBack = false;
    await renderFocused(true);
    act(close);
    expect(state.replace).toHaveBeenCalledExactlyOnceWith('/');
  });
});

describe('reopening a PDF from a task', () => {
  it.each(['relative', 'absolute'])('checks the current version on each open of an iOS %s path', async (kind) => {
    state.platform = 'ios';
    if (kind === 'absolute') {
      state.params.relPath = '';
      state.params.absPath = '/docs/report.pdf';
    }
    const load = kind === 'absolute' ? state.exportAbsolute : state.exportFile;
    load.mockResolvedValueOnce('file:///preview/first.pdf').mockResolvedValueOnce('file:///preview/updated.pdf');

    await renderFocused(true);
    expect(host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri')).toBe('file:///preview/first.pdf');
    await act(async () => { root.render(null); });
    await renderFocused(true);

    expect(load).toHaveBeenCalledTimes(2);
    for (const [options] of load.mock.calls) {
      expect(options).toMatchObject({ stream: false, latest: true });
    }
    expect(host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri')).toBe('file:///preview/updated.pdf');
  });
});

describe('Android PDF preview', () => {
  it('mounts only the selected document even when the pager renders PDF and model neighbors', async () => {
    storeCachedListing(state.scope, '/repo', 'docs', [
      ...entries,
      { ...entries[0], name: 'other.pdf', relPath: 'docs/other.pdf' },
      { ...entries[0], name: 'scene.glb', relPath: 'docs/scene.glb' },
    ]);
    await renderFocused(true);
    expect(state.pager.data).toHaveLength(3);
    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.exportFile.mock.calls[0][2]).toBe('docs/report.pdf');
    expect(state.exportFile.mock.calls[0][0]).toMatchObject({ stream: false, latest: true });
    expect(host.querySelectorAll('[data-testid="pdf.reader"]')).toHaveLength(1);
    expect(state.shareTemp).not.toHaveBeenCalled();
  });

  it('cancels pending export on blur, retries on return and ignores the late result', async () => {
    let finish!: (url: string) => void;
    state.exportFile.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    await renderFocused(false);
    expect(state.exportFile).not.toHaveBeenCalled();
    await renderFocused(true);
    const request = state.exportFile.mock.calls[0][0];
    expect(request.isCancelled()).toBe(false);
    await renderFocused(false);
    expect(request.isCancelled()).toBe(true);
    await renderFocused(true);
    await act(async () => finish('https://example.invalid/old.pdf'));
    expect(host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri')).toBe('https://oss.example.invalid/report.pdf');
    await renderFocused(false);
    await renderFocused(true);
    expect(state.exportFile).toHaveBeenCalledTimes(2);
  });

  it("previews the authorized PDF on Android and shares the original on tap", async () => {
    await act(async () => { root.render(<Screen />); });

    expect(host.querySelector('[data-testid="filePreview.unsupported"]')).toBeNull();
    expect(host.querySelector('[data-testid="pdf.reader"]')
        ?.getAttribute("data-uri"),
    ).toBe("https://oss.example.invalid/report.pdf");
    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.shareAsync).not.toHaveBeenCalled();
    expect(state.pager.scrollEnabled).toBe(false);

    const share = host.querySelector<HTMLButtonElement>(
      '[data-testid="preview.share"]',
    );
    expect(share).not.toBeNull();
    await act(async () => { share!.click(); });

    expect(state.exportFile).toHaveBeenCalledTimes(2);
    expect(state.exportFile.mock.calls[0]?.slice(1)).toEqual(['/repo', 'docs/report.pdf', 7]);
    expect(state.shareTemp).toHaveBeenCalledWith(
      'https://oss.example.invalid/report.pdf', 'application/pdf', 'report.pdf', expect.anything(),
    );
    expect(state.shareAsync).toHaveBeenCalledExactlyOnceWith('file:///cache/share/x/report.pdf', { mimeType: 'application/pdf' });
  });

  it('requests the latest version when opening a workdir PDF preview', async () => {
    await act(async () => { root.render(<Screen />); });

    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.exportFile.mock.calls[0]?.[0]).toMatchObject({ stream: false, latest: true });
  });

  it('requests the latest version when opening an outside-workdir PDF preview', async () => {
    state.params = { sessionId: 'task', deviceId: 'device', absPath: '/tmp/report.pdf' };
    await act(async () => { root.render(<Screen />); });

    expect(state.exportAbsolute).toHaveBeenCalledOnce();
    expect(state.exportAbsolute.mock.calls[0]?.[0]).toMatchObject({ stream: false, latest: true });
    expect(state.exportAbsolute.mock.calls[0]?.[1]).toBe('/tmp/report.pdf');
    expect(host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri')).toBe('https://oss.example.invalid/abs-report.pdf');
  });

  it('keeps existing cache behavior for 3D models handled by the same preview page', async () => {
    state.params = { sessionId: 'task', deviceId: 'device', relPath: 'docs/scene.glb' };
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'scene.glb', relPath: 'docs/scene.glb', type: 'file', size: 1024, mtimeMs: 9 },
    ]);
    await act(async () => { root.render(<Screen />); });

    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.exportFile.mock.calls[0]?.[0]).toMatchObject({ stream: false, latest: false });
  });
});
