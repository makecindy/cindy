// @vitest-environment jsdom
import { createElement, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/preview/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';
import { clearPeerMedia, recordPeerMedia, releasePeerMedia } from '@/device-link/peerFileRegistry';
import { i18n } from '@/i18n';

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
  saveFileAs: undefined as undefined | ((sourceUri: string, fileName: string, mimeType?: string) => Promise<'saved' | 'cancelled'>),
  deletedFiles: [] as string[],
  debugLogs: [] as unknown[][],
  lightboxSignal: new AbortController().signal,
  lightboxSaveResult: '',
  pager: null as any,
  params: { sessionId: 'task', deviceId: 'device', relPath: 'docs/report.pdf', absPath: '' },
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
vi.mock('lucide-react-native', () => Object.fromEntries(['ArrowDownToLine', 'Copy', 'Database', 'Download', 'File', 'Info', 'MessageSquarePlus', 'Share'].map((key) => [key, () => null])));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyIncomingShare'
    ? { ...(state.saveFileAs ? { saveFileAs: state.saveFileAs } : {}), shareFiles: state.shareAsync }
    : null,
}));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('expo-sharing', () => ({ shareAsync: state.shareAsync }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock("expo-file-system", () => ({
  File: class {
    uri: string;
    parentDirectory: { name: string; exists: boolean; list(): unknown[]; delete(): void };
    constructor(uri: string) {
      this.uri = uri;
      const slash = uri.lastIndexOf('/');
      const parentUri = slash >= 0 ? uri.slice(0, slash) : '';
      this.parentDirectory = {
        name: parentUri.split('/').pop() ?? '',
        exists: true,
        list: () => [],
        delete: () => { state.deletedFiles.push(parentUri); },
      };
    }
    get exists() { return !state.deletedFiles.includes(this.uri); }
    delete() { state.deletedFiles.push(this.uri); }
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
vi.mock('@/debug/mobileDebugLog', () => ({
  mobileDebugLog: (...args: unknown[]) => { state.debugLogs.push(args); },
}));
vi.mock('@/session/remoteAbsFileFetch', () => ({ adaptTextFilePreviewResult: () => null, fetchRemoteAbsFileToUrl: state.exportAbsolute, fetchRemoteAbsFileToMedia: () => Promise.resolve({ url: '' }) }));
vi.mock('@/session/pdfPreviewSource', () => ({
  preparePdfPreviewSource: () => { throw new Error('Android PDF page must not prepare an inline source'); },
}));
vi.mock('@/session/fileBrowserExport', () => ({ exportRemoteFileToUrl: state.exportFile, exportRemoteFile: state.exportFile }));
vi.mock('@/session/FileTransferBusyNotice', () => ({ FileTransferBusyNotice: () => null }));
vi.mock('@/session/HtmlFileReader', () => ({}));
vi.mock('@/session/HtmlPreviewLoading', () => ({}));
vi.mock('@/session/HtmlBrowserChrome', () => ({
  HtmlBrowserChrome: ({ onShare, onSave, onClose, title, notice }: { onShare(): void; onSave?: () => void; onClose(): void; title: string; notice?: string | null }) => (
    <div data-testid="preview.header">
      {title}
      <button data-testid="preview.close" onClick={onClose} />
      <button data-testid="preview.share" onClick={onShare} />
      {onSave ? <button data-testid="preview.save" onClick={onSave} /> : null}
      {notice ? <span data-testid="filePreview.notice">{notice}</span> : null}
    </div>
  ),
}));
vi.mock("@/session/PreviewChrome", () => ({ PreviewFooter: () => null }));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({}));
vi.mock('@/session/mobileHtmlPreview', () => ({}));
vi.mock('@/session/useHtmlSnapshot', () => ({}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: { action: { label: string; onPress(): void; busy?: boolean } }) => createElement('button', { 'data-testid': 'mobile.action', disabled: !!action.busy, onClick: action.onPress }, action.label) }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/MarkdownFileReader', () => ({}));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: ({ embedded, onClose, onSaveFile, images, initialUrl }: {
  embedded?: { onDragAway(): void };
  onClose(): void; onSaveFile?: (...args: unknown[]) => unknown; images?: Array<{ payload?: { media?: Record<string, unknown> } }>; initialUrl?: string;
}) => (
  <div>
    <button data-testid="lightbox.close" onClick={onClose} />
    <button data-testid="lightbox.dragAway" onClick={embedded?.onDragAway} />
    {onSaveFile ? <button data-testid="lightbox.save" onClick={() => {
      const media = images?.[0]?.payload?.media ?? { kind: 'image', url: initialUrl, title: 'image', previewable: false };
      Promise.resolve(onSaveFile(media, initialUrl, media.mimeType, state.lightboxSignal)).then(
        () => { state.lightboxSaveResult = 'resolved'; },
        (error: unknown) => { state.lightboxSaveResult = error instanceof Error ? error.message : String(error); },
      );
    }} /> : null}
  </div>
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
  state.params.absPath = '';
  state.exportAbsolute.mockReset();
  state.scope += 'next';
  state.canGoBack = true;
  state.back.mockClear();
  state.replace.mockClear();
  state.params.relPath = 'docs/report.pdf';
  state.sessions = [{ id: 'task', workingDir: '/repo' }];
  state.listDir.mockImplementation(() => new Promise(() => {}));
  state.exportFile.mockReset().mockResolvedValue('https://oss.example.invalid/report.pdf');
  state.shareTemp.mockReset().mockResolvedValue('file:///cache/share/x/report.pdf');
  state.shareAsync.mockReset().mockResolvedValue(undefined);
  state.saveFileAs = undefined;
  state.deletedFiles = [];
  state.debugLogs = [];
  state.lightboxSaveResult = '';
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

  it.each([['dragAway', false], ['close', true]])('leaves with the image still on the page after %s: %s', async (action, stays) => {
    state.params.relPath = 'docs/sample.png';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.png', relPath: state.params.relPath, type: 'file', size: 500, mtimeMs: 1 },
    ]);
    state.exportFile.mockResolvedValue('file:///sample.png');
    await renderFocused(true);
    const image = () => host.querySelector('[data-testid="filePreview.imagePage"]') !== null;
    expect(image()).toBe(true);
    act(() => host.querySelector<HTMLButtonElement>(`[data-testid="lightbox.${action}"]`)!.click());
    expect(state.back).toHaveBeenCalledOnce();
    expect(image()).toBe(stays);
    await renderFocused(false);
    expect(image()).toBe(stays);
    await renderFocused(true);
    expect(image()).toBe(true);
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

  it('saves the original of a previewable file through Android Save As and removes the staging copy', async () => {
    const save = vi.fn().mockResolvedValue('saved');
    state.saveFileAs = save;
    await act(async () => { root.render(<Screen />); });

    const button = host.querySelector<HTMLButtonElement>('[data-testid="preview.save"]');
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });

    expect(state.exportFile).toHaveBeenCalledTimes(2);
    expect(state.exportFile.mock.calls.at(-1)?.slice(1)).toEqual(['/repo', 'docs/report.pdf', 7]);
    expect(state.exportFile.mock.calls.at(-1)?.[0]).toMatchObject({ stream: false, latest: true });
    expect(state.shareTemp).toHaveBeenCalledWith(
      'https://oss.example.invalid/report.pdf', 'application/pdf', 'report.pdf', expect.anything(),
    );
    expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/x/report.pdf', 'report.pdf', 'application/pdf');
    expect(state.shareAsync).not.toHaveBeenCalled();
    expect(state.deletedFiles).toContain('file:///cache/share/x/report.pdf');
    expect(state.deletedFiles).toContain('file:///cache/share/x');
  });

  it('hides the preview save entry when the installed native package has no save bridge', async () => {
    state.saveFileAs = undefined;
    await act(async () => { root.render(<Screen />); });
    expect(host.querySelector('[data-testid="preview.save"]')).toBeNull();
    expect(host.querySelector('[data-testid="preview.share"]')).not.toBeNull();
  });

  it('saves a markdown lightbox image through the Android bridge with cleanup', async () => {
    state.saveFileAs = vi.fn().mockResolvedValue('saved');
    state.shareTemp.mockResolvedValue('file:///cache/share/img/diagram.png');
    await renderFocused(true);
    const page = state.pager.renderItem({ item: state.pager.data[0], index: 0 }).props.children.props;
    act(() => page.onOpenMarkdownLightbox({
      images: [{
        key: 'embedded', title: 'diagram.png', url: 'file:///embedded.png',
        payload: { kind: 'media', title: 'diagram.png', body: '', media: { kind: 'image', url: 'file:///embedded.png', title: 'diagram.png', previewable: false } },
      }],
      initialUrl: 'file:///embedded.png',
    }));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="lightbox.save"]');
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(state.shareTemp).toHaveBeenCalledWith('file:///embedded.png', 'image/png', 'diagram.png', state.lightboxSignal);
    expect(state.saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/img/diagram.png', 'diagram.png', 'image/png');
    expect(state.deletedFiles).toContain('file:///cache/share/img/diagram.png');
  });

  it('hides both save and share when a preview failure page only offers retry', async () => {
    state.saveFileAs = vi.fn().mockResolvedValue('saved');
    state.exportFile.mockRejectedValueOnce(new Error('read failed'));
    await act(async () => { root.render(<Screen />); });
    expect(host.querySelector('[data-testid="filePreview.unsupported"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="filePreview.unsupportedSave"]')).toBeNull();
    expect(host.querySelector('[data-testid="filePreview.unsupportedDownload"]')).toBeNull();
    expect(host.querySelector('[data-testid="mobile.action"]')).not.toBeNull();
  });

  it('saves the selected image original from the lightbox as an awaitable result and cleans its temp file', async () => {
    state.params.relPath = 'docs/sample.png';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.png', relPath: 'docs/sample.png', type: 'file', size: 500, mtimeMs: 1 },
    ]);
    state.exportFile.mockResolvedValue('file:///sample.png');
    state.shareTemp.mockResolvedValue('file:///cache/share/img/sample.png');
    const save = vi.fn().mockResolvedValue('saved');
    state.saveFileAs = save;
    await renderFocused(true);
    const button = host.querySelector<HTMLButtonElement>('[data-testid="lightbox.save"]');
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[1]).toBe('sample.png');
    expect(state.deletedFiles).toContain('file:///cache/share/img/sample.png');
    expect(state.deletedFiles).toContain('file:///cache/share/img');
  });

  it('cancels a pending image download and allows another lightbox save before the old download settles', async () => {
    state.params.relPath = 'docs/sample.png';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.png', relPath: state.params.relPath, type: 'file', size: 500, mtimeMs: 1 },
    ]);
    state.exportFile.mockResolvedValue('file:///sample.png');
    const first = new AbortController();
    state.lightboxSignal = first.signal;
    let finish!: (uri: string) => void;
    state.shareTemp.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }))
      .mockResolvedValue('file:///cache/share/new/sample.png');
    state.saveFileAs = vi.fn().mockResolvedValue('saved');
    await renderFocused(true);
    const save = () => host.querySelector<HTMLButtonElement>('[data-testid="lightbox.save"]')!.click();
    await act(async () => { save(); });
    const downloadSignal = state.shareTemp.mock.calls[0][3] as AbortSignal;
    expect(downloadSignal.aborted).toBe(false);
    act(() => first.abort());
    expect.soft(downloadSignal.aborted).toBe(true);

    state.lightboxSignal = new AbortController().signal;
    await act(async () => { save(); });
    expect.soft(state.saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/new/sample.png', 'sample.png', 'image/png');
    await act(async () => { finish('file:///cache/share/old/sample.png'); });
    expect(state.deletedFiles).toContain('file:///cache/share/old/sample.png');
    expect(state.saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/new/sample.png', 'sample.png', 'image/png');
  });

  it('rejects the lightbox save promise on a real write failure without showing the hidden bottom notice', async () => {
    state.params.relPath = 'docs/sample.png';
    storeCachedListing(state.scope, '/repo', 'docs', [
      { name: 'sample.png', relPath: 'docs/sample.png', type: 'file', size: 500, mtimeMs: 1 },
    ]);
    state.exportFile.mockResolvedValue('file:///sample.png');
    state.shareTemp.mockResolvedValue('file:///cache/share/img/sample.png');
    state.saveFileAs = vi.fn().mockRejectedValue(new Error('disk full'));
    await renderFocused(true);
    const button = host.querySelector<HTMLButtonElement>('[data-testid="lightbox.save"]');
    await act(async () => { button!.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(state.lightboxSaveResult).toBe('FILE_SAVE_FAILED');
    expect(host.querySelector('[data-testid="filePreview.notice"]')).toBeNull();
  });
});

describe('PDF preview of a file fetched into temporary storage', () => {
  const files = new Set<string>();
  function staged(name: string) {
    const uri = `file:///cache/peer/${name}`;
    files.add(uri);
    recordPeerMedia({ ossKey: '', size: 1, mimeType: 'application/pdf' }, uri, () => { files.delete(uri); });
    return uri;
  }
  function readOnce(uri: string) {
    const readable = files.has(uri);
    releasePeerMedia(uri);
    return readable;
  }
  const readerUri = () => host.querySelector('[data-testid="pdf.reader"]')?.getAttribute('data-uri');

  beforeEach(() => { vi.useFakeTimers(); files.clear(); });
  afterEach(() => { clearPeerMedia(); vi.useRealTimers(); });

  it.each([0, 6 * 60_000])('stays readable for a retry %i ms after the first read and is deleted on leaving', async (wait) => {
    const uri = staged('report.pdf');
    state.exportFile.mockResolvedValue(uri);
    await renderFocused(true);
    expect(readerUri()).toBe(uri);
    expect(readOnce(uri)).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
    expect(readOnce(uri)).toBe(true);
    await act(async () => { root.render(null); });
    expect(files.has(uri)).toBe(false);
  });

  it('keeps the current file and lets one from a cancelled request expire', async () => {
    const fresh = staged('fresh.pdf');
    let finish!: (url: string) => void;
    state.exportFile.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; })).mockResolvedValue(fresh);
    await renderFocused(true);
    await renderFocused(false);
    await renderFocused(true);
    const stale = staged('stale.pdf');
    await act(async () => { finish(stale); });
    expect(readerUri()).toBe(fresh);
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
    expect(files.has(stale)).toBe(false);
    expect(files.has(fresh)).toBe(true);
  });
});

describe('Android unsupported preview file save', () => {
  const crx = { name: 'release.crx', relPath: 'docs/release.crx', type: 'file' as const, size: 17, mtimeMs: 9 };

  beforeEach(() => {
    state.params.relPath = crx.relPath;
    state.exportFile.mockResolvedValue('https://oss.example.invalid/release.crx');
    state.shareTemp.mockResolvedValue('file:///cache/share/crx/release.crx');
    storeCachedListing(state.scope, '/repo', 'docs', [crx]);
  });

  it('saves the original crx from the unsupported page with its name and octet-stream MIME', async () => {
    const save = vi.fn().mockResolvedValue('saved');
    state.saveFileAs = save;
    await act(async () => { root.render(<Screen />); });

    expect(host.querySelector('[data-testid="filePreview.unsupported"]')).not.toBeNull();
    const share = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedDownload"]');
    expect(share).not.toBeNull();
    const button = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedSave"]');
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });

    expect(state.exportFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stream: false, latest: true }),
      '/repo', 'docs/release.crx', 9,
    );
    expect(state.shareTemp).toHaveBeenCalledExactlyOnceWith(
      'https://oss.example.invalid/release.crx', 'application/octet-stream', 'release.crx', expect.anything(),
    );
    expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/crx/release.crx', 'release.crx', 'application/octet-stream');
    expect(state.shareAsync).not.toHaveBeenCalled();
    expect(state.deletedFiles).toContain('file:///cache/share/crx/release.crx');
    expect(state.deletedFiles).toContain('file:///cache/share/crx');
  });

  it('does not report an error or write when the system save picker is cancelled', async () => {
    const save = vi.fn().mockResolvedValue('cancelled');
    state.saveFileAs = save;
    await act(async () => { root.render(<Screen />); });

    const button = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedSave"]');
    await act(async () => { button!.click(); });

    expect(save).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-testid="filePreview.notice"]')?.textContent ?? '').not.toContain(i18n.t('files.preview.saveFailed'));
    expect(state.deletedFiles).toContain('file:///cache/share/crx/release.crx');
  });

  it('shows a save failure notice when the Android bridge rejects a real write error', async () => {
    const save = vi.fn().mockRejectedValue(new Error('disk full'));
    state.saveFileAs = save;
    await act(async () => { root.render(<Screen />); });

    const button = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedSave"]');
    await act(async () => { button!.click(); });

    expect(save).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-testid="filePreview.notice"]')?.textContent).toBe(i18n.t('files.preview.saveFailed'));
    expect(state.deletedFiles).toContain('file:///cache/share/crx/release.crx');
  });

  it('keeps one controlled warning without the file name when a write fails and lets a retry succeed', async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Unable to save release.crx'), { code: 'ERR_FILE_SAVE_FAILED' }))
      .mockResolvedValueOnce('saved');
    state.saveFileAs = save;
    await act(async () => { root.render(<Screen />); });

    const button = () => host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedSave"]');
    await act(async () => { button()!.click(); });

    expect(host.querySelector('[data-testid="filePreview.notice"]')?.textContent).toBe(i18n.t('files.preview.saveFailed'));
    expect(state.deletedFiles).toContain('file:///cache/share/crx/release.crx');
    expect(state.deletedFiles).toContain('file:///cache/share/crx');
    expect(state.debugLogs).toEqual([[
      'warn', 'files', 'file save failed',
      { operation: 'file-save', stage: 'write', code: 'ERR_FILE_SAVE_FAILED' },
    ]]);
    expect(JSON.stringify(state.debugLogs)).not.toContain('release.crx');

    await act(async () => { button()!.click(); });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith('file:///cache/share/crx/release.crx', 'release.crx', 'application/octet-stream');
    expect(state.debugLogs).toHaveLength(1);
  });

  it('hides the unsupported page save entry when the native bridge is unavailable but keeps export sharing', async () => {
    state.saveFileAs = undefined;
    await act(async () => { root.render(<Screen />); });

    expect(host.querySelector('[data-testid="filePreview.unsupportedSave"]')).toBeNull();
    const share = host.querySelector<HTMLButtonElement>('[data-testid="filePreview.unsupportedDownload"]');
    expect(share).not.toBeNull();
    await act(async () => { share!.click(); });
    expect(state.shareAsync).toHaveBeenCalledOnce();
  });
});
