// @vitest-environment jsdom
import { createElement, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/preview/[sessionId]';
import FileList from '../../app/files/[sessionId]';
import { AndroidFileExportProvider } from '@/session/AndroidFileExportHost';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { storeCachedListing } from '@/session/fileBrowserCache';

const state = vi.hoisted(() => ({
  focused: true,
  scope: '',
  geometry: { width: 390, height: 844, insets: { top: 0, right: 0, bottom: 0, left: 0 }, regions: [] as Array<{ kind: 'division' | 'occlusion'; x: number; y: number; width: number; height: number }> },
  listeners: new Map<string, (event: { data: { closing: boolean } }) => void>(),
  back: vi.fn(),
  replace: vi.fn(),
  canGoBack: true,
  sessions: [{ id: 'task', workingDir: '/repo' }],
  listDir: vi.fn(),
  exportFile: vi.fn(),
  fetchMedia: vi.fn(),
  shareTemp: vi.fn(),
  shareAsync: vi.fn(),
  prepareShare: vi.fn(),
  discardShare: vi.fn(),
  appState: 'active',
  appStateListeners: new Set<(state: string) => void>(),
  userCloseEpoch: 0,
  userCloseListeners: new Set<() => void>(),
  pager: null as any,
  params: { sessionId: 'task', deviceId: 'device', relPath: 'docs/report.pdf' },
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID, style }: { children?: ReactNode; testID?: string; style?: unknown }) =>
    createElement('div', { 'data-testid': testID, 'data-layout': testID === 'fileExport.host' ? JSON.stringify(style) : undefined }, children);
  const Pressable = ({ children, onPress, onLongPress, testID }: { children?: ReactNode; onPress?: () => void; onLongPress?: () => void; testID?: string;
  }) =>
    createElement(testID?.endsWith('Overlay') ? 'div' : 'button', { 'data-testid': testID, onClick: onPress, onContextMenu: onLongPress }, children);
  return {
    View, Text: View, Modal: ({ children, visible }: { children: ReactNode; visible?: boolean }) => visible ? children : null,
    RefreshControl: () => null,
    AppState: {
      get currentState() { return state.appState; },
      addEventListener: (_event: string, listener: (status: string) => void) => {
        state.appStateListeners.add(listener);
        return { remove: () => state.appStateListeners.delete(listener) };
      },
    },
    ScrollView: View, Pressable, ActivityIndicator: () => null, Alert: {}, Platform: { OS: 'android' },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: (props: { data: unknown[]; renderItem: (row: { item: unknown; index: number }) => ReactNode;
      ListHeaderComponent?: ReactNode;
    }) => {
      state.pager = props;
      return createElement('div', null, props.ListHeaderComponent, props.data.map((item, index) => createElement('div', { key: index }, props.renderItem({ item, index }))));
    },
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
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
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => state.focused ? effect() : undefined, [effect, state.focused]),
  };
});
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ SystemNavigationBack: () => null, useSystemNavigationBack: () => false }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => state.geometry }));
vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({ top: 0, bottom: 0, left: 12, right: 12, bottomRight: 12, contentTop: 48, documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false }) }));
vi.mock('@/auth/AuthContext', () => { const auth = {}; return { useAuth: () => auth }; });
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = {
    openLink: async () => {},
    status: 'online',
    connectionEpoch: 1,
    getPresenceAvailability: () => true,
    subscribe: async () => {},
    unsubscribe: async () => {},
  };
  return { useDeviceLink: () => link };
});
vi.mock('@/device-link/fileBrowserWatch', () => ({ onFileBrowserWatchEvent: () => () => {} }));
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'available' }));
vi.mock('@/components/ConnectionBanner', () => ({ useShowConnectionBanner: () => false, ConnectionBanner: () => null }));
vi.mock('@/device-link/AgentNetRefusalBanner', () => ({ AgentNetRefusalBanner: () => null }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null, pickFileIcon: () => () => null }));
vi.mock('@/components/FileTypeTile', () => ({ FileTypeTile: () => null }));
vi.mock('@/components/FileBrowserEmptyState', () => ({ FileBrowserEmptyState: () => null }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/platform/ModalContentArea', () => ({ ModalContentArea: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ simpleScreenSafeAreaEdges: () => [], usesNativeStackHeader: () => false }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => () => {} }));
vi.mock('@/session/FileBrowserGridList', () => ({ FileBrowserGridList: () => null }));
vi.mock('@/session/fileBrowserPrefs', () => {
  const prefs = { sort: 'name', view: 'list' };
  return { readFileBrowserPrefs: async () => prefs, readFileBrowserPrefsSync: () => prefs };
});
vi.mock('@/device-link/useDeviceLinkActions', () => {
  const actions = {
    openLink: async () => {},
    getUserCloseEpoch: () => state.userCloseEpoch,
    onUserClose: (_device: string, listener: () => void) => {
      state.userCloseListeners.add(listener);
      return () => state.userCloseListeners.delete(listener);
    },
  };
  return { useDeviceLinkActions: () => actions };
});
vi.mock('@/device-link/unresponsiveDevicesStore', () => { const devices = new Set(); return { useUnresponsiveDevices: () => devices }; });
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (read: () => unknown) => read() }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = {
    getSession: () => new Promise(() => {}),
    fetchRemoteMedia: state.fetchMedia,
    fileBrowser: { get cacheScope() { return state.scope; }, listDir: state.listDir },
  };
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
vi.mock('lucide-react-native', () => Object.fromEntries(['ArrowDownToLine', 'ArrowDownAZ', 'ArrowDownWideNarrow', 'Check', 'ChevronDown', 'ChevronRight', 'Copy', 'Database', 'Ellipsis', 'Eye', 'File', 'Folder', 'History', 'Info', 'LayoutGrid', 'List', 'MessageSquarePlus', 'Search', 'Share', 'X'].map((key) => [key, () => null])));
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
vi.mock('@/session/remoteAbsFileFetch', () => ({ adaptTextFilePreviewResult: () => null, fetchRemoteAbsFileToUrl: () => Promise.resolve(''), fetchRemoteAbsFileToMedia: () => Promise.resolve({ url: '' }) }));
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
vi.mock('@/components/MobilePrimitives', () => ({
  ScreenBackButton: () => null,
  MainWindowActionButton: ({ action }: { action: { label: string; onPress: () => void; testID?: string } }) => (
    <button data-testid={action.testID} onClick={action.onPress}>{action.label}</button>
  ),
}));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/MarkdownFileReader', () => ({}));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({
  NativeVideoPlayer: ({ url }: { url: string }) => <div data-testid="fixture.video" data-url={url} />,
}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: ({ onClose, onShareImage }: { onClose(): void; onShareImage?: () => void }) => (
  <>
    <button data-testid="lightbox.close" onClick={onClose} />
    {onShareImage ? <button data-testid="lightbox.share" onClick={onShareImage} /> : null}
  </>
) }));
vi.mock('@/session/sentAttachmentThumbStore', () => ({ resolveSentAttachmentThumb: async () => null }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({
  downloadRemoteMediaShareTemp: state.shareTemp,
  prepareRemoteMediaShareTemp: state.prepareShare,
  retainRemoteFilePreview: async (uri: string) => ({ uri, release() {} }),
}));

const entries = [{ name: 'report.pdf', relPath: 'docs/report.pdf', type: 'file' as const, size: 12200, mtimeMs: 7 }];
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0; });
  state.focused = true;
  state.geometry = { width: 390, height: 844, insets: { top: 0, right: 0, bottom: 0, left: 0 }, regions: [] };
  state.scope += 'next';
  state.canGoBack = true;
  state.back.mockClear();
  state.replace.mockClear();
  state.params.relPath = 'docs/report.pdf';
  state.sessions = [{ id: 'task', workingDir: '/repo' }];
  state.listDir.mockImplementation(() => new Promise(() => {}));
  state.exportFile.mockReset().mockResolvedValue('https://oss.example.invalid/report.pdf');
  state.fetchMedia.mockReset();
  state.shareTemp.mockReset().mockResolvedValue('file:///cache/share/x/report.pdf');
  state.shareAsync.mockReset().mockResolvedValue(undefined);
  state.discardShare.mockReset();
  state.prepareShare.mockReset().mockResolvedValue({
    uri: 'file:///cache/share/android/report.pdf',
    discard: state.discardShare,
  });
  state.appState = 'active';
  setMobileAuthOwner('synthetic-fixture');
  revokedDevicesStore.clearAll();
  host = document.createElement('div');
  root = createRoot(host);
  storeCachedListing(state.scope, '/repo', 'docs', entries);
});
afterEach(() => {
  act(() => root.unmount());
  setMobileAuthOwner(null);
  revokedDevicesStore.clearAll();
  vi.unstubAllGlobals();
});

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
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function press(testId: string) {
  const button = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  expect(button, testId).not.toBeNull();
  button!.click();
}

async function renderManagedPreview(showPreview = true) {
  await act(async () => {
    root.render(
      <AndroidFileExportProvider>
        {showPreview ? <Screen /> : <div data-testid="other.route" />}
      </AndroidFileExportProvider>,
    );
  });
}

function setAppState(status: string) {
  state.appState = status;
  for (const listener of state.appStateListeners) listener(status);
}

describe('Android workspace file export across screens', () => {
  it('finishes leaving the actual preview during remote transfer and shares only on explicit tap', async () => {
    await renderManagedPreview();
    const receive = deferred<string>();
    state.exportFile.mockReturnValueOnce(receive.promise);
    await act(async () => press('preview.share'));
    const request = state.exportFile.mock.lastCall![0];
    expect(state.exportFile).toHaveBeenCalledTimes(2);
    act(() => press('preview.close'));
    expect(state.back).toHaveBeenCalledOnce();
    act(() => state.listeners.get('transitionStart')?.({ data: { closing: true } }));
    state.focused = false;
    await renderManagedPreview(false);
    expect(host.querySelector('[data-testid="other.route"]')).not.toBeNull();
    expect(request.isCancelled()).toBe(false);
    expect(host.querySelector('[data-testid="fileExport.notice"]')?.textContent).toContain('report.pdf');
    await act(async () => {
      request.onProgress(3, 10);
      press('fileExport.collapse');
    });
    expect(host.querySelector('[data-testid="fileExport.expand"]')?.textContent).toContain('30%');
    await act(async () => receive.resolve('https://oss.example.invalid/synthetic-report.pdf'));
    expect(state.prepareShare).toHaveBeenCalledExactlyOnceWith(
      'https://oss.example.invalid/synthetic-report.pdf', 'application/pdf', 'report.pdf',
      expect.any(AbortSignal), expect.any(Function),
    );
    expect(state.shareAsync).not.toHaveBeenCalled();
    await act(async () => press('fileExport.expand'));
    await act(async () => { press('fileExport.share'); press('fileExport.share'); });
    expect(state.shareAsync).toHaveBeenCalledExactlyOnceWith(
      'file:///cache/share/android/report.pdf', { mimeType: 'application/pdf' },
    );
    expect(state.discardShare).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="fileExport.notice"]')).toBeNull();
  });

  it('retains the device copy on navigation, cancels explicitly, and discards an abandoned late result', async () => {
    await renderManagedPreview();
    const copy = deferred<{ uri: string; discard: () => void }>();
    state.prepareShare.mockReturnValueOnce(copy.promise);
    state.shareTemp.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => press('preview.share'));
    const signal = (state.prepareShare.mock.lastCall ?? state.shareTemp.mock.lastCall)![3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await renderManagedPreview(false);
    expect(signal.aborted).toBe(false);
    await act(async () => press('fileExport.dismiss'));
    expect(signal.aborted).toBe(true);
    await act(async () => copy.resolve({ uri: 'file:///cache/late.pdf', discard: state.discardShare }));
    expect(state.discardShare).toHaveBeenCalledOnce();
    expect(state.shareAsync).not.toHaveBeenCalled();
  });

  it.each(['account', 'revocation', 'disconnect'])('removes stale results when the %s scope changes', async (scope) => {
    await renderManagedPreview();
    const copy = deferred<{ uri: string; discard: () => void }>();
    state.prepareShare.mockReturnValueOnce(copy.promise);
    await act(async () => press('preview.share'));
    await renderManagedPreview(false);
    const signal = state.prepareShare.mock.lastCall![3] as AbortSignal;
    act(() => {
      if (scope === 'account') setMobileAuthOwner('another-fixture');
      if (scope === 'revocation') revokedDevicesStore.markRevoked('device');
      if (scope === 'disconnect') {
        state.userCloseEpoch++;
        for (const close of state.userCloseListeners) close();
      }
    });
    expect(signal.aborted).toBe(true);
    await act(async () => copy.resolve({ uri: 'file:///cache/abandoned.pdf', discard: state.discardShare }));
    expect(state.discardShare).toHaveBeenCalledOnce();
    expect(state.shareAsync).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="fileExport.notice"]')).toBeNull();
  });


  it.each([0, 7])('exports the original from the actual video preview at file version %s', async (mtimeMs) => {
    state.params.relPath = 'docs/sample.mp4';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.mp4', relPath: state.params.relPath, type: 'file', size: 50_000, mtimeMs },
    ]);
    const release = vi.fn();
    const previewUri = 'file:///cache/already-playing.mp4';
    let reads = 0;
    state.exportFile.mockImplementation(async (options: { playback?: boolean }) => options.playback
      ? { url: previewUri, mimeType: 'video/mp4', isAvailable: () => true, protectLocalFile: () => release }
      : 'https://oss.example.invalid/fresh-' + (++reads) + '.mp4');
    await renderManagedPreview();
    expect(host.querySelector('[data-testid="fixture.video"]')?.getAttribute('data-url')).toBe(previewUri);

    await act(async () => { press('preview.share'); press('preview.share'); });
    await act(async () => press('preview.share'));
    expect(state.shareAsync).not.toHaveBeenCalled();
    const sources = state.prepareShare.mock.calls.map(([url]) => url);
    if (mtimeMs === 0) {
      expect(sources).toEqual(['https://oss.example.invalid/fresh-1.mp4', 'https://oss.example.invalid/fresh-2.mp4']);
      expect(state.exportFile.mock.calls.slice(1).map(([options]) => options.skipCache)).toEqual([true, true]);
      expect(state.discardShare).toHaveBeenCalledOnce();
    } else {
      expect(sources).toEqual([previewUri]);
      expect(reads).toBe(0);
      expect(state.discardShare).not.toHaveBeenCalled();
    }
  });


  it.each([
    { mtimeMs: 8, size: 50_000 },
    { mtimeMs: 7, size: 60_000 },
  ])('exports current bytes after refreshed metadata $mtimeMs/$size differs from playback', async (updated) => {
    state.params.relPath = 'docs/updated.mp4';
    const prior = { name: 'updated.mp4', relPath: state.params.relPath, type: 'file' as const, size: 50_000, mtimeMs: 7 };
    storeCachedListing(state.scope, '/repo', 'docs', [prior]);
    const listing = deferred<(typeof prior)[]>();
    state.listDir.mockReturnValueOnce(listing.promise);
    const playerUri = 'file:///cache/prior.mp4';
    const freshUri = 'https://oss.example.invalid/current.mp4';
    state.exportFile.mockImplementation(async (options: { playback?: boolean }) => options.playback
      ? { url: playerUri, mimeType: 'video/mp4', isAvailable: () => true, protectLocalFile: () => () => {} }
      : freshUri);
    await renderManagedPreview();
    expect(host.querySelector('[data-testid="fixture.video"]')?.getAttribute('data-url')).toBe(playerUri);
    await act(async () => listing.resolve([{ ...prior, ...updated }]));
    expect(host.querySelector('[data-testid="fixture.video"]')?.getAttribute('data-url')).toBe(playerUri);
    await act(async () => press('preview.share'));
    expect(state.exportFile.mock.lastCall?.slice(1)).toEqual(['/repo', 'docs/updated.mp4', updated.mtimeMs]);
    expect(state.exportFile.mock.lastCall?.[0]).toMatchObject({ stream: false, skipCache: true });
    expect(state.prepareShare).toHaveBeenCalledExactlyOnceWith(
      freshUri, 'video/mp4', 'updated.mp4', expect.any(AbortSignal), expect.any(Function),
    );
    expect(state.shareAsync).not.toHaveBeenCalled();
  });


  it('downloads original image bytes without forcing a refresh of the visible preview', async () => {
    state.params.relPath = 'docs/sample.png';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.png', relPath: state.params.relPath, type: 'file', size: 500, mtimeMs: 7 },
    ]);
    state.exportFile.mockResolvedValueOnce('file:///cache/preview.png')
      .mockResolvedValueOnce('data:image/png;base64,AQ==');
    await renderManagedPreview();
    expect(state.exportFile.mock.calls[0]?.[0]).toMatchObject({ stream: false });
    expect(state.exportFile.mock.calls[0]?.[0].skipCache).toBeUndefined();
    await act(async () => press('lightbox.share'));
    expect(state.exportFile.mock.lastCall?.[0]).toMatchObject({ stream: false, skipCache: true });
    expect(state.prepareShare).toHaveBeenCalledExactlyOnceWith(
      'data:image/png;base64,AQ==', 'image/png', 'sample.png', expect.any(AbortSignal), expect.any(Function),
    );
    expect(state.shareAsync).not.toHaveBeenCalled();
  });

  it('reserves the file-export controls in one valid pane of a foldable window', async () => {
    state.geometry = {
      width: 690, height: 844, insets: { top: 12, right: 8, bottom: 24, left: 8 },
      regions: [{ kind: 'division', x: 340, y: 0, width: 20, height: 844 }],
    };
    await renderManagedPreview();
    state.exportFile.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => press('preview.share'));
    const overlay = host.querySelector('[data-testid="fileExport.host"]')!;
    const [, layout] = JSON.parse(overlay.getAttribute('data-layout')!);
    expect(layout.left).toBeGreaterThanOrEqual(360);
    expect(layout.left + layout.width).toBeLessThanOrEqual(682);
  });

  it('marks the incomplete transfer interrupted on actual app-background events and permits a new attempt', async () => {
    await renderManagedPreview();
    const copy = deferred<{ uri: string; discard: () => void }>();
    state.prepareShare.mockReturnValueOnce(copy.promise);
    await act(async () => press('preview.share'));
    const signal = state.prepareShare.mock.lastCall![3] as AbortSignal;
    act(() => setAppState('background'));
    expect(signal.aborted).toBe(true);
    expect(host.querySelector('[data-testid="fileExport.notice"]')?.textContent).toContain('interrupted');
    expect(host.querySelector('[data-testid="fileExport.share"]')).toBeNull();
    await act(async () => copy.resolve({ uri: 'file:///cache/old.pdf', discard: state.discardShare }));
    expect(state.discardShare).toHaveBeenCalledOnce();
    act(() => setAppState('active'));
    await act(async () => press('preview.share'));
    expect(state.prepareShare).toHaveBeenCalledTimes(2);
    expect(state.shareAsync).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="fileExport.share"]')).not.toBeNull();
  });
});

describe('Android workspace file list export', () => {
  it('starts via a real file row context action and reaches Share on another screen', async () => {
    state.params.relPath = 'docs';
    await act(async () => root.render(<AndroidFileExportProvider><FileList /></AndroidFileExportProvider>));
    const row = host.querySelector('[data-testid="files.row.report.pdf"]');
    expect(row).not.toBeNull();
    const receive = deferred<string>();
    state.exportFile.mockReturnValueOnce(receive.promise);
    act(() => row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    await act(async () => press('files.context.share'));
    expect(state.exportFile).toHaveBeenCalledOnce();
    await renderManagedPreview(false);
    expect(state.exportFile.mock.lastCall![0].isCancelled()).toBe(false);
    await act(async () => receive.resolve('https://oss.example.invalid/synthetic-list.pdf'));
    expect(state.shareAsync).not.toHaveBeenCalled();
    await act(async () => press('fileExport.share'));
    expect(state.shareAsync).toHaveBeenCalledOnce();
  });
});

const imageBefore = 'data:image/png;base64,AA==';
const imageAfter = 'data:image/png;base64,AQ==';
const imageMedia = (inlineBase64: string) => ({ ossKey: '', inlineBase64, mimeType: 'image/png', size: 1 });

async function renderFileListImage(mtimeMs: number) {
  state.params.relPath = 'docs';
  storeCachedListing(state.scope, '/repo', 'docs', [
    { name: 'sample.png', relPath: 'docs/sample.png', type: 'file', size: 110, mtimeMs },
  ]);
  await act(async () => root.render(<AndroidFileExportProvider><FileList /></AndroidFileExportProvider>));
}

async function exportListImage() {
  const row = host.querySelector('[data-testid="files.row.sample.png"]');
  expect(row).not.toBeNull();
  act(() => row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
  await act(async () => press('files.context.share'));
}

describe('Android file-list original image export', () => {
  it('coalesces while receiving and gets fresh bytes for the next explicit unversioned export', async () => {
    await renderFileListImage(0);
    const original = deferred<string>();
    const presentation = deferred<ReturnType<typeof imageMedia>>();
    state.exportFile.mockReturnValueOnce(original.promise).mockResolvedValueOnce(imageAfter);
    state.fetchMedia.mockReturnValueOnce(presentation.promise).mockResolvedValueOnce(imageMedia('AQ=='));
    await exportListImage();
    await exportListImage();
    expect(state.exportFile.mock.calls.length + state.fetchMedia.mock.calls.length).toBe(1);
    await act(async () => { original.resolve(imageBefore); presentation.resolve(imageMedia('AA==')); });
    await exportListImage();
    expect(state.prepareShare.mock.calls.map(([uri]) => uri)).toEqual([imageBefore, imageAfter]);
    expect(state.exportFile.mock.calls.map(([options]) => [options.stream, options.skipCache])).toEqual([[false, true], [false, true]]);
    expect(state.fetchMedia).not.toHaveBeenCalled();
    expect(state.discardShare).toHaveBeenCalledOnce();
    expect(state.shareAsync).not.toHaveBeenCalled();
  });

  it('uses the original again when only the listed size changes at the same positive timestamp', async () => {
    const listing = deferred<Array<{ name: string; relPath: string; type: 'file'; size: number; mtimeMs: number }>>();
    state.listDir.mockReturnValueOnce(listing.promise);
    state.exportFile.mockResolvedValueOnce(imageBefore).mockResolvedValueOnce(imageAfter);
    state.fetchMedia.mockResolvedValueOnce(imageMedia('AA==')).mockResolvedValueOnce(imageMedia('AQ=='));
    await renderFileListImage(7);
    await exportListImage();
    await exportListImage();
    expect(state.prepareShare).toHaveBeenCalledOnce();
    expect(state.discardShare).not.toHaveBeenCalled();
    await act(async () => press('fileExport.dismiss'));
    await act(async () => listing.resolve([
      { name: 'sample.png', relPath: 'docs/sample.png', type: 'file', size: 220, mtimeMs: 7 },
    ]));
    expect(host.querySelector('[data-testid="files.row.sample.png"]')?.textContent).toContain('220');
    await exportListImage();
    expect(state.prepareShare.mock.calls.map(([uri]) => uri)).toEqual([imageBefore, imageAfter]);
    expect(state.exportFile.mock.lastCall?.[0]).toMatchObject({ stream: false, skipCache: true });
    expect(state.fetchMedia).not.toHaveBeenCalled();
    expect(state.shareAsync).not.toHaveBeenCalled();
  });
});
