// @vitest-environment jsdom
import { createElement, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/preview/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';

const state = vi.hoisted(() => ({
  focused: true,
  scope: '',
  listDir: vi.fn(),
  readFile: vi.fn(),
  window: { width: 390, height: 844 },
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
  exportFile: vi.fn(),
  shareTemp: vi.fn(),
  shareAsync: vi.fn(),
  pager: null as any,
  params: { sessionId: 'task', deviceId: 'device', relPath: 'docs/report.pdf' },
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
    ScrollView: ({ children, testID, style, contentContainerStyle, horizontal, scrollEnabled }: {
      children?: ReactNode; testID?: string; style?: object | object[]; contentContainerStyle?: object;
      horizontal?: boolean; scrollEnabled?: boolean;
    }) => createElement('div', {
      'data-testid': testID,
      'data-scroll-y': !horizontal && scrollEnabled !== false,
      'data-frame': JSON.stringify(Array.isArray(style) ? Object.assign({}, ...style) : style),
      'data-content': JSON.stringify(contentContainerStyle),
    }, children),
    Pressable, ActivityIndicator: () => null, Alert: {}, Platform: { OS: 'android' },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => state.window,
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
  useSafeAreaInsets: () => state.insets,
}));
vi.mock('expo-router', () => {
  const router = {};
  return {
    Stack: { Screen: () => null },
    useLocalSearchParams: () => state.params,
    useRouter: () => router,
    useIsFocused: () => state.focused,
    useFocusEffect: () => {},
  };
});
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ SystemNavigationBack: () => null, useSystemNavigationBack: () => false }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ ...state.window, insets: state.insets }) }));
vi.mock('@/auth/AuthContext', () => { const auth = {}; return { useAuth: () => auth }; });
vi.mock('@/device-link/DeviceLinkContext', () => { const link = { openLink: async () => {} }; return { useDeviceLink: () => link }; });
vi.mock('@/device-link/unresponsiveDevicesStore', () => { const devices = new Set(); return { useUnresponsiveDevices: () => devices }; });
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (read: () => unknown) => read() }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = { fileBrowser: { get cacheScope() { return state.scope; }, listDir: state.listDir, readFile: state.readFile } };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => {
  const sessions = [{ id: 'task', workingDir: '/repo' }];
  return { useRemoteSessions: () => sessions, remoteSessionStore: {} };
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
vi.mock('@/session/remoteAbsFileFetch', () => ({ adaptTextFilePreviewResult: () => null, fetchRemoteAbsFileToUrl: () => Promise.resolve(''), fetchRemoteAbsFileToMedia: () => Promise.resolve({ url: '' }) }));
vi.mock('@/session/pdfPreviewSource', () => ({
  preparePdfPreviewSource: () => { throw new Error('Android PDF page must not prepare an inline source'); },
}));
vi.mock('@/session/fileBrowserExport', () => ({ exportRemoteFileToUrl: state.exportFile, exportRemoteFile: state.exportFile }));
vi.mock('@/session/FileTransferBusyNotice', () => ({ FileTransferBusyNotice: () => null }));
vi.mock('@/session/HtmlFileReader', () => ({}));
vi.mock('@/session/HtmlPreviewLoading', () => ({}));
vi.mock('@/session/HtmlBrowserChrome', () => ({ HtmlBrowserChrome: ({ onShare }: { onShare: () => void }) =>
    createElement("button", {
      "data-testid": "preview.share",
      onClick: onShare,
    }),
}));
vi.mock("@/session/PreviewChrome", () => ({ PreviewFooter: () => null }));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({}));
vi.mock('@/session/mobileHtmlPreview', () => ({}));
vi.mock('@/session/useHtmlSnapshot', () => ({ useHtmlSnapshot: () => ({}) }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: { action: { onPress: () => void; label: string } }) =>
  createElement('button', { 'data-testid': 'preview.retry', onClick: action.onPress }, action.label) }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/MarkdownFileReader', () => ({}));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: state.shareTemp }));

const entries = [{ name: 'report.pdf', relPath: 'docs/report.pdf', type: 'file' as const, size: 12200, mtimeMs: 7 }];
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0; });
  state.focused = true;
  state.scope += 'next';
  state.params.relPath = 'docs/report.pdf';
  state.readFile.mockReset();
  state.window = { width: 390, height: 844 };
  state.insets = { top: 0, bottom: 0, left: 0, right: 0 };
  state.listDir.mockImplementation(() => new Promise(() => {}));
  state.exportFile.mockReset().mockResolvedValue('https://oss.example.invalid/report.pdf');
  state.shareTemp.mockReset().mockResolvedValue('file:///cache/share/x/report.pdf');
  state.shareAsync.mockReset().mockResolvedValue(undefined);
  host = document.createElement('div');
  root = createRoot(host);
  storeCachedListing(state.scope, '/repo', 'docs', entries);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

describe('Android PDF preview', () => {
  it('cancels pending export on blur, retries on return and ignores the late result', async () => {
    let finish!: (url: string) => void;
    state.exportFile.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    const show = async (focused: boolean) => {
      state.focused = focused;
      await act(async () => { root.render(<Screen />); });
    };
    await show(false);
    expect(state.exportFile).not.toHaveBeenCalled();
    await show(true);
    const request = state.exportFile.mock.calls[0][0];
    expect(request.isCancelled()).toBe(false);
    await show(false);
    expect(request.isCancelled()).toBe(true);
    await show(true);
    await act(async () => finish('https://example.invalid/old.pdf'));
    expect(host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri')).toBe('https://oss.example.invalid/report.pdf');
    await show(false);
    await show(true);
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

describe('Android file preview actions in short windows', () => {
  function fallback() {
    const container = host.querySelector<HTMLElement>('[data-testid="filePreview.unsupported"]')!;
    expect(container.dataset.scrollY).toBe('true');
    expect(JSON.parse(container.dataset.content!)).toMatchObject({ flexGrow: 1, justifyContent: 'center' });
    return { container, frame: JSON.parse(container.dataset.frame!) };
  }

  it('keeps failed PDF retry between the header and system bar after entering split screen', async () => {
    state.exportFile.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { root.render(<Screen />); });
    state.window = { width: 720, height: 276 };
    state.insets = { top: 20, bottom: 24, left: 12, right: 0 };
    await act(async () => { root.render(<Screen />); });

    const { container, frame } = fallback();
    expect(frame).toMatchObject({ marginTop: 84, marginBottom: 24, marginLeft: 12, marginRight: 0 });
    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.pager.scrollEnabled).toBe(false);
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="preview.retry"]')!.click(); });
    expect(state.exportFile).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri')).toBe('https://oss.example.invalid/report.pdf');
    expect(state.shareAsync).not.toHaveBeenCalled();
  });

  it.each(['archive.zip', 'binary.txt'])('keeps export reachable for %s without applying the header twice', async (name) => {
    state.window = { width: 720, height: 276 };
    state.insets = { top: 20, bottom: 24, left: 0, right: 8 };
    const relPath = 'docs/' + name;
    state.params.relPath = relPath;
    state.readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    state.exportFile.mockResolvedValue('https://oss.example.invalid/' + name);
    state.shareTemp.mockResolvedValue('file:///cache/share/x/' + name);
    storeCachedListing(state.scope, '/repo', 'docs', [{ ...entries[0]!, name, relPath }]);
    await act(async () => { root.render(<Screen />); });

    const { container, frame } = fallback();
    if (name === 'binary.txt') {
      expect(frame).toMatchObject({ marginTop: 84, marginBottom: 28, marginRight: 8 });
    } else {
      expect(frame.marginTop).toBeUndefined();
      expect(frame.marginBottom).toBeUndefined();
    }
    expect(state.pager.scrollEnabled).toBe(true);
    expect(state.shareAsync).not.toHaveBeenCalled();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedDownload"]')!.click(); });
    expect(state.exportFile.mock.calls[0]?.slice(1)).toEqual(['/repo', relPath, 7]);
    expect(state.shareAsync).toHaveBeenCalledExactlyOnceWith('file:///cache/share/x/' + name, expect.anything());
  });
});
