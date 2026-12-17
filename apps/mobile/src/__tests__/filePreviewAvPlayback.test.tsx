// @vitest-environment jsdom
import { createElement, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/preview/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';

const state = vi.hoisted(() => ({
  scope: '',
  focused: true,
  listDir: vi.fn(),
  exportRemoteFile: vi.fn(),
  fetchRemoteAbsFileToMedia: vi.fn(),
  nativePlayer: null as { url: string; onError: (detail: string) => void } | null,
  webPlayer: null as {
    url: string;
    mimeType?: string;
    onStatusChange?: (status: { type: string; state: string; error?: string }) => void;
  } | null,
  params: { sessionId: 'task', deviceId: 'device', relPath: 'clips/drizzle-cross.webm' } as {
    sessionId: string;
    deviceId: string;
    relPath?: string;
    absPath?: string;
  },
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  const Pressable = ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress }, children);
  return {
    View,
    Text: View,
    ScrollView: View,
    Pressable,
    ActivityIndicator: () => null,
    Alert: {},
    Platform: { OS: 'ios' },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: (props: { data: unknown[]; renderItem: (row: { item: unknown; index: number }) => ReactNode }) =>
      createElement(
        'div',
        null,
        props.data.map((item, index) => createElement('div', { key: index }, props.renderItem({ item, index }))),
      ),
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-router', () => {
  const router = {};
  return {
    Stack: { Screen: () => null },
    useLocalSearchParams: () => state.params,
    useRouter: () => router,
    useNavigation: () => router,
    useIsFocused: () => state.focused,
    useFocusEffect: () => {},
  };
});
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ SystemNavigationBack: () => null, useSystemNavigationBack: () => false }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ width: 390, insets: { left: 0, right: 0 } }) }));
vi.mock('@/session/usePreviewChromeFrame', () => ({
  usePreviewChromeFrame: () => ({
    top: 0,
    bottom: 0,
    left: 12,
    right: 12,
    contentTop: 48,
    documentContentTop: 64,
    documentHeaderHeight: 64,
    sharedStatusRow: false,
  }),
}));
vi.mock('@/auth/AuthContext', () => { const auth = {}; return { useAuth: () => auth }; });
vi.mock('@/device-link/DeviceLinkContext', () => { const link = { openLink: async () => {} }; return { useDeviceLink: () => link }; });
vi.mock('@/device-link/useDeviceLinkActions', () => {
  const actions = { openLink: async () => {} };
  return { useDeviceLinkActions: () => actions };
});
vi.mock('@/device-link/unresponsiveDevicesStore', () => { const devices = new Set(); return { useUnresponsiveDevices: () => devices }; });
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (read: () => unknown) => read() }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = { fileBrowser: { get cacheScope() { return state.scope; }, listDir: state.listDir } };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => {
  const sessions = [{ id: 'task', workingDir: '/repo' }];
  return { useRemoteSessions: () => sessions, remoteSessionStore: {} };
});
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    monoFont: 'monospace',
    useTheme: () => ({ colors: tokens.darkColors }),
    useThemedStyles: (make: (c: typeof tokens.darkColors) => unknown) => make(tokens.darkColors),
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {}, multiRemove: async () => {} },
}));
vi.mock('lucide-react-native', () =>
  Object.fromEntries(['ArrowDownToLine', 'Copy', 'Database', 'File', 'Info', 'MessageSquarePlus', 'Share'].map((key) => [key, () => null])),
);
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('expo-sharing', () => ({ shareAsync: vi.fn() }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('expo-file-system', () => ({ File: class { exists = false; } }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));
vi.mock('@/session/DiagramDocumentPreview', () => ({ DiagramDocumentPreview: () => null }));
vi.mock('@/session/TextDocumentPreview', () => ({ TextDocumentPreview: () => null }));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));
vi.mock('@/session/remoteAbsFileFetch', () => ({
  adaptTextFilePreviewResult: () => null,
  fetchRemoteAbsFileToUrl: () => Promise.resolve(''),
  fetchRemoteAbsFileToMedia: state.fetchRemoteAbsFileToMedia,
}));
vi.mock('@/session/fileBrowserExport', () => ({
  exportRemoteFileToUrl: () => Promise.resolve(''),
  exportRemoteFile: state.exportRemoteFile,
}));
vi.mock('@/session/HtmlFileReader', () => ({ HtmlSnapshotReader: () => null }));
vi.mock('@/session/HtmlPreviewLoading', () => ({ HtmlPreviewLoading: () => null }));
vi.mock('@/session/HtmlBrowserChrome', () => ({ HtmlBrowserChrome: () => null }));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({ HtmlWebsiteBrowser: () => null }));
vi.mock('@/session/mobileHtmlPreview', () => ({ prepareMobileHtmlPreview: () => Promise.resolve(null) }));
vi.mock('@/session/useHtmlSnapshot', () => ({ useHtmlSnapshot: () => ({ preview: null, error: null, foreground: true, retry: () => {}, onNavigationStateChange: () => {} }) }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { label: string; onPress: () => void } }) =>
    createElement('button', { 'data-testid': 'filePreview.retry', onClick: action.onPress }, action.label),
}));
vi.mock('@/session/MarkdownFileReader', () => ({ MarkdownFileReader: () => null }));
vi.mock('@/session/useMarkdownDocumentImages', () => ({ useMarkdownDocumentImages: () => ({ resolvedImages: {}, buildLightboxSession: () => null }) }));
vi.mock('@/session/mediaPlayerWebView', () => ({
  RemoteMediaPlayerWebView: (props: {
    url: string;
    mimeType?: string;
    onStatusChange?: (status: { type: string; state: string; error?: string }) => void;
  }) => {
    state.webPlayer = props;
    return createElement('div', { 'data-testid': 'filePreview.webPlayer', 'data-url': props.url, 'data-mime': props.mimeType ?? '' });
  },
}));
vi.mock('@/session/NativeVideoPlayer', () => ({
  NativeVideoPlayer: (props: { url: string; onError: (detail: string) => void }) => {
    state.nativePlayer = props;
    return createElement('div', { 'data-testid': 'filePreview.nativePlayer', 'data-url': props.url });
  },
}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: vi.fn(), retainRemoteFilePreview: vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.detail ? `${key}:${String(params.detail)}` : key,
    i18n: { language: 'en' },
  }),
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    cb();
    return 0;
  });
  state.scope += 'av';
  state.focused = true;
  state.listDir.mockImplementation(() => new Promise(() => {}));
  state.exportRemoteFile.mockReset();
  state.fetchRemoteAbsFileToMedia.mockReset();
  state.nativePlayer = null;
  state.webPlayer = null;
  state.params = { sessionId: 'task', deviceId: 'device', relPath: 'clips/drizzle-cross.webm' };
  host = document.createElement('div');
  root = createRoot(host);
  storeCachedListing(state.scope, '/repo', 'clips', [
    { name: 'drizzle-cross.webm', relPath: 'clips/drizzle-cross.webm', type: 'file', size: 120_000, mtimeMs: 11 },
  ]);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('AvPreviewPage iOS WebM transcoding and retry lifecycle', () => {
  it.each([11, 22])('keeps preview playback on the listed file revision (mtime=%s)', async mtimeMs => {
    type Listing = Array<{ name: string; relPath: string; type: string; size: number; mtimeMs: number }>;
    let finishListing!: (entries: Listing) => void;
    state.listDir.mockImplementation(() => new Promise<Listing>(resolve => { finishListing = resolve; }));
    const releaseOld = vi.fn();
    const releaseNew = vi.fn();
    const urlOld = 'file:///fixtures/cached.mp4';
    const urlNew = 'file:///fixtures/current.mp4';
    state.exportRemoteFile
      .mockResolvedValueOnce({ url: urlOld, mimeType: 'video/mp4', protectLocalFile: () => releaseOld })
      .mockResolvedValueOnce({ url: urlNew, mimeType: 'video/mp4', protectLocalFile: () => releaseNew });

    const videoUrl = () => host.querySelector('[data-testid="filePreview.nativePlayer"]')?.getAttribute('data-url');
    await act(async () => root.render(<Screen />));
    expect(videoUrl()).toBe(urlOld);
    expect(state.exportRemoteFile).toHaveBeenCalledTimes(1);
    expect(state.exportRemoteFile.mock.calls[0].slice(1)).toEqual(['/repo', state.params.relPath, 11]);
    expect(releaseOld).not.toHaveBeenCalled();

    await act(async () => finishListing([{
      name: 'drizzle-cross.webm', relPath: state.params.relPath!, type: 'file', size: 120_000, mtimeMs,
    }]));
    if (mtimeMs === 11) {
      expect(videoUrl()).toBe(urlOld);
      expect(state.exportRemoteFile).toHaveBeenCalledTimes(1);
      expect(releaseOld).not.toHaveBeenCalled();
    } else {
      expect(videoUrl()).toBe(urlNew);
      expect(state.exportRemoteFile).toHaveBeenCalledTimes(2);
      expect(state.exportRemoteFile.mock.calls[1].slice(1)).toEqual(['/repo', state.params.relPath, 22]);
      expect(releaseOld).toHaveBeenCalledOnce();
      expect(releaseNew).not.toHaveBeenCalled();
    }
  });

  it('requests playback and mp4 compat on iOS, retries playback without re-fetching, and releases protected source on unmount', async () => {
    const release = vi.fn();
    state.exportRemoteFile.mockResolvedValue({
      url: 'http://127.0.0.1:41000/compat',
      mimeType: 'video/mp4',
      size: 90_000,
      isAvailable: () => true,
      protectLocalFile: () => release,
    });

    await act(async () => {
      root.render(<Screen />);
    });

    expect(state.exportRemoteFile).toHaveBeenCalledTimes(1);
    expect(state.exportRemoteFile.mock.calls[0]?.[0]).toMatchObject({
      stream: true,
      playback: true,
      videoCompat: 'mp4',
    });
    expect(host.querySelector('[data-testid="filePreview.nativePlayer"]')?.getAttribute('data-url')).toBe(
      'http://127.0.0.1:41000/compat',
    );

    act(() => state.nativePlayer!.onError('decoder hiccup'));
    expect(host.querySelector('[data-testid="filePreview.webPlayer"]')?.getAttribute('data-mime')).toBe('video/mp4');

    act(() => state.webPlayer!.onStatusChange?.({ type: 'xdt-media-player/status', state: 'error', error: 'stalled' }));
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.retry"]');
    expect(retryBtn).not.toBeNull();
    expect(host.textContent).toContain('files.preview.playbackFailed');

    await act(async () => {
      retryBtn!.click();
    });
    expect(state.exportRemoteFile).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="filePreview.nativePlayer"]')?.getAttribute('data-url')).toBe(
      'http://127.0.0.1:41000/compat',
    );

    act(() => state.nativePlayer!.onError('dead url'));
    act(() => state.webPlayer!.onStatusChange?.({ type: 'xdt-media-player/status', state: 'error', error: '404' }));
    const secondRetryBtn = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.retry"]');
    expect(secondRetryBtn).not.toBeNull();
    await act(async () => {
      secondRetryBtn!.click();
    });
    expect(state.exportRemoteFile).toHaveBeenCalledTimes(2);
    expect(state.exportRemoteFile.mock.calls[1]?.[0]).toMatchObject({ skipCache: true });

    act(() => root.unmount());
    expect(release).toHaveBeenCalled();
  });

  it('never passes application/octet-stream to RemoteMediaPlayerWebView when an old host omits mimeType', async () => {
    storeCachedListing(state.scope, '/repo', 'clips', [
      { name: 'demo.mp4', relPath: 'clips/demo.mp4', type: 'file', size: 100_000, mtimeMs: 12 },
    ]);
    state.params = { sessionId: 'task', deviceId: 'device', relPath: 'clips/demo.mp4' };
    state.exportRemoteFile.mockResolvedValue({
      url: 'https://oss.example/demo.mp4',
      mimeType: 'application/octet-stream',
      size: 100_000,
    });

    await act(async () => {
      root.render(<Screen />);
    });
    act(() => state.nativePlayer!.onError('fallback'));
    expect(host.querySelector('[data-testid="filePreview.webPlayer"]')?.getAttribute('data-mime')).toBe('video/mp4');
  });

  it('shows unsupported format and Export/Share CTA without pointless retry when an old host returns raw WebM on iOS', async () => {
    state.params = { sessionId: 'task', deviceId: 'device', absPath: '/tmp/drizzle-cross.webm' };
    state.fetchRemoteAbsFileToMedia.mockResolvedValue({
      url: 'https://oss.example/drizzle-cross.webm',
      ossKey: 'oss/raw-webm',
      mimeType: 'video/webm',
      size: 120_000,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      previewable: true,
    });

    await act(async () => {
      root.render(<Screen />);
    });

    expect(state.fetchRemoteAbsFileToMedia).toHaveBeenCalledTimes(1);
    expect(state.fetchRemoteAbsFileToMedia.mock.calls[0]?.[0]).toMatchObject({
      mediaKind: 'video',
      videoCompat: 'mp4',
      stream: true,
    });

    act(() => state.nativePlayer!.onError('unsupported codec'));
    act(() => state.webPlayer!.onStatusChange?.({ type: 'xdt-media-player/status', state: 'error', error: '4' }));

    expect(host.textContent).toContain('files.preview.unsupportedVideoFormat');
    expect(host.querySelector('[data-testid="filePreview.retry"]')).toBeNull();
    expect(host.querySelector('[data-testid="filePreview.unsupportedDownload"]')).not.toBeNull();
  });

  it('refreshes an expired signed URL without skipCache on first retry, then escalates to skipCache on second failure', async () => {
    state.exportRemoteFile
      .mockResolvedValueOnce({
        url: 'https://cdn.example/expired.mp4',
        mimeType: 'video/mp4',
        size: 90_000,
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      })
      .mockResolvedValueOnce({
        url: 'https://cdn.example/refreshed.mp4',
        mimeType: 'video/mp4',
        size: 90_000,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .mockResolvedValueOnce({
        url: 'https://cdn.example/reuploaded.mp4',
        mimeType: 'video/mp4',
        size: 90_000,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

    await act(async () => {
      root.render(<Screen />);
    });
    expect(state.exportRemoteFile).toHaveBeenCalledTimes(1);

    act(() => state.nativePlayer!.onError('403 expired'));
    act(() => state.webPlayer!.onStatusChange?.({ type: 'xdt-media-player/status', state: 'error', error: '403' }));
    const firstRetryBtn = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.retry"]');
    expect(firstRetryBtn).not.toBeNull();
    await act(async () => {
      firstRetryBtn!.click();
    });
    expect(state.exportRemoteFile).toHaveBeenCalledTimes(2);
    expect(state.exportRemoteFile.mock.calls[1]?.[0]).toMatchObject({ skipCache: false });

    act(() => state.nativePlayer!.onError('still broken'));
    act(() => state.webPlayer!.onStatusChange?.({ type: 'xdt-media-player/status', state: 'error', error: 'broken' }));
    const secondRetryBtn = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.retry"]');
    expect(secondRetryBtn).not.toBeNull();
    await act(async () => {
      secondRetryBtn!.click();
    });
    expect(state.exportRemoteFile).toHaveBeenCalledTimes(3);
    expect(state.exportRemoteFile.mock.calls[2]?.[0]).toMatchObject({ skipCache: true });
  });
});

it('releases adjacent players while a covered file browser retains the selected video', async () => {
  const release = vi.fn();
  storeCachedListing(state.scope, '/repo', 'clips', ['drizzle-cross.webm', 'next.webm'].map(name => ({
    name, relPath: 'clips/' + name, type: 'file', size: 120_000, mtimeMs: 11,
  })));
  state.exportRemoteFile.mockImplementation(async () => ({
    url: 'http://127.0.0.1:41000/stream/' + state.exportRemoteFile.mock.calls.length,
    mimeType: 'video/mp4', size: 90000, isAvailable: () => true, protectLocalFile: () => release,
  }));
  const render = async (focused: boolean) => {
    state.focused = focused;
    await act(async () => root.render(<Screen />));
  };
  await render(true);
  expect(state.exportRemoteFile).toHaveBeenCalledTimes(2);
  await render(false);
  expect(release).toHaveBeenCalledTimes(1);
  await render(true);
  expect(state.exportRemoteFile).toHaveBeenCalledTimes(3);
  await act(async () => root.render(null));
  expect(release).toHaveBeenCalledTimes(3);
});
