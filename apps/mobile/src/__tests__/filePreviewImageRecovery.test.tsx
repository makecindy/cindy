// @vitest-environment jsdom
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
import { act, cloneElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import Screen from '../../app/files/preview/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';
import { i18n } from '@/i18n';

const state = vi.hoisted(() => {
  const listeners = new Set<(next: string) => void>();
  const store = {
    scope: '',
    listDir: vi.fn(),
    readFile: vi.fn(),
    pager: null as any,
    thumbUri: null as string | null,
    appState: 'active',
    listeners,
    emitAppState(next: string) {
      store.appState = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
  return store;
});

vi.mock('react-native', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react');
  const View = ({ children, testID, accessibilityRole, accessibilityValue }: {
    children?: ReactNode; testID?: string; accessibilityRole?: string;
    accessibilityValue?: { min?: number; max?: number; now?: number };
  }) => createElement('div', {
    'data-testid': testID,
    role: accessibilityRole,
    'aria-valuemin': accessibilityValue?.min,
    'aria-valuemax': accessibilityValue?.max,
    'aria-valuenow': accessibilityValue?.now,
  }, children);
  const Text = ({ children }: { children?: ReactNode }) => createElement('span', null, children);
  return {
    View, Text, ActivityIndicator: () => null, Alert: {}, Platform: { OS: 'ios' },
    AppState: {
      get currentState() { return state.appState; },
      addEventListener: (_event: string, listener: (next: string) => void) => {
        state.listeners.add(listener);
        return { remove: () => { state.listeners.delete(listener); } };
      },
    },
    Pressable: ({ children, disabled, onPress, accessibilityLabel, testID }: {
      children?: ReactNode; disabled?: boolean; onPress?: () => void; accessibilityLabel?: string; testID?: string;
    }) => createElement('div', { 'aria-label': accessibilityLabel, 'data-testid': testID,
      onClick: disabled ? undefined : onPress }, children),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: forwardRef((props: any, ref) => {
      state.pager = props;
      useImperativeHandle(ref, () => ({ scrollToOffset: () => {} }), []);
      return null;
    }),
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
    useLocalSearchParams: () => ({ sessionId: 'task', deviceId: 'device', relPath: 'README.md' }),
    useRouter: () => router,
    useNavigation: () => router,
    useIsFocused: () => true,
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
  useRemoteSessions: () => [{ id: 'task', workingDir: '/repo', remoteHostId: 'host' }],
  remoteSessionStore: {},
}));
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.darkColors }), ThemeOverrideProvider: ({ children }: any) => children, useThemedStyles: (make: any) => make(tokens.darkColors) };
});
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {}, multiRemove: async () => {} } }));
vi.mock('lucide-react-native', () => Object.fromEntries(['ArrowDownToLine', 'Copy', 'Database', 'File', 'Info', 'MessageSquarePlus', 'Share'].map(key => [key, () => null])));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-image', () => ({ Image: ({ source }: { source: { uri: string } }) => <img src={source.uri} /> }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));
const remoteAbs = vi.hoisted(() => ({ fetchRemoteAbsFileToUrl: vi.fn() }));
vi.mock('@/session/remoteAbsFileFetch', () => ({
  fetchRemoteAbsFileToUrl: remoteAbs.fetchRemoteAbsFileToUrl,
  adaptTextFilePreviewResult: vi.fn(),
  fetchRemoteAbsFileToMedia: vi.fn(),
}));
vi.mock('@/session/pdfPreviewSource', () => ({}));
vi.mock('@/session/fileBrowserExport', () => ({}));
vi.mock('@/session/FileTransferBusyNotice', () => ({ FileTransferBusyNotice: () => null }));
vi.mock('@/session/HtmlFileReader', () => ({}));
vi.mock('@/session/HtmlPreviewLoading', () => ({}));
vi.mock('@/session/HtmlBrowserChrome', () => ({ HtmlBrowserChrome: () => null }));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({}));
vi.mock('@/session/mobileHtmlPreview', () => ({}));
vi.mock('@/session/useHtmlSnapshot', () => ({ useHtmlSnapshot: () => ({}) }));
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
vi.mock('@/session/MarkdownFileReader', () => ({ MarkdownFileReader: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => state.thumbUri }));
vi.mock('@/session/ImageLightbox', () => ({}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({
  retainRemoteFilePreview: async (uri: string) => ({ uri, release() {} }),
}));
vi.mock('expo-file-system', () => ({ File: class {} }));
vi.mock('@/session/TextDocumentPreview', () => ({ TextDocumentPreview: () => null }));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));
vi.mock('@/session/PagedTextDocument', () => ({ PagedTextDocument: () => null }));
vi.mock('@/session/DiagramDocumentPreview', () => ({ DiagramDocumentPreview: () => null }));

type Transfer = {
  resolve(uri: string): void;
  reject(error: Error): void;
  options: { onProgress?: (loaded: number, total: number) => void; isCancelled?: () => boolean } | undefined;
};

let root: Root;
let pageRoot: Root;
let pageHost: HTMLDivElement;
let onOpenLightbox: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.scope += 'next';
  state.pager = null;
  state.appState = 'active';
  state.listeners.clear();
  state.thumbUri = 'file:///thumb.png';
  remoteAbs.fetchRemoteAbsFileToUrl.mockReset();
  state.readFile.mockResolvedValue({ ok: true, data: { content: '# Example', mtimeMs: 1 } });
  state.listDir.mockImplementation(() => new Promise(() => {}));
  root = createRoot(document.createElement('div'));
  const entries = [{ name: 'sample.png', relPath: 'sample.png', type: 'file' as const, size: 1024, mtimeMs: 1 }];
  storeCachedListing(state.scope, '/repo', '', entries);
  await act(async () => { root.render(<Screen />); });
  pageHost = document.createElement('div');
  pageRoot = createRoot(pageHost);
  onOpenLightbox = vi.fn();
});

afterEach(() => {
  act(() => { pageRoot.unmount(); root.unmount(); });
});

function createTransfer() {
  const transfers: Transfer[] = [];
  const exportToUrl = vi.fn((_relPath: string, _mtimeMs: number, options?: Transfer['options']) => new Promise<string>((resolve, reject) => {
    transfers.push({ resolve, reject, options });
  }));
  return { exportToUrl, transfers };
}

function createAbsTransfer() {
  const transfers: Array<{
    resolve(uri: string): void;
    reject(error: Error): void;
    deps: { onProgress?: (loaded: number, total: number) => void; isCancelled?: () => boolean };
    absPath: string;
    ssh: unknown;
  }> = [];
  remoteAbs.fetchRemoteAbsFileToUrl.mockImplementation((deps: any, absPath: string, ssh: unknown) => new Promise<string>((resolve, reject) => {
    transfers.push({ resolve, reject, deps, absPath, ssh });
  }));
  return transfers;
}

async function renderImagePage(exportToUrl?: ReturnType<typeof createTransfer>['exportToUrl'], props: { active?: boolean; visible?: boolean } = {}) {
  const row = state.pager.renderItem({
    item: { name: 'sample.png', relPath: 'sample.png', thumb: 'image', sizeBytes: 1024, mtimeMs: 1 }, index: 0,
  }) as ReactElement<{ children: ReactElement<any> }>;
  await act(async () => {
    pageRoot.render(cloneElement(row.props.children, {
      active: props.active ?? true,
      visible: props.visible ?? true,
      ...(exportToUrl ? { exportToUrl } : {}),
      onOpenLightbox,
    }));
  });
}

function progressText() {
  return pageHost.querySelector('[data-testid="filePreview.imageProgress"]')?.textContent ?? null;
}

function retryButton() {
  return pageHost.querySelector<HTMLButtonElement>('[data-testid="filePreview.imageRetry"]');
}

describe('image preview original transfer recovery', () => {
  it.each([true, false])('shows transfer progress, clears it on failure and during retry (thumbnail: %s)', async (hasThumbnail) => {
    state.thumbUri = hasThumbnail ? 'file:///thumb.png' : null;
    const { exportToUrl, transfers } = createTransfer();
    await renderImagePage(exportToUrl);
    expect(exportToUrl).toHaveBeenCalledTimes(1);
    expect(transfers[0]!.options?.onProgress).toEqual(expect.any(Function));
    expect(progressText()).toBeNull();

    await act(async () => { transfers[0]!.options!.onProgress!(300, 1000); });
    expect(progressText()).toContain('30%');
    const bar = pageHost.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('30');

    await act(async () => { transfers[0]!.options!.onProgress!(640, 1000); });
    expect(progressText()).toContain('64%');
    expect(pageHost.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('64');
    if (hasThumbnail) expect(pageHost.querySelector('img')?.getAttribute('src')).toBe(state.thumbUri);

    await act(async () => { transfers[0]!.reject(new Error('Failed to get original')); });
    expect(progressText()).toBeNull();
    expect(retryButton()).not.toBeNull();

    await act(async () => { retryButton()!.click(); });
    expect(exportToUrl).toHaveBeenCalledTimes(2);
    expect(progressText()).toBeNull();
    expect(transfers[1]!.options?.onProgress).toEqual(expect.any(Function));
    await act(async () => { transfers[1]!.options!.onProgress!(250, 1000); });
    expect(progressText()).toContain('25%');

    await act(async () => { transfers[1]!.resolve('file:///original.png'); });
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
    expect(onOpenLightbox).toHaveBeenCalledExactlyOnceWith('file:///original.png');
    expect(progressText()).toBeNull();
  });

  it('forwards transfer progress through the SSH export branch and recovers after returning to foreground', async () => {
    const transfers = createAbsTransfer();
    await renderImagePage();
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.absPath).toBe('/repo/sample.png');
    expect(transfers[0]!.ssh).toEqual({ sessionId: 'task', remoteHostId: 'host', workdir: '/repo' });
    expect(transfers[0]!.deps.onProgress).toEqual(expect.any(Function));
    expect(transfers[0]!.deps.isCancelled?.()).toBe(false);

    await act(async () => { transfers[0]!.deps.onProgress!(300, 1000); });
    expect(progressText()).toContain('30%');
    expect(pageHost.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('30');

    await act(async () => { state.emitAppState('background'); });
    await act(async () => { state.emitAppState('active'); });
    expect(transfers[0]!.deps.isCancelled?.()).toBe(true);
    expect(transfers).toHaveLength(2);
    expect(progressText()).toBeNull();
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe(state.thumbUri);

    await act(async () => { transfers[1]!.deps.onProgress!(640, 1000); });
    expect(progressText()).toContain('64%');
    await act(async () => { transfers[1]!.resolve('file:///original.png'); });
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
    expect(onOpenLightbox).toHaveBeenCalledExactlyOnceWith('file:///original.png');
    expect(progressText()).toBeNull();
  });

  it.each(['background', 'inactive'] as const)('cancels the in-flight original and refetches once after %s returns to active', async (backgroundState) => {
    const { exportToUrl, transfers } = createTransfer();
    await renderImagePage(exportToUrl);
    expect(exportToUrl).toHaveBeenCalledTimes(1);
    expect(transfers[0]!.options?.isCancelled?.()).toBe(false);

    await act(async () => { state.emitAppState(backgroundState); });
    await act(async () => { state.emitAppState('active'); });
    expect(transfers[0]!.options?.isCancelled?.()).toBe(true);
    expect(exportToUrl).toHaveBeenCalledTimes(2);
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe(state.thumbUri);

    await act(async () => { state.emitAppState('active'); });
    expect(exportToUrl).toHaveBeenCalledTimes(2);

    await act(async () => { transfers[0]!.resolve('file:///stale.png'); });
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe(state.thumbUri);
    expect(onOpenLightbox).not.toHaveBeenCalled();

    await act(async () => { transfers[1]!.resolve('file:///original.png'); });
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
    expect(onOpenLightbox).toHaveBeenCalledExactlyOnceWith('file:///original.png');

    await act(async () => { state.emitAppState(backgroundState); });
    await act(async () => { state.emitAppState('active'); });
    expect(exportToUrl).toHaveBeenCalledTimes(2);
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
  });

  it('points to Agent-Net settings when the original media peer is unavailable', async () => {
    state.thumbUri = null;
    const { exportToUrl, transfers } = createTransfer();
    await renderImagePage(exportToUrl);
    await act(async () => {
      transfers[0]!.reject(new DeviceLinkError('MEDIA_FETCH_FAILED', 'AGENT_NET_MEDIA_PEER_UNAVAILABLE'));
    });
    const text = pageHost.querySelector('[data-testid="filePreview.imageError"]')?.textContent ?? '';
    expect(text).toContain(i18n.t('message.lightbox.agentNetUnavailable'));
    expect(text).not.toContain('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
  });

  it('refetches a failed original when the app returns to foreground', async () => {
    const { exportToUrl, transfers } = createTransfer();
    await renderImagePage(exportToUrl);
    await act(async () => { transfers[0]!.reject(new Error('Failed to get original')); });
    expect(retryButton()).not.toBeNull();
    expect(exportToUrl).toHaveBeenCalledTimes(1);

    await act(async () => { state.emitAppState('background'); });
    await act(async () => { state.emitAppState('active'); });
    expect(exportToUrl).toHaveBeenCalledTimes(2);
    expect(retryButton()?.disabled).toBe(true);

    await act(async () => { transfers[1]!.resolve('file:///original.png'); });
    expect(pageHost.querySelector('img')?.getAttribute('src')).toBe('file:///original.png');
    expect(retryButton()).toBeNull();
  });

  it('does not start or restart a request while the page is not active or not visible', async () => {
    const inactive = createTransfer();
    await renderImagePage(inactive.exportToUrl, { active: false, visible: false });
    await act(async () => { state.emitAppState('background'); });
    await act(async () => { state.emitAppState('active'); });
    expect(inactive.exportToUrl).not.toHaveBeenCalled();
    act(() => pageRoot.render(<></>));

    const hidden = createTransfer();
    await renderImagePage(hidden.exportToUrl, { active: true, visible: false });
    expect(hidden.exportToUrl).toHaveBeenCalledTimes(1);
    await act(async () => { state.emitAppState('background'); });
    await act(async () => { state.emitAppState('active'); });
    expect(hidden.exportToUrl).toHaveBeenCalledTimes(1);
    expect(hidden.transfers[0]!.options?.isCancelled?.()).toBe(false);
  });
});
